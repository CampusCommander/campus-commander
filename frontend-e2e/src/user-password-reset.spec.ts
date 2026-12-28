import { randomBytes, randomInt } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  expect,
  test,
  type Locator,
  type Page,
  type Route,
} from '@playwright/test';
import type {
  UserAccountActionEntry,
  UserDetail,
} from '@campus/application-contracts';
import { installLiveStreams } from './live-streams';
import { settleMenu } from './menu-settling';
import { clickTwice, readSession, settle } from './page-actions';
import { menuTextContrast, textContrast } from './ui-contrast';
import { expectFocusIndicator } from './ui-focus';
import { iconGap, textBox } from './ui-geometry';

/**
 * Card S4-F4: the Reset password dialog of one user, and the User Password Reset
 * row of the role editor.
 *
 * Every test sets trace, screenshot, and video to off. The shared configuration
 * records a trace on a retry, and a trace holds request bodies and page text.
 * Passwords in assertions are created at run time and compared with booleans.
 * Display captures use only the published example from the approved notes.
 */
const shots = process.env['S4F4_SHOTS'] ?? 'dist/s4-f4-shots';
const reports = process.env['S4F4_REPORT'] ?? 'dist/s4-f4-shots';
const collisionCheck = process.env['S4F4_COLLISION_CHECK'];
const noCopyBefore = process.env['PLAYWRIGHT_NO_COPY_PROMPT'];
test.beforeAll(() => {
  // Playwright still writes a page accessibility snapshot on failure. That file can hold
  // a typed value and a shown password. This flag suppresses it for every reset run,
  // including local and CI retries.
  process.env['PLAYWRIGHT_NO_COPY_PROMPT'] = '1';
  mkdirSync(shots, { recursive: true });
  mkdirSync(reports, { recursive: true });
});
test.afterAll(() => {
  if (noCopyBefore === undefined)
    delete process.env['PLAYWRIGHT_NO_COPY_PROMPT'];
  else process.env['PLAYWRIGHT_NO_COPY_PROMPT'] = noCopyBefore;
});
test.use({
  viewport: { width: 1440, height: 900 },
  timezoneId: 'America/New_York',
  trace: 'off',
  screenshot: 'off',
  video: 'off',
});

const USER_ID = '110000000000000000001';
const NAME = 'Amara Okafor';
const EMAIL = 'amara.okafor@example.org';
const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const EXAMPLE = 'Example-0O-1lI-Only';
const now = Date.now();
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const observedAt = at(-2);

const grants = [
  'users:read',
  'users:write',
  'users:reset-password',
  'jobs:read',
  'jobs:manage',
  'devices:read',
  'connection:diagnose',
  'connection:read',
  'customer:read',
  'schools:read',
  'platform-users:read',
  'platform-users:manage',
].map((action) => ({ action, scope: { kind: 'platform' } }));

const writerCoverage = [
  { action: 'devices:read', coverage: 'all' },
  { action: 'users:read', coverage: 'all' },
  { action: 'users:write', coverage: 'all' },
  { action: 'users:reset-password', coverage: 'all' },
  { action: 'jobs:read', coverage: 'all' },
  { action: 'jobs:manage', coverage: 'all' },
];

const catalog = {
  areas: [
    {
      area: 'devices',
      permissions: [
        ['devices:read', 'Device Read', []],
        ['devices:write', 'Device Write', ['devices:read']],
        ['devices:deprovision', 'Device Deprovision', ['devices:read']],
        ['devices:bulk-actions', 'Device Bulk Actions', ['devices:read']],
        ['devices:commands', 'Device Commands', ['devices:read']],
        ['devices:wipe', 'Device Wipe', ['devices:read']],
        ['devices:status', 'Device Status', ['devices:read']],
        ['devices:export', 'Device Export', ['devices:read']],
      ],
    },
    {
      area: 'users',
      permissions: [
        ['users:read', 'User Read', []],
        ['users:schema-manage', 'User Schema Manage', []],
        ['users:write', 'User Write', ['users:read']],
        ['users:bulk-actions', 'User Bulk Actions', ['users:read']],
        ['users:reset-password', 'User Password Reset', ['users:read']],
        ['users:export', 'User Export', ['users:read']],
      ],
    },
    {
      area: 'jobs',
      permissions: [
        ['jobs:read', 'Job Read', []],
        ['jobs:manage', 'Job Manage', ['jobs:read']],
      ],
    },
  ].map((area) => ({
    area: area.area,
    permissions: (area.permissions as [string, string, string[]][]).map(
      ([action, label, includes]) => ({
        action,
        label,
        includes,
        wholeDomain: action === 'users:schema-manage',
      }),
    ),
  })),
};
const rolePermissions = [
  'devices:read',
  'devices:write',
  'users:read',
  'users:write',
  'users:bulk-actions',
];

const categories = {
  categories: [
    {
      schemaId: 'schema-student',
      schemaName: 'Student',
      displayName: 'Student information',
      etag: '"student-etag"',
      fields: [
        {
          fieldId: 'Student.student_id',
          fieldName: 'student_id',
          displayName: 'Student ID',
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: null,
          holders: 1,
        },
      ],
      holders: 1,
      readAt: observedAt,
    },
    {
      schemaId: 'schema-staff',
      schemaName: 'Staff',
      displayName: 'Staff information',
      etag: '"staff-etag"',
      fields: [],
      holders: 0,
      readAt: observedAt,
    },
    {
      schemaId: 'schema-device',
      schemaName: 'Device',
      displayName: 'Device program',
      etag: '"device-etag"',
      fields: [],
      holders: 0,
      readAt: observedAt,
    },
  ],
  limits: {
    categories: 3,
    categoryLimit: 100,
    attributes: 1,
    attributeLimit: 100,
  },
  observedAt,
};

interface Reply {
  status: number;
  body: unknown;
}
type PostAnswer = (
  body: Record<string, unknown>,
  count: number,
) => Reply | Promise<Reply>;
type ReadAnswer = (path: string, count: number) => Reply | Promise<Reply>;

interface Fixture {
  person: { id: string; displayName: string };
  fullName: string;
  email: string;
  suspended: boolean;
  isAdmin: boolean;
  actionsMode: 'entries' | 'google-admin' | 'campus-admin' | 'no-reset';
  hasReset: boolean;
  postAnswer: PostAnswer;
  readAnswer: ReadAnswer;
  holdPost: { promise: Promise<void> } | null;
  abortPost: boolean;
  holdDetail: { promise: Promise<void> } | null;
  holdActions: { promise: Promise<void> } | null;
  posts: { body: Record<string, unknown> }[];
  reads: string[];
  requestUrls: string[];
  consoleLines: string[];
  detailReads: number;
  actionReads: number;
  detailOverride: Partial<UserDetail> | null;
}

function gate() {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const done = (): Reply => ({
  status: 200,
  body: { outcome: 'done', reason: null, refusal: null },
});
const running = (): Reply => ({
  status: 200,
  body: { outcome: 'running', reason: null, refusal: null },
});
const unknown = (reason = 'network-failure'): Reply => ({
  status: 200,
  body: { outcome: 'unknown', reason, refusal: null },
});

function newFixture(extra: Partial<Fixture> = {}): Fixture {
  return {
    person: {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      displayName: 'Review administrator',
    },
    fullName: NAME,
    email: EMAIL,
    suspended: false,
    isAdmin: false,
    actionsMode: 'entries',
    hasReset: true,
    postAnswer: () => done(),
    readAnswer: () => running(),
    holdPost: null,
    abortPost: false,
    holdDetail: null,
    holdActions: null,
    posts: [],
    reads: [],
    requestUrls: [],
    consoleLines: [],
    detailReads: 0,
    actionReads: 0,
    detailOverride: null,
    ...extra,
  };
}

function actionEntries(fixture: Fixture): UserAccountActionEntry[] {
  const base: UserAccountActionEntry[] = [
    { action: 'suspend', refusal: null },
    { action: 'move-org-unit', refusal: null },
    { action: 'sign-out', refusal: null },
    { action: 'require-password-change', refusal: null },
  ];
  if (fixture.actionsMode === 'no-reset' || !fixture.hasReset) return base;
  return [
    ...base,
    {
      action: 'reset-password',
      refusal:
        fixture.actionsMode === 'google-admin'
          ? 'google-administrator'
          : fixture.actionsMode === 'campus-admin'
            ? 'campus-commander-account'
            : null,
    },
  ];
}

function detailOf(fixture: Fixture): UserDetail {
  return {
    userId: USER_ID,
    primaryEmail: fixture.email,
    orgUnitPath: '/Students/High School',
    givenName: fixture.fullName.split(' ')[0] ?? 'Amara',
    familyName: fixture.fullName.split(' ').slice(1).join(' ') || 'Okafor',
    fullName: fixture.fullName,
    suspended: fixture.suspended,
    suspensionReason: fixture.suspended ? 'ADMIN' : null,
    archived: false,
    lastLoginTime: at(-120),
    creationTime: '2023-08-14T16:00:00.000Z',
    twoStepEnrolled: true,
    isAdmin: fixture.isAdmin,
    isDelegatedAdmin: fixture.isAdmin,
    department: null,
    title: null,
    aliases: [],
    customSchemas: { Student: { student_id: '000001' } },
    lastEntitySync: observedAt,
    stale: false,
    removedAt: null,
    recordVersion: 1,
    ...(fixture.detailOverride ?? {}),
  };
}

async function answer(route: Route, fixture: Fixture): Promise<void> {
  const request = route.request();
  const path = new URL(request.url()).pathname;
  const method = request.method();
  const json = (value: unknown, status = 200) =>
    route.fulfill({ status, json: value });
  if (path === '/api/application')
    return json({
      phase: 3,
      authenticationConfigured: true,
      version: 'development',
      build: 'client-review',
    });
  if (path === '/api/auth/session') {
    const sessionGrants = fixture.hasReset
      ? grants
      : grants.filter((entry) => entry.action !== 'users:reset-password');
    return json({
      identity: {
        id: fixture.person.id,
        displayName: fixture.person.displayName,
        permissionVersion: 1,
        permissions: [],
        grants: sessionGrants,
        assetCoverage: writerCoverage.filter(
          (entry) =>
            fixture.hasReset || entry.action !== 'users:reset-password',
        ),
        preferences: { theme: 'system', navigationCollapsed: false },
      },
      csrfToken: 'a'.repeat(64),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
  }
  if (path === '/api/access/me')
    return json({
      assetCoverage: writerCoverage.filter(
        (entry) => fixture.hasReset || entry.action !== 'users:reset-password',
      ),
      scopeRevision: 1,
      assignments: [],
    });
  if (path === '/api/auth/preferences')
    return json(request.postDataJSON() ?? {});
  if (path === '/api/customer') return json({ customer: null });
  if (path === '/api/google-connection') return json({ connection: null });
  if (path === '/api/google-connection/health') return json({ health: null });
  if (path === '/api/jobs/activity') return json({ summary: null });
  if (path === '/api/users/sync')
    return json({
      sync: {
        customerId: 'C0123456',
        generation: 1,
        status: 'ready',
        observedAt,
        userCount: 1,
        failure: null,
        startedAt: null,
        checkedAt: null,
        stale: false,
      },
    });
  if (path === '/api/users/attribute-categories') return json(categories);
  if (path === '/api/users/org-units')
    return json({ orgUnits: [{ path: '/Students/High School', users: 1 }] });
  if (path === '/api/users/query')
    return json({
      page: {
        rows: [],
        matching: 0,
        total: 0,
        observedAt,
        refreshJobId: null,
      },
    });
  if (path === '/api/users/freshness')
    return json({ freshness: { stale: 0, refreshing: false } });
  if (path === '/api/users/selection')
    return json({
      selection: {
        terms: [],
        added: 0,
        excluded: 0,
        selectedCount: 0,
        expiredAt: null,
      },
    });
  if (path === `/api/users/${USER_ID}/account-actions`) {
    fixture.actionReads += 1;
    if (fixture.holdActions) await fixture.holdActions.promise;
    return json({ actions: actionEntries(fixture) });
  }
  if (path === `/api/users/${USER_ID}`) {
    fixture.detailReads += 1;
    if (fixture.holdDetail) await fixture.holdDetail.promise;
    return json({ user: detailOf(fixture) });
  }
  if (path === '/api/users/password-resets' && method === 'POST') {
    const body = request.postDataJSON() as Record<string, unknown>;
    fixture.posts.push({ body });
    if (fixture.abortPost) {
      await route.abort('connectionreset');
      return;
    }
    if (fixture.holdPost) await fixture.holdPost.promise;
    const reply = await fixture.postAnswer(body, fixture.posts.length);
    return route.fulfill({ status: reply.status, json: reply.body });
  }
  if (/^\/api\/users\/password-resets\/[^/]+$/.test(path) && method === 'GET') {
    fixture.reads.push(path);
    const reply = await fixture.readAnswer(path, fixture.reads.length);
    return route.fulfill({ status: reply.status, json: reply.body });
  }
  if (path === '/api/access/permissions') return json(catalog);
  if (path === '/api/access/roles' && method === 'GET')
    return json({
      items: [
        {
          roleId: '11111111-1111-4111-8111-111111111101',
          name: 'Asset Super Admin',
          builtin: 'asset-super-admin',
          permissionCount: 17,
          assignmentCount: 1,
          revision: 1,
        },
        {
          roleId: ROLE_ID,
          name: 'Building Technician',
          builtin: null,
          permissionCount: rolePermissions.length,
          assignmentCount: 1,
          revision: 3,
        },
      ],
    });
  if (path === `/api/access/roles/${ROLE_ID}` && method === 'GET')
    return json({
      roleId: ROLE_ID,
      name: 'Building Technician',
      builtin: null,
      revision: 3,
      permissions: rolePermissions,
      coverage: rolePermissions,
    });
  if (path === '/api/access/roles' && method === 'POST')
    return json({ receiptId: 'x', correlationId: 'y' }, 201);
  if (path === '/api/access/collections') return json({ items: [] });
  if (path === '/api/access/assignments')
    return json({ items: [], nextOffset: null, total: 0 });
  return json({}, 404);
}

async function install(page: Page, fixture: Fixture): Promise<void> {
  await installLiveStreams(page);
  page.on('request', (request) => fixture.requestUrls.push(request.url()));
  page.on('console', (message) => fixture.consoleLines.push(message.text()));
  await page.route('**/api/**', (route) => answer(route, fixture));
}

async function openDetails(
  page: Page,
  fixture: Fixture,
  width = 1440,
  theme: 'light' | 'dark' = 'light',
  height?: number,
): Promise<void> {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await install(page, fixture);
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await page.setViewportSize({
    width,
    height: height ?? (width === 320 ? 800 : 900),
  });
  await page.goto(`/users/${USER_ID}`);
  await expectVisible(
    page.getByRole('heading', { name: fixture.fullName, exact: true }),
  );
  await page.evaluate(() => document.fonts.ready);
  await settle(page);
}

async function openMenu(page: Page): Promise<Locator> {
  const trigger = page.locator('.actions-menu button');
  await expectVisible(trigger);
  await trigger.click();
  const menu = page.locator('.mat-mdc-menu-panel');
  await expectVisible(menu);
  await settleMenu(menu);
  return menu;
}

async function resetDialog(page: Page): Promise<Locator> {
  const menu = await openMenu(page);
  await menu.locator('[mat-menu-item]', { hasText: 'Reset password' }).click();
  await expectHidden(menu);
  const dialog = page.getByRole('dialog');
  await expectVisible(dialog);
  await expectVisible(
    dialog.getByRole('heading', { name: 'Reset password', exact: true }),
  );
  return dialog;
}

async function chooseTyped(dialog: Locator): Promise<void> {
  await dialog
    .locator('mat-radio-button', { hasText: 'Enter a password' })
    .click();
  await expectVisible(dialog.locator('input[matinput]'));
}

type CdpSession = Awaited<
  ReturnType<ReturnType<Page['context']>['newCDPSession']>
>;
const cdpSessions = new WeakMap<Page, CdpSession>();

async function cdpFor(page: Page): Promise<CdpSession> {
  let session = cdpSessions.get(page);
  if (!session) {
    session = await page.context().newCDPSession(page);
    cdpSessions.set(page, session);
  }
  return session;
}

const punctuationKeys: Record<string, { code: string; keyCode: number }> = {
  ' ': { code: 'Space', keyCode: 32 },
  '-': { code: 'Minus', keyCode: 189 },
  _: { code: 'Minus', keyCode: 189 },
  '=': { code: 'Equal', keyCode: 187 },
  '+': { code: 'Equal', keyCode: 187 },
  '.': { code: 'Period', keyCode: 190 },
  ',': { code: 'Comma', keyCode: 188 },
  '/': { code: 'Slash', keyCode: 191 },
  ';': { code: 'Semicolon', keyCode: 186 },
  ':': { code: 'Semicolon', keyCode: 186 },
  "'": { code: 'Quote', keyCode: 222 },
  '"': { code: 'Quote', keyCode: 222 },
  '[': { code: 'BracketLeft', keyCode: 219 },
  ']': { code: 'BracketRight', keyCode: 221 },
  '\\': { code: 'Backslash', keyCode: 220 },
  '|': { code: 'Backslash', keyCode: 220 },
  '`': { code: 'Backquote', keyCode: 192 },
  '~': { code: 'Backquote', keyCode: 192 },
  '!': { code: 'Digit1', keyCode: 49 },
  '@': { code: 'Digit2', keyCode: 50 },
  '#': { code: 'Digit3', keyCode: 51 },
  $: { code: 'Digit4', keyCode: 52 },
  '%': { code: 'Digit5', keyCode: 53 },
  '^': { code: 'Digit6', keyCode: 54 },
  '&': { code: 'Digit7', keyCode: 55 },
  '*': { code: 'Digit8', keyCode: 56 },
  '(': { code: 'Digit9', keyCode: 57 },
  ')': { code: 'Digit0', keyCode: 48 },
  '<': { code: 'Comma', keyCode: 188 },
  '>': { code: 'Period', keyCode: 190 },
  '?': { code: 'Slash', keyCode: 191 },
};

function keyDescription(char: string): { code: string; keyCode: number } {
  if (/[a-zA-Z]/.test(char))
    return {
      code: `Key${char.toUpperCase()}`,
      keyCode: char.toUpperCase().charCodeAt(0),
    };
  if (/[0-9]/.test(char))
    return { code: `Digit${char}`, keyCode: char.charCodeAt(0) };
  const known = punctuationKeys[char];
  if (known) return known;
  throw new Error('unsupported key for keyboard typing');
}

/** Send key events through CDP so no Playwright action title holds a character. */
async function typeWithKeyEvents(page: Page, text: string): Promise<void> {
  const session = await cdpFor(page);
  for (const char of text) {
    const key = keyDescription(char);
    await session.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: char,
      code: key.code,
      text: char,
      unmodifiedText: char,
      windowsVirtualKeyCode: key.keyCode,
    });
    await session.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: char,
      code: key.code,
      windowsVirtualKeyCode: key.keyCode,
    });
  }
}

