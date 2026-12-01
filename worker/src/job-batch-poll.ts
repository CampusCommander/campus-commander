import { z } from 'zod';
import {
  JOB_BATCH_INPUT_MAX_BYTES,
  JOB_BATCH_RESULT_MAX_BYTES,
  googleCustomerIdSchema,
  jobBatchInputFileSchema,
  jobBatchResultFileSchema,
  type JobBatchInputFile,
  type JobBatchResultFile,
  type JobBatchResultItem,
} from '@campus/application-contracts';
import {
  BatchServiceError,
  GoogleConnectionError,
  type BatchFailure,
  type BatchResponseEvent,
  type BatchResult,
  type CredentialCipher,
  type DelegatedCredential,
  type DeviceCommandObservation,
} from '@campus/google-connection';
import { DeviceSyncError } from './device-sync';
import { classifyCommandPoll } from './device-update';
import type {
  DeviceArtifactDescriptor,
  DeviceArtifactStore,
} from './device-export-store';
import type { JobBatchDatabase } from './job-batch-runner';

/**
 * The command poll of a job batch (addendum section 6.6, command design section 4 steps 7 to 9).
 * One request polls the due `issued` items of one batch through GoogleBatchRequest, settles each
 * answer, and publishes one new result version. The poll never sends a command again.
 *
 * The result file holds one outcome per operation but no entity ID. The batch input file holds the
 * entity ID of each operation, and the audit index holds its artifact ID (section 2.6). The poll
 * therefore reads the input file as well as the current result version.
 *
 * Review R1: the Google call never outlives the poll lease. The read answers the lease deadline,
 * and a timer ends the call before that deadline so the captured answers still publish under the
 * live attempt. Review R2: each answer is captured as it arrives, so a later reader failure cannot
 * erase an earlier success. Review R3: a final clock read settles every deadline that elapsed
 * during the call. Review R4: a disconnected or replaced connection answers no credential, and the
 * poll settles deadlines without sending a GET.
 */

/** The six keys of the batch poll body. `leaseId` is the poll attempt of section 6.6 step 4. */
export const jobBatchPollRequestSchema = z.strictObject({
  executionId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  customerId: googleCustomerIdSchema,
  jobId: z.uuid(),
  batch: z.number().int().min(0),
  /** The poll attempt that `cc.start_job_batch_polls` set for this batch. */
  leaseId: z.uuid(),
  correlationId: z.uuid(),
});
export type JobBatchPollRequest = z.infer<typeof jobBatchPollRequestSchema>;

/** The outcome of one poll request. Every outcome answers 200 with an `outcome`. */
export interface JobBatchPollAnswer {
  outcome: 'superseded' | 'attempt-fenced' | 'settled' | 'awaiting-devices';
  /** The number of items whose GET this run sent. */
  polled?: number;
  /** The number of items that reached a terminal outcome in this run. */
  settled?: number;
}

/** The Google calls of one poll. `GoogleDeviceReader` satisfies it. */
export interface JobBatchPollReader {
  deviceCommands(
    credential: DelegatedCredential,
    customerId: string,
    polls: readonly { deviceId: string; commandId: string }[],
    signal: AbortSignal,
    options?: JobBatchPollCallOptions,
  ): Promise<BatchResult<DeviceCommandObservation>>;
}

/** The options of one GET round: its part count, the quota bounds of section 7, and its hooks. */
export interface JobBatchPollCallOptions {
  batchSize?: number;
  quotaTimeLimitMs?: number;
  maxDelayMs?: number;
  /** The request IDs of a multipart request that is about to leave the worker. */
  onSend?(requestIds: readonly string[]): void | Promise<void>;
  /** Every resolved part answer, as the batch service reports it. */
  onResponse?(
    event: BatchResponseEvent<DeviceCommandObservation>,
  ): void | Promise<void>;
}

/** The timers and the local clock of one poll. A test supplies a fake. */
export interface JobBatchPollOptions {
  setTimeout?(handler: () => void, milliseconds: number): unknown;
  clearTimeout?(handle: unknown): void;
  now?(): number;
}

