import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';

/**
 * The two flows of the generic job workflow (design 6.2, slice 5 scope items 2 and 3).
 *
 * Kestra holds the orchestration only: order, parallel runs, retries, concurrency, and the end
 * branch (decision B). Neither flow holds a step list, a job type name, or a computed `failed`
 * value: the `split` answer names the steps and the worker decides every outcome.
 */

/** The request form that every task uses. */
const requestForm = {
  type: 'io.kestra.plugin.core.http.Request',
  method: 'POST',
  contentType: 'application/json',
  uri: '{{ envs.cc_worker_base_url }}/dispatch/job-step',
  authorization: "Bearer {{ secret('CC_WORKER_DISPATCH_TOKEN') }}",
  timeout: 'PT1H',
  connectTimeout: 'PT3S',
  readIdleTimeout: 'PT1H',
  retry: {
    type: 'constant',
    interval: 'PT5S',
    maxAttempts: 3,
    warningOnRetry: false,
  },
};

/** The exact input list of `job_execution_batch`, in declaration order. */
const batchInputs = [
  ['customerId', 'STRING'],
  ['jobId', 'STRING'],
  ['correlationId', 'STRING'],
  ['executionId', 'STRING'],
  ['batch', 'INT'],
  ['steps', 'STRING'],
];

/** The exact input list of `job_execution` (design 6.4) and the trigger input of Ruling 5. */
const jobInputs = [
  ['customerId', 'STRING'],
  ['jobId', 'STRING'],
  ['correlationId', 'STRING'],
];
const executionInputs = [...jobInputs, ['trigger', 'STRING']];

/** The body keys of each step form, in the order of the worker schema. */
const bodies = {
  begin: ['step', 'customerId', 'jobId', 'correlationId', 'kestraExecutionId'],
  executionBegin: [
    'step',
    'customerId',
    'jobId',
    'correlationId',
    'kestraExecutionId',
    'trigger',
  ],
  split: ['step', 'customerId', 'jobId', 'correlationId', 'executionId'],
  finalize: ['step', 'customerId', 'jobId', 'correlationId', 'executionId'],
  finalizeFailed: [
    'step',
    'customerId',
    'jobId',
    'correlationId',
    'executionId',
    'failed',
  ],
  step: [
    'step',
    'customerId',
    'jobId',
    'correlationId',
    'executionId',
    'batch',
    'attempt',
  ],
  // A head or tail step passes no batch number (eng-lead ruling 3).
  unbatched: [
    'step',
    'customerId',
    'jobId',
    'correlationId',
    'executionId',
    'attempt',
  ],
};

async function flow(name) {
  let source;
  try {
    source = await readFile(new URL(name, import.meta.url), 'utf8');
  } catch {
    assert.fail(`deployment/kestra/${name} is missing.`);
  }
  try {
    return { source, definition: parse(source) };
  } catch (error) {
    assert.fail(
      `deployment/kestra/${name} is not valid YAML: ${error.message}`,
    );
  }
}

/** Every task of a flow and of its end branch, in declaration order. */
function tasksOf(definition) {
  return [
    ...(definition.tasks ?? []),
    ...(definition.errors ?? []),
    ...(definition.finally ?? []),
  ];
}

/** The quoted body keys of one Request task, in declaration order. */
function bodyKeys(task) {
  return [...task.body.matchAll(/"([A-Za-z][A-Za-z0-9]*)":/g)].map(
    (match) => match[1],
  );
}

/** Assert the request form that every task uses. */
function assertRequestForm(task) {
  const label = task.id;
  assert.equal(task.type, requestForm.type, label);
  assert.equal(task.method, requestForm.method, label);
  assert.equal(task.contentType, requestForm.contentType, label);
  assert.equal(task.uri, requestForm.uri, label);
  // G1: every request carries the dispatch bearer token.
  assert.equal(
    task.headers?.Authorization,
    requestForm.authorization,
    `${label} carries the bearer token`,
  );
  assert.equal(task.timeout, requestForm.timeout, label);
  assert.equal(task.options?.timeout?.connectTimeout, 'PT3S', label);
  assert.equal(task.options?.timeout?.readIdleTimeout, 'PT1H', label);
  assert.deepEqual(task.retry, requestForm.retry, label);
}

