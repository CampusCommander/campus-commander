import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';

async function flow() {
  const source = await readFile(
    new URL('job-detail-expiry.yaml', import.meta.url),
    'utf8',
  );
  return { source, definition: parse(source) };
}

test('G10: job_detail_expiry is a no-input schedule flow that posts one expiry request', async () => {
  const { source, definition } = await flow();
  assert.equal(definition.id, 'job_detail_expiry');
  assert.equal(definition.namespace, 'campus.application');
  assert.equal(definition.inputs, undefined);

  assert.equal(definition.triggers?.length, 1);
  const [trigger] = definition.triggers;
  assert.equal(trigger.type, 'io.kestra.plugin.core.trigger.Schedule');
  assert.equal(trigger.cron, '*/5 * * * *');
  assert.equal(trigger.recoverMissedSchedules, 'NONE');

  assert.equal(definition.tasks?.length, 1);
  const [task] = definition.tasks;
  assert.equal(task.id, 'expire');
  assert.equal(task.type, 'io.kestra.plugin.core.http.Request');
  assert.equal(task.method, 'POST');
  assert.equal(task.contentType, 'application/json');
  assert.equal(task.uri, '{{ envs.cc_worker_base_url }}/dispatch/job-step');
  assert.equal(
    task.headers?.Authorization,
    "Bearer {{ secret('CC_WORKER_DISPATCH_TOKEN') }}",
  );
  assert.equal(task.timeout, 'PT1H');
  assert.equal(task.options?.timeout?.connectTimeout, 'PT3S');
  assert.equal(task.options?.timeout?.readIdleTimeout, 'PT1H');
  assert.deepEqual(task.retry, {
    type: 'constant',
    interval: 'PT5S',
    maxAttempts: 3,
    warningOnRetry: false,
  });

  assert.deepEqual(JSON.parse(task.body), { step: 'expireJobDetails' });
  assert.equal(/customer/i.test(JSON.stringify(definition)), false);
  assert.equal(source.includes('CC_WORKER_DISPATCH_TOKEN'), true);
});