/** Insert the value through CDP, because a Playwright fill or type records its argument. */
async function typePassword(dialog: Locator, value: string): Promise<void> {
  const input = dialog.locator('input[matinput]');
  await input.fill('');
  const session = await cdpFor(dialog.page());
  await session.send('Input.insertText', { text: value });
  await expect
    .poll(async () => (await input.inputValue()).length, 'password length')
    .toBe(value.length);
}

async function submitReset(dialog: Locator): Promise<void> {
  await dialog
    .getByRole('button', { name: 'Reset password', exact: true })
    .click();
}

/** Compare text with a boolean, so a failure never prints the received text. */
async function expectText(
  locator: Locator,
  expected: string,
  label = 'text matches',
): Promise<void> {
  await expect
    .poll(
      async () => {
        const texts = await locator.allTextContents();
        const actual = (texts[0] ?? '').replace(/\s+/g, ' ').trim();
        return actual === expected;
      },
      { message: label },
    )
    .toBe(true);
}

async function expectContains(
  locator: Locator,
  expected: string,
  label = 'text contains',
): Promise<void> {
  await expect
    .poll(
      async () => {
        const texts = await locator.allTextContents();
        const actual = (texts[0] ?? '').replace(/\s+/g, ' ').trim();
        return actual.includes(expected);
      },
      { message: label },
    )
    .toBe(true);
}

/** Wait with a boolean so a failure never writes a page snapshot of the dialog. */
async function expectVisible(
  locator: Locator,
  label = 'element visible',
  timeout = 5_000,
): Promise<void> {
  await expect
    .poll(() => locator.isVisible(), { message: label, timeout })
    .toBe(true);
}

async function expectHidden(
  locator: Locator,
  label = 'element hidden',
  timeout = 5_000,
): Promise<void> {
  await expect
    .poll(() => locator.isVisible(), { message: label, timeout })
    .toBe(false);
}

async function expectDisabled(
  locator: Locator,
  label = 'element disabled',
): Promise<void> {
  await expect.poll(() => locator.isDisabled(), label).toBe(true);
}

async function expectChecked(
  locator: Locator,
  expected: boolean,
  label = 'checkbox state',
): Promise<void> {
  await expect.poll(() => locator.isChecked(), label).toBe(expected);
}

async function expectCount(
  locator: Locator,
  expected: number,
  label = 'element count',
): Promise<void> {
  await expect.poll(() => locator.count(), label).toBe(expected);
}

async function expectFieldValue(
  locator: Locator,
  expected: string,
  label = 'field value',
): Promise<void> {
  await expect
    .poll(async () => (await locator.inputValue()) === expected, label)
    .toBe(true);
}

async function focusInsideDialog(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const active = document.activeElement;
    return Boolean(dialog && active && dialog.contains(active));
  });
}

/** The modal keeps focus inside after an ignored click, also after Tab and Shift+Tab. */
async function expectDialogFocus(page: Page, label: string): Promise<void> {
  expect(
    await focusInsideDialog(page),
    `${label}: focus stays inside the dialog`,
  ).toBe(true);
  await page.keyboard.press('Tab');
  expect(
    await focusInsideDialog(page),
    `${label}: focus stays inside after Tab`,
  ).toBe(true);
  await page.keyboard.press('Shift+Tab');
  expect(
    await focusInsideDialog(page),
    `${label}: focus stays inside after Shift+Tab`,
  ).toBe(true);
}

function runtimePassword(length = 16): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let out = '';
  for (let index = 0; index < length; index++)
    out += alphabet[randomInt(alphabet.length)];
  return out;
}

function contains(text: string, secret: string): boolean {
  return text.includes(secret);
}

async function secretPlaces(
  page: Page,
  fixture: Fixture,
  secret: string,
): Promise<Record<string, boolean>> {
  const pagePlaces = await page.evaluate((value) => {
    const inputs = [...document.querySelectorAll('input')].some((input) =>
      input.value.includes(value),
    );
    const storages: Record<string, string[]> = {
      sessionStorage: [],
      localStorage: [],
    };
    for (const [name, store] of [
      ['sessionStorage', sessionStorage],
      ['localStorage', localStorage],
    ] as const) {
      for (let index = 0; index < store.length; index++) {
        const key = store.key(index) ?? '';
        storages[name]!.push(`${key}=${store.getItem(key) ?? ''}`);
      }
    }
    return {
      html: document.documentElement.outerHTML.includes(value),
      inputs,
      url: location.href.includes(value),
      history: JSON.stringify(history.state ?? null).includes(value),
      sessionStorage: storages['sessionStorage']!.some((entry) =>
        entry.includes(value),
      ),
      localStorage: storages['localStorage']!.some((entry) =>
        entry.includes(value),
      ),
      cookie: document.cookie.includes(value),
      title: document.title.includes(value),
    };
  }, secret);
  return {
    ...pagePlaces,
    console: fixture.consoleLines.some((line) => contains(line, secret)),
    requestUrl: fixture.requestUrls.some((url) => contains(url, secret)),
  };
}

function expectNoSecret(places: Record<string, boolean>, where: string): void {
  for (const [name, found] of Object.entries(places)) {
    expect(found, `${where}: ${name} holds the password`).toBe(false);
  }
}

async function shot(page: Page, name: string): Promise<void> {
  await page.mouse.move(8, 892).catch(() => undefined);
  await page.waitForTimeout(50);
  await page.screenshot({
    path: join(shots, `${name}.png`),
    animations: 'disabled',
    caret: 'hide',
  });
}

const collisionReports: Record<string, unknown> = {};

async function collision(page: Page, state: string): Promise<void> {
  if (!collisionCheck) return;
  const { inspectState } = await import(pathToFileURL(collisionCheck).href);
  const result = await page.evaluate(inspectState, { rootsSelector: 'body' });
  collisionReports[state] = result;
  expect(result.overlaps, state).toEqual([]);
  expect(result.tightPairs, state).toEqual([]);
  expect(
    (result.clipped as { container: string }[]).filter(
      (item) => item.container !== 'thead',
    ),
    state,
  ).toEqual([]);
}

async function contrastAt(locator: Locator, label: string): Promise<void> {
  await expectVisible(locator, `${label} visible`);
  expect(
    await textContrast(locator),
    `${label} contrast`,
  ).toBeGreaterThanOrEqual(4.5);
}