test('job_execution_batch declares its six inputs and the install-wide pool', async () => {
  const { definition } = await flow('job-execution-batch.yaml');
  assert.equal(definition.id, 'job_execution_batch');
  assert.equal(definition.namespace, 'campus.application');
  assert.deepEqual(
    definition.inputs.map((input) => [input.id, input.type]),
    batchInputs,
  );
  // G7: the install-wide pool of Q6, `QUEUE` as the spike proved (record S2).
  assert.deepEqual(definition.concurrency, { limit: 3, behavior: 'QUEUE' });
  // The batch flow holds no end branch of its own: the job flow ends the execution.
  assert.equal(definition.errors, undefined);
  assert.equal(definition.finally, undefined);
});

test('job_execution_batch runs the given steps in order with the request form', async () => {
  const { definition } = await flow('job-execution-batch.yaml');
  assert.equal(definition.tasks.length, 1);
  const [steps] = definition.tasks;
  assert.equal(steps.id, 'steps');
  assert.equal(steps.type, 'io.kestra.plugin.core.flow.ForEach');
  // The step list arrives in the `split` answer, so the flow holds no step name and no type rule.
  assert.equal(steps.values, '{{ inputs.steps }}');
  // G3: one step at a time, so each step starts after the step before it ends.
  assert.equal(steps.concurrencyLimit, 1);
  assert.equal(steps.tasks.length, 1);
  const [step] = steps.tasks;
  assert.equal(step.id, 'step');
  assertRequestForm(step);
  // G2: the body holds exactly the keys of the batched step form.
  assert.deepEqual(bodyKeys(step), bodies.step);
  // G5: the attempt of the call is the Kestra task attempt number.
  assert.match(step.body, /"attempt":\s*taskrun\.attemptsCount/);
  assert.match(step.body, /"step":\s*taskrun\.value/);
  // G4: the batch number is the INT input, and the execution ID is the `begin` answer.
  assert.match(step.body, /"batch":\s*inputs\.batch/);
  assert.match(step.body, /"executionId":\s*inputs\.executionId/);
  // The flows of this card carry no item data (design 6.1).
  for (const key of ['jobConfig', 'items', 'data', 'batches'])
    assert.equal(bodyKeys(step).includes(key), false, key);
});

test('job_execution_batch copies the worker request form and holds no end branch', async () => {
  const { definition, source } = await flow('job-execution-batch.yaml');
  assert.equal(definition.errors, undefined);
  assert.equal(definition.finally, undefined);
  assert.equal(source.includes('io.kestra.plugin.core.flow.If'), false);
});

test('job_execution declares the three identities, the trigger, and the begin, split, and end tasks', async () => {
  const { definition } = await flow('job-execution.yaml');
  assert.equal(definition.id, 'job_execution');
  assert.equal(definition.namespace, 'campus.application');
  assert.deepEqual(
    definition.inputs.map((input) => [input.id, input.type]),
    executionInputs,
  );
  assert.equal(definition.inputs[3].defaults, 'start');
  assert.deepEqual(
    definition.tasks.map((task) => task.id),
    [
      'begin',
      'head',
      'befores',
      'split',
      'batches',
      'afters',
      'tail',
      'finalize',
      'followUps',
    ],
  );
  // The flow-level concurrency belongs to the batch flow, so one job holds only its own limit.
  assert.equal(definition.concurrency, undefined);
});

test('job_execution begin and split carry their own step keys', async () => {
  const { definition } = await flow('job-execution.yaml');
  const [begin, , , split] = definition.tasks;
  assertRequestForm(begin);
  assertRequestForm(split);
  // G2: the begin body holds the Kestra execution ID, and the split body holds none.
  assert.deepEqual(bodyKeys(begin), bodies.executionBegin);
  assert.deepEqual(bodyKeys(split), bodies.split);
  // G4: `begin` names the Kestra execution, and every later call reads the application ID.
  assert.match(begin.body, /"kestraExecutionId":\s*execution\.id/);
  assert.match(begin.body, /"trigger":\s*inputs\.trigger/);
  assert.match(split.body, /"executionId":\s*fromJson\(outputs\.begin\.body\)/);
});

