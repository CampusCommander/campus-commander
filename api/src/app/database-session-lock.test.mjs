import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import esbuild from 'esbuild';

/**
 * The session lock of `DatabaseService.transaction` (card S5-B8; review round 3, R90).
 *
 * A client that may hold the session lock never returns to the pool. Rollback releases no session
 * lock, and a lock request without an answer can hold the lock on the server. An unlock failure
 * after a committed transaction answers as a database error, so the caller starts no work. A
 * failed `BEGIN` whose reply can be uncertain rolls back before the next checkout, and a client
 * whose rollback fails is discarded.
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

const { DatabaseService } = await import('./database/database.service.ts');

const LOCK = '7240173008';

/** A pool whose one client tracks whether it holds the session lock at release. */
function poolWith(options = {}) {
  const statements = [];
  const clients = [];
  const idle = [];
  const destroyed = [];
  const pool = {
    async query(text, values) {
      statements.push({ client: 'pool', text, values });
      return { rows: [] };
    },
    async connect() {
      let held = false;
      const client = {
        id: clients.length + 1,
        get held() {
          return held;
        },
        async query(text, values) {
          statements.push({ client: client.id, text, values });
          if (text.includes('pg_advisory_lock(')) {
            if (options.lockThrows) {
              // The server can grant the lock before the client stops waiting for the answer.
              if (options.grantBeforeTimeout) held = true;
              throw options.lockThrows;
            }
            held = true;
            return { rows: [] };
          }
          if (text.includes('pg_advisory_unlock(')) {
            if (options.unlockThrows) throw options.unlockThrows;
            held = false;
            return { rows: [{ pg_advisory_unlock: true }] };
          }
          if (text === 'COMMIT' && options.commitThrows)
            throw options.commitThrows;
          return { rows: [] };
        },
        release(error) {
          if (error) destroyed.push({ client, error, held });
          else idle.push({ client, held });
        },
      };
      clients.push(client);
      return client;
    },
  };
  return { pool, statements, clients, idle, destroyed };
}

function serviceOver(state) {
  const service = new DatabaseService({ deployment: undefined });
  service.pool = state.pool;
  return service;
}

/**
 * A one-connection pool that models a server transaction and reuses an idle client like `pg.Pool`.
 * The server receives `BEGIN` before the driver can lose its reply, so a rejected reply still
 * opens the transaction. `COMMIT` and `ROLLBACK` clear it. A release with an error destroys the
 * client, so the next checkout creates a new one.
 */
function transactionPool(options = {}) {
  const statements = [];
  const clients = [];
  const idle = [];
  const destroyed = [];
  const pool = {
    async connect() {
      const entry = idle.shift();
      if (entry) return entry.client;
      const id = clients.length + 1;
      const client = {
        id,
        held: false,
        inTransaction: false,
        async query(text, values) {
          statements.push({ client: id, text, values });
          if (text.includes('pg_advisory_lock(')) {
            client.held = true;
            return { rows: [] };
          }
          if (text.includes('pg_advisory_unlock(')) {
            client.held = false;
            return { rows: [{ pg_advisory_unlock: true }] };
          }
          if (text === 'BEGIN') {
            client.inTransaction = true;
            if (options.beginReplyThrows) throw options.beginReplyThrows;
            return { rows: [] };
          }
          if (text === 'COMMIT') {
            client.inTransaction = false;
            return { rows: [] };
          }
          if (text === 'ROLLBACK') {
            if (options.rollbackThrows) throw options.rollbackThrows;
            client.inTransaction = false;
            return { rows: [] };
          }
          return { rows: [] };
        },
        release(error) {
          if (error) destroyed.push({ client, error, held: client.held });
          else idle.push({ client, held: client.held });
        },
      };
      clients.push(client);
      return client;
    },
  };
  return { pool, statements, clients, idle, destroyed };
}

