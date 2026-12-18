import assert from 'node:assert/strict';
import test from 'node:test';
import { JobService } from './job-service.ts';

/**
 * The removed category start path of slice 8a (A9). A typed `userSchemaChange` job starts through
 * `JobStart` and the generic `job_execution` flow, so `JobService` neither admits nor starts the
 * old category flow. Slice 5 removal A keeps only the event relay.
 */

function databaseOf() {
  return {
    connection: {
      async query() {
        return { rows: [] };
      },
    },
  };
}

test('JobService exposes only the relay and holds no tick, recovery, or dispatch method', () => {
  const service = new JobService({
    database: databaseOf(),
    cache: {
      async publish() {
        return undefined;
      },
      async increment() {
        return undefined;
      },
    },
  });
  for (const name of ['tick', 'customers', 'recover', 'changed'])
    assert.equal(name in service, false, `${name} is removed.`);
  assert.equal(typeof service.relay, 'function');
});