async function measureFirstStep(
  dialog: Locator,
  width: number,
  theme: string,
): Promise<void> {
  const narrow = width <= 599;
  const box = await dialog.evaluate(
    (section, { narrow, theme }) => {
      const r = (selector: string) => {
        const element = section.querySelector<HTMLElement>(selector);
        if (!element) return null;
        const b = element.getBoundingClientRect();
        const s = getComputedStyle(element);
        return {
          x: b.x,
          y: b.y,
          width: b.width,
          height: b.height,
          paddingTop: s.paddingTop,
          paddingBottom: s.paddingBottom,
          paddingLeft: s.paddingLeft,
          paddingRight: s.paddingRight,
          marginTop: s.marginTop,
          marginBottom: s.marginBottom,
          gap: s.gap,
          rowGap: s.rowGap,
          fontSize: s.fontSize,
          lineHeight: s.lineHeight,
          fontWeight: s.fontWeight,
          borderWidth: s.borderTopWidth,
          borderRadius: s.borderTopLeftRadius,
          color: s.color,
        };
      };
      const radio = section.querySelector<HTMLElement>(
        'mat-radio-button.option-card',
      );
      const radioTarget = radio?.querySelector<HTMLElement>('.mdc-radio');
      const checkbox = section.querySelector<HTMLElement>('.next-choice');
      const checkboxBox = section.querySelector<HTMLElement>(
        '.next-choice .mdc-checkbox',
      );
      const text = section.querySelector<HTMLElement>(
        'mat-radio-button.option-card .mdc-label',
      );
      const labelRect = (element: Element | null | undefined) =>
        element ? element.getBoundingClientRect() : null;
      const radioRect = labelRect(radioTarget);
      const radioTextRect = labelRect(text);
      const checkboxTarget = labelRect(checkboxBox);
      const checkboxText = [
        ...section.querySelectorAll<HTMLElement>('.next-choice .mdc-label'),
      ].at(-1);
      const checkboxTextRect = labelRect(checkboxText);
      const indicatorRect = labelRect(
        checkboxBox?.querySelector<HTMLElement>('.mdc-checkbox__background'),
      );
      const hitRect = labelRect(
        checkboxBox?.querySelector<HTMLElement>(
          '.mdc-checkbox__native-control',
        ),
      );
      return {
        width: section.getBoundingClientRect().width,
        x: section.getBoundingClientRect().x,
        head: r('.export-head'),
        title: r('#reset-password-title'),
        sub: r('.export-sub'),
        body: r('.export-body'),
        step: r('.first-step'),
        plain: r('.first-step > .plain'),
        group: r('.group'),
        listLabel: r('.list-label'),
        cards: [
          ...section.querySelectorAll<HTMLElement>(
            'mat-radio-button.option-card',
          ),
        ].map((element) => {
          const b = element.getBoundingClientRect();
          const s = getComputedStyle(element);
          return {
            height: b.height,
            border: s.borderTopWidth,
            radius: s.borderTopLeftRadius,
            paddingLeft: s.paddingLeft,
            paddingRight: s.paddingRight,
          };
        }),
        radioGroupGap: getComputedStyle(
          section.querySelector<HTMLElement>('mat-radio-group')!,
        ).rowGap,
        radioX: radioRect?.x ?? 0,
        radioY: radioRect?.y ?? 0,
        radioW: radioRect?.width ?? 0,
        radioH: radioRect?.height ?? 0,
        radioTextX: radioTextRect?.x ?? 0,
        radioCenterDelta: Math.abs(
          (radioRect?.y ?? 0) +
            (radioRect?.height ?? 0) / 2 -
            ((radioTextRect?.y ?? 0) + (radioTextRect?.height ?? 0) / 2),
        ),
        checkbox: r('.next-choice'),
        checkboxX: checkboxTarget?.x ?? 0,
        checkboxRowHeight: checkbox?.getBoundingClientRect().height ?? 0,
        checkboxTargetW: checkboxTarget?.width ?? 0,
        checkboxTargetH: checkboxTarget?.height ?? 0,
        checkboxIndicatorW: indicatorRect?.width ?? 0,
        checkboxIndicatorH: indicatorRect?.height ?? 0,
        checkboxHitW: hitRect?.width ?? 0,
        checkboxHitH: hitRect?.height ?? 0,
        checkboxTextX: checkboxTextRect?.x ?? 0,
        checkboxCenterDelta: Math.abs(
          (checkboxTarget?.y ?? 0) +
            (checkboxTarget?.height ?? 0) / 2 -
            ((checkboxTextRect?.y ?? 0) + (checkboxTextRect?.height ?? 0) / 2),
        ),
        checkboxFont: checkboxText
          ? getComputedStyle(checkboxText).fontSize
          : '',
        checkboxLine: checkboxText
          ? getComputedStyle(checkboxText).lineHeight
          : '',
        actions: r('.export-actions'),
        actionButtons: [
          ...section.querySelectorAll<HTMLButtonElement>(
            '.export-actions button',
          ),
        ].map((button) => {
          const b = button.getBoundingClientRect();
          return {
            label: (button.textContent ?? '').replace(/\s+/g, ' ').trim(),
            primary: button.classList.contains('mat-mdc-unelevated-button'),
            x: b.x,
            y: b.y,
            width: b.width,
            height: b.height,
          };
        }),
        narrow,
        theme,
      };
    },
    { narrow, theme },
  );
  if (width === 1440) {
    expect(box.width).toBeCloseTo(480, 0);
    expect(box.head?.height).toBeCloseTo(88, 0);
    expect(box.head?.paddingLeft).toBe('24px');
    expect(box.head?.paddingRight).toBe('16px');
    expect(box.head?.paddingTop).toBe('16px');
    expect(box.head?.paddingBottom).toBe('16px');
    expect(box.title?.fontSize).toBe('24px');
    expect(box.title?.lineHeight).toBe('32px');
    expect(box.sub?.fontSize).toBe('14px');
    expect(box.sub?.lineHeight).toBe('20px');
    expect(box.sub?.marginTop).toBe('4px');
    expect(box.body?.paddingLeft).toBe('24px');
    expect(box.body?.paddingRight).toBe('24px');
    expect(box.body?.paddingBottom).toBe('24px');
    expect(box.step?.paddingTop).toBe('8px');
    expect(box.step?.gap).toBe('16px');
    expect(box.actions?.paddingTop).toBe('16px');
    expect(box.actions?.paddingBottom).toBe('16px');
    expect(box.actions?.paddingLeft).toBe('24px');
    expect(box.actions?.paddingRight).toBe('24px');
    expect(box.actions?.gap).toBe('8px');
  } else {
    expect(box.width).toBeCloseTo(304, 0);
    expect(box.x).toBeCloseTo(8, 0);
    expect(box.head?.height).toBeCloseTo(76, 0);
    expect(box.head?.paddingTop).toBe('8px');
    expect(box.head?.paddingLeft).toBe('12px');
    expect(box.head?.paddingRight).toBe('12px');
    expect(box.head?.gap).toBe('8px');
    expect(box.title?.fontSize).toBe('20px');
    expect(box.title?.lineHeight).toBe('24px');
    expect(box.sub?.fontSize).toBe('12px');
    expect(box.sub?.lineHeight).toBe('16px');
    expect(box.sub?.marginTop).toBe('4px');
    expect(box.body?.paddingLeft).toBe('12px');
    expect(box.body?.paddingRight).toBe('12px');
    expect(box.body?.paddingBottom).toBe('8px');
    expect(box.actions?.paddingTop).toBe('12px');
    expect(box.actions?.paddingBottom).toBe('12px');
    expect(box.actions?.paddingLeft).toBe('12px');
    expect(box.actions?.paddingRight).toBe('12px');
    expect(box.actions?.gap).toBe('8px');
    expect(
      Number.parseFloat(box.actions?.height ?? '0'),
    ).toBeGreaterThanOrEqual(0);
    const primary = box.actionButtons.find((button) => button.primary);
    const secondary = box.actionButtons.find((button) => !button.primary);
    expect(primary?.label).toBe('Reset password');
    expect(primary?.x).toBeCloseTo(20, 0);
    expect(primary?.width).toBeCloseTo(280, 0);
    expect(primary?.height).toBeCloseTo(40, 0);
    expect(secondary?.label).toBe('Cancel');
    expect(
      secondary !== undefined &&
        primary !== undefined &&
        secondary.y + secondary.height <= primary.y + 1,
      'Cancel stays off the primary row at 320 px',
    ).toBe(true);
  }
  expect(box.plain?.marginTop).toBe('0px');
  expect(box.plain?.marginBottom).toBe('0px');
  expect(box.plain?.fontSize).toBe('14px');
  expect(box.plain?.lineHeight).toBe('20px');
  expect(box.listLabel?.fontSize).toBe('12px');
  expect(box.listLabel?.lineHeight).toBe('16px');
  expect(box.listLabel?.fontWeight).toBe('500');
  expect(box.listLabel?.marginBottom).toBe('8px');
  expect(box.radioGroupGap).toBe('8px');
  for (const card of box.cards) {
    expect(card.height).toBeCloseTo(48, 0);
    expect(card.border).toBe('1px');
    expect(card.radius).toBe('4px');
    expect(card.paddingLeft).toBe('4px');
    expect(card.paddingRight).toBe('16px');
  }
  expect(box.radioW).toBeCloseTo(40, 0);
  expect(box.radioH).toBeCloseTo(40, 0);
  expect(box.radioTextX - (box.radioX + box.radioW)).toBeCloseTo(4, 0);
  expect(box.radioCenterDelta).toBeLessThanOrEqual(1);
  expect(box.checkboxRowHeight).toBeCloseTo(40, 0);
  expect(box.checkboxIndicatorW).toBeCloseTo(18, 0);
  expect(box.checkboxIndicatorH).toBeCloseTo(18, 0);
  expect(box.checkboxHitW).toBeCloseTo(48, 0);
  expect(box.checkboxHitH).toBeCloseTo(48, 0);
  expect(box.checkboxTextX - (box.checkboxX + box.checkboxTargetW)).toBeCloseTo(
    4,
    0,
  );
  expect(box.checkboxCenterDelta).toBeLessThanOrEqual(1);
  expect(box.checkboxFont).toBe('12.25px');
  expect(box.checkboxLine).toBe('17.5px');
  expect(box.checkboxX - (box.group?.x ?? 0)).toBeCloseTo(-11, 0);
}

async function measureTypedInvalid(
  dialog: Locator,
  width: number,
): Promise<void> {
  const metrics = await dialog.evaluate((section) => {
    const field = section.querySelector<HTMLElement>('.pw-field');
    const error = section.querySelector<HTMLElement>('.field-error');
    const label = section.querySelector<HTMLElement>('mat-label');
    const floating = section.querySelector<HTMLElement>(
      '.mat-mdc-floating-label',
    );
    const input = section.querySelector<HTMLElement>('input[matinput]');
    const wrapper = section.querySelector<HTMLElement>(
      '.mat-mdc-text-field-wrapper',
    );
    const r = (element: HTMLElement | null) => {
      if (!element) return null;
      const b = element.getBoundingClientRect();
      const s = getComputedStyle(element);
      return {
        x: b.x,
        width: b.width,
        height: b.height,
        fontSize: s.fontSize,
        lineHeight: s.lineHeight,
        marginTop: s.marginTop,
        color: s.color,
        paddingLeft: s.paddingLeft,
        paddingRight: s.paddingRight,
      };
    };
    return {
      field: r(field),
      error: r(error),
      label: r(label),
      input: r(input),
      wrapper: r(wrapper),
      labelColor: label ? getComputedStyle(label).color : '',
      secondaryColor: section.querySelector('.export-sub')
        ? getComputedStyle(section.querySelector('.export-sub')!).color
        : '',
      labelTransform: floating ? getComputedStyle(floating).transform : '',
      errorColor: error ? getComputedStyle(error).color : '',
      fieldWidth: field?.getBoundingClientRect().width ?? 0,
      fieldHeight: field?.getBoundingClientRect().height ?? 0,
    };
  });
  if (width === 1440) {
    expect(metrics.fieldWidth).toBeCloseTo(432, 0);
    expect(metrics.fieldHeight).toBeCloseTo(56, 0);
    expect(metrics.label?.fontSize).toBe('14px');
    const scale =
      metrics.labelTransform.startsWith('matrix(') === true
        ? Number.parseFloat(
            metrics.labelTransform.slice(7).split(',')[0] ?? '1',
          )
        : 1;
    expect(scale).toBeCloseTo(0.75, 2);
    expect(metrics.input?.fontSize).toBe('14px');
    expect(metrics.input?.lineHeight).toBe('21px');
    expect(metrics.wrapper?.paddingLeft).toBe('16px');
    expect(metrics.wrapper?.paddingRight).toBe('16px');
    expect((metrics.input?.x ?? 0) - (metrics.field?.x ?? 0)).toBe(16);
  }
  expect(metrics.error?.fontSize).toBe('12px');
  expect(metrics.error?.lineHeight).toBe('16px');
  expect(metrics.error?.marginTop).toBe('4px');
  expect(metrics.errorColor).toBe(metrics.labelColor);
}