/** No client returns to the pool while it may hold the session lock. */
function assertNoLockedIdle(state) {
  assert.equal(
    state.idle.some((entry) => entry.held),
    false,
    'A client returned to the pool with the session lock.',
  );
  assert.equal(
    state.clients.length,
    state.idle.length + state.destroyed.length,
  );
}

test('S5-B8 session lock a committed transaction unlocks and returns a clean client', async () => {
  const state = poolWith();
  const before = [];
  const answer = await serviceOver(state).transaction(
    async (client) => {
      await client.query('SELECT work');
      return 'done';
    },
    {
      sessionLockKey: LOCK,
      beforeBegin: async (client) => {
        await client.query('SELECT preflight');
        before.push(1);
      },
    },
  );
  assert.equal(answer, 'done');
  assert.equal(before.length, 1);
  assert.deepEqual(
    state.statements.map((entry) => entry.text),
    [
      'SELECT pg_advisory_lock($1::bigint)',
      'SELECT preflight',
      'BEGIN',
      'SELECT work',
      'COMMIT',
      'SELECT pg_advisory_unlock($1::bigint)',
    ],
  );
  assert.equal(state.destroyed.length, 0);
  assert.equal(state.idle.length, 1);
  assert.equal(state.idle[0].held, false);
  assertNoLockedIdle(state);
});

test('S5-B8 session lock a rollback unlocks, keeps its error, and returns a clean client', async () => {
  const state = poolWith();
  const failure = new Error('work refused');
  await assert.rejects(
    serviceOver(state).transaction(
      async (client) => {
        await client.query('SELECT work');
        throw failure;
      },
      { sessionLockKey: LOCK },
    ),
    (error) => error === failure,
  );
  assert.equal(
    state.statements.some((entry) => entry.text === 'ROLLBACK'),
    true,
  );
  assert.equal(
    state.statements.some((entry) => entry.text.includes('pg_advisory_unlock')),
    true,
  );
  assert.equal(state.destroyed.length, 0);
  assert.equal(state.idle.length, 1);
  assert.equal(state.idle[0].held, false);
  assertNoLockedIdle(state);
});

test('S5-B8 session lock a thrown beforeBegin keeps its error and releases the lock', async () => {
  const state = poolWith();
  const failure = new Error('preflight refused');
  await assert.rejects(
    serviceOver(state).transaction(async () => 'never', {
      sessionLockKey: LOCK,
      beforeBegin: async (client) => {
        await client.query('SELECT preflight');
        throw failure;
      },
    }),
    (error) => error === failure,
  );
  assert.equal(
    state.statements.some((entry) => entry.text === 'BEGIN'),
    false,
  );
  assert.equal(
    state.statements.some((entry) => entry.text.includes('pg_advisory_unlock')),
    true,
  );
  assert.equal(state.destroyed.length, 0);
  assert.equal(state.idle.length, 1);
  assert.equal(state.idle[0].held, false);
  assertNoLockedIdle(state);
});

test('S5-B8 session lock an unlock error after commit answers the database error and discards the client', async () => {
  const state = poolWith({ unlockThrows: new Error('Query read timeout') });
  let ran = false;
  await assert.rejects(
    serviceOver(state).transaction(
      async (client) => {
        await client.query('SELECT work');
        ran = true;
        return 'committed';
      },
      { sessionLockKey: LOCK },
    ),
    (error) =>
      error.message === 'The session lock could not be released.' &&
      error.cause?.message === 'Query read timeout',
  );
  assert.equal(ran, true);
  assert.equal(
    state.statements.some((entry) => entry.text === 'COMMIT'),
    true,
  );
  assert.equal(state.destroyed.length, 1);
  assert.equal(state.destroyed[0].held, true);
  assert.equal(state.idle.length, 0);
  assertNoLockedIdle(state);
});

