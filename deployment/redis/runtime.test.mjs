import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  applicationRedisAcl,
  renderRedis,
  workerRedisAcl,
} from './runtime.mjs';

test('the application and worker users get only the commands they issue', () => {
  assert.equal(
    applicationRedisAcl,
    '~cc:* &cc:* -@all +ping +get +getdel +mget +set +del +exists +expire +ttl +eval +llen +lrange +rpush +zadd +zrem +zremrangebyscore +time +subscribe +unsubscribe +publish +incr',
  );
  assert.equal(
    workerRedisAcl,
    '~cc:entity:* ~cc:query-gen:* ~cc:entity-inflight:* &cc:entity-events:* &cc:job-events:* -@all +ping +set +del +publish +incr +zadd +zrem +multi +exec',
  );
});

test('the worker publishes job events and the API grants publish and incr', () => {
  const channelPatterns = workerRedisAcl
    .split(' ')
    .filter((rule) => rule.startsWith('&'));
  assert.deepEqual(channelPatterns, [
    '&cc:entity-events:*',
    '&cc:job-events:*',
  ]);
  // The API grants publishing job events and incrementing the query generation.
  assert.match(applicationRedisAcl, / \+publish(?: |$)/);
  assert.match(applicationRedisAcl, / \+incr(?: |$)/);
});

test('renderRedis gives the worker user the same password hash', async () => {
  const password = Buffer.from('synthetic-credential-marker-32-bytes');
  const hash = createHash('sha256').update(password).digest('hex');
  const config = JSON.parse(
    await readFile(
      new URL('../examples/all-docker.json', import.meta.url),
      'utf8',
    ),
  );
  const rendered = renderRedis(config, password);
  assert.ok(rendered.includes(`user worker on #${hash} ${workerRedisAcl}`));
});
