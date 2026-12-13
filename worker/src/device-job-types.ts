import type {
  BatchFailure,
  BatchResponseEvent,
  BatchResult,
  CredentialCipher,
  DelegatedCredential,
  DeviceState,
  DeviceStatusBatch,
  DeviceStatusResult,
} from '@campus/google-connection';
import type { DeviceObservation } from '@campus/application-contracts';
import { boundedResultText } from '@campus/application-contracts';
import {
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
  JobStepArrays,
  JobStepContext,
  JobTypeDefinition,
  JobVerifyStep,
} from './job-types';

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
/** The largest round the Google batch service takes (design 6.5). */
const MAXIMUM_ROUND_SIZE = 250;
/** The read-back wait after the last write of the batch (write jobs design 5.7). */
const READ_BACK_WAIT_MS = 30_000;
/** The read-back chunk of one GET round (write jobs design 5.7). */
const READ_BACK_CHUNK = 250;
/** The status actions of the status family (engine ruling 2). */
const statusActions: ReadonlySet<string> = new Set([
  'disable',
  'reenable',
  'deprovision',
]);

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

/** The two type definitions of the device family. */
export function deviceJobTypes(
  dependencies: DeviceJobDependencies,
): JobTypeDefinition[] {
  const update = new DeviceUpdateStep(dependencies);
  const updateVerify = new DeviceVerifyStep(dependencies, 'device-update');
  const updateCache = new DeviceCacheStep(dependencies);
  const status = new DeviceStatusStep(dependencies);
  const statusVerify = new DeviceVerifyStep(dependencies, 'device-status');
  const statusCache = new DeviceCacheStep(dependencies);
  return [
    {
      type: DEVICE_UPDATE_TYPE,
      dataKey: 'devices',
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
      dataKey: 'devices',
      steps: ['updateApiData', 'verifyApiData', 'updateEntityCache'],
      resultStep: 'verifyApiData',
      recordedOutcomeStep: 'updateApiData',
      handlers: {
        updateApiData: status,
        verifyApiData: statusVerify,
        updateEntityCache: statusCache,
      },
    },
  ];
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

/** `updateApiData` of `deviceUpdate`: one `patchDevices` call per round (scope item 4). */
class DeviceUpdateStep extends DeviceStep implements JobExternalStep {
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
    const connection = await this.connection(context);
    if (connection.outcome !== 'ready')
      return connectionChanged(group, connection.outcome);
    // The credential opens before the call, so a replaced envelope fails the round, not the batch.
    let credential: DelegatedCredential;
    try {
      credential = this.open(connection, context.customerId);
    } catch {
      return connectionChanged(group, 'connection-changed');
    }
    const operations = group.map((item, index) => updateOperation(item, index));
    // Review R3: a completion keeps the time of its own successful response. The reader holds
    // completed parts while a sibling retries, so one stamp after the call would advance the older
    // answer to the completion of the last retry.
    const observedAt = new Map<string, Date>();
    const result = await this.dependencies.reader.patchDevices(
      credential,
      context.customerId,
      operations.map((operation) => ({
        deviceId: operation.deviceId,
        fields: Object.fromEntries(
          operation.fields.map((field) => [field.field, field.requestedValue]),
        ),
      })),
      context.signal,
      {
        ...this.callOptions(connection),
        onResponse: (event) => {
          if (event.outcome.kind === 'success')
            observedAt.set(event.id, this.now());
        },
      },
    );
    const completedAt = this.now();
    const arrays: JobStepArrays = { success: [], failure: [] };
    for (const operation of operations) {
      const write = trackedWrite(
        operation,
        result.succeeded.get(operation.deviceId),
        result.failed.get(operation.deviceId),
      );
      const { outcome } = classifyWrite(write, null, false, true);
      pushOutcome(
        arrays,
        operation.deviceId,
        outcome,
        observedAt.get(operation.deviceId) ?? completedAt,
      );
    }
    return arrays;
  }
}