test('S5-B8 session lock an unlock error after a rollback keeps the original error and discards the client', async () => {
  const state = poolWith({ unlockThrows: new Error('connection lost') });
  const failure = new Error('work refused');
  await assert.rejects(
    serviceOver(state).transaction(
      async () => {
        throw failure;
      },
      { sessionLockKey: LOCK },
    ),
    (error) => error === failure,
  );
  assert.equal(state.destroyed.length, 1);
  assert.equal(state.destroyed[0].held, true);
  assert.equal(state.idle.length, 0);
  assertNoLockedIdle(state);
});

test('S5-B8 session lock a lock request whose answer timed out discards the client even after a grant', async () => {
  for (const grantBeforeTimeout of [false, true]) {
    const state = poolWith({
      lockThrows: new Error('Query read timeout'),
      grantBeforeTimeout,
    });
    const result = await serviceOver(state)
      .transaction(async () => 'never', { sessionLockKey: LOCK })
      .then(
        () => assert.fail('The uncertain acquisition answers.'),
        (error) => error,
      );
    assert.equal(result.message, 'Query read timeout');
    assert.equal(
      state.statements.some((entry) => entry.text === 'BEGIN'),
      false,
    );
    assert.equal(
      state.statements.some((entry) => entry.text === 'ROLLBACK'),
      false,
      'A rollback would wait behind the unanswered lock request.',
    );
    assert.equal(
      state.statements.some((entry) =>
        entry.text.includes('pg_advisory_unlock'),
      ),
      false,
    );
    assert.equal(state.destroyed.length, 1);
    assert.equal(state.destroyed[0].held, grantBeforeTimeout);
    assert.equal(state.idle.length, 0);
    assertNoLockedIdle(state);
  }
});

test('S5-B8 session lock an unlock error after a thrown beforeBegin keeps the original error and discards the client', async () => {
  const state = poolWith({ unlockThrows: new Error('connection lost') });
  const failure = new Error('preflight refused');
  await assert.rejects(
    serviceOver(state).transaction(async () => 'never', {
      sessionLockKey: LOCK,
      beforeBegin: async () => {
        throw failure;
      },
    }),
    (error) => error === failure,
  );
  assert.equal(state.destroyed.length, 1);
  assert.equal(state.destroyed[0].held, true);
  assert.equal(state.idle.length, 0);
  assertNoLockedIdle(state);
});

const UNCERTAIN_BEGIN_MODES = [
  ['ordinary', {}, ['BEGIN', 'ROLLBACK']],
  ['replayable', { replayable: true }, ['BEGIN', 'ROLLBACK']],
  [
    'locked',
    {
      sessionLockKey: LOCK,
      beforeBegin: async (client) => {
        await client.query('SELECT preflight');
      },
    },
    [
      'SELECT pg_advisory_lock($1::bigint)',
      'SELECT preflight',
      'BEGIN',
      'ROLLBACK',
      'SELECT pg_advisory_unlock($1::bigint)',
    ],
  ],
];

for (const [mode, options, expected] of UNCERTAIN_BEGIN_MODES) {
  test(`S5-B8 session lock an uncertain BEGIN reply rolls back before the next checkout (${mode})`, async () => {
    const failure = new Error('Query read timeout');
    const state = transactionPool({ beginReplyThrows: failure });
    let ran = false;
    await assert.rejects(
      serviceOver(state).transaction(async () => {
        ran = true;
        return 'never';
      }, options),
      (error) => error === failure,
    );
    assert.equal(ran, false, 'The callback runs not after an uncertain BEGIN.');
    assert.ok(
      isDeepStrictEqual(
        state.statements.map((entry) => entry.text),
        expected,
      ),
      'A rollback follows the failed BEGIN before the unlock and release.',
    );
    assert.equal(state.destroyed.length, 0);
    assert.equal(state.idle.length, 1);
    assert.equal(state.idle[0].held, false);
    const next = await state.pool.connect();
    assert.equal(
      next.inTransaction,
      false,
      'The next checkout has no open transaction.',
    );
    assert.equal(next.id, 1, 'The confirmed rollback reuses the clean client.');
    assert.equal(
      next.held,
      false,
      'No session lock reaches the next checkout.',
    );
  });
}

