import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';

/** The end call of a job whose worker died (eng-lead ruling R41 (c)). */
test('stuck-jobs: the flow sends one failed finalize', async () => {
  const source = await readFile(
    new URL('job-finalize.yaml', import.meta.url),
    'utf8',
  );
  const definition = parse(source);
  assert.equal(definition.id, 'job_finalize');
  assert.equal(definition.namespace, 'campus.application');
  assert.deepEqual(
    definition.inputs.map((input) => [input.id, input.type]),
    [
      ['customerId', 'STRING'],
      ['jobId', 'STRING'],
      ['correlationId', 'STRING'],
      ['executionId', 'STRING'],
    ],
  );
  assert.deepEqual(definition.concurrency, { limit: 1, behavior: 'QUEUE' });
  assert.equal(definition.tasks.length, 1);
  const [task] = definition.tasks;
  assert.equal(task.id, 'finalizeFailed');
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
  assert.equal(task.retry, undefined, 'the flow retries nothing');
  assert.match(task.body, /"step":\s*"finalize"/);
  assert.match(task.body, /"customerId":\s*inputs\.customerId/);
  assert.match(task.body, /"jobId":\s*inputs\.jobId/);
  assert.match(task.body, /"correlationId":\s*inputs\.correlationId/);
  assert.match(task.body, /"executionId":\s*inputs\.executionId/);
  assert.match(task.body, /"failed":\s*true/);
  assert.equal(definition.errors, undefined);
  assert.equal(definition.finally, undefined);
  assert.equal(/\n\s*retry:/.test(source), false);
});
