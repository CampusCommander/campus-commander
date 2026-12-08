import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  deviceSyncStateSchema,
  effectiveJobSettingsSchema,
  entityEntrySchema,
  entityEventsChannel,
  entityKey,
  queryGenerationKey,
  googleCustomerIdSchema,
  type BatteryObservation,
  type DeviceObservation,
  type DeviceOrgUnitTreeEntry,
  type DeviceSyncState,
} from '@campus/application-contracts';
import {
  CredentialError,
  GoogleConnectionError,
  type CredentialCipher,
  type DelegatedCredential,
  type QuotaWaitOptions,
} from '@campus/google-connection';
import { recordSeconds, type EntityCache } from './entity-cache';

export interface DeviceSyncDatabase {
  query(
    sql: string,
    values: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/** The lease of one full sync: the customer, the sync ID, and the attempt. */
export type SyncLease = [customerId: string, syncId: string, attempt: string];

/** The OrgUnit tree read of a full sync (S1 design 3.10, E8). */
export interface OrgUnitTreeReader {
  readOrgUnitTree(
    credential: DelegatedCredential,
    customerId: string,
    signal: AbortSignal,
  ): Promise<DeviceOrgUnitTreeEntry[]>;
}

export interface DeviceReader extends OrgUnitTreeReader {
  devicePages(
    credential: DelegatedCredential,
    customerId: string,
    signal: AbortSignal,
    quota?: QuotaWaitOptions,
  ): AsyncIterable<DeviceObservation[]>;
  batteryPages(
    credential: DelegatedCredential,
    customerId: string,
    signal: AbortSignal,
    quota?: QuotaWaitOptions,
  ): AsyncIterable<BatteryObservation[]>;
}

export const deviceSyncRequestSchema = z.strictObject({
  customerId: googleCustomerIdSchema,
  syncId: z.uuid(),
  correlationId: z.uuid(),
});
export type DeviceSyncRequest = z.infer<typeof deviceSyncRequestSchema>;

const claimSchema = z.strictObject({
  generation: z.number().int().positive(),
  credentialId: z.uuid(),
  envelope: z.unknown(),
});
const leaseErrors = [
  'device-sync-changed',
  'device-sync-claimed',
  'user-sync-changed',
  'user-sync-claimed',
  'user-sync-running',
  'entity-sync-changed',
  'credential-changed',
  'connection-changed',
  'connection-disconnected',
  'restore-revalidation-required',
];

export class DeviceSyncError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'DeviceSyncError';
    this.code = code;
  }
}

/** Run one cc.* function. Known lease details keep their code. Everything else is a store failure. */
export async function callStore(
  database: DeviceSyncDatabase,
  sql: string,
  values: unknown[],
): Promise<unknown> {
  try {
    return (await database.query(sql, values)).rows[0]?.['result'];
  } catch (error) {
    const detail = z.object({ detail: z.string().optional() }).safeParse(error);
    const code = detail.success ? detail.data.detail : undefined;
    throw new DeviceSyncError(
      code && leaseErrors.includes(code) ? code : 'store-unavailable',
    );
  }
}

/** The cancel tick of section 3. Each refresh runner reads its job every 30 seconds. */
export const CANCEL_POLL_MILLISECONDS = 30_000;

