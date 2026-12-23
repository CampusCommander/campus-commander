/**
 * The visible job read of the Devices service (S1 design 3.1 and 3.4; OU design 10.4).
 *
 * The statement asks `cc.job_visible` with the job's requester and recorded paths, so a hidden
 * job and a missing header row both answer no row. The feed then sends no frame for that job.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import esbuild from 'esbuild';

// The service carries decorator metadata and parameter properties, which the shared test
// register does not transform. This suite transpiles the API sources as the route suites do.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.ts') && url.includes('/api/src/')) {
      const file = fileURLToPath(url);
      const { code } = esbuild.transformSync(readFileSync(file, 'utf8'), {
        loader: 'ts',
        format: 'esm',
        target: 'node22',
        tsconfigRaw: {
          compilerOptions: {
            experimentalDecorators: true,
            useDefineForClassFields: false,
          },
        },
        sourcefile: file,
      });
      return { format: 'module', shortCircuit: true, source: code };
    }
    return nextLoad(url, context);
  },
});

const { DevicesService } = await import('./devices.service.ts');

const CUSTOMER = 'C0123456';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const JOB = '33333333-3333-4333-8333-333333333333';
const VERSION = 7;

const session = {
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: VERSION,
    grants: [],
    assetCoverage: [],
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-12-06T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
};

/** One Devices service over a fake pool that records each statement. */
function serviceWith(answer) {
  const calls = [];
  const service = new DevicesService(
    {
      connection: {
        async query(text, values = []) {
          calls.push([text, values]);
          return answer(text, values);
        },
      },
    },
    {},
    {},
  );
  return { calls, service };
}

test('S1 the read asks the predicate with the four values and the recorded paths (S1 design 3.4)', async () => {
  const { calls, service } = serviceWith(() => ({
    rows: [{ failure: 'quota' }],
  }));
  const answer = await service.visibleJob(session, CUSTOMER, JOB);
  // One statement, with the identity, the permission version, the customer, and the job ID.
  assert.equal(calls.length, 1);
  const [text, values] = calls[0];
  assert.deepEqual(values, [ACTOR, VERSION, CUSTOMER, JOB]);
  // The predicate stays in the text, and no value enters it.
  assert.match(
    text,
    /cc\.job_visible\(\$1,\$2,\$3,j\.requested_by,j\.target_org_unit_paths\)/,
  );
  for (const value of [ACTOR, String(VERSION), CUSTOMER, JOB])
    assert.equal(text.includes(value), false, 'No value enters the SQL text.');
  // A row answers its failure.
  assert.deepEqual(answer, { failure: 'quota' });
  // A row without a failure answers null in its failure field, never no row.
  const empty = serviceWith(() => ({ rows: [{ failure: null }] }));
  assert.deepEqual(await empty.service.visibleJob(session, CUSTOMER, JOB), {
    failure: null,
  });
});

test('R7: a new-model job answers the failure of its latest execution', async () => {
  // `cc.finalize_job_execution` leaves `cc.jobs.failure` null and records the code on the
  // execution, so the visible read falls back to the latest execution of the same job (review
  // round 1, R7). The visibility predicate stays the only authority.
  const { calls, service } = serviceWith(() => ({
    rows: [{ failure: 'permission-denied' }],
  }));
  const answer = await service.visibleJob(session, CUSTOMER, JOB);
  assert.deepEqual(answer, { failure: 'permission-denied' });
  const [text, values] = calls[0];
  assert.match(
    text,
    /cc\.job_execution_failure\(j\.customer_id,j\.job_id\) AS failure/,
  );
  assert.match(
    text,
    /cc\.job_visible\(\$1,\$2,\$3,j\.requested_by,j\.target_org_unit_paths\)/,
  );
  assert.deepEqual(values, [ACTOR, VERSION, CUSTOMER, JOB]);
});

test('S1 no row answers null, and a store error throws (S1 design 3.4)', async () => {
  const hidden = serviceWith(() => ({ rows: [] }));
  assert.equal(
    await hidden.service.visibleJob(session, CUSTOMER, JOB),
    null,
    'A hidden job and a missing header row answer null.',
  );
  const broken = serviceWith(() => {
    throw new Error('store down');
  });
  await assert.rejects(
    () => broken.service.visibleJob(session, CUSTOMER, JOB),
    (error) => error.getStatus?.() === 503,
    'A store error maps through translate.',
  );
});
