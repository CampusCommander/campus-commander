import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import type { JobActivity, JobSummary } from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';

/**
 * The list row and the bell row of two faults of the OU access rehearsal. A refresh names the
 * organization units or the categories that it reads. A job whose only schedule is deleted stays on
 * the list and out of the bell. The server decides the second rule, so
 * `deployment/postgres/job-executions.integration.mjs` proves it, and this page shows both answers.
 */

/** Every time is relative to the run, because the bell reads again at its next expiry. */
const now = Date.now();
const at = (offset: number) => new Date(now + offset).toISOString();
const observedAt = at(0);
const started = -20 * 60_000;
const finished = started + 4_000;
const day = 24 * 60 * 60_000;
const person = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Maya Chen',
};

let sequence = 0;
const job = (overrides: Partial<JobSummary>): JobSummary => ({
  jobId: `0f1c2f0e-4c1e-4b8e-9a51-${String((sequence += 1)).padStart(12, '0')}`,
  displayId: 'UPD-021',
  revision: 1,
  action: 'update-device-annotations',
  status: 'accepted',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 3 },
  requestedBy: person,
  createdAt: at(started),
  startedAt: null,
  finishedAt: null,
  progress: {
    total: 3,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 3,
  },
  phase: null,
  exportSummary: null,
  importSummary: null,
  failure: null,
  cancelRequest: null,
  ...overrides,
});

const refresh = (overrides: Partial<JobSummary>, changed: number) =>
  job({
    action: 'refresh-inventory',
    status: 'completed',
    scope: { kind: 'all-devices', deviceCount: null },
    startedAt: at(started),
    finishedAt: at(finished),
    progress: {
      total: null,
      succeeded: changed,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: null,
    },
    ...overrides,
  });

const units = refresh(
  { displayId: 'REF-005', refreshOf: 'organization-units' },
  8,
);
const categories = refresh(
  {
    displayId: 'REF-006',
    entityType: 'user',
    refreshOf: 'custom-attribute-categories',
  },
  0,
);
/** Its only schedule was deleted before the first run, so nothing starts it. */
const unstarted = job({ displayId: 'UPD-021' });
/** Its start is on the way. */
const waits = job({ displayId: 'UPD-022' });
/** A Waiting row of the bell shows the scope. A Recent row shows a time in its place. */
const waiting = (summary: JobSummary, displayId: string) =>
  job({
    ...summary,
    displayId,
    status: 'accepted',
    startedAt: null,
    finishedAt: null,
  });

const activity = (waitingJobs: JobSummary[]): JobActivity => ({
  running: { count: 0, jobs: [] },
  waiting: { count: waitingJobs.length, jobs: waitingJobs },
  recent: {
    count: 2,
    jobs: [units, categories],
    nextExpiryAt: at(finished + day),
  },
  attention: false,
  seenAt: observedAt,
  observedAt,
});

async function openJobs(page: Page, waitingJobs: JobSummary[]) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installLiveStreams(page);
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
            id: person.id,
            displayName: person.displayName,
            permissionVersion: 1,
            permissions: [],
            grants: [{ action: 'jobs:read', scope: { kind: 'platform' } }],
            assetCoverage: [{ action: 'jobs:read', coverage: 'all' }],
            preferences: { theme: 'light', navigationCollapsed: false },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      });
    if (path === '/api/jobs/activity/seen')
      return route.fulfill({ json: { seenAt: observedAt } });
    if (path === '/api/jobs/activity')
      return route.fulfill({ json: activity(waitingJobs) });
    if (path === '/api/jobs')
      return route.fulfill({
        json: {
          jobs: [units, categories, waits, unstarted],
          matching: 4,
          nextCursor: null,
          observedAt,
        },
      });
    if (path === '/api/customer')
      return route.fulfill({ json: { customer: null } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/jobs');
  await expect(page.getByRole('cell', { name: /REF-005/ })).toBeVisible();
}

const listRow = (page: Page, displayId: string) =>
  page.getByRole('row', { name: new RegExp(displayId) });

async function openBell(page: Page) {
  await page.getByRole('button', { name: /^Activity:/ }).click();
  const panel = page.getByRole('dialog');
  await expect(panel).toBeVisible();
  return panel;
}

test('names the organization units and the categories that a refresh reads', async ({
  page,
}, testInfo) => {
  await openJobs(page, [
    waiting(units, 'REF-007'),
    waiting(categories, 'REF-008'),
  ]);

  const unitRow = listRow(page, 'REF-005');
  await expect(unitRow).toContainText('Organization units read');
  await expect(unitRow).toContainText('All organization units');
  await expect(unitRow).not.toContainText(/devices|\d+ organization/);
  const categoryRow = listRow(page, 'REF-006');
  await expect(categoryRow).toContainText('Custom attribute categories read');
  await expect(categoryRow).toContainText('All custom attribute categories');
  await expect(categoryRow).not.toContainText(/users|\d+ custom/);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: testInfo.outputPath('list.png') });

  const panel = await openBell(page);
  const line = (displayId: string) =>
    panel.getByRole('link', { name: new RegExp(displayId) });
  await expect(line('REF-005')).toContainText(
    'Completed · Organization units read',
  );
  await expect(line('REF-006')).toContainText(
    'Completed · Custom attribute categories read',
  );
  await expect(line('REF-007')).toContainText('All organization units');
  await expect(line('REF-008')).toContainText(
    'All custom attribute categories',
  );
  await expect(panel).not.toContainText(/devices|users/);
  await page.screenshot({ path: testInfo.outputPath('bell.png') });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test('keeps a job that nothing starts on the list and out of the bell', async ({
  page,
}) => {
  await openJobs(page, [waits]);
  await expect(listRow(page, 'UPD-021')).toContainText('Accepted');
  await expect(listRow(page, 'UPD-022')).toContainText('Accepted');

  const panel = await openBell(page);
  await expect(
    panel.getByRole('heading', { name: 'Waiting · 1' }),
  ).toBeVisible();
  await expect(panel.getByRole('link', { name: /UPD-022/ })).toContainText(
    'Accepted · Waiting for dispatch',
  );
  await expect(panel).not.toContainText('UPD-021');
});
