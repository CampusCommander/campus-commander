import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { randomUUID } from 'node:crypto';
import { createJobFileStore, jobConfigPath } from '@campus/job-files';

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
const { userDescriptor } = await import('./user-query.ts');
const { userQuerySchema } = await import('@campus/application-contracts');

const customer = 'C0123456';
const actor = ['11111111-1111-4111-8111-111111111111', 3];
const session = {
  identity: {
    id: actor[0],
    displayName: 'Held Tester',
    permissions: [],
    permissionVersion: actor[1],
    grants: [],
    assetCoverage: [],
    scopeRevision: 1,
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2027-01-01T00:00:00.000Z',
  csrfToken: 'a'.repeat(64),
};
const query = () => userQuerySchema.parse({});

const userDbRow = (id) => ({
  user_id: id,
  primary_email: `${id}@example.org`,
  org_unit_path: '/Students',
  given_name: 'Robin',
  family_name: 'Avery',
  full_name: `User ${id}`,
  suspended: false,
  suspension_reason: null,
  archived: false,
  last_login_time: null,
  creation_time: new Date(),
  two_step_enrolled: true,
  is_admin: false,
  is_delegated_admin: false,
  department: null,
  title: null,
  aliases: [],
  custom_schemas: {},
  last_entity_sync: new Date(),
  removed_at: null,
  record_version: 1,
});

function memoryCache() {
  const strings = new Map();
  const lists = new Map();
  const calls = [];
  return {
    calls,
    async get(key) {
      calls.push(['get', key]);
      return strings.get(key) ?? null;
    },
    async getMany(keys) {
      calls.push(['getMany', keys.length]);
      return keys.map((key) => strings.get(key) ?? null);
    },
    async listSlice(key, start, count) {
      calls.push(['listSlice', key]);
      const ids = lists.get(key) ?? [];
      return { length: ids.length, ids: ids.slice(start, start + count) };
    },
    async replaceList(key, ids, seconds) {
      calls.push(['replaceList', key, ids, seconds]);
      lists.set(key, [...ids]);
    },
    async remove(key) {
      calls.push(['remove', key]);
      lists.delete(key);
    },
    async addMembers(key, ids) {
      calls.push(['addMembers', key, ids]);
      return [...ids];
    },
    async removeMembers(key, ids) {
      calls.push(['removeMembers', key, ids]);
      return ids;
    },
  };
}

function databaseOf({ rows = ['u1', 'u2', 'u3'] } = {}) {
  const statements = [];
  const heldJobId = randomUUID();
  const heldExecutionId = randomUUID();
  let inTransaction = false;
  const heldRow = {
    job_id: heldJobId,
    execution_id: heldExecutionId,
    type: 'userSync',
    batch_size: 10,
    target_count: 1,
    released: [],
  };
  const client = {
    async query(text, values) {
      statements.push({ text, values, inTransaction });
      if (text === userDescriptor.gateSql)
        return {
          rows: [
            {
              customer_id: customer,
              generation: 1,
              coverage: 'all',
              scope_revision: 1,
              covers_domain: true,
            },
          ],
        };
      if (text.startsWith('SELECT user_count,observed_at'))
        return {
          rows: [{ user_count: rows.length, observed_at: null }],
        };
      if (text.includes('AS matching'))
        return { rows: [{ matching: rows.length }] };
      if (text.includes('AS stale') && text.includes('count(*)'))
        return { rows: [{ stale: 0 }] };
      if (text.startsWith('SELECT cc.sync_jobs_running'))
        return { rows: [{ refreshing: false }] };
      if (text.includes('.last_entity_sync<') && text.includes('user_id'))
        return { rows: [] };
      if (text.includes('AS entry_version')) {
        const ids = values[1];
        return {
          rows: ids.map((id) => ({
            ...userDbRow(id),
            entry_version: 1,
            record_version: 1,
          })),
        };
      }
      if (text.includes(' OFFSET ')) {
        const [offset, limit] = values.slice(-2);
        return {
          rows: rows.slice(offset, offset + limit).map((id) => userDbRow(id)),
        };
      }
      if (text.includes('u.user_id=$2'))
        return { rows: [userDbRow(values[1])] };
      if (text.startsWith('SELECT u.user_id'))
        return { rows: rows.map((id) => ({ user_id: id })) };
      throw new Error(`Unexpected statement: ${text}`);
    },
  };
  const database = {
    connection: {
      async query(text, values) {
        statements.push({ text, values, connection: true, inTransaction });
        if (text.includes('cc.entity_held_executions'))
          return { rows: [heldRow] };
        if (text.includes('cc.purge_jobs')) return { rows: [{ result: null }] };
        if (text.includes('cc.sync_job_targets'))
          return {
            rows: [
              {
                result: {
                  ids: JSON.parse(values[4]),
                  paths: [],
                },
              },
            ],
          };
        throw new Error(`Unexpected connection statement: ${text}`);
      },
    },
    async transaction(run) {
      inTransaction = true;
      try {
        return await run(client);
      } finally {
        inTransaction = false;
      }
    },
  };
  return { database, statements, heldJobId, heldExecutionId };
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'cc-user-held-'));
  const store = await createJobFileStore({ location: root });
  const fixture = databaseOf();
  await store.writeJson(
    jobConfigPath(fixture.heldJobId),
    { batchSize: 10, data: { users: [{ u1: {} }] } },
    1_000_000,
  );
  const jobStart = {
    calls: [],
    async start(input) {
      this.calls.push(input);
      return {
        jobId: '11111111-1111-4111-8111-111111111111',
        displayId: 'REF-001',
        kestraExecutionId: 'flow-refresh',
      };
    },
  };
  const cache = memoryCache();
  const service = new UsersService(
    fixture.database,
    {},
    cache,
    {
      async authorize() {
        return undefined;
      },
    },
    {
      async checkHealth() {
        return { capabilities: [] };
      },
    },
    jobStart,
    undefined,
    {
      deployment: { artifacts: { location: root } },
    },
  );
  return {
    service,
    cache,
    jobStart,
    fixture,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test('G3: a fresh held user stays out of the refresh list on a cache miss and hit', async () => {
  const { service, cache, jobStart, fixture, cleanup } = await setup();
  try {
    const miss = await service.page(session, query(), 'corr-miss');
    assert.deepEqual(
      miss.rows.map((row) => [row.userId, row.stale]),
      [
        ['u1', true],
        ['u2', false],
        ['u3', false],
      ],
    );
    assert.equal(miss.refreshJobId, null);
    assert.equal(jobStart.calls.length, 0);
    assert.equal(
      cache.calls.some((call) => call[0] === 'addMembers'),
      false,
    );
    const heldStatements = fixture.statements.filter((s) =>
      s.text.includes('cc.entity_held_executions'),
    );
    assert.equal(heldStatements.length, 1);
    assert.equal(heldStatements[0].inTransaction, false);

    const hit = await service.page(session, query(), 'corr-hit');
    assert.deepEqual(
      hit.rows.map((row) => [row.userId, row.stale]),
      [
        ['u1', true],
        ['u2', false],
        ['u3', false],
      ],
    );
    assert.equal(hit.refreshJobId, null);
    assert.equal(jobStart.calls.length, 0);
    assert.equal(
      cache.calls.some((call) => call[0] === 'addMembers'),
      false,
    );
    assert.equal(
      fixture.statements.filter((s) => s.text.includes('AS matching')).length,
      1,
    );
    assert.equal(
      fixture.statements.filter((s) =>
        s.text.includes('cc.entity_held_executions'),
      ).length,
      2,
    );

    const freshness = await service.freshness(session, query());
    assert.deepEqual(freshness, { stale: 0, refreshing: false });
  } finally {
    await cleanup();
  }
});

test('G5: page and rowsById mark held users and the detail read marks none', async () => {
  const { service, cleanup } = await setup();
  try {
    const page = await service.page(session, query(), 'corr-page');
    assert.equal(page.rows.find((row) => row.userId === 'u1').stale, true);
    assert.equal(page.rows.find((row) => row.userId === 'u2').stale, false);

    const byId = await service.rowsById(session, ['u1', 'u2']);
    assert.deepEqual(
      byId.map((row) => [row.userId, row.stale]),
      [
        ['u1', true],
        ['u2', false],
      ],
    );

    const detail = await service.user(session, 'u1');
    assert.equal(detail.stale, false);
  } finally {
    await cleanup();
  }
});
