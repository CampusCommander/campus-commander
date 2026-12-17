import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import esbuild from 'esbuild';
import { orgUnitRefreshSchema } from '@campus/application-contracts';
import { ForbiddenException, HttpException } from '@nestjs/common';

/**
 * The manual hierarchy refresh on the OrgUnit sync job (slice 7c1 Rulings 5, 8, and 9).
 *
 * R1  a granted refresh reads the connection, starts or joins the job, and reads the cached tree
 *     in order. No credential step and no Google step runs in the API.
 * R2  a refused connection, a refused start, or a failed statement answers its status and reads
 *     nothing after it.
 * G5  a failed execution answers denied or unavailable from its failure code.
 * G12 a refused refresh start answers 403 and reads no tree.
 * A completed refresh answers the cache and starts no follow-up job (the worker owns FollowUp).
 */

/**
 * The refresh class loads through the same TypeScript transform as the route test, because the
 * API sources carry Nest decorators elsewhere in their import graph.
 */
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

const { OrgUnitRefresh, refreshRefusal } = await import(
  './org-unit-refresh.ts'
);

const ACTOR = '44444444-4444-4444-8444-444444444444';
const CUSTOMER = 'C0123456';
const GENERATION = 7;
const CORRELATION = '88888888-8888-4888-8888-888888888888';
const JOB = '99999999-9999-4999-8999-999999999999';
const HIERARCHY = {
  revision: 4,
  refreshedAt: '2026-12-08T12:00:00+00:00',
  unitCount: 2,
  failure: null,
};
const UNITS = [
  {
    orgUnitId: '03ph8a2z1root',
    orgUnitPath: '/',
    name: 'example.org',
    parentOrgUnitId: null,
  },
  {
    orgUnitId: '03ph8a2z1smith',
    orgUnitPath: '/Schools/Smith',
    name: 'Smith Elementary',
    parentOrgUnitId: '03ph8a2z1root',
  },
];

const session = {
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants: [{ action: 'platform-users:manage', scope: { kind: 'platform' } }],
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-12-01T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
};

/**
 * The port double. Each step appends its name to `log`, and an override makes one step refuse.
 * No test opens a socket and no credential exists in the port.
 */
function port(overrides = {}) {
  const log = [];
  const base = {
    async connection(value, correlationId) {
      log.push(['connection', value.identity.id, correlationId]);
      return { customerId: CUSTOMER, generation: GENERATION, active: true };
    },
    async refresh(value, customerId, correlationId, deadlineMilliseconds) {
      log.push([
        'refresh',
        value.identity.id,
        customerId,
        correlationId,
        deadlineMilliseconds,
      ]);
      return {
        status: 'completed',
        failure: null,
        timedOut: false,
        jobId: JOB,
      };
    },
    async tree(customerId) {
      log.push(['tree', customerId]);
      return { hierarchy: HIERARCHY, units: UNITS };
    },
    // The removed 7b start is absent from the port. A call would be a fault.
    async startFullSyncs() {
      log.push(['startFullSyncs']);
    },
  };
  return { log, ...base, ...overrides };
}

const names = (log) => log.map(([name]) => name);

/** Run the class and answer its refusal, so a test reads the status and the response body. */
async function refusal(double) {
  try {
    await new OrgUnitRefresh(double).refresh(session, CORRELATION);
  } catch (error) {
    assert.ok(error instanceof HttpException, `HTTP answer: ${error?.message}`);
    return { status: error.getStatus(), body: error.getResponse() };
  }
  assert.fail('The refresh answered a success and not a refusal.');
}

const pgError = (code, detail) =>
  Object.assign(new Error('The statement failed.'), {
    code,
    ...(detail === undefined ? {} : { detail }),
  });

test('R1: a granted refresh reads the connection, starts the job, and reads the cache in order', async () => {
  const double = port();
  const answer = await new OrgUnitRefresh(double).refresh(session, CORRELATION);
  assert.deepEqual(names(double.log), ['connection', 'refresh', 'tree']);
  assert.deepEqual(double.log[0], ['connection', ACTOR, CORRELATION]);
  assert.deepEqual(double.log[1], [
    'refresh',
    ACTOR,
    CUSTOMER,
    CORRELATION,
    30_000,
  ]);
  assert.deepEqual(double.log[2], ['tree', CUSTOMER]);
  assert.deepEqual(answer, {
    hierarchy: HIERARCHY,
    units: UNITS,
    state: 'granted',
  });
  assert.equal(orgUnitRefreshSchema.safeParse(answer).success, true);
  assert.equal(double.credential, undefined);
  assert.equal(double.read, undefined);
});

test('R2: a missing or inactive connection answers 409 and starts nothing', async () => {
  const missing = port({
    connection: async () => {
      missing.log.push(['connection']);
      return null;
    },
  });
  const missingAnswer = await refusal(missing);
  assert.equal(missingAnswer.status, 409);
  assert.deepEqual(missingAnswer.body, { reason: 'connection-required' });
  assert.deepEqual(names(missing.log), ['connection']);

  const inactive = port({
    connection: async () => {
      inactive.log.push(['connection']);
      return {
        customerId: CUSTOMER,
        generation: GENERATION,
        active: false,
      };
    },
  });
  const inactiveAnswer = await refusal(inactive);
  assert.equal(inactiveAnswer.status, 409);
  assert.deepEqual(inactiveAnswer.body, { reason: 'connection-required' });
  assert.deepEqual(names(inactive.log), ['connection']);
});

