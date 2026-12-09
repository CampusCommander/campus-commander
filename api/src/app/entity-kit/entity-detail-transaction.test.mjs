/**
 * The detail read of each service (design N3, card EK-B2 rework R3).
 *
 * A missing row answers 404 with the descriptor reason, and the read transaction still
 * COMMITs, as the base service did. A genuine SQL error keeps the ROLLBACK path. The test
 * drives the production service, gate, pager, and kit browse through the transaction helper
 * contract, with statement doubles.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import esbuild from 'esbuild';
import { deviceDescriptor } from '../devices/device-query.ts';
import { userDescriptor } from '../users/user-query.ts';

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

const { DevicesService } = await import('../devices/devices.service.ts');
const { UsersService } = await import('../users/users.service.ts');

const customerId = 'C0123456';
const session = { identity: { id: 'p1', permissionVersion: 1 } };

/**
 * The production transaction contract: BEGIN, run, COMMIT; any throw answers ROLLBACK and
 * rethrows. The client answers each statement through `answer`.
 */
function doubles(answer) {
  const trace = [];
  const database = {
    trace,
    connection: { query: async () => ({ rows: [] }) },
    async transaction(run) {
      trace.push('BEGIN');
      try {
        const result = await run({
          query: (text, values) => answer(text, values),
        });
        trace.push('COMMIT');
        return result;
      } catch (error) {
        trace.push('ROLLBACK');
        throw error;
      }
    },
  };
  return database;
}

/** The gate answers one reader row; every detail statement answers `detail`. */
const answerFor = (descriptor, detail) => async (text, values) => {
  if (text === descriptor.gateSql)
    return {
      rows: [
        {
          customer_id: customerId,
          generation: 1,
          coverage: 'all',
          scope_revision: 1,
          covers_domain: true,
        },
      ],
    };
  return detail(text, values);
};

test('a missing device detail answers 404 after COMMIT', async () => {
  const database = doubles(
    answerFor(deviceDescriptor, async () => ({ rows: [] })),
  );
  const service = new DevicesService(database, {}, {});
  await assert.rejects(service.device(session, 'd1'), (error) => {
    assert.equal(error.getStatus(), 404);
    assert.deepEqual(error.getResponse(), { reason: 'device-not-found' });
    return true;
  });
  assert.deepEqual(database.trace, ['BEGIN', 'COMMIT']);
});

test('a missing user detail answers 404 after COMMIT', async () => {
  const database = doubles(
    answerFor(userDescriptor, async () => ({ rows: [] })),
  );
  const service = new UsersService(database, {}, {}, {}, {});
  await assert.rejects(service.user(session, 'u1'), (error) => {
    assert.equal(error.getStatus(), 404);
    assert.deepEqual(error.getResponse(), { reason: 'user-not-found' });
    return true;
  });
  assert.deepEqual(database.trace, ['BEGIN', 'COMMIT']);
});

test('a genuine detail fault keeps the ROLLBACK path', async () => {
  const devices = doubles(
    answerFor(deviceDescriptor, async () => {
      throw Object.assign(new Error('connection reset'), { code: '08006' });
    }),
  );
  await assert.rejects(
    new DevicesService(devices, {}, {}).device(session, 'd1'),
    (error) => {
      assert.equal(error.getStatus(), 503);
      assert.deepEqual(error.getResponse(), {
        reason: 'device-store-unavailable',
      });
      return true;
    },
  );
  assert.deepEqual(devices.trace, ['BEGIN', 'ROLLBACK']);
  const users = doubles(
    answerFor(userDescriptor, async () => {
      throw Object.assign(new Error('connection reset'), { code: '08006' });
    }),
  );
  await assert.rejects(
    new UsersService(users, {}, {}, {}, {}).user(session, 'u1'),
    (error) => {
      assert.equal(error.getStatus(), 503);
      assert.deepEqual(error.getResponse(), {
        reason: 'user-store-unavailable',
      });
      return true;
    },
  );
  assert.deepEqual(users.trace, ['BEGIN', 'ROLLBACK']);
});