/** The fixed delays of the poll schedule, in milliseconds (command design section 4 step 7). */
const POLL_DELAY_MS = [
  15_000, 30_000, 60_000, 120_000, 300_000, 900_000, 3_600_000,
] as const;
/** The largest GET round of one poll (section 6.6 step 5). */
const POLL_LIMIT = 250;
/** The watch window extension after Google's first expiry answer (section 4 step 8). */
const EXPIRY_WINDOW_MS = 86_400_000;
/** One poll lands at the stored expiry plus this wait (section 4 step 7). */
const EXPIRY_POLL_MS = 60_000;
/** The commands with the 30-day watch window of ruling 2. */
const longCommands: ReadonlySet<string> = new Set(['wipe-users', 'powerwash']);
/**
 * The time kept free at the end of the poll lease for the settlement and the publish transaction.
 * Review R1: the GET call ends at the lease deadline minus this margin.
 */
const PUBLISH_MARGIN_MS = 5_000;

const runReadSchema = z
  .object({
    outcome: z.enum(['ready', 'superseded']),
    kind: z.string().optional(),
    poll: z.boolean().optional(),
    generation: z.number().int().positive().optional(),
    credentialId: z.string().optional(),
    envelope: z.unknown().optional(),
    /** False when the connection is absent, disconnected, replaced, or holds no envelope. */
    hasCredential: z.boolean().optional(),
    delegatedSubject: z.string().nullish(),
    action: z.string().nullish(),
    resultArtifactId: z.string().nullish(),
    resultVersion: z.number().int().min(0).optional(),
    /** The poll lease deadline. A timer ends the GET call before it. */
    leaseExpiresAt: z.string().nullish(),
  })
  .passthrough();

const settingsSchema = z
  .object({
    batchConcurrency: z.number().int().min(1),
    jobBatchSize: z.number().int().min(1),
    googleBatchLimit: z.number().int().min(1).max(250),
    quotaTimeLimitSeconds: z.number().int().min(1),
    quotaMaxWaitSeconds: z.number().int().min(1),
  })
  .passthrough();

const publishAnswerSchema = z
  .object({
    outcome: z.enum(['published', 'rejected']),
    reason: z.string().optional(),
    version: z.number().int().optional(),
    batchStatus: z.string().optional(),
  })
  .passthrough();

/** One item of the run: its current result and the entity that the poll GETs. */
interface PollItem {
  result: JobBatchResultItem;
  entityId: string;
}

/** One resolved answer of this run. */
interface ObservedAnswer {
  observation: DeviceCommandObservation | null;
  failure: BatchFailure | null;
}

/** A publish that the store rejected. It changes nothing. */
class PublishRejected extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`The job batch poll publish was rejected: ${reason}`);
    this.name = 'PublishRejected';
    this.reason = reason;
  }
}

/** The wait of the schedule at one poll count (section 4 step 7). */
function pollDelayMs(count: number): number {
  const index = Math.min(Math.max(count, 1), POLL_DELAY_MS.length) - 1;
  return POLL_DELAY_MS[index];
}

/** The seven counters of one version (addendum section 2.2). */
function countsOfResults(results: readonly JobBatchResultItem[]) {
  const counts = {
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    cancelled: 0,
    expired: 0,
    issued: 0,
  };
  for (const item of results) {
    if (item.outcome === 'pending') continue;
    counts[item.outcome] += 1;
  }
  return counts;
}

/** The earliest `pollAfter` of the issued items, or null. */
function nextPollOf(results: readonly JobBatchResultItem[]): string | null {
  let earliest: string | null = null;
  for (const item of results) {
    if (item.outcome !== 'issued') continue;
    if (typeof item.pollAfter !== 'string') continue;
    if (earliest === null || Date.parse(item.pollAfter) < Date.parse(earliest))
      earliest = item.pollAfter;
  }
  return earliest;
}

/** The earlier of two timestamps. */
function earlierOf(left: string | null, right: string): string {
  if (left === null) return right;
  return Date.parse(left) <= Date.parse(right) ? left : right;
}