async function measureDone(dialog: Locator, width: number): Promise<void> {
  const metrics = await dialog.evaluate((section) => {
    const r = (selector: string) => {
      const element = section.querySelector<HTMLElement>(selector);
      if (!element) return null;
      const b = element.getBoundingClientRect();
      const s = getComputedStyle(element);
      return {
        width: b.width,
        height: b.height,
        x: b.x,
        y: b.y,
        paddingTop: s.paddingTop,
        paddingBottom: s.paddingBottom,
        paddingLeft: s.paddingLeft,
        paddingRight: s.paddingRight,
        gap: s.gap,
        borderWidth: s.borderTopWidth,
        borderLeftWidth: s.borderLeftWidth,
        radius: s.borderTopLeftRadius,
        fontSize: s.fontSize,
        lineHeight: s.lineHeight,
        fontFamily: s.fontFamily,
        marginTop: s.marginTop,
        marginBottom: s.marginBottom,
        color: s.color,
        flexWrap: s.flexWrap,
        alignItems: s.alignItems,
        columnGap: s.columnGap,
        rowGap: s.rowGap,
        overflowWrap: s.overflowWrap,
        userSelect: s.userSelect,
      };
    };
    const secret = section.querySelector<HTMLElement>('.secret');
    const copy = section.querySelector<HTMLElement>('.copy-button');
    const dd = section.querySelector<HTMLElement>('.secret dd');
    return {
      result: r('.result-line'),
      resultIcon: r('.result-line .material-symbols-outlined'),
      secret: r('.secret'),
      secretText: r('.secret-text'),
      dt: r('.secret dt'),
      dd: r('.secret dd'),
      copy: r('.copy-button'),
      copyIcon: r('.copy-button .material-symbols-outlined'),
      warn: r('.warn-block'),
      warnIcon: r('.warn-block .material-symbols-outlined'),
      warnText: r('.warn-block p'),
      next: r('.step > .plain'),
      doneButton: r('.export-actions button'),
      dialogWidth: section.getBoundingClientRect().width,
      secretBottom: secret?.getBoundingClientRect().bottom ?? 0,
      copyBottom: copy?.getBoundingClientRect().bottom ?? 0,
      secretLeft: secret?.getBoundingClientRect().left ?? 0,
      secretRight: secret?.getBoundingClientRect().right ?? 0,
      copyLeft: copy?.getBoundingClientRect().left ?? 0,
      copyRight: copy?.getBoundingClientRect().right ?? 0,
      copyTop: copy?.getBoundingClientRect().top ?? 0,
      ddWidth: dd?.getBoundingClientRect().width ?? 0,
      ddScrollWidth: dd?.scrollWidth ?? 0,
      ddClientWidth: dd?.clientWidth ?? 0,

      ddBottom: dd?.getBoundingClientRect().bottom ?? 0,
      iconText: (() => {
        const icon = section.querySelector<HTMLElement>(
          '.result-line .material-symbols-outlined',
        );
        const text = section.querySelector<HTMLElement>(
          '.result-line span:last-child',
        );
        if (!icon || !text) return null;
        const range = document.createRange();
        range.selectNodeContents(text);
        const first = range.getClientRects()[0] ?? text.getBoundingClientRect();
        const ir = icon.getBoundingClientRect();
        return {
          gap: first.left - ir.right,
          centerDelta: Math.abs(
            ir.top + ir.height / 2 - (first.top + first.height / 2),
          ),
          iconW: ir.width,
          iconH: ir.height,
        };
      })(),
    };
  });
  expect(metrics.result?.fontSize).toBe('14px');
  expect(metrics.result?.lineHeight).toBe('20px');
  expect(metrics.result?.height).toBeCloseTo(20, 0);
  expect(metrics.iconText?.iconW).toBeCloseTo(18, 0);
  expect(metrics.iconText?.iconH).toBeCloseTo(18, 0);
  expect(metrics.iconText?.gap).toBeGreaterThanOrEqual(4);
  expect(Math.abs((metrics.iconText?.gap ?? 0) - 4)).toBeLessThanOrEqual(1);
  expect(metrics.iconText?.centerDelta).toBeLessThanOrEqual(1);
  expect(metrics.secret?.paddingTop).toBe('12px');
  expect(metrics.secret?.paddingBottom).toBe('12px');
  expect(metrics.secret?.paddingLeft).toBe('16px');
  expect(metrics.secret?.paddingRight).toBe('16px');
  expect(metrics.secret?.gap).toBe('12px');
  expect(metrics.secret?.borderWidth).toBe('1px');
  expect(metrics.secret?.radius).toBe('4px');
  expect(metrics.dt?.fontSize).toBe('12px');
  expect(metrics.dt?.lineHeight).toBe('16px');
  expect(metrics.dd?.fontSize).toBe('18px');
  expect(metrics.dd?.lineHeight).toBe('24px');
  expect(metrics.dd?.fontFamily).toContain('Roboto Mono');
  expect(metrics.dd?.marginTop).toBe('4px');
  expect(metrics.dd?.overflowWrap).toBe('anywhere');
  expect(metrics.dd?.userSelect).toBe('all');
  expect(metrics.ddScrollWidth).toBeLessThanOrEqual(metrics.ddClientWidth + 1);
  expect(metrics.dd?.height).toBeLessThanOrEqual(120);
  expect(metrics.copy?.height).toBeCloseTo(40, 0);
  expect(metrics.copy?.paddingLeft).toBe('24px');
  expect(metrics.copy?.paddingRight).toBe('24px');
  expect(metrics.copyIcon?.fontSize).toBe('15.75px');
  expect(metrics.copyIcon?.width).toBeGreaterThan(14);
  expect(metrics.copyIcon?.height).toBeGreaterThan(14);
  expect(metrics.warn?.paddingTop).toBe('12px');
  expect(metrics.warn?.paddingBottom).toBe('12px');
  expect(metrics.warn?.paddingLeft).toBe('16px');
  expect(metrics.warn?.paddingRight).toBe('16px');
  expect(metrics.warn?.gap).toBe('8px');
  expect(metrics.warn?.borderLeftWidth).toBe('3px');
  expect(metrics.warn?.radius).toBe('4px');
  expect(metrics.warnIcon?.fontSize).toBe('20px');
  expect(metrics.warnText?.fontSize).toBe('14px');
  expect(metrics.warnText?.lineHeight).toBe('20px');
  expect(metrics.next?.fontSize).toBe('14px');
  expect(metrics.next?.lineHeight).toBe('20px');
  expect(metrics.next?.marginTop).toBe('0px');
  expect(metrics.next?.marginBottom).toBe('0px');
  expect(metrics.copy?.width).toBeCloseTo(149.84, 0);
  expect(metrics.copyIcon?.fontSize).toBe('15.75px');
  expect((metrics.copyIcon?.x ?? 0) - (metrics.copy?.x ?? 0)).toBeCloseTo(
    17,
    0,
  );
  const resultLocator = dialog.locator('.result-line');
  const resultIcon = resultLocator.locator('.material-symbols-outlined');
  expect(Math.abs((await iconGap(resultLocator)) - 4)).toBeLessThanOrEqual(1);
  const resultTextBox = await textBox(resultLocator);
  const resultIconCenter = await resultIcon.evaluate((icon) => {
    const box = icon.getBoundingClientRect();
    return box.top + box.height / 2;
  });
  expect(Math.abs(resultTextBox.center - resultIconCenter)).toBeLessThanOrEqual(
    1,
  );
  const copyLocator = dialog.locator('.copy-button');
  expect(Math.abs((await iconGap(copyLocator)) - 8)).toBeLessThanOrEqual(1);
  const copyTextBox = await textBox(copyLocator);
  const copyIconCenter = await copyLocator
    .locator('.material-symbols-outlined')
    .evaluate((icon) => {
      const box = icon.getBoundingClientRect();
      return box.top + box.height / 2;
    });
  expect(Math.abs(copyTextBox.center - copyIconCenter)).toBeLessThanOrEqual(1);
  if (width === 320) {
    expect(metrics.dialogWidth).toBeCloseTo(304, 0);
    expect(metrics.copy?.height).toBeCloseTo(40, 0);
    expect(metrics.copyTop - metrics.ddBottom).toBeCloseTo(12, 0);
    expect(metrics.copyLeft).toBeCloseTo(metrics.secretLeft + 17, 0);
    expect(metrics.copyRight).toBeCloseTo(metrics.secretLeft + 166.84, 0);
    expect(metrics.secretBottom - metrics.copyBottom).toBeCloseTo(13, 0);
  } else {
    expect(metrics.copyRight).toBeCloseTo(metrics.secretRight - 17, 0);
    expect(metrics.copyLeft - metrics.secretLeft).toBeCloseTo(265.16, 0);
  }
}

async function measureUnknownOrFailed(
  dialog: Locator,
  width: number,
): Promise<void> {
  const metrics = await dialog.evaluate((section) => {
    const warn = section.querySelector<HTMLElement>('.warn-block')!;
    const icon = warn.querySelector<HTMLElement>('.material-symbols-outlined')!;
    const text = warn.querySelector<HTMLElement>('p')!;
    const s = getComputedStyle(warn);
    const ir = icon.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(text);
    const tr = range.getClientRects()[0] ?? text.getBoundingClientRect();
    const actions = section.querySelector<HTMLElement>('.export-actions')!;
    const buttons = [...actions.querySelectorAll('button')].map((button) => {
      const b = button.getBoundingClientRect();
      return {
        label: (button.textContent ?? '').replace(/\s+/g, ' ').trim(),
        primary: button.classList.contains('mat-mdc-unelevated-button'),
        height: b.height,
        x: b.x,
        y: b.y,
        width: b.width,
        right: b.right,
      };
    });
    return {
      paddingTop: s.paddingTop,
      paddingBottom: s.paddingBottom,
      paddingLeft: s.paddingLeft,
      paddingRight: s.paddingRight,
      gap: s.gap,
      borderLeft: s.borderLeftWidth,
      radius: s.borderTopLeftRadius,
      iconW: ir.width,
      iconH: ir.height,
      iconGap: tr.left - ir.right,
      iconCenter: Math.abs(ir.top + ir.height / 2 - (tr.top + tr.height / 2)),
      leadSize: getComputedStyle(warn.querySelector('.lead')!).fontSize,
      leadLine: getComputedStyle(warn.querySelector('.lead')!).lineHeight,
      bodySize: (() => {
        const p = warn.querySelectorAll('p')[1];
        return p ? getComputedStyle(p).fontSize : '';
      })(),
      bodyLine: (() => {
        const p = warn.querySelectorAll('p')[1];
        return p ? getComputedStyle(p).lineHeight : '';
      })(),
      bodyMarginTop: (() => {
        const p = warn.querySelectorAll('p')[1];
        return p ? getComputedStyle(p).marginTop : '';
      })(),
      buttons,
      dialogWidth: section.getBoundingClientRect().width,
    };
  });
  expect(metrics.paddingTop).toBe('12px');
  expect(metrics.paddingBottom).toBe('12px');
  expect(metrics.paddingLeft).toBe('16px');
  expect(metrics.paddingRight).toBe('16px');
  expect(metrics.gap).toBe('8px');
  expect(metrics.borderLeft).toBe('3px');
  expect(metrics.radius).toBe('4px');
  expect(metrics.iconW).toBeCloseTo(20, 0);
  expect(metrics.iconH).toBeCloseTo(20, 0);
  expect(Math.abs(metrics.iconGap - 8)).toBeLessThanOrEqual(1);
  expect(metrics.iconCenter).toBeLessThanOrEqual(1);
  expect(metrics.bodySize).toBe('14px');
  expect(metrics.bodyLine).toBe('20px');
  expect(metrics.bodyMarginTop).toBe('4px');
  for (const button of metrics.buttons)
    expect(button.height).toBeCloseTo(40, 0);
  expect(
    Math.abs((await iconGap(dialog.locator('.warn-block'))) - 8),
  ).toBeLessThanOrEqual(1);
  if (width === 320) {
    expect(metrics.dialogWidth).toBeCloseTo(304, 0);
    const primary = metrics.buttons.find((button) => button.primary);
    const secondary = metrics.buttons.find((button) => !button.primary);
    expect(primary?.label).toBe('Reset again');
    expect(primary?.x).toBeCloseTo(20, 0);
    expect(primary?.width).toBeCloseTo(280, 0);
    expect(primary?.height).toBeCloseTo(40, 0);
    expect(secondary?.label).toBe('Close');
    expect(
      secondary !== undefined &&
        primary !== undefined &&
        secondary.y + secondary.height <= primary.y + 1,
      'Close stays off the primary row at 320 px',
    ).toBe(true);
  }
}

async function measureRoleEditor(
  editor: Locator,
  width: number,
): Promise<void> {
  const metrics = await editor.evaluate((section) => {
    const box = (element: Element | null | undefined) => {
      if (!element) return null;
      const b = element.getBoundingClientRect();
      const s = getComputedStyle(element);
      return {
        x: b.x,
        y: b.y,
        width: b.width,
        height: b.height,
        paddingTop: s.paddingTop,
        paddingBottom: s.paddingBottom,
        paddingLeft: s.paddingLeft,
        paddingRight: s.paddingRight,
        fontSize: s.fontSize,
        lineHeight: s.lineHeight,
        fontWeight: s.fontWeight,
        marginBottom: s.marginBottom,
        gap: s.gap,
        borderTopWidth: s.borderTopWidth,
        borderTopLeftRadius: s.borderTopLeftRadius,
        color: s.color,
      };
    };
    const step = section.querySelector<HTMLElement>('.dlg-body .dstep');
    const label = section.querySelector<HTMLElement>('.list-label');
    const groupsWrap = section.querySelector<HTMLElement>('.perm-groups');
    const groups = [
      ...section.querySelectorAll<HTMLElement>('.perm-group'),
    ].map((group) => ({
      ...box(group),
      head: box(group.querySelector('.perm-head')),
      count: box(group.querySelector('.perm-head .count')),
    }));
    const rows = [...section.querySelectorAll<HTMLElement>('.perm')].map(
      (row) => {
        const checkbox = row.querySelector<HTMLElement>('mat-checkbox');
        const txt = row.querySelector<HTMLElement>('.txt');
        const why = row.querySelector<HTMLElement>('.why');
        const cb = checkbox?.getBoundingClientRect();
        const tr = txt?.getBoundingClientRect();
        const s = getComputedStyle(row);
        return {
          name: (row.querySelector('.name')?.textContent ?? '').trim(),
          hasWhy: Boolean(why),
          height: row.getBoundingClientRect().height,
          gridTemplateColumns: s.gridTemplateColumns,
          columnGap: s.columnGap,
          paddingLeft: s.paddingLeft,
          checkboxWidth: cb?.width ?? 0,
          checkboxRight: cb?.right ?? 0,
          txtLeft: tr?.left ?? 0,
          txt: box(txt),
          nameBox: box(row.querySelector('.name')),
          why: box(why),
        };
      },
    );
    const actions = section.querySelector<HTMLElement>('.dlg-actions');
    const buttons = actions
      ? [...actions.querySelectorAll<HTMLButtonElement>('button')].map(
          (button) => ({
            label: (button.textContent ?? '').replace(/\s+/g, ' ').trim(),
            ...box(button),
          }),
        )
      : [];
    const children = actions
      ? [...actions.children].map((child) => ({
          state: child.classList.contains('dlg-state'),
          text: (child.textContent ?? '').replace(/\s+/g, ' ').trim(),
        }))
      : [];
    return {
      width: section.getBoundingClientRect().width,
      height: section.getBoundingClientRect().height,
      stepGap: step ? getComputedStyle(step).rowGap : '',
      label: box(label),
      groupsGap: groupsWrap ? getComputedStyle(groupsWrap).columnGap : '',
      groupsRowGap: groupsWrap ? getComputedStyle(groupsWrap).rowGap : '',
      groups,
      rows,
      actions: box(actions),
      buttons,
      children,
    };
  });
  expect(metrics.label?.fontSize).toBe('12px');
  expect(metrics.label?.lineHeight).toBe('16px');
  expect(metrics.label?.fontWeight).toBe('500');
  expect(metrics.label?.marginBottom).toBe('8px');
  expect(metrics.stepGap).toBe('24px');
  expect(metrics.groups.length).toBe(3);
  for (const group of metrics.groups) {
    expect(group.borderTopWidth).toBe('1px');
    expect(group.borderTopLeftRadius).toBe('4px');
    expect(group.head?.height).toBeCloseTo(41, 0);
    expect(group.head?.paddingTop).toBe('10px');
    expect(group.head?.paddingLeft).toBe('16px');
    expect(group.head?.paddingRight).toBe('16px');
    expect(group.head?.fontSize).toBe('14px');
    expect(group.head?.lineHeight).toBe('20px');
    expect(group.head?.fontWeight).toBe('500');
    expect(group.count?.fontSize).toBe('12px');
    expect(group.count?.lineHeight).toBe('16px');
  }
  const resetRow = metrics.rows.find(
    (row) => row.name === 'User Password Reset',
  );
  expect(resetRow !== undefined).toBe(true);
  expect(resetRow?.hasWhy).toBe(true);
  expect(resetRow?.txt?.paddingTop).toBe('10px');
  expect(resetRow?.txt?.paddingBottom).toBe('8px');
  expect(resetRow?.nameBox?.fontSize).toBe('14px');
  expect(resetRow?.nameBox?.lineHeight).toBe('20px');
  expect(resetRow?.why?.fontSize).toBe('12px');
  expect(resetRow?.why?.lineHeight).toBe('16px');
  expect(resetRow?.gridTemplateColumns.startsWith('40px')).toBe(true);
  expect(resetRow?.columnGap).toBe('4px');
  expect(resetRow?.paddingLeft).toBe('4px');
  expect(resetRow?.checkboxWidth).toBeCloseTo(40, 0);
  expect(
    Math.abs((resetRow?.txtLeft ?? 0) - (resetRow?.checkboxRight ?? 0)),
  ).toBeLessThanOrEqual(5);
  const plain = metrics.rows.find((row) => !row.hasWhy);
  expect(plain !== undefined).toBe(true);
  expect(plain?.height).toBeCloseTo(40, 0);
  const footerOrder = metrics.children.map((child) =>
    child.state ? 'state' : child.text,
  );
  expect(footerOrder).toEqual(['Delete role', 'state', 'Cancel', 'Save role']);
  expect(metrics.buttons.map((button) => button.label)).toEqual([
    'Delete role',
    'Cancel',
    'Save role',
  ]);
  for (const button of metrics.buttons)
    expect(button.height).toBeCloseTo(40, 0);
  expect(metrics.actions?.gap).toBe('8px');
  if (width === 1440) {
    expect(metrics.width).toBeCloseTo(1120, 0);
    expect(metrics.height).toBeCloseTo(804, 0);
    expect(metrics.groupsGap).toBe('16px');
    const widths = metrics.groups.map((group) => group.width);
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
    expect(resetRow?.height).toBeCloseTo(54, 0);
    expect(metrics.actions?.paddingTop).toBe('16px');
    expect(metrics.actions?.paddingLeft).toBe('24px');
    expect(
      Number.parseFloat(metrics.actions?.height ?? '0'),
    ).toBeGreaterThanOrEqual(72);
  } else {
    expect(metrics.width).toBeCloseTo(304, 0);
    expect(metrics.groupsRowGap).toBe('12px');
    expect(metrics.groups[1]!.y).toBeGreaterThan(metrics.groups[0]!.y);
    expect(metrics.groups[2]!.y).toBeGreaterThan(metrics.groups[1]!.y);
    for (const group of metrics.groups) expect(group.width).toBeCloseTo(280, 0);
    expect((resetRow?.height ?? 0) >= 53).toBe(true);
  }
  const whyWithIcon = editor
    .locator('.perm .why:has(.material-symbols-outlined)')
    .first();
  expect(await whyWithIcon.count()).toBeGreaterThan(0);
  expect(Math.abs((await iconGap(whyWithIcon)) - 4)).toBeLessThanOrEqual(1);
  const iconBox = await whyWithIcon
    .locator('.material-symbols-outlined')
    .boundingBox();
  expect(iconBox?.width).toBeCloseTo(16, 0);
  expect(iconBox?.height).toBeCloseTo(16, 0);
}

