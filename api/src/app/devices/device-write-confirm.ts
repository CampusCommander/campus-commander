import { randomUUID } from 'node:crypto';
import {
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  deviceUpdateJobReceiptSchema,
  type DeviceUpdateJobReceipt,
  type JobScheduleBody,
  type ResolvedJobScheduleBody,
} from '@campus/application-contracts';
import {
  JobStart,
  type JobCreation,
  type JobStartInput,
} from '../jobs/job-start';
import { JobScheduleReads } from '../jobs/job-schedule-reads';
import { jobTargetPaths } from '../jobs/job-target-paths';
import {
  assertScheduleAdmitted,
  committedPreviewConfirmationJobId,
  confirmationAttemptJobId,
  confirmationAttemptJobIds,
  confirmScheduleAnswer,
  discardConfirmSchedule,
  isJobFileExists,
  lockConfirmationIdentity,
  MAX_CONFIRM_ATTEMPTS,
  resolveConfirmSchedule,
  scheduleConfirmDeps,
  scheduleFlowType,
  validateConfirmSchedule,
  withScheduleAnswer,
  writeConfirmSchedule,
  type ScheduleConfirmDeps,
} from '../jobs/job-schedule-confirm';
import type { ScheduleUploadedFlow } from '../jobs/job-schedules';
import { deviceWriteFunctionError } from './device-updates';
import {
  DevicePreviewFiles,
  devicePreviewJobId,
  type DevicePreviewSummary,
} from './device-preview-files';

/** The start port that the device preview refresh uses. */
export type DeviceStartPort = Pick<JobStart, 'start'>;

/** The injection token of the shared start port; the devices module maps it to `JobStart`. */
export const DEVICE_START_PORT = Symbol('device-start-port');

/**
 * The one confirmation entry point of a device write. One transaction runs the first confirmation
 * checks, the confirmation, and the second confirmation checks. Card B9 calls it from the device
 * update and device action confirmations and from the import execution.
 *
 * Slice 6a adds the confirm switch: an update or status action creates a new-model job and starts
 * the generic execution workflow (scope item 9). A command confirm and a scheduled confirmation
 * create their new-model job and start their workflow as well. No action uses the retired batch
 * pipeline.
 */

export interface ConfirmQueryResult {
  rows: Record<string, unknown>[];
}
export interface ConfirmQueryClient {
  query(text: string, values?: unknown[]): Promise<ConfirmQueryResult>;
}
export interface WriteConfirmDatabase {
  connection: ConfirmQueryClient;
  transaction<T>(run: (client: ConfirmQueryClient) => Promise<T>): Promise<T>;
}

/** One confirmation request. The actor and the customer name the session of the route. */
export interface WriteConfirmRequest {
  actorId: string;
  permissionVersion: number;
  customerId: string;
  previewId: string;
  manifestDigest: string;
  /** The trimmed typed phrase of the action, or null for an action without a phrase. */
  typedPhrase: string | null;
  /** The schedule body of a scheduled confirmation (slice 11c2). Absent means run now. */
  schedule?: JobScheduleBody;
}

/** The answer of one confirmation. The receipt is the same object that the old path answers. */
export interface WriteConfirmation {
  receipt: DeviceUpdateJobReceipt;
  existing: boolean;
}

export interface ConfirmWithinOptions {
  /**
   * The candidate job ID of this confirmation attempt. Absent keeps the derived preview job ID;
   * a retry after an orphan jobConfig file passes a later attempt (Ruling 5).
   */
  jobId?: string;
  /**
   * The launch of a new-model job that this call created. It runs after the commit of the
   * confirmation transaction, because the jobConfig file and the Kestra start follow it.
   */
  onCreated?: (launch: () => Promise<void>) => void;
  /** The parsed schedule body of a scheduled confirmation (slice 11c2 Ruling 2). */
  schedule?: JobScheduleBody;
  /** Receives the uploaded schedule flow for the commit-fault cleanup of Ruling 5. */
  onScheduleUploaded?: (uploaded: ScheduleUploadedFlow) => void;
}

const beginPreviewSql =
  'SELECT cc.begin_device_preview_confirm($1::uuid,$2::integer,$3::text,$4::uuid,$5::jsonb,$6::boolean,$7::text) AS result';
const finishPreviewSql =
  'SELECT cc.finish_device_preview_confirm($1::uuid,$2::integer,$3::text,$4::uuid,$5::jsonb) AS result';

/**
 * The created time that the capacity check passes. `cc.create_job` answers the 24-character ISO
 * form, so a sample of the same width counts the same bytes.
 */
