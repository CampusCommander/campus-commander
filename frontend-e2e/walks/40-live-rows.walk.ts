/**
 * The live row steps of the review walk: LR-01 and LR-02.
 *
 * EK-Q1 recorded that the grid reads rows about 0.2 s after the sync ends. No approved workflow
 * asks for a row read during the sync, so these steps do not require one. A step removes one
 * entity, refreshes on the grid page, and bounds the row removal and the count change to 10 s
 * after the terminal sync observation. It checks that no reload happened, restores the entity,
 * and checks the restored row and count. The Fleet Status counts are FS-12.
 */
import { expect, test, type Page } from '@playwright/test';
import { environment, type WalkEnvironment } from './lib/env';
import { openByNavigation } from './lib/session';
import { syncMark, waitForSync } from './lib/sync';
import {
  backToGrid,
  cellText,
  identityColumn,
  identityRows,
  openDetails,
  statusCounts,
  waitForRows,
  type Entity,
} from './lib/grid';
import { listFaults, removeEntity, restoreEntity } from './lib/mock-control';
import { prepareStep } from './lib/preconditions';
import { runStep } from './lib/cleanup';
import { shot } from './lib/shots';

/** Refresh one grid with its toolbar menu. */
async function refresh(page: Page, entity: Entity): Promise<void> {
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page
    .getByRole('menuitem', {
      name: entity === 'devices' ? 'Refresh Devices' : 'Refresh Users',
    })
    .click();
}

/** Run the live row procedure of one entity. */
async function liveRows(
  page: Page,
  env: WalkEnvironment,
  entity: Entity,
  stepId: string,
): Promise<void> {
  await openByNavigation(page, entity === 'devices' ? 'Devices' : 'Users');
  await waitForRows(page, entity);
  const identity = await cellText(page, entity, 0, identityColumn(entity));
  if (!identity)
    throw new Error(`The ${entity} grid holds no identity in its first row.`);
  await openDetails(page, entity, 0);
  const id = new URL(page.url()).pathname.split('/').pop() ?? '';
  expect(id.length).toBeGreaterThan(0);
  await backToGrid(page, entity);
  await waitForRows(page, entity);

  const before = await statusCounts(page, entity);
  expect(await identityRows(page, entity, identity)).toBe(1);
  await page.evaluate(() => {
    (window as { __walkMarker?: number }).__walkMarker = 1;
    (window as { __walkNavs?: number }).__walkNavs =
      performance.getEntriesByType('navigation').length;
  });

  let restored = true;

  /** Put the entity back and let the grid show the row again. */
  const restoreInventory = async (): Promise<void> => {
    await restoreEntity({ port: env.controlPort });
    const mark = await syncMark(page, entity);
    await refresh(page, entity);
    const sync = await waitForSync(page, entity, mark);
    expect(sync.status).toBe('ready');
    await expect
      .poll(async () => identityRows(page, entity, identity), {
        timeout: 120_000,
      })
      .toBe(1);
    await expect
      .poll(async () => (await statusCounts(page, entity)).district, {
        timeout: 120_000,
      })
      .toBe(before.district);
    restored = true;
  };

  await runStep(async () => {
    await removeEntity({ port: env.controlPort }, id);
    restored = false;
    const mark = await syncMark(page, entity);
    const startedAt = Date.now();
    await refresh(page, entity);
    const sync = await waitForSync(page, entity, mark);
    expect(sync.status).toBe('ready');
    const syncEndedAt = Date.now();
    expect(syncEndedAt).toBeGreaterThanOrEqual(startedAt);
    const markTime = mark.checkedAt ? Date.parse(mark.checkedAt) : 0;
    const observedTime = Date.parse(sync.checkedAt ?? '');
    expect(Number.isFinite(observedTime)).toBe(true);
    expect(observedTime).toBeGreaterThan(markTime);

    await expect
      .poll(async () => identityRows(page, entity, identity), {
        timeout: 10_000,
      })
      .toBe(0);
    const rowLeftAt = Date.now();
    expect(
      rowLeftAt - syncEndedAt,
      `The removed ${entity} row stayed longer than 10 s after the terminal sync observation.`,
    ).toBeLessThanOrEqual(10_000);
    await shot(page, stepId, 'row-left');
    await expect
      .poll(async () => (await statusCounts(page, entity)).district, {
        timeout: 10_000,
      })
      .toBe(before.district - 1);
    const countChangedAt = Date.now();
    expect(
      countChangedAt - syncEndedAt,
      `The ${entity} district count changed later than 10 s after the terminal sync observation.`,
    ).toBeLessThanOrEqual(10_000);
    const marker = await page.evaluate(() => ({
      marker: (window as { __walkMarker?: number }).__walkMarker,
      navsBefore: (window as { __walkNavs?: number }).__walkNavs,
      navsAfter: performance.getEntriesByType('navigation').length,
    }));
    expect(marker.marker).toBe(1);
    expect(marker.navsAfter).toBe(marker.navsBefore);

    await restoreInventory();
    const after = await page.evaluate(() => ({
      marker: (window as { __walkMarker?: number }).__walkMarker,
      navsBefore: (window as { __walkNavs?: number }).__walkNavs,
      navsAfter: performance.getEntriesByType('navigation').length,
    }));
    expect(after.marker).toBe(1);
    expect(after.navsAfter).toBe(after.navsBefore);
    await shot(page, stepId, 'row-returned');
  }, [
    [
      'entity',
      async () => {
        if (!restored) await restoreEntity({ port: env.controlPort });
      },
    ],
    [
      'inventory',
      async () => {
        if (!restored) await restoreInventory();
      },
    ],
    [
      'fault list',
      async () => {
        expect(await listFaults({ port: env.controlPort })).toEqual([]);
      },
    ],
  ]);
}

test.describe('Live rows walk', () => {
  test('LR-01 a removed device leaves the grid without a reload', async ({
    page,
    context,
  }) => {
    const env = environment();
    await prepareStep(page, context, env);
    await liveRows(page, env, 'devices', 'LR-01');
  });

  test('LR-02 a removed user leaves the grid without a reload', async ({
    page,
    context,
  }) => {
    const env = environment();
    await prepareStep(page, context, env);
    await liveRows(page, env, 'users', 'LR-02');
  });
});
