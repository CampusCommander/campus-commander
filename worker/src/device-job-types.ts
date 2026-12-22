import {
  BatchServiceError,
  GoogleConnectionError,
  type BatchFailure,
  type BatchResponseEvent,
  type BatchResult,
  type CredentialCipher,
  type DelegatedCredential,
  type DeviceCommandIssue,
  type DeviceCommandObservation,
  type DeviceCommandPoll,
  type DeviceState,
  type DeviceStatusBatch,
  type DeviceStatusPart,
  type DeviceStatusResult,
  type IssuedDeviceCommand,
} from '@campus/google-connection';
import type { DeviceObservation } from '@campus/application-contracts';
import {
  DEVICE_ACTION_PERMISSIONS,
  boundedResultText,
  type DeviceAction,
} from '@campus/application-contracts';
import {
  classifyCommandPoll,
  classifyStatus,
  classifyWrite,
  type ClaimedField,
  type ClaimedOperation,
  type TrackedWrite,
  type WriteOutcome,
} from './device-update';
import {
  settleReadBack,
  statusValues,
  type ReadBackKind,
  type ReadBackOperation,
} from './job-batch-readback';
import {
  publicationOf,
  publishPublication,
  type PublicationCache,
} from './job-batch-publication';
import type {
  JobCacheStep,
  JobExternalStep,
  JobItem,
  JobItemValue,
  JobPollContext,
  JobPollStep,
  JobStepArrays,
  JobStepContext,
  JobStepJournal,
  JobStepJournalSnapshot,
  JobTypeDefinition,
  JobVerifyStep,
} from './job-types';
import { JobSendCancelled, sendCancelled } from './job-types';

/**
 * The device write job types of the job execution design (sections 2.3, 5.4, 5.5, 6.2, 7.1, 7.2,
 * and 14 slice 6). Two types run on the frame of slice 4:
 *
 * - `deviceUpdate` sends annotated-field changes to Google.
 * - `deviceStatus` changes the device status of Disable, Re-enable, or Deprovision.
 *
 * Both types run the steps `updateApiData`, `verifyApiData`, and `updateEntityCache`, in that
 * order (design 7.2). Each step is single purpose (owner decision E): only `updateEntityCache`
 * writes the EntityCache, and no step writes an overlay row (design 4.6, Q17).
 *
 * Every item outcome is a `success` or `failure` entry. A throw is an infrastructure fault only:
 * the frame answers 503 and Kestra retries the batch.
 */

/** The type key of the annotated-field job (design 7.2). */
export const DEVICE_UPDATE_TYPE = 'deviceUpdate';
/** The type key of the status job (design 7.2). */
export const DEVICE_STATUS_TYPE = 'deviceStatus';
/** The type key of the command job (design 7.2, card 6b scope item 2). */
export const DEVICE_COMMAND_TYPE = 'deviceCommand';
/** The largest round the Google batch service takes (design 6.5). */
const MAXIMUM_ROUND_SIZE = 250;
/** The read-back wait after the last write of the batch (write jobs design 5.7). */
export const READ_BACK_WAIT_MS = 30_000;
/** The read-back chunk of one GET round (write jobs design 5.7). */
const READ_BACK_CHUNK = 250;
/** The status actions of the status family (engine ruling 2). */
const statusActions: ReadonlySet<string> = new Set([
  'disable',
  'reenable',
  'deprovision',
]);
/** The command actions of the command family (command design section 2). */
const commandActions: ReadonlySet<string> = new Set([
  'reboot',
  'wipe-users',
  'powerwash',
]);
/** The Google command type of each command action (device-update.ts:171-177). */
const commandTypes: Readonly<Record<string, string>> = {
  reboot: 'REBOOT',
  'wipe-users': 'WIPE_USERS',
  powerwash: 'REMOTE_POWERWASH',
};
/** The commands with the 30-day watch window of ruling 2. */
const longCommands: ReadonlySet<string> = new Set(['wipe-users', 'powerwash']);
/** Section 6.6 step 1: the first poll of an issued command lands 15 s after the issue. */
const COMMAND_POLL_AFTER_MS = 15_000;
const DAY_MS = 86_400_000;
/** The watch window of every command except Wipe user data and Powerwash (ruling 2). */
const COMMAND_WINDOW_MS = 7 * DAY_MS;
/** Wipe user data and Powerwash keep a 30-day watch window (ruling 2). */
const LONG_COMMAND_WINDOW_MS = 30 * DAY_MS;
/** The fixed delays of the poll schedule, in milliseconds (command design section 4 step 7). */
const COMMAND_POLL_DELAY_MS = [
  15_000, 30_000, 60_000, 120_000, 300_000, 900_000, 3_600_000,
] as const;
/** The largest GET round of one poll (section 6.6 step 5). */
const COMMAND_POLL_LIMIT = 250;
/** The watch window extension after Google's first expiry answer (section 4 step 8). */
const COMMAND_EXPIRY_WINDOW_MS = DAY_MS;
/** One poll lands at the stored expiry plus this wait (section 4 step 7). */
const COMMAND_EXPIRY_POLL_MS = 60_000;

/** The answer of one connection read (`cc.read_job_step_connection`). */
export interface JobStepConnection {
  readonly outcome: 'ready' | 'connection-changed' | 'execution-ended';
  readonly generation?: number;
  readonly credentialId?: string;
  readonly envelope?: unknown;
  readonly delegatedSubject?: string | null;
  readonly jobBatchSize?: number;
  readonly googleBatchLimit?: number;
  readonly quotaTimeLimitSeconds?: number;
  readonly quotaMaxWaitSeconds?: number;
}

/** The Google calls of the two device types. `GoogleDeviceReader` satisfies it. */
export interface DeviceJobReader {
  patchDevices(
    credential: DelegatedCredential,
    customerId: string,
    writes: readonly {
      deviceId: string;
      fields: Record<string, string | null>;
    }[],
    signal: AbortSignal,
    options?: {
      batchSize?: number;
      quotaTimeLimitMs?: number;
      maxDelayMs?: number;
      /** Each multipart send, at the last point before the request leaves the worker. */
      onSend?(requestIds: readonly string[]): void | Promise<void>;
      /** Each Google answer, so a completion keeps the time of its own response (review R3). */
      onResponse?: (
        event: BatchResponseEvent<DeviceObservation>,
      ) => void | Promise<void>;
    },
  ): Promise<BatchResult<DeviceObservation>>;
  changeDeviceStatus(
    credential: DelegatedCredential,
    customerId: string,
    changes: readonly {
      deviceId: string;
      action: 'disable' | 'reenable' | 'deprovision';
      deprovisionReason?: string;
    }[],
    signal: AbortSignal,
    options?: {
      batchSize?: number;
      quotaTimeLimitMs?: number;
      maxDelayMs?: number;
      /** Each multipart send, at the last point before the request leaves the worker. */
      onSend?(parts: readonly DeviceStatusPart[]): void | Promise<void>;
      /** Each Google answer, so a completion keeps the time of its own response (review R3). */
      onResponse?: (
        event: BatchResponseEvent<DeviceStatusResult[]>,
      ) => void | Promise<void>;
    },
  ): Promise<DeviceStatusBatch>;
  deviceStates(
    credential: DelegatedCredential,
    customerId: string,
    deviceIds: readonly string[],
    signal: AbortSignal,
    options?: {
      batchSize?: number;
      quotaTimeLimitMs?: number;
      maxDelayMs?: number;
    },
  ): Promise<DeviceState[]>;
  /** The one command issue call of one round (card 6b scope item 2). */
  issueDeviceCommands(
    credential: DelegatedCredential,
    customerId: string,
    commands: readonly DeviceCommandIssue[],
    signal: AbortSignal,
    options?: {
      batchSize?: number;
      quotaTimeLimitMs?: number;
      maxDelayMs?: number;
      onSend?(requestIds: readonly string[]): void | Promise<void>;
      onResponse?(
        event: BatchResponseEvent<IssuedDeviceCommand>,
      ): void | Promise<void>;
    },
  ): Promise<BatchResult<IssuedDeviceCommand>>;
  /** The one command GET round of one poll (command design section 4 step 7). */
  deviceCommands(
    credential: DelegatedCredential,
    customerId: string,
    polls: readonly DeviceCommandPoll[],
    signal: AbortSignal,
    options?: {
      batchSize?: number;
      quotaTimeLimitMs?: number;
      maxDelayMs?: number;
      onSend?(requestIds: readonly string[]): void | Promise<void>;
      onResponse?(
        event: BatchResponseEvent<DeviceCommandObservation>,
      ): void | Promise<void>;
    },
  ): Promise<BatchResult<DeviceCommandObservation>>;
}

