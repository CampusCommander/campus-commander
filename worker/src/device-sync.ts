import { z } from 'zod';
import { effectiveJobSettingsSchema } from '@campus/application-contracts';
import type { QuotaWaitOptions } from '@campus/google-connection';

/**
 * The store helpers that the worker jobs share. The full sync no longer runs through this module:
 * `deviceFullSync` and `userFullSync` run on the job execution frame (design 7.2, slice 7b). The
 * helpers that other jobs import stay, and the lease machinery that only the old full sync used
 * is gone.
 */

export interface DeviceSyncDatabase {
  query(
    sql: string,
    values: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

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

/** The cancel tick of section 3. Each runner reads its job every 30 seconds. */
export const CANCEL_POLL_MILLISECONDS = 30_000;

export interface SyncTimers {
  setInterval(callback: () => unknown, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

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
 * The quota wait of one listing page (FSQA). A failed call or a malformed answer stops the step
 * with `store-unavailable`, before it requests a page.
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