const capacityCreatedOn = '1970-01-01T00:00:00.000Z';

/** The action that runs the update family. Every other field action is not a device write. */
const updateActions: ReadonlySet<string> = new Set(['annotated-location']);

/** The three actions that run the status family (slice 6a ruling 2). */
const statusActions: ReadonlySet<string> = new Set([
  'disable',
  'reenable',
  'deprovision',
]);

/** The three actions that run the command family (card 6b scope item 2). */
const commandActions: ReadonlySet<string> = new Set([
  'reboot',
  'wipe-users',
  'powerwash',
]);

/** One eligible target of the stored preview. */
interface TargetRow {
  ordinal: number;
  deviceId: string;
  serialNumber: string;
  orgUnitPath: string | null;
  observedValue: string | null;
}

/** One eligible field row of the stored preview. */
interface FieldRow {
  ordinal: number;
  field: string;
  baselineValue: string | null;
  requestedValue: string | null;
}

/** The summary values that the two confirmation functions read (Ruling 5). */
function previewSummaryValues(
  frozen: DevicePreviewSummary,
): Record<string, unknown> {
  return {
    createdBy: frozen.createdBy,
    permissionVersion: frozen.permissionVersion,
    scopeRevision: frozen.scopeRevision,
    generation: frozen.generation,
    action: frozen.action,
    actionVersion: frozen.actionVersion,
    conflicts: frozen.conflicts,
    eligible: frozen.eligible,
    expiresAt: frozen.expiresAt,
  };
}

/** Internal signal: the candidate job ID holds an orphan jobConfig of a rolled-back attempt. */
class ConfirmationOrphanError extends Error {
  constructor(jobId: string) {
    super(`The confirmation job ID holds an orphan jobConfig: ${jobId}`);
    this.name = 'ConfirmationOrphanError';
  }
}

function receiptOf(value: unknown): DeviceUpdateJobReceipt {
  return deviceUpdateJobReceiptSchema.parse(value);
}

export class DeviceWriteConfirm {
  private readonly database: WriteConfirmDatabase;
  private readonly jobStart: JobStart;
  private readonly previews: DevicePreviewFiles;
  private readonly scheduleOption?: ScheduleConfirmDeps;
  private readonly scheduleReadsOption?: Pick<JobScheduleReads, 'readByJob'>;
  private scheduleDepsCache?: Promise<ScheduleConfirmDeps>;
  private scheduleReadsCache?: Promise<Pick<JobScheduleReads, 'readByJob'>>;

  constructor(
    database: WriteConfirmDatabase,
    jobStart: JobStart,
    previews: DevicePreviewFiles,
    options: {
      schedule?: ScheduleConfirmDeps;
      reads?: Pick<JobScheduleReads, 'readByJob'>;
    } = {},
  ) {
    this.database = database;
    this.jobStart = jobStart;
    this.previews = previews;
    this.scheduleOption = options.schedule;
    this.scheduleReadsOption = options.reads;
  }

  private scheduleDeps(): Promise<ScheduleConfirmDeps> {
    if (!this.scheduleDepsCache)
      this.scheduleDepsCache = this.scheduleOption
        ? Promise.resolve(this.scheduleOption)
        : scheduleConfirmDeps(this.database, this.jobStart);
    return this.scheduleDepsCache;
  }

  private scheduleReads(): Promise<Pick<JobScheduleReads, 'readByJob'>> {
    if (this.scheduleReadsOption)
      return Promise.resolve(this.scheduleReadsOption);
    this.scheduleReadsCache ??= Promise.resolve(
      new JobScheduleReads({ connection: this.database.connection }),
    );
    return this.scheduleReadsCache;
  }

  /** Read the summary file of the request. A missing or foreign summary answers 404. */
  private async summaryOf(
    request: WriteConfirmRequest,
  ): Promise<DevicePreviewSummary> {
    let frozen: DevicePreviewSummary | null;
    try {
      frozen = await this.previews.summary(request.previewId);
    } catch {
      throw new ServiceUnavailableException({
        reason: 'device-store-unavailable',
      });
    }
    if (
      !frozen ||
      frozen.createdBy !== request.actorId ||
      frozen.customerId !== request.customerId
    )
      throw new NotFoundException({ reason: 'preview-not-found' });
    return frozen;
  }

