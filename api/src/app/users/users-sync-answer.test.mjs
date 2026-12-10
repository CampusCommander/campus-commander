import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import esbuild from 'esbuild';

/**
 * The user sync answer of OU slice S1 (the user sync row of the 3.9 table).
 *
 * `cc.request_user_sync` answers the visible projection, so the request sends one statement and
 * answers its parsed result. The read that followed the request is gone, and with it the
 * `user-store-unavailable` answer.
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

const { UsersService } = await import('./users.service.ts');
const { ServiceUnavailableException } = await import('@nestjs/common');

const CUSTOMER = 'C0123456';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const CORRELATION = 'correlation-1';

const session = () => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 3,
    grants: [],
    assetCoverage: [],
    scopeRevision: 2,
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  csrfToken: 'a'.repeat(64),
});

/** The visible projection of the request: the caller sees no failure of another person. */
const visible = {
  customerId: CUSTOMER,
  generation: 2,
  status: 'running',
  observedAt: new Date(Date.now() - 60_000).toISOString(),
  userCount: 4,
  failure: null,
  startedAt: new Date(Date.now() - 60_000).toISOString(),
  checkedAt: null,
  stale: false,
};

const current = { ...visible, generation: 1, status: 'ready' };

/** The store records every statement and answers the request function. */
function storeWith(answers = {}) {
  const statements = [];
  return {
    statements,
    connection: {
      async query(text) {
        statements.push(text);
        if (text.includes('cc.request_user_sync'))
          return {
            rows: [{ result: answers.visible ?? visible }],
            rowCount: 1,
          };
        if (text.includes('cc.read_user_sync'))
          return { rows: [{ result: { answer: 'read' } }], rowCount: 1 };
        throw new Error(`unexpected statement ${text}`);
      },
    },
  };
}

test('U1: the request answers the parsed projection of its one statement', async () => {
  const store = storeWith();
  const service = new UsersService(
    store,
    { startUserSync: async () => undefined },
    {},
    {},
    {},
  );
  const answer = await service.requestSync(session(), current, CORRELATION);
  assert.deepEqual(answer, visible);
  assert.equal(store.statements.length, 1);
  assert.match(store.statements[0], /cc\.request_user_sync/);
  // The read after the request is gone, so no `cc.read_user_sync` reaches the store.
  assert.equal(
    store.statements.filter((text) => text.includes('cc.read_user_sync'))
      .length,
    0,
  );
});

test('U1: a refused start keeps 503 when the abandon also rejects', async () => {
  const statements = [];
  const store = {
    async query(text) {
      statements.push(text);
      if (text.includes('cc.request_user_sync'))
        return { rows: [{ result: visible }], rowCount: 1 };
      if (text.includes('cc.abandon_user_sync'))
        throw Object.assign(new Error('abandon-refused'), { code: '42501' });
      throw new Error(`unexpected statement ${text}`);
    },
  };
  const service = new UsersService(
    {
      connection: {
        query: (text) => store.query(text),
      },
    },
    {
      startUserSync: async () => {
        throw new Error('orchestration-unavailable');
      },
    },
    {},
    {},
    {},
  );
  await assert.rejects(
    service.requestSync(session(), current, CORRELATION),
    (error) =>
      error instanceof ServiceUnavailableException &&
      error.getResponse().reason === 'orchestration-unavailable',
  );
  assert.equal(
    statements.filter((text) => text.includes('cc.abandon_user_sync')).length,
    1,
  );
});