test('job_execution runs two batches at once and passes the split answer to each', async () => {
  const { definition } = await flow('job-execution.yaml');
  const batches = definition.tasks[4];
  assert.equal(batches.id, 'batches');
  assert.equal(batches.type, 'io.kestra.plugin.core.flow.ForEach');
  // The spike read the batch numbers from a rendered JSON array (record S1).
  assert.equal(batches.values, '{{ fromJson(outputs.split.body).batches }}');
  // G7: the per-job limit of Q6.
  assert.equal(batches.concurrencyLimit, 2);
  assert.equal(batches.tasks.length, 1);
  const [batch] = batches.tasks;
  assert.equal(batch.id, 'batch');
  assert.equal(batch.type, 'io.kestra.plugin.core.flow.Subflow');
  assert.equal(batch.namespace, 'campus.application');
  assert.equal(batch.flowId, 'job_execution_batch');
  assert.equal(batch.wait, true);
  assert.equal(batch.transmitFailed, true);
  assert.deepEqual(Object.keys(batch.inputs), [
    'customerId',
    'jobId',
    'correlationId',
    'executionId',
    'batch',
    'steps',
  ]);
  // G4: the application execution ID reaches the subflow, not the Kestra execution ID.
  assert.match(batch.inputs.executionId, /fromJson\(outputs\.begin\.body\)/);
  assert.match(batch.inputs.batch, /taskrun\.value/);
  // The step list of the split answer is the one the batch flow runs.
  assert.match(batch.inputs.steps, /fromJson\(outputs\.split\.body\)\.steps/);
});

test('job_execution runs the head list before split and the tail list after the batches', async () => {
  const { definition } = await flow('job-execution.yaml');
  const head = definition.tasks.find((task) => task.id === 'head');
  const batches = definition.tasks.find((task) => task.id === 'batches');
  const tail = definition.tasks.find((task) => task.id === 'tail');
  // The flow names no step of a type: the lists arrive in the begin and split answers (rule B).
  assert.equal(head.type, 'io.kestra.plugin.core.flow.ForEach');
  assert.equal(head.values, '{{ fromJson(outputs.begin.body).head }}');
  assert.equal(head.concurrencyLimit, 1);
  assert.equal(head.tasks.length, 1);
  const headStep = head.tasks[0];
  assertRequestForm(headStep);
  assert.deepEqual(bodyKeys(headStep), bodies.unbatched);
  assert.equal(bodyKeys(headStep).includes('batch'), false);
  assert.match(headStep.body, /"step":\s*taskrun\.value/);
  assert.match(headStep.body, /"attempt":\s*taskrun\.attemptsCount/);
  assert.equal(tail.type, 'io.kestra.plugin.core.flow.ForEach');
  assert.equal(tail.values, '{{ fromJson(outputs.split.body).tail }}');
  assert.equal(tail.concurrencyLimit, 1);
  assert.equal(tail.tasks.length, 1);
  const tailStep = tail.tasks[0];
  assertRequestForm(tailStep);
  assert.deepEqual(bodyKeys(tailStep), bodies.unbatched);
  // The order of the tasks is the workflow order (eng-lead ruling 2).
  assert.ok(definition.tasks.indexOf(head) < definition.tasks.indexOf(batches));
  assert.ok(definition.tasks.indexOf(tail) > definition.tasks.indexOf(batches));
});