/** The database surface of the family: two SECURITY DEFINER calls and the publication close. */
export interface DeviceJobDatabase {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/** What one family needs. Tests pass doubles; no production source imports a double. */
export interface DeviceJobDependencies {
  readonly database: DeviceJobDatabase;
  readonly credential: CredentialCipher;
  readonly reader: DeviceJobReader;
  /** The Redis cache that carries one publication after its commit. */
  readonly publication: PublicationCache;
  /** The clock of the result entries. A test pins it. */
  readonly now?: () => Date;
  /** The wait of the read-back. A test pins it. It answers false when the signal aborted. */
  readonly sleep?: (
    milliseconds: number,
    signal: AbortSignal,
  ) => Promise<boolean>;
}

/** One field of one update item: its before value and its requested value. */
interface ItemField {
  readonly field: string;
  readonly before: string | null;
  readonly requested: string | null;
}

/** The parts that each handler shares: the connection read, the credential, and the clock. */
abstract class DeviceStep {
  protected readonly dependencies: DeviceJobDependencies;

  constructor(dependencies: DeviceJobDependencies) {
    this.dependencies = dependencies;
  }

  /**
   * Design scope item 3: the connection read of this round. A replaced or inactive connection
   * answers no `ready`, so the handler fails the round with `connection-changed` and sends nothing
   * (guard G9).
   */
  protected async connection(
    context: JobStepContext,
  ): Promise<JobStepConnection> {
    const rows = await this.dependencies.database.query(
      'SELECT cc.read_job_step_connection($1,$2) AS result',
      [context.customerId, context.executionId],
    );
    const result = rows.rows[0]?.['result'];
    if (result === null || typeof result !== 'object' || Array.isArray(result))
      throw new Error('The job step connection read answered no result.');
    return result as JobStepConnection;
  }

  /** Open the credential that the connection read answered, as `openCredential` does. */
  protected open(
    connection: JobStepConnection,
    customerId: string,
  ): DelegatedCredential {
    if (
      connection.credentialId === undefined ||
      connection.generation === undefined
    )
      throw new Error('The job step connection holds no credential.');
    return this.dependencies.credential.open(connection.envelope, {
      recordId: connection.credentialId,
      customerId,
      generation: connection.generation,
    });
  }

  /** The Google call options of one round: the live quota bounds of the connection read. */
  protected callOptions(connection: JobStepConnection) {
    return {
      batchSize: connection.googleBatchLimit ?? MAXIMUM_ROUND_SIZE,
      quotaTimeLimitMs: (connection.quotaTimeLimitSeconds ?? 900) * 1000,
      maxDelayMs: (connection.quotaMaxWaitSeconds ?? 60) * 1000,
    };
  }

  protected now(): Date {
    return this.dependencies.now?.() ?? new Date();
  }
}

/**
 * `issueCommands` of `deviceCommand` (design 7.2, card 6b scope item 2). One call per round carries
 * the command type of the job action. An accepted command answers an `issued` entry that waits for
 * its polls; a refused command answers a `failure` entry with today's code. This is the only step
 * that sends a command (ruling 7, guard G2).
 */
class DeviceIssueStep extends DeviceStep implements JobExternalStep {
  rounds(
    items: readonly JobItem[],
    options: Readonly<Record<string, unknown>>,
  ): readonly (readonly JobItem[])[] {
    return groupItems(items, roundSize(options));
  }

  async sendRound(
    group: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const action = String(context.options['action'] ?? '');
    const commandType = commandTypes[action];
    if (!commandActions.has(action) || commandType === undefined)
      throw new Error('The device command action is invalid.');
    const window = longCommands.has(action)
      ? LONG_COMMAND_WINDOW_MS
      : COMMAND_WINDOW_MS;
    // The write-ahead journal of this round (review round 1, R1). It holds every request that
    // left the worker and every answer that arrived, so a retry settles them instead of sending
    // the command a second time (ruling Q8).
    const journal = context.journal;
    const snapshot =
      journal === undefined
        ? {
            sent: new Set<string>(),
            sentByAttempt: new Set<string>(),
            answers: new Map<string, JobItemValue>(),
          }
        : await journal.read();
    const values = new Map<string, JobItemValue>();
    const toSend: JobItem[] = [];
    for (const item of group) {
      const deviceId = deviceIdOf(item);
      const answered = snapshot.answers.get(deviceId);
      if (answered !== undefined) {
        values.set(deviceId, answered);
        continue;
      }
      // A request that left without an answer never goes out again. The explicit uncertain
      // outcome keeps the device out of every later round of the execution.
      if (snapshot.sent.has(deviceId)) {
        values.set(deviceId, { error: 'ambiguous' });
        continue;
      }
      toSend.push(item);
    }
    if (toSend.length === 0) return commandArrays(group, values);
    // A cancel stops every issue that did not leave the worker (design 6.2, card ruling 8). The
    // recorded items keep their answers and an uncertain sent item stays ambiguous (review R2).
    // The gate reads the cancel request at the last point before the request (card t_d9c51c96).
    if (context.cancelRequested === true || context.stop !== undefined) {
      for (const item of toSend)
        values.set(
          deviceIdOf(item),
          context.stop === undefined
            ? { error: 'cancelled' }
            : skippedValue(context.stop),
        );
      return commandArrays(group, values);
    }
    // The connection read of this round runs before every Google call (card 6a scope item 3).
    const connection = await this.connection(context);
    if (connection.outcome !== 'ready') {
      for (const item of toSend)
        values.set(deviceIdOf(item), {
          error: 'connection-changed',
          connection: connection.outcome,
        });
      return commandArrays(group, values);
    }
    let credential: DelegatedCredential;
    try {
      credential = this.open(connection, context.customerId);
    } catch {
      for (const item of toSend)
        values.set(deviceIdOf(item), {
          error: 'connection-changed',
          connection: 'connection-changed',
        });
      return commandArrays(group, values);
    }
    const observedAt = new Map<string, Date>();
    // The device IDs whose command request left the worker in this call.
    const left = new Set<string>();
    let result: BatchResult<IssuedDeviceCommand>;
    try {
      result = await this.dependencies.reader.issueDeviceCommands(
        credential,
        context.customerId,
        toSend.map((item) => ({
          deviceId: deviceIdOf(item),
          // The command type of the job action. No command carries a payload (D6).
          commandType,
        })),
        context.signal,
        {
          ...this.callOptions(connection),
          // The gate reads the cancel state at the last point before the request leaves (card
          // t_d9c51c96). The journal write runs inside the gate transaction, before the
          // operation-start record and under the same batch claim locks (review round 1, R1).
          onSend: async (requestIds: readonly string[]) => {
            const cancelled = await sendCancelled(context, async () => {
              if (journal !== undefined) await journal.sent(requestIds);
            });
            if (cancelled) throw new JobSendCancelled();
            for (const id of requestIds) left.add(id);
          },
          onResponse: async (event) => {
            // An aborted part is a stopped call, never a Google answer.
            if (
              event.outcome.kind === 'failed' &&
              event.outcome.failure.kind === 'aborted'
            )
              return;
            const stamp = this.now();
            observedAt.set(event.id, stamp);
            const value =
              event.outcome.kind === 'success'
                ? commandEntry(
                    event.id,
                    event.outcome.page.commandId,
                    null,
                    stamp,
                    window,
                  )
                : commandEntry(
                    event.id,
                    null,
                    event.outcome.failure,
                    stamp,
                    window,
                  );
            values.set(event.id, value);
            if (journal !== undefined) await journal.answered(event.id, value);
          },
        },
      );
    } catch (error) {
      if (!(error instanceof JobSendCancelled)) throw error;
      // The gate stopped a send. Answers that already arrived stay, a command that left without an
      // answer stays ambiguous, and every unsent command becomes cancelled (card t_d9c51c96).
      for (const item of toSend) {
        const deviceId = deviceIdOf(item);
        if (values.has(deviceId)) continue;
        values.set(
          deviceId,
          left.has(deviceId)
            ? { error: 'ambiguous' }
            : context.stop === undefined
              ? { error: 'cancelled' }
              : skippedValue(context.stop),
        );
      }
      return commandArrays(group, values);
    }
    const completedAt = this.now();
    for (const item of toSend) {
      const deviceId = deviceIdOf(item);
      if (values.has(deviceId)) continue;
      // The aggregated answer covers a reader double that fires no response hook, and an item
      // that the reader did not answer is uncertain: it left, or its request did.
      const pages = result.succeeded.get(deviceId);
      const failure = result.failed.get(deviceId) ?? null;
      if (pages === undefined && failure === null) {
        values.set(deviceId, { error: 'ambiguous' });
        continue;
      }
      values.set(
        deviceId,
        commandEntry(
          deviceId,
          pages?.[pages.length - 1]?.commandId ?? null,
          failure,
          observedAt.get(deviceId) ?? completedAt,
          window,
        ),
      );
    }
    return commandArrays(group, values);
  }
}

/**
 * `pollCommands` of `deviceCommand` (design 7.2, ruling Q10, card 6b scope item 2). It copies the
 * rules of the released batch poll: the due selection, the delay list, the GET round limit, the
 * expiry extension, the expiry poll, and `classifyCommandPoll`. It never sends a command (guard G2),
 * and a cancel request stops nothing, because Google holds every `issued` command (ruling 8, G6).
 */
class DevicePollStep extends DeviceStep implements JobPollStep {
  readonly input = 'issueCommands';

