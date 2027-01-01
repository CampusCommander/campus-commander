import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import esbuild from 'esbuild';

/**
 * The session lock of `DatabaseService.transaction` (card S5-B8; review round 3, R90).
 *
 * A client that may hold the session lock never returns to the pool. Rollback releases no session
 * lock, and a lock request without an answer can hold the lock on the server. An unlock failure
 * after a committed transaction answers as a database error, so the caller starts no work.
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
