import AxeBuilder from '@axe-core/playwright';
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import {
  GOOGLE_HEALTH_CAPABILITY_IDS,
  jobSettingsReceiptSchema,
  jobSettingsStateSchema,
  jobSettingsWriteSchema,
  type JobSettingsReceipt,
  type JobSettingsState,
} from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';

const customerId = 'C0123456';
const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
/** The scenario instant of the stored design: Monday, November 30, 2026, 10:42:15 AM Eastern. */
const frozenNow = '2026-11-30T15:42:15.000Z';
const savedAt = '2026-11-30T15:42:15.000Z';

type Grant = {
  action: string;
  scope: { kind: 'district'; customerId: string } | { kind: 'platform' };
};

/** The Platform Admin persona of frames 01 to 04: every shell entry and both job settings grants. */
const grants: Grant[] = [
  { action: 'devices:read', scope: { kind: 'district', customerId } },
  { action: 'users:read', scope: { kind: 'district', customerId } },
  { action: 'jobs:read', scope: { kind: 'district', customerId } },
  { action: 'connection:read', scope: { kind: 'platform' } },
  { action: 'connection:diagnose', scope: { kind: 'district', customerId } },
  { action: 'customer:read', scope: { kind: 'platform' } },
  { action: 'schools:read', scope: { kind: 'district', customerId } },
  { action: 'platform-users:read', scope: { kind: 'platform' } },
  { action: 'job-settings:read', scope: { kind: 'district', customerId } },
  { action: 'job-settings:manage', scope: { kind: 'district', customerId } },
];
/** The review recipient of frame 05: the read grant without the manage grant. */
const readerGrants: Grant[] = grants.filter(
  (grant) => grant.action !== 'job-settings:manage',
);

/** The fresh installation of frame 01: no revision, so the installer value and the defaults apply. */
const fresh = (): JobSettingsState =>
  jobSettingsStateSchema.parse({
    customerId,
    revision: 0,
    lastRequestId: null,
    settings: null,
    effective: {
      batchConcurrency: 4,
      jobBatchSize: 500,
      googleBatchLimit: 250,
      quotaTimeLimitSeconds: 900,
      quotaMaxWaitSeconds: 60,
    },
    installerBatchConcurrency: 4,
    lastChange: null,
  });

/** The state of frames 04 and 05: the save of frame 02, at revision 1. */
const saved = (): JobSettingsState =>
  jobSettingsStateSchema.parse({
    customerId,
    revision: 1,
    lastRequestId: '11111111-1111-4111-8111-111111111111',
    settings: {
      batchConcurrency: 8,
      jobBatchSize: 500,
      googleBatchLimit: 250,
      quotaTimeLimitSeconds: 1200,
      quotaMaxWaitSeconds: 60,
    },
    effective: {
      batchConcurrency: 8,
      jobBatchSize: 500,
      googleBatchLimit: 250,
      quotaTimeLimitSeconds: 1200,
      quotaMaxWaitSeconds: 60,
    },
    installerBatchConcurrency: 4,
    lastChange: {
      actorId: principal,
      actorDisplayName: 'Review administrator',
      savedAt,
    },
  });

type SaveBody = ReturnType<typeof jobSettingsWriteSchema.parse>;
type Answer = { status: number; json: unknown };

interface Control {
  state: JobSettingsState | null;
  readStatus: number;
  /** The grants of the signed-in person. A reload reads this field again. */
  grants: Grant[];
  /** The answer of a save. The default accepts the body and advances the revision. */
  save: (body: SaveBody) => Answer;
  /** The answer of a receipt read. The default reports no receipt. */
  receipt: (requestId: string) => Answer;
  /** Holds the save answer while a test inspects the frozen draft. */
  hold?: Promise<void>;
  /** Sends an empty 200 body for the settings read, as Nest does for a nil answer. */
  emptyRead: boolean;
  /** The schedule list answer of the Sync schedules tab. */
  scheduleList: 'ready' | 'connection-required';
  scheduleReads: number;
  writes: SaveBody[];
  receiptReads: string[];
  reads: number;
}

const receiptOf = (body: SaveBody): JobSettingsReceipt =>
  jobSettingsReceiptSchema.parse({
    requestId: body.requestId,
    customerId: body.customerId,
    revision: body.expectedRevision + 1,
    settings: body.settings,
    savedAt,
  });

const advanced = (body: SaveBody, installer = 4): JobSettingsState =>
  jobSettingsStateSchema.parse({
    customerId: body.customerId,
    revision: body.expectedRevision + 1,
    lastRequestId: body.requestId,
    settings: body.settings,
    effective: {
      ...body.settings,
      batchConcurrency: body.settings.batchConcurrency ?? installer,
    },
    installerBatchConcurrency: installer,
    lastChange: {
      actorId: principal,
      actorDisplayName: 'Review administrator',
      savedAt,
    },
  });