test.describe('approved states and display captures', () => {
  test('states 02, 12 to 16, 18, 19, progress, copied, and failed in both themes at 1440 and 320', async ({
    page,
  }) => {
    for (const theme of ['light', 'dark'] as const) {
      for (const width of [1440, 320] as const) {
        const fixture = newFixture();
        await openDetails(page, fixture, width, theme);
        const menu = await openMenu(page);
        const menuLabels = (
          await menu.locator('.refresh-menu-label').allTextContents()
        ).map((text) => text.trim());
        expect(
          JSON.stringify(menuLabels) ===
            JSON.stringify([
              'Suspend',
              'Move to OU',
              'Sign out',
              'Require password change',
              'Reset password',
            ]),
          'state 02 menu labels',
        ).toBe(true);
        await expectCount(menu.getByRole('menuitem'), 5);
        const resetItem = menu.locator('[mat-menu-item]', {
          hasText: 'Reset password',
        });
        await expectContains(resetItem, 'Replaces the password now');
        if (theme === 'light' && width === 1440)
          expect(
            await menuTextContrast(resetItem.locator('.refresh-menu-support')),
          ).toBeGreaterThanOrEqual(4.5);
        await shot(page, `state-02-actions-${theme}-${width}`);
        await collision(page, `02-${theme}-${width}`);
        await page.keyboard.press('Escape');
        await expectHidden(menu);

        let dialog = await resetDialog(page);
        await shot(page, `state-12-reset-password-${theme}-${width}`);
        await collision(page, `12-${theme}-${width}`);
        await measureFirstStep(dialog, width, theme);
        await contrastAt(dialog.locator('.export-sub'), 'subtitle');
        await contrastAt(dialog.locator('.first-step > .plain'), 'intro');
        await contrastAt(dialog.locator('.list-label'), 'group label');
        await contrastAt(
          dialog.locator('mat-radio-button.option-card').first(),
          'radio label',
        );
        await contrastAt(
          dialog.locator('.next-choice mat-checkbox'),
          'next sign-in',
        );

        await chooseTyped(dialog);
        const labelColor = await dialog.evaluate((section) => ({
          label: getComputedStyle(section.querySelector('mat-label')!).color,
          sub: getComputedStyle(section.querySelector('.export-sub')!).color,
        }));
        expect(labelColor.label).toBe(labelColor.sub);
        await typePassword(dialog, 'Example');
        await dialog.locator('input[matinput]').press('Tab');
        await expectText(
          dialog.locator('.field-error'),
          'Enter 8 to 100 characters.',
          'length error',
        );
        // The display capture matches the approved state: leave the field with no
        // keyboard focus ring on the next control.
        await dialog.locator('.export-head h2').click();
        await shot(page, `state-13-reset-invalid-${theme}-${width}`);
        await collision(page, `13-${theme}-${width}`);
        await contrastAt(dialog.locator('.field-error'), 'field error');
        await measureTypedInvalid(dialog, width);

        await typePassword(dialog, EXAMPLE);
        fixture.postAnswer = () => done();
        await submitReset(dialog);
        await expectVisible(dialog.locator('.result-line'));
        await expectText(
          dialog.locator('.secret dd'),
          EXAMPLE,
          'done password',
        );
        await shot(page, `state-14-reset-done-${theme}-${width}`);
        if (theme === 'dark' && width === 320)
          await shot(page, `state-19-reset-done-dark-320`);
        await collision(page, `14-${theme}-${width}`);
        await measureDone(dialog, width);
        await contrastAt(dialog.locator('.result-line'), 'result line');
        await contrastAt(dialog.locator('.secret dt'), 'secret label');
        await contrastAt(dialog.locator('.secret dd'), 'secret value');
        await contrastAt(dialog.locator('.warn-block p'), 'copy warning');
        await contrastAt(dialog.locator('.step > .plain'), 'next sign-in note');
        const copyButton = dialog.getByRole('button', {
          name: 'Copy password',
          exact: true,
        });
        const copyBox = await dialog.evaluate((section) => {
          const button = section.querySelector<HTMLElement>('.copy-button')!;
          const icon = button.querySelector<HTMLElement>(
            '.material-symbols-outlined',
          )!;
          const walker = document.createTreeWalker(
            button,
            NodeFilter.SHOW_TEXT,
          );
          let textNode: Node | null = null;
          for (let node = walker.nextNode(); node; node = walker.nextNode())
            if ((node.textContent ?? '').trim().length > 0) textNode = node;
          const range = document.createRange();
          if (textNode) range.selectNodeContents(textNode);
          const lr = range.getBoundingClientRect();
          const ir = icon.getBoundingClientRect();
          return {
            gap: lr.left - ir.right,
            center: Math.abs(ir.top + ir.height / 2 - (lr.top + lr.height / 2)),
          };
        });
        expect(Math.abs(copyBox.gap - 8)).toBeLessThanOrEqual(1);
        expect(copyBox.center).toBeLessThanOrEqual(1);
        await copyButton.click();
        await expectText(
          dialog.locator('.export-state'),
          'Password copied.',
          'copied state text',
        );
        expect(
          (await page.evaluate(() => navigator.clipboard.readText())) ===
            EXAMPLE,
          'clipboard holds the copied password',
        ).toBe(true);
        await shot(page, `x-reset-copied-${theme}-${width}`);
        await contrastAt(dialog.locator('.export-state'), 'copied state');
        await dialog.getByRole('button', { name: 'Done', exact: true }).click();
        await expectHidden(dialog);

        dialog = await resetDialog(page);
        await chooseTyped(dialog);
        await typePassword(dialog, EXAMPLE);
        fixture.postAnswer = () => unknown('network-failure');
        await submitReset(dialog);
        await expectText(
          dialog.locator('.warn-block .lead'),
          'The new password is not confirmed',
          'unknown lead',
        );
        await expectText(
          dialog.locator('.warn-block p').nth(1),
          'Google did not answer. Campus Commander does not know if the present password still works. Reset the password again.',
          'state 15 body',
        );
        await shot(page, `state-15-reset-unknown-${theme}-${width}`);
        await collision(page, `15-${theme}-${width}`);
        await measureUnknownOrFailed(dialog, width);
        await contrastAt(
          dialog.locator('.warn-block p').first(),
          'unknown lead',
        );
        await contrastAt(
          dialog.locator('.warn-block p').nth(1),
          'unknown body',
        );
        await dialog
          .locator('.export-actions')
          .getByRole('button', { name: 'Close', exact: true })
          .click();
        await expectHidden(dialog);

        dialog = await resetDialog(page);
        await chooseTyped(dialog);
        await typePassword(dialog, EXAMPLE);
        fixture.postAnswer = () => ({
          status: 409,
          body: { reason: 'connection-changed' },
        });
        await submitReset(dialog);
        await expectText(
          dialog.locator('.warn-block .lead'),
          'The password did not change',
          'failed lead',
        );
        await expectText(
          dialog.locator('.warn-block p').nth(1),
          'The Google connection changed. Reset the password again.',
          'failed body',
        );
        await shot(page, `state-failed-reset-${theme}-${width}`);
        await collision(page, `failed-${theme}-${width}`);
        await measureUnknownOrFailed(dialog, width);
        await dialog
          .locator('.export-actions')
          .getByRole('button', { name: 'Close', exact: true })
          .click();
        await expectHidden(dialog);

        const heldPost = gate();
        fixture.holdPost = { promise: heldPost.promise };
        dialog = await resetDialog(page);
        await chooseTyped(dialog);
        await typePassword(dialog, EXAMPLE);
        await submitReset(dialog);
        await expectText(
          dialog.locator('.wait'),
          'Saving to Google…',
          'progress text',
        );
        await shot(page, `x-reset-progress-${theme}-${width}`);
        await collision(page, `progress-${theme}-${width}`);
        await contrastAt(dialog.locator('.wait'), 'progress text');
        heldPost.release();
        fixture.holdPost = null;
        fixture.postAnswer = () => done();
        await expectVisible(dialog.locator('.result-line'));
        await dialog.getByRole('button', { name: 'Done', exact: true }).click();
        await expectHidden(dialog);

        const refused = newFixture({
          fullName: 'Aaron Whitfield',
          email: 'aaron.whitfield@example.org',
          isAdmin: true,
          actionsMode: 'google-admin',
        });
        await page.unroute('**/api/**');
        await openDetails(page, refused, width, theme);
        const refusedMenu = await openMenu(page);
        const refusedReset = refusedMenu.locator('[mat-menu-item]', {
          hasText: 'Reset password',
        });
        await expectDisabled(refusedReset);
        await expectContains(
          refusedReset,
          'Not available for Google administrators',
        );
        await shot(page, `state-16-reset-refused-${theme}-${width}`);
        await collision(page, `16-${theme}-${width}`);
        if (width === 1440 && theme === 'light')
          expect(
            await menuTextContrast(
              refusedReset.locator('.refresh-menu-support'),
            ),
          ).toBeGreaterThanOrEqual(4.5);
        await page.keyboard.press('Escape');
        await expectHidden(refusedMenu);

        await page.goto('/access/roles');
        await expectVisible(
          page.getByRole('heading', { name: 'Roles', exact: true }),
        );
        await page.evaluate(() => document.fonts.ready);
        await page
          .getByRole('button', { name: 'Open role Building Technician' })
          .click();
        const editor = page.getByRole('dialog');
        await expectVisible(editor);
        await expectFieldValue(
          editor.getByLabel('Role name'),
          'Building Technician',
        );
        const labels = await editor.locator('.perm .name').allTextContents();
        expect(
          JSON.stringify(labels.slice(8, 14)) ===
            JSON.stringify([
              'User Read',
              'User Write',
              'User Password Reset',
              'User Bulk Actions',
              'User Export',
              'User Schema Manage',
            ]),
          'role permission labels',
        ).toBe(true);
        await expectText(
          editor
            .locator('.perm', { hasText: 'User Password Reset' })
            .locator('.why'),
          'Reset password · Includes User Read',
          'role note',
        );
        await expectChecked(
          editor
            .locator('.perm', { hasText: 'User Password Reset' })
            .locator('input[type="checkbox"]'),
          false,
          'User Password Reset checkbox',
        );
        await expectChecked(
          editor
            .locator('.perm', { hasText: 'User Write' })
            .locator('input[type="checkbox"]'),
          true,
          'User Write checkbox',
        );
        await shot(page, `state-18-role-editor-${theme}-${width}`);
        await collision(page, `18-${theme}-${width}`);
        await measureRoleEditor(editor, width);
        await contrastAt(
          editor
            .locator('.perm', { hasText: 'User Password Reset' })
            .locator('.why'),
          'role note',
        );
        await contrastAt(editor.locator('.perm-head .count').first(), 'count');
        await page.keyboard.press('Escape');
        await expectHidden(editor);
      }
    }
    if (collisionCheck)
      writeFileSync(
        join(reports, 'collision-report.json'),
        JSON.stringify(collisionReports, null, 2),
      );
  });

  test('shows the campus-commander-account refusal reason in Chromium', async ({
    page,
  }) => {
    const fixture = newFixture({ actionsMode: 'campus-admin', isAdmin: true });
    await openDetails(page, fixture, 1440, 'light');
    const menu = await openMenu(page);
    const resetItem = menu.locator('[mat-menu-item]', {
      hasText: 'Reset password',
    });
    await expectDisabled(resetItem);
    await expectText(
      resetItem.locator('.refresh-menu-support'),
      'Only for full platform administrators',
      'campus administrator refusal',
    );
    const entries = await menu
      .locator('[mat-menu-item]')
      .evaluateAll((items) =>
        items.map((item) =>
          (item.textContent ?? '').replace(/\s+/g, ' ').trim(),
        ),
      );
    expect(entries.length).toBe(5);
    expect(entries[4]!.startsWith('Reset password')).toBe(true);
    await page.keyboard.press('Escape');
    await expectHidden(menu);
  });
});