/** True when the error is a Google answer of the batch service, never a store failure. */
function isGoogleCondition(error: unknown): boolean {
  return (
    error instanceof GoogleConnectionError || error instanceof BatchServiceError
  );
}

/**
 * One command poll of one job batch. Every database call is its own statement, and the publish is
 * one transaction.
 */
export class JobBatchPoll {
  private readonly database: JobBatchDatabase;
  private readonly cipher: Pick<CredentialCipher, 'open'>;
  private readonly store: DeviceArtifactStore;
  private readonly reader: JobBatchPollReader;
  private readonly setTimeout: (
    handler: () => void,
    milliseconds: number,
  ) => unknown;
  private readonly clearTimeout: (handle: unknown) => void;
  private readonly now: () => number;

  constructor(
    database: JobBatchDatabase,
    cipher: Pick<CredentialCipher, 'open'>,
    store: DeviceArtifactStore,
    reader: JobBatchPollReader,
    options: JobBatchPollOptions = {},
  ) {
    this.database = database;
    this.cipher = cipher;
    this.store = store;
    this.reader = reader;
    this.setTimeout =
      options.setTimeout ?? ((handler, ms) => setTimeout(handler, ms));
    this.clearTimeout =
      options.clearTimeout ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.now = options.now ?? (() => Date.now());
  }

  /** Poll one batch. Every rejected or fenced state is an answer, never a thrown stop. */
  async run(
    body: JobBatchPollRequest,
    signal: AbortSignal,
  ): Promise<JobBatchPollAnswer> {
    const request = jobBatchPollRequestSchema.parse(body);
    const ready = await this.readRun(request);
    if (
      ready.outcome !== 'ready' ||
      ready.poll !== true ||
      ready.kind !== 'device-command'
    )
      return { outcome: 'superseded' };
    // A batch that waits for its polls holds the version of its final issue publish. Without one
    // there is nothing to poll, and no publish may invent a version.
    if (ready.resultArtifactId == null || (ready.resultVersion ?? 0) < 1)
      return { outcome: 'superseded' };
    const current: JobBatchResultFile = await this.readArtifact(
      ready.resultArtifactId,
      jobBatchResultFileSchema,
      JOB_BATCH_RESULT_MAX_BYTES,
    );
    if (
      current.jobId !== request.jobId ||
      current.batch !== request.batch ||
      current.version !== ready.resultVersion
    )
      return { outcome: 'attempt-fenced' };
    // The result file carries no entity ID, so the poll maps each operation through its batch
    // input file. The audit index names that file (section 2.6).
    const inputArtifactId = await this.inputArtifactOf(request);
    const input: JobBatchInputFile = await this.readArtifact(
      inputArtifactId,
      jobBatchInputFileSchema,
      JOB_BATCH_INPUT_MAX_BYTES,
    );
    if (input.jobId !== request.jobId || input.batch !== request.batch)
      return { outcome: 'attempt-fenced' };
    const entities = new Map(
      input.items.map((item) => [item.operationNumber, item.entityId]),
    );
    const items: PollItem[] = current.items.map((result) => {
      const entityId = entities.get(result.operationNumber);
      // A version that names no input item is a store condition, not a bad request.
      if (entityId === undefined)
        throw new DeviceSyncError('store-unavailable');
      return { result, entityId };
    });
    const settings = await this.settingsOf(request.customerId);
    const now = await this.clock();
    let settled = 0;
    // Section 4 step 9: an item past its deadline settles unknown before any GET. A poll that
    // cannot use its credential still settles these items (review R4).
    for (const item of items)
      this.settleOverdue(item, now, () => (settled += 1));
    const limit = Math.min(POLL_LIMIT, settings.googleBatchLimit);
    const due = items
      .filter(
        (item) =>
          item.result.outcome === 'issued' &&
          !pastDeadline(item.result, now) &&
          dueNow(item.result, now),
      )
      .slice(0, limit);
    // An issued item without a Google command ID can never answer. It settles with the issue
    // rule of an answer that carries no digit ID.
    const pollable: PollItem[] = [];
    for (const item of due) {
      if (typeof item.result.commandId === 'string') {
        pollable.push(item);
        continue;
      }
      item.result = {
        ...item.result,
        outcome: 'unknown',
        reason: 'invalid-response',
        googleStatus: null,
        googleReason: null,
        pollAfter: null,
        pollDeadlineAt: null,
      };
      settled += 1;
    }
    let polled = 0;
    if (
      ready.hasCredential !== false &&
      pollable.length > 0 &&
      !signal.aborted
    ) {
      const round = await this.pollRound(
        ready,
        request,
        pollable,
        settings,
        limit,
        signal,
      );
      polled = round.polled;
      const stamp = await this.clock();
      for (const item of pollable) {
        if (!round.sent.has(item.entityId)) continue;
        // The count advances only for a round that left the worker.
        item.result = {
          ...item.result,
          pollCount: (item.result.pollCount ?? 0) + 1,
        };
        const answer = round.observed.get(item.entityId) ?? null;
        item.result = this.polledResult(
          item.result,
          answer?.observation ?? null,
          answer?.failure ?? null,
          ready.action ?? null,
          stamp,
        );
        if (item.result.outcome !== 'issued') settled += 1;
      }
    }
    // Review R3: a deadline can elapse during the GET, and Google's first expiry can move the
    // deadline into the past. A final clock read settles every item that is still issued.
    const sweep = await this.clock();
    for (const item of items)
      this.settleOverdue(item, sweep, () => (settled += 1));
    const results = items.map((item) => item.result);
    const anyChange =
      polled > 0 ||
      results.some((result, index) => result !== current.items[index]);
    const issued = results.filter(
      (result) => result.outcome === 'issued',
    ).length;
    if (!anyChange)
      // Nothing settled and no answer arrived. The batch keeps its version and its wait, so the
      // next tick repeats the poll under a new lease.
      return {
        outcome: issued === 0 ? 'settled' : 'awaiting-devices',
        polled,
        settled,
      };
    const nextPollAt = issued === 0 ? null : nextPollOf(results);
    const version = current.version + 1;
    const published = await this.publish(
      request,
      version,
      results,
      issued === 0,
      nextPollAt,
    );
    if (published.outcome === 'rejected') return { outcome: 'attempt-fenced' };
    return {
      outcome:
        published.batchStatus === 'awaiting-devices'
          ? 'awaiting-devices'
          : 'settled',
      polled,
      settled,
    };
  }