interface Options {
  grants?: Grant[];
  state?: JobSettingsState | null;
  readStatus?: number;
  /** Sends an empty 200 body for the settings read, as Nest does for a nil answer. */
  emptyRead?: boolean;
  /** The schedule list answer of the Sync schedules tab. */
  scheduleList?: 'ready' | 'connection-required';
  theme?: 'light' | 'dark';
  person?: string;
  /** The body of the fleet status answer, so the shell draws a filled navigation. */
  build?: string;
}

async function signIn(page: Page, options: Options = {}): Promise<Control> {
  await page.clock.setFixedTime(new Date(frozenNow));
  await installLiveStreams(page);
  const control: Control = {
    state: options.state === undefined ? fresh() : options.state,
    readStatus: options.readStatus ?? 200,
    grants: options.grants ?? grants,
    emptyRead: options.emptyRead ?? false,
    scheduleList: options.scheduleList ?? 'ready',
    scheduleReads: 0,
    save: (body) => {
      const receipt = receiptOf(body);
      control.state = advanced(body);
      return { status: 200, json: receipt };
    },
    receipt: () => ({ status: 404, json: { reason: 'receipt-not-found' } }),
    writes: [],
    receiptReads: [],
    reads: 0,
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/application')
      return route.fulfill({
        json: {
          phase: 3,
          authenticationConfigured: true,
          version: 'development',
          build: options.build ?? 'client-review',
        },
      });
    if (path === '/api/auth/session')
      return route.fulfill({
        json: {
          identity: {
            id: principal,
            displayName: options.person ?? 'Review administrator',
            permissionVersion: 1,
            permissions: ['diagnostics:read'],
            grants: control.grants,
            assetCoverage: control.grants
              .filter((grant) =>
                [
                  'devices:read',
                  'users:read',
                  'jobs:read',
                  'jobs:manage',
                ].includes(grant.action),
              )
              .map((grant) => ({
                action: grant.action,
                coverage: 'all' as const,
              })),
            preferences: {
              theme: options.theme ?? 'light',
              navigationCollapsed: false,
            },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        },
      });
    if (path === '/api/auth/preferences')
      return route.fulfill({ json: request.postDataJSON() });
    if (path === '/api/job-settings' && request.method() === 'GET') {
      control.reads += 1;
      if (control.readStatus !== 200)
        return route.fulfill({
          status: control.readStatus,
          json: { reason: 'job-settings-store-unavailable' },
        });
      if (control.emptyRead) return route.fulfill({ status: 200, body: '' });
      return route.fulfill({ json: control.state });
    }
    if (path === '/api/job-schedules' && request.method() === 'GET') {
      control.scheduleReads += 1;
      if (control.scheduleList === 'connection-required')
        return route.fulfill({
          status: 503,
          json: { reason: 'connection-required' },
        });
      return route.fulfill({
        json: {
          schedules: [],
          matching: 0,
          nextCursor: null,
          observedAt: savedAt,
        },
      });
    }
    if (path === '/api/job-settings' && request.method() === 'POST') {
      const body = jobSettingsWriteSchema.parse(request.postDataJSON());
      control.writes.push(body);
      if (control.hold) await control.hold;
      const answer = control.save(body);
      return route.fulfill(answer);
    }
    if (path.startsWith('/api/job-settings/receipts/')) {
      const requestId = path.split('/').pop() ?? '';
      control.receiptReads.push(requestId);
      return route.fulfill(control.receipt(requestId));
    }
    if (path === '/api/customer')
      return route.fulfill({
        json: {
          customer: {
            customerId,
            primaryDomain: 'example.org',
            settings: { displayName: 'example.org' },
            revision: 1,
            lastRequestId: null,
            onboarding: {
              customerConfirmedAt: savedAt,
              settingsConfirmedAt: null,
              lastGoogleObservationAt: savedAt,
            },
          },
        },
      });
    if (path === '/api/google-connection')
      return route.fulfill({
        json: {
          connection: {
            customerId,
            generation: 1,
            observation: {
              customerId,
              primaryDomain: 'example.org',
              domains: [
                {
                  name: 'example.org',
                  primary: true,
                  verified: true,
                  aliases: [],
                },
              ],
            },
            observedAt: savedAt,
            confirmedAt: savedAt,
            clientId: '100000000000000000001',
            subject: 'admin@example.org',
          },
        },
      });
    if (path === '/api/google-connection/health')
      return route.fulfill({
        json: {
          health: {
            connectionState: 'active',
            customerId,
            generation: 1,
            observedAt: savedAt,
            backgroundFailure: null,
            check: null,
            capabilities: GOOGLE_HEALTH_CAPABILITY_IDS.map((capability) => ({
              capability,
              scopeVerified: true,
              failure: null,
              checkedAt: '2026-11-29T14:00:00.000Z',
              lastSucceededAt: '2026-11-29T14:00:00.000Z',
              correlationId: null,
            })),
          },
        },
      });
    if (path === '/api/diagnostics')
      return route.fulfill({
        json: { status: 'ready', observedAt: savedAt, checks: [] },
      });
    if (path === '/api/jobs/activity')
      return route.fulfill({ json: { summary: null } });
    return route.fulfill({ status: 404, json: {} });
  });
  return control;
}

