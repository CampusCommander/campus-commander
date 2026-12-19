import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import esbuild from 'esbuild';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.ts') && url.includes('/api/src/')) {
      const file = fileURLToPath(url);
      const { code } = esbuild.transformSync(readFileSync(file, 'utf8'), {
        loader: 'ts',
        format: 'esm',
        target: 'node22',
        sourcefile: file,
      });
      return { format: 'module', shortCircuit: true, source: code };
    }
    return nextLoad(url, context);
  },
});

const { buildScheduleFlow, scheduleFlowDocument, scheduleFlowId } =
  await import('./job-schedule-flow.ts');
const { JOB_WORKFLOWS } = await import('./job-workflows.ts');

const CUSTOMER = 'C0123456';
const JOB = '55555555-5555-4555-8555-555555555555';
const CORRELATION = '33333333-3333-4333-8333-333333333333';
const OPERATION = '44444444-4444-4444-8444-444444444444';
const SCHEDULE = '11111111-1111-4111-8111-111111111111';

const schedule = (overrides = {}) => ({
  scheduleId: SCHEDULE,
  frequency: 'daily',
  weekdays: null,
  weekInterval: null,
  monthEdge: null,
  monthWeekday: null,
  monthWeekdayPosition: null,
  runTime: '09:30',
  timeZone: 'America/New_York',
  startDate: '2026-12-01',
  endDate: null,
  ...overrides,
});

const input = (overrides = {}, workflow = 'job_execution') => ({
  schedule: schedule(overrides),
  customerId: CUSTOMER,
  jobId: JOB,
  correlationId: CORRELATION,
  operationId: OPERATION,
  workflow,
});

const flowOf = (overrides, workflow) =>
  buildScheduleFlow(input(overrides, workflow));

test('the schedule flow passes the table rule and the Kestra flow ID rule', () => {
  assert.equal(scheduleFlowId(SCHEDULE), `schedule-${SCHEDULE}`);
  assert.match(scheduleFlowId(SCHEDULE), /^[a-z][a-z0-9_-]{0,62}$/);
  assert.throws(() => scheduleFlowId('not-a-uuid'));
  const flow = flowOf();
  assert.equal(flow['id'], `schedule-${SCHEDULE}`);
  assert.equal(flow['namespace'], 'campus.application');
});

test('daily uses the local run time, the zone, NONE catch-up, and expression conditions', () => {
  const flow = flowOf();
  assert.deepEqual(flow['labels'], { 'cc.operation': OPERATION });
  const [trigger] = flow['triggers'];
  assert.equal(trigger.type, 'io.kestra.plugin.core.trigger.Schedule');
  assert.equal(trigger.cron, '30 9 * * *');
  assert.equal(trigger.timezone, 'America/New_York');
  assert.equal(trigger.recoverMissedSchedules, 'NONE');
  assert.equal(trigger.conditions.length, 1);
  for (const condition of trigger.conditions) {
    assert.equal(condition.type, 'io.kestra.plugin.core.condition.Expression');
    assert.match(condition.expression, /America\/New_York/);
  }
  assert.equal(flow['concurrency'], undefined);
  const source = JSON.stringify(flow);
  assert.equal(source.includes('DayWeek'), false);
  assert.equal(source.includes('DayWeekInMonth'), false);
});

test('weekly carries the sorted weekdays safely and the interval and start conditions', () => {
  const flow = flowOf({
    frequency: 'weekly',
    weekdays: [5, 1],
    weekInterval: 2,
  });
  const [trigger] = flow['triggers'];
  assert.equal(trigger.cron, '30 9 * * 1,5');
  for (const condition of trigger.conditions) {
    assert.equal(condition.type, 'io.kestra.plugin.core.condition.Expression');
    assert.match(condition.expression, /America\/New_York/);
  }
  assert.equal(trigger.conditions.length, 2);
  assert.match(
    trigger.conditions[0].expression,
    /1796083200000/,
    '2026-12-01 is compared as midnight UTC milliseconds.',
  );
  assert.match(trigger.conditions[1].expression, /% 1209600000/);
});

test('monthly-day first and last use their cron windows and last-day condition', () => {
  const first = flowOf({ frequency: 'monthly-day', monthEdge: 'first' });
  assert.equal(first['triggers'][0].cron, '30 9 1 * *');
  const last = flowOf({ frequency: 'monthly-day', monthEdge: 'last' });
  assert.equal(last['triggers'][0].cron, '30 9 28-31 * *');
  assert.equal(last['triggers'][0].conditions.length, 2);
  const lastDay = last['triggers'][0].conditions[1];
  assert.equal(lastDay.type, 'io.kestra.plugin.core.condition.Expression');
  assert.match(
    lastDay.expression,
    /date\('yyyy-MM-dd', timeZone='America\/New_York'\) \| dateAdd\(1, 'DAYS', 'dd', 'UTC', existingFormat='yyyy-MM-dd'\)/,
  );
  assert.match(lastDay.expression, /== '01'/);
});

