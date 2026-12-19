/**
 * The per-schedule Kestra flow of slice 11b (Ruling 1).
 *
 * One flow per schedule holds one `Schedule` trigger in the schedule zone and two tasks: a
 * `scheduleClaim` request to the worker gate, and one `If` that starts the registered workflow of
 * the job type only when the claim answers `run` true. The flow holds no job type, no step name,
 * and no concurrency block: Kestra owns the clock and the worker owns every decision (decision B).
 *
 * The builder returns a JSON document. JSON is YAML, so the API sends it as application/x-yaml.
 * It validates every value and serializes the document with JSON.stringify; it never concatenates
 * request text into the flow. Every condition is `Expression` and reads the local date of the
 * trigger instant in the schedule zone, with the zone named in the expression. The built-in
 * DayWeek and DayWeekInMonth conditions read the UTC date and are never used (spike lines
 * 271-279).
 *
 * Each upload carries one operation ID as a flow label. The label makes the uploaded document of
 * one write unique even when the rule and the correlation ID repeat, so a failed write cleanup
 * proves ownership from the exact source under the job lock (review round 2 R3).
 */

export type ScheduleFlowFrequency =
  | 'daily'
  | 'weekly'
  | 'monthly-day'
  | 'monthly-weekday';

export interface ScheduleFlowSchedule {
  readonly scheduleId: string;
  readonly frequency: ScheduleFlowFrequency;
  readonly weekdays: readonly number[] | null;
  readonly weekInterval: number | null;
  readonly monthEdge: 'first' | 'last' | null;
  readonly monthWeekday: number | null;
  readonly monthWeekdayPosition: '1' | '2' | '3' | '4' | '5' | 'last' | null;
  readonly runTime: string;
  readonly timeZone: string;
  readonly startDate: string;
  readonly endDate: string | null;
}

/** The two registered job workflow IDs that a scheduled run can start. */
export type ScheduleJobWorkflow = 'job_execution' | 'job_execution_poll';

export interface ScheduleFlowInput {
  readonly schedule: ScheduleFlowSchedule;
  readonly customerId: string;
  readonly jobId: string;
  readonly correlationId: string;
  readonly operationId: string;
  /** The registered workflow of the job type: `job_execution` or `job_execution_poll`. */
  readonly workflow: ScheduleJobWorkflow;
}

const millisecondsPerDay = 86_400_000;
const millisecondsPerWeek = 7 * millisecondsPerDay;
/** 1970-01-01 was a Thursday (ISO weekday 4), so +3 days mod 7 aligns 0 to Monday. */
const weekdayOffset = 3 * millisecondsPerDay;

const claimRequestForm = {
  type: 'io.kestra.plugin.core.http.Request',
  method: 'POST',
  contentType: 'application/json',
  uri: '{{ envs.cc_worker_base_url }}/dispatch/job-step',
  timeout: 'PT1H',
  options: {
    timeout: {
      connectTimeout: 'PT3S',
      readIdleTimeout: 'PT1H',
    },
  },
  retry: {
    type: 'constant',
    interval: 'PT5S',
    maxAttempts: 3,
    warningOnRetry: false,
  },
};

/** The flow ID of one schedule: `schedule-<schedule_id>`. */
export function scheduleFlowId(scheduleId: string): string {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      scheduleId,
    )
  )
    throw new Error('The schedule ID is invalid.');
  return `schedule-${scheduleId}`;
}

function requiredZone(zone: string): string {
  if (!/^[A-Za-z0-9_+\-/]{1,64}$/.test(zone))
    throw new Error('The schedule time zone is invalid.');
  return zone;
}