  /**
   * One GET round under a lease deadline (reviews R1 and R2). The call ends at the poll lease
   * deadline minus the publish margin. Every resolved part answer is captured as it arrives, so a
   * later quota stall, abort, or malformed response keeps the answers that already arrived.
   */
  private async pollRound(
    ready: z.infer<typeof runReadSchema>,
    request: JobBatchPollRequest,
    pollable: readonly PollItem[],
    settings: z.infer<typeof settingsSchema>,
    limit: number,
    signal: AbortSignal,
  ): Promise<{
    polled: number;
    sent: ReadonlySet<string>;
    observed: ReadonlyMap<string, ObservedAnswer>;
  }> {
    let credential: DelegatedCredential | null = null;
    try {
      credential = this.openCredential(ready, request.customerId);
    } catch {
      // A key that cannot open leaves the items to the next poll and the deadline.
      credential = null;
    }
    if (credential === null)
      return { polled: 0, sent: new Set(), observed: new Map() };
    // Review R1: the poll lease is the bound of the whole round. A round that would start after
    // the margin leaves no time to publish, so it sends nothing.
    let remaining: number | null = null;
    if (typeof ready.leaseExpiresAt === 'string') {
      const leaseAt = Date.parse(ready.leaseExpiresAt);
      if (!Number.isNaN(leaseAt))
        remaining = leaseAt - this.now() - PUBLISH_MARGIN_MS;
    }
    if (remaining !== null && remaining <= 0)
      return { polled: 0, sent: new Set(), observed: new Map() };
    const controller = new AbortController();
    let timer: unknown = null;
    if (remaining !== null)
      timer = this.setTimeout(() => controller.abort(), remaining);
    const callSignal = AbortSignal.any([signal, controller.signal]);
    const sent = new Set<string>();
    const observed = new Map<string, ObservedAnswer>();
    let answer: BatchResult<DeviceCommandObservation> | null = null;
    try {
      answer = await this.reader.deviceCommands(
        credential,
        request.customerId,
        pollable.map((item) => ({
          deviceId: item.entityId,
          commandId: String(item.result.commandId),
        })),
        callSignal,
        {
          batchSize: limit,
          quotaTimeLimitMs: settings.quotaTimeLimitSeconds * 1000,
          maxDelayMs: settings.quotaMaxWaitSeconds * 1000,
          onSend: (ids) => {
            for (const id of ids) sent.add(id);
          },
          onResponse: (event) => {
            if (event.outcome.kind === 'success') {
              observed.set(event.id, {
                observation: event.outcome.page,
                failure: null,
              });
              return;
            }
            if (event.outcome.kind === 'failed') {
              // An aborted part is a stopped call, never a Google answer.
              if (event.outcome.failure.kind === 'aborted') return;
              observed.set(event.id, {
                observation: null,
                failure: event.outcome.failure,
              });
            }
          },
        },
      );
    } catch (error) {
      // A quota, auth, transport, or malformed answer is not a settlement (section 4 step 9). The
      // answers captured before it stay, and the unanswered items stay issued.
      if (!isGoogleCondition(error)) throw error;
    } finally {
      if (timer !== null) this.clearTimeout(timer);
    }
    // A reader double that answers without the send hook reports a complete round. The production
    // reader always fires `onSend` before a part leaves.
    if (sent.size === 0 && answer !== null)
      for (const item of pollable) sent.add(item.entityId);
    return { polled: sent.size, sent, observed };
  }