/** The evidence directory of the run, so a later step can read every image by path. */
function shotPath(testInfo: TestInfo, name: string): string {
  const root = process.env['JOB_SETTINGS_SHOTS'];
  return root ? `${root}/${name}.png` : testInfo.outputPath(`${name}.png`);
}

async function shot(page: Page, testInfo: TestInfo, name: string) {
  await page.evaluate(() => document.fonts.ready);
  // A focus move scrolls the page; a fixed skip link then paints over the stitched capture.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: shotPath(testInfo, name), fullPage: true });
}

async function axe(page: Page) {
  // The Material ripple of a focused filled button paints its overlay while it animates.
  await page.waitForTimeout(500);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations).toEqual([]);
}

const field = (page: Page, key: string): Locator =>
  page.locator(`input#${key}`);

async function open(page: Page) {
  await page.goto('/job-settings');
  await expect(
    page.getByRole('heading', { name: 'Job settings', exact: true }),
  ).toBeVisible();
  await expect(page.locator('#settings-status')).toContainText(
    'No saved changes. The installer value and the defaults apply.',
  );
}

test.use({
  viewport: { width: 1440, height: 900 },
  timezoneId: 'America/New_York',
});

test('draws frame 01, the fresh installation, and places the navigation entry', async ({
  page,
}, testInfo) => {
  await signIn(page);
  await open(page);

  // Expected differences from frame 01: the Fleet Status entry, and Use installer value.
  await expect(field(page, 'batchConcurrency')).toHaveValue('4');
  await expect(field(page, 'jobBatchSize')).toHaveValue('500');
  await expect(field(page, 'googleBatchLimit')).toHaveValue('250');
  await expect(field(page, 'quotaTimeLimitSeconds')).toHaveValue('15');
  await expect(field(page, 'quotaMaxWaitSeconds')).toHaveValue('60');
  await expect(page.locator('#batchConcurrency-hint')).toHaveText(
    '1 to 64 · Default 4, set by the installer',
  );
  await expect(page.locator('#jobBatchSize-hint')).toHaveText(
    '1 to 1,000 · Default 500',
  );
  await expect(page.locator('#googleBatchLimit-hint')).toHaveText(
    '1 to 250 · Default 250',
  );
  await expect(page.locator('#quotaTimeLimitSeconds-hint')).toHaveText(
    '1 to 60 · Default 15',
  );
  await expect(page.locator('#quotaMaxWaitSeconds-hint')).toHaveText(
    '1 to 300 · Default 60',
  );
  await expect(
    page.getByRole('button', { name: 'Save job settings' }),
  ).toBeDisabled();
  await expect(
    page.getByRole('button', { name: 'Discard edits' }),
  ).toBeDisabled();
  await expect(
    page.getByRole('button', { name: 'Use installer value', exact: true }),
  ).toBeDisabled();
  await expect(page.locator('.save-state')).toHaveText('');
  // R8: every unit suffix takes the approved secondary text color.
  const unitColors = await page
    .locator('.settings-content .unit')
    .evaluateAll((spans) => spans.map((span) => getComputedStyle(span).color));
  expect(unitColors).toEqual([
    'rgb(95, 99, 104)',
    'rgb(95, 99, 104)',
    'rgb(95, 99, 104)',
    'rgb(95, 99, 104)',
    'rgb(95, 99, 104)',
  ]);
  // The navigation order of the shell, with the Fleet Status entry of card FS1c.
  const labels = await page
    .locator('nav a[aria-label]')
    .evaluateAll((links) =>
      links.map((link) => link.getAttribute('aria-label')),
    );
  expect(labels).toEqual([
    'Devices',
    'Users',
    'Fleet Status',
    'Jobs',
    'Google connection',
    'Customer settings',
    'Job settings',
    'Your account',
    'Diagnostics',
    'Schools',
    'Platform access',
    'Platform invitations',
    'Roles',
    'OrgUnit collections',
    'Access assignments',
  ]);
  expect(labels.indexOf('Job settings')).toBe(
    labels.indexOf('Customer settings') + 1,
  );
  await expect(page.locator('nav a.active')).toHaveAttribute(
    'aria-label',
    'Job settings',
  );
  await expect(page.locator('.header-title')).toHaveText('Job settings');
  await expect(
    page.getByRole('link', { name: 'Job settings help' }),
  ).toHaveAttribute('href', '/account#application-help');
  await expect(
    page.locator('footer a', { hasText: 'Services ready' }),
  ).toBeVisible();
  await expect(
    page.locator('footer a', { hasText: 'Google results are out of date' }),
  ).toBeVisible();
  await shot(page, testInfo, '01-defaults');
  await axe(page);
});