test('monthly-weekday position N and last pin the local weekday and month', () => {
  const second = flowOf({
    frequency: 'monthly-weekday',
    monthWeekday: 3,
    monthWeekdayPosition: '2',
  });
  assert.equal(second['triggers'][0].cron, '30 9 8-14 * *');
  assert.equal(second['triggers'][0].conditions.length, 2);
  for (const condition of second['triggers'][0].conditions) {
    assert.equal(condition.type, 'io.kestra.plugin.core.condition.Expression');
    assert.match(condition.expression, /America\/New_York/);
  }
  const fifth = flowOf({
    frequency: 'monthly-weekday',
    monthWeekday: 7,
    monthWeekdayPosition: '5',
  });
  assert.equal(fifth['triggers'][0].cron, '30 9 29-31 * *');
  const last = flowOf({
    frequency: 'monthly-weekday',
    monthWeekday: 3,
    monthWeekdayPosition: 'last',
  });
  assert.equal(last['triggers'][0].cron, '30 9 22-31 * *');
  assert.equal(last['triggers'][0].conditions.length, 3);
  const month = last['triggers'][0].conditions[2];
  assert.equal(month.type, 'io.kestra.plugin.core.condition.Expression');
  assert.match(
    month.expression,
    /date\('yyyy-MM-dd', timeZone='America\/New_York'\) \| dateAdd\(7, 'DAYS', 'yyyy-MM', 'UTC', existingFormat='yyyy-MM-dd'\)/,
  );
  assert.match(
    month.expression,
    /date\('yyyy-MM', timeZone='America\/New_York'\)/,
  );
});

test('an end date adds one zone-named expression condition and every kind names its zone', () => {
  const kinds = [
    schedule(),
    schedule({ frequency: 'weekly', weekdays: [3], weekInterval: 1 }),
    schedule({ frequency: 'monthly-day', monthEdge: 'first' }),
    schedule({ frequency: 'monthly-day', monthEdge: 'last' }),
    schedule({
      frequency: 'monthly-weekday',
      monthWeekday: 2,
      monthWeekdayPosition: '3',
    }),
    schedule({
      frequency: 'monthly-weekday',
      monthWeekday: 2,
      monthWeekdayPosition: 'last',
    }),
  ];
  for (const rule of kinds) {
    for (const zone of ['America/New_York', 'Pacific/Auckland']) {
      const flow = buildScheduleFlow({
        schedule: { ...rule, timeZone: zone, endDate: '2027-03-01' },
        customerId: CUSTOMER,
        jobId: JOB,
        correlationId: CORRELATION,
        operationId: OPERATION,
        workflow: 'job_execution',
      });
      const [trigger] = flow['triggers'];
      assert.ok(trigger.conditions.length >= 2);
      for (const condition of trigger.conditions) {
        assert.equal(
          condition.type,
          'io.kestra.plugin.core.condition.Expression',
        );
        assert.match(
          condition.expression,
          new RegExp(zone.replaceAll('/', '\\/')),
        );
      }
    }
  }
});

test('the claim task posts scheduleClaim and the If starts job_execution with trigger schedule', () => {
  const flow = flowOf();
  assert.deepEqual(
    flow['tasks'].map((task) => task.id),
    ['claim', 'run'],
  );
  const [claim, run] = flow['tasks'];
  assert.equal(claim.type, 'io.kestra.plugin.core.http.Request');
  assert.equal(claim.method, 'POST');
  assert.equal(claim.uri, '{{ envs.cc_worker_base_url }}/dispatch/job-step');
  assert.equal(claim.contentType, 'application/json');
  assert.equal(claim.timeout, 'PT1H');
  const body = JSON.parse(claim.body);
  assert.deepEqual(Object.keys(body), [
    'step',
    'customerId',
    'jobId',
    'scheduleId',
    'kestraExecutionId',
    'dueAt',
  ]);
  assert.equal(body.step, 'scheduleClaim');
  assert.equal(body.customerId, CUSTOMER);
  assert.equal(body.jobId, JOB);
  assert.equal(body.scheduleId, SCHEDULE);
  assert.equal(body.kestraExecutionId, '{{ execution.id }}');
  assert.equal(body.dueAt, '{{ trigger.date }}');

  assert.equal(run.type, 'io.kestra.plugin.core.flow.If');
  assert.equal(run.condition, '{{ fromJson(outputs.claim.body).run }}');
  assert.equal(run.then.length, 1);
  const [start] = run.then;
  assert.equal(start.type, 'io.kestra.plugin.core.flow.Subflow');
  assert.equal(start.namespace, 'campus.application');
  assert.equal(start.flowId, 'job_execution');
  assert.equal(start.wait, true);
  assert.deepEqual(start.inputs, {
    customerId: CUSTOMER,
    jobId: JOB,
    correlationId: CORRELATION,
    trigger: 'schedule',
  });
  assert.equal(flow['concurrency'], undefined);
});