const searchReport: Record<string, Record<string, boolean>> = {};

async function closeByDone(dialog: Locator): Promise<void> {
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expectHidden(dialog);
}

async function closeByActionClose(dialog: Locator): Promise<void> {
  await dialog
    .locator('.export-actions')
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  await expectHidden(dialog);
}

async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let step = 0; step < 60; step += 1) {
    await page.keyboard.press('Tab');
    if (
      await target.evaluate(
        (element) =>
          element === document.activeElement ||
          element.contains(document.activeElement),
      )
    )
      return;
  }
  throw new Error('the keyboard path did not reach the target');
}

async function noPageOverflow(page: Page): Promise<void> {
  const sizes = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    width: window.innerWidth,
  }));
  expect(sizes.scroll, 'page horizontal overflow').toBeLessThanOrEqual(
    sizes.width + 1,
  );
}

test.describe('keyboard path', () => {
  for (const setup of [
    { theme: 'light' as const, width: 1440, height: 900 },
    { theme: 'dark' as const, width: 1440, height: 900 },
    { theme: 'light' as const, width: 320, height: 800 },
    { theme: 'dark' as const, width: 320, height: 800 },
  ]) {
    test(`works with the keyboard alone in ${setup.theme} at ${setup.width}`, async ({
      page,
    }) => {
      const fixture = newFixture();
      const secret = runtimePassword();
      await openDetails(page, fixture, setup.width, setup.theme, setup.height);
      const trigger = page.locator('.actions-menu button');
      await trigger.focus();
      await page.keyboard.press('Enter');
      const menu = page.locator('.mat-mdc-menu-panel');
      await expectVisible(menu);
      await settleMenu(menu);
      await expect
        .poll(() =>
          page.evaluate(() =>
            Boolean(document.activeElement?.closest('.mat-mdc-menu-panel')),
          ),
        )
        .toBe(true);
      let arrows = 0;
      while (
        !(await page.evaluate(() =>
          (document.activeElement?.textContent ?? '').includes(
            'Reset password',
          ),
        )) &&
        arrows < 8
      ) {
        await page.keyboard.press('ArrowDown');
        arrows += 1;
      }
      expect(arrows).toBeLessThan(8);
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog');
      await expectVisible(dialog);
      await expect
        .poll(() =>
          page.evaluate(() =>
            Boolean(
              document
                .querySelector('[role="dialog"]')
                ?.contains(document.activeElement),
            ),
          ),
        )
        .toBe(true);
      for (let index = 0; index < 16; index += 1) {
        await page.keyboard.press(index % 4 === 3 ? 'Shift+Tab' : 'Tab');
        expect(
          await page.evaluate(() =>
            Boolean(
              document
                .querySelector('[role="dialog"]')
                ?.contains(document.activeElement),
            ),
          ),
          'focus stays in the dialog',
        ).toBe(true);
      }
      const radios = dialog.locator('mat-radio-group');
      await tabTo(page, radios);
      await page.keyboard.press('ArrowDown');
      await expectVisible(dialog.locator('input[matinput]'));
      const field = dialog.locator('input[matinput]');
      await tabTo(page, field);
      await typeWithKeyEvents(page, secret);
      expect(
        await field.evaluate(
          (input) => (input as HTMLInputElement).value.length,
        ),
      ).toBe(secret.length);
      const submit = dialog.getByRole('button', {
        name: 'Reset password',
        exact: true,
      });
      await tabTo(page, submit);
      await page.keyboard.press('Enter');
      await expectVisible(dialog.locator('.result-line'));
      expect(
        (await dialog.locator('.secret dd').textContent()) === secret,
        'done shows the typed password',
      ).toBe(true);
      const copyButton = dialog.getByRole('button', {
        name: 'Copy password',
        exact: true,
      });
      await tabTo(page, copyButton);
      await page.keyboard.press('Enter');
      await expectText(
        dialog.locator('.export-state'),
        'Password copied.',
        'copied state text',
      );
      expect(
        (await page.evaluate(() => navigator.clipboard.readText())) === secret,
        'keyboard copy puts the exact value on the clipboard',
      ).toBe(true);
      const doneButton = dialog.getByRole('button', {
        name: 'Done',
        exact: true,
      });
      await tabTo(page, doneButton);
      await page.keyboard.press('Enter');
      await expectHidden(dialog);
      await expect
        .poll(() =>
          trigger.evaluate((element) => element === document.activeElement),
        )
        .toBe(true);
      expect(fixture.posts.length).toBe(1);
    });
  }
});

test.describe('password exposure', () => {
  test('the search reads every place: a planted marker is found in each', async ({
    page,
  }) => {
    const fixture = newFixture();
    await openDetails(page, fixture);
    const marker = 'planted-marker-9f3c1a';
    await page.evaluate(async (value) => {
      const span = document.createElement('span');
      span.dataset['planted'] = value;
      span.textContent = `planted ${value}`;
      document.body.append(span);
      const input = document.createElement('input');
      input.value = value;
      input.style.position = 'absolute';
      input.style.left = '-9999px';
      document.body.append(input);
      history.replaceState(
        { planted: value },
        '',
        `/users/110000000000000000001?planted=${value}`,
      );
      sessionStorage.setItem('planted', value);
      localStorage.setItem('planted', value);
      document.cookie = `planted=${value}; path=/`;
      document.title = `planted ${value}`;
      console.log(value);
      void fetch(`/api/planted?value=${value}`).catch(() => undefined);
    }, marker);
    await expect
      .poll(
        async () => (await secretPlaces(page, fixture, marker))['requestUrl'],
      )
      .toBe(true);
    const found = await secretPlaces(page, fixture, marker);
    for (const place of [
      'html',
      'inputs',
      'url',
      'history',
      'sessionStorage',
      'localStorage',
      'cookie',
      'console',
      'requestUrl',
      'title',
    ]) {
      expect(found[place], `planted marker in ${place}`).toBe(true);
    }
    searchReport['planted-marker'] = found;
    await page.evaluate((value) => {
      document.querySelector(`[data-planted="${value}"]`)?.remove();
      for (const input of [...document.querySelectorAll('input')])
        if (input.value === value) input.remove();
      history.replaceState(null, '', '/users/110000000000000000001');
      sessionStorage.removeItem('planted');
      localStorage.removeItem('planted');
      document.cookie = 'planted=; path=/; max-age=0';
      document.title = 'Campus Commander';
    }, marker);
    const cleaned = await secretPlaces(page, fixture, marker);
    expect(cleaned['html'], 'marker removed from html').toBe(false);
    expect(cleaned['inputs'], 'marker removed from inputs').toBe(false);
    expect(cleaned['url'], 'marker removed from url').toBe(false);
    expect(cleaned['history'], 'marker removed from history').toBe(false);
    expect(
      cleaned['sessionStorage'],
      'marker removed from sessionStorage',
    ).toBe(false);
    expect(cleaned['localStorage'], 'marker removed from localStorage').toBe(
      false,
    );
    expect(cleaned['cookie'], 'marker removed from cookie').toBe(false);
  });

  test('finds no used password after Done, Close, X, Escape, Failed, Unknown, 400, a lost POST, and Back and Forward', async ({
    page,
  }) => {
    const fixture = newFixture();
    await openDetails(page, fixture);
    await page.goto('/users');
    await page.goto(`/users/${USER_ID}`);
    await expectVisible(page.getByRole('heading', { name: NAME, exact: true }));
    await page.evaluate(() => document.fonts.ready);
    await settle(page);
    const search = async (secret: string, where: string) => {
      const places = await secretPlaces(page, fixture, secret);
      searchReport[where] = places;
      expectNoSecret(places, where);
    };

    const first = runtimePassword();
    let dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, first);
    fixture.postAnswer = () => done();
    await submitReset(dialog);
    await expectVisible(dialog.locator('.result-line'));
    expect(fixture.posts.length).toBe(1);
    expect(fixture.posts[0]!.body['userId'] === USER_ID).toBe(true);
    expect(fixture.posts[0]!.body['password'] === first).toBe(true);
    expect(fixture.posts[0]!.body['changeAtNextSignIn'] === true).toBe(true);
    expect(typeof fixture.posts[0]!.body['requestId']).toBe('string');
    expect(
      fixture.requestUrls.every((url) => !url.includes(first)),
      'no request URL holds the password',
    ).toBe(true);
    await closeByDone(dialog);
    await search(first, 'after-done');
    await page.goBack();
    await expect(page).toHaveURL(/\/users$/);
    await search(first, 'after-browser-back');
    await page.goForward();
    await expectVisible(page.getByRole('heading', { name: NAME, exact: true }));
    await search(first, 'after-browser-forward');

    const second = runtimePassword();
    fixture.postAnswer = () => running();
    dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, second);
    await submitReset(dialog);
    await expectVisible(dialog.locator('.wait'));
    await closeByActionClose(dialog);
    await search(second, 'after-close');

    const third = runtimePassword();
    dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, third);
    await dialog
      .getByRole('button', { name: 'Close', exact: true })
      .first()
      .click();
    await expectHidden(dialog);
    await search(third, 'after-x-button');

    const fourth = runtimePassword();
    dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, fourth);
    await page.keyboard.press('Escape');
    await expectHidden(dialog);
    await search(fourth, 'after-escape');

    const fifth = runtimePassword();
    fixture.postAnswer = () => ({
      status: 400,
      body: { reason: 'invalid-request' },
    });
    dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, fifth);
    await submitReset(dialog);
    await expectText(
      dialog.locator('.warn-block .lead'),
      'The password did not change',
      '400 Failed lead',
    );
    await search(fifth, 'after-400');
    await closeByActionClose(dialog);
    await search(fifth, 'after-400-close');

    const sixth = runtimePassword();
    fixture.postAnswer = () => unknown('network-failure');
    dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, sixth);
    await submitReset(dialog);
    await expectText(
      dialog.locator('.warn-block .lead'),
      'The new password is not confirmed',
      'Unknown lead',
    );
    expect(
      await page.evaluate(
        (value) => !document.documentElement.outerHTML.includes(value),
        sixth,
      ),
      'unknown shows no password',
    ).toBe(true);
    await search(sixth, 'after-unknown');
    await closeByActionClose(dialog);
    await search(sixth, 'after-unknown-close');

    const seventh = runtimePassword();
    fixture.postAnswer = () => ({
      status: 409,
      body: { reason: 'reset-running' },
    });
    dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, seventh);
    await submitReset(dialog);
    await expectText(
      dialog.locator('.warn-block .lead'),
      'The password did not change',
      'Failed lead',
    );
    await search(seventh, 'after-failed');
    await closeByActionClose(dialog);
    await search(seventh, 'after-failed-close');

    const eighth = runtimePassword();
    fixture.postAnswer = () => ({
      status: 409,
      body: { reason: 'account-protected', refusal: 'google-administrator' },
    });
    dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, eighth);
    await submitReset(dialog);
    await expectText(
      dialog.locator('.warn-block p').nth(1),
      'This user is a Google administrator.',
      'account-protected refusal',
    );
    await expectCount(
      dialog.getByRole('button', { name: 'Reset again', exact: true }),
      0,
      'no Reset again on account-protected',
    );
    await search(eighth, 'after-account-protected');
    await closeByActionClose(dialog);
    await search(eighth, 'after-account-protected-close');

    const ninth = runtimePassword();
    fixture.abortPost = true;
    fixture.reads.length = 0;
    let readCount = 0;
    fixture.readAnswer = () => {
      readCount += 1;
      return readCount === 1 ? done() : running();
    };
    dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, ninth);
    await submitReset(dialog);
    await expectVisible(dialog.locator('.result-line'));
    expect(fixture.reads.length).toBeGreaterThanOrEqual(1);
    expect(
      fixture.reads[0] ===
        `/api/users/password-resets/${String(fixture.posts.at(-1)!.body['requestId'])}`,
      'the read follows the captured request ID',
    ).toBe(true);
    expect(
      (await dialog.locator('.secret dd').textContent()) === ninth,
      'the lost answer shows the done of the read',
    ).toBe(true);
    fixture.abortPost = false;
    await closeByDone(dialog);
    await search(ninth, 'after-lost-post-done');

    const tenth = runtimePassword();
    fixture.postAnswer = () => done();
    dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, tenth);
    await submitReset(dialog);
    await expectVisible(dialog.locator('.result-line'));
    const firstRequestId = String(fixture.posts.at(-1)!.body['requestId']);
    await closeByDone(dialog);
    dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, tenth);
    await submitReset(dialog);
    await expectVisible(dialog.locator('.result-line'));
    const secondRequestId = String(fixture.posts.at(-1)!.body['requestId']);
    expect(
      secondRequestId === firstRequestId,
      'new select takes a new ID',
    ).toBe(false);
    await closeByDone(dialog);
    await search(tenth, 'after-second-done');
    for (const [flow, places] of Object.entries(searchReport))
      if (flow !== 'planted-marker')
        expect(Object.values(places).some(Boolean), flow).toBe(false);
    writeFileSync(
      join(reports, 'password-search-report.json'),
      JSON.stringify(searchReport, null, 2),
    );
  });
});