test('job_execution runs the before and after single steps as one-step batch flows', async () => {
  const { definition } = await flow('job-execution.yaml');
  const before = definition.tasks.find((task) => task.id === 'befores');
  const after = definition.tasks.find((task) => task.id === 'afters');
  for (const [block, source] of [
    [before, 'fromJson(outputs.begin.body).before'],
    [after, 'fromJson(outputs.split.body).after'],
  ]) {
    assert.equal(block.type, 'io.kestra.plugin.core.flow.ForEach');
    // G2: the list comes from the worker answer, not from the flow.
    assert.equal(block.values, `{{ ${source} }}`);
    // G1: one single step at a time, in the order of the answer.
    assert.equal(block.concurrencyLimit, 1);
    assert.equal(block.tasks.length, 1);
    const [single] = block.tasks;
    assert.equal(single.type, 'io.kestra.plugin.core.flow.Subflow');
    assert.equal(single.flowId, 'job_execution_batch');
    assert.equal(single.namespace, 'campus.application');
    assert.equal(single.wait, true);
    assert.equal(single.transmitFailed, true);
    assert.equal(single.inputs.batch, 0);
    // The one-step list is the JSON text of one element, which the batch flow runs as a list.
    assert.equal(single.inputs.steps, '{{ [taskrun.value] | json }}');
    assert.match(single.inputs.executionId, /fromJson\(outputs\.begin\.body\)/);
  }
});

test('job_execution finalizes on both ends and holds no finally block', async () => {
  const { definition, source } = await flow('job-execution.yaml');
  const finalize = definition.tasks[7];
  assertRequestForm(finalize);
  assert.deepEqual(bodyKeys(finalize), bodies.finalize);
  // The main finalize carries no `failed` key: it ends a run without failure.
  assert.equal(bodyKeys(finalize).includes('failed'), false);
  // G6: the errors branch posts `finalize` with a literal `failed: true`.
  assert.equal(definition.errors.length, 1);
  const [failed] = definition.errors;
  assert.equal(failed.id, 'finalizeFailed');
  assertRequestForm(failed);
  assert.deepEqual(bodyKeys(failed), bodies.finalizeFailed);
  assert.match(failed.body, /"failed":\s*true/);
  // Ruling 4: the flow holds no `finally` block.
  assert.equal(definition.finally, undefined);
  assert.equal(/\nfinally:/.test(source), false);
});

test('job_execution runs one follow-up Subflow per finalize job ID and ignores an empty list', async () => {
  const { definition, source } = await flow('job-execution.yaml');
  const finalize = definition.tasks.find((task) => task.id === 'finalize');
  const followUps = definition.tasks.find((task) => task.id === 'followUps');
  assert.ok(followUps, 'the follow-up ForEach follows finalize');
  assert.ok(
    definition.tasks.indexOf(followUps) > definition.tasks.indexOf(finalize),
  );
  assert.equal(followUps.type, 'io.kestra.plugin.core.flow.ForEach');
  assert.equal(
    followUps.values,
    '{{ fromJson(outputs.finalize.body).followUpJobIds ?? [] }}',
  );
  assert.equal(followUps.concurrencyLimit, 1);
  // G8: a failed follow-up start leaves the status that finalize recorded.
  assert.equal(followUps.allowFailure, true);
  assert.equal(followUps.tasks.length, 1);
  const [followUp] = followUps.tasks;
  assert.equal(followUp.id, 'followUp');
  assert.equal(followUp.type, 'io.kestra.plugin.core.flow.Subflow');
  assert.equal(followUp.namespace, 'campus.application');
  assert.equal(followUp.flowId, '{{ "job_execution" }}');
  assert.equal(followUp.wait, false);
  assert.deepEqual(Object.keys(followUp.inputs), [
    'customerId',
    'jobId',
    'correlationId',
  ]);
  assert.equal(followUp.inputs.customerId, '{{ inputs.customerId }}');
  assert.equal(followUp.inputs.jobId, '{{ taskrun.value }}');
  assert.equal(followUp.inputs.correlationId, '{{ inputs.correlationId }}');
  // The errors branch answers no follow-up and starts nothing.
  assert.equal(
    definition.errors.some((task) => task.id === 'followUps'),
    false,
  );
  // The follow-up flow holds no type name and no step name.
  for (const forbidden of [
    'deviceFullSync',
    'userFullSync',
    'orgUnitSync',
    'updateEntityCacheAggregate',
  ])
    assert.equal(source.includes(forbidden), false, forbidden);
});