  /**
   * The confirmation of section 3 in one transaction: the begin check, the job creation, and the
   * finish check. A refusal maps through `deviceWriteFunctionError`. A throw rolls the transaction
   * back; a commit fault cleans up an uploaded schedule flow.
   *
   * The summary file is read before the transaction. A new-model job writes its jobConfig and
   * starts its workflow after the commit, because the row must hold no execution when either call
   * fails (slice 5 ruling 7).
   */
  async confirm(request: WriteConfirmRequest): Promise<WriteConfirmation> {
    const schedule = validateConfirmSchedule(request.schedule);
    const frozen = await this.summaryOf(request);
    if (schedule !== undefined)
      assertScheduleAdmitted(scheduleFlowType(frozen.action), frozen.action);
    const baseJobId = devicePreviewJobId(request.previewId);
    const candidates = confirmationAttemptJobIds(baseJobId);
    let confirmation: WriteConfirmation | undefined;
    let pendingLaunch: (() => Promise<void>) | undefined;
    for (let attempt = 0; confirmation === undefined; attempt += 1) {
      const pending: { launch?: () => Promise<void> } = {};
      let uploaded: ScheduleUploadedFlow | undefined;
      try {
        confirmation = await this.database.transaction(async (client) => {
          // Review R9: serialize with any in-flight confirmation of this identity and recover
          // every committed candidate before a creation-only preview expiry or connection check.
          // The begin function below repeats the current authority and customer checks.
          await lockConfirmationIdentity(client, baseJobId);
          const committed = await committedPreviewConfirmationJobId(
            client,
            candidates,
            request.customerId,
            request.actorId,
          );
          return this.confirmWithin(client, request, frozen, {
            schedule,
            jobId: committed ?? confirmationAttemptJobId(baseJobId, attempt),
            onScheduleUploaded: (flow) => {
              uploaded = flow;
            },
            onCreated: (launch) => {
              pending.launch = launch;
            },
          });
        });
        pendingLaunch = pending.launch;
      } catch (error) {
        const retryable =
          error instanceof ConfirmationOrphanError || isJobFileExists(error);
        if (retryable && attempt + 1 < MAX_CONFIRM_ATTEMPTS) continue;
        if (uploaded !== undefined)
          await discardConfirmSchedule(await this.scheduleDeps(), uploaded);
        if (error instanceof ConfirmationOrphanError)
          throw new ServiceUnavailableException({
            reason: 'job-store-unavailable',
          });
        // A schedule fault maps through the 11a refusals; a commit fault answers 503.
        if (schedule !== undefined)
          (await this.scheduleDeps()).schedules.translate(error);
        if (retryable)
          throw new ServiceUnavailableException({
            reason: 'job-store-unavailable',
          });
        throw error;
      }
    }
    if (confirmation === undefined)
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    // A failed file write or Kestra start answers as `JobStart` answers it: 503, and the row keeps
    // no execution (slice 5 ruling 7).
    if (pendingLaunch) await pendingLaunch();
    // Ruling 6: a repeat answers the stored schedule independently of the request's schedule key;
    // a job without a schedule answers no key.
    if (schedule !== undefined || confirmation.existing) {
      const answer = await confirmScheduleAnswer(
        await this.scheduleReads(),
        { id: request.actorId, permissionVersion: request.permissionVersion },
        request.customerId,
        confirmation.receipt.displayId,
      );
      return {
        ...confirmation,
        receipt: withScheduleAnswer(confirmation.receipt, answer),
      };
    }
    return confirmation;
  }

  /**
   * The steps of `confirm` on the caller's transaction client. The derived job ID fences one
   * preview to one job (Ruling 4). An orphan jobConfig moves the retry to a new job ID (Ruling 5).
   */
  async confirmWithin(
    client: ConfirmQueryClient,
    request: WriteConfirmRequest,
    frozen: DevicePreviewSummary,
    options: ConfirmWithinOptions = {},
  ): Promise<WriteConfirmation> {
    const schedule = validateConfirmSchedule(
      options.schedule ?? request.schedule,
    );
    if (schedule !== undefined)
      assertScheduleAdmitted(scheduleFlowType(frozen.action), frozen.action);
    const jobId = options.jobId ?? devicePreviewJobId(request.previewId);
    const begun = await this.call(client, beginPreviewSql, [
      request.actorId,
      request.permissionVersion,
      request.customerId,
      jobId,
      JSON.stringify(previewSummaryValues(frozen)),
      frozen.manifestDigest === request.manifestDigest,
      request.typedPhrase,
    ]);
    const beginOutcome = String(begun['outcome']);
    if (beginOutcome === 'existing')
      return { receipt: receiptOf(begun['receipt']), existing: true };
    if (beginOutcome !== 'ready') deviceWriteFunctionError(begun);
    await this.rejectOrphanConfig(jobId, schedule === undefined);
    let rule: ResolvedJobScheduleBody | undefined;
    if (schedule !== undefined) {
      try {
        rule = await resolveConfirmSchedule(
          client,
          {
            id: request.actorId,
            permissionVersion: request.permissionVersion,
          },
          schedule,
        );
      } catch (error) {
        (await this.scheduleDeps()).schedules.translate(error);
      }
    }
    return this.confirmDeviceWithin(
      client,
      request,
      frozen,
      jobId,
      options,
      rule,
    );
  }

