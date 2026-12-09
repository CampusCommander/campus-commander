import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import esbuild from 'esbuild';
import { requestMarked, runWithRequest, withoutMark } from './error-log.ts';

/**
 * The commit mark and the replayable transaction of OU slice S1 (S1 design 3.9, EC20).
 *
 * The real DatabaseService runs over a fake pool, so the mark follows the caller's context.
 * Transaction control, a refused statement, the principal read, and an audit row set no mark.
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
const { AuthService } = await import('./auth/auth.service.ts');

const principalId = '11111111-1111-4111-8111-111111111111';
const correlationId = '22222222-2222-4222-8222-222222222222';
const token = 'a'.repeat(64);
const sessionKey = `cc:auth:session:${createHash('sha256').update(token).digest('hex')}`;

function databaseService(pool) {
  const service = new DatabaseService({ deployment: undefined });
  service.pool = pool;
  return service;
}

function poolWith(respond = async () => ({ rows: [] })) {
  const statements = [];
  return {
    statements,
    async query(text, values) {
      statements.push({ text, values });
      return respond(text, values);
    },
  };
}

function clientWith(respond = async () => ({ rows: [] })) {
  const statements = [];
  return {
    statements,
    released: false,
    async query(text, values) {
      statements.push({ text, values });
      return respond(text, values);
    },
    release() {
      this.released = true;
    },
  };
}

function sessionCache() {
  const entry = {
    principalId,
    permissionVersion: 4,
    expiresAt: Date.now() + 60_000,
    csrfToken: 'b'.repeat(64),
    driveSubject: null,
  };
  return {
    async get(key) {
      return key === sessionKey ? JSON.stringify(entry) : null;
    },
    async expire() {
      return 1;
    },
    async exists() {
      return 1;
    },
  };
}

test('M1: a completed pool statement marks its request', async () => {
  const service = databaseService(poolWith());
  await runWithRequest({}, async () => {
    assert.equal(requestMarked(), false);
    await service.connection.query('SELECT 1');
    assert.equal(requestMarked(), true);
  });
});

test('M2: a completed transaction statement marks, and the rollback keeps the mark', async () => {
  const client = clientWith();
  const service = databaseService({
    query: async () => ({ rows: [] }),
    connect: async () => client,
  });
  await runWithRequest({}, async () => {
    await assert.rejects(
      service.transaction(async (inner) => {
        await inner.query('SELECT 1');
        throw new Error('stop');
      }),
      /stop/,
    );
    assert.equal(requestMarked(), true, 'The rollback keeps the mark.');
  });
  assert.deepEqual(
    client.statements.map((statement) => statement.text),
    ['BEGIN', 'SELECT 1', 'ROLLBACK'],
  );
});

test('M3: a transaction with no statement leaves no mark', async () => {
  for (const mode of ['commit', 'rollback']) {
    const client = clientWith();
    const service = databaseService({
      query: async () => ({ rows: [] }),
      connect: async () => client,
    });
    await runWithRequest({}, async () => {
      if (mode === 'commit') {
        assert.equal(await service.transaction(async () => 'ok'), 'ok');
      } else {
        await assert.rejects(
          service.transaction(async () => {
            throw new Error('stop');
          }),
          /stop/,
        );
      }
      assert.equal(requestMarked(), false, `The ${mode} leaves no mark.`);
    });
  }
});

test('M4: a refused statement leaves no mark', async () => {
  const service = databaseService({
    async query() {
      throw new Error('refused');
    },
  });
  await runWithRequest({}, async () => {
    await assert.rejects(service.connection.query('SELECT 1'), /refused/);
    assert.equal(requestMarked(), false);
  });
});

test('M5: an audit row through the pool and through a transaction client leaves no mark', async () => {
  const pool = poolWith();
  const client = clientWith();
  const service = databaseService({
    query: pool.query,
    connect: async () => client,
  });
  await runWithRequest({}, async () => {
    await service.audit('access-denied', correlationId, principalId);
    assert.equal(requestMarked(), false, 'The pool audit row sets no mark.');
    await service.transaction(async (inner) => {
      await service.audit(
        'access-denied',
        correlationId,
        principalId,
        undefined,
        inner,
      );
    });
    assert.equal(
      requestMarked(),
      false,
      'The transaction audit row sets no mark.',
    );
  });
});

test('M6: the principal read of authenticate leaves no mark', async () => {
  const pool = poolWith(async () => ({
    rows: [
      {
        id: principalId,
        display_name: 'Test person',
        permissions: ['identity:read'],
        permission_version: 4,
        grants: [],
        preferences: { theme: 'system', navigationCollapsed: false },
      },
    ],
  }));
  const service = new AuthService(
    { deployment: { phase: 3 }, auth: { sessionIdleSeconds: 1800 } },
    databaseService(pool),
    sessionCache(),
    {},
    {},
  );
  await runWithRequest({}, async () => {
    await service.authenticate(
      `__Host-cc-session=${token}`,
      'identity:read',
      correlationId,
    );
    assert.equal(requestMarked(), false);
  });
  assert.equal(pool.statements.length, 1, 'One principal read.');
});

test('M7: two interleaved requests keep separate marks', async () => {
  let started;
  const slowStarted = new Promise((resolve) => {
    started = resolve;
  });
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  let fastFinished;
  const fastDone = new Promise((resolve) => {
    fastFinished = resolve;
  });
  const service = databaseService({
    async query(_text, values) {
      if (values?.[0] === 'a') {
        started();
        await held;
      }
      return { rows: [] };
    },
  });
  const slow = runWithRequest({}, async () => {
    const pending = service.connection.query('SELECT $1', ['a']);
    await slowStarted;
    assert.equal(requestMarked(), false, 'The first request waits unmarked.');
    await fastDone;
    assert.equal(
      requestMarked(),
      false,
      'The completed statement of the second request marks only that request.',
    );
    release();
    await pending;
    assert.equal(requestMarked(), true);
  });
  const fast = runWithRequest({}, async () => {
    await slowStarted;
    await service.connection.query('SELECT $1', ['b']);
    assert.equal(requestMarked(), true, 'The second request is marked alone.');
    fastFinished();
  });
  await Promise.all([slow, fast]);
});

test('M7: a suppression branch leaves a sibling statement of the same request marked', async () => {
  let complete;
  const held = new Promise((resolve) => {
    complete = resolve;
  });
  const service = databaseService({
    async query() {
      await held;
      return { rows: [] };
    },
  });
  await runWithRequest({}, async () => {
    const pending = service.connection.query('UPDATE example SET value=1');
    await withoutMark(async () => {
      complete();
      await pending;
    });
    assert.equal(
      requestMarked(),
      true,
      'A statement sent outside the suppression keeps its mark.',
    );
  });
});

test('M8: a replayable transaction marks right before COMMIT and its statements set no mark', async () => {
  const seen = [];
  const client = clientWith(async (text) => {
    if (text === 'COMMIT') seen.push(requestMarked());
    return { rows: [] };
  });
  const service = databaseService({
    query: async () => ({ rows: [] }),
    connect: async () => client,
  });
  await runWithRequest({}, async () => {
    await service.transaction(
      async (inner) => {
        await inner.query('SELECT 1');
        assert.equal(
          requestMarked(),
          false,
          'A replayable statement sets no mark.',
        );
      },
      { replayable: true },
    );
    assert.deepEqual(seen, [true], 'The mark is set when COMMIT is sent.');
    assert.equal(requestMarked(), true);
  });
});

test('M8: a rejected COMMIT keeps the mark', async () => {
  const client = clientWith(async (text) => {
    if (text === 'COMMIT') throw new Error('lost');
    return { rows: [] };
  });
  const service = databaseService({
    query: async () => ({ rows: [] }),
    connect: async () => client,
  });
  await runWithRequest({}, async () => {
    await assert.rejects(
      service.transaction(
        async (inner) => {
          await inner.query('SELECT 1');
        },
        { replayable: true },
      ),
      /lost/,
    );
    assert.equal(requestMarked(), true);
  });
});

test('M8: a replayable rollback keeps the mark as it stood', async () => {
  await runWithRequest({}, async () => {
    const service = databaseService({
      query: async () => ({ rows: [] }),
      connect: async () => clientWith(),
    });
    await assert.rejects(
      service.transaction(
        async (inner) => {
          await inner.query('SELECT 1');
          throw new Error('stop');
        },
        { replayable: true },
      ),
      /stop/,
    );
    assert.equal(requestMarked(), false, 'An unmarked request stays unmarked.');
  });
  await runWithRequest({}, async () => {
    const service = databaseService({
      query: async () => ({ rows: [] }),
      connect: async () => clientWith(),
    });
    await service.connection.query('SELECT 1');
    assert.equal(requestMarked(), true);
    await assert.rejects(
      service.transaction(
        async () => {
          throw new Error('stop');
        },
        { replayable: true },
      ),
      /stop/,
    );
    assert.equal(requestMarked(), true, 'A marked request keeps its mark.');
  });
});

test('M8: an ordinary statement of a replayable request marks before the rollback', async () => {
  let transactionStarted;
  const started = new Promise((resolve) => {
    transactionStarted = resolve;
  });
  let rollback;
  const held = new Promise((resolve) => {
    rollback = resolve;
  });
  const service = databaseService({
    query: async () => ({ rows: [] }),
    connect: async () => clientWith(),
  });
  await runWithRequest({}, async () => {
    const transaction = service.transaction(
      async (inner) => {
        await inner.query('UPDATE example SET value=2');
        transactionStarted();
        await held;
        throw new Error('stop');
      },
      { replayable: true },
    );
    const settled = transaction.catch((error) => {
      assert.match(error.message, /stop/);
    });
    await started;
    await service.connection.query('UPDATE example SET value=3');
    assert.equal(
      requestMarked(),
      true,
      'The ordinary statement marks the request while the replayable callback waits.',
    );
    rollback();
    await settled;
    assert.equal(requestMarked(), true, 'The rollback keeps the mark.');
  });
});

test('M9: a statement outside a request scope runs and marks nothing', async () => {
  let statements = 0;
  const service = databaseService({
    async query() {
      statements += 1;
      return { rows: [] };
    },
  });
  await service.connection.query('SELECT 1');
  assert.equal(statements, 1);
  assert.equal(requestMarked(), false);
});