test('draws frame 02 with the two edits and their end hints', async ({
  page,
}, testInfo) => {
  const control = await signIn(page);
  await open(page);
  await field(page, 'batchConcurrency').fill('8');
  await field(page, 'quotaTimeLimitSeconds').fill('20');
  await expect(page.locator('.save-state')).toHaveText('2 unsaved changes');
  await expect(page.locator('#batchConcurrency-end')).toHaveText(
    'Changed from 4. Applies when you save. Running batches continue.',
  );
  await expect(page.locator('#quotaTimeLimitSeconds-end')).toHaveText(
    'Changed from 15. Applies to batches that start after you save.',
  );
  await expect(page.locator('.is-changed')).toHaveCount(2);
  await expect(
    page.getByRole('button', { name: 'Save job settings' }),
  ).toBeEnabled();
  await expect(
    page.getByRole('button', { name: 'Use installer value', exact: true }),
  ).toBeEnabled();
  await shot(page, testInfo, '02-edited');

  // Acceptance 3: the body of the save of frame 02, with the three unedited values.
  await page.getByRole('button', { name: 'Save job settings' }).click();
  await expect(
    page.getByRole('heading', { name: 'Save confirmed' }),
  ).toBeFocused();
  expect(control.writes).toHaveLength(1);
  expect(control.writes[0].expectedRevision).toBe(0);
  expect(control.writes[0].settings).toEqual({
    batchConcurrency: 8,
    jobBatchSize: 500,
    googleBatchLimit: 250,
    quotaTimeLimitSeconds: 1200,
    quotaMaxWaitSeconds: 60,
  });
});

test('draws frame 03 with two field errors and no save', async ({
  page,
}, testInfo) => {
  const control = await signIn(page);
  await open(page);
  await field(page, 'jobBatchSize').fill('1500');
  await field(page, 'googleBatchLimit').fill('300');
  await expect(page.locator('#jobBatchSize-error')).toHaveText(
    'Enter 1 to 1,000.',
  );
  await expect(page.locator('#googleBatchLimit-error')).toHaveText(
    'Enter 1 to 250.',
  );
  await expect(page.locator('#jobBatchSize-hint')).toHaveCount(0);
  await expect(field(page, 'jobBatchSize')).toHaveAttribute(
    'aria-invalid',
    'true',
  );
  await expect(field(page, 'jobBatchSize')).toHaveAttribute(
    'aria-describedby',
    'jobBatchSize-error',
  );
  await expect(page.locator('.save-state')).toHaveText('2 fields have errors');
  await expect(page.locator('.save-state')).toHaveClass(/error/);
  await expect(page.locator('.is-changed')).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Save job settings' }),
  ).toBeDisabled();
  await shot(page, testInfo, '03-invalid');
  await axe(page);
  expect(control.writes).toHaveLength(0);
});

test('draws frame 04 after the save of frame 02', async ({
  page,
}, testInfo) => {
  await signIn(page);
  await open(page);
  await field(page, 'batchConcurrency').fill('8');
  await field(page, 'quotaTimeLimitSeconds').fill('20');
  await page.getByRole('button', { name: 'Save job settings' }).click();
  await expect(
    page.getByRole('heading', { name: 'Save confirmed' }),
  ).toBeFocused();
  await expect(page.locator('#settings-status')).toHaveText(
    'Last changed by Review administrator · Nov 30, 2026, 10:42:15 AM',
  );
  const items = page.locator('.saved-changes li');
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toHaveText(
    'Parallel batches: 8 batches. Applies now. Running batches continue.',
  );
  await expect(items.nth(1)).toHaveText(
    'Quota wait limit: 20 minutes. Applies to batches that start after this save.',
  );
  await expect(page.locator('.save-state')).toHaveText('');
  await expect(
    page.getByRole('button', { name: 'Save job settings' }),
  ).toBeDisabled();
  await shot(page, testInfo, '04-saved');
  // The section closes at the next edit.
  await field(page, 'quotaMaxWaitSeconds').fill('90');
  await expect(
    page.getByRole('heading', { name: 'Save confirmed' }),
  ).toHaveCount(0);
});

test('draws frame 05 to a person who reads but does not manage', async ({
  page,
}, testInfo) => {
  await signIn(page, {
    grants: readerGrants,
    state: saved(),
    person: 'Review recipient',
  });
  await page.goto('/job-settings');
  await expect(
    page.getByRole('heading', { name: 'Job settings', exact: true }),
  ).toBeVisible();
  await expect(page.locator('#settings-status')).toContainText(
    'Last changed by Review administrator',
  );
  await expect(
    page.getByText(
      'You can view these settings. Ask your administrator for permission to edit them.',
    ),
  ).toBeVisible();
  await expect(page.locator('input')).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Use installer value', exact: true }),
  ).toHaveCount(0);
  await expect(page.locator('.actions')).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Save job settings' }),
  ).toHaveCount(0);
  await expect(page.locator('dl')).toHaveCount(3);
  const values = await page
    .locator('dd.value')
    .evaluateAll((cells) => cells.map((cell) => cell.textContent?.trim()));
  expect(values).toEqual([
    '8 batches',
    '500 items',
    '250 items',
    '20 minutes',
    '60 seconds',
  ]);
  await shot(page, testInfo, '05-read-only');
  await axe(page);
});

