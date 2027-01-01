import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { installLiveStreams } from './live-streams';

/**
 * DETAIL-01: Back to the grid keeps Show All Selected when the selection belongs to the
 * person who opened the row. The API is mocked, and no live Google call runs. The mock
 * holds the selection spec answer so the grid meets the late answer of the real API.
 */

const rowCount = 250;
const observedAt = new Date(Date.now() - 3_600_000).toISOString();
const label = (index: number) => String(index).padStart(4, '0');

interface Predicate {
  field: string;
  value?: string;
}
type Op =
  | { op: 'selectAll'; predicates: Predicate[] }
  | { op: 'deselectAll' }
  | { op: 'select' | 'deselect'; ids: string[] };

interface Grid {
  name: string;
  api: string;
  filter: string;
  field: string;
  id: (index: number) => string;
  text: (index: number) => string;
  row: (index: number) => Record<string, unknown>;
  sync: Record<string, unknown>;
  spec: Record<string, unknown>;
}

const devices: Grid = {
  name: 'Devices',
  api: '/api/devices',
  filter: 'Serial',
  field: 'serialNumber',
  id: (index) => `device-${label(index)}`,
  text: (index) => `SN-${label(index)}`,
  row: (index) => ({
    deviceId: devices.id(index),
    serialNumber: devices.text(index),
    model: 'Example Chromebook',
    assetTag: null,
    orgUnitPath: '/Schools/Example',
    lastContact: observedAt,
    annotatedLocation: null,
    annotatedUser: null,
    notes: null,
    status: 'ACTIVE',
    battery: { status: 'no-report' },
    lastEntitySync: observedAt,
    stale: false,
  }),
  sync: { deviceCount: rowCount, telemetryFailure: null },
  spec: { groups: [] },
};

const users: Grid = {
  name: 'Users',
  api: '/api/users',
  filter: 'Name',
  field: 'fullName',
  id: (index) => `10000000000000000${label(index)}`,
  text: (index) => `Student ${label(index)}`,
  row: (index) => ({
    userId: users.id(index),
    primaryEmail: `student.${label(index)}@example.org`,
    orgUnitPath: '/Students/Example',
    givenName: 'Student',
    familyName: label(index),
    fullName: users.text(index),
    suspended: false,
    suspensionReason: null,
    archived: false,
    lastLoginTime: observedAt,
    creationTime: observedAt,
    twoStepEnrolled: true,
    isAdmin: false,
    isDelegatedAdmin: false,
    department: null,
    title: null,
    aliases: [],
    customSchemas: {},
    lastEntitySync: observedAt,
    stale: false,
    recordVersion: 1,
  }),
  sync: { userCount: rowCount },
  spec: {},
};

const actions = [
  'devices:read',
  'devices:write',
  'devices:commands',
  'devices:status',
  'devices:bulk-actions',
  'users:read',
  'users:write',
  'users:bulk-actions',
];

/** A held request that answers when the test releases it, not after a time. */
interface Hold {
  /** Resolves when the held request reaches the server. */
  started: Promise<void>;
  /** Answers the request. `fail` makes the spec read fail with HTTP 500. */
  release: (result?: 'answer' | 'fail') => void;
}

/** The test asks the mock to fail the held selection spec read. */
class SelectionReadFailure extends Error {}

/** The server side of one grid: its rows, its selection, and the requests that it received. */
class Server {
  readonly ops: Op[][] = [];
  readonly reads: Record<string, number> = {};
  readonly fulfilled: Record<string, number> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly queries: any[] = [];
  private terms: Predicate[][] = [];
  private added = new Set<number>();
  private excluded = new Set<number>();
  private expiredAt: string | null = null;
  private readonly holds = new Map<
    string,
    {
      begin: () => void;
      wait: () => Promise<'answer' | 'fail'>;
    }
  >();

  constructor(private readonly grid: Grid) {}

  /**
   * Holds the requests of one path until the returned event releases them. Requests
   * that arrive after the release answer as usual.
   */
  hold(path: string): Hold {
    let begin: () => void = () => undefined;
    const started = new Promise<void>((resolve) => (begin = resolve));
    const waiters: Array<(result: 'answer' | 'fail') => void> = [];
    const release = (result: 'answer' | 'fail') => {
      this.holds.delete(path);
      for (const resolve of waiters.splice(0)) resolve(result);
    };
    this.holds.set(path, {
      begin,
      wait: () => new Promise((resolve) => waiters.push(resolve)),
    });
    return {
      started,
      release: (result = 'answer') => release(result),
    };
  }

