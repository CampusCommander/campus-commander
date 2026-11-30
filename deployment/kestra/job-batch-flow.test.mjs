import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';

/**
 * The `job_batch` flow of the fan-out addendum section 5. One Request task starts one job batch.
 * The flow carries no item data, no flow concurrency, no ForEach, no finish task, and no errors
 * task: the dispatcher counts the slots, and the job service recovery ends a lost batch.
 */

/** The seven section 5 inputs, in table order. */
const jobBatchInputs = [
  'customerId',
  'jobId',
  'kind',
  'batch',
  'attemptId',
  'inputArtifactId',
  'correlationId',
];
/** The retry of deployment/kestra/device-update.yaml. */
const dispatchRetry = {
  type: 'constant',
  interval: 'PT5S',
  maxAttempts: 3,
  warningOnRetry: false,
};

async function flow() {
  let source;
  try {
    source = await readFile(new URL('job-batch.yaml', import.meta.url), 'utf8');
  } catch {
    assert.fail('deployment/kestra/job-batch.yaml is missing.');
  }
  try {
    return parse(source);
  } catch (error) {
    assert.fail(
      `deployment/kestra/job-batch.yaml is not valid YAML: ${error.message}`,
    );
  }
}

test('job_batch has the seven section 5 inputs in table order', async () => {
  const flowDefinition = await flow();
  assert.equal(flowDefinition.id, 'job_batch');
  assert.equal(flowDefinition.namespace, 'campus.application');
  assert.deepEqual(
    flowDefinition.inputs.map((input) => input.id),
    jobBatchInputs,
  );
  // The batch number is a Kestra integer, so the body writes it as a JSON number for the worker.
  assert.equal(
    flowDefinition.inputs.find((input) => input.id === 'batch').type,
    'INT',
  );
  for (const input of flowDefinition.inputs)
    if (input.id !== 'batch') assert.equal(input.type, 'STRING', input.id);
});

test('job_batch holds one dispatch task with the worker contract', async () => {
  const flowDefinition = await flow();
  assert.equal(flowDefinition.tasks.length, 1);
  const [dispatch] = flowDefinition.tasks;
  assert.equal(dispatch.id, 'dispatch');
  assert.equal(dispatch.type, 'io.kestra.plugin.core.http.Request');
  assert.equal(dispatch.method, 'POST');
  assert.equal(
    dispatch.uri,
    '{{ envs.cc_worker_base_url }}/dispatch/job-batch',
  );
  assert.equal(dispatch.contentType, 'application/json');
  assert.equal(
    dispatch.headers.Authorization,
    "Bearer {{ secret('CC_WORKER_DISPATCH_TOKEN') }}",
  );
  assert.deepEqual(dispatch.retry, dispatchRetry);
  assert.equal(dispatch.timeout, 'PT1H');
  assert.equal(dispatch.options.timeout.connectTimeout, 'PT3S');
  assert.equal(dispatch.options.timeout.readIdleTimeout, 'PT1H');
  for (const field of [
    'executionId',
    'customerId',
    'jobId',
    'kind',
    'batch',
    'attemptId',
    'inputArtifactId',
    'correlationId',
  ])
    assert.match(dispatch.body, new RegExp(`"${field}"`), field);
  // The body reads each input by name and carries no item data.
  for (const input of jobBatchInputs)
    assert.match(dispatch.body, new RegExp(`inputs\\.${input}\\b`), input);
  assert.match(dispatch.body, /execution\.id/);
});

test('job_batch sets no flow concurrency, ForEach, finish task, or errors task', async () => {
  const flowDefinition = await flow();
  assert.equal(flowDefinition.concurrency, undefined);
  assert.equal(flowDefinition.errors, undefined);
  const text = JSON.stringify(flowDefinition);
  assert.equal(text.includes('ForEach'), false);
  assert.equal(text.includes('io.kestra.plugin.core.flow.ForEach'), false);
  for (const task of flowDefinition.tasks) {
    assert.notEqual(task.id, 'finish');
    assert.notEqual(task.id, 'finish_on_error');
    assert.notEqual(task.type, 'io.kestra.plugin.core.flow.ForEach');
  }
});