test('neither flow holds a step list, a job type name, or a computed failure', async () => {
  for (const name of [
    'job-execution.yaml',
    'job-execution-batch.yaml',
    'job-execution-poll.yaml',
  ]) {
    const { definition, source } = await flow(name);
    // A step name of design 7.1 reaches a flow only through the split answer.
    for (const step of [
      'updateApiData',
      'verifyApiData',
      'updateEntityCache',
      'fetchFromApi',
      'listFromApi',
      'issueCommands',
      'pollCommands',
      'readSource',
      'validateRows',
      'buildExport',
      'aggregateDataset',
      'writeSheet',
    ])
      assert.equal(source.includes(step), false, `${name} names ${step}`);
    // A job type name is never in a flow: the API start path resolves the workflow.
    for (const type of [
      'deviceUpdate',
      'deviceStatus',
      'deviceCommand',
      'deviceImport',
      'deviceExport',
      'deviceSync',
      'userSync',
      'deviceFullSync',
      'userFullSync',
      'orgUnitSync',
      'userSchema',
      'userAttribute',
    ])
      assert.equal(source.includes(type), false, `${name} names ${type}`);
    // Rule B: no decision in a flow.
    assert.equal(source.includes('io.kestra.plugin.core.flow.If'), false, name);
    assert.equal(definition.disabled, undefined);
    // A computed failure would be a decision in Kestra. The one legal form is the literal `true`
    // of the errors task (guard G6).
    for (const task of tasksOf(definition))
      if (task.body !== undefined)
        assert.equal(
          /"failed"/.test(task.body.replace(/"failed"\s*:\s*true/g, '')),
          false,
          `${name} computes the failed value`,
        );
  }
});

test('job_execution_poll declares the poll shape of a command job', async () => {
  const { definition } = await flow('job-execution-poll.yaml');
  assert.equal(definition.id, 'job_execution_poll');
  assert.equal(definition.namespace, 'campus.application');
  assert.deepEqual(
    definition.inputs.map((input) => [input.id, input.type]),
    executionInputs,
  );
  assert.equal(definition.inputs[3].defaults, 'start');
  // The order of card 6b ruling 1: begin, the issue batches, one poll loop, finalize.
  assert.deepEqual(
    definition.tasks.map((task) => task.id),
    ['begin', 'split', 'issue', 'poll', 'finalize'],
  );
  // The poll loop holds no batch slot, so the job flow holds no flow-level pool either.
  assert.equal(definition.concurrency, undefined);
});

test('job_execution_poll issues through the batch pool and the split answer', async () => {
  const { definition } = await flow('job-execution-poll.yaml');
  const [begin, split, issue] = definition.tasks;
  assertRequestForm(begin);
  assertRequestForm(split);
  assert.deepEqual(bodyKeys(begin), bodies.executionBegin);
  assert.deepEqual(bodyKeys(split), bodies.split);
  assert.match(begin.body, /"kestraExecutionId":\s*execution\.id/);
  assert.match(begin.body, /"trigger":\s*inputs\.trigger/);
  assert.match(split.body, /"executionId":\s*fromJson\(outputs\.begin\.body\)/);
  assert.equal(issue.type, 'io.kestra.plugin.core.flow.ForEach');
  assert.equal(issue.values, '{{ fromJson(outputs.split.body).batches }}');
  // G7: the per-job limit of Q6.
  assert.equal(issue.concurrencyLimit, 2);
  const [batch] = issue.tasks;
  assert.equal(batch.type, 'io.kestra.plugin.core.flow.Subflow');
  assert.equal(batch.flowId, 'job_execution_batch');
  assert.equal(batch.wait, true);
  assert.equal(batch.transmitFailed, true);
  assert.deepEqual(Object.keys(batch.inputs), [
    'customerId',
    'jobId',
    'correlationId',
    'executionId',
    'batch',
    'steps',
  ]);
  assert.match(batch.inputs.executionId, /fromJson\(outputs\.begin\.body\)/);
  assert.match(batch.inputs.batch, /taskrun\.value/);
  assert.match(batch.inputs.steps, /fromJson\(outputs\.split\.body\)\.steps/);
});

