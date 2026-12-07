/**
 * The device and user refreshes of the walk.
 *
 * Each helper starts a refresh and waits for a terminal sync state with a `checkedAt` that is
 * strictly newer than the mark before the click. A refused read stops the step: it is not the
 * same state as a stack that holds no inventory yet. A fixed sleep never decides that a refresh
 * ended.
 */
import { expect, type Page } from '@playwright/test';
import { observeSync, type SyncVerdict } from './sync-observation';

/** The sync projection of one entity. */
export interface SyncState {
  status?: string;
  checkedAt?: string | null;
  observedAt?: string | null;
  stale?: boolean;
  failure?: string | null;
  deviceCount?: number;
  userCount?: number;
}

/** The mark before a refresh: the `checkedAt` of the last observation, or null for none. */
export interface SyncMark {
  checkedAt: string | null;
}

/** Read the sync projection of one entity from the page. */
export async function readSync(
  page: Page,
  entity: 'devices' | 'users',
): Promise<SyncState | null> {
  const answer = (await page.evaluate(async (path: string) => {
    const response = await fetch(path, {
      headers: { accept: 'application/json' },
    });
    const text = await response.text();
    if (!response.ok) return { ok: false, status: response.status, sync: null };
    let body: { sync?: SyncState | null } = {};
    try {
      body = text ? (JSON.parse(text) as { sync?: SyncState | null }) : {};
    } catch {
      return { ok: false, status: response.status, sync: null };
    }
    return { ok: true, status: response.status, sync: body.sync ?? null };
  }, `/api/${entity}/sync`)) as {
    ok: boolean;
    status: number;
    sync: SyncState | null;
  };
  if (!answer.ok)
    throw new Error(
      `GET /api/${entity}/sync answered ${answer.status} instead of its sync state.`,
    );
  return answer.sync;
}

/** Answer the mark before a refresh. A refused read stops the step. */
export async function syncMark(
  page: Page,
  entity: 'devices' | 'users',
): Promise<SyncMark> {
  const sync = await readSync(page, entity);
  return { checkedAt: sync?.checkedAt ?? null };
}

/**
 * Wait until the sync projection reads a terminal state with a `checkedAt` newer than the mark.
 *
 * The wait is bounded by `timeoutMs`. A failed sync ends the wait too, so a step reports the
 * failure instead of waiting for a state that will not come.
 */
export async function waitForSync(
  page: Page,
  entity: 'devices' | 'users',
  mark: SyncMark,
  timeoutMs = 900_000,
): Promise<SyncState> {
  let last: SyncState | null = null;
  let lastVerdict: SyncVerdict = 'missing';
  let lastError = '';
  let outcome: SyncVerdict | 'finished' = lastVerdict;
  try {
    await expect
      .poll(
        async () => {
          try {
            last = await readSync(page, entity);
            lastError = '';
          } catch (error) {
            last = null;
            lastError = (error as Error)?.message ?? String(error);
          }
          lastVerdict = observeSync(last, mark.checkedAt);
          return lastVerdict;
        },
        { timeout: timeoutMs, intervals: [1000, 2000, 3000] },
      )
      .toBe('finished');
    outcome = 'finished';
  } catch {
    outcome = lastVerdict;
  }
  if (outcome !== 'finished') {
    const reason = lastError ? ` The last read failed: ${lastError}` : '';
    throw new Error(
      `The ${entity} sync did not end with a newer observation: ${outcome}.${reason}`,
    );
  }
  const state = last as SyncState | null;
  if (!state)
    throw new Error(`The ${entity} sync projection did not answer.`);
  return state;
}

/**
 * Start Refresh Devices from the Devices page and wait for its finished state.
 *
 * The toolbar opens a menu, and the menu item starts the full sync.
 */
export async function refreshDevicesFromGrid(page: Page): Promise<SyncState> {
  const before = await syncMark(page, 'devices');
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Refresh Devices' }).click();
  return waitForSync(page, 'devices', before);
}

/** Start Refresh Users from the Users page and wait for its finished state. */
export async function refreshUsersFromGrid(page: Page): Promise<SyncState> {
  const before = await syncMark(page, 'users');
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Refresh Users' }).click();
  return waitForSync(page, 'users', before);
}

/** Start Refresh Devices from the Fleet Status page and wait for its finished state. */
export async function refreshDevicesFromFleetStatus(
  page: Page,
): Promise<SyncState> {
  const before = await syncMark(page, 'devices');
  await page.getByRole('button', { name: 'Refresh Devices' }).click();
  return waitForSync(page, 'devices', before);
}

/** Start Refresh Users from the Fleet Status page and wait for its finished state. */
export async function refreshUsersFromFleetStatus(
  page: Page,
): Promise<SyncState> {
  const before = await syncMark(page, 'users');
  await page.getByRole('button', { name: 'Refresh Users' }).click();
  return waitForSync(page, 'users', before);
}