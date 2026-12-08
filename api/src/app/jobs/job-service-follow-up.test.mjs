import assert from 'node:assert/strict';
import test from 'node:test';
import { JobService } from './job-service.ts';

// The E9 sync follow-up step of the tick (S1 design 3.10, EC18). Each test names its guard of
// scope item 7. The fake database and orchestration follow job-service.test.mjs:19-76, and the
// suite does not import that file.

const CUSTOMER = 'C0123456';
const OTHER = 'C0654321';
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A database that answers one programmed result for each statement it matches. */
const databaseOf = (routes) => {
  const calls = [];
  return {
    calls,
    connection: {
      query: async (text, values = []) => {
        calls.push({ text, values });
        for (const [matches, answer] of routes) {
          if (text.includes(matches)) {
            const rows = await answer(values, text);
            return { rows: rows ?? [] };
          }
        }
        throw new Error(`Unexpected statement: ${text}`);
      },
    },
  };
};

const cacheOf = () => {
  const calls = [];
  const record =
    (name) =>
    async (...values) => {
      calls.push({ name, values });
      return 1;
    };
  return { calls, publish: record('publish'), increment: record('increment') };
};

const orchestrationOf = (overrides = {}) => {
  const calls = [];
  const call = (name, answer) => async (input) => {
    calls.push({ name, input });
    if (answer) return answer(input);
    return `${name}-execution`;
  };
  return {
    calls,
    startDeviceUpdateReconcile: call(
      'startDeviceUpdateReconcile',
      overrides.startDeviceUpdateReconcile,
    ),
    startJobBatchPoll: call('startJobBatchPoll', overrides.startJobBatchPoll),
    startUserSchemaChange: call(
      'startUserSchemaChange',
      overrides.startUserSchemaChange,
    ),
    startUserAttributeUpdate: call(
      'startUserAttributeUpdate',
      overrides.startUserAttributeUpdate,
    ),
    startDeviceSync: call('startDeviceSync', overrides.startDeviceSync),
    startUserSync: call('startUserSync', overrides.startUserSync),
  };
};

/** One due mark as the runtime read answers it. */
const mark = (kind, customer = CUSTOMER) => ({ kind, customer_id: customer });

/**
 * A tick with no job customer: the expiry pass and then the follow-up step. Every database call of
 * the follow-up step is one of the three routes below, so an extra statement fails the test.
 */
const tickDatabase = ({
  due = [],
  reserve = () => ({ outcome: 'reserved' }),
  abandon = () => ({ outcome: 'abandoned' }),
} = {}) =>
  databaseOf([
    ['SELECT DISTINCT j.customer_id FROM cc.jobs j', () => []],
    ['SELECT cc.expire_job_details()', () => [{ result: 0 }]],
    [
      'FROM cc.device_sync_state s',
      typeof due === 'function' ? due : () => due,
    ],
    [
      'SELECT cc.reserve_sync_follow_up',
      (values) => [{ result: reserve(values) }],
    ],
    [
      'SELECT cc.abandon_sync_follow_up',
      (values) => [{ result: abandon(values) }],
    ],
  ]);

const serviceOf = ({ database, orchestration }) =>
  new JobService({ database, cache: cacheOf(), orchestration });

const callsOf = (database, statement) =>
  database.calls.filter((call) => call.text.includes(statement));

test('J1: a tick with no job customer reserves one due device mark and starts the device sync', async () => {
  // Preconditions: no job customer, one due device mark, and a reserve that answers reserved.
  const database = tickDatabase({ due: [mark('device')] });
  const orchestration = orchestrationOf();
  await serviceOf({ database, orchestration }).tick();
  const reserves = callsOf(database, 'cc.reserve_sync_follow_up');
  assert.equal(reserves.length, 1, 'The tick reserves the mark once.');
  const [customerId, kind, syncId, correlationId] = reserves[0].values;
  assert.equal(customerId, CUSTOMER);
  assert.equal(kind, 'device');
  assert.match(syncId, UUID);
  assert.match(correlationId, UUID);
  assert.deepEqual(orchestration.calls, [
    {
      name: 'startDeviceSync',
      input: { customerId: CUSTOMER, syncId, correlationId },
    },
  ]);
});

test('J2: a due user mark starts the user sync and never the device sync', async () => {
  // Preconditions: no job customer, one due user mark, and a reserve that answers reserved.
  const database = tickDatabase({ due: [mark('user')] });
  const orchestration = orchestrationOf();
  await serviceOf({ database, orchestration }).tick();
  const reserves = callsOf(database, 'cc.reserve_sync_follow_up');
  assert.equal(reserves.length, 1);
  const [customerId, kind, syncId, correlationId] = reserves[0].values;
  assert.equal(kind, 'user');
  assert.deepEqual(orchestration.calls, [
    {
      name: 'startUserSync',
      input: { customerId, syncId, correlationId },
    },
  ]);
  assert.equal(
    orchestration.calls.some((call) => call.name === 'startDeviceSync'),
    false,
    'No device sync starts for a user mark.',
  );
});

test('J3: none, running, refused, and disconnected start nothing and abandon nothing', async () => {
  for (const outcome of ['none', 'running', 'refused', 'disconnected']) {
    // Preconditions: no job customer, one due device mark, and a reserve that answers the outcome.
    const database = tickDatabase({
      due: [mark('device')],
      reserve: () => ({ outcome }),
    });
    const orchestration = orchestrationOf();
    await serviceOf({ database, orchestration }).tick();
    assert.equal(
      callsOf(database, 'cc.reserve_sync_follow_up').length,
      1,
      `${outcome}: the reserve runs once`,
    );
    assert.deepEqual(orchestration.calls, [], `${outcome}: no start runs`);
    assert.equal(
      callsOf(database, 'cc.abandon_sync_follow_up').length,
      0,
      `${outcome}: no abandon runs`,
    );
  }
});