test('captures the dark theme of frame 01', async ({ page }, testInfo) => {
  await signIn(page, { theme: 'dark' });
  await open(page);
  const unitColors = await page
    .locator('.settings-content .unit')
    .evaluateAll((spans) => spans.map((span) => getComputedStyle(span).color));
  expect(unitColors).toEqual([
    'rgb(154, 160, 166)',
    'rgb(154, 160, 166)',
    'rgb(154, 160, 166)',
    'rgb(154, 160, 166)',
    'rgb(154, 160, 166)',
  ]);
  await shot(page, testInfo, '01-defaults-dark');
});

test('hides the entry and routes a person without job-settings:read to the account page', async ({
  page,
}) => {
  await signIn(page, {
    grants: grants.filter(
      (grant) =>
        grant.action !== 'job-settings:read' &&
        grant.action !== 'job-settings:manage',
    ),
  });
  await page.goto('/account');
  await expect(
    page.getByRole('heading', { name: 'Your account' }),
  ).toBeVisible();
  await expect(page.locator('nav a[aria-label="Job settings"]')).toHaveCount(0);
  await page.goto('/job-settings');
  await expect(page).toHaveURL(/\/account$/);
});

test('saves the installer value as null and keeps a saved null', async ({
  page,
}) => {
  const control = await signIn(page, { state: saved() });
  await page.goto('/job-settings');
  await expect(field(page, 'batchConcurrency')).toHaveValue('8');
  await field(page, 'quotaMaxWaitSeconds').fill('90');
  await page.getByRole('button', { name: 'Use installer value' }).click();
  await expect(
    page.getByRole('button', { name: 'Use installer value' }),
  ).toBeDisabled();
  await expect(field(page, 'batchConcurrency')).toBeFocused();
  await expect(field(page, 'batchConcurrency')).toHaveValue('4');
  await page.getByRole('button', { name: 'Save job settings' }).click();
  await expect(
    page.getByRole('heading', { name: 'Save confirmed' }),
  ).toBeVisible();
  expect(control.writes).toHaveLength(1);
  expect(control.writes[0].settings.batchConcurrency).toBeNull();
  expect(control.writes[0].settings.quotaMaxWaitSeconds).toBe(90);
  expect(control.writes[0].expectedRevision).toBe(1);
  // An installer mode item shows the installer value.
  await expect(page.locator('.saved-changes li')).toHaveText([
    'Parallel batches: 4 batches. Applies now. Running batches continue.',
    'Longest single wait: 90 seconds. Applies to batches that start after this save.',
  ]);

  // A saved null stays null when the person changes another field.
  await field(page, 'jobBatchSize').fill('400');
  await expect(
    page.getByRole('button', { name: 'Use installer value' }),
  ).toBeDisabled();
  await page.getByRole('button', { name: 'Save job settings' }).click();
  await expect(
    page.getByRole('heading', { name: 'Save confirmed' }),
  ).toBeVisible();
  expect(control.writes).toHaveLength(2);
  expect(control.writes[1].settings.batchConcurrency).toBeNull();
  expect(control.writes[1].settings.jobBatchSize).toBe(400);
  expect(control.writes[1].expectedRevision).toBe(2);
});

test('rejects each invalid value of Items per job batch without a save', async ({
  page,
}) => {
  const control = await signIn(page);
  await open(page);
  for (const value of ['', '0', '1001', '1.5', 'abc']) {
    await field(page, 'jobBatchSize').fill(value);
    await expect(page.locator('#jobBatchSize-error')).toHaveText(
      'Enter 1 to 1,000.',
    );
    await expect(field(page, 'jobBatchSize')).toHaveValue(value);
    await expect(
      page.getByRole('button', { name: 'Save job settings' }),
    ).toBeDisabled();
  }
  expect(control.writes).toHaveLength(0);
});

test('keeps the edits through a conflict and saves the new revision', async ({
  page,
}) => {
  const control = await signIn(page);
  control.save = () => {
    control.state = jobSettingsStateSchema.parse({
      ...saved(),
      revision: 2,
      settings: {
        batchConcurrency: 8,
        jobBatchSize: 500,
        googleBatchLimit: 250,
        quotaTimeLimitSeconds: 1200,
        quotaMaxWaitSeconds: 120,
      },
      effective: {
        batchConcurrency: 8,
        jobBatchSize: 500,
        googleBatchLimit: 250,
        quotaTimeLimitSeconds: 1200,
        quotaMaxWaitSeconds: 120,
      },
      lastChange: {
        actorId: principal,
        actorDisplayName: 'Another administrator',
        savedAt,
      },
    });
    return { status: 409, json: { reason: 'revision-conflict' } };
  };
  await open(page);
  await field(page, 'quotaMaxWaitSeconds').fill('90');
  await page.getByRole('button', { name: 'Save job settings' }).click();
  await expect(
    page.getByRole('heading', { name: 'Review the latest saved settings' }),
  ).toBeFocused();
  await expect(field(page, 'quotaMaxWaitSeconds')).toHaveValue('90');
  await expect(page.locator('#quotaMaxWaitSeconds-end')).toHaveText(
    'Changed from 120. Applies to batches that start after you save.',
  );
  await expect(
    page.getByRole('button', { name: 'Save job settings' }),
  ).toBeDisabled();
  await page.getByRole('button', { name: 'Keep my edits' }).click();
  await expect(
    page.getByRole('heading', { name: 'Review the latest saved settings' }),
  ).toHaveCount(0);
  control.save = (body) => {
    const receipt = receiptOf(body);
    control.state = advanced(body);
    return { status: 200, json: receipt };
  };
  await page.getByRole('button', { name: 'Save job settings' }).click();
  await expect(
    page.getByRole('heading', { name: 'Save confirmed' }),
  ).toBeVisible();
  expect(control.writes).toHaveLength(2);
  expect(control.writes[1].expectedRevision).toBe(2);
  expect(control.writes[1].settings.quotaMaxWaitSeconds).toBe(90);
});