test('job_execution_poll loops on the answer done flag with the wait of the answer', async () => {
  const { definition } = await flow('job-execution-poll.yaml');
  const poll = definition.tasks[3];
  assert.equal(poll.type, 'io.kestra.plugin.core.flow.LoopUntil');
  // G10: the loop reads the `done` flag of the answer only.
  assert.equal(poll.condition, '{{ fromJson(outputs.pollRound.body).done }}');
  // Ruling 4: the smallest interval the pinned image accepts and the 31-day bound.
  assert.equal(poll.checkFrequency.interval, 'PT1S');
  assert.equal(poll.checkFrequency.maxDuration, 'P31DT1H');
  assert.equal(poll.failOnMaxReached, true);
  assert.equal(poll.tasks.length, 2);
  const [round, wait] = poll.tasks;
  assertRequestForm(round);
  assert.equal(round.id, 'pollRound');
  // The poll step name arrives in the split answer, so the flow names no step (guard G10).
  assert.deepEqual(bodyKeys(round), [
    'step',
    'customerId',
    'jobId',
    'correlationId',
    'executionId',
    'round',
    'attempt',
  ]);
  assert.match(
    round.body,
    /"step":\s*fromJson\(outputs\.split\.body\)\.pollStep/,
  );
  // G8: the round is the loop iteration and the attempt is the Kestra task attempt.
  assert.match(round.body, /"round":\s*taskrun\.iteration/);
  assert.match(round.body, /"attempt":\s*taskrun\.attemptsCount/);
  // The wait of every round comes from the worker answer through a Pause (ruling 4, G11).
  assert.equal(wait.id, 'wait');
  assert.equal(wait.type, 'io.kestra.plugin.core.flow.Pause');
  assert.equal(
    wait.pauseDuration,
    'PT{{ fromJson(outputs.pollRound.body).waitSeconds }}S',
  );
});

test('job_execution_poll finalizes on both ends and holds no finally block', async () => {
  const { definition, source } = await flow('job-execution-poll.yaml');
  const finalize = definition.tasks[4];
  assertRequestForm(finalize);
  assert.deepEqual(bodyKeys(finalize), bodies.finalize);
  assert.equal(bodyKeys(finalize).includes('failed'), false);
  const failed = definition.errors.at(-1);
  assert.equal(failed.id, 'finalizeFailed');
  assertRequestForm(failed);
  assert.deepEqual(bodyKeys(failed), bodies.finalizeFailed);
  assert.match(failed.body, /"failed":\s*true/);
  assert.equal(definition.finally, undefined);
  assert.equal(/\nfinally:/.test(source), false);
});

test('user-write-outcomes: the errors branch polls and then finalizes', async () => {
  const { definition } = await flow('job-execution-poll.yaml');
  assert.deepEqual(
    definition.errors.map(({ id }) => id),
    ['pollFailed', 'finalizeFailed'],
  );
  // The loop has the form of `poll`. Its bound fails nothing, so `finalizeFailed` follows it.
  const { failOnMaxReached, ...poll } = definition.tasks[3];
  assert.equal(failOnMaxReached, true);
  const [round, wait] = poll.tasks;
  const own = (text) => text.replace('pollRound', 'pollFailedRound');
  assert.deepEqual(definition.errors[0], {
    ...poll,
    id: 'pollFailed',
    condition: own(poll.condition),
    checkFrequency: { interval: 'PT1S', maxDuration: 'PT6H' },
    tasks: [
      {
        ...round,
        id: 'pollFailedRound',
        body: round.body.replace(
          'taskrun.attemptsCount',
          'taskrun.attemptsCount,\n  "failed": true',
        ),
      },
      { ...wait, id: 'waitFailed', pauseDuration: own(wait.pauseDuration) },
    ],
  });
});