test.describe('double clicks and held requests', () => {
  for (const scenario of [
    {
      name: 'fast done',
      answer: () => done(),
      ready: async (dialog: Locator) => {
        await expectVisible(dialog.locator('.result-line'));
      },
      secondTarget: 'Done',
    },
    {
      name: 'fast 409 reset-running',
      answer: () => ({ status: 409, body: { reason: 'reset-running' } }),
      ready: async (dialog: Locator) => {
        await expectText(
          dialog.locator('.warn-block .lead'),
          'The password did not change',
          'failed lead',
        );
      },
      secondTarget: 'Reset again',
    },
    {
      name: 'fast 503',
      answer: () => ({
        status: 503,
        body: { reason: 'user-store-unavailable' },
      }),
      ready: async (dialog: Locator) => {
        await expectVisible(dialog.locator('.wait'));
      },
      secondTarget: 'Close',
    },
    {
      name: 'fast 409 account-protected',
      answer: () => ({
        status: 409,
        body: { reason: 'account-protected', refusal: 'google-administrator' },
      }),
      ready: async (dialog: Locator) => {
        await expectText(
          dialog.locator('.warn-block p').nth(1),
          'This user is a Google administrator.',
          'account-protected refusal',
        );
      },
      secondTarget: 'Close',
    },
  ] as const) {
    test(`the second click of a double click does not act after a ${scenario.name}`, async ({
      page,
    }) => {
      const fixture = newFixture();
      await openDetails(page, fixture);
      await page.evaluate(() => {
        const state = window as unknown as {
          __resetClicks?: {
            detail: number;
            label: string;
            tag: string;
            x: number;
            y: number;
          }[];
        };
        state.__resetClicks = [];
        document.addEventListener(
          'click',
          (event) => {
            const target =
              event.target instanceof Element
                ? event.target.closest('button')
                : null;
            state.__resetClicks?.push({
              detail: event.detail,
              label: (target?.textContent ?? '').replace(/\s+/g, ' ').trim(),
              tag:
                event.target instanceof Element
                  ? `${event.target.tagName}.${String(event.target.className)}`
                  : String(event.target),
              x: event.clientX,
              y: event.clientY,
            });
          },
          true,
        );
      });
      fixture.postAnswer = scenario.answer;
      const dialog = await resetDialog(page);
      const submit = dialog.getByRole('button', {
        name: 'Reset password',
        exact: true,
      });
      await clickTwice(page, submit, () => scenario.ready(dialog));
      await expectVisible(dialog);
      expect(fixture.posts.length).toBe(1);
      const clicks = await page.evaluate(
        () =>
          (
            window as unknown as {
              __resetClicks?: {
                detail: number;
                label: string;
                tag: string;
                x: number;
                y: number;
              }[];
            }
          ).__resetClicks ?? [],
      );
      expect(clicks.length).toBeGreaterThanOrEqual(2);
      expect(clicks.some((click) => click.detail === 2)).toBe(true);
      const detail2Click = async (target: Locator) => {
        const box = (await target.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down({ clickCount: 2 });
        await page.mouse.up({ clickCount: 2 });
        await page.evaluate(
          () =>
            new Promise((done) =>
              requestAnimationFrame(() => setTimeout(done)),
            ),
        );
      };
      if (scenario.name === 'fast done') {
        const shown = await dialog.locator('.secret dd').textContent();
        expect(typeof shown === 'string' && shown.length === 16).toBe(true);
        expect(
          shown !== null && /^[A-HJ-NP-Za-km-z2-9]{16}$/.test(shown),
          'created password has 16 permitted characters',
        ).toBe(true);
        await detail2Click(
          dialog.getByRole('button', { name: 'Done', exact: true }),
        );
        await expectVisible(dialog);
        expect(
          (await dialog.locator('.secret dd').textContent()) === shown,
          'done keeps the password on screen after a detail-2 click',
        ).toBe(true);
      }
      if (scenario.name === 'fast 409 reset-running') {
        await detail2Click(
          dialog.getByRole('button', { name: 'Reset again', exact: true }),
        );
        await expectText(
          dialog.locator('.warn-block .lead'),
          'The password did not change',
          'fast 409 lead',
        );
        expect(fixture.posts.length).toBe(1);
      }
      if (scenario.name === 'fast 409 account-protected') {
        expect(
          await dialog
            .getByRole('button', { name: 'Reset again', exact: true })
            .count(),
        ).toBe(0);
        await detail2Click(
          dialog
            .locator('.export-actions')
            .getByRole('button', { name: 'Close', exact: true }),
        );
        await expectVisible(dialog);
        await expectText(
          dialog.locator('.warn-block p').nth(1),
          'This user is a Google administrator.',
          'fast account-protected refusal',
        );
      }
      if (scenario.name === 'fast 503') {
        const readsBefore = fixture.reads.length;
        await page.waitForTimeout(2200);
        expect(fixture.reads.length).toBeGreaterThan(readsBefore);
        await expectVisible(dialog.locator('.wait'));
        await detail2Click(
          dialog
            .locator('.export-actions')
            .getByRole('button', { name: 'Close', exact: true }),
        );
        await expectVisible(dialog);
        await expectVisible(dialog.locator('.wait'));
      }
      await expectDialogFocus(
        page,
        `after the second click of a double click (${scenario.name})`,
      );
      expect(fixture.posts.length).toBe(1);
      await page.keyboard.press('Escape');
      await expectHidden(dialog);
    });
  }

  test('recovers the result through status reads while the first POST stays pending', async ({
    page,
  }) => {
    const fixture = newFixture();
    const secret = runtimePassword();
    const heldPost = gate();
    fixture.holdPost = { promise: heldPost.promise };
    fixture.postAnswer = () => done();
    fixture.readAnswer = () => done();
    await openDetails(page, fixture);
    const dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, secret);
    await submitReset(dialog);
    await expect.poll(() => fixture.posts.length).toBe(1);
    expect(fixture.reads.length).toBe(0);
    await expectVisible(dialog.locator('.result-line'), 'result line', 6_000);
    expect(fixture.posts.length).toBe(1);
    expect(fixture.reads.length).toBeGreaterThanOrEqual(1);
    expect(
      (await dialog.locator('.secret dd').textContent()) === secret,
      'a pending POST still shows the Done of the read',
    ).toBe(true);
    fixture.holdPost = null;
    heldPost.release();
    await page.waitForTimeout(150);
    expect(
      (await dialog.locator('.secret dd').textContent()) === secret,
      'the late POST answer keeps the same result',
    ).toBe(true);
    expect(fixture.posts.length).toBe(1);
    await closeByDone(dialog);
  });

  test('keeps the repeat done when the delayed first POST answers 409 after the repeat starts', async ({
    page,
  }) => {
    const fixture = newFixture();
    const secret = runtimePassword();
    const firstPost = gate();
    const repeatPost = gate();
    fixture.postAnswer = async (_body, count) => {
      if (count === 1) {
        await firstPost.promise;
        return { status: 409, body: { reason: 'reset-running' } };
      }
      if (count === 2) {
        await repeatPost.promise;
        return done();
      }
      return running();
    };
    let readCount = 0;
    fixture.readAnswer = () => {
      readCount += 1;
      return readCount === 1
        ? { status: 404, body: { reason: 'password-reset-not-found' } }
        : running();
    };
    await openDetails(page, fixture);
    const dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, secret);
    await submitReset(dialog);
    await expect.poll(() => fixture.posts.length).toBe(1);
    await expect.poll(() => fixture.posts.length).toBe(2);
    firstPost.release();
    await page.waitForTimeout(250);
    expect(await dialog.locator('.warn-block .lead').count()).toBe(0);
    await expectVisible(dialog.locator('.wait'));
    repeatPost.release();
    await expectVisible(
      dialog.locator('.result-line'),
      'repeat done result line',
      6_000,
    );
    expect(
      (await dialog.locator('.secret dd').textContent()) === secret,
      'the repeat done shows its password',
    ).toBe(true);
    expect(fixture.posts.length).toBe(2);
    expect(
      JSON.stringify(fixture.posts[1]!.body) ===
        JSON.stringify(fixture.posts[0]!.body),
      'the repeat uses the same body',
    ).toBe(true);
    await closeByDone(dialog);
  });

  test('keeps the repeat done when the first POST answers 409 after that done', async ({
    page,
  }) => {
    const fixture = newFixture();
    const secret = runtimePassword();
    const firstPost = gate();
    fixture.postAnswer = async (_body, count) => {
      if (count === 1) {
        await firstPost.promise;
        return { status: 409, body: { reason: 'reset-running' } };
      }
      return done();
    };
    let readCount = 0;
    fixture.readAnswer = () => {
      readCount += 1;
      return readCount === 1
        ? { status: 404, body: { reason: 'password-reset-not-found' } }
        : running();
    };
    await openDetails(page, fixture);
    const dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, secret);
    await submitReset(dialog);
    await expect.poll(() => fixture.posts.length).toBe(2);
    await expectVisible(dialog.locator('.result-line'), 'repeat result line');
    expect(
      (await dialog.locator('.secret dd').textContent()) === secret,
      'the repeat done shows its password before the first answer',
    ).toBe(true);
    firstPost.release();
    await page.waitForTimeout(250);
    expect(await dialog.locator('.warn-block .lead').count()).toBe(0);
    expect(
      (await dialog.locator('.secret dd').textContent()) === secret,
      'the delayed first 409 keeps the repeat password',
    ).toBe(true);
    expect(fixture.posts.length).toBe(2);
    await closeByDone(dialog);
  });

  test('keeps the immediate 409 Failed result with no repeat or read', async ({
    page,
  }) => {
    const fixture = newFixture();
    fixture.postAnswer = () => ({
      status: 409,
      body: { reason: 'reset-running' },
    });
    await openDetails(page, fixture);
    const dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, runtimePassword());
    await submitReset(dialog);
    await expectText(
      dialog.locator('.warn-block .lead'),
      'The password did not change',
      'immediate 409 failed lead',
    );
    await page.waitForTimeout(2_300);
    expect(fixture.posts.length).toBe(1);
    expect(fixture.reads.length).toBe(0);
    await closeByActionClose(dialog);
  });

  test('keeps reading while the repeat POST stays pending and recovers a ready done', async ({
    page,
  }) => {
    const fixture = newFixture();
    const secret = runtimePassword();
    const repeatHeld = gate();
    fixture.postAnswer = async (_body, count) => {
      if (count === 1)
        return { status: 503, body: { reason: 'user-store-unavailable' } };
      await repeatHeld.promise;
      return { status: 403, body: { reason: 'forbidden' } };
    };
    let readCount = 0;
    fixture.readAnswer = () => {
      readCount += 1;
      return readCount === 1
        ? { status: 404, body: { reason: 'password-reset-not-found' } }
        : done();
    };
    await openDetails(page, fixture);
    const dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, secret);
    await submitReset(dialog);
    await expect.poll(() => fixture.posts.length).toBe(2);
    expect(await dialog.locator('.result-line').count()).toBe(0);
    await expectVisible(
      dialog.locator('.result-line'),
      'later read done while repeat is pending',
      6_000,
    );
    expect(fixture.reads.length).toBeGreaterThanOrEqual(2);
    expect(
      (await dialog.locator('.secret dd').textContent()) === secret,
      'the later read shows the password while the repeat is pending',
    ).toBe(true);
    repeatHeld.release();
    await page.waitForTimeout(250);
    expect(await dialog.locator('.warn-block .lead').count()).toBe(0);
    expect(
      (await dialog.locator('.secret dd').textContent()) === secret,
      'the late repeat answer keeps the done password',
    ).toBe(true);
    expect(fixture.posts.length).toBe(2);
    await closeByDone(dialog);
  });

  test('keeps reading while a status GET stays pending and recovers a ready done', async ({
    page,
  }) => {
    const fixture = newFixture();
    const secret = runtimePassword();
    const firstRead = gate();
    fixture.postAnswer = () => running();
    let readCount = 0;
    fixture.readAnswer = async () => {
      readCount += 1;
      if (readCount === 1) {
        await firstRead.promise;
        return unknown();
      }
      return done();
    };
    await openDetails(page, fixture);
    const dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, secret);
    await submitReset(dialog);
    await expect.poll(() => fixture.reads.length).toBe(1);
    await expectVisible(
      dialog.locator('.result-line'),
      'later read done while first read is pending',
      6_000,
    );
    expect(fixture.reads.length).toBeGreaterThanOrEqual(2);
    expect(
      (await dialog.locator('.secret dd').textContent()) === secret,
      'the later read shows the password while the first read is pending',
    ).toBe(true);
    firstRead.release();
    await page.waitForTimeout(250);
    expect(await dialog.locator('.warn-block .lead').count()).toBe(0);
    expect(
      (await dialog.locator('.secret dd').textContent()) === secret,
      'the late first read keeps the done password',
    ).toBe(true);
    await closeByDone(dialog);
  });

  test('keeps focus inside and closes on Escape while a request runs, then ignores the late done', async ({
    page,
  }) => {
    const fixture = newFixture();
    const secret = runtimePassword();
    const heldPost = gate();
    fixture.holdPost = { promise: heldPost.promise };
    await openDetails(page, fixture);
    const dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, secret);
    await submitReset(dialog);
    await expectVisible(dialog.locator('.wait'));
    await expect
      .poll(() =>
        page.evaluate(() =>
          Boolean(
            document
              .querySelector('[role="dialog"]')
              ?.contains(document.activeElement),
          ),
        ),
      )
      .toBe(true);
    for (let index = 0; index < 20; index += 1) {
      await page.keyboard.press(index % 5 === 4 ? 'Shift+Tab' : 'Tab');
      expect(
        await page.evaluate(() =>
          Boolean(
            document
              .querySelector('[role="dialog"]')
              ?.contains(document.activeElement),
          ),
        ),
        'focus stays in the dialog while the request runs',
      ).toBe(true);
    }
    await page.mouse.click(9, 350);
    await expectVisible(dialog);
    await expectDialogFocus(
      page,
      'after a backdrop click during the held request',
    );
    expect(fixture.posts.length).toBe(1);
    await page.keyboard.press('Escape');
    await expectHidden(dialog);
    fixture.holdPost = null;
    heldPost.release();
    await page.waitForTimeout(200);
    await expectHidden(dialog);
    expectNoSecret(
      await secretPlaces(page, fixture, secret),
      'late done after Escape',
    );
    expect(fixture.posts.length).toBe(1);
  });

  test('keeps the dialog and password on a backdrop click in the done state', async ({
    page,
  }) => {
    const fixture = newFixture();
    const secret = runtimePassword();
    await openDetails(page, fixture);
    const dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, secret);
    await submitReset(dialog);
    await expectVisible(dialog.locator('.result-line'));
    await page.mouse.click(9, 350);
    await expectVisible(dialog);
    await expectDialogFocus(page, 'after a backdrop click in Done');
    expect(
      (await dialog.locator('.secret dd').textContent()) === secret,
      'backdrop click keeps the password',
    ).toBe(true);
    await closeByDone(dialog);
    expectNoSecret(
      await secretPlaces(page, fixture, secret),
      'after done close',
    );
  });

  test('a late answer for a closed attempt cannot change a reopened dialog', async ({
    page,
  }) => {
    const fixture = newFixture();
    const firstSecret = runtimePassword();
    const secondSecret = runtimePassword();
    const firstHeld = gate();
    fixture.holdPost = { promise: firstHeld.promise };
    await openDetails(page, fixture);
    let dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, firstSecret);
    await submitReset(dialog);
    await expectVisible(dialog.locator('.wait'));
    await closeByActionClose(dialog);
    fixture.holdPost = null;
    fixture.postAnswer = () => done();
    dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, secondSecret);
    await submitReset(dialog);
    await expectVisible(dialog.locator('.result-line'));
    expect(fixture.posts.length).toBe(2);
    const firstId = String(fixture.posts[0]!.body['requestId']);
    const secondId = String(fixture.posts[1]!.body['requestId']);
    expect(firstId === secondId, 'two attempts use different request IDs').toBe(
      false,
    );
    expect(
      fixture.posts[0]!.body['password'] === firstSecret &&
        fixture.posts[1]!.body['password'] === secondSecret,
      'two attempts send their own password',
    ).toBe(true);
    firstHeld.release();
    await page.waitForTimeout(250);
    expect(
      (await dialog.locator('.secret dd').textContent()) === secondSecret,
      'the old done does not replace the new password',
    ).toBe(true);
    await closeByDone(dialog);
    expectNoSecret(
      await secretPlaces(page, fixture, firstSecret),
      'first password after late answer',
    );
    expectNoSecret(
      await secretPlaces(page, fixture, secondSecret),
      'second password after close',
    );
  });

  test('another person taking the tab over clears the record, menu and reset dialog while reads are held', async ({
    page,
  }) => {
    const fixture = newFixture();
    const secret = runtimePassword();
    await openDetails(page, fixture);
    const dialog = await resetDialog(page);
    await chooseTyped(dialog);
    await typePassword(dialog, secret);
    const holdDetail = gate();
    const holdActions = gate();
    fixture.holdDetail = { promise: holdDetail.promise };
    fixture.holdActions = { promise: holdActions.promise };
    const detailReads = fixture.detailReads;
    const actionReads = fixture.actionReads;
    // The shared takeOver helper ends with a locator assertion. A missing header on a
    // failed handover would record the accessibility snapshot, and with it the typed
    // password. Keep the handover check value-safe here.
    const second = {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      displayName: 'Second reviewer',
    };
    fixture.person = second;
    await readSession(page);
    await expectVisible(
      page.getByRole('button', { name: second.displayName, exact: true }),
      'new person header',
    );
    await expectVisible(
      page.locator('section[aria-label="Loading user details"]'),
      'loading user details',
    );
    await expectHidden(dialog);
    const visible = await page.evaluate(() => ({
      text: document.body.textContent ?? '',
      menu: Boolean(document.querySelector('.mat-mdc-menu-panel')),
    }));
    expect(visible.text.includes(EMAIL), 'former email hidden').toBe(false);
    expect(
      visible.text.includes('Review administrator'),
      'former person hidden',
    ).toBe(false);
    expect(visible.menu, 'former menu closed').toBe(false);
    expectNoSecret(
      await secretPlaces(page, fixture, secret),
      'takeover with held reads',
    );
    expect(fixture.detailReads).toBeGreaterThan(detailReads);
    expect(fixture.actionReads).toBeGreaterThan(actionReads);
    fixture.holdDetail = null;
    fixture.holdActions = null;
    holdDetail.release();
    holdActions.release();
    await expectVisible(page.getByRole('heading', { name: NAME, exact: true }));
    await expectVisible(page.locator('.actions-menu button'));
    expect(
      await page.locator('input[matinput]').count(),
      'no reset input after takeover',
    ).toBe(0);
    expectNoSecret(
      await secretPlaces(page, fixture, secret),
      'after takeover reads settle',
    );
  });
});

