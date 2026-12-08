/**
 * The Job settings of the walk.
 *
 * The Quota wait limit decides when a refresh reports `Failed` after a rate limit. A step that
 * lowers the limit restores the value that applied before it, in `finally`.
 */
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { appGet, appPost } from './session';
import { readDomain } from './mock-control';
import { environment } from './env';

/** The settings of one district. */
export interface JobSettings {
  batchConcurrency: number | null;
  jobBatchSize: number;
  googleBatchLimit: number;
  quotaTimeLimitSeconds: number;
  quotaMaxWaitSeconds: number;
}

/** The read answer of `GET /api/job-settings`. */
export interface JobSettingsState {
  customerId: string;
  revision: number;
  settings: JobSettings | null;
  effective: JobSettings;
}

/**
 * The stored defaults of `deployment/postgres/migrations/031-job-batches.sql:109-112`, as
 * `frontend/src/app/job-settings/job-settings.fields.ts:13-19` restates them. A null
 * `batchConcurrency` means the installer value applies.
 */
export const STORED_DEFAULTS: JobSettings = {
  batchConcurrency: null,
  jobBatchSize: 500,
  googleBatchLimit: 250,
  quotaTimeLimitSeconds: 900,
  quotaMaxWaitSeconds: 60,
};

/** Answer whether one settings object holds the stored defaults. */
export function isDefaultSettings(settings: JobSettings): boolean {
  return (
    (settings.batchConcurrency ?? null) === STORED_DEFAULTS.batchConcurrency &&
    settings.jobBatchSize === STORED_DEFAULTS.jobBatchSize &&
    settings.googleBatchLimit === STORED_DEFAULTS.googleBatchLimit &&
    settings.quotaTimeLimitSeconds === STORED_DEFAULTS.quotaTimeLimitSeconds &&
    settings.quotaMaxWaitSeconds === STORED_DEFAULTS.quotaMaxWaitSeconds
  );
}

/** Read the Job settings of the district. */
export async function readSettings(page: Page): Promise<JobSettingsState> {
  const answer = await appGet(page, '/api/job-settings');
  if (answer.status !== 200)
    throw new Error(`GET /api/job-settings answered ${answer.status}.`);
  return answer.body as JobSettingsState;
}

/**
 * Save one settings object at the revision that applied before the save.
 *
 * The body is the write contract: a request ID, the customer, the expected revision, and the
 * five settings.
 */
export async function saveSettings(
  page: Page,
  settings: JobSettings,
): Promise<void> {
  const state = await readSettings(page);
  const domain = await readDomain({ port: environment().controlPort });
  const answer = await appPost(page, '/api/job-settings', {
    requestId: randomUUID(),
    customerId: domain.customerId,
    expectedRevision: state.revision,
    settings,
  });
  if (answer.status !== 200 && answer.status !== 201)
    throw new Error(`POST /api/job-settings answered ${answer.status}.`);
}

/** Set the Quota wait limit to the page minimum of 1 minute, which is 60 seconds. */
export async function setMinimumQuotaWait(page: Page): Promise<number> {
  const state = await readSettings(page);
  const before = state.effective.quotaTimeLimitSeconds;
  await saveSettings(page, { ...state.effective, quotaTimeLimitSeconds: 60 });
  return before;
}

/** Restore the Quota wait limit that applied before a step. */
export async function restoreQuotaWait(
  page: Page,
  seconds: number,
): Promise<void> {
  const state = await readSettings(page);
  if (state.effective.quotaTimeLimitSeconds === seconds) return;
  await saveSettings(page, {
    ...state.effective,
    quotaTimeLimitSeconds: seconds,
  });
}

/** Read the effective Quota wait limit, so a step can assert the restore. */
export async function quotaWait(page: Page): Promise<number> {
  return (await readSettings(page)).effective.quotaTimeLimitSeconds;
}

/**
 * Restore the stored Job settings when an earlier run changed them.
 *
 * A stack with no saved settings already applies the defaults. A step that changes the settings
 * restores the value it read, in its own cleanup.
 */
export async function ensureDefaultSettings(page: Page): Promise<void> {
  const state = await readSettings(page);
  if (state.settings === null || isDefaultSettings(state.settings)) return;
  await saveSettings(page, { ...STORED_DEFAULTS });
}