  async poll(
    state: JobStepArrays,
    context: JobPollContext,
  ): Promise<JobStepArrays> {
    const issued = state.issued ?? [];
    // No item waits: the batch is terminal and the frame writes its final file (guard G4).
    if (issued.length === 0) return state;
    const action = String(context.options['action'] ?? '');
    const success: JobItem[] = [...state.success];
    const failure: JobItem[] = [...state.failure];
    const startedAt = this.now();
    const waiting = new Map<string, JobItemValue>();
    // A past-deadline item settles `expired` before any GET (guard G4).
    for (const entry of issued) {
      const deviceId = deviceIdOf(entry);
      const value = entry[deviceId] ?? {};
      if (pastDeadline(value, startedAt))
        failure.push({ [deviceId]: { error: 'expired' } });
      else waiting.set(deviceId, value);
    }
    if (waiting.size === 0) return terminalArrays(success, failure);
    // The connection read of this round runs before its GET, as the issue round does.
    const connection = await this.connection(context);
    const limit = Math.min(
      COMMAND_POLL_LIMIT,
      connection.googleBatchLimit ?? MAXIMUM_ROUND_SIZE,
    );
    // The due selection reads only the scheduled items, at most one GET round (guard G3).
    const due: { deviceId: string; commandId: string }[] = [];
    for (const [deviceId, value] of waiting) {
      if (due.length >= limit) break;
      if (!dueNow(value, startedAt)) continue;
      const commandId = value['commandId'];
      // An issued item without a Gemini command ID can never answer (issue rule of a missing ID).
      if (typeof commandId !== 'string') {
        waiting.delete(deviceId);
        failure.push({ [deviceId]: { error: 'invalid-response' } });
        continue;
      }
      due.push({ deviceId, commandId });
    }
    let credential: DelegatedCredential | null = null;
    if (
      connection.outcome === 'ready' &&
      due.length > 0 &&
      !context.signal.aborted
    ) {
      try {
        credential = this.open(connection, context.customerId);
      } catch {
        credential = null;
      }
    }
    let polled = 0;
    if (credential !== null)
      polled = await this.commandRound(
        credential,
        connection,
        context,
        due,
        limit,
        waiting,
        success,
        failure,
        action,
      );
    // A deadline can elapse during the GET. A final clock read settles every item still issued.
    const sweptAt = this.now();
    for (const [deviceId, value] of [...waiting])
      if (pastDeadline(value, sweptAt)) {
        waiting.delete(deviceId);
        failure.push({ [deviceId]: { error: 'expired' } });
      }
    if (polled === 0 && waiting.size === 0)
      return terminalArrays(success, failure);
    const remaining = [...waiting].map(
      ([deviceId, value]): JobItem => ({ [deviceId]: value }),
    );
    return terminalArrays(success, failure, remaining);
  }