/** `updateApiData` of `deviceStatus`: one `changeDeviceStatus` call per round (scope item 5). */
class DeviceStatusStep extends DeviceStep implements JobExternalStep {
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
    const connection = await this.connection(context);
    if (connection.outcome !== 'ready')
      return connectionChanged(group, connection.outcome);
    let credential: DelegatedCredential;
    try {
      credential = this.open(connection, context.customerId);
    } catch {
      return connectionChanged(group, 'connection-changed');
    }
    const operations = group.map((item, index) => statusOperation(item, index));
    // Review R3: each status part keeps the time of its own successful response, for the same reason
    // as the update round.
    const observedAt = new Map<string, Date>();
    const batch = await this.dependencies.reader.changeDeviceStatus(
      credential,
      context.customerId,
      operations.map((operation) => ({
        deviceId: operation.deviceId,
        action: action as 'disable' | 'reenable' | 'deprovision',
        // The frozen reason of the job travels in every Deprovision change (design 7.2).
        ...(action === 'deprovision' && typeof reason === 'string'
          ? { deprovisionReason: reason }
          : {}),
      })),
      context.signal,
      {
        ...this.callOptions(connection),
        onResponse: (event) => {
          if (event.outcome.kind !== 'success') return;
          const answeredAt = this.now();
          for (const answer of event.outcome.page)
            observedAt.set(answer.deviceId, answeredAt);
        },
      },
    );
    const answers = new Map(
      batch.answers.map((answer) => [answer.deviceId, answer]),
    );
    const completedAt = this.now();
    const arrays: JobStepArrays = { success: [], failure: [] };
    for (const operation of operations) {
      const answer = answers.get(operation.deviceId);
      const write = trackedStatus(
        operation,
        answer?.result ?? null,
        answer?.failure ?? null,
      );
      const { outcome } = classifyStatus(write, null);
      pushOutcome(
        arrays,
        operation.deviceId,
        outcome,
        observedAt.get(operation.deviceId) ?? completedAt,
        action,
      );
    }
    return arrays;
  }
}

/**
 * `verifyApiData` of both types (scope item 6). A definite outcome stays. Only the `unknown`
 * entries read back, and a batch without one makes no Google call (guard G3). The read-back waits
 * 30 seconds after the last write of the batch (guard G4).
 */
class DeviceVerifyStep extends DeviceStep implements JobVerifyStep {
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
class DeviceCacheStep extends DeviceStep implements JobCacheStep {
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
function groupItems(
  items: readonly JobItem[],
  size: number,
): readonly (readonly JobItem[])[] {
  const groups: JobItem[][] = [];
  for (let start = 0; start < items.length; start += size)
    groups.push(items.slice(start, start + size));
  return groups;
}

/** The round size of the jobConfig options. A missing or out-of-range value takes the maximum. */
function roundSize(options: Readonly<Record<string, unknown>>): number {
  const requested = options['roundSize'];
  return typeof requested === 'number' &&
    Number.isInteger(requested) &&
    requested >= 1 &&
    requested <= MAXIMUM_ROUND_SIZE
    ? requested
    : MAXIMUM_ROUND_SIZE;
}

/** The entity ID of one item. An item holds exactly one entity. */
function deviceIdOf(item: JobItem): string {
  const keys = Object.keys(item);
  const [id] = keys;
  if (keys.length !== 1 || id === undefined)
    throw new Error('The job item holds exactly one entity ID.');
  return id;
}

/** The failure code of one result entry, or null for a success entry. */
function failureCode(entry: JobItem): string | null {
  const value = entry[deviceIdOf(entry)];
  const code = value?.['error'];
  return typeof code === 'string' ? code : null;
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

/** Write one classified outcome as a success or failure entry. */
function pushOutcome(
  arrays: JobStepArrays,
  deviceId: string,
  outcome: WriteOutcome,
  stamp: Date,
  action?: string,
): void {
  if (outcome.outcome === 'succeeded' || outcome.outcome === 'issued') {
    arrays.success.push({
      [deviceId]: successValues(outcome, stamp, action),
    });
    return;
  }
  // A pending item made no request and an ambiguous answer might have landed: both are unknown
  // to the results file, so `verifyApiData` reads them back (design 5.6, guards G3 and G4).
  const code =
    outcome.outcome === 'pending' || outcome.outcome === 'unknown'
      ? 'unknown'
      : (outcome.outcomeReason ?? 'unknown');
  arrays.failure.push({ [deviceId]: failureValue(code, outcome) });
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
