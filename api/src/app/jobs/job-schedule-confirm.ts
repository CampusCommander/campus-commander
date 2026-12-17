import { createHash } from 'node:crypto';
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
  /** Whether the jobConfig of a job ID exists; detects an orphan file of a rollback. */
  configExists?(jobId: string): Promise<boolean>;
}

/** Attempts to find an unused job ID after rolled-back confirmations left orphan jobConfigs. */
export const MAX_CONFIRM_ATTEMPTS = 16;

/** The UUIDv5 namespace of the retry job IDs after a rolled-back confirmation. */
const CONFIRM_ATTEMPT_NAMESPACE = Buffer.from(
  '6ba7b8109dad11d180b400c04fd430c8',
  'hex',
);

/**
 * Ruling 5: a rolled-back job ID keeps its jobConfig file, and no row holds that ID. Attempt 0
 * keeps the base fence; each later attempt derives a new UUID so the retry writes a fresh file
 * that agrees with its new row.
 */
export function confirmationAttemptJobId(
  baseJobId: string,
  attempt: number,
): string {
  if (!Number.isSafeInteger(attempt) || attempt < 0)
    throw new Error('The confirmation attempt is invalid.');
  if (attempt === 0) return baseJobId;
  const bytes = Buffer.from(
    createHash('sha1')
      .update(CONFIRM_ATTEMPT_NAMESPACE)
      .update(Buffer.from(`${baseJobId}:${attempt}`, 'utf8'))
      .digest()
      .subarray(0, 16),
  );
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Whether a file fault reports an existing jobConfig file in the error or its cause. */
export function isJobFileExists(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8; depth += 1) {
    if (current instanceof JobFileExistsError) return true;
    if (typeof current !== 'object' || current === null) return false;
    const record = current as { code?: unknown; cause?: unknown };
    if (record.code === 'JOB_FILE_EXISTS') return true;
    current = record.cause;
  }
  return false;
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
      // Ruling 5: a rolled-back job ID keeps its jobConfig file. The caller detects the orphan
      // and retries under a new job ID; an existing file is never accepted silently.
      await deps.jobStart.writeConfig(creation, input);
    },
  });
  return { scheduleId: created.scheduleId, uploaded: created.uploadedFlow };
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
