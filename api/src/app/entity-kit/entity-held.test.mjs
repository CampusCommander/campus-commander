import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createJobFileStore, jobConfigPath } from '@campus/job-files';
import { maximumJobConfigBytes } from '../jobs/job-execution-reads.ts';
import { EntityHeld } from './entity-held.ts';

const customer = 'C0123456';

async function withStore(run) {
  const root = await mkdtemp(join(tmpdir(), 'cc-held-'));
  try {
    const store = await createJobFileStore({ location: root });
    await run({ root, store });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const config = (ids, batchSize = 2, dataKey = 'devices') => ({
  batchSize,
  data: { [dataKey]: ids.map((id) => ({ [id]: {} })) },
});

const writeConfig = (store, jobId, ids, options = {}) =>
  store.writeJson(
    jobConfigPath(jobId),
    config(ids, options.batchSize ?? 2, options.dataKey ?? 'devices'),
    1_000_000,
  );

function reader(executions) {
  const calls = [];
  const query = async (text, values) => {
    calls.push({ text, values });
    const [owner, types, step] = values;
    return {
      rows: executions
        .filter(
          (item) => item.customer === undefined || item.customer === owner,
        )
        .filter((item) => types.includes(item.type) && Boolean(step))
        .map((item) => ({
          job_id: item.jobId,
          execution_id: item.executionId,
          type: item.type,
          batch_size: item.batchSize,
          target_count: item.targetCount,
          released: item.released ?? [],
        })),
    };
  };
  return { query, calls };
}

test('G1: a released batch leaves its items out and the remaining held items mark stale', async () => {
  await withStore(async ({ store }) => {
    const jobId = randomUUID();
    await writeConfig(store, jobId, ['d1', 'd2', 'd3', 'd4', 'd5']);
    const db = reader([
      {
        jobId,
        executionId: randomUUID(),
        type: 'deviceUpdate',
        batchSize: 2,
        targetCount: 5,
        released: [0],
      },
    ]);
    const held = new EntityHeld({
      entity: 'device',
      query: db.query,
      store: async () => store,
    });
    assert.deepEqual(
      await held.heldIds(customer, ['d1', 'd2', 'd3', 'd4', 'd5', 'd9']),
      ['d3', 'd4', 'd5'],
    );
    assert.match(db.calls[0].text, /cc\.entity_held_executions/);
    assert.deepEqual(db.calls[0].values, [
      customer,
      ['deviceSync', 'deviceUpdate', 'deviceStatus', 'deviceImportApply'],
      'updateEntityCache',
    ]);
  });
});

test('G4: other job types hold no row and a device job marks no user row', async () => {
  await withStore(async ({ store }) => {
    const otherTypes = [
      ['deviceCommand', 'device'],
      ['deviceExport', 'device'],
      ['deviceFullSync', 'device'],
      ['deviceImportValidate', 'device'],
      ['userFullSync', 'user'],
      ['userSchemaChange', 'user'],
    ];
    const executions = [];
    const wanted = [];
    for (const [type, grid] of otherTypes) {
      const jobId = randomUUID();
      const id = `${grid}-${type}`;
      wanted.push(id);
      await store.writeJson(
        jobConfigPath(jobId),
        {
          batchSize: 2,
          data: {
            devices: [{ [id]: {} }],
            users: [{ [id]: {} }],
          },
        },
        1_000_000,
      );
      executions.push({
        jobId,
        executionId: randomUUID(),
        type,
        batchSize: 2,
        targetCount: 1,
      });
    }
    const deviceJob = randomUUID();
    await store.writeJson(
      jobConfigPath(deviceJob),
      {
        batchSize: 2,
        data: { devices: [{ 'held-d1': {} }], users: [{ 'held-u1': {} }] },
      },
      1_000_000,
    );
    executions.push({
      jobId: deviceJob,
      executionId: randomUUID(),
      type: 'deviceUpdate',
      batchSize: 2,
      targetCount: 1,
    });
    wanted.push('held-d1', 'held-u1');

    const deviceDb = reader(executions);
    const deviceHeld = new EntityHeld({
      entity: 'device',
      query: deviceDb.query,
      store: async () => store,
    });
    assert.deepEqual(await deviceHeld.heldIds(customer, wanted), ['held-d1']);

    const userDb = reader(executions);
    const userHeld = new EntityHeld({
      entity: 'user',
      query: userDb.query,
      store: async () => store,
    });
    assert.deepEqual(await userHeld.heldIds(customer, wanted), []);
  });
});

test('a running account job holds its users until their cache batch ends, and it holds no device', async () => {
  await withStore(async ({ store }) => {
    const jobId = randomUUID();
    const ids = ['u1', 'u2', 'u3'];
    await writeConfig(store, jobId, ids, { dataKey: 'users' });
    const heldOf = async (entity, released) => {
      const db = reader([
        {
          jobId,
          executionId: randomUUID(),
          type: 'userAccountAction',
          batchSize: 2,
          targetCount: 3,
          released,
        },
      ]);
      const held = await new EntityHeld({
        entity,
        query: db.query,
        store: async () => store,
      }).heldIds(customer, ids);
      assert.equal(db.calls[0].values[2], 'updateEntityCache');
      return held;
    };
    assert.deepEqual(await heldOf('user', []), ids);
    assert.deepEqual(await heldOf('user', [0]), ['u3']);
    assert.deepEqual(await heldOf('user', [0, 1]), []);
    assert.deepEqual(await heldOf('device', []), []);
  });
});

test('S5-B6 a user of a running user import reads as held until its cache batch ends', async () => {
  await withStore(async ({ store }) => {
    const jobId = randomUUID();
    const ids = ['import-u1', 'import-u2', 'import-u3'];
    await writeConfig(store, jobId, ids, { dataKey: 'users' });
    const heldOf = async (entity, released) => {
      const db = reader([
        {
          jobId,
          executionId: randomUUID(),
          type: 'userImportApply',
          batchSize: 2,
          targetCount: 3,
          released,
        },
      ]);
      const held = await new EntityHeld({
        entity,
        query: db.query,
        store: async () => store,
      }).heldIds(customer, ids);
      assert.equal(db.calls[0].values[2], 'updateEntityCache');
      if (entity === 'user')
        assert.ok(db.calls[0].values[1].includes('userImportApply'));
      return held;
    };
    assert.deepEqual(await heldOf('user', []), ids);
    assert.deepEqual(await heldOf('user', [0]), ['import-u3']);
    assert.deepEqual(await heldOf('user', [0, 1]), []);
    assert.deepEqual(await heldOf('device', []), []);
  });
});

test('the type map is a parameter', async () => {
  await withStore(async ({ store }) => {
    const jobId = randomUUID();
    await writeConfig(store, jobId, ['d1']);
    const db = reader([
      {
        jobId,
        executionId: randomUUID(),
        type: 'customHeldType',
        batchSize: 2,
        targetCount: 1,
      },
    ]);
    const held = new EntityHeld({
      entity: 'device',
      typeMap: {
        device: {
          types: ['customHeldType'],
          dataKey: 'devices',
          step: 'customRelease',
        },
      },
      query: db.query,
      store: async () => store,
    });
    assert.deepEqual(await held.heldIds(customer, ['d1']), ['d1']);
    assert.deepEqual(db.calls[0].values, [
      customer,
      ['customHeldType'],
      'customRelease',
    ]);
  });
});

test('G6: three reads of one running job read its jobConfig once', async () => {
  await withStore(async ({ store }) => {
    const jobId = randomUUID();
    await writeConfig(store, jobId, ['d1', 'd2', 'd3', 'd4', 'd5'], {
      dataKey: 'users',
    });
    const reads = [];
    const spy = {
      ...store,
      readJson: async (path, maxBytes) => {
        reads.push({ path, maxBytes });
        return store.readJson(path, maxBytes);
      },
    };
    const db = reader([
      {
        jobId,
        executionId: randomUUID(),
        type: 'userSync',
        batchSize: 2,
        targetCount: 5,
      },
    ]);
    const held = new EntityHeld({
      entity: 'user',
      query: db.query,
      store: async () => spy,
    });
    assert.deepEqual(await held.heldIds(customer, ['d1', 'd2']), ['d1', 'd2']);
    assert.deepEqual(await held.heldIds(customer, ['d1', 'd2']), ['d1', 'd2']);
    assert.deepEqual(await held.heldIds(customer, ['d3', 'd5']), ['d3', 'd5']);
    assert.equal(reads.length, 1);
    assert.equal(reads[0].path, jobConfigPath(jobId));
    assert.equal(reads[0].maxBytes, maximumJobConfigBytes);
  });
});

test('G7: a SQL fault, a missing jobConfig, an oversized jobConfig, and a bad schema mark no row and do not throw', async () => {
  await withStore(async ({ root, store }) => {
    const jobId = randomUUID();
    const execution = {
      jobId,
      executionId: randomUUID(),
      type: 'deviceUpdate',
      batchSize: 2,
      targetCount: 1,
    };
    const brokenQuery = async () => {
      throw new Error('SQL down');
    };
    const sqlFault = new EntityHeld({
      entity: 'device',
      query: brokenQuery,
      store: async () => store,
    });
    assert.deepEqual(await sqlFault.heldIds(customer, ['d1']), []);

    const missing = new EntityHeld({
      entity: 'device',
      query: reader([execution]).query,
      store: async () => store,
    });
    assert.deepEqual(await missing.heldIds(customer, ['d1']), []);

    await writeConfig(store, jobId, ['d1']);
    const oversized = new EntityHeld({
      entity: 'device',
      query: reader([execution]).query,
      store: async () => store,
    });
    const configPath = join(root, 'jobs', jobId, 'jobConfig.json');
    await chmod(configPath, 0o600);
    await truncate(configPath, maximumJobConfigBytes + 1);
    assert.deepEqual(await oversized.heldIds(customer, ['d1']), []);

    const badJob = randomUUID();
    await store.writeJson(
      jobConfigPath(badJob),
      { data: { devices: 'not-an-array' } },
      1_000_000,
    );
    const badSchema = new EntityHeld({
      entity: 'device',
      query: reader([
        {
          ...execution,
          jobId: badJob,
          executionId: randomUUID(),
        },
      ]).query,
      store: async () => store,
    });
    assert.deepEqual(await badSchema.heldIds(customer, ['d1']), []);
  });
});