  /** The person leaves the selection behind, as an ended selection would. */
  clearSelection(): void {
    this.terms = [];
    this.added.clear();
    this.excluded.clear();
  }

  /** The selection passes its documented expiry. */
  expireSelection(): void {
    this.clearSelection();
    this.expiredAt = new Date(Date.now() - 1_000).toISOString();
  }

  private matching(predicates: Predicate[]): number[] {
    return Array.from({ length: rowCount }, (_, index) => index + 1).filter(
      (index) =>
        predicates.every(({ value }) =>
          this.grid.text(index).includes(value ?? ''),
        ),
    );
  }

  private selected(): Set<number> {
    const all = this.terms.flatMap((term) => this.matching(term));
    return new Set(
      [...all, ...this.added].filter((index) => !this.excluded.has(index)),
    );
  }

  private apply(op: Op): void {
    if (op.op === 'deselectAll') {
      this.clearSelection();
    } else if (op.op === 'selectAll') {
      this.terms.push(op.predicates);
      this.excluded.clear();
    } else
      for (const id of op.ids) {
        const index = Number(id.slice(-4));
        const select = op.op === 'select';
        (select ? this.added : this.excluded).add(index);
        (select ? this.excluded : this.added).delete(index);
      }
  }

  /** The answer of one request below the entity route. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async answer(path: string, body: any): Promise<unknown> {
    this.reads[path] = (this.reads[path] ?? 0) + 1;
    if (path === '/query') this.queries.push(body);
    if (path === '/selection/ops') this.ops.push(body.ops);
    const hold = this.holds.get(path);
    if (hold) {
      hold.begin();
      if ((await hold.wait()) === 'fail') throw new SelectionReadFailure();
    }
    if (path === '/selection/ops')
      for (const op of body.ops as Op[]) this.apply(op);
    if (path === '/selection' || path === '/selection/ops')
      return {
        selection: {
          terms: this.terms.map((predicates) => ({
            type: 'all',
            predicates,
          })),
          ...this.grid.spec,
          added: this.added.size,
          excluded: this.excluded.size,
          selectedCount: this.selected().size,
          expiredAt: this.expiredAt,
        },
      };
    if (path === '/selection/resolve') {
      const selected = this.selected();
      return {
        selected: Object.fromEntries(
          (body.rowIds as string[]).map((id) => [
            id,
            selected.has(Number(id.slice(-4))),
          ]),
        ),
      };
    }
    if (path === '/query') {
      const selected = this.selected();
      const matching = this.matching(body.predicates).filter(
        (index) => !body.selection || selected.has(index),
      );
      return {
        page: {
          rows: matching
            .slice(body.offset, body.offset + body.limit)
            .map(this.grid.row),
          matching: matching.length,
          total: rowCount,
          observedAt,
          refreshJobId: null,
        },
      };
    }
    if (path === '/sync')
      return {
        sync: {
          customerId: 'C0123456',
          generation: 1,
          status: 'ready',
          observedAt,
          ...this.grid.sync,
          failure: null,
          startedAt: null,
          checkedAt: null,
          stale: false,
        },
      };
    if (path === '/freshness')
      return { freshness: { stale: 0, refreshing: false } };
    if (path === '/org-units') return { orgUnits: [] };
    if (path === '/attribute-categories') return { categories: [] };
    if (path === '/updates/access')
      return {
        state: 'granted',
        scope:
          'https://www.googleapis.com/auth/admin.directory.device.chromeos',
        failure: null,
        checkedAt: observedAt,
      };
    return null;
  }
}

/** The answers of the shell. */
const shell: Record<string, unknown> = {
  '/api/application': {
    phase: 3,
    authenticationConfigured: true,
    version: 'development',
    build: 'client-review',
  },
  '/api/auth/session': {
    identity: {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      displayName: 'District operator',
      permissionVersion: 1,
      permissions: [],
      grants: actions.map((action) => ({
        action,
        scope: { kind: 'platform' },
      })),
      assetCoverage: actions.map((action) => ({ action, coverage: 'all' })),
      preferences: { theme: 'light', navigationCollapsed: false },
    },
    csrfToken: 'a'.repeat(64),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  },
  '/api/customer': { customer: null },
  '/api/google-connection': { connection: null },
  '/api/google-connection/health': { health: null },
  '/api/jobs/activity': { jobs: [], seenAt: null },
};

async function open(page: Page, grid: Grid): Promise<Server> {
  const server = new Server(grid);
  await installLiveStreams(page);
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.startsWith(`${grid.api}/`)) {
      const sub = path.slice(grid.api.length);
      try {
        const json = await server.answer(
          sub,
          request.method() === 'POST' ? request.postDataJSON() : null,
        );
        if (json === null || json === undefined)
          return route.fulfill({ status: 404, json: {} });
        await route.fulfill({ json });
        server.fulfilled[sub] = (server.fulfilled[sub] ?? 0) + 1;
      } catch (error) {
        if (error instanceof SelectionReadFailure) {
          await route.fulfill({
            status: 500,
            json: { reason: 'selection-read-failed' },
          });
          return;
        }
        throw error;
      }
      return;
    }
    const json = shell[path];
    return route.fulfill(json ? { json } : { status: 404, json: {} });
  });
  await page.goto(`/${grid.name.toLowerCase()}`);
  await expect(total(page, 0)).toBeVisible();
  return server;
}

