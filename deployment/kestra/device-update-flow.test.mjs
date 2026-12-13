import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';

/** The reconcile inputs, in contract order. The batch and the attempt are required. */
const reconcileInputs = [
  'customerId',
  'jobId',
  'operationNumber',
  'verifyAttempt',
  'correlationId',
  // The job batch of a fan-out reconcile (addendum section 10.4).
  'batch',
];
/** The retry of deployment/kestra/job-execution.yaml. */
const dispatchRetry = {
  type: 'constant',
  interval: 'PT5S',
  maxAttempts: 3,
  warningOnRetry: false,
};

async function flow(name) {
  let source;
  try {
    source = await readFile(new URL(name, import.meta.url), 'utf8');
  } catch {
    assert.fail(`deployment/kestra/${name} is missing.`);
  }
  try {
    return parse(source);
  } catch (error) {
    assert.fail(
      `deployment/kestra/${name} is not valid YAML: ${error.message}`,
    );
  }
}

test('device_command_poll posts one worker request with the five inputs and the required batch', async () => {
  const flowDefinition = await flow('device-command-poll.yaml');
  assert.equal(flowDefinition.id, 'device_command_poll');
  assert.equal(flowDefinition.namespace, 'campus.application');
  assert.deepEqual(
    flowDefinition.inputs.map((input) => input.id),
    ['customerId', 'jobId', 'leaseId', 'correlationId', 'batch'],
  );
  // The batch names the job batch of a poll run, so the flow requires it (section 6.6).
  assert.equal(flowDefinition.inputs[4].type, 'INT');
  assert.equal(flowDefinition.inputs[4].required, undefined);
  assert.equal(flowDefinition.concurrency, undefined);
  assert.equal(flowDefinition.tasks.length, 1);
  const [poll] = flowDefinition.tasks;
  assert.equal(poll.id, 'poll');
  assert.equal(poll.type, 'io.kestra.plugin.core.http.Request');
  assert.equal(poll.method, 'POST');
  assert.match(poll.uri, /\/dispatch\/device-command-poll$/);
  assert.deepEqual(poll.retry, dispatchRetry);
  for (const field of [
    'executionId',
    'customerId',
    'jobId',
    'leaseId',
    'correlationId',
    'batch',
  ])
    assert.match(poll.body, new RegExp(`"${field}"`), field);
  assert.equal(flowDefinition.errors, undefined);
});

test('device_update_reconcile has one task and requires the batch and the verify attempt', async () => {
  const flowDefinition = await flow('device-update-reconcile.yaml');
  assert.equal(flowDefinition.id, 'device_update_reconcile');
  assert.equal(flowDefinition.namespace, 'campus.application');
  assert.deepEqual(
    flowDefinition.inputs.map((input) => input.id),
    reconcileInputs,
  );
  // The API claim sets the verify attempt, and the batch names the settled job batch, so the flow
  // refuses a start that omits either one (addendum section 10.4).
  for (const id of ['verifyAttempt', 'batch'])
    assert.equal(
      flowDefinition.inputs.find((input) => input.id === id).required,
      undefined,
      id,
    );
  assert.equal(
    flowDefinition.inputs.find((input) => input.id === 'batch').type,
    'INT',
  );
  assert.equal(flowDefinition.tasks.length, 1);
  const [dispatch] = flowDefinition.tasks;
  assert.equal(dispatch.type, 'io.kestra.plugin.core.http.Request');
  assert.equal(dispatch.method, 'POST');
  assert.match(dispatch.uri, /\/dispatch\/device-update-reconcile$/);
  for (const field of [
    'executionId',
    'customerId',
    'jobId',
    'operationNumber',
    'verifyAttempt',
    'correlationId',
    'batch',
  ])
    assert.match(dispatch.body, new RegExp(`"${field}"`), field);
});
