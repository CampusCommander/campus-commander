import { expect, test, type Page } from '@playwright/test';
import { devicePageSchema } from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';

/**
 * The session continuation in the browser (S1 design 3.4 item 8, 3.5, EC7 and EC16).
 *
 * The Devices grid read answers 409 `access-reloaded`, the client reloads the identity and
 * repeats the read once, and the grid shows the rows. A `access-changed` frame on the one stream
 * reloads the identity once and reopens the stream, so the page reads its rows again.
 */

const customerId = 'C0123456';
const observedAt = '2026-10-19T12:00:00.000Z';
const grants = [
  { action: 'devices:read', scope: { kind: 'district', customerId } },
  { action: 'devices:write', scope: { kind: 'district', customerId } },
  { action: 'devices:bulk-actions', scope: { kind: 'district', customerId } },
  { action: 'connection:diagnose', scope: { kind: 'district', customerId } },
];
const rows = Array.from({ length: 3 }, (_, index) => ({
  deviceId: `synthetic-device-${index + 1}`,
  serialNumber: `C0A1-000${index + 1}`,
  model: 'Lenovo 100e Gen 4',
  assetTag: `HS-040${index + 1}`,
  orgUnitPath: '/School A',
  lastContact: '2026-10-19T11:58:00Z',
  annotatedLocation: null,
  annotatedUser: null,
  notes: null,
  status: 'ACTIVE',
  battery: {
    status: 'reported',
    health: 'normal',
    capacityPercent: 91,
    reportedAt: '2026-10-19T11:00:00Z',
  },
  lastEntitySync: observedAt,
  stale: false,
}));

test.use({ viewport: { width: 1440, height: 900 } });

interface Options {
  /** The number of grid reads that answer 409 `access-reloaded` before the read succeeds. */
  reloads?: number;
}

/** The requests the page sent, by path. */
interface Sent {
  session: number;
  query: number;
  byIds: number;
  sync: number;
}

/** The answers that the test changes while the page runs. */
interface Answers {
  rows: (typeof rows)[number][];
  permissionVersion: number;
}

/**
 * Sign in on a mocked API, then open the Devices page. The grid read answers 409
 * `access-reloaded` for the first `reloads` calls, and the identity read answers the session.
 * The returned `answers` lets a test replace the rows and the version of the restored session.
 */