const button = (page: Page, name: string) =>
  page.getByRole('button', { name, exact: true });
const total = (page: Page, count: number) =>
  page.getByText(`Total Selected: ${count}`, { exact: true });
const checkbox = (page: Page, grid: Grid, index: number) =>
  page.locator(`.ag-row[row-id="${grid.id(index)}"] input[type="checkbox"]`);
const cell = (page: Page, grid: Grid, index: number) =>
  page.getByRole('gridcell', { name: grid.text(index), exact: true });
const backLink = (page: Page, grid: Grid) =>
  page.getByRole('link', { name: `Back to ${grid.name.toLowerCase()}` });

/** Selects the first row, opens Show All Selected, and opens the details of that row. */
async function openSelectedRowDetails(
  page: Page,
  grid: Grid,
  server: Server,
): Promise<void> {
  await checkbox(page, grid, 1).check();
  await expect(total(page, 1)).toBeVisible();
  const specBefore = server.fulfilled['/selection'] ?? 0;
  const resolveBefore = server.fulfilled['/selection/resolve'] ?? 0;
  await button(page, 'Show All Selected (1)').click();
  await expect(button(page, 'Show All Records')).toBeVisible();
  await expect(cell(page, grid, 1)).toBeVisible();
  // The selected view's own spec and hydration reads finish before the row opens.
  await expect
    .poll(() => server.fulfilled['/selection'] ?? 0)
    .toBeGreaterThan(specBefore);
  await expect
    .poll(() => server.fulfilled['/selection/resolve'] ?? 0)
    .toBeGreaterThan(resolveBefore);
  await page
    .getByRole('button', { name: `Open details for ${grid.text(1)}` })
    .click();
  await expect(backLink(page, grid)).toBeVisible();
}

/** Records whether the grid ever shows one text as a cell or a row. */
async function watchForRowText(page: Page, text: string): Promise<void> {
  await page.evaluate((needle) => {
    const watched = window as unknown as {
      __shownRowText?: boolean;
      __rowWatch?: MutationObserver;
    };
    watched.__shownRowText = false;
    const check = () => {
      for (const element of document.querySelectorAll(
        '[role="gridcell"], .ag-row',
      ))
        if ((element.textContent ?? '').includes(needle))
          watched.__shownRowText = true;
    };
    watched.__rowWatch?.disconnect();
    check();
    watched.__rowWatch = new MutationObserver(check);
    watched.__rowWatch.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }, text);
}

const sawRowText = (page: Page) =>
  page.evaluate(() =>
    Boolean((window as unknown as { __shownRowText?: boolean }).__shownRowText),
  );