  /** Settle one still-issued item whose deadline came at or before the clock read. */
  private settleOverdue(item: PollItem, now: Date, count: () => void): void {
    if (item.result.outcome !== 'issued') return;
    if (!pastDeadline(item.result, now)) return;
    item.result = overdueResult(item.result);
    count();
  }

  /** The poll read of the live attempt. */
  private async readRun(
    request: JobBatchPollRequest,
  ): Promise<z.infer<typeof runReadSchema>> {
    return runReadSchema.parse(
      await this.call('SELECT cc.read_job_batch_run($1,$2,$3,$4) AS result', [
        request.customerId,
        request.jobId,
        request.batch,
        request.leaseId,
      ]),
    );
  }

  /** The settings of the install, as the issue claim reads them (section 2.4). */
  private async settingsOf(customerId: string) {
    return settingsSchema.parse(
      await this.call('SELECT cc.job_settings($1,NULL) AS result', [
        customerId,
      ]),
    );
  }

  /**
   * The batch input artifact of this batch. `cc.job_audit_files` is the audit index of section 2.6,
   * and the runtime role holds SELECT on it. The run read answers no input artifact.
   */
  private async inputArtifactOf(request: JobBatchPollRequest): Promise<string> {
    const rows = (
      await this.database.query(
        `SELECT artifact_id FROM cc.job_audit_files
          WHERE job_id=$1 AND role='batch-input' AND batch=$2
          ORDER BY recorded_at DESC LIMIT 1`,
        [request.jobId, request.batch],
      )
    ).rows;
    const artifactId = rows[0]?.['artifact_id'];
    if (typeof artifactId !== 'string' || artifactId === '')
      throw new DeviceSyncError('store-unavailable');
    return artifactId;
  }

  /** Open the credential of the live poll attempt. */
  private openCredential(
    ready: {
      envelope?: unknown;
      credentialId?: string;
      generation?: number;
    },
    customer: string,
  ): DelegatedCredential {
    if (ready.credentialId === undefined || ready.generation === undefined)
      throw new DeviceSyncError('credential-changed');
    return this.cipher.open(ready.envelope, {
      recordId: ready.credentialId,
      customerId: customer,
      generation: ready.generation,
    });
  }

