import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EntityCacheError, WorkerRedis } from './entity-cache.ts';
import { startRedisStub } from './redis-stub.fixture.mjs';

function workerRedis(stub) {
  const options = { url: `redis://127.0.0.1:${stub.port}`, tls: null };
  options['password'] = 'example-test-password';
  return new WorkerRedis(options);
}

function entries(prefix, count, seconds = 60) {
  return Array.from({ length: count }, (_, index) => ({
    key: `cc:entity:user:C0123456:${prefix}-${index}`,
    value: JSON.stringify({ id: `${prefix}-${index}` }),
    seconds,
  }));
}

test('two concurrent 500-user setRecords calls on one client both resolve', async (t) => {
  const stub = await startRedisStub();
  const cache = workerRedis(stub);
  t.after(async () => {
    await cache.close();
    await stub.close();
  });
  await cache.increment('cc:warmup');
  await Promise.all([
    cache.setRecords(entries('first', 500)),
    cache.setRecords(entries('second', 500)),
  ]);
  assert.equal(stub.stats.setCount, 1000);
});

test('64 concurrent 1000-entry setRecords calls on one client all resolve', async (t) => {
  const stub = await startRedisStub();
  const cache = workerRedis(stub);
  t.after(async () => {
    await cache.close();
    await stub.close();
  });
  await cache.increment('cc:warmup');
  await Promise.all(
    Array.from({ length: 64 }, (_, index) =>
      cache.setRecords(entries(`batch-${index}`, 1000)),
    ),
  );
  assert.equal(stub.stats.setCount, 64_000);
});

test('a forced fault rejects that caller only and a concurrent caller resolves', async (t) => {
  const faultKey = 'cc:entity:user:C0123456:fault-1';
  const faultValue = JSON.stringify({ marker: 'value-marker-7373' });
  const stub = await startRedisStub({
    errorFor: (args) =>
      args[0] === 'SET' && args[1] === faultKey
        ? `ERR synthetic-fault key=${args[1]} value=${args[2]}`
        : undefined,
    delayFor: (args) =>
      args[0] === 'SET' &&
      String(args[1]).startsWith('cc:entity:user:C0123456:slow-')
        ? 60
        : 0,
  });
  const cache = workerRedis(stub);
  t.after(async () => {
    await cache.close();
    await stub.close();
  });
  await cache.increment('cc:warmup');
  const [faultResult, healthyResult] = await Promise.allSettled([
    cache.setRecords([{ key: faultKey, value: faultValue, seconds: 60 }]),
    cache.setRecords(entries('slow', 10)),
  ]);
  assert.equal(
    healthyResult.status,
    'fulfilled',
    'the fault of one caller fails a concurrent caller',
  );
  assert.equal(faultResult.status, 'rejected');
  assert.ok(faultResult.reason instanceof EntityCacheError);
  assert.equal(faultResult.reason.code, 'cache-unavailable');
  assert.match(faultResult.reason.message, /synthetic-fault/);
  assert.ok(!faultResult.reason.message.includes(faultKey));
  assert.ok(!faultResult.reason.message.includes('value-marker-7373'));
  assert.ok(!faultResult.reason.message.includes('example-test-password'));
  assert.equal(
    stub.stats.connections,
    1,
    'a command-level fault keeps the shared connection',
  );
});

test('a queue-time transaction fault drains before the next caller writes', async (t) => {
  const faultKey = 'cc:entity:user:C0123456:queue-fault-0';
  const stub = await startRedisStub({
    queueErrorFor: (args) =>
      args[0] === 'SET' && args[1] === faultKey
        ? 'NOPERM this user has no permissions to access one of the keys used as arguments'
        : undefined,
    holdRepliesAfterQueueErrorMs: 100,
  });
  const cache = workerRedis(stub);
  t.after(async () => {
    await cache.close();
    await stub.close();
  });
  await cache.increment('cc:warmup');
  const [faultResult, healthyResult] = await Promise.allSettled([
    cache.setRecords(entries('queue-fault', 500)),
    cache.setRecords(entries('healthy', 500)),
  ]);
  assert.equal(faultResult.status, 'rejected');
  assert.ok(faultResult.reason instanceof EntityCacheError);
  assert.equal(faultResult.reason.code, 'cache-unavailable');
  assert.match(faultResult.reason.message, /NOPERM/);
  assert.equal(
    healthyResult.status,
    'fulfilled',
    'a queue-time command error left commands in the shared client queue',
  );
  assert.equal(
    stub.stats.connections,
    1,
    'a command-level fault keeps the shared connection',
  );
  assert.equal(stub.stats.setCount, 500);
});

test('a lost connection reports cache-unavailable and the next call reconnects', async (t) => {
  const dropKey = 'cc:entity:user:C0123456:drop-1';
  let dropped = false;
  const stub = await startRedisStub({
    dropFor: (args) => {
      if (args[0] === 'SET' && args[1] === dropKey && !dropped) {
        dropped = true;
        return true;
      }
      return false;
    },
  });
  const cache = workerRedis(stub);
  t.after(async () => {
    await cache.close();
    await stub.close();
  });
  await cache.increment('cc:warmup');
  await assert.rejects(
    cache.setRecords([{ key: dropKey, value: '{"drop":true}', seconds: 60 }]),
    (error) =>
      error instanceof EntityCacheError && error.code === 'cache-unavailable',
  );
  await cache.setRecords(entries('after-drop', 2));
  assert.equal(stub.stats.connections, 2);
  assert.equal(stub.stats.setCount, 2);
});
