import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import esbuild from 'esbuild';

/**
 * The user sync answer of slice 7b (design 7.2 row `userFullSync`).
 *
 * The request starts one `userFullSync` job through `JobStart` and answers the visible projection.
 * The released user sync functions of `deployment/postgres/migrations/020-user-sync.sql:92,131` find
 * no caller.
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
const CORRELATION = '11111111-1111-4111-8111-111111111111';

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

/** The store records every statement and answers the visible projection. */
function storeWith() {
  const statements = [];
  return {
    statements,
    connection: {
      async query(text) {
        statements.push(text);
        if (text.includes('cc.read_user_sync'))
          return { rows: [{ result: visible }], rowCount: 1 };
        throw new Error(`unexpected statement ${text}`);
      },
    },
  };
}

test('U1: the request starts one user full sync and answers the projection', async () => {
  const store = storeWith();
  const starts = [];
  const service = new UsersService(
    store,
    {},
    {},
    {},
    {},
    {
      async start(input) {
        starts.push(input);
        return {
          jobId: '22222222-2222-4222-8222-222222222222',
          displayId: 'REF-001',
          kestraExecutionId: 'execution-1',
        };
      },
    },
  );
  const answer = await service.requestSync(session(), current, CORRELATION);
  assert.deepEqual(answer, visible);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].type, 'userFullSync');
  assert.equal(starts[0].customerId, CUSTOMER);
  assert.equal(starts[0].correlationId, CORRELATION);
  assert.equal(starts[0].targetCount, null);
  // The model holds no sync row: one read answers the state, and no request or abandon runs.
  assert.equal(store.statements.length, 1);
  assert.match(store.statements[0], /cc\.read_user_sync/);
});

test('U1: a refused start answers 503 and writes no abandon', async () => {
  const store = storeWith();
  const service = new UsersService(
    store,
    {},
    {},
    {},
    {},
    {
      async start() {
        throw new ServiceUnavailableException({
          reason: 'job-store-unavailable',
        });
      },
    },
  );
  await assert.rejects(
    service.requestSync(session(), current, CORRELATION),
    (error) =>
      error instanceof ServiceUnavailableException &&
      error.getResponse().reason === 'job-store-unavailable',
  );
  // No statement ran: the start path owns the row, and the released abandon has no caller.
  assert.deepEqual(store.statements, []);
});
