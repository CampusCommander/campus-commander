import assert from 'node:assert/strict';
import test from 'node:test';
import { JobService } from './job-service.ts';

/**
 * The removed category start path of slice 8a (A9). A typed `userSchemaChange` job starts through
 * `JobStart` and the generic `job_execution` flow, so `JobService` neither admits nor starts the
 * old category flow. The value start path stays until card 8b.
 */

const CUSTOMER = 'C0123456';
const JOB = '11111111-1111-4111-8111-111111111111';
const TOKEN = '33333333-3333-4333-8333-333333333333';
const CORRELATION = '44444444-4444-4444-8444-444444444444';

function databaseOf(routes) {
  const calls = [];
  return {
    calls,
    connection: {
      async query(text, values = []) {
        calls.push({ text, values });
        for (const [fragment, answer] of routes)
          if (text.includes(fragment))
            return { rows: (await answer(values, text)) ?? [] };
        return { rows: [] };
      },
    },
  };
}

function orchestrationOf() {
  const calls = [];
  return {
    calls,
    async startDeviceUpdateReconcile(input) {
      calls.push({ name: 'startDeviceUpdateReconcile', input });
      return 'execution-device';
    },
    async startUserAttributeUpdate(input) {
      calls.push({ name: 'startUserAttributeUpdate', input });
      return 'execution-value';
    },
  };
}

function serviceOf(database, orchestration) {
  return new JobService({
    database,
    cache: {
      async publish() {
        return undefined;
      },
      async increment() {
        return undefined;
      },
    },
    orchestration,
    storage: {
      async openRead() {
        throw new Error('No artifact is read.');
      },
      async stageStreamWithin() {
        throw new Error('No artifact is staged.');
      },
      async discardStaged() {
        return true;
      },
    },
    transaction: async () => {
      throw new Error('No transaction opens.');
    },
  });
}

test('a recovered category admission starts no flow in JobService', async () => {
  const admitted = {
    jobId: JOB,
    displayId: 'CAT-001',
    dispatchToken: TOKEN,
    correlationId: CORRELATION,
    targetCount: 1,
    kind: 'user-schema-change',
  };
  const database = databaseOf([
    ['SELECT COALESCE(max(publication_id),0)', () => [{ value: '0' }]],
    ['SELECT cc.recover_device_file_jobs', () => [{ result: { failed: [] } }]],
    [
      'SELECT cc.recover_user_attribute_jobs',
      () => [{ result: { starts: [admitted] } }],
    ],
    ['SELECT p.publication_id,p.job_id', () => []],
  ]);
  const orchestration = orchestrationOf();
  const service = serviceOf(database, orchestration);
  await service.recover(CUSTOMER);
  assert.deepEqual(orchestration.calls, []);
  assert.equal(
    database.calls.some((call) =>
      call.text.includes(['startUser', 'SchemaChange'].join('')),
    ),
    false,
  );
});

test('a tick ignores an untyped category admission and starts no flow', async () => {
  const admitted = {
    jobId: JOB,
    displayId: 'CAT-002',
    dispatchToken: TOKEN,
    correlationId: CORRELATION,
    targetCount: 1,
    kind: 'user-schema-change',
  };
  const database = databaseOf([
    [
      'SELECT DISTINCT j.customer_id FROM cc.jobs j',
      () => [{ customer_id: CUSTOMER }],
    ],
    ['SELECT COALESCE(max(publication_id),0)', () => [{ value: '0' }]],
    ['SELECT cc.recover_device_file_jobs', () => [{ result: { failed: [] } }]],
    [
      'SELECT cc.recover_user_attribute_jobs',
      () => [{ result: { starts: [] } }],
    ],
    ['SELECT cc.admit_device_update_job', () => [{ result: admitted }]],
    ['SELECT p.publication_id,p.job_id', () => []],
    ['SELECT cc.recover_job_batches', () => [{ result: [] }]],
    ['SELECT cc.reserve_job_batches', () => [{ result: [] }]],
    ['SELECT cc.expire_job_details()', () => [{ result: 0 }]],
  ]);
  const orchestration = orchestrationOf();
  const service = serviceOf(database, orchestration);
  await service.tick();
  assert.deepEqual(orchestration.calls, []);
  assert.equal(
    database.calls.some((call) =>
      call.text.includes('cc.record_user_schema_change_start'),
    ),
    false,
  );
});