  /**
   * The confirmation of slice 6a scope item 9 on the stateless preview files. One transaction holds
   * the begin check, the eligible read of the target files, `cc.create_job` with the derived job
   * ID, and the finish check. The jobConfig write and the Kestra start run after the commit through
   * `onCreated`.
   *
   * The jobConfig holds only eligible targets, each with its before and requested values (guard
   * G13). The round size is frozen from `googleBatchLimit` at confirm time (guard G2).
   */
  private async confirmDeviceWithin(
    client: ConfirmQueryClient,
    request: WriteConfirmRequest,
    frozen: DevicePreviewSummary,
    jobId: string,
    options: ConfirmWithinOptions,
    scheduleRule?: ResolvedJobScheduleBody,
  ): Promise<WriteConfirmation> {
    const settings = await this.call(
      client,
      'SELECT cc.job_settings($1) AS result',
      [request.customerId],
    );
    const roundSize = Number(settings['googleBatchLimit']);
    if (!Number.isInteger(roundSize) || roundSize < 1 || roundSize > 250)
      throw new Error('The job settings answer no Google batch limit.');
    const isUpdate = updateActions.has(frozen.action);
    let eligible;
    try {
      eligible = await this.previews.eligible(request.previewId, frozen);
    } catch {
      throw new ServiceUnavailableException({
        reason: 'device-store-unavailable',
      });
    }
    const targets = eligible.targets.map(
      (target): TargetRow => ({
        ordinal: target.ordinal,
        deviceId: target.deviceId,
        serialNumber: target.serialNumber,
        orgUnitPath: target.orgUnitPath,
        observedValue: target.observedValue,
      }),
    );
    const fields = eligible.fields.map(
      (field): FieldRow => ({
        ordinal: field.ordinal,
        field: field.field,
        baselineValue: field.baselineValue,
        requestedValue: field.requestedValue,
      }),
    );
    const changes = isUpdate ? (frozen.changes ?? []) : [];
    const items = jobItems(frozen.action, targets, fields);
    if (items.length === 0)
      deviceWriteFunctionError({ outcome: 'nothing-to-update' });
    const targetsById = new Map(
      targets.map((target) => [target.deviceId, target]),
    );
    const recorded = Object.fromEntries(
      items.flatMap((item) => {
        const deviceId = Object.keys(item)[0]!;
        const target = targetsById.get(deviceId);
        return target === undefined
          ? []
          : [
              [
                deviceId,
                {
                  orgUnitPath: target.orgUnitPath,
                  serialNumber: target.serialNumber,
                },
              ],
            ];
      }),
    );
    const itemIds = items.map((item) => Object.keys(item)[0]!);
    const moveDestinations: Record<string, unknown> = {};
    for (const item of items) {
      const deviceId = Object.keys(item)[0]!;
      const entry = item[deviceId] as Record<string, unknown>;
      if (!Object.hasOwn(entry, 'orgUnitPath')) continue;
      const change = entry['orgUnitPath'];
      moveDestinations[deviceId] =
        typeof change === 'object' && change !== null
          ? (change as Record<string, unknown>)['requested']
          : undefined;
    }
    const type = updateActions.has(frozen.action)
      ? 'deviceUpdate'
      : statusActions.has(frozen.action)
        ? 'deviceStatus'
        : 'deviceCommand';
    const input: JobStartInput = {
      session: {
        identity: {
          id: request.actorId,
          permissionVersion: request.permissionVersion,
        },
      },
      jobId,
      customerId: request.customerId,
      type,
      options:
        type === 'deviceUpdate'
          ? {
              action: frozen.action,
              actionVersion: frozen.actionVersion,
              changes,
              roundSize,
            }
          : type === 'deviceStatus'
            ? {
                action: frozen.action,
                deprovisionReason: frozen.deprovisionReason,
                roundSize,
              }
            : { action: frozen.action, roundSize },
      data: { devices: items, recorded },
      targetCount: items.length,
      action: frozen.action,
      targetOrgUnitPaths: jobTargetPaths(
        itemIds,
        recorded,
        moveDestinations,
      ),
      correlationId: randomUUID(),
    };
    // Review round 1 R4: a deterministic capacity refusal runs before the job row commits, so a
    // supported preview above the cap answers 413 and keeps no unusable link. An actual write or
    // start fault after the commit still answers 503 through `launch`.
    // Review rounds 3 R4c and 4 R4d: the aggregate results file is part of the same capacity
    // contract, measured from the admitted items and bounded by the one-string writer capacity, so
    // a start whose results bound is above the cap refuses here too.
    if (
      this.jobStart.jobConfigBytes(input, capacityCreatedOn) >
        this.jobStart.maximumJobConfigBytes ||
      this.jobStart.resultBytesUpperBound(input) >
        this.jobStart.maximumJobResultsBytes
    )
      throw new PayloadTooLargeException({ reason: 'selection-too-large' });
    const creation: JobCreation = await this.jobStart.create(client, input);
    const finished = await this.call(client, finishPreviewSql, [
      request.actorId,
      request.permissionVersion,
      request.customerId,
      creation.jobId,
      JSON.stringify(previewSummaryValues(frozen)),
    ]);
    if (String(finished['outcome']) !== 'created')
      deviceWriteFunctionError(finished);
    if (scheduleRule !== undefined) {
      // Ruling 4: the schedule row, the jobConfig write, and the three uploads join this
      // transaction. No execution starts; the first run comes from the schedule trigger.
      const written = await writeConfirmSchedule(
        await this.scheduleDeps(),
        client,
        creation,
        input,
        scheduleRule,
      );
      options.onScheduleUploaded?.(written.uploaded);
    } else {
      // The launch runs after the commit: jobConfig first, then the Kestra start.
      options.onCreated?.(async () => {
        await this.jobStart.launch(creation, input);
      });
    }
    return { receipt: receiptOf(finished['receipt']), existing: false };
  }