export interface SyncTimers {
  setInterval(callback: () => unknown, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

const realTimers: SyncTimers = {
  setInterval: (callback, milliseconds) => {
    const handle = setInterval(callback, milliseconds);
    handle.unref?.();
    return handle;
  },
  clearInterval: (handle) =>
    clearInterval(handle as ReturnType<typeof setInterval>),
};

/** Read the cancel request of one job. A malformed answer stays a store failure. */
export async function readCancelRequested(
  database: DeviceSyncDatabase,
  customerId: string,
  jobId: string,
): Promise<boolean> {
  const answer = z
    .boolean()
    .safeParse(
      await callStore(
        database,
        'SELECT cc.job_cancel_requested($1,$2) AS result',
        [customerId, jobId],
      ),
    );
  if (!answer.success) throw new DeviceSyncError('store-unavailable');
  return answer.data;
}

/**
 * The quota wait of one refresh (FSQA). Each refresh reads the effective job settings once,
 * after its claim and before its first page. A failed call or a malformed answer stops the
 * run with `store-unavailable`, before any page or finish.
 */
export async function readQuotaWait(
  database: DeviceSyncDatabase,
  customerId: string,
): Promise<QuotaWaitOptions> {
  const answer = effectiveJobSettingsSchema.safeParse(
    await callStore(database, 'SELECT cc.job_settings($1,NULL) AS result', [
      customerId,
    ]),
  );
  if (!answer.success) throw new DeviceSyncError('store-unavailable');
  return {
    quotaTimeLimitMs: answer.data.quotaTimeLimitSeconds * 1_000,
    maxDelayMs: answer.data.quotaMaxWaitSeconds * 1_000,
  };
}

/**
 * The hierarchy step of both full syncs (S1 design 3.10, E8, EC17). It reads the tree once with
 * the signal of the lease watch and publishes it through `cc.publish_sync_org_units`. A failed
 * read records the failure code and the sync continues with the last hierarchy. A lease code
 * ends the run. A publish that the store refuses records `invalid-response` and the sync
 * continues.
 */
export async function publishSyncOrgUnits(
  database: DeviceSyncDatabase,
  reader: OrgUnitTreeReader,
  credential: DelegatedCredential,
  type: 'device' | 'user',
  lease: SyncLease,
  renewal: LeaseWatch,
): Promise<void> {
  /** One wrapper call. A store outage ends the step, so the finish reports it as today. */
  const publish = async (
    units: DeviceOrgUnitTreeEntry[] | null,
    failure: string | null,
  ): Promise<boolean> => {
    try {
      await callStore(
        database,
        'SELECT cc.publish_sync_org_units($1,$2,$3,$4,$5,$6) AS result',
        [
          lease[0],
          type,
          lease[1],
          lease[2],
          units === null ? null : JSON.stringify(units),
          failure,
        ],
      );
      return true;
    } catch (error) {
      if (
        error instanceof DeviceSyncError &&
        error.code === 'store-unavailable'
      )
        return false;
      throw error;
    }
  };
  let units: DeviceOrgUnitTreeEntry[];
  try {
    units = await reader.readOrgUnitTree(credential, lease[0], renewal.signal);
  } catch (error) {
    // A refused lease raises its code. A cancel or a shutdown ends the step without a call.
    if (renewal.signal.aborted) {
      renewal.throwIfRefused();
      return;
    }
    await publish(
      null,
      error instanceof GoogleConnectionError ? error.code : 'request-failed',
    );
    return;
  }
  if (await publish(units, null)) return;
  // A refused tree carries no lease DETAIL, so the store maps it to store-unavailable. One
  // failure record keeps the last hierarchy and lets the sync finish.
  await publish(null, 'invalid-response');
}

/**
 * The 30-second cancel tick of a refresh runner (section 3). A true answer aborts the
 * signal of the run, so the provider calls and any quota wait end. A failed read leaves
 * the flag unset, and the next tick reads again. A shutdown keeps its own path.
 */
export class CancelWatch {
  /** The signal of the run. The provider calls take this signal. */
  readonly signal: AbortSignal;
  private readonly stop = new AbortController();
  private readonly database: DeviceSyncDatabase;
  private readonly customerId: string;
  private readonly jobId: string;
  private readonly outer: AbortSignal;
  private readonly timers: SyncTimers;
  private readonly handle: unknown;
  private readonly forward: () => void;
  private requested = false;
  private polling = false;

  constructor(
    database: DeviceSyncDatabase,
    customerId: string,
    jobId: string,
    signal: AbortSignal,
    options: { timers?: SyncTimers; milliseconds?: number } = {},
  ) {
    this.database = database;
    this.customerId = customerId;
    this.jobId = jobId;
    this.outer = signal;
    this.signal = this.stop.signal;
    this.timers = options.timers ?? realTimers;
    this.forward = () => this.stop.abort();
    if (signal.aborted) this.stop.abort();
    else signal.addEventListener('abort', this.forward, { once: true });
    this.handle = this.timers.setInterval(
      () => this.tick(),
      options.milliseconds ?? CANCEL_POLL_MILLISECONDS,
    );
  }

  /** True once the store answered that the job holds a cancel request. */
  get cancelRequested(): boolean {
    return this.requested;
  }

  private async tick(): Promise<void> {
    if (this.requested || this.signal.aborted || this.polling) return;
    this.polling = true;
    try {
      if (
        await readCancelRequested(this.database, this.customerId, this.jobId)
      ) {
        this.requested = true;
        this.stop.abort();
      }
    } catch {
      // A failed read leaves the flag unset. The next tick reads again.
    } finally {
      this.polling = false;
    }
  }

  /** Stop the tick and stop forwarding the outer signal. */
  close(): void {
    this.timers.clearInterval(this.handle);
    this.outer.removeEventListener('abort', this.forward);
  }
}

/** The lease tick of a full sync. The claim sets a lease of 10 minutes. */
export const LEASE_RENEWAL_MILLISECONDS = 60_000;

/**
 * The lease tick of a full sync. Each tick calls the lease function of the entity with the lease
 * of the run: customer, sync ID, and attempt. The claim sets 10 minutes, so a run that waits on a
 * quota answer keeps its lease. A refused renewal aborts the signal of the run, so the quota wait
 * of the reader ends, and the run raises the code of the renewal. The timer stops before the
 * finish call. An answer that arrives after the stop changes nothing.
 */
export class LeaseWatch {
  /** The signal of the run. The provider calls take this signal. */
  readonly signal: AbortSignal;
  private readonly stop = new AbortController();
  private readonly database: DeviceSyncDatabase;
  private readonly sql: string;
  private readonly lease: readonly unknown[];
  private readonly outer: AbortSignal;
  private readonly timers: SyncTimers;
  private readonly handle: unknown;
  private readonly forward: () => void;
  private renewal: string | null = null;
  private polling = false;
  private closed = false;

  constructor(
    database: DeviceSyncDatabase,
    sql: string,
    lease: readonly unknown[],
    signal: AbortSignal,
    options: { timers?: SyncTimers; milliseconds?: number } = {},
  ) {
    this.database = database;
    this.sql = sql;
    this.lease = lease;
    this.outer = signal;
    this.signal = this.stop.signal;
    this.timers = options.timers ?? realTimers;
    this.forward = () => this.stop.abort();
    if (signal.aborted) this.stop.abort();
    else signal.addEventListener('abort', this.forward, { once: true });
    this.handle = this.timers.setInterval(
      () => this.tick(),
      options.milliseconds ?? LEASE_RENEWAL_MILLISECONDS,
    );
  }

  /** The code of a refused or failed renewal. Null while the lease holds. */
  get failure(): string | null {
    return this.renewal;
  }

  /** Raise the code of a refused or failed renewal. A held lease returns at once. */
  throwIfRefused(): void {
    if (this.renewal !== null) throw new DeviceSyncError(this.renewal);
  }

  private async tick(): Promise<void> {
    if (
      this.closed ||
      this.renewal !== null ||
      this.signal.aborted ||
      this.polling
    )
      return;
    this.polling = true;
    try {
      await callStore(this.database, this.sql, [...this.lease]);
    } catch (error) {
      // A renewal answer that arrives after the stop changes nothing.
      if (this.closed) return;
      this.renewal =
        error instanceof DeviceSyncError ? error.code : 'store-unavailable';
      this.stop.abort();
    } finally {
      this.polling = false;
    }
  }

  /** Stop the tick and stop forwarding the outer signal. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.timers.clearInterval(this.handle);
    this.outer.removeEventListener('abort', this.forward);
  }
}

export interface DeviceSyncOptions {
  timers?: SyncTimers;
  /** The cancel tick of section 3. Defaults to 30 seconds. */
  cancelPollMilliseconds?: number;
  /** The lease tick of a full sync. Defaults to 60 seconds. */
  leaseRenewalMilliseconds?: number;
}

/** Run one claimed full sync. Publication soft-deletes untouched devices, fills Redis, and signals. */
export class DeviceSync {
  private readonly database: DeviceSyncDatabase;
  private readonly cipher: Pick<CredentialCipher, 'open'>;
  private readonly reader: DeviceReader;
  private readonly cache: EntityCache;
  private readonly options: DeviceSyncOptions;

  constructor(
    database: DeviceSyncDatabase,
    cipher: Pick<CredentialCipher, 'open'>,
    reader: DeviceReader,
    cache: EntityCache,
    options: DeviceSyncOptions = {},
  ) {
    this.database = database;
    this.cipher = cipher;
    this.reader = reader;
    this.cache = cache;
    this.options = options;
  }

  private call(sql: string, values: unknown[]): Promise<unknown> {
    return callStore(this.database, sql, values);
  }

  async run(
    request: DeviceSyncRequest,
    signal: AbortSignal,
  ): Promise<DeviceSyncState> {
    const input = deviceSyncRequestSchema.parse(request);
    const lease: SyncLease = [input.customerId, input.syncId, randomUUID()];
    const claim = claimSchema.parse(
      await this.call('SELECT cc.claim_device_sync($1,$2,$3) AS result', lease),
    );
    const watch = new CancelWatch(
      this.database,
      input.customerId,
      input.syncId,
      signal,
      {
        timers: this.options.timers,
        milliseconds: this.options.cancelPollMilliseconds,
      },
    );
    // A quota wait stages no page, so the lease renews on its own tick.
    const renewal = new LeaseWatch(
      this.database,
      'SELECT cc.device_sync_lease($1,$2,$3) AS result',
      lease,
      watch.signal,
      {
        timers: this.options.timers,
        milliseconds: this.options.leaseRenewalMilliseconds,
      },
    );
    let failure: string | null = null;
    let telemetryFailure: string | null = null;
    try {
      try {
        // FSQA: one settings read after the claim, before the first page of the run.
        const quota = await readQuotaWait(this.database, input.customerId);
        const credential = this.cipher.open(claim.envelope, {
          recordId: claim.credentialId,
          customerId: input.customerId,
          generation: claim.generation,
        });
        for await (const page of this.reader.devicePages(
          credential,
          input.customerId,
          renewal.signal,
          quota,
        )) {
          renewal.throwIfRefused();
          await this.call('SELECT cc.stage_devices($1,$2,$3,$4) AS result', [
            ...lease,
            JSON.stringify(page),
          ]);
        }
        try {
          for await (const page of this.reader.batteryPages(
            credential,
            input.customerId,
            renewal.signal,
            quota,
          )) {
            renewal.throwIfRefused();
            await this.call(
              'SELECT cc.stage_device_batteries($1,$2,$3,$4) AS result',
              [...lease, JSON.stringify(page)],
            );
          }
        } catch (error) {
          if (!(error instanceof GoogleConnectionError)) throw error;
          telemetryFailure = error.code;
        }
        // The step runs after the last page loop and before the lease stops (S1 design 3.10).
        // The entity read reached here without a failure, so a battery failure alone still runs it.
        await publishSyncOrgUnits(
          this.database,
          this.reader,
          credential,
          'device',
          lease,
          renewal,
        );
      } catch (error) {
        if (error instanceof DeviceSyncError) throw error;
        renewal.throwIfRefused();
        failure =
          error instanceof GoogleConnectionError
            ? error.code
            : error instanceof CredentialError
              ? 'key-unavailable'
              : 'request-failed';
      }
      // The tick stops before the finish. A refused renewal stages nothing and finishes nothing.
      renewal.close();
      renewal.throwIfRefused();
      // A cancelled job closes its header, so the finish raises device-sync-changed.
      const state = deviceSyncStateSchema.parse(
        await this.call(
          'SELECT cc.finish_device_sync($1,$2,$3,$4,$5) AS result',
          [...lease, failure, telemetryFailure],
        ),
      );
      if (failure === null && !watch.cancelRequested) {
        try {
          // Postgres has published. Redis work must not fail the sync.
          // Records of the devices this sync removed leave Redis first.
          const removedPage = z.array(z.string());
          for (let after = ''; !watch.signal.aborted; ) {
            const ids = removedPage.parse(
              await this.call(
                'SELECT cc.page_last_removed_device_ids($1,$2,$3) AS result',
                [input.customerId, after, 1000],
              ),
            );
            if (ids.length === 0) break;
            await this.cache.remove(
              ids.map((id) => entityKey('device', input.customerId, id)),
            );
            after = ids[ids.length - 1];
          }
          const recordPage = z.array(entityEntrySchema);
          for (let after = ''; !watch.signal.aborted; ) {
            const records = recordPage.parse(
              await this.call(
                'SELECT cc.page_device_records($1,$2,$3) AS result',
                [input.customerId, after, 1000],
              ),
            );
            if (records.length === 0) break;
            await this.cache.setRecords(
              records.map((entry) => ({
                key: entityKey(
                  'device',
                  input.customerId,
                  entry.record.deviceId,
                ),
                value: JSON.stringify(entry),
                seconds: recordSeconds(entry.record.lastEntitySync),
              })),
            );
            after = records[records.length - 1].record.deviceId;
          }
          await this.cache.increment(
            queryGenerationKey('device', input.customerId),
          );
        } catch {
          // The next read fills the cache. Plan B reconciles the generation on its next full sync.
        }
      }
      if (!watch.cancelRequested) {
        try {
          await this.cache.publish(
            entityEventsChannel(input.customerId),
            JSON.stringify({
              type: 'full-sync',
              entityType: 'device',
              sync: state,
            }),
          );
        } catch {
          // The client still polls the sync state.
        }
      }
      return state;
    } finally {
      renewal.close();
      watch.close();
    }
  }
}
