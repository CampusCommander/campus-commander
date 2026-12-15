/**
 * Review round 1, R9. The released entity sync job function
 * (`deployment/postgres/migrations/039-ou-scoped-access.sql:1684`) and `cc.sync_job_targets` refused
 * a changed connection with SQLSTATE P0001 and DETAIL `connection-changed`, and the device and user
 * translators answer that pair 409 `connection-changed`. This file pins both translators at the
 * route-visible service boundary, so a later SQLSTATE change fails here.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { ConflictException } from '@nestjs/common';

/**
 * Compile the API TypeScript for this test only, so the real devices and users services answer the
 * call. The same hook pattern as device-fleet-status-route.test.mjs.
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

const customer = 'C0123456';
const correlationId = '22222222-2222-4222-8222-222222222222';
const session = {
  identity: {
    id: '11111111-1111-4111-8111-111111111111',
    permissionVersion: 1,
  },
};

/** Settle a call into a value or an error so a wrong answer reads as an assertion. */
const settle = (call) =>
  call().then(
    (value) => ({ value }),
    (error) => ({ error }),
  );

const selection = (groups) =>
  JSON.stringify({
    terms: [],
    ...(groups ? { groups: [] } : {}),
    additions: ['x1'],
    exceptions: [],
  });

function fakes(rowKey, groups = false) {
  const connectionFailure = Object.assign(new Error('changed'), {
    code: 'P0001',
    detail: 'connection-changed',
  });
  const statements = [];
  const respond = async (text, values) => {
    statements.push({ text, values });
    if (text.includes('cc.entity_read_scope'))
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
    if (text.includes('cc.purge_jobs')) return { rows: [{ result: 0 }] };
    if (text.includes('cc.sync_job_targets')) throw connectionFailure;
    return { rows: [] };
  };
  const database = {
    connection: { query: (text, values) => respond(text, values) },
    transaction: async (run) =>
      run({
        query: async (text, values) => {
          statements.push({ text, values });
          if (text.includes('cc.entity_read_scope'))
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
          return { rows: [{ [rowKey]: 'x1', removed_at: null }] };
        },
      }),
  };
  const cache = {
    async get() {
      return selection(groups);
    },
    async addMembers(_key, members) {
      return [...members];
    },
    async removeMembers() {
      return undefined;
    },
    async getMany(keys) {
      return keys.map(() => null);
    },
    async replaceList() {
      return undefined;
    },
    async remove() {
      return undefined;
    },
    async swap() {
      return true;
    },
  };
  const jobStart = {
    async start() {
      throw new Error('A refused target read starts no job.');
    },
  };
  return { statements, database, cache, jobStart };
}

test('a changed connection answers 409 connection-changed from the device refresh', async () => {
  const { DevicesService } = await import('../devices/devices.service.ts');
  const { database, cache, jobStart } = fakes('device_id', true);
  const service = new DevicesService(database, {}, cache, jobStart);
  const answer = await settle(() =>
    service.refreshSelection(
      session,
      customer,
      { gridId: 'devices', tabId: 'tab-1' },
      correlationId,
    ),
  );
  assert.ok(answer.error instanceof ConflictException, String(answer.error));
  assert.equal(answer.error.getStatus(), 409);
  assert.deepEqual(answer.error.getResponse(), {
    reason: 'connection-changed',
  });
});

test('a changed connection answers 409 connection-changed from the user refresh', async () => {
  const { UsersService } = await import('../users/users.service.ts');
  const { database, cache, jobStart } = fakes('user_id');
  const service = new UsersService(database, {}, cache, {}, {}, jobStart);
  const answer = await settle(() =>
    service.refreshSelection(
      session,
      customer,
      { gridId: 'users', tabId: 'tab-1' },
      correlationId,
    ),
  );
  assert.ok(answer.error instanceof ConflictException, String(answer.error));
  assert.equal(answer.error.getStatus(), 409);
  assert.deepEqual(answer.error.getResponse(), {
    reason: 'connection-changed',
  });
});