function requiredDate(value: string | null): string {
  if (value === null || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    throw new Error('The schedule date is invalid.');
  return value;
}

function dayMilliseconds(date: string): number {
  const [year, month, day] = requiredDate(date)
    .split('-')
    .map((part) => Number(part));
  return Date.UTC(year as number, (month as number) - 1, day as number);
}

function cronOf(schedule: ScheduleFlowSchedule): string {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.runTime))
    throw new Error('The schedule run time is invalid.');
  const minute = Number(schedule.runTime.slice(3, 5));
  const hour = Number(schedule.runTime.slice(0, 2));
  const head = `${minute} ${hour}`;
  if (schedule.frequency === 'daily') return `${head} * * *`;
  if (schedule.frequency === 'weekly') {
    const weekdays = [...(schedule.weekdays ?? [])];
    if (
      weekdays.length === 0 ||
      weekdays.some((day) => !Number.isInteger(day) || day < 1 || day > 7) ||
      new Set(weekdays).size !== weekdays.length
    )
      throw new Error('The schedule weekdays are invalid.');
    return `${head} * * ${weekdays.sort((a, b) => a - b).join(',')}`;
  }
  if (schedule.frequency === 'monthly-day') {
    if (schedule.monthEdge === 'first') return `${head} 1 * *`;
    if (schedule.monthEdge === 'last') return `${head} 28-31 * *`;
    throw new Error('The schedule month edge is invalid.');
  }
  if (schedule.frequency === 'monthly-weekday') {
    if (schedule.monthWeekdayPosition === 'last') return `${head} 22-31 * *`;
    const position = Number(schedule.monthWeekdayPosition);
    if (!Number.isInteger(position) || position < 1 || position > 5)
      throw new Error('The schedule weekday position is invalid.');
    return `${head} ${7 * position - 6}-${Math.min(7 * position, 31)} * *`;
  }
  throw new Error('The schedule frequency is invalid.');
}

/** The local date of the trigger instant in the schedule zone, as YYYY-MM-DD. */
function localDate(zone: string): string {
  return `trigger.date | date('yyyy-MM-dd', timeZone='${zone}')`;
}

/** The local month of the trigger instant in the schedule zone, as YYYY-MM. */
function localMonth(zone: string): string {
  return `trigger.date | date('yyyy-MM', timeZone='${zone}')`;
}

/**
 * The local date of the trigger instant, read as midnight UTC milliseconds. The difference of
 * two local dates is then a whole number of calendar days, independent of daylight saving.
 */
function localDayMilliseconds(zone: string): string {
  return `(${localDate(zone)} | timestampMilli(existingFormat='yyyy-MM-dd', timeZone='UTC'))`;
}

/** The ISO weekday (Monday 1 to Sunday 7) of the local trigger date. */
function weekdayCondition(zone: string, weekday: number): string {
  return `((${localDayMilliseconds(zone)} + ${weekdayOffset}) % ${millisecondsPerWeek}) == ${(weekday - 1) * millisecondsPerDay}`;
}