async function openDevices(
  page: Page,
  options: Options = {},
): Promise<{ sent: Sent; answers: Answers }> {
  const sent: Sent = { session: 0, query: 0, byIds: 0, sync: 0 };
  const answers: Answers = { rows: [...rows], permissionVersion: 1 };
  let reloads = options.reloads ?? 0;
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/auth/session') sent.session += 1;
    if (path === '/api/devices/query') sent.query += 1;
    if (path === '/api/devices/by-ids') sent.byIds += 1;
    if (path === '/api/devices/sync') sent.sync += 1;
  });
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/application')
      return route.fulfill({
        json: {
          phase: 3,
          authenticationConfigured: true,
          version: 'development',
          build: 'client-review',
        },
      });
    if (path === '/api/auth/session')
      return route.fulfill({
        json: {
          identity: {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            displayName: 'District operator',
            permissionVersion: answers.permissionVersion,
            permissions: [],
            grants,
            assetCoverage: [{ action: 'devices:read', coverage: 'all' }],
            scopeRevision: 1,
            preferences: { theme: 'light', navigationCollapsed: false },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      });
    if (path === '/api/devices/selection')
      return route.fulfill({
        json: {
          selection: {
            terms: [],
            groups: [],
            added: rows.length,
            excluded: 0,
            selectedCount: rows.length,
            expiredAt: null,
          },
        },
      });
    if (path === '/api/devices/sync')
      return route.fulfill({
        json: {
          sync: {
            customerId,
            generation: 1,
            status: 'ready',
            observedAt,
            deviceCount: rows.length,
            failure: null,
            telemetryFailure: null,
            startedAt: null,
            checkedAt: null,
            stale: false,
          },
        },
      });
    if (path === '/api/devices/query') {
      if (reloads > 0) {
        reloads -= 1;
        return route.fulfill({
          status: 409,
          json: { reason: 'access-reloaded' },
        });
      }
      return route.fulfill({
        json: {
          page: devicePageSchema.parse({
            rows: answers.rows,
            matching: answers.rows.length,
            total: answers.rows.length,
            observedAt,
            refreshJobId: null,
          }),
        },
      });
    }
    if (path === '/api/devices/by-ids')
      return route.fulfill({ json: { rows: answers.rows } });
    if (path === '/api/devices/freshness')
      return route.fulfill({
        json: { freshness: { stale: 0, refreshing: false } },
      });
    if (path === '/api/devices/org-units')
      return route.fulfill({ json: { orgUnits: [] } });
    if (path === '/api/devices/updates/access')
      return route.fulfill({
        json: {
          state: 'granted',
          scope:
            'https://www.googleapis.com/auth/admin.directory.device.chromeos',
          failure: null,
          checkedAt: '2026-10-19T12:00:00.000Z',
        },
      });
    if (path === '/api/customer')
      return route.fulfill({ json: { customer: null } });
    if (path === '/api/google-connection')
      return route.fulfill({ json: { connection: null } });
    if (path === '/api/google-connection/health')
      return route.fulfill({ json: { health: null } });
    if (path === '/api/auth/preferences')
      return route.fulfill({ json: route.request().postDataJSON() });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/devices');
  await expect(
    page.getByRole('heading', { name: 'Devices', exact: true }),
  ).toBeVisible();
  return { sent, answers };
}

test('repeats the grid read once after the access reload', async ({ page }) => {
  await installLiveStreams(page);
  const { sent } = await openDevices(page, { reloads: 1 });
  // The repeat carries the read, so the grid shows the rows.
  await expect(
    page.getByRole('gridcell', { name: 'C0A1-0001', exact: true }),
  ).toBeVisible();
  expect(sent.query).toBeGreaterThanOrEqual(2);
  expect(sent.session).toBeGreaterThanOrEqual(2);
  // No refusal reaches the page: the repeat answered the read, and the grid holds no error text.
  await expect(page.getByText('access-reloaded')).toHaveCount(0);
  await expect(page.getByText('The record changed')).toHaveCount(0);
});

test('reloads the identity, the rows, and the stream for the frame', async ({
  page,
}) => {
  const streams = await installLiveStreams(page);
  const { sent, answers } = await openDevices(page);
  await expect(
    page.getByRole('gridcell', { name: 'C0A1-0001', exact: true }),
  ).toBeVisible();
  await streams.waitForOpen('/api/events');
  const sessionBefore = sent.session;
  const syncBefore = sent.sync;
  const queryBefore = sent.query;
  const streamsBefore = await streams.constructedCount('/api/events');

  // The restored access answers another version and the rows that it permits.
  answers.permissionVersion = 2;
  answers.rows = [{ ...rows[0]!, serialNumber: 'C0A1-9001' }];

  await streams.send('/api/events', 'access-changed', {
    type: 'access-changed',
  });
  await streams.close('/api/events');

  // One identity read, one new connection, and the status read of the replaced open.
  await expect
    .poll(() => streams.constructedCount('/api/events'))
    .toBe(streamsBefore + 1);
  await expect.poll(() => sent.session).toBe(sessionBefore + 1);
  await expect.poll(() => sent.sync).toBeGreaterThan(syncBefore);
  // The page reloads the grid rows through the path that a completed full sync uses (N10),
  // because the new access changed the rows, not the sync status.
  await expect.poll(() => sent.query).toBeGreaterThan(queryBefore);
  await expect(
    page.getByRole('gridcell', { name: 'C0A1-9001', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('gridcell', { name: 'C0A1-0001', exact: true }),
  ).toHaveCount(0);
});
