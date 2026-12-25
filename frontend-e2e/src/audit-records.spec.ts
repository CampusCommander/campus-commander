import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import {
  auditRecordPageSchema,
  jobAccountRowsPageSchema,
  jobDetailSchema,
} from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';
import { textOverflow } from './ui-geometry';

test.use({ timezoneId: 'America/New_York' });

const customerId = 'C0123456';
const observedAt = '2026-12-19T15:45:00.000Z';

const admin = {
  principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Review administrator',
};
const lee = {
  principalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  displayName: 'Lee Tran',
};

const uuid = (value: number) =>
  `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;

const job = (
  displayId: string,
  action: string,
  fields: {
    at: string;
    scope: { kind: 'devices' | 'all-devices'; deviceCount: number | null };
    succeeded: number;
    failed: number;
    unknown?: number;
    expired?: number;
    skipped?: number;
    cancelled?: number;
    owner: typeof admin | typeof lee;
    schedule?: string;
    status: string;
    trigger?: 'start' | 'schedule';
  },
) => ({
  kind: 'job',
  id: uuid(1000 + Number(displayId.slice(-3))),
  at: fields.at,
  jobId: uuid(2000 + Number(displayId.slice(-3))),
  displayId,
  type: action,
  number: 1,
  action,
  entityType: 'device',
  scope: fields.scope,
  trigger: fields.trigger ?? 'start',
  owner: fields.owner,
  schedule: fields.schedule ? { displayId: fields.schedule } : null,
  status: fields.status,
  succeeded: fields.succeeded,
  failed: fields.failed,
  unknown: fields.unknown ?? 0,
  expired: fields.expired ?? 0,
  skipped: fields.skipped ?? 0,
  cancelled: fields.cancelled ?? 0,
});

const action = (
  id: string,
  at: string,
  event: string,
  actor: typeof admin | typeof lee,
  targetLabel: string | null,
  detail: string | null = null,
) => ({
  kind: 'action',
  id,
  at,
  event,
  actor,
  targetId: null,
  targetLabel,
  detail,
  correlationId: uuid(9000),
});

const upd001 = job('UPD-001', 'update-device-annotations', {
  at: '2026-12-19T15:42:00.000Z',
  scope: { kind: 'devices', deviceCount: 3 },
  succeeded: 2,
  failed: 1,
  owner: admin,
  status: 'completed-with-errors',
});
const cmd002 = job('CMD-002', 'reboot-devices', {
  at: '2026-12-19T14:40:00.000Z',
  scope: { kind: 'devices', deviceCount: 3 },
  succeeded: 3,
  failed: 0,
  owner: lee,
  schedule: 'SCH-003',
  status: 'completed',
  trigger: 'schedule',
});
const cmd001 = job('CMD-001', 'reboot-devices', {
  at: '2026-12-19T08:22:00.000Z',
  scope: { kind: 'devices', deviceCount: 20 },
  succeeded: 19,
  failed: 1,
  owner: admin,
  status: 'completed-with-errors',
});
const ref013 = job('REF-013', 'refresh-inventory', {
  at: '2026-12-19T08:22:00.000Z',
  scope: { kind: 'devices', deviceCount: 20 },
  succeeded: 20,
  failed: 0,
  owner: admin,
  status: 'completed',
});
const chg001 = job('CHG-001', 'apply-device-import', {
  at: '2026-12-19T00:37:00.000Z',
  scope: { kind: 'devices', deviceCount: 1 },
  succeeded: 1,
  failed: 0,
  owner: admin,
  status: 'completed',
});
const sts002 = job('STS-002', 'reenable-devices', {
  at: '2026-12-19T00:35:00.000Z',
  scope: { kind: 'devices', deviceCount: 5 },
  succeeded: 5,
  failed: 0,
  owner: admin,
  status: 'completed',
});
const sts001 = job('STS-001', 'disable-devices', {
  at: '2026-12-19T00:35:00.000Z',
  scope: { kind: 'devices', deviceCount: 5 },
  succeeded: 5,
  failed: 0,
  owner: admin,
  status: 'completed',
});

const assign = action(
  uuid(3001),
  '2026-12-19T15:31:00.000Z',
  'assignment-changed',
  admin,
  'Lee Tran',
);
const grant = action(
  uuid(3002),
  '2026-12-19T15:05:00.000Z',
  'grants-changed',
  admin,
  'Lee Tran',
);
const signinLee = action(
  uuid(3003),
  '2026-12-19T14:58:00.000Z',
  'login-succeeded',
  lee,
  null,
);
const scheduleDeleted = action(
  uuid(3004),
  '2026-12-19T14:52:00.000Z',
  'job-schedule-changed',
  lee,
  'Schedule SCH-003',
  'deleted',
);
const signinAdmin = action(
  uuid(3005),
  '2026-12-19T08:20:00.000Z',
  'login-succeeded',
  admin,
  null,
);
const roleChanged = action(
  uuid(3006),
  '2026-12-19T01:10:00.000Z',
  'role-changed',
  admin,
  'Device operator',
);
const grantRemoved = action(
  uuid(3007),
  '2026-12-19T01:04:00.000Z',
  'grants-changed',
  admin,
  'Lee Tran',
);

const filler = Array.from({ length: 41 }, (_, index) => {
  const at = new Date(
    Date.parse('2026-12-19T07:00:00.000Z') - index * 60_000,
  ).toISOString();
  return job(
    `REF-${String(20 + index).padStart(3, '0')}`,
    'refresh-inventory',
    {
      at,
      scope: { kind: 'devices', deviceCount: 20 },
      succeeded: 20,
      failed: 0,
      owner: admin,
      status: 'completed',
    },
  );
});

/** State 01: nine scenario rows and enough later rows to fill the 50-row page. */
const list01 = [
  upd001,
  assign,
  grant,
  signinLee,
  scheduleDeleted,
  cmd002,
  cmd001,
  ref013,
  signinAdmin,
  ...filler,
];
const list02 = [upd001, cmd002, cmd001, ref013, chg001, sts002, sts001];
const list03 = [
  { ...upd001, entityOutcome: 'failed' },
  { ...cmd002, entityOutcome: 'succeeded' },
  { ...cmd001, entityOutcome: 'succeeded' },
  { ...sts002, entityOutcome: 'succeeded' },
  { ...sts001, entityOutcome: 'succeeded' },
];
const list04 = [assign, grant, roleChanged, grantRemoved];
const leeOnly = job('REF-099', 'refresh-inventory', {
  at: '2026-12-19T15:42:00.000Z',
  scope: { kind: 'devices', deviceCount: 1 },
  succeeded: 1,
  failed: 0,
  owner: lee,
  status: 'completed',
});

const upd001Detail = {
  jobId: upd001.jobId,
  displayId: 'UPD-001',
  revision: 1,
  action: 'update-device-annotations',
  status: 'completed-with-errors',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 3 },
  requestedBy: { id: admin.principalId, displayName: admin.displayName },
  createdAt: '2026-12-19T15:42:00.000Z',
  startedAt: '2026-12-19T15:42:00.000Z',
  finishedAt: '2026-12-19T15:43:00.000Z',
  progress: {
    total: 3,
    succeeded: 2,
    failed: 1,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  },
  cancelRequest: null,
  failure: null,
  phase: null,
  exportSummary: null,
  importSummary: null,
  confirmedBy: null,
  previewDisplayId: null,
  changes: null,
  commandType: null,
  statusAction: null,
  deprovisionReason: null,
  targetOrgUnitPaths: null,
  canCancel: false,
  correlationId: uuid(7777),
  latestActivity: {
    at: '2026-12-19T15:43:00.000Z',
    failed: { count: 1, operations: [] },
    unknown: { count: 0, operations: [] },
  },
  exportFile: null,
  importSource: null,
  plan: null,
  importDisplayId: null,
  planJobs: null,
  executionCounts: null,
};

type GrantOption =
  | { action: 'audit:read'; scope: { kind: 'platform' } }
  | { action: string; scope: { kind: 'district'; customerId: string } };

const auditReader: GrantOption = {
  action: 'audit:read',
  scope: { kind: 'platform' },
};

/** The Audit records page reads `/api/audit/records` and `/api/audit/people`. */
async function signIn(
  page: Page,
  options: {
    grants?: GrantOption[];
    delay?: number;
    fail?: 'none' | 'http' | 'forbidden';
  } = {},
) {
  await page.clock.setFixedTime(new Date('2026-12-19T15:45:00.000Z'));
  await installLiveStreams(page);
  const grants = options.grants ?? [auditReader];
  const state = {
    identity: 'admin' as 'admin' | 'lee',
    fail: options.fail ?? ('none' as 'none' | 'http' | 'forbidden'),
    delay: options.delay ?? 0,
    recordsRequests: [] as string[],
  };
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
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
            id: state.identity === 'lee' ? lee.principalId : admin.principalId,
            displayName:
              state.identity === 'lee' ? lee.displayName : admin.displayName,
            permissionVersion: 1,
            permissions: [],
            grants,
            assetCoverage: grants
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
            preferences: { theme: 'light', navigationCollapsed: false },
          },
          csrfToken: 'a'.repeat(64),
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        },
      });
    if (path === '/api/audit/people')
      return route.fulfill({ json: { people: [admin, lee] } });
    if (path === '/api/audit/records') {
      state.recordsRequests.push(url.toString());
      if (state.delay)
        await new Promise((resolve) => setTimeout(resolve, state.delay));
      if (state.fail === 'http') return route.fulfill({ status: 500 });
      if (state.fail === 'forbidden')
        return route.fulfill({ status: 403, json: { reason: 'forbidden' } });
      const page = (
        rows: unknown[],
        matching: number,
        nextCursor: string | null = null,
      ) => ({
        rows,
        matching,
        nextCursor,
        observedAt,
      });
      if (state.identity === 'lee')
        return route.fulfill({ json: page([leeOnly], 1) });
      const entityId = url.searchParams.get('entityId');
      if (entityId === '5CDHZNHYAH')
        return route.fulfill({ json: page(list03, 5) });
      if (entityId === '5CDTF8NTNS')
        return route.fulfill({ json: page([], 0) });
      if (url.searchParams.get('actionType'))
        return route.fulfill({ json: page(list04, 4) });
      if (
        url.searchParams.get('source') === 'jobs' &&
        url.searchParams.get('entityType') === 'device' &&
        url.searchParams.get('from') &&
        url.searchParams.get('to')
      )
        return route.fulfill({ json: page(list02, 7) });
      if (url.searchParams.get('cursor'))
        return route.fulfill({ json: page(list01, 1284) });
      return route.fulfill({ json: page(list01, 1284, 'cursor-2') });
    }
    if (path === '/api/jobs/UPD-001')
      return route.fulfill({ json: upd001Detail });
    if (path === '/api/jobs/UPD-001/operations')
      return route.fulfill({ json: { operations: [], nextCursor: null } });
    if (path === '/api/customer')
      return route.fulfill({ json: { customer: null } });
    return route.fulfill({ json: {} });
  });
  return state;
}

const lastRecordsUrl = (state: { recordsRequests: string[] }) =>
  new URL(state.recordsRequests[state.recordsRequests.length - 1]);

async function chooseFilter(page: Page, label: string) {
  await page.getByRole('button', { name: 'Add a filter' }).click();
  await page.getByRole('combobox', { name: 'Filter field' }).fill(label);
  await page.getByRole('option', { name: label, exact: true }).click();
}

async function applyFilter(page: Page) {
  await page.getByRole('button', { name: 'Apply' }).click();
}

test('shows the loading state while the first read is pending', async ({
  page,
}) => {
  await signIn(page, { delay: 1000 });
  await page.goto('/audit-records');
  await expect(
    page.getByRole('heading', { name: 'Loading records', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Retrieving audit records.')).toBeVisible();
  await expect(page.getByText('Loading record count')).toBeVisible();
  await expect(page.getByText('UPD-001')).toBeVisible({ timeout: 5000 });
});

test('shows the unavailable state when the first read fails', async ({
  page,
}) => {
  await signIn(page, { fail: 'http' });
  await page.goto('/audit-records');
  await expect(page.getByRole('alert')).toHaveText(
    'Audit records are unavailable.',
  );
  await expect(page.locator('.footer-count')).toHaveText('—');
  await expect(page.locator('.footer-rows')).toHaveText('—');
});

test('shows the refusal state when the server refuses the read', async ({
  page,
}) => {
  await signIn(page, { fail: 'forbidden' });
  await page.goto('/audit-records');
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('Access to audit records was refused');
  await expect(alert).toContainText(
    'Your account does not have permission to view audit records.',
  );
  await expect(page.locator('.footer-count')).toHaveText('—');
});

test('state 01: shows the Audit records list with jobs and platform actions', async ({
  page,
}) => {
  const state = await signIn(page);
  await page.goto('/audit-records');
  await expect(
    page.getByRole('heading', { name: 'Audit records', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Platform-wide record · Jobs and platform actions'),
  ).toBeVisible();
  const navigation = page.getByRole('navigation', {
    name: 'Application navigation',
  });
  const links = navigation.getByRole('link');
  await expect(links.last()).toHaveAttribute('aria-label', 'Audit records');
  await expect(links.last()).toHaveAttribute('href', '/audit-records');
  await expect(
    navigation.getByRole('link', { name: 'Jobs', exact: true }),
  ).toBeVisible();

  await expect(page.locator('thead th')).toHaveText([
    'Record',
    'What',
    'Entity or target',
    'Result',
    'Who',
    'When',
  ]);
  await expect(
    page.getByRole('columnheader', { name: 'When' }),
  ).toHaveAttribute('aria-sort', 'descending');
  await expect(page.locator('caption')).toHaveText(
    'Audit records, newest first',
  );

  await expect(
    page.getByRole('link', { name: 'Open details for job UPD-001' }),
  ).toHaveAttribute('href', '/jobs/UPD-001');
  await expect(page.getByRole('cell', { name: /UPD-001/ })).toBeVisible();
  await expect(page.getByText('Update device annotations')).toBeVisible();
  await expect(page.getByText('2 succeeded')).toBeVisible();
  await expect(page.getByText('1 failed').first()).toBeVisible();
  await expect(page.getByText('Assignment changed')).toBeVisible();
  await expect(page.getByText('Permissions changed')).toBeVisible();
  await expect(page.getByText('Sign-in').first()).toBeVisible();
  await expect(page.getByText('Schedule deleted')).toBeVisible();
  await expect(page.getByText('Platform action').first()).toBeVisible();
  await expect(page.getByText('Reboot devices').first()).toBeVisible();
  await expect(page.getByText('3 succeeded')).toBeVisible();
  await expect(page.getByText('0 failed').first()).toBeVisible();
  await expect(
    page.locator('.schedule-line a', { hasText: 'Schedule SCH-003' }),
  ).toHaveAttribute('href', '/jobs/schedules/SCH-003');
  await expect(page.getByText('Dec 19, 10:42 AM')).toBeVisible();
  await expect(page.locator('tbody tr')).toHaveCount(50);
  await expect(page.locator('.footer-count')).toHaveText(
    '1,284 records · Updated Dec 19, 10:45 AM',
  );
  await expect(page.locator('.footer-rows')).toHaveText('Rows 1–50 of 1,284');
  await expect(
    page.getByRole('button', { name: 'Previous page' }),
  ).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Next page' })).toBeEnabled();
  expect(lastRecordsUrl(state).searchParams.get('limit')).toBe('50');
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test('state 02: filters jobs by entity type and date range', async ({
  page,
}) => {
  const state = await signIn(page);
  await page.goto('/audit-records');
  await expect(page.getByRole('cell', { name: /UPD-001/ })).toBeVisible();

  await chooseFilter(page, 'Jobs or actions');
  const sourceDialog = page.getByRole('dialog', { name: 'Jobs or actions' });
  await sourceDialog.getByRole('radio', { name: 'Jobs', exact: true }).check();
  await applyFilter(page);
  await expect(
    page.getByRole('button', { name: 'Remove filter Jobs or actions: Jobs' }),
  ).toBeVisible();

  await chooseFilter(page, 'Entity type');
  const typeDialog = page.getByRole('dialog', { name: 'Entity type' });
  await typeDialog.getByRole('radio', { name: 'Device', exact: true }).check();
  await applyFilter(page);
  await expect(
    page.getByRole('button', { name: 'Remove filter Entity type: Device' }),
  ).toBeVisible();

  await chooseFilter(page, 'Date range');
  const rangeDialog = page.getByRole('dialog', { name: 'Date range' });
  await rangeDialog.getByLabel('From').fill('2026-12-15T00:00');
  await rangeDialog.getByLabel('To').fill('2026-12-19T23:59');
  await applyFilter(page);
  await expect(
    page.getByRole('button', {
      name: 'Remove filter Date range: Dec 15, 12:00 AM – Dec 19, 11:59 PM',
    }),
  ).toBeVisible();

  const params = lastRecordsUrl(state).searchParams;
  expect(params.get('source')).toBe('jobs');
  expect(params.get('entityType')).toBe('device');
  expect(Date.parse(params.get('from')!)).toBe(
    Date.parse('2026-12-15T05:00:00.000Z'),
  );
  expect(Date.parse(params.get('to')!)).toBe(
    Date.parse('2026-12-20T04:59:00.000Z'),
  );
  expect(params.get('limit')).toBe('50');
  await expect(page.locator('thead th')).toHaveText([
    'Record',
    'What',
    'Entity or target',
    'Result',
    'Who',
    'When',
  ]);
  for (const displayId of [
    'UPD-001',
    'CMD-002',
    'CMD-001',
    'REF-013',
    'CHG-001',
    'STS-002',
    'STS-001',
  ]) {
    await expect(
      page.getByRole('cell', { name: new RegExp(displayId) }),
    ).toBeVisible();
  }
  await expect(page.getByText('Import changes')).toBeVisible();
  await expect(page.getByText('Re-enable devices')).toBeVisible();
  await expect(page.getByText('Disable devices')).toBeVisible();
  await expect(
    page.getByRole('cell', { name: 'Dec 18, 7:37 PM', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('cell', { name: 'Dec 18, 7:35 PM', exact: true }),
  ).toHaveCount(2);
  await expect(page.locator('tbody tr')).toHaveCount(7);
  await expect(page.locator('.footer-count')).toHaveText(
    '7 matching records · Updated Dec 19, 10:45 AM',
  );
  await expect(page.locator('.footer-rows')).toHaveText('Rows 1–7 of 7');
});

test('state 03: filters by Entity ID and shows the Entity outcome column', async ({
  page,
}) => {
  const state = await signIn(page);
  await page.goto('/audit-records');
  await expect(page.getByRole('cell', { name: /UPD-001/ })).toBeVisible();

  await chooseFilter(page, 'Entity ID');
  const entityIdDialog = page.getByRole('dialog', { name: 'Entity ID' });
  await entityIdDialog
    .getByRole('textbox', { name: 'Entity ID' })
    .fill('5CDHZNHYAH');
  await applyFilter(page);
  await expect(
    page.getByRole('button', { name: 'Remove filter Entity ID: 5CDHZNHYAH' }),
  ).toBeVisible();

  const params = lastRecordsUrl(state).searchParams;
  expect(params.get('entityId')).toBe('5CDHZNHYAH');
  expect(params.get('entityType')).toBe('device');
  expect(params.get('limit')).toBe('50');
  await expect(page.locator('thead th')).toHaveText([
    'Record',
    'What',
    'Entity or target',
    'Result',
    'Entity outcome',
    'Who',
    'When',
  ]);
  await expect(page.locator('tbody tr')).toHaveCount(5);
  await expect(
    page
      .getByRole('row', { name: /UPD-001/ })
      .getByText('Failed', { exact: true }),
  ).toBeVisible();
  await expect(page.locator('.status-chip.small.tone-error')).toHaveCount(1);
  await expect(page.locator('.status-chip.small.tone-success')).toHaveCount(4);
  await expect(
    page.getByRole('cell', { name: 'Dec 18, 7:35 PM', exact: true }),
  ).toHaveCount(2);
  await expect(page.locator('.footer-count')).toHaveText(
    '5 matching records · Updated Dec 19, 10:45 AM',
  );
  await expect(page.locator('.footer-rows')).toHaveText('Rows 1–5 of 5');
});

test('state 03: keeps the approved 75 px Failed and 100 px Succeeded outcome chips in light and dark', async ({
  page,
}) => {
  await signIn(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/audit-records');
  await expect(page.getByRole('cell', { name: /UPD-001/ })).toBeVisible();
  await chooseFilter(page, 'Entity ID');
  await page
    .getByRole('dialog', { name: 'Entity ID' })
    .getByRole('textbox', { name: 'Entity ID' })
    .fill('5CDHZNHYAH');
  await applyFilter(page);
  await expect(
    page.getByRole('button', { name: 'Remove filter Entity ID: 5CDHZNHYAH' }),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  for (const theme of ['light', 'dark'] as const) {
    if (theme === 'dark') {
      await page.getByRole('button', { name: 'Choose theme' }).click();
      await page.getByRole('menuitem', { name: 'Use dark theme' }).click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect(page.locator('.mat-mdc-menu-panel')).toBeHidden();
    }
    // F1: the chip takes the shared 12 px inline padding and 20 px line-height.
    await expect(page.locator('.status-chip.small.tone-error')).toHaveCount(1);
    await expect(page.locator('.status-chip.small.tone-success')).toHaveCount(
      4,
    );
    for (const [selector, label, width] of [
      ['.status-chip.small.tone-error', 'Failed', 75],
      ['.status-chip.small.tone-success', 'Succeeded', 100],
    ] as const) {
      const chip = page.locator(selector).first();
      await expect(chip, `${theme} ${label}`).toHaveText(label);
      const chipBox = await chip.boundingBox();
      expect(chipBox, `${theme} ${label}`).not.toBeNull();
      expect(
        Math.abs((chipBox?.width ?? 0) - width),
        `${theme} ${label} width`,
      ).toBeLessThan(0.6);
      expect(
        Math.abs((chipBox?.height ?? 0) - 24),
        `${theme} ${label} height`,
      ).toBeLessThan(0.6);
      await expect(chip).toHaveCSS('padding-left', '12px');
      await expect(chip).toHaveCSS('padding-right', '12px');
      await expect(chip).toHaveCSS('line-height', '20px');
      await expect(chip).toHaveCSS('font-size', '12px');
      await expect(chip).toHaveCSS('min-height', '24px');
      await expect(chip).toHaveCSS('gap', '8px');
    }
  }
});

/** Each job: its counts, its second Result line, and the outcome chip of the filtered device. */
const countedJobs = [
  {
    displayId: 'UPD-041',
    counts: { succeeded: 38, failed: 1, unknown: 1, cancelled: 8 },
    line: '1 failed · 1 unknown · 8 cancelled',
    entityOutcome: 'unknown',
    chip: ['Unknown', 'tone-warning'],
  },
  {
    displayId: 'UPD-042',
    counts: { succeeded: 15, failed: 0, cancelled: 45 },
    line: '0 failed · 45 cancelled',
    entityOutcome: 'cancelled',
    chip: ['Cancelled', 'tone-neutral'],
  },
  {
    displayId: 'UPD-043',
    counts: { succeeded: 0, failed: 0, skipped: 1 },
    line: '0 failed · 1 skipped',
    entityOutcome: 'skipped',
    chip: ['Skipped', 'tone-neutral'],
  },
  {
    displayId: 'UPD-044',
    counts: { succeeded: 3, failed: 0, expired: 2 },
    line: '0 failed · 2 expired',
    entityOutcome: 'expired',
    chip: ['Expired', 'tone-warning'],
  },
  {
    displayId: 'UPD-045',
    counts: {
      succeeded: 12345,
      failed: 12345,
      unknown: 12345,
      skipped: 12345,
      expired: 12345,
      cancelled: 12345,
    },
    line: '12,345 failed · 12,345 unknown · 12,345 skipped · 12,345 expired · 12,345 cancelled',
    entityOutcome: 'failed',
    chip: ['Failed', 'tone-error'],
  },
] as const;

test('shows each count and each outcome apart from Failed, inside its cell in light and dark', async ({
  page,
}, testInfo) => {
  const rows = countedJobs.map(({ displayId, counts, entityOutcome }) => ({
    ...job(displayId, 'update-device-annotations', {
      at: '2026-12-19T15:42:00.000Z',
      scope: { kind: 'devices', deviceCount: 48 },
      ...counts,
      owner: admin,
      status: 'cancelled',
    }),
    entityOutcome,
  }));
  const answer = auditRecordPageSchema.parse({
    rows,
    matching: rows.length,
    nextCursor: null,
    observedAt,
  });
  await signIn(page);
  await page.route('**/api/audit/records?**', (route) =>
    route.fulfill({ json: answer }),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/audit-records');
  const row = (displayId: string) =>
    page.getByRole('row', { name: new RegExp(displayId) });
  for (const { displayId, line } of countedJobs)
    await expect(row(displayId).locator('td').nth(3)).toContainText(line);
  await page.evaluate(() => document.fonts.ready);

  /** Every cell of the row with the longest Result line, at both widths. */
  const expectInside = async (state: string) => {
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 900 });
      for (const cell of await row('UPD-045').locator('td').all())
        expect(await textOverflow(cell), `${state} ${width}`).toBe(0);
      await row('UPD-045').locator('td').nth(3).scrollIntoViewIfNeeded();
      await page.screenshot({
        path: testInfo.outputPath(`audit-${state}-${width}.png`),
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  const chooseDark = async () => {
    await page.getByRole('button', { name: 'Choose theme' }).click();
    await page.getByRole('menuitem', { name: 'Use dark theme' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('.mat-mdc-menu-panel')).toBeHidden();
  };

  await expectInside('light');
  await chooseFilter(page, 'Entity ID');
  await page
    .getByRole('dialog', { name: 'Entity ID' })
    .getByRole('textbox', { name: 'Entity ID' })
    .fill('5CDHZNHYAH');
  await applyFilter(page);
  await expect(
    page.getByRole('columnheader', { name: 'Entity outcome' }),
  ).toBeVisible();
  for (const { displayId, chip } of countedJobs) {
    const shown = row(displayId).locator('.status-chip.small');
    await expect(shown).toHaveText(chip[0]);
    await expect(shown).toHaveClass(new RegExp(`\\b${chip[1]}\\b`));
  }
  await expectInside('outcome-light');
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await chooseDark();
  await expectInside('outcome-dark');
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await page
    .getByRole('button', { name: 'Remove filter Entity ID: 5CDHZNHYAH' })
    .click();
  await expect(
    page.getByRole('columnheader', { name: 'Entity outcome' }),
  ).toBeHidden();
  await expectInside('dark');
});

test('state 04: filters by Action type and Job owner', async ({ page }) => {
  const state = await signIn(page);
  await page.goto('/audit-records');
  await expect(page.getByRole('cell', { name: /UPD-001/ })).toBeVisible();

  await chooseFilter(page, 'Action type');
  const actionDialog = page.getByRole('dialog', { name: 'Action type' });
  await actionDialog
    .getByRole('checkbox', { name: 'Permissions changed', exact: true })
    .check();
  await actionDialog
    .getByRole('checkbox', { name: 'Role changed', exact: true })
    .check();
  await actionDialog
    .getByRole('checkbox', { name: 'Assignment changed', exact: true })
    .check();
  await applyFilter(page);
  await expect(
    page.getByRole('button', {
      name: 'Remove filter Action type: Permissions changed, Role changed, Assignment changed',
    }),
  ).toBeVisible();

  await chooseFilter(page, 'Job owner');
  const ownerDialog = page.getByRole('dialog', { name: 'Job owner' });
  await expect(
    ownerDialog.getByRole('button', { name: 'Review administrator' }),
  ).toBeVisible();
  await ownerDialog
    .getByRole('button', { name: 'Review administrator' })
    .click();
  await applyFilter(page);
  await expect(
    page.getByRole('button', {
      name: 'Remove filter Job owner: Review administrator',
    }),
  ).toBeVisible();

  const params = lastRecordsUrl(state).searchParams;
  expect(params.get('actionType')).toBe(
    'grants-changed,role-changed,assignment-changed',
  );
  expect(params.get('owner')).toBe(admin.principalId);
  expect(params.get('source')).toBeNull();
  expect(params.get('entityType')).toBeNull();
  await expect(page.locator('thead th')).toHaveText([
    'Record',
    'What',
    'Entity or target',
    'Result',
    'Who',
    'When',
  ]);
  await expect(page.locator('tbody tr')).toHaveCount(4);
  await expect(
    page.getByRole('cell', { name: 'Assignment changed', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('cell', { name: 'Role changed', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('cell', { name: 'Device operator', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('cell', { name: 'Dec 18, 8:10 PM', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('cell', { name: 'Dec 18, 8:04 PM', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('cell', { name: 'Platform action', exact: true }),
  ).toHaveCount(4);
  await expect(page.locator('.footer-count')).toHaveText(
    '4 matching records · Updated Dec 19, 10:45 AM',
  );
  await expect(page.locator('.footer-rows')).toHaveText('Rows 1–4 of 4');
});

test('state 05: shows the no-matches state with Clear filters', async ({
  page,
}) => {
  const state = await signIn(page);
  await page.goto('/audit-records');
  await expect(page.getByRole('cell', { name: /UPD-001/ })).toBeVisible();

  await chooseFilter(page, 'Entity ID');
  const entityIdDialog = page.getByRole('dialog', { name: 'Entity ID' });
  await entityIdDialog
    .getByRole('textbox', { name: 'Entity ID' })
    .fill('5CDTF8NTNS');
  await applyFilter(page);
  await chooseFilter(page, 'Date range');
  const rangeDialog = page.getByRole('dialog', { name: 'Date range' });
  await rangeDialog.getByLabel('From').fill('2026-12-01T00:00');
  await rangeDialog.getByLabel('To').fill('2026-12-07T23:59');
  await applyFilter(page);

  await expect(
    page.getByRole('button', { name: 'Remove filter Entity ID: 5CDTF8NTNS' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', {
      name: 'Remove filter Date range: Dec 1, 12:00 AM – Dec 7, 11:59 PM',
    }),
  ).toBeVisible();
  const params = lastRecordsUrl(state).searchParams;
  expect(params.get('entityId')).toBe('5CDTF8NTNS');
  expect(Date.parse(params.get('from')!)).toBe(
    Date.parse('2026-12-01T05:00:00.000Z'),
  );
  expect(Date.parse(params.get('to')!)).toBe(
    Date.parse('2026-12-08T04:59:00.000Z'),
  );
  await expect(page.locator('thead th')).toHaveText([
    'Record',
    'What',
    'Entity or target',
    'Result',
    'Who',
    'When',
  ]);
  await expect(
    page.getByRole('heading', {
      name: 'No records match these filters',
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByText('Change or clear the filters to view records.'),
  ).toBeVisible();
  await expect(page.locator('.footer-count')).toHaveText(
    '0 matching records · Updated Dec 19, 10:45 AM',
  );
  await expect(page.locator('.footer-rows')).toHaveText('0 rows');
  await page
    .locator('.grid-message')
    .getByRole('button', { name: 'Clear filters' })
    .click();
  await expect(page.getByRole('cell', { name: /UPD-001/ })).toBeVisible();
  await expect(page.locator('.chip')).toHaveCount(0);
});

test('marks the rows stale after a failed refresh and clears it after a good Refresh', async ({
  page,
}) => {
  const state = await signIn(page);
  await page.goto('/audit-records');
  await expect(page.getByRole('cell', { name: /UPD-001/ })).toBeVisible();
  state.fail = 'http';
  await page
    .locator('.filter-row')
    .getByRole('button', { name: 'Refresh' })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Audit records are stale' }),
  ).toBeVisible();
  await expect(page.getByRole('cell', { name: /UPD-001/ })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  state.fail = 'none';
  await page
    .locator('.banner')
    .getByRole('button', { name: 'Refresh' })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Audit records are stale' }),
  ).toHaveCount(0);
});

test('G1: hides the navigation item and redirects without audit:read', async ({
  page,
}) => {
  await signIn(page, {
    grants: [
      { action: 'jobs:read', scope: { kind: 'platform' } },
      { action: 'devices:read', scope: { kind: 'platform' } },
    ],
  });
  await page.goto('/jobs');
  await expect(
    page.getByRole('heading', { name: 'Jobs', exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole('navigation', { name: 'Application navigation' })
      .getByRole('link', { name: 'Audit records' }),
  ).toHaveCount(0);
  await page.goto('/audit-records');
  await expect(page).toHaveURL(/\/account$/);
});

test('G2: an audit:read holder opens a job from the list link', async ({
  page,
}) => {
  await signIn(page);
  await page.goto('/audit-records');
  const link = page.getByRole('link', { name: 'Open details for job UPD-001' });
  await expect(link).toHaveAttribute('href', '/jobs/UPD-001');
  await link.click();
  await expect(page).toHaveURL(/\/jobs\/UPD-001$/);
  await expect(page.getByText('UPD-001').first()).toBeVisible();
});

test('an audit:read holder opens an account job from its row', async ({
  page,
}) => {
  const row = {
    ...job('UAC-004', 'move-users', {
      at: '2026-12-19T15:42:00.000Z',
      scope: { kind: 'devices', deviceCount: 1 },
      succeeded: 1,
      failed: 0,
      owner: lee,
      status: 'completed',
    }),
    entityType: 'user',
  };
  const answers = {
    '/api/audit/records': auditRecordPageSchema.parse({
      rows: [row],
      matching: 1,
      nextCursor: null,
      observedAt,
    }),
    '/api/jobs/UAC-004': jobDetailSchema.parse({
      ...upd001Detail,
      jobId: row.jobId,
      displayId: row.displayId,
      action: row.action,
      status: row.status,
      entityType: row.entityType,
      scope: row.scope,
      progress: { ...upd001Detail.progress, total: 1, succeeded: 1, failed: 0 },
      latestActivity: {
        ...upd001Detail.latestActivity,
        failed: { count: 0, operations: [] },
      },
    }),
    '/api/jobs/UAC-004/account-rows': jobAccountRowsPageSchema.parse({
      rows: [
        {
          operation: 1,
          userId: 'synthetic-user-1',
          userName: 'Avery Chen',
          primaryEmail: 'avery.chen@example.org',
          currentValue: '/Students',
          newValue: '/Former students',
          outcome: 'succeeded',
          failureText: null,
        },
      ],
      totals: {
        all: 1,
        succeeded: 1,
        failed: 0,
        unknown: 0,
        skipped: 0,
        cancelled: 0,
        pending: 0,
      },
      nextCursor: null,
    }),
  };
  await signIn(page);
  await page.route('**/api/**', (route) => {
    const json = Object.entries(answers).find(
      ([path]) => path === new URL(route.request().url()).pathname,
    )?.[1];
    return json ? route.fulfill({ json }) : route.fallback();
  });
  await page.goto('/audit-records');
  await expect(page.getByRole('row', { name: /UAC-004/ })).toContainText(
    'Move users',
  );
  await page
    .getByRole('link', { name: 'Open details for job UAC-004' })
    .press('Enter');
  await expect(page).toHaveURL(/\/jobs\/UAC-004$/);
  await expect(
    page.getByRole('heading', { name: 'UAC-004 · 1 user', exact: true }),
  ).toBeVisible();
  const table = page.getByRole('region', { name: 'Account results table' });
  await expect(table.locator('tbody tr')).toContainText([
    'avery.chen@example.org',
  ]);
  // An audit:read holder without users:read sees the name and no link to the user.
  await expect(table.getByRole('link')).toHaveCount(0);
});

test('G6: clears the previous person rows after another person signs in', async ({
  page,
}) => {
  const state = await signIn(page);
  await page.goto('/audit-records');
  await expect(page.getByRole('cell', { name: /UPD-001/ })).toBeVisible();
  state.identity = 'lee';
  state.delay = 600;
  await page
    .getByRole('button', { name: 'Review administrator', exact: true })
    .click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(
    page.getByRole('heading', { name: 'Sign in', exact: true }),
  ).toBeVisible();
  await page.goBack();
  await expect(
    page.getByRole('heading', { name: 'Loading records', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('UPD-001')).toHaveCount(0);
  await expect(page.getByRole('cell', { name: /REF-099/ })).toBeVisible();
  await expect(page.getByText('UPD-001')).toHaveCount(0);
});