test.describe('long labels and compact heights', () => {
  for (const setup of [
    { width: 1440, height: 900, theme: 'light' as const },
    { width: 1440, height: 900, theme: 'dark' as const },
    { width: 768, height: 650, theme: 'light' as const },
    { width: 768, height: 650, theme: 'dark' as const },
    { width: 1440, height: 500, theme: 'light' as const },
    { width: 1440, height: 500, theme: 'dark' as const },
    { width: 320, height: 800, theme: 'light' as const },
    { width: 320, height: 800, theme: 'dark' as const },
  ]) {
    test(`fits long labels, a 100-character value, and the role editor at ${setup.width}x${setup.height} ${setup.theme}`, async ({
      page,
    }) => {
      const fixture = newFixture({
        fullName: `Amara Okafor ${'W'.repeat(40)}`,
        email: `amara.okafor.${'x'.repeat(30)}@example.org`,
      });
      const secret = runtimePassword(100);
      await openDetails(page, fixture, setup.width, setup.theme, setup.height);
      await noPageOverflow(page);
      let dialog = await resetDialog(page);
      await expectVisible(dialog);
      const subBox = await dialog.locator('.export-sub').evaluate((element) => {
        const r = element.getBoundingClientRect();
        const p = element.closest('[role="dialog"]')!.getBoundingClientRect();
        return {
          left: r.left,
          right: r.right,
          parentLeft: p.left,
          parentRight: p.right,
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
        };
      });
      expect(subBox.left).toBeGreaterThanOrEqual(subBox.parentLeft - 1);
      expect(subBox.right).toBeLessThanOrEqual(subBox.parentRight + 1);
      expect(subBox.scrollWidth).toBeLessThanOrEqual(subBox.clientWidth + 1);
      await chooseTyped(dialog);
      await typePassword(dialog, secret);
      await submitReset(dialog);
      await expectVisible(dialog.locator('.result-line'));
      const boxes = await dialog.evaluate((section) => {
        const box = section.getBoundingClientRect();
        const dd = section.querySelector<HTMLElement>('.secret dd')!;
        const secretBox = section.querySelector<HTMLElement>('.secret')!;
        const body = section.querySelector<HTMLElement>('.export-body')!;
        const actions = section.querySelector<HTMLElement>('.export-actions')!;
        return {
          dialog: {
            left: box.left,
            right: box.right,
            top: box.top,
            bottom: box.bottom,
          },
          dd: {
            height: dd.getBoundingClientRect().height,
            scrollWidth: dd.scrollWidth,
            clientWidth: dd.clientWidth,
            right: dd.getBoundingClientRect().right,
          },
          secretRight: secretBox.getBoundingClientRect().right,
          body: {
            scrollHeight: body.scrollHeight,
            clientHeight: body.clientHeight,
          },
          actionsHeight: actions.getBoundingClientRect().height,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        };
      });
      expect(boxes.dialog.left).toBeGreaterThanOrEqual(-1);
      expect(boxes.dialog.right).toBeLessThanOrEqual(boxes.viewport.width + 1);
      expect(boxes.dialog.top).toBeGreaterThanOrEqual(-1);
      expect(boxes.dialog.bottom).toBeLessThanOrEqual(
        boxes.viewport.height + 1,
      );
      expect(boxes.dd.right).toBeLessThanOrEqual(boxes.secretRight + 1);
      expect(boxes.dd.scrollWidth).toBeLessThanOrEqual(
        boxes.dd.clientWidth + 1,
      );
      expect(
        boxes.dd.height > 24 * 1.5,
        'the 100-character value wraps inside its box',
      ).toBe(true);
      expect(
        (await dialog.locator('.secret dd').textContent()) === secret,
        'the 100-character value is exact',
      ).toBe(true);
      await noPageOverflow(page);
      const done = dialog.getByRole('button', { name: 'Done', exact: true });
      await done.scrollIntoViewIfNeeded();
      await expectVisible(done, 'Done button reachable');
      const doneBox = await done.boundingBox();
      expect(doneBox !== null).toBe(true);
      expect(doneBox!.x).toBeGreaterThanOrEqual(0);
      expect(doneBox!.x + doneBox!.width).toBeLessThanOrEqual(setup.width + 1);
      expect(doneBox!.y).toBeGreaterThanOrEqual(0);
      expect(doneBox!.y + doneBox!.height).toBeLessThanOrEqual(
        setup.height + 1,
      );
      await done.click();
      await expectHidden(dialog);
      expectNoSecret(
        await secretPlaces(page, fixture, secret),
        `100-char value after close at ${setup.width}`,
      );
      await page.goto('/access/roles');
      await expectVisible(
        page.getByRole('heading', { name: 'Roles', exact: true }),
      );
      await page.evaluate(() => document.fonts.ready);
      await page
        .getByRole('button', { name: 'Open role Building Technician' })
        .click();
      dialog = page.getByRole('dialog');
      await expectVisible(dialog);
      const resetRow = dialog.locator('.perm', {
        hasText: 'User Password Reset',
      });
      await resetRow.scrollIntoViewIfNeeded();
      await expectVisible(resetRow, 'User Password Reset row reachable');
      await expectText(
        resetRow.locator('.why'),
        'Reset password · Includes User Read',
        'role note',
      );
      await noPageOverflow(page);
      const save = dialog.getByRole('button', {
        name: 'Save role',
        exact: true,
      });
      await save.scrollIntoViewIfNeeded();
      await expectVisible(save, 'Save role reachable');
      const saveBox = await save.boundingBox();
      expect(saveBox !== null).toBe(true);
      expect(saveBox!.x).toBeGreaterThanOrEqual(0);
      expect(saveBox!.x + saveBox!.width).toBeLessThanOrEqual(setup.width + 1);
      expect(saveBox!.y).toBeGreaterThanOrEqual(0);
      expect(saveBox!.y + saveBox!.height).toBeLessThanOrEqual(
        setup.height + 1,
      );
    });
  }
});

test.describe('S4-V1 F5 Reset dialog focus rings and labels', () => {
  test.describe.configure({ timeout: 120_000 });

  for (const theme of ['light', 'dark'] as const)
    test(`F5 Reset 12 controls at 1440x900 ${theme}`, async ({ page }) => {
      const fixture = newFixture();
      await openDetails(page, fixture, 1440, theme);
      const dialog = await resetDialog(page);
      await dialog.locator('#reset-password-title').focus();
      const seen: {
        kind: string;
        name: string;
        checked: boolean | null;
        disabled: boolean;
      }[] = [];
      let radioMoved = false;
      let checkboxToggled = false;
      for (let press = 0; press < 30; press += 1) {
        await page.keyboard.press('Tab');
        const active = await page.evaluate(() => {
          const element = document.activeElement as HTMLElement | null;
          return element
            ? {
                tag: element.tagName,
                type: element.getAttribute('type') ?? '',
                name:
                  element.getAttribute('aria-label') ??
                  (element.innerText ?? '').replace(/\s+/g, ' ').trim(),
              }
            : { tag: '', type: '', name: '' };
        });
        if (
          active.tag === 'INPUT' &&
          !['checkbox', 'radio'].includes(active.type)
        )
          continue;
        const result = await expectFocusIndicator(page);
        seen.push({
          kind: result.kind,
          name: result.name,
          checked: result.checked,
          disabled: result.disabled,
        });
        if (result.kind === 'radio' && !radioMoved) {
          radioMoved = true;
          await page.keyboard.press('ArrowDown');
          await page.waitForTimeout(80);
          const moved = await expectFocusIndicator(page);
          expect(moved.kind, 'moved radio kind').toBe('radio');
          expect(moved.checked, 'moved radio checked').toBe(true);
          await page.keyboard.press('ArrowUp');
          await page.waitForTimeout(80);
          await expectFocusIndicator(page);
          continue;
        }
        if (result.kind === 'checkbox' && !checkboxToggled) {
          checkboxToggled = true;
          expect(result.checked, 'default checkbox').toBe(true);
          await page.keyboard.press('Space');
          await page.waitForTimeout(80);
          const unchecked = await expectFocusIndicator(page);
          expect(unchecked.checked, 'toggled checkbox').toBe(false);
          seen.push({
            kind: unchecked.kind,
            name: unchecked.name,
            checked: unchecked.checked,
            disabled: unchecked.disabled,
          });
          await page.keyboard.press('Space');
          await page.waitForTimeout(80);
          const checked = await expectFocusIndicator(page);
          expect(checked.checked, 'restored checkbox').toBe(true);
          seen.push({
            kind: checked.kind,
            name: checked.name,
            checked: checked.checked,
            disabled: checked.disabled,
          });
          continue;
        }
        if (result.name === 'Reset password') {
          expect(result.disabled, 'Reset password enabled').toBe(false);
          break;
        }
      }
      for (const required of [
        'Help for account actions',
        'Close',
        'Cancel',
        'Reset password',
      ])
        expect(
          seen.some((entry) => entry.name === required),
          `Reset ${theme} focus reaches ${required}`,
        ).toBe(true);
      expect(
        seen.some(
          (entry) => entry.kind === 'checkbox' && entry.checked === true,
        ),
        'Reset checked box',
      ).toBe(true);
      expect(
        seen.some(
          (entry) => entry.kind === 'checkbox' && entry.checked === false,
        ),
        'Reset unchecked box',
      ).toBe(true);
      expect(
        seen.some((entry) => entry.kind === 'radio'),
        'Reset radio control',
      ).toBe(true);
    });
});