test('a Reboot job starts job_execution_poll and a deviceUpdate job starts job_execution', () => {
  const update = flowOf({}, 'job_execution');
  const reboot = flowOf({}, 'job_execution_poll');
  const updateStart = update['tasks'][1].then[0];
  const rebootStart = reboot['tasks'][1].then[0];
  assert.equal(updateStart.flowId, 'job_execution');
  assert.equal(rebootStart.flowId, 'job_execution_poll');
  assert.equal(rebootStart.type, 'io.kestra.plugin.core.flow.Subflow');
  assert.equal(rebootStart.namespace, 'campus.application');
  assert.equal(rebootStart.wait, true);
  assert.deepEqual(rebootStart.inputs, {
    customerId: CUSTOMER,
    jobId: JOB,
    correlationId: CORRELATION,
    trigger: 'schedule',
  });
  // Every other key of the document stays: only the started workflow differs.
  const expected = flowOf({}, 'job_execution');
  expected.tasks[1].then[0].flowId = 'job_execution_poll';
  assert.deepEqual(reboot, expected);
});

test('every schedulable type of migration 046 maps to a registered workflow and its flow', () => {
  // deployment/postgres/migrations/046-job-schedules.sql:271-273.
  const schedulable = [
    'deviceUpdate',
    'deviceCommand',
    'deviceExport',
    'userAttributeUpdate',
    'deviceFullSync',
    'userFullSync',
  ];
  for (const type of schedulable) {
    const workflow = JOB_WORKFLOWS.get(type);
    assert.equal(
      workflow === 'job_execution' || workflow === 'job_execution_poll',
      true,
      `${type} has a registered workflow`,
    );
    const flow = buildScheduleFlow({ ...input(), workflow });
    assert.equal(flow['tasks'][1].then[0].flowId, workflow, type);
  }
  assert.equal(JOB_WORKFLOWS.get('deviceCommand'), 'job_execution_poll');
  assert.equal(JOB_WORKFLOWS.get('deviceUpdate'), 'job_execution');
});

test('the flow document is parseable JSON, so it travels as application/x-yaml', () => {
  const document = scheduleFlowDocument(input());
  assert.deepEqual(JSON.parse(document), flowOf());
  const other = scheduleFlowDocument({
    ...input(),
    operationId: '66666666-6666-4666-8666-666666666666',
  });
  assert.notEqual(
    document,
    other,
    'Each upload carries its own operation identity even with the same rule and correlation.',
  );
  const flow = flowOf();
  const source = JSON.stringify(flow);
  for (const forbidden of [
    'deviceUpdate',
    'deviceFullSync',
    'listFromApi',
    'updateEntityCache',
    'split',
    'finalize',
  ])
    assert.equal(source.includes(forbidden), false, forbidden);
});

test('the builder refuses values that could alter the flow document', () => {
  assert.throws(() =>
    buildScheduleFlow({ ...input(), customerId: 'C012" }], "x": "y' }),
  );
  assert.throws(() => flowOf({ timeZone: "America/New_York' }}]" }));
  assert.throws(() => flowOf({ startDate: '2026-12-01T00:00:00Z' }));
  assert.throws(() =>
    buildScheduleFlow({ ...input(), operationId: 'not-a-uuid' }),
  );
  assert.throws(() =>
    flowOf({ frequency: 'weekly', weekdays: [0], weekInterval: 1 }),
  );
  assert.throws(() =>
    flowOf({
      frequency: 'monthly-weekday',
      monthWeekday: 3,
      monthWeekdayPosition: '9',
    }),
  );
  for (const workflow of [
    'job_execution_batch',
    'job_execution_other',
    '',
    undefined,
  ])
    assert.throws(() => buildScheduleFlow({ ...input(), workflow }));
});
