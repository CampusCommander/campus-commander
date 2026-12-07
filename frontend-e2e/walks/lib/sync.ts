/**
 * The device and user refreshes of the walk.
 *
 * Each helper starts a refresh and waits for the finished state of the sync projection with a
 * `checkedAt` newer than the value before the click. A fixed sleep never decides that a refresh
 * ended.
 */
import { expect, type Page } from '@playwright/test';

/** The finished statuses of a sync projection. */
const FINISHED = ['ready', 'failed'];

/** The sync projection of one entity. */
export interface SyncState {
  status?: string;
  checkedAt?: string;
  observedAt?: string;
  stale?: boolean;
  failure?: string | null;
  deviceCount?: number;
  userCount?: number;
}

/** Read the sync projection of one entity from the page. */
export async function readSync(
  page: Page,
  entity: 'devices' | 'users',
): Promise<SyncState | null> {
  const answer = await page.evaluate(async (path: string) => {
    const response = await fetch(path, {
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return { status: response.status, sync: null };
    return {
      status: response.status,
      sync: (await response.json()).sync ?? null,
    };
  }, `/api/${entity}/sync`);
  return (answer as { sync: SyncState | null }).sync;
}

/** Answer the `checkedAt` of the sync projection, before a refresh starts. */
export async function syncMark(
  page: Page,
  entity: 'devices' | 'users',
): Promise<string | undefined> {
  return (await readSync(page, entity))?.checkedAt;
}

/**
 * Wait until the sync projection reads a finished state with a `checkedAt` newer than `after`.
 *
 * The wait is bounded by `timeoutMs`. A failed sync ends the wait too, so a step reports the
 * failure instead of waiting for a state that will not come.
 */
export async function waitForSync(
  page: Page,
  entity: 'devices' | 'users',
  after: string | undefined,
  timeoutMs = 900_000,
): Promise<SyncState> {
  let last: SyncState | null = null;
  await expect
    .poll(
      async () => {
        last = await readSync(page, entity);
        if (!last) return 'missing';
        if (!FINISHED.includes(last.status ?? '')) return 'running';
        if (after && last.checkedAt === after) return 'unchanged';
        return 'finished';
      },
      { timeout: timeoutMs, intervals: [1000, 2000, 3000] },
    )
    .toBe('finished');
  const state = last as SyncState | null;
  if (!state) throw new Error(`The ${entity} sync projection did not answer.`);
  if (!FINISHED.includes(state.status ?? ''))
    throw new Error(`The ${entity} sync did not finish: ${state.status}.`);
  if (after && state.checkedAt === after)
    throw new Error(`The ${entity} sync kept the earlier observation.`);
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