test('R2: a refused statement maps to its HTTP status and reads nothing after it', async () => {
  const denied = port({
    connection: async () => {
      denied.log.push(['connection']);
      throw pgError('42501');
    },
  });
  const deniedAnswer = await refusal(denied);
  assert.equal(deniedAnswer.status, 403);
  assert.deepEqual(deniedAnswer.body, {
    message: 'This action requires additional permission.',
    error: 'Forbidden',
    statusCode: 403,
  });
  assert.deepEqual(names(denied.log), ['connection']);

  for (const detail of ['credential-changed', 'connection-disconnected']) {
    const changed = port({
      refresh: async () => {
        changed.log.push(['refresh']);
        throw pgError('P0001', detail);
      },
    });
    const changedAnswer = await refusal(changed);
    assert.equal(changedAnswer.status, 409, detail);
    assert.deepEqual(changedAnswer.body, { reason: detail });
    assert.deepEqual(names(changed.log), ['connection', 'refresh'], detail);
  }

  const failed = port({
    tree: async () => {
      failed.log.push(['tree']);
      throw new Error('store down');
    },
  });
  const failedAnswer = await refusal(failed);
  assert.equal(failedAnswer.status, 503);
  assert.deepEqual(failedAnswer.body, { reason: 'access-store-unavailable' });
  assert.deepEqual(names(failed.log), ['connection', 'refresh', 'tree']);
});

test('G12: a refused refresh start answers 403 and reads no tree', async () => {
  const double = port({
    refresh: async () => {
      double.log.push(['refresh']);
      throw new ForbiddenException(
        'This action requires additional permission.',
      );
    },
  });
  const answer = await refusal(double);
  assert.equal(answer.status, 403);
  assert.deepEqual(names(double.log), ['connection', 'refresh']);
});

test('G5: a failed execution answers denied for the two grant codes and unavailable otherwise', async () => {
  for (const [code, state] of [
    ['delegation-not-authorized', 'denied'],
    ['scope-mismatch', 'denied'],
    ['network-failure', 'unavailable'],
    ['quota', 'unavailable'],
  ]) {
    const double = port({
      refresh: async () => {
        double.log.push(['refresh']);
        return { status: 'failed', failure: code, timedOut: false, jobId: JOB };
      },
      tree: async () => {
        double.log.push(['tree']);
        return { hierarchy: { ...HIERARCHY, failure: code }, units: UNITS };
      },
    });
    const answer = await new OrgUnitRefresh(double).refresh(
      session,
      CORRELATION,
    );
    assert.equal(answer.state, state, code);
    assert.equal(answer.hierarchy.failure, code);
    assert.equal(orgUnitRefreshSchema.safeParse(answer).success, true);
  }
});

test('G5: a failed execution without a hierarchy row answers the zero row of Ruling 8', async () => {
  const double = port({
    refresh: async () => {
      double.log.push(['refresh']);
      return {
        status: 'failed',
        failure: 'delegation-not-authorized',
        timedOut: false,
        jobId: JOB,
      };
    },
    tree: async () => {
      double.log.push(['tree']);
      return { hierarchy: null, units: [] };
    },
  });
  const answer = await new OrgUnitRefresh(double).refresh(session, CORRELATION);
  assert.deepEqual(answer, {
    hierarchy: {
      revision: 0,
      refreshedAt: null,
      unitCount: 0,
      failure: 'delegation-not-authorized',
    },
    units: [],
    state: 'denied',
  });
});

test('a timeout answers a failed read with network-failure and the job keeps running', async () => {
  const double = port({
    refresh: async () => {
      double.log.push(['refresh']);
      return {
        status: 'timeout',
        failure: 'network-failure',
        timedOut: true,
        jobId: JOB,
      };
    },
    tree: async () => {
      double.log.push(['tree']);
      return { hierarchy: null, units: [] };
    },
  });
  const answer = await new OrgUnitRefresh(double).refresh(session, CORRELATION);
  assert.equal(answer.state, 'unavailable');
  assert.deepEqual(answer.hierarchy, {
    revision: 0,
    refreshedAt: null,
    unitCount: 0,
    failure: 'network-failure',
  });
  assert.equal(orgUnitRefreshSchema.safeParse(answer).success, true);
});

test('a timeout with an existing hierarchy keeps its units and timestamps and answers network-failure (R7)', async () => {
  const double = port({
    refresh: async () => {
      double.log.push(['refresh']);
      return {
        status: 'timeout',
        failure: 'network-failure',
        timedOut: true,
        jobId: JOB,
      };
    },
    tree: async () => {
      double.log.push(['tree']);
      return { hierarchy: HIERARCHY, units: UNITS };
    },
  });
  const answer = await new OrgUnitRefresh(double).refresh(session, CORRELATION);
  assert.equal(answer.state, 'unavailable');
  assert.deepEqual(answer.hierarchy, {
    ...HIERARCHY,
    failure: 'network-failure',
  });
  assert.deepEqual(answer.units, UNITS);
  assert.equal(orgUnitRefreshSchema.safeParse(answer).success, true);
});

test('a completed refresh answers the cache and starts no follow-up job', async () => {
  const double = port();
  await new OrgUnitRefresh(double).refresh(session, CORRELATION);
  assert.equal(names(double.log).includes('startFullSyncs'), false);
  assert.deepEqual(names(double.log), ['connection', 'refresh', 'tree']);
});

test('R6: the answer passes orgUnitRefreshSchema and holds no envelope, credential ID, or token', async () => {
  const answer = await new OrgUnitRefresh(port()).refresh(session, CORRELATION);
  assert.equal(orgUnitRefreshSchema.safeParse(answer).success, true);
  const text = JSON.stringify(answer);
  for (const secret of ['envelope', 'credentialId', 'token'])
    assert.equal(text.includes(secret), false, secret);
  assert.deepEqual(Object.keys(answer).sort(), ['hierarchy', 'state', 'units']);
  assert.equal(
    refreshRefusal(pgError('42501')) instanceof ForbiddenException,
    true,
  );
});