test('restores a pending save after a reload and confirms it once', async ({
  page,
}) => {
  const control = await signIn(page);
  control.save = () => ({
    status: 503,
    json: { reason: 'job-settings-store-unavailable' },
  });
  await open(page);
  await field(page, 'batchConcurrency').fill('8');
  await page.getByRole('button', { name: 'Save job settings' }).click();
  await expect(
    page.getByRole('heading', { name: 'Check whether your changes saved' }),
  ).toBeFocused();
  await expect(
    page.locator('.error', {
      hasText:
        'We have not received a save confirmation. Check the save status before editing.',
    }),
  ).toBeVisible();
  expect(control.writes).toHaveLength(1);
  const requestId = control.writes[0].requestId;

  await page.reload();
  await expect(
    page.getByRole('heading', { name: 'Check whether your changes saved' }),
  ).toBeVisible();
  await expect(field(page, 'batchConcurrency')).toHaveValue('8');
  control.receipt = (id) =>
    id === requestId
      ? { status: 200, json: receiptOf(control.writes[0]) }
      : { status: 404, json: { reason: 'receipt-not-found' } };
  await page.getByRole('button', { name: 'Check save status' }).click();
  await expect(
    page.getByRole('heading', { name: 'Save confirmed' }),
  ).toBeFocused();
  await expect(page.locator('.saved-changes li')).toHaveText([
    'Parallel batches: 8 batches. Applies now. Running batches continue.',
  ]);
  expect(control.writes).toHaveLength(1);
  expect(control.receiptReads).toEqual([requestId]);
  await expect(
    page.getByRole('heading', { name: 'Check whether your changes saved' }),
  ).toHaveCount(0);
});

test('shows the read failure without a default value, and the connect text', async ({
  page,
}) => {
  await signIn(page, { readStatus: 503 });
  await page.goto('/job-settings');
  await expect(
    page.getByRole('heading', { name: 'Job settings', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(
      'Saved job settings are unavailable. Check your connection and access, then refresh.',
    ),
  ).toBeVisible();
  await expect(page.locator('input')).toHaveCount(0);
  await expect(page.getByText('Default 500')).toHaveCount(0);
  await expect(
    page.getByText(
      'No saved changes. The installer value and the defaults apply.',
    ),
  ).toHaveCount(0);

  await signIn(page, { state: null });
  await page.goto('/job-settings');
  await expect(
    page.getByText(
      'Connect your Google Workspace account before saving these settings.',
    ),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Connect Google customer' }),
  ).toBeVisible();
});

test('shows the connect-first state on an empty settings read and a connection-required schedule list', async ({
  page,
}) => {
  await signIn(page, { emptyRead: true, scheduleList: 'connection-required' });
  await page.goto('/job-settings');
  const sentence =
    'Connect your Google Workspace account before saving these settings.';
  await expect(page.getByText(sentence)).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Connect Google customer' }),
  ).toHaveAttribute('href', '/google-connection');
  await expect(
    page.getByText(
      'Saved job settings are unavailable. Check your connection and access, then refresh.',
    ),
  ).toHaveCount(0);

  await page.locator('#sync-schedules-tab').click();
  await expect(page).toHaveURL(/\/job-settings\?view=sync$/);
  const panel = page.locator('.sync-panel');
  await expect(panel.getByText(sentence)).toBeVisible();
  await expect(
    panel.getByRole('link', { name: 'Connect Google customer' }),
  ).toHaveAttribute('href', '/google-connection');
  await expect(page.getByText('Schedule state is unavailable.')).toHaveCount(0);
  await expect(page.locator('.sync-table')).toHaveCount(0);
  await expect(page.locator('.sync-grid')).toHaveCount(0);
});

test('keeps focus on Refresh and completes a keyboard-only save', async ({
  page,
}) => {
  await signIn(page);
  await open(page);
  const refresh = page.getByRole('button', { name: 'Refresh saved settings' });
  await refresh.focus();
  await refresh.press('Enter');
  await expect(field(page, 'batchConcurrency')).toHaveValue('4');
  await expect(refresh).toBeFocused();

  await field(page, 'batchConcurrency').focus();
  await page.keyboard.press('Control+A');
  await page.keyboard.type('8');
  await expect(page.locator('.save-state')).toHaveText('1 unsaved change');
  const save = page.getByRole('button', { name: 'Save job settings' });
  await save.focus();
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('heading', { name: 'Save confirmed' }),
  ).toBeFocused();
});