  /**
   * Ruling 5: an unused job ID of a rolled-back confirmation keeps its jobConfig file. The retry
   * moves to a new job ID instead of accepting the incompatible file. A run-now confirmation keeps
   * its old fault answer when the store cannot be checked; a scheduled one answers 503.
   */
  private async rejectOrphanConfig(
    jobId: string,
    tolerateFault: boolean,
  ): Promise<void> {
    if (typeof this.jobStart.configExists !== 'function') return;
    let exists: boolean;
    try {
      exists = await this.jobStart.configExists(jobId);
    } catch (error) {
      if (tolerateFault) return;
      throw new ServiceUnavailableException(
        { reason: 'job-store-unavailable' },
        { cause: error },
      );
    }
    if (exists) throw new ConfirmationOrphanError(jobId);
  }

  private async call(
    client: ConfirmQueryClient,
    text: string,
    values: unknown[],
  ): Promise<Record<string, unknown>> {
    const row = (await client.query(text, values)).rows[0];
    if (!row || row['result'] == null)
      throw new Error('The confirmation function returned no result.');
    return row['result'] as Record<string, unknown>;
  }
}

/**
 * One item per eligible target, each with its before and requested values (guard G13). An update
 * item holds one entry per eligible field. A status item holds the cached status of its target.
 */
function jobItems(
  action: string,
  targets: readonly TargetRow[],
  fields: readonly FieldRow[],
): Record<string, unknown>[] {
  // A command item carries the device ID only: the command has no payload (card 6b scope item 2).
  if (commandActions.has(action))
    return targets.map((target) => ({ [target.deviceId]: {} }));
  if (!updateActions.has(action))
    return targets.map((target) => ({
      [target.deviceId]: { status: { before: target.observedValue } },
    }));
  const byOrdinal = new Map<number, Record<string, unknown>>();
  for (const field of fields) {
    const entry = byOrdinal.get(field.ordinal) ?? {};
    entry[field.field] = {
      before: field.baselineValue,
      requested: field.requestedValue,
    };
    byOrdinal.set(field.ordinal, entry);
  }
  const items: Record<string, unknown>[] = [];
  for (const target of targets) {
    const entry = byOrdinal.get(target.ordinal);
    // A target without an eligible field writes nothing, so it is no item of the job.
    if (!entry || Object.keys(entry).length === 0) continue;
    items.push({ [target.deviceId]: entry });
  }
  return items;
}
