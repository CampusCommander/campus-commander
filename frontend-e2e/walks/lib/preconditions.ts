/**
 * The preconditions of one walk step.
 *
 * A step that runs alone with `--grep` must start from the same state as a step of the full
 * walk: a signed-in administrator, a connected Google customer, no fault rule, the stored Job
 * settings, and the inventory that the step reads.
 *
 * The first-run steps keep their explicit requirements. The walk invents no inventory reset:
 * a stack that already holds an inventory stops FS-01 and FS-02 with a restart message.
 */
import { expect, type BrowserContext, type Page } from '@playwright/test';
import type { WalkEnvironment } from './env';
import { clearFaults, listFaults } from './mock-control';
import {
  refreshDevicesFromFleetStatus,
  refreshUsersFromFleetStatus,
  readSync,
  type SyncState,
} from './sync';
import { connectGoogle, signedInPage } from './session';
import { ensureDefaultSettings } from './job-settings';
import { openFleetStatus } from './fleet-status';

/** The inventory that a step reads before its own actions. */
export type InventoryPrecondition = 'ready' | 'unread-devices' | 'empty';

/** The message of a stack that already holds an inventory. */
const RESTART =
  'Restart the stack with npm exec -- nx run api-e2e:client-review-mock, then run the walk again.';

/** Answer whether a sync projection holds an observation. */
function holdsInventory(sync: SyncState | null): boolean {
  return !!sync?.observedAt;
}

/** Stop a first-run step on a stack that already holds an inventory. */
export async function requireEmptyInventory(page: Page): Promise<void> {
  const devices = await readSync(page, 'devices');
  const users = await readSync(page, 'users');
  if (holdsInventory(devices) || holdsInventory(users))
    throw new Error(`This stack already holds an inventory. ${RESTART}`);
}

/** Stop FS-02 on a stack that already read its device inventory. */
export async function requireUnreadDevices(page: Page): Promise<void> {
  const devices = await readSync(page, 'devices');
  if (holdsInventory(devices))
    throw new Error(
      `This stack already read the device inventory. FS-02 reads the first device refresh. ${RESTART}`,
    );
}

/** Refresh the entity whose inventory is missing, then answer the state it holds. */
async function ensureSync(
  page: Page,
  entity: 'devices' | 'users',
): Promise<void> {
  const sync = await readSync(page, entity);
  if (sync?.status === 'ready' && sync.observedAt) return;
  if (entity === 'users') await refreshUsersFromFleetStatus(page);
  else await refreshDevicesFromFleetStatus(page);
}

/**
 * Prepare one step: sign in, connect Google when the app has no connection, clear the fault
 * rules, restore the stored Job settings, and establish the inventory.
 */
export async function prepareStep(
  page: Page,
  context: BrowserContext,
  env: WalkEnvironment,
  inventory: InventoryPrecondition = 'ready',
): Promise<void> {
  await signedInPage(page, context, env);
  await connectGoogle(page, env);
  await clearFaults({ port: env.controlPort });
  expect(await listFaults({ port: env.controlPort })).toEqual([]);
  await ensureDefaultSettings(page);

  if (inventory === 'empty') {
    await requireEmptyInventory(page);
    return;
  }
  if (inventory === 'unread-devices') {
    await requireUnreadDevices(page);
    return;
  }
  await openFleetStatus(page);
  await ensureSync(page, 'users');
  await ensureSync(page, 'devices');
}