for (const grid of [devices, users])
  test.describe(`the ${grid.name} grid after Back`, () => {
    test('keeps Show All Selected when the selection spec arrives after the selection answer', async ({
      page,
    }) => {
      const server = await open(page, grid);
      await openSelectedRowDetails(page, grid, server);
      await watchForRowText(page, grid.text(2));
      server.queries.length = 0;
      const hold = server.hold('/selection');

      await backLink(page, grid).click();
      await hold.started;
      // The selection answer arrived and the footer joined the status bar while the
      // count is still unknown. The grid keeps the selected rows and reads no other row.
      await expect(
        page.getByText('Total Selected: …', { exact: true }),
      ).toBeVisible();
      await expect(cell(page, grid, 1)).toBeVisible();
      await expect(cell(page, grid, 2)).toHaveCount(0);
      expect(server.queries.every((body) => body?.selection)).toBe(true);
      expect(await sawRowText(page)).toBe(false);

      hold.release('answer');

      await expect(button(page, 'Show All Records')).toBeVisible();
      await expect(total(page, 1)).toBeVisible();
      await expect(cell(page, grid, 1)).toBeVisible();
      await expect(cell(page, grid, 2)).toHaveCount(0);
      expect(await sawRowText(page)).toBe(false);
      expect(server.queries.length).toBeGreaterThan(0);
      expect(server.queries.every((body) => body?.selection)).toBe(true);
      if (process.env['CC_SCREENSHOT_DIR']) {
        mkdirSync(process.env['CC_SCREENSHOT_DIR'], { recursive: true });
        await page.screenshot({
          path: join(
            process.env['CC_SCREENSHOT_DIR'],
            `${grid.name.toLowerCase()}-back-selected-view.png`,
          ),
          fullPage: true,
        });
      }
    });

    test('enters Show All Selected when the selection spec arrives before the selection answer', async ({
      page,
    }) => {
      const server = await open(page, grid);
      await openSelectedRowDetails(page, grid, server);
      await watchForRowText(page, grid.text(2));
      server.queries.length = 0;
      const specBefore = server.fulfilled['/selection'] ?? 0;
      const hold = server.hold('/selection/resolve');

      await backLink(page, grid).click();
      await hold.started;
      await expect
        .poll(() => server.fulfilled['/selection'] ?? 0)
        .toBeGreaterThan(specBefore);
      hold.release('answer');

      await expect(button(page, 'Show All Records')).toBeVisible();
      await expect(total(page, 1)).toBeVisible();
      await expect(cell(page, grid, 1)).toBeVisible();
      await expect(cell(page, grid, 2)).toHaveCount(0);
      expect(await sawRowText(page)).toBe(false);
      expect(server.queries.length).toBeGreaterThan(0);
      expect(server.queries.every((body) => body?.selection)).toBe(true);
    });

    test('shows all records after Back when the selection is empty', async ({
      page,
    }) => {
      const server = await open(page, grid);
      await openSelectedRowDetails(page, grid, server);
      server.clearSelection();
      server.queries.length = 0;
      const queryBefore = server.fulfilled['/query'] ?? 0;
      const hold = server.hold('/selection');

      await backLink(page, grid).click();
      await hold.started;
      // The grid reads the selected view (no row yet) while the spec is unknown.
      await expect
        .poll(() => server.fulfilled['/query'] ?? 0)
        .toBeGreaterThan(queryBefore);
      expect(server.queries.every((body) => body?.selection)).toBe(true);
      hold.release('answer');

      await expect(cell(page, grid, 1)).toBeVisible();
      await expect(cell(page, grid, 2)).toBeVisible();
      await expect(button(page, 'Show All Selected (0)')).toBeVisible();
      await expect(button(page, 'Show All Records')).toHaveCount(0);
      await expect(total(page, 0)).toBeVisible();
    });

    test('shows all records after Back when the selection is expired', async ({
      page,
    }) => {
      const server = await open(page, grid);
      await openSelectedRowDetails(page, grid, server);
      server.expireSelection();
      server.queries.length = 0;
      const queryBefore = server.fulfilled['/query'] ?? 0;
      const hold = server.hold('/selection');

      await backLink(page, grid).click();
      await hold.started;
      await expect
        .poll(() => server.fulfilled['/query'] ?? 0)
        .toBeGreaterThan(queryBefore);
      expect(server.queries.every((body) => body?.selection)).toBe(true);
      hold.release('answer');

      await expect(cell(page, grid, 1)).toBeVisible();
      await expect(cell(page, grid, 2)).toBeVisible();
      await expect(button(page, 'Show All Selected (0)')).toBeVisible();
      await expect(button(page, 'Show All Records')).toHaveCount(0);
      await expect(total(page, 0)).toBeVisible();
    });

    test('shows all records after Back when the selection spec read fails', async ({
      page,
    }) => {
      const server = await open(page, grid);
      await openSelectedRowDetails(page, grid, server);
      server.queries.length = 0;
      const specBefore = server.fulfilled['/selection'] ?? 0;
      const hold = server.hold('/selection');

      await backLink(page, grid).click();
      await hold.started;
      await expect(
        page.getByText('Total Selected: …', { exact: true }),
      ).toBeVisible();
      await expect(cell(page, grid, 1)).toBeVisible();
      await expect(cell(page, grid, 2)).toHaveCount(0);

      hold.release('fail');

      await expect(cell(page, grid, 2)).toBeVisible();
      // The grid's own all-records query reads the spec again. The wait ended on the
      // failed read, so that later spec does not reopen Show All Selected.
      await expect
        .poll(() => server.fulfilled['/selection'] ?? 0)
        .toBeGreaterThan(specBefore);
      await expect(button(page, 'Show All Records')).toHaveCount(0);
      await expect(cell(page, grid, 1)).toBeVisible();
      await expect(cell(page, grid, 2)).toBeVisible();
    });
  });