  /** Read one JSON artifact inside its byte bound. A read above the bound refuses. */
  private async readArtifact<T>(
    artifactId: string,
    schema: z.ZodType<T>,
    maxBytes: number,
  ): Promise<T> {
    let source: AsyncIterable<Uint8Array>;
    try {
      source = await this.store.openRead(artifactId);
    } catch {
      throw new DeviceSyncError('store-unavailable');
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of source) {
      total += chunk.byteLength;
      if (total > maxBytes) throw new DeviceSyncError('store-unavailable');
      chunks.push(Buffer.from(chunk));
    }
    let value: unknown;
    try {
      value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new DeviceSyncError('store-unavailable');
    }
    try {
      return schema.parse(value);
    } catch {
      throw new DeviceSyncError('store-unavailable');
    }
  }

  /**
   * Settle one polled item by the table of command design section 4 step 9. A final failure that
   * is not a 404 (quota, transient, auth) keeps the item issued for the next poll.
   */
  private polledResult(
    item: JobBatchResultItem,
    observation: DeviceCommandObservation | null,
    failure: BatchFailure | null,
    action: string | null,
    stamp: Date,
  ): JobBatchResultItem {
    const classified = classifyCommandPoll(
      { operationNumber: item.operationNumber },
      observation,
      failure,
    );
    // Section 4 step 8: the first successful poll stores Google's expiry. Reboot then waits until
    // that expiry plus 24 hours, and Wipe user data and Powerwash keep the earlier deadline.
    let commandExpiresAt = item.commandExpiresAt ?? null;
    let pollDeadlineAt = item.pollDeadlineAt ?? null;
    const observed = classified?.commandExpiresAt ?? null;
    if (item.commandExpiresAt == null && observed != null) {
      commandExpiresAt = observed;
      const extended = new Date(
        Date.parse(observed) + EXPIRY_WINDOW_MS,
      ).toISOString();
      pollDeadlineAt = longCommands.has(action ?? '')
        ? earlierOf(pollDeadlineAt, extended)
        : extended;
    }
    const count = item.pollCount ?? 0;
    const state = classified?.commandState ?? item.commandState ?? null;
    if (classified === null || classified.outcome === 'pending') {
      return {
        ...item,
        outcome: 'issued',
        commandState: state,
        googleStatus: classified?.googleStatus ?? null,
        googleReason: classified?.googleReason ?? null,
        commandExpiresAt,
        pollDeadlineAt,
        pollAfter: this.scheduleOf(count, commandExpiresAt, stamp),
      };
    }
    return {
      ...item,
      outcome: classified.outcome,
      reason: classified.outcomeReason ?? null,
      googleStatus: classified.googleStatus ?? null,
      googleReason: classified.googleReason ?? null,
      observedAt:
        classified.outcome === 'succeeded'
          ? stamp.toISOString()
          : item.observedAt,
      commandState: state,
      commandExpiresAt,
      commandExecutedAt:
        classified.outcome === 'succeeded'
          ? (classified.commandExecutedAt ?? stamp.toISOString())
          : item.commandExecutedAt,
      pollAfter: null,
      pollDeadlineAt: null,
    };
  }

  /** The next wait of one issued item after its poll (section 4 steps 7 and 8). */
  private scheduleOf(
    count: number,
    commandExpiresAt: string | null,
    now: Date,
  ): string {
    let next = now.getTime() + pollDelayMs(count);
    if (commandExpiresAt !== null) {
      const expiry = Date.parse(commandExpiresAt) + EXPIRY_POLL_MS;
      if (expiry > now.getTime()) next = Math.min(next, expiry);
    }
    return new Date(Math.max(now.getTime() + 1_000, next)).toISOString();
  }

