/**
 * The live row steps of the review walk: LR-01 and LR-02.
 *
 * A live row leaves the grid during a refresh, without a reload. The step removes one entity in
 * the mock, refreshes on the grid page, and checks the row, the in-district count, the network
 * request, the page marker, and the restore. The Fleet Status counts are FS-12.
 */
import { expect, test, type Page, type Request } from '@playwright/test';
import { environment, type WalkEnvironment } from './lib/env';
import { openByNavigation, signedInPage } from './lib/session';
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
    (window as { __walkNavs?: number }).__walkNavs = performance.getEntriesByType('navigation').length;
  });

  const requests: { at: number; path: string }[] = [];
  const listener = (request: Request) => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (new RegExp(`/api/${entity}/(by-ids|query)$`).test(path))
      requests.push({ at: Date.now(), path });
  };
  page.on('request', listener);
  try {
    await removeEntity({ port: env.controlPort }, id);
    const mark = await syncMark(page, entity);
    const started = Date.now();
    await refresh(page, entity);
    const sync = await waitForSync(page, entity, mark);
    expect(sync.status).toBe('ready');
    const during = requests.filter((request) => request.at >= started);
    expect(during.length).toBeGreaterThan(0);

    await expect
      .poll(async () => identityRows(page, entity, identity), { timeout: 120_000 })
      .toBe(0);
    await shot(page, stepId, 'row-left');
    await expect
      .poll(async () => (await statusCounts(page, entity)).district, {
        timeout: 120_000,
      })
      .toBe(before.district - 1);
    const marker = await page.evaluate(() => ({
      marker: (window as { __walkMarker?: number }).__walkMarker,
      navsBefore: (window as { __walkNavs?: number }).__walkNavs,
      navsAfter: performance.getEntriesByType('navigation').length,
    }));
    expect(marker.marker).toBe(1);
    expect(marker.navsAfter).toBe(marker.navsBefore);

    await restoreEntity({ port: env.controlPort });
    const restoreMark = await syncMark(page, entity);
    await refresh(page, entity);
    const restored = await waitForSync(page, entity, restoreMark);
    expect(restored.status).toBe('ready');
    await expect
      .poll(async () => identityRows(page, entity, identity), { timeout: 120_000 })
      .toBe(1);
    await expect
      .poll(async () => (await statusCounts(page, entity)).district, {
        timeout: 120_000,
      })
      .toBe(before.district);
    await shot(page, stepId, 'row-returned');
  } finally {
    page.off('request', listener);
    await restoreEntity({ port: env.controlPort }).catch(() => undefined);
  }
  expect(await listFaults({ port: env.controlPort })).toEqual([]);
}

test.describe('Live rows walk', () => {
  test('LR-01 a removed device leaves the grid without a reload', async ({
    page,
    context,
  }) => {
    test.setTimeout(900_000);
    const env = environment();
    await signedInPage(page, context, env);
    await liveRows(page, env, 'devices', 'LR-01');
  });

  test('LR-02 a removed user leaves the grid without a reload', async ({
    page,
    context,
  }) => {
    test.setTimeout(900_000);
    const env = environment();
    await signedInPage(page, context, env);
    await liveRows(page, env, 'users', 'LR-02');
  });
});