test('reflows at 320 pixels and at 200 percent zoom without a horizontal scroll', async ({
  page,
}) => {
  await signIn(page);
  await open(page);
  for (const [width, zoom] of [
    [1280, '2'],
    [320, '1'],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate((level) => {
      document.body.style.zoom = level;
    }, zoom);
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      )
      .toBe(true);
  }
  // The hint and the unit stay with their field at the narrow width.
  await expect(field(page, 'jobBatchSize')).toBeVisible();
  await expect(page.getByText('1 to 1,000 · Default 500')).toBeVisible();
});

test('freezes the five fields and the installer action while a save answer is held', async ({
  page,
}) => {
  const control = await signIn(page);
  let release: () => void = () => undefined;
  control.hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await open(page);
  await field(page, 'batchConcurrency').fill('8');
  await page.getByRole('button', { name: 'Save job settings' }).click();
  for (const key of [
    'batchConcurrency',
    'jobBatchSize',
    'googleBatchLimit',
    'quotaTimeLimitSeconds',
    'quotaMaxWaitSeconds',
  ]) {
    await expect(field(page, key)).toHaveJSProperty('readOnly', true);
    await expect(field(page, key)).not.toBeEditable();
  }
  await expect(
    page.getByRole('button', { name: 'Use installer value', exact: true }),
  ).toHaveAttribute('aria-disabled', 'true');
  release();
  await expect(
    page.getByRole('heading', { name: 'Save confirmed' }),
  ).toBeFocused();
  expect(control.writes).toHaveLength(1);
  expect(control.writes[0].settings).toEqual({
    batchConcurrency: 8,
    jobBatchSize: 500,
    googleBatchLimit: 250,
    quotaTimeLimitSeconds: 900,
    quotaMaxWaitSeconds: 60,
  });
});

/** A save whose write commits while its answer is lost. */
async function committedLostAnswer(page: Page): Promise<Control> {
  const control = await signIn(page);
  control.hold = Promise.resolve();
  control.save = (body) => {
    control.state = advanced(body);
    return { status: 503, json: { reason: 'job-settings-store-unavailable' } };
  };
  await open(page);
  await field(page, 'batchConcurrency').fill('8');
  await page.getByRole('button', { name: 'Save job settings' }).click();
  await expect(
    page.getByRole('heading', { name: 'Check whether your changes saved' }),
  ).toBeFocused();
  expect(control.writes).toHaveLength(1);
  await page.reload();
  await expect(
    page.getByRole('heading', { name: 'Check whether your changes saved' }),
  ).toBeVisible();
  // The read already holds the committed write.
  await expect(field(page, 'batchConcurrency')).toHaveValue('8');
  return control;
}

test('confirms a committed save after a reload through the receipt read', async ({
  page,
}) => {
  const control = await committedLostAnswer(page);
  const requestId = control.writes[0].requestId;
  control.receipt = (id) =>
    id === requestId
      ? { status: 200, json: receiptOf(control.writes[0]) }
      : { status: 404, json: { reason: 'receipt-not-found' } };
  await page.getByRole('button', { name: 'Check save status' }).click();
  await expect(
    page.getByRole('heading', { name: 'Save confirmed' }),
  ).toBeFocused();
  await expect(page.locator('.saved-changes li')).toHaveText([
    'Parallel batches: 8 batches. Applies now. Running batches continue.',
  ]);
  await expect(
    page.getByRole('heading', { name: 'Check whether your changes saved' }),
  ).toHaveCount(0);
  expect(control.writes).toHaveLength(1);
});

test('confirms a committed save after a reload through Retry save with one request ID', async ({
  page,
}) => {
  const control = await committedLostAnswer(page);
  control.save = (body) => ({ status: 200, json: receiptOf(body) });
  await page.getByRole('button', { name: 'Retry save' }).click();
  await expect(
    page.getByRole('heading', { name: 'Save confirmed' }),
  ).toBeFocused();
  await expect(page.locator('.saved-changes li')).toHaveText([
    'Parallel batches: 8 batches. Applies now. Running batches continue.',
  ]);
  expect(control.writes).toHaveLength(2);
  expect(new Set(control.writes.map((write) => write.requestId)).size).toBe(1);
});