function conditionsOf(schedule: ScheduleFlowSchedule): string[] {
  const zone = requiredZone(schedule.timeZone);
  const start = requiredDate(schedule.startDate);
  const conditions: string[] = [
    `(${localDayMilliseconds(zone)}) >= ${dayMilliseconds(start)}`,
  ];
  if (schedule.endDate !== null) {
    const end = requiredDate(schedule.endDate);
    conditions.push(
      `(${localDayMilliseconds(zone)}) <= ${dayMilliseconds(end)}`,
    );
  }
  if (schedule.frequency === 'weekly') {
    const interval = schedule.weekInterval;
    if (!Number.isInteger(interval) || (interval as number) < 1)
      throw new Error('The schedule week interval is invalid.');
    const anchor = dayMilliseconds(start);
    const period = millisecondsPerWeek * (interval as number);
    // floor((localDay - startDay) / 7) mod interval == 0, with no division around DST:
    // ((localDay - startDay) mod (7 * interval)) < 7. The start condition removes earlier days.
    conditions.push(
      `((${localDayMilliseconds(zone)} - ${anchor}) % ${period}) < ${millisecondsPerWeek}`,
    );
  }
  if (schedule.frequency === 'monthly-day' && schedule.monthEdge === 'last') {
    // Add the day to the local calendar date parsed as UTC midnight. Adding to the trigger
    // timestamp adds elapsed hours, which crosses a month end wrong across a DST change.
    conditions.push(
      `(${localDate(zone)} | dateAdd(1, 'DAYS', 'dd', 'UTC', existingFormat='yyyy-MM-dd')) == '01'`,
    );
  }
  if (schedule.frequency === 'monthly-weekday') {
    const weekday = schedule.monthWeekday;
    if (
      !Number.isInteger(weekday) ||
      (weekday as number) < 1 ||
      (weekday as number) > 7
    )
      throw new Error('The schedule weekday is invalid.');
    conditions.push(weekdayCondition(zone, weekday as number));
    if (schedule.monthWeekdayPosition === 'last') {
      conditions.push(
        `(${localDate(zone)} | dateAdd(7, 'DAYS', 'yyyy-MM', 'UTC', existingFormat='yyyy-MM-dd')) != (${localMonth(zone)})`,
      );
    }
  }
  return conditions;
}

function requiredWorkflow(workflow: unknown): ScheduleJobWorkflow {
  if (workflow !== 'job_execution' && workflow !== 'job_execution_poll')
    throw new Error('The schedule job workflow is invalid.');
  return workflow;
}

export function buildScheduleFlow(
  input: ScheduleFlowInput,
): Record<string, unknown> {
  const { schedule } = input;
  const workflow = requiredWorkflow(input.workflow);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.customerId))
    throw new Error('The schedule customer ID is invalid.');
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      input.jobId,
    )
  )
    throw new Error('The schedule job ID is invalid.');
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      input.correlationId,
    )
  )
    throw new Error('The schedule correlation ID is invalid.');
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      input.operationId,
    )
  )
    throw new Error('The schedule operation ID is invalid.');
  const flowId = scheduleFlowId(schedule.scheduleId);
  const zone = requiredZone(schedule.timeZone);
  const conditions = conditionsOf(schedule);
  return {
    id: flowId,
    namespace: 'campus.application',
    labels: { 'cc.operation': input.operationId },
    triggers: [
      {
        id: 'schedule',
        type: 'io.kestra.plugin.core.trigger.Schedule',
        cron: cronOf(schedule),
        timezone: zone,
        recoverMissedSchedules: 'NONE',
        conditions: conditions.map((expression) => ({
          type: 'io.kestra.plugin.core.condition.Expression',
          expression: `{{ ${expression} }}`,
        })),
      },
    ],
    tasks: [
      {
        id: 'claim',
        ...claimRequestForm,
        headers: {
          Authorization: "Bearer {{ secret('CC_WORKER_DISPATCH_TOKEN') }}",
        },
        body: JSON.stringify({
          step: 'scheduleClaim',
          customerId: input.customerId,
          jobId: input.jobId,
          scheduleId: schedule.scheduleId,
          kestraExecutionId: '{{ execution.id }}',
          dueAt: '{{ trigger.date }}',
        }),
      },
      {
        id: 'run',
        type: 'io.kestra.plugin.core.flow.If',
        condition: '{{ fromJson(outputs.claim.body).run }}',
        then: [
          {
            id: 'startJob',
            type: 'io.kestra.plugin.core.flow.Subflow',
            namespace: 'campus.application',
            flowId: workflow,
            wait: true,
            inputs: {
              customerId: input.customerId,
              jobId: input.jobId,
              correlationId: input.correlationId,
              trigger: 'schedule',
            },
          },
        ],
      },
    ],
  };
}

/** The flow JSON text that the API posts as application/x-yaml. */
export function scheduleFlowDocument(input: ScheduleFlowInput): string {
  return JSON.stringify(buildScheduleFlow(input), null, 2);
}
