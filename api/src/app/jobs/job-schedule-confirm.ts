import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  DEFAULT_CUSTOMER_TIME_ZONE,
  InvalidScheduleError,
  parseJobScheduleBody,
  resolveJobScheduleBody,
  type JobSchedule,
  type JobScheduleBody,
  type ResolvedJobScheduleBody,
  type SessionResponse,
} from '@campus/application-contracts';
import { JobFileExistsError } from '@campus/job-files';
import type { JobCreation, ScheduledStartInput } from './job-start';
import type {
  JobSchedulesService,
  ScheduleActor,
  ScheduleDatabase,
  ScheduleDatabaseClient,
  ScheduleUploadedFlow,
} from './job-schedules';
import type { JobScheduleReads } from './job-schedule-reads';

/** Shared schedule confirm steps of slice 11c2 on the caller's transaction client. */
export interface ConfirmJobConfigWriter {
  writeConfig(creation: JobCreation, input: ScheduledStartInput): Promise<void>;
}

export interface ScheduleConfirmDeps {
  schedules: Pick<
    JobSchedulesService,
    'createOnClient' | 'discardUploaded' | 'translate'
  >;
  jobStart: ConfirmJobConfigWriter;
}

/** Lazily build the schedule service so a run-now route imports no deployment parser. */
export async function scheduleConfirmDeps(
  database: ScheduleDatabase,
  jobStart: ConfirmJobConfigWriter,
): Promise<ScheduleConfirmDeps> {
  const [{ ConfigurationService }, { JobSchedulesService }] = await Promise.all(
    [
      import('../configuration/configuration.service.js'),
      import('./job-schedules.js'),
    ],
  );
  return {
    schedules: new JobSchedulesService(new ConfigurationService(), database),
    jobStart,
  };
}

/** Ruling 2: validate the confirm schedule body before any SQL call. */
export function validateConfirmSchedule(
  body: unknown,
): JobScheduleBody | undefined {
  if (body === undefined) return undefined;
  try {
    return parseJobScheduleBody(body);
  } catch (error) {
    if (error instanceof InvalidScheduleError)
      throw new BadRequestException({ error: 'invalid-schedule' });
    throw error;
  }
}

/** The job type of one device preview action (slices 6a and 6b). */
export function scheduleFlowType(
  action: string,
): 'deviceUpdate' | 'deviceStatus' | 'deviceCommand' {
  if (action === 'annotated-location') return 'deviceUpdate';
  if (action === 'disable' || action === 'reenable' || action === 'deprovision')
    return 'deviceStatus';
  return 'deviceCommand';
}

/** Ruling 3: only repeatable flows take a schedule; the SQL writer checks again. */
export function assertScheduleAdmitted(
  type: string,
  action: string | null,
): void {
  const admitted =
    type === 'deviceUpdate' ||
    type === 'deviceExport' ||
    (type === 'deviceCommand' && action === 'reboot');
  if (!admitted)
    throw new ConflictException({
      error: 'job-type-unschedulable',
      type,
      action,
    });
}

/** Ruling 2: add the customer's effective time zone when the body omits one. */
export async function resolveConfirmSchedule(
  client: ScheduleDatabaseClient,
  actor: ScheduleActor['identity'],
  body: JobScheduleBody,
): Promise<ResolvedJobScheduleBody> {
  try {
    if (body === null || typeof body !== 'object')
      throw new InvalidScheduleError('The schedule body is invalid.');
    if (body.timeZone !== undefined)
      return resolveJobScheduleBody(body, body.timeZone);
    const zone = (
      await client.query('SELECT cc.job_schedule_time_zone($1,$2) AS result', [
        actor.id,
        actor.permissionVersion,
      ])
    ).rows[0]?.['result'];
    return resolveJobScheduleBody(
      body,
      typeof zone === 'string' ? zone : DEFAULT_CUSTOMER_TIME_ZONE,
    );
  } catch (error) {
    if (error instanceof InvalidScheduleError)
      throw new BadRequestException({ error: 'invalid-schedule' });
    throw error;
  }
}

/**
 * Rulings 4 and 5: steps 2 to 4 on the caller's client; the confirming person creates the
 * schedule. Answers the uploaded flow so the caller discards it once on a commit fault.
 */
export async function writeConfirmSchedule(
  deps: ScheduleConfirmDeps,
  client: ScheduleDatabaseClient,
  creation: JobCreation,
  input: ScheduledStartInput,
  body: ResolvedJobScheduleBody,
): Promise<{ scheduleId: string; uploaded: ScheduleUploadedFlow }> {
  // Uploads inside this transaction can exceed the pool's 5s idle deadline.
  await client.query('SET LOCAL idle_in_transaction_session_timeout = 0');
  const created = await deps.schedules.createOnClient(client, {
    session: { identity: input.session.identity },
    customerId: input.customerId,
    displayId: creation.displayId,
    rule: body,
    correlationId: input.correlationId,
    afterInsert: async () => {
      await writeJobConfig(deps, creation, input);
    },
  });
  return { scheduleId: created.scheduleId, uploaded: created.uploadedFlow };
}

/** Ruling 5: a rolled-back job ID keeps its jobConfig file; reuse it on retry. */
async function writeJobConfig(
  deps: ScheduleConfirmDeps,
  creation: JobCreation,
  input: ScheduledStartInput,
): Promise<void> {
  try {
    await deps.jobStart.writeConfig(creation, input);
  } catch (error) {
    const cause = (error as { cause?: unknown })?.cause;
    if (
      error instanceof JobFileExistsError ||
      cause instanceof JobFileExistsError ||
      (error as { code?: unknown })?.code === 'JOB_FILE_EXISTS' ||
      (cause as { code?: unknown } | undefined)?.code === 'JOB_FILE_EXISTS'
    )
      return;
    throw error;
  }
}

/** Ruling 5: a commit fault after upload deletes the schedule flow once. */
export async function discardConfirmSchedule(
  deps: Pick<ScheduleConfirmDeps, 'schedules'>,
  uploaded: ScheduleUploadedFlow | undefined,
): Promise<void> {
  await deps.schedules.discardUploaded(uploaded);
}

/** Rulings 6 and 7: read the job schedule answer through the 11c1 reader. */
export async function confirmScheduleAnswer(
  reads: Pick<JobScheduleReads, 'readByJob'>,
  actor: ScheduleActor['identity'],
  customerId: string,
  displayId: string,
): Promise<JobSchedule | null> {
  const session = {
    identity: {
      id: actor.id,
      permissionVersion: actor.permissionVersion,
    },
  } as unknown as SessionResponse;
  return await reads.readByJob(session, customerId, displayId);
}

/** Ruling 7: a receipt carries `schedule` only when its job holds one. */
export function withScheduleAnswer<T extends object>(
  receipt: T,
  schedule: JobSchedule | null,
): T & { schedule?: JobSchedule } {
  return schedule === null ? receipt : { ...receipt, schedule };
}