test('J4: a throwing start abandons its own sync and the next mark still starts', async () => {
  // Preconditions: two due marks of different types, and a device start that throws.
  const database = tickDatabase({ due: [mark('device'), mark('user', OTHER)] });
  const orchestration = orchestrationOf({
    startDeviceSync: () => {
      throw new Error('The flow refused the start.');
    },
  });
  const service = serviceOf({ database, orchestration });
  await service.tick();
  const reserves = callsOf(database, 'cc.reserve_sync_follow_up');
  assert.equal(reserves.length, 2, 'Both marks reserve.');
  const [deviceCustomer, deviceKind, deviceSync] = reserves[0].values;
  assert.deepEqual([deviceCustomer, deviceKind], [CUSTOMER, 'device']);
  const abandons = callsOf(database, 'cc.abandon_sync_follow_up');
  assert.equal(abandons.length, 1, 'The failed start abandons once.');
  assert.deepEqual(abandons[0].values, [
    deviceCustomer,
    deviceKind,
    deviceSync,
  ]);
  assert.deepEqual(
    orchestration.calls.map((call) => call.name),
    ['startDeviceSync', 'startUserSync'],
    'The second mark still starts.',
  );
});

test('J5: a throwing due read, reserve, or abandon leaves the tick resolved, the other due mark still runs, and the next tick reads again', async () => {
  // A due read that throws on the first tick only: the tick resolves, and the next tick reads.
  let dueReads = 0;
  const dueDatabase = tickDatabase({
    due: () => {
      dueReads += 1;
      if (dueReads === 1) throw new Error('The due read failed.');
      return [];
    },
  });
  const dueService = serviceOf({
    database: dueDatabase,
    orchestration: orchestrationOf(),
  });
  await dueService.tick();
  assert.equal(dueReads, 1, 'The first tick resolved after the failed read.');
  await dueService.tick();
  assert.equal(dueReads, 2, 'The next tick reads the marks again.');

  // A reserve that throws on the first mark of the first tick only: the second due mark still
  // reserves and starts in the same tick, and the next tick reads both marks again.
  let reserveDueReads = 0;
  let reserveCalls = 0;
  const reserveDatabase = tickDatabase({
    due: () => {
      reserveDueReads += 1;
      return [mark('device'), mark('user', OTHER)];
    },
    reserve: () => {
      reserveCalls += 1;
      if (reserveCalls === 1) throw new Error('The reserve failed.');
      return { outcome: 'reserved' };
    },
  });
  const reserveOrchestration = orchestrationOf();
  const reserveService = serviceOf({
    database: reserveDatabase,
    orchestration: reserveOrchestration,
  });
  await reserveService.tick();
  assert.equal(reserveDueReads, 1, 'The first tick reads the due marks once.');
  assert.equal(
    reserveCalls,
    2,
    'The second mark reserves in the same tick as the failed first reserve.',
  );
  const reserves = callsOf(reserveDatabase, 'cc.reserve_sync_follow_up');
  const [secondCustomer, secondKind, secondSyncId, secondCorrelationId] =
    reserves[1].values;
  assert.deepEqual([secondCustomer, secondKind], [OTHER, 'user']);
  assert.deepEqual(
    reserveOrchestration.calls,
    [
      {
        name: 'startUserSync',
        input: {
          customerId: OTHER,
          syncId: secondSyncId,
          correlationId: secondCorrelationId,
        },
      },
    ],
    'The second mark starts in the same tick.',
  );
  await reserveService.tick();
  assert.equal(reserveDueReads, 2, 'The next tick reads the marks again.');
  assert.equal(reserveCalls, 4, 'The next tick reserves both marks.');
  assert.deepEqual(
    reserveOrchestration.calls.map((call) => call.name),
    ['startUserSync', 'startDeviceSync', 'startUserSync'],
    'The next tick starts both syncs.',
  );

  // A throwing start and a throwing abandon: the tick resolves, the abandon error is ignored,
  // and the next tick after the error reads the marks again.
  let abandonDueReads = 0;
  const abandonDatabase = tickDatabase({
    due: () => {
      abandonDueReads += 1;
      return [mark('user')];
    },
    reserve: () => ({ outcome: 'reserved' }),
    abandon: () => {
      throw new Error('The abandon failed.');
    },
  });
  const abandonOrchestration = orchestrationOf({
    startUserSync: () => {
      throw new Error('The flow failed.');
    },
  });
  const abandonService = serviceOf({
    database: abandonDatabase,
    orchestration: abandonOrchestration,
  });
  await abandonService.tick();
  assert.equal(
    callsOf(abandonDatabase, 'cc.abandon_sync_follow_up').length,
    1,
    'The abandon runs once and its failure does not escape the tick.',
  );
  assert.equal(abandonOrchestration.calls.length, 1);
  assert.equal(abandonDueReads, 1);
  await abandonService.tick();
  assert.equal(
    abandonDueReads,
    2,
    'The next tick after an abandon error reads the marks again.',
  );
  assert.equal(
    callsOf(abandonDatabase, 'cc.abandon_sync_follow_up').length,
    2,
    'The second tick abandons again.',
  );
});