  /** One GET round, with each part answer captured as it arrives (released poll review R2). */
  private async commandRound(
    credential: DelegatedCredential,
    connection: JobStepConnection,
    context: JobPollContext,
    due: readonly { deviceId: string; commandId: string }[],
    limit: number,
    waiting: Map<string, JobItemValue>,
    success: JobItem[],
    failure: JobItem[],
    action: string,
  ): Promise<number> {
    const sent = new Set<string>();
    let answered = false;
    const observed = new Map<
      string,
      {
        observation: DeviceCommandObservation | null;
        failure: BatchFailure | null;
      }
    >();
    try {
      await this.dependencies.reader.deviceCommands(
        credential,
        context.customerId,
        due,
        context.signal,
        {
          batchSize: limit,
          quotaTimeLimitMs: (connection.quotaTimeLimitSeconds ?? 900) * 1000,
          maxDelayMs: (connection.quotaMaxWaitSeconds ?? 60) * 1000,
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
      answered = true;
    } catch (error) {
      // A quota, auth, transport, or malformed answer is not a settlement. The answers captured
      // before it stay, and the unanswered items stay issued for the next round (section 4 step 9).
      if (context.signal.aborted)
        throw new Error('The job step poll was aborted.');
      if (!isGoogleCondition(error)) throw error;
    }
    // A reader double that answers without the send hook reports a complete round. The production
    // reader always fires `onSend` before a part leaves, so this fills only a test double.
    if (answered && sent.size === 0)
      for (const item of due) sent.add(item.deviceId);
    const stamp = this.now();
    for (const item of due) {
      if (!sent.has(item.deviceId)) continue;
      const answer = observed.get(item.deviceId);
      // The count advances only for a round that left the worker.
      const counted: JobItemValue = {
        ...waiting.get(item.deviceId),
        pollCount: Number(waiting.get(item.deviceId)?.['pollCount'] ?? 0) + 1,
      };
      const settled = commandPollValue(
        counted,
        answer?.observation ?? null,
        answer?.failure ?? null,
        action,
        stamp,
      );
      if (settled.error !== null) {
        waiting.delete(item.deviceId);
        failure.push({ [item.deviceId]: settled.value });
        continue;
      }
      if (settled.waiting) {
        waiting.set(item.deviceId, settled.value);
        continue;
      }
      waiting.delete(item.deviceId);
      success.push({ [item.deviceId]: settled.value });
    }
    return sent.size;
  }
}

/** The district permission of one device action, from the shared action map (S2-B3). */
export function deviceActionPermission(action: unknown): string {
  if (
    typeof action === 'string' &&
    Object.hasOwn(DEVICE_ACTION_PERMISSIONS, action)
  )
    return DEVICE_ACTION_PERMISSIONS[action as DeviceAction];
  throw new Error('The job item names no device action.');
}

/** The requested destination of a move in an update item, when the item moves the device. */
function updateDestination(item: JobItem): string | undefined {
  const value = item[deviceIdOf(item)];
  const change = value?.['orgUnitPath'];
  if (typeof change !== 'object' || change === null) return undefined;
  const requested = (change as Record<string, unknown>)['requested'];
  return typeof requested === 'string' ? requested : undefined;
}

/** The item actions of `deviceUpdate` (design section 3.6). */
function deviceUpdateItemActions(item: JobItem) {
  const destination = updateDestination(item);
  return {
    entity: 'device' as const,
    actions: ['devices:bulk-actions', 'devices:write'],
    ...(destination === undefined ? {} : { destination }),
  };
}

/** The item actions of `deviceStatus` and `deviceCommand` (design section 3.6). */
function deviceActionItemActions(
  _item: JobItem,
  options: Readonly<Record<string, unknown>>,
) {
  return {
    entity: 'device' as const,
    actions: [
      'devices:bulk-actions',
      deviceActionPermission(options['action']),
    ],
  };
}

/** The three type definitions of the device family. */
export function deviceJobTypes(
  dependencies: DeviceJobDependencies,
): JobTypeDefinition[] {
  const update = new DeviceUpdateStep(dependencies);
  const updateVerify = new DeviceVerifyStep(dependencies, 'device-update');
  const updateCache = new DeviceCacheStep(dependencies);
  const status = new DeviceStatusStep(dependencies);
  const statusVerify = new DeviceVerifyStep(dependencies, 'device-status');
  const statusCache = new DeviceCacheStep(dependencies);
  const issue = new DeviceIssueStep(dependencies);
  const poll = new DevicePollStep(dependencies);
  return [
    {
      type: DEVICE_UPDATE_TYPE,
      entityIndex: {},
      dataKey: 'devices',
      itemActions: deviceUpdateItemActions,
      steps: ['updateApiData', 'verifyApiData', 'updateEntityCache'],
      resultStep: 'verifyApiData',
      recordedOutcomeStep: 'updateApiData',
      handlers: {
        updateApiData: update,
        verifyApiData: updateVerify,
        updateEntityCache: updateCache,
      },
    },
    {
      type: DEVICE_STATUS_TYPE,
      entityIndex: {},
      dataKey: 'devices',
      itemActions: deviceActionItemActions,
      steps: ['updateApiData', 'verifyApiData', 'updateEntityCache'],
      resultStep: 'verifyApiData',
      recordedOutcomeStep: 'updateApiData',
      handlers: {
        updateApiData: status,
        verifyApiData: statusVerify,
        updateEntityCache: statusCache,
      },
    },
    {
      // Design 7.2 and card 6b ruling 5: the issue step runs in the batch pool, then one poll loop
      // in the job flow carries every `issued` item to its end. No cache step follows, because a
      // command answer changes no cached device field (open point 1).
      type: DEVICE_COMMAND_TYPE,
      entityIndex: {},
      dataKey: 'devices',
      itemActions: deviceActionItemActions,
      steps: ['issueCommands', 'pollCommands'],
      pollStep: 'pollCommands',
      resultStep: 'pollCommands',
      handlers: {
        issueCommands: issue,
        pollCommands: poll,
      },
    },
  ];
}

/** The recorded sends and answers of one round, for a retry of the same batch (review R3). */
async function roundSnapshot(
  journal: JobStepJournal | undefined,
): Promise<JobStepJournalSnapshot> {
  return journal === undefined
    ? {
        sent: new Set<string>(),
        sentByAttempt: new Set<string>(),
        answers: new Map<string, JobItemValue>(),
      }
    : await journal.read();
}

/** `updateApiData` of `deviceUpdate`: one `patchDevices` call per round (scope item 4). */
export class DeviceUpdateStep extends DeviceStep implements JobExternalStep {
  rounds(
    items: readonly JobItem[],
    options: Readonly<Record<string, unknown>>,
  ): readonly (readonly JobItem[])[] {
    return groupItems(items, roundSize(options));
  }

  async sendRound(
    group: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const operations = group.map((item, index) => updateOperation(item, index));
    const operationById = new Map(
      operations.map((operation) => [operation.deviceId, operation]),
    );
    // Review round 3 R3: an answer recorded for any attempt keeps its outcome, and a request that
    // this attempt sent without an answer stays without a second send. A takeover attempt after
    // a worker loss writes the items that only an earlier attempt sent (t_8fe52097).
    const journal = context.journal;
    const snapshot = await roundSnapshot(journal);
    const settled = new Map<string, JobItemValue>();
    // Every attempt's send is uncertainty evidence: a recorded send without an answer stays
    // unknown after a cancel, while only this attempt's records suppress a second send
    // (t_8fe52097 review R1).
    const sentIds = new Set<string>(snapshot.sent);
    const toSend: JobItem[] = [];
    for (const item of group) {
      const deviceId = deviceIdOf(item);
      const answer = snapshot.answers.get(deviceId);
      if (answer !== undefined) {
        settled.set(deviceId, answer);
        continue;
      }
      if (snapshot.sentByAttempt.has(deviceId)) continue;
      toSend.push(item);
    }
    if (toSend.length === 0)
      return updateArrays(group, operationById, settled, sentIds, this.now());
    // The gate reads the cancel request under the batch claim lock at the last point before each
    // request leaves the worker (card t_d9c51c96). A recorded cancel sends nothing.
    if (context.cancelRequested === true || context.stop !== undefined)
      return updateArrays(
        group,
        operationById,
        settled,
        sentIds,
        this.now(),
        stopUnsent(context),
      );
    const connection = await this.connection(context);
    if (connection.outcome !== 'ready')
      return updateArrays(
        group,
        operationById,
        settled,
        sentIds,
        this.now(),
        () => ({ error: 'connection-changed', connection: connection.outcome }),
      );
    // The credential opens before the call, so a replaced envelope fails the round, not the batch.
    let credential: DelegatedCredential;
    try {
      credential = this.open(connection, context.customerId);
    } catch {
      return updateArrays(
        group,
        operationById,
        settled,
        sentIds,
        this.now(),
        () => ({
          error: 'connection-changed',
          connection: 'connection-changed',
        }),
      );
    }
    // Review R3: a completion keeps the time of its own successful response. The reader holds
    // completed parts while a sibling retries, so one stamp after the call would advance the older
    // answer to the completion of the last retry.
    const observedAt = new Map<string, Date>();
    const succeeded = new Map<string, DeviceObservation[]>();
    const recorded = new Set<string>();
    const answer = async (
      deviceId: string,
      value: JobItemValue,
    ): Promise<void> => {
      settled.set(deviceId, value);
      if (journal !== undefined) await journal.answered(deviceId, value);
    };
    let result: BatchResult<DeviceObservation>;
    try {
      result = await this.dependencies.reader.patchDevices(
        credential,
        context.customerId,
        toSend.map((item) => {
          const operation = operationById.get(deviceIdOf(item));
          if (operation === undefined)
            throw new Error('The update round lost one operation.');
          return {
            deviceId: operation.deviceId,
            fields: Object.fromEntries(
              operation.fields.map((field) => [
                field.field,
                field.requestedValue,
              ]),
            ),
          };
        }),
        context.signal,
        {
          ...this.callOptions(connection),
          // The gate runs at the last point before the multipart request leaves the worker. The
          // journal write runs inside the gate transaction, before the operation-start record
          // and under the same batch claim locks (review round 1, R1).
          onSend: async (requestIds: readonly string[]) => {
            const cancelled = await sendCancelled(context, async () => {
              if (journal === undefined) return;
              const fresh = requestIds.filter((id) => !recorded.has(id));
              if (fresh.length === 0) return;
              await journal.sent(fresh);
              for (const id of fresh) recorded.add(id);
            });
            if (cancelled) throw new JobSendCancelled();
            for (const id of requestIds) sentIds.add(id);
          },
          // The answered value is recorded before the call returns, so a later admission-read
          // fault or a cancel keeps it for the retry (review round 3, R3).
          onResponse: async (event) => {
            const operation = operationById.get(event.id);
            if (operation === undefined) return;
            if (event.outcome.kind === 'success') {
              const stamp = this.now();
              observedAt.set(event.id, stamp);
              const pages = succeeded.get(event.id) ?? [];
              pages.push(event.outcome.page);
              succeeded.set(event.id, pages);
              const { outcome } = classifyWrite(
                trackedWrite(operation, pages, undefined),
                null,
                false,
                true,
              );
              await answer(event.id, outcomeValue(outcome, stamp));
            } else if (event.outcome.kind === 'failed') {
              const { outcome } = classifyWrite(
                trackedWrite(operation, undefined, event.outcome.failure),
                null,
                false,
                true,
              );
              await answer(event.id, outcomeValue(outcome, this.now()));
            }
          },
        },
      );
    } catch (error) {
      if (!(error instanceof JobSendCancelled)) throw error;
      // The gate stopped a request. Answers that arrived keep their outcome, a request that left
      // without an answer stays unknown, and every unsent item becomes cancelled (t_d9c51c96).
      return updateArrays(
        group,
        operationById,
        settled,
        sentIds,
        this.now(),
        stopUnsent(context),
      );
    }
    const completedAt = this.now();
    for (const operation of operations) {
      if (settled.has(operation.deviceId)) continue;
      const write = trackedWrite(
        operation,
        result.succeeded.get(operation.deviceId),
        result.failed.get(operation.deviceId),
      );
      const { outcome } = classifyWrite(write, null, false, true);
      await answer(
        operation.deviceId,
        outcomeValue(
          outcome,
          observedAt.get(operation.deviceId) ?? completedAt,
        ),
      );
    }
    return updateArrays(group, operationById, settled, sentIds, completedAt);
  }
}

/** `updateApiData` of `deviceStatus`: one `changeDeviceStatus` call per round (scope item 5). */
export class DeviceStatusStep extends DeviceStep implements JobExternalStep {
  rounds(
    items: readonly JobItem[],
    options: Readonly<Record<string, unknown>>,
  ): readonly (readonly JobItem[])[] {
    return groupItems(items, roundSize(options));
  }

  async sendRound(
    group: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const action = String(context.options['action'] ?? '');
    if (!statusActions.has(action))
      throw new Error('The device status action is invalid.');
    const reason = context.options['deprovisionReason'];
    const operations = group.map((item, index) => statusOperation(item, index));
    const operationById = new Map(
      operations.map((operation) => [operation.deviceId, operation]),
    );
    // Review round 3 R3: an answer recorded for any attempt keeps its outcome, and a request that
    // this attempt sent without an answer stays without a second send. A takeover attempt after
    // a worker loss writes the items that only an earlier attempt sent (t_8fe52097).
    const journal = context.journal;
    const snapshot = await roundSnapshot(journal);
    const settled = new Map<string, JobItemValue>();
    // Every attempt's send is uncertainty evidence: a recorded send without an answer stays
    // unknown after a cancel, while only this attempt's records suppress a second send
    // (t_8fe52097 review R1).
    const sentIds = new Set<string>(snapshot.sent);
    const toSend: JobItem[] = [];
    for (const item of group) {
      const deviceId = deviceIdOf(item);
      const answer = snapshot.answers.get(deviceId);
      if (answer !== undefined) {
        settled.set(deviceId, answer);
        continue;
      }
      if (snapshot.sentByAttempt.has(deviceId)) continue;
      toSend.push(item);
    }
    if (toSend.length === 0)
      return statusArrays(
        group,
        operationById,
        settled,
        sentIds,
        this.now(),
        action,
      );
    // The gate reads the cancel request under the batch claim lock at the last point before each
    // request leaves the worker (card t_d9c51c96). A recorded cancel sends nothing.
    if (context.cancelRequested === true || context.stop !== undefined)
      return statusArrays(
        group,
        operationById,
        settled,
        sentIds,
        this.now(),
        action,
        stopUnsent(context),
      );
    const connection = await this.connection(context);
    if (connection.outcome !== 'ready')
      return statusArrays(
        group,
        operationById,
        settled,
        sentIds,
        this.now(),
        action,
        () => ({ error: 'connection-changed', connection: connection.outcome }),
      );
    let credential: DelegatedCredential;
    try {
      credential = this.open(connection, context.customerId);
    } catch {
      return statusArrays(
        group,
        operationById,
        settled,
        sentIds,
        this.now(),
        action,
        () => ({
          error: 'connection-changed',
          connection: 'connection-changed',
        }),
      );
    }
    // Review R3: each status part keeps the time of its own successful response, for the same reason
    // as the update round.
    const observedAt = new Map<string, Date>();
    const partDevices = new Map<string, readonly string[]>();
    const recorded = new Set<string>();
    const answer = async (
      deviceId: string,
      value: JobItemValue,
    ): Promise<void> => {
      settled.set(deviceId, value);
      if (journal !== undefined) await journal.answered(deviceId, value);
    };
    let batch: DeviceStatusBatch;
    try {
      batch = await this.dependencies.reader.changeDeviceStatus(
        credential,
        context.customerId,
        toSend.map((item) => {
          const operation = operationById.get(deviceIdOf(item));
          if (operation === undefined)
            throw new Error('The status round lost one operation.');
          return {
            deviceId: operation.deviceId,
            action: action as 'disable' | 'reenable' | 'deprovision',
            // The frozen reason of the job travels in every Deprovision change (design 7.2).
            ...(action === 'deprovision' && typeof reason === 'string'
              ? { deprovisionReason: reason }
              : {}),
          };
        }),
        context.signal,
        {
          ...this.callOptions(connection),
          // The gate runs at the last point before the multipart request leaves the worker. The
          // journal write runs inside the gate transaction, before the operation-start record
          // and under the same batch claim locks (review round 1, R1).
          onSend: async (parts: readonly DeviceStatusPart[]) => {
            const ids: string[] = [];
            for (const part of parts) {
              partDevices.set(part.id, part.deviceIds);
              ids.push(...part.deviceIds);
            }
            const cancelled = await sendCancelled(context, async () => {
              if (journal === undefined) return;
              const fresh = ids.filter((id) => !recorded.has(id));
              if (fresh.length === 0) return;
              await journal.sent(fresh);
              for (const id of fresh) recorded.add(id);
            });
            if (cancelled) throw new JobSendCancelled();
            for (const id of ids) sentIds.add(id);
          },
          // The answered value is recorded before the call returns, so a later admission-read
          // fault or a cancel keeps it for the retry (review round 3, R3).
          onResponse: async (event) => {
            if (event.outcome.kind === 'success') {
              const answeredAt = this.now();
              for (const result of event.outcome.page) {
                observedAt.set(result.deviceId, answeredAt);
                const operation = operationById.get(result.deviceId);
                if (operation === undefined) continue;
                const { outcome } = classifyStatus(
                  trackedStatus(operation, result, null),
                  null,
                );
                await answer(
                  result.deviceId,
                  outcomeValue(outcome, answeredAt, action),
                );
              }
            } else if (event.outcome.kind === 'failed') {
              const stamp = this.now();
              for (const deviceId of partDevices.get(event.id) ?? []) {
                const operation = operationById.get(deviceId);
                if (operation === undefined) continue;
                const { outcome } = classifyStatus(
                  trackedStatus(operation, null, event.outcome.failure),
                  null,
                );
                await answer(deviceId, outcomeValue(outcome, stamp, action));
              }
            }
          },
        },
      );
    } catch (error) {
      if (!(error instanceof JobSendCancelled)) throw error;
      // The gate stopped a request. Answers that arrived keep their outcome, a request that left
      // without an answer stays unknown, and every unsent item becomes cancelled (t_d9c51c96).
      return statusArrays(
        group,
        operationById,
        settled,
        sentIds,
        this.now(),
        action,
        stopUnsent(context),
      );
    }
    const answers = new Map(
      batch.answers.map((answer) => [answer.deviceId, answer]),
    );
    const completedAt = this.now();
    for (const operation of operations) {
      if (settled.has(operation.deviceId)) continue;
      const result = answers.get(operation.deviceId);
      const write = trackedStatus(
        operation,
        result?.result ?? null,
        result?.failure ?? null,
      );
      const { outcome } = classifyStatus(write, null);
      await answer(
        operation.deviceId,
        outcomeValue(
          outcome,
          observedAt.get(operation.deviceId) ?? completedAt,
          action,
        ),
      );
    }
    return statusArrays(
      group,
      operationById,
      settled,
      sentIds,
      completedAt,
      action,
    );
  }
}

/**
 * `verifyApiData` of both types (scope item 6). A definite outcome stays. Only the `unknown`
 * entries read back, and a batch without one makes no Google call (guard G3). The read-back waits
 * 30 seconds after the last write of the batch (guard G4).
 */
export class DeviceVerifyStep extends DeviceStep implements JobVerifyStep {
  readonly input = 'updateApiData';
  private readonly kind: ReadBackKind;

  constructor(dependencies: DeviceJobDependencies, kind: ReadBackKind) {
    super(dependencies);
    this.kind = kind;
  }

  async verify(
    input: JobStepArrays,
    data: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const unknown = input.failure.filter(
      (entry) => failureCode(entry) === 'unknown',
    );
    // No unknown entry: no wait and no Google call. The output equals the input.
    if (unknown.length === 0) return input;
    // The requested values of the batch items, so each read-back compares with its request.
    const requests = new Map(data.map((item) => [deviceIdOf(item), item]));
    // The 30-second wait of write jobs design 5.7, before the first read-back of the batch.
    const waited = await this.wait(context.signal);
    if (!waited) throw new Error('The job step read-back was aborted.');
    const arrays: JobStepArrays = { ...input, success: [...input.success] };
    const settledAnswers = new Map<string, JobItem>();
    const failure = input.failure.filter(
      (entry) => failureCode(entry) !== 'unknown',
    );
    for (let start = 0; start < unknown.length; start += READ_BACK_CHUNK) {
      const chunk = unknown.slice(start, start + READ_BACK_CHUNK);
      // Review R2: each chunk reads the live connection again. A replacement that commits between
      // two chunks of one batch must stop the later Google calls, not just the first.
      const connection = await this.connection(context);
      if (connection.outcome !== 'ready') {
        for (const entry of chunk)
          settledAnswers.set(
            deviceIdOf(entry),
            connectionChanged([entry], connection.outcome).failure[0],
          );
        continue;
      }
      let credential: DelegatedCredential;
      try {
        credential = this.open(connection, context.customerId);
      } catch {
        for (const entry of chunk)
          settledAnswers.set(
            deviceIdOf(entry),
            connectionChanged([entry], 'connection-changed').failure[0],
          );
        continue;
      }
      const checkedAt = this.now();
      let states: DeviceState[];
      try {
        states = await this.dependencies.reader.deviceStates(
          credential,
          context.customerId,
          chunk.map(deviceIdOf),
          context.signal,
          this.callOptions(connection),
        );
      } catch {
        // A read-back that cannot run leaves its entries `unknown` (write jobs design 5.7).
        for (const entry of chunk)
          settledAnswers.set(deviceIdOf(entry), unknownEntry(entry));
        if (context.signal.aborted)
          throw new Error('The job step read-back was aborted.');
        continue;
      }
      const byId = new Map(states.map((state) => [state.deviceId, state]));
      for (const entry of chunk) {
        const state = byId.get(deviceIdOf(entry));
        if (state === undefined || state.status === 'failed') {
          settledAnswers.set(deviceIdOf(entry), unknownEntry(entry));
          continue;
        }
        if (state.status === 'missing') {
          settledAnswers.set(
            deviceIdOf(entry),
            failureEntry(deviceIdOf(entry), 'not-found', checkedAt),
          );
          continue;
        }
        const request = requests.get(deviceIdOf(entry));
        if (request === undefined) {
          // An item without its batch item keeps the ambiguous outcome.
          settledAnswers.set(deviceIdOf(entry), unknownEntry(entry));
          continue;
        }
        settledAnswers.set(
          deviceIdOf(entry),
          settledEntry(this.kind, context, request, state.device, checkedAt),
        );
      }
    }
    for (const entry of unknown) {
      const settled = settledAnswers.get(deviceIdOf(entry));
      if (settled === undefined)
        throw new Error('A verified item answered no entry.');
      const { ok, item } = classified(settled);
      if (ok) arrays.success.push(item);
      else failure.push(item);
    }
    arrays.failure = failure;
    return arrays;
  }

  /** The 30-second wait of write jobs design 5.7, with the signal of the call. */
  private async wait(signal: AbortSignal): Promise<boolean> {
    const sleep = this.dependencies.sleep ?? sleepFor;
    return await sleep(READ_BACK_WAIT_MS, signal);
  }
}

/**
 * `updateEntityCache` of both types (scope item 7). It applies the successes of `verifyApiData`
 * only (guard G6), sends the committed publication, and answers one success entry per applied
 * device. It writes no overlay row (design 4.6, Q17).
 */
export class DeviceCacheStep extends DeviceStep implements JobCacheStep {
  readonly input = 'verifyApiData';

  async apply(
    success: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    if (success.length === 0) return { success: [], failure: [] };
    const entities = success.map((item) => entityOf(item));
    const rows = await this.dependencies.database.query(
      'SELECT cc.apply_device_job_values($1,$2,$3,$4::jsonb) AS result',
      [
        context.customerId,
        context.executionId,
        context.batch,
        JSON.stringify(entities),
      ],
    );
    const answer = rows.rows[0]?.['result'];
    if (answer === null || typeof answer !== 'object' || Array.isArray(answer))
      throw new Error('The device job values call answered no result.');
    const applied = Number((answer as Record<string, unknown>)['applied']);
    if (!Number.isInteger(applied) || applied !== success.length)
      throw new Error('The device job values call applied another item count.');
    const publication = publicationOf(
      (answer as Record<string, unknown>)['publication'],
    );
    await publishPublication(
      this.dependencies.publication,
      (ids) =>
        this.dependencies.database.query(
          'SELECT cc.complete_job_publications($1,$2) AS result',
          [context.customerId, JSON.stringify(ids)],
        ),
      context.customerId,
      publication,
    );
    return { success: [...success], failure: [] };
  }
}

/** The round grouping of one batch. The size depends only on the batch options (guard G2). */
export function groupItems(
  items: readonly JobItem[],
  size: number,
): readonly (readonly JobItem[])[] {
  const groups: JobItem[][] = [];
  for (let start = 0; start < items.length; start += size)
    groups.push(items.slice(start, start + size));
  return groups;
}

/** The round size of the jobConfig options. A missing or out-of-range value takes the maximum. */
export function roundSize(options: Readonly<Record<string, unknown>>): number {
  const requested = options['roundSize'];
  return typeof requested === 'number' &&
    Number.isInteger(requested) &&
    requested >= 1 &&
    requested <= MAXIMUM_ROUND_SIZE
    ? requested
    : MAXIMUM_ROUND_SIZE;
}

/** True when the error is a Google answer of the batch service, never a programming fault. */
function isGoogleCondition(error: unknown): boolean {
  return (
    error instanceof GoogleConnectionError || error instanceof BatchServiceError
  );
}

/** The tracked write of one command issue: the issued ID or the part failure. */
function trackedCommand(
  deviceId: string,
  commandId: string | null,
  failure: BatchFailure | null,
): TrackedWrite {
  return {
    operation: {
      operationNumber: 1,
      deviceId,
      serialNumber: null,
      baselineValue: null,
      requestedValue: null,
      fields: [],
    },
    sent: commandId !== null || failure !== null,
    succeeded: commandId !== null || failure === null,
    observed: null,
    commandId,
    statusResult: null,
    status: failure?.status ?? (failure === null ? 200 : null),
    attempts: failure?.attempts ?? { quota: 0, transient: 0 },
    final: failure,
    settled: true,
  };
}

/**
 * The entry of one command answer (review round 1, R1). An accepted command keeps its ID and the
 * poll schedule of the watch window; a definite refusal keeps its code. An answer that no part
 * settled is uncertain, so it never reads as a success and never sends a second command.
 */
function commandEntry(
  deviceId: string,
  commandId: string | null,
  failure: BatchFailure | null,
  stamp: Date,
  window: number,
): JobItemValue {
  const { outcome } = classifyWrite(
    trackedCommand(deviceId, commandId, failure),
    null,
    true,
    true,
  );
  if (outcome.outcome === 'issued') {
    return {
      commandId: outcome.commandId ?? null,
      commandState: 'pending-delivery',
      observedAt: stamp.toISOString(),
      pollAfter: new Date(
        stamp.getTime() + COMMAND_POLL_AFTER_MS,
      ).toISOString(),
      pollDeadlineAt: new Date(stamp.getTime() + window).toISOString(),
      pollCount: 0,
    };
  }
  // An item that no request carried, or an answer that could not be read, is uncertain. The
  // results file names it `ambiguous`, as the issue path always did (design section 8).
  const code =
    outcome.outcome === 'pending' || outcome.outcome === 'skipped'
      ? 'ambiguous'
      : (outcome.outcomeReason ?? 'unknown');
  return failureValue(code, outcome);
}

/** Assemble the answer of one command issue round: a failure entry or an `issued` entry each. */
function commandArrays(
  group: readonly JobItem[],
  values: ReadonlyMap<string, JobItemValue>,
): JobStepArrays {
  const arrays: JobStepArrays = { success: [], failure: [] };
  const issued: JobItem[] = [];
  for (const item of group) {
    const deviceId = deviceIdOf(item);
    const value = values.get(deviceId);
    if (value === undefined)
      throw new Error('The command answer holds no item of its round.');
    if (typeof value['error'] === 'string')
      arrays.failure.push({ [deviceId]: value });
    else issued.push({ [deviceId]: value });
  }
  return issued.length === 0 ? arrays : { ...arrays, issued };
}

/** The wait of the poll schedule at one poll count (command design section 4 step 7). */
function pollDelayMs(count: number): number {
  const index = Math.min(Math.max(count, 1), COMMAND_POLL_DELAY_MS.length) - 1;
  return COMMAND_POLL_DELAY_MS[index];
}

/** True when the item's deadline came at or before the poll clock. */
function pastDeadline(value: JobItemValue, now: Date): boolean {
  const deadline = value['pollDeadlineAt'];
  if (typeof deadline !== 'string') return false;
  return Date.parse(deadline) <= now.getTime();
}

/** True when the item's next poll is due. An absent schedule is due at once. */
function dueNow(value: JobItemValue, now: Date): boolean {
  const after = value['pollAfter'];
  if (typeof after !== 'string') return true;
  return Date.parse(after) <= now.getTime();
}

/** The arrays of a batch whose poll ended, with its waiting items last. */
function terminalArrays(
  success: JobItem[],
  failure: JobItem[],
  waiting: JobItem[] = [],
): JobStepArrays {
  return waiting.length === 0
    ? { success, failure }
    : { success, failure, issued: waiting };
}

/** The earlier of two timestamps. */
function earlierOf(left: string | null, right: string): string {
  if (left === null) return right;
  return Date.parse(left) <= Date.parse(right) ? left : right;
}

/**
 * The next wait of one issued item after its poll (command design section 4 steps 7 and 8). A
 * stored Google expiry schedules one poll a minute after it, and only Wipe user data and Powerwash
 * keep an earlier deadline than the expiry extension.
 */
function nextPollAt(
  count: number,
  commandExpiresAt: string | null,
  now: Date,
): string {
  let next = now.getTime() + pollDelayMs(count);
  if (commandExpiresAt !== null) {
    const expiry = Date.parse(commandExpiresAt) + COMMAND_EXPIRY_POLL_MS;
    if (expiry > now.getTime()) next = Math.min(next, expiry);
  }
  return new Date(Math.max(now.getTime() + 1_000, next)).toISOString();
}

/**
 * The settlement of one polled command, by the table of command design section 4 step 9. A final
 * failure that is not a 404 (quota, transient, auth) keeps the item issued for the next round.
 */
function commandPollValue(
  value: JobItemValue,
  observation: DeviceCommandObservation | null,
  failed: BatchFailure | null,
  action: string,
  stamp: Date,
): { value: JobItemValue; waiting: boolean; error: string | null } {
  const classified = classifyCommandPoll(
    { operationNumber: 1 },
    observation,
    failed,
  );
  // Section 4 step 8: the first successful poll stores Google's expiry. Reboot then waits until
  // that expiry plus 24 hours, and Wipe user data and Powerwash keep the earlier deadline.
  let commandExpiresAt =
    typeof value['commandExpiresAt'] === 'string'
      ? value['commandExpiresAt']
      : null;
  let pollDeadlineAt =
    typeof value['pollDeadlineAt'] === 'string'
      ? value['pollDeadlineAt']
      : null;
  const observedExpiry = classified?.commandExpiresAt ?? null;
  if (commandExpiresAt === null && observedExpiry != null) {
    commandExpiresAt = observedExpiry;
    const extended = new Date(
      Date.parse(observedExpiry) + COMMAND_EXPIRY_WINDOW_MS,
    ).toISOString();
    pollDeadlineAt = longCommands.has(action)
      ? earlierOf(pollDeadlineAt, extended)
      : extended;
  }
  const count = Number(value['pollCount'] ?? 0);
  const state =
    classified?.commandState ??
    (typeof value['commandState'] === 'string' ? value['commandState'] : null);
  if (classified === null || classified.outcome === 'pending')
    return {
      value: {
        ...value,
        commandState: state,
        googleStatus: classified?.googleStatus ?? null,
        googleReason: classified?.googleReason ?? null,
        commandExpiresAt,
        pollDeadlineAt,
        pollAfter: nextPollAt(count, commandExpiresAt, stamp),
      },
      waiting: true,
      error: null,
    };
  if (classified.outcome === 'succeeded')
    return {
      value: {
        commandId: value['commandId'] ?? null,
        commandState: state,
        googleStatus: classified.googleStatus ?? null,
        googleReason: classified.googleReason ?? null,
        observedAt: stamp.toISOString(),
        commandExpiresAt,
        commandExecutedAt: classified.commandExecutedAt ?? stamp.toISOString(),
      },
      waiting: false,
      error: null,
    };
  const code = classified.outcomeReason ?? classified.outcome;
  return {
    value: {
      error: boundedResultText(code),
      googleStatus: classified.googleStatus ?? null,
      googleReason:
        typeof classified.googleReason === 'string'
          ? boundedResultText(classified.googleReason)
          : null,
      observedAt: stamp.toISOString(),
    },
    waiting: false,
    error: code,
  };
}

/** The entity ID of one item. An item holds exactly one entity. */
export function deviceIdOf(item: JobItem): string {
  const keys = Object.keys(item);
  const [id] = keys;
  if (keys.length !== 1 || id === undefined)
    throw new Error('The job item holds exactly one entity ID.');
  return id;
}

/** The failure code of one result entry, or null for a success entry. */
export function failureCode(entry: JobItem): string | null {
  const value = entry[deviceIdOf(entry)];
  const code = value?.['error'];
  return typeof code === 'string' ? code : null;
}

/** The entry of an unsent item of a stopped round (OU access S2-B3). */
function skippedValue(reason: string): JobItemValue {
  return { error: 'skipped', reason };
}

/** The unsent answer of a stopped round, or undefined for the cancel answer of today. */
function stopUnsent(context: JobStepContext): (() => JobItemValue) | undefined {
  return context.stop === undefined
    ? undefined
    : () => skippedValue(context.stop as string);
}

/** The fields of one update item, in item order. */
function itemFields(item: JobItem): ItemField[] {
  const value = item[deviceIdOf(item)];
  if (value === undefined || typeof value !== 'object')
    throw new Error('The job item holds no field object.');
  const fields: ItemField[] = [];
  for (const [field, change] of Object.entries(value)) {
    if (typeof change !== 'object' || change === null)
      throw new Error(
        'The job item field holds no before and requested value.',
      );
    const before = (change as Record<string, unknown>)['before'];
    const requested = (change as Record<string, unknown>)['requested'];
    fields.push({
      field,
      before: typeof before === 'string' ? before : null,
      requested: typeof requested === 'string' ? requested : null,
    });
  }
  return fields;
}

/** One update operation of the old write path, built from one job item. */
function updateOperation(item: JobItem, index: number): ClaimedOperation {
  const fields: ClaimedField[] = itemFields(item).map((field) => ({
    field: field.field as ClaimedField['field'],
    baselineValue: field.before,
    requestedValue: field.requested,
  }));
  return {
    operationNumber: index + 1,
    deviceId: deviceIdOf(item),
    serialNumber: null,
    baselineValue: null,
    requestedValue: null,
    fields,
  };
}

/** One status operation of the old write path, built from one job item. */
function statusOperation(item: JobItem, index: number): ClaimedOperation {
  const value = item[deviceIdOf(item)];
  const status = value?.['status'];
  if (typeof status !== 'object' || status === null)
    throw new Error('The status item holds no status value.');
  const before = (status as Record<string, unknown>)['before'];
  return {
    operationNumber: index + 1,
    deviceId: deviceIdOf(item),
    serialNumber: null,
    baselineValue: typeof before === 'string' ? before : null,
    requestedValue: null,
    fields: [],
  };
}

/** The tracked write of one update item: the answer pages or the part failure. */
function trackedWrite(
  operation: ClaimedOperation,
  pages: readonly DeviceObservation[] | undefined,
  failure: BatchFailure | undefined,
): TrackedWrite {
  const observed =
    pages === undefined ? null : (pages[pages.length - 1] ?? null);
  return {
    operation,
    sent: pages !== undefined || failure !== undefined,
    succeeded: pages !== undefined,
    observed,
    commandId: null,
    statusResult: null,
    status: failure?.status ?? (pages === undefined ? null : 200),
    attempts: failure?.attempts ?? { quota: 0, transient: 0 },
    final: failure ?? null,
    settled: true,
  };
}

/** The tracked write of one status item: the per-device answer or the part failure. */
function trackedStatus(
  operation: ClaimedOperation,
  result: DeviceStatusResult | null,
  failure: BatchFailure | null,
): TrackedWrite {
  return {
    operation,
    sent: result !== null || failure !== null,
    succeeded: result?.outcome === 'succeeded',
    observed: null,
    commandId: null,
    statusResult: result,
    status: failure?.status ?? (result === null ? null : 200),
    attempts: failure?.attempts ?? { quota: 0, transient: 0 },
    final: failure,
    settled: true,
  };
}

/** The tracked write of an item whose request left the worker with no answer yet. */
function sentTracked(operation: ClaimedOperation): TrackedWrite {
  return {
    operation,
    sent: true,
    succeeded: false,
    observed: null,
    commandId: null,
    statusResult: null,
    status: null,
    attempts: { quota: 0, transient: 0 },
    final: null,
    settled: true,
  };
}

/**
 * The answer of one update round: a settled value keeps its success or failure slot, a sent item
 * without an answer settles unknown, and an unsent item becomes cancelled or keeps the connection
 * failure that stopped the round (review round 3, R3; card t_d9c51c96).
 */
function updateArrays(
  group: readonly JobItem[],
  operations: ReadonlyMap<string, ClaimedOperation>,
  settled: ReadonlyMap<string, JobItemValue>,
  sentIds: ReadonlySet<string>,
  stamp: Date,
  unsent?: () => JobItemValue,
): JobStepArrays {
  const arrays: JobStepArrays = { success: [], failure: [] };
  for (const item of group) {
    const deviceId = deviceIdOf(item);
    const value = settled.get(deviceId);
    if (value !== undefined) {
      if (typeof value['error'] === 'string')
        arrays.failure.push({ [deviceId]: value });
      else arrays.success.push({ [deviceId]: value });
      continue;
    }
    const operation = operations.get(deviceId);
    if (operation === undefined)
      throw new Error('The update round lost one operation.');
    if (sentIds.has(deviceId)) {
      const { outcome } = classifyWrite(
        sentTracked(operation),
        null,
        false,
        true,
      );
      pushOutcome(arrays, deviceId, outcome, stamp);
      continue;
    }
    arrays.failure.push({
      [deviceId]: unsent === undefined ? { error: 'cancelled' } : unsent(),
    });
  }
  return arrays;
}

/**
 * The answer of one status round: a settled value keeps its success or failure slot, a sent item
 * without an answer settles unknown, and an unsent item becomes cancelled or keeps the connection
 * failure that stopped the round (review round 3, R3; card t_d9c51c96).
 */
function statusArrays(
  group: readonly JobItem[],
  operations: ReadonlyMap<string, ClaimedOperation>,
  settled: ReadonlyMap<string, JobItemValue>,
  sentIds: ReadonlySet<string>,
  stamp: Date,
  action: string,
  unsent?: () => JobItemValue,
): JobStepArrays {
  const arrays: JobStepArrays = { success: [], failure: [] };
  for (const item of group) {
    const deviceId = deviceIdOf(item);
    const value = settled.get(deviceId);
    if (value !== undefined) {
      if (typeof value['error'] === 'string')
        arrays.failure.push({ [deviceId]: value });
      else arrays.success.push({ [deviceId]: value });
      continue;
    }
    const operation = operations.get(deviceId);
    if (operation === undefined)
      throw new Error('The status round lost one operation.');
    if (sentIds.has(deviceId)) {
      const { outcome } = classifyStatus(sentTracked(operation), null);
      pushOutcome(arrays, deviceId, outcome, stamp, action);
      continue;
    }
    arrays.failure.push({
      [deviceId]: unsent === undefined ? { error: 'cancelled' } : unsent(),
    });
  }
  return arrays;
}

/** The value of one classified outcome: a success entry or a failure entry. */
function outcomeValue(
  outcome: WriteOutcome,
  stamp: Date,
  action?: string,
): JobItemValue {
  if (outcome.outcome === 'succeeded' || outcome.outcome === 'issued')
    return successValues(outcome, stamp, action);
  // A pending item made no request and an ambiguous answer might have landed: both are unknown
  // to the results file, so `verifyApiData` reads them back (design 5.6, guards G3 and G4).
  const code =
    outcome.outcome === 'pending' || outcome.outcome === 'unknown'
      ? 'unknown'
      : (outcome.outcomeReason ?? 'unknown');
  return failureValue(code, outcome);
}

/** Write one classified outcome as a success or failure entry. */
function pushOutcome(
  arrays: JobStepArrays,
  deviceId: string,
  outcome: WriteOutcome,
  stamp: Date,
  action?: string,
): void {
  const value = outcomeValue(outcome, stamp, action);
  if (outcome.outcome === 'succeeded' || outcome.outcome === 'issued')
    arrays.success.push({ [deviceId]: value });
  else arrays.failure.push({ [deviceId]: value });
}

/** The applied values of one success entry, with the observation time (design 5.5). */
function successValues(
  outcome: WriteOutcome,
  stamp: Date,
  action?: string,
): JobItemValue {
  if (outcome.values !== undefined && Object.keys(outcome.values).length > 0)
    return { ...outcome.values, observedAt: stamp.toISOString() };
  // A status write answers no field, so the entry carries the status of its action.
  const status = statusValues[action ?? ''];
  return status === undefined
    ? { observedAt: stamp.toISOString() }
    : { status, observedAt: stamp.toISOString() };
}

/** The detail of one failure entry: the reason code and the Google answer. */
function failureValue(code: string, outcome: WriteOutcome): JobItemValue {
  return {
    error: boundedResultText(code),
    googleStatus: outcome.googleStatus ?? null,
    // Review round 4, R4e: an HTTP refusal copies the Google reason into both strings, so the
    // results-file capacity contract bounds each at the shared encoded byte bound. One failure
    // entry then stays inside the per-item allowance that admission uses.
    googleReason:
      typeof outcome.googleReason === 'string'
        ? boundedResultText(outcome.googleReason)
        : null,
  };
}

/** The failure entry of one item of a round whose connection is not ready (guard G9). */
function connectionChanged(
  group: readonly JobItem[],
  outcome: string,
): JobStepArrays {
  return {
    success: [],
    failure: group.map((item) => ({
      [deviceIdOf(item)]: { error: 'connection-changed', connection: outcome },
    })),
  };
}

/** The failure entry that keeps an item `unknown`, as the frame reads it (design 5.6). */
function unknownEntry(entry: JobItem): JobItem {
  return { [deviceIdOf(entry)]: { error: 'unknown' } };
}

/** One definite failure entry with the observation time of its read. */
function failureEntry(deviceId: string, code: string, stamp: Date): JobItem {
  return {
    [deviceId]: {
      error: code,
      observedAt: stamp.toISOString(),
      verifiedBy: 'read-back',
    },
  };
}

/** One settled read-back answer of one `unknown` item (scope item 6). */
function settledEntry(
  kind: ReadBackKind,
  context: JobStepContext,
  request: JobItem,
  device: DeviceObservation,
  stamp: Date,
): JobItem {
  const deviceId = deviceIdOf(request);
  if (kind === 'device-status') {
    const operation: ReadBackOperation = {
      fields: [],
      requestedValue:
        statusValues[String(context.options['action'] ?? '')] ?? null,
    };
    const settlement = settleReadBack(
      kind,
      String(context.options['action'] ?? ''),
      operation,
      device,
      stamp,
    );
    return settlement.outcome === 'succeeded'
      ? {
          [deviceId]: {
            status: settlement.values['status'] ?? null,
            observedAt: settlement.observedAt,
          },
        }
      : failureEntry(deviceId, settlement.reason ?? 'value-differs', stamp);
  }
  const requested = itemFields(request);
  const operation: ReadBackOperation = {
    fields: requested.map((field) => ({
      field: field.field as ClaimedField['field'],
      baselineValue: field.before,
      requestedValue: field.requested,
    })),
    requestedValue: null,
  };
  const settlement = settleReadBack(
    kind,
    String(context.options['action'] ?? ''),
    operation,
    device,
    stamp,
  );
  if (settlement.outcome !== 'succeeded')
    return failureEntry(deviceId, settlement.reason ?? 'value-differs', stamp);
  return {
    [deviceId]: { ...settlement.values, observedAt: settlement.observedAt },
  };
}

/** True when a settled entry is a success entry. */
function classified(entry: JobItem): { ok: boolean; item: JobItem } {
  return { ok: failureCode(entry) === null, item: entry };
}

/** The entity element of `cc.apply_device_job_values` (scope item 7). */
function entityOf(item: JobItem): {
  deviceId: string;
  observedAt: string;
  values: Record<string, string | null>;
} {
  const deviceId = deviceIdOf(item);
  const value = item[deviceId] ?? {};
  const observedAt = value['observedAt'];
  if (typeof observedAt !== 'string')
    throw new Error('The success entry holds no observation time.');
  const values: Record<string, string | null> = {};
  for (const [field, observed] of Object.entries(value)) {
    if (field === 'observedAt' || field === 'verifiedBy' || field === 'error')
      continue;
    values[field] = typeof observed === 'string' ? observed : null;
  }
  if (Object.keys(values).length === 0)
    throw new Error('The success entry holds no applied value.');
  return { deviceId, observedAt, values };
}

/** The default wait. It answers false when the signal aborted first. */
function sleepFor(milliseconds: number, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve(true);
    }, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}

export { sleepFor };