  /** Stage and publish one result version. A deadlock (`40P01`) retries up to 3 times. */
  private async publish(
    request: JobBatchPollRequest,
    version: number,
    results: readonly JobBatchResultItem[],
    final: boolean,
    nextPollAt: string | null,
  ): Promise<z.infer<typeof publishAnswerSchema>> {
    const file: JobBatchResultFile = {
      schemaVersion: 1,
      jobId: request.jobId,
      batch: request.batch,
      attemptId: request.leaseId,
      version,
      sending: [],
      items: [...results],
    };
    const text = `${JSON.stringify(jobBatchResultFileSchema.parse(file))}\n`;
    if (Buffer.byteLength(text, 'utf8') > JOB_BATCH_RESULT_MAX_BYTES)
      throw new DeviceSyncError('store-unavailable');
    const counts = countsOfResults(results);
    for (let attemptNumber = 1; ; attemptNumber += 1) {
      let staged: DeviceArtifactDescriptor | null = null;
      try {
        return await this.database.transaction(async (client) => {
          staged = await this.store.stageStreamWithin(
            client,
            { schemaVersion: 1, maxBytes: JOB_BATCH_RESULT_MAX_BYTES },
            streamOf(text),
          );
          const rows = (
            await client.query(
              'SELECT cc.publish_job_batch_result($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10) AS result',
              [
                request.customerId,
                request.jobId,
                request.batch,
                request.leaseId,
                version,
                (staged as DeviceArtifactDescriptor).artifactId,
                JSON.stringify(counts),
                final,
                nextPollAt,
                JSON.stringify([]),
              ],
            )
          ).rows;
          const parsed = publishAnswerSchema.parse(rows[0]?.['result']);
          if (parsed.outcome === 'rejected')
            throw new PublishRejected(parsed.reason ?? 'superseded');
          return parsed;
        });
      } catch (error) {
        const discarded = staged as DeviceArtifactDescriptor | null;
        if (discarded !== null) {
          try {
            await this.store.discardStaged({
              artifactId: discarded.artifactId,
              attemptId: discarded.attemptId,
            });
          } catch {
            /* The purge removes an orphaned stage. */
          }
        }
        if (error instanceof PublishRejected) return { outcome: 'rejected' };
        const code =
          error !== null && typeof error === 'object'
            ? (error as { code?: unknown }).code
            : undefined;
        if (code === '40P01' && attemptNumber < 3) continue;
        throw error instanceof DeviceSyncError
          ? error
          : new DeviceSyncError('store-unavailable');
      }
    }
  }

  /** A clock read. It reads no table, and the worker holds no lock between calls. */
  private async clock(): Promise<Date> {
    const value = await this.call('SELECT clock_timestamp() AS result', []);
    const stamp = new Date(
      value instanceof Date || typeof value === 'string' ? value : Number.NaN,
    );
    if (Number.isNaN(stamp.getTime()))
      throw new DeviceSyncError('store-unavailable');
    return stamp;
  }

  /** Run one `cc.*` function. Every failure is a store failure for the route. */
  private async call(sql: string, values: unknown[]): Promise<unknown> {
    try {
      return (await this.database.query(sql, values)).rows[0]?.['result'];
    } catch (error) {
      throw error instanceof DeviceSyncError
        ? error
        : new DeviceSyncError('store-unavailable');
    }
  }
}

/** True when the item's deadline came at or before the poll clock. */
function pastDeadline(item: JobBatchResultItem, now: Date): boolean {
  if (typeof item.pollDeadlineAt !== 'string') return false;
  return Date.parse(item.pollDeadlineAt) <= now.getTime();
}

/** True when the item's next poll is due. An absent schedule is due at once. */
function dueNow(item: JobBatchResultItem, now: Date): boolean {
  if (item.pollAfter == null) return true;
  return Date.parse(item.pollAfter) <= now.getTime();
}

/** The deadline settlement of section 4 step 9: unknown with reason `not-observed`. */
function overdueResult(item: JobBatchResultItem): JobBatchResultItem {
  return {
    ...item,
    outcome: 'unknown',
    reason: 'not-observed',
    googleStatus: null,
    googleReason: null,
    pollAfter: null,
    pollDeadlineAt: null,
  };
}

/** One JSON document as a one-chunk stream. */
async function* streamOf(text: string): AsyncIterable<Buffer> {
  yield Buffer.from(text, 'utf8');
}