for (const [mode, options, expected] of UNCERTAIN_BEGIN_MODES) {
  test(`S5-B8 session lock an uncertain BEGIN reply whose rollback fails discards the client (${mode})`, async () => {
    const failure = new Error('Query read timeout');
    const rollbackFailure = new Error('connection lost');
    const state = transactionPool({
      beginReplyThrows: failure,
      rollbackThrows: rollbackFailure,
    });
    let ran = false;
    await assert.rejects(
      serviceOver(state).transaction(async () => {
        ran = true;
        return 'never';
      }, options),
      (error) => error === failure,
      'The original BEGIN error answers.',
    );
    assert.equal(ran, false, 'The callback runs not after an uncertain BEGIN.');
    assert.equal(state.destroyed.length, 1, 'The client is discarded.');
    assert.equal(state.idle.length, 0);
    assert.equal(
      state.destroyed[0].error.message,
      'The transaction could not be rolled back.',
    );
    assert.equal(state.destroyed[0].error.cause, rollbackFailure);
    assert.equal(state.destroyed[0].client.inTransaction, true);
    const next = await state.pool.connect();
    assert.equal(next.id, 2, 'The next checkout takes a new client.');
    assert.equal(
      next.inTransaction,
      false,
      'The next checkout has no open transaction.',
    );
    assert.equal(next.held, false);
    assert.ok(
      state.statements.some((entry) => entry.text === 'ROLLBACK'),
      'The service attempted to confirm the rollback.',
    );
  });
}

const FAILURE_BEFORE_BEGIN_MODES = [
  ['ordinary', {}, ['SELECT preflight']],
  ['replayable', { replayable: true }, ['SELECT preflight']],
  [
    'locked',
    { sessionLockKey: LOCK },
    [
      'SELECT pg_advisory_lock($1::bigint)',
      'SELECT preflight',
      'SELECT pg_advisory_unlock($1::bigint)',
    ],
  ],
];

for (const [mode, baseOptions, expected] of FAILURE_BEFORE_BEGIN_MODES) {
  test(`S5-B8 session lock a beforeBegin failure sends no rollback before the next checkout (${mode})`, async () => {
    const failure = new Error('preflight refused');
    const state = transactionPool();
    let ran = false;
    await assert.rejects(
      serviceOver(state).transaction(
        async () => {
          ran = true;
          return 'never';
        },
        {
          ...baseOptions,
          beforeBegin: async (client) => {
            await client.query('SELECT preflight');
            throw failure;
          },
        },
      ),
      (error) => error === failure,
    );
    assert.equal(ran, false);
    assert.ok(
      isDeepStrictEqual(
        state.statements.map((entry) => entry.text),
        expected,
      ),
      'A failure before BEGIN sends neither BEGIN nor ROLLBACK.',
    );
    assert.equal(state.idle.length, 1);
    assert.equal(state.idle[0].held, false);
    assert.equal(state.destroyed.length, 0);
    const next = await state.pool.connect();
    assert.equal(next.inTransaction, false);
    assert.equal(next.id, 1, 'The clean client returns to the pool.');
    assert.equal(next.held, false);
  });
}

test('S5-B8 session lock a transaction without a session lock takes no advisory statement', async () => {
  const state = poolWith();
  const answer = await serviceOver(state).transaction(async (client) => {
    await client.query('SELECT work');
    return 'done';
  });
  assert.equal(answer, 'done');
  assert.equal(
    state.statements.some((entry) => entry.text.includes('pg_advisory')),
    false,
  );
  assert.equal(state.idle.length, 1);
  assert.equal(state.destroyed.length, 0);
  assertNoLockedIdle(state);
});