test('restores an installer-mode pending save with the loaded installer value', async ({
  page,
}) => {
  const installerState = jobSettingsStateSchema.parse({
    ...saved(),
    installerBatchConcurrency: 6,
  });
  const control = await signIn(page, { state: installerState });
  control.save = (body) => {
    control.state = advanced(body, 6);
    return { status: 503, json: { reason: 'job-settings-store-unavailable' } };
  };
  await page.goto('/job-settings');
  await expect(field(page, 'batchConcurrency')).toHaveValue('8');
  await page.getByRole('button', { name: 'Use installer value' }).click();
  await expect(field(page, 'batchConcurrency')).toHaveValue('6');
  await page.getByRole('button', { name: 'Save job settings' }).click();
  await expect(
    page.getByRole('heading', { name: 'Check whether your changes saved' }),
  ).toBeVisible();
  expect(control.writes[0].settings.batchConcurrency).toBeNull();
  await page.reload();
  await expect(field(page, 'batchConcurrency')).toHaveValue('6');
  await expect(field(page, 'batchConcurrency')).not.toBeEditable();
  control.receipt = () => ({
    status: 200,
    json: receiptOf(control.writes[0]),
  });
  await page.getByRole('button', { name: 'Check save status' }).click();
  await expect(
    page.getByRole('heading', { name: 'Save confirmed' }),
  ).toBeFocused();
  await expect(page.locator('.saved-changes li')).toHaveText([
    'Parallel batches: 6 batches. Applies now. Running batches continue.',
  ]);
});

test('keeps a conflict edit and sends the new saved values of untouched fields', async ({
  page,
}) => {
  const control = await signIn(page);
  const concurrent = jobSettingsStateSchema.parse({
    ...saved(),
    revision: 2,
    settings: {
      batchConcurrency: 12,
      jobBatchSize: 500,
      googleBatchLimit: 200,
      quotaTimeLimitSeconds: 1800,
      quotaMaxWaitSeconds: 60,
    },
    effective: {
      batchConcurrency: 12,
      jobBatchSize: 500,
      googleBatchLimit: 200,
      quotaTimeLimitSeconds: 1800,
      quotaMaxWaitSeconds: 60,
    },
    lastChange: {
      actorId: principal,
      actorDisplayName: 'Another administrator',
      savedAt,
    },
  });
  control.save = () => {
    control.state = concurrent;
    return { status: 409, json: { reason: 'revision-conflict' } };
  };
  await page.goto('/job-settings');
  await field(page, 'quotaMaxWaitSeconds').fill('90');
  await page.getByRole('button', { name: 'Save job settings' }).click();
  await expect(
    page.getByRole('heading', { name: 'Review the latest saved settings' }),
  ).toBeFocused();
  await expect(field(page, 'batchConcurrency')).toHaveValue('12');
  await expect(field(page, 'jobBatchSize')).toHaveValue('500');
  await expect(field(page, 'googleBatchLimit')).toHaveValue('200');
  await expect(field(page, 'quotaTimeLimitSeconds')).toHaveValue('30');
  await expect(field(page, 'quotaMaxWaitSeconds')).toHaveValue('90');
  await page.getByRole('button', { name: 'Keep my edits' }).click();
  control.save = (body) => {
    const receipt = receiptOf(body);
    control.state = advanced(body);
    return { status: 200, json: receipt };
  };
  await page.getByRole('button', { name: 'Save job settings' }).click();
  await expect(
    page.getByRole('heading', { name: 'Save confirmed' }),
  ).toBeVisible();
  expect(control.writes).toHaveLength(2);
  expect(control.writes[1].expectedRevision).toBe(2);
  expect(control.writes[1].settings).toEqual({
    batchConcurrency: 12,
    jobBatchSize: 500,
    googleBatchLimit: 200,
    quotaTimeLimitSeconds: 1800,
    quotaMaxWaitSeconds: 90,
  });
});

test('shows no Retry save to a reader with a pending save', async ({
  page,
}) => {
  const control = await signIn(page);
  control.save = () => ({
    status: 503,
    json: { reason: 'job-settings-store-unavailable' },
  });
  await open(page);
  await field(page, 'jobBatchSize').fill('400');
  await page.getByRole('button', { name: 'Save job settings' }).click();
  await expect(
    page.getByRole('heading', { name: 'Check whether your changes saved' }),
  ).toBeVisible();
  control.grants = readerGrants;
  await page.reload();
  await expect(
    page.getByText(
      'You can view these settings. Ask your administrator for permission to edit them.',
    ),
  ).toBeVisible();
  await expect(page.locator('input')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry save' })).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Check save status' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Check whether your changes saved' }),
  ).toBeVisible();
});

test('shows a fractional saved minute with two decimals and rejects it after an edit', async ({
  page,
}) => {
  const fractional = jobSettingsStateSchema.parse({
    ...saved(),
    settings: { ...saved().settings!, quotaTimeLimitSeconds: 90 },
    effective: { ...saved().effective, quotaTimeLimitSeconds: 90 },
  });
  await signIn(page, { state: fractional });
  await page.goto('/job-settings');
  await expect(field(page, 'quotaTimeLimitSeconds')).toHaveValue('1.5');
  await expect(page.locator('#quotaTimeLimitSeconds-error')).toHaveCount(0);
  await expect(page.locator('.save-state')).toHaveText('');
  await field(page, 'quotaTimeLimitSeconds').fill('2');
  await field(page, 'quotaTimeLimitSeconds').fill('1.5');
  await expect(page.locator('#quotaTimeLimitSeconds-error')).toHaveText(
    'Enter 1 to 60.',
  );
  await expect(
    page.getByRole('button', { name: 'Save job settings' }),
  ).toBeDisabled();
});
