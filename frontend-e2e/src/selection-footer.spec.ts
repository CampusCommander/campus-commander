import { expect, test, type Page } from '@playwright/test';
import { installLiveStreams } from './live-streams';

/**
 * SELECT-01: `Select All` and `Deselect All` act on the whole selection, not on the loaded
 * rows. The API is mocked, and no live Google call runs. The mock keeps the selection, so the
 * footer count and the row checkboxes follow the operations that the browser sent.
 */

/** The grid loads 100 rows. The rows after them stay unloaded. */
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
  /** The filter that names one row or ten rows by their text. */
  filter: string;
  field: string;
  id: (index: number) => string;
  text: (index: number) => string;
  row: (index: number) => Record<string, unknown>;
  sync: Record<string, unknown>;
  /** The part of the selection answer that only this entity holds. */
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

/** The server side of one grid: its rows, its selection, and the requests that it received. */
class Server {
  /** The operations of each request, in the order of arrival. */
  readonly ops: Op[][] = [];
  private readonly held = new Map<string, Promise<void>>();
  private terms: Predicate[][] = [];
  private added = new Set<number>();
  private excluded = new Set<number>();

  constructor(private readonly grid: Grid) {}

  /** The next requests of one path wait until the returned function runs. */
  hold(path: string): () => void {
    let release: () => void = () => undefined;
    this.held.set(path, new Promise((resolve) => (release = resolve)));
    return () => {
      this.held.delete(path);
      release();
    };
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
      this.terms = [];
      this.added.clear();
      this.excluded.clear();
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
    if (path === '/selection/ops') this.ops.push(body.ops);
    await this.held.get(path);
    if (path === '/selection/ops')
      for (const op of body.ops as Op[]) this.apply(op);
    if (path === '/selection' || path === '/selection/ops')
      return {
        selection: {
          terms: this.terms.map((predicates) => ({ type: 'all', predicates })),
          ...this.grid.spec,
          added: this.added.size,
          excluded: this.excluded.size,
          selectedCount: this.selected().size,
          expiredAt: null,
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
    const json = path.startsWith(`${grid.api}/`)
      ? await server.answer(
          path.slice(grid.api.length),
          request.method() === 'POST' ? request.postDataJSON() : null,
        )
      : shell[path];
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

async function addFilter(page: Page, grid: Grid, value: string) {
  await button(page, 'Add a filter').click();
  await page.getByRole('combobox', { name: 'Filter field' }).fill(grid.filter);
  await page.getByRole('option', { name: grid.filter, exact: true }).click();
  await page.getByLabel('Value').fill(value);
  await button(page, 'Apply').click();
}

const removeFilter = (page: Page) =>
  page.getByRole('button', { name: /^Remove filter/ }).click();

/** Select one row through a filter. The filter stays. */
async function selectFiltered(page: Page, grid: Grid, index: number) {
  await addFilter(page, grid, grid.text(index));
  await expect(button(page, 'Select All (1)')).toBeVisible();
  await checkbox(page, grid, index).check();
  await expect(total(page, 1)).toBeVisible();
}

for (const grid of [devices, users])
  test.describe(`the ${grid.name} selection footer`, () => {
    test('Deselect All clears a selected row off the loaded page', async ({
      page,
    }) => {
      const server = await open(page, grid);
      await selectFiltered(page, grid, rowCount);
      await removeFilter(page);
      await expect(checkbox(page, grid, 1)).toBeVisible();
      await expect(page.getByText('Selected on current page: 0')).toBeVisible();
      server.ops.length = 0;

      await button(page, 'Deselect All').click();

      await expect(total(page, 0)).toBeVisible();
      expect(server.ops).toEqual([[{ op: 'deselectAll' }]]);
      await expect(button(page, 'Show All Selected (0)')).toBeDisabled();
    });

    test('Deselect All clears a selected row on the page', async ({ page }) => {
      const server = await open(page, grid);
      await checkbox(page, grid, 1).check();
      await expect(total(page, 1)).toBeVisible();
      server.ops.length = 0;

      await button(page, 'Deselect All').click();

      await expect(total(page, 0)).toBeVisible();
      await expect(checkbox(page, grid, 1)).not.toBeChecked();
      expect(server.ops).toEqual([[{ op: 'deselectAll' }]]);
    });

    test('Deselect All clears a Select All term off the loaded page', async ({
      page,
    }) => {
      const server = await open(page, grid);
      const ten = grid.text(240).slice(0, -1);
      await addFilter(page, grid, ten);
      await button(page, 'Select All (10)').click();
      await expect(total(page, 10)).toBeVisible();
      await expect(page.getByText('Selected by filter:')).toBeVisible();
      await removeFilter(page);
      await expect(checkbox(page, grid, 1)).toBeVisible();
      server.ops.length = 0;

      await button(page, 'Deselect All').click();

      await expect(total(page, 0)).toBeVisible();
      await expect(page.getByText('Selected by filter:')).toHaveCount(0);
      expect(server.ops).toEqual([[{ op: 'deselectAll' }]]);
    });

    test('Select All selects the rows after a fully selected page', async ({
      page,
    }) => {
      const server = await open(page, grid);
      await page
        .locator('.ag-header-select-all input[type="checkbox"]')
        .first()
        .check();
      await expect(total(page, 100)).toBeVisible();
      server.ops.length = 0;

      await button(page, `Select All (${rowCount})`).click();

      await expect(total(page, rowCount)).toBeVisible();
      expect(server.ops).toEqual([[{ op: 'selectAll', predicates: [] }]]);
    });

    test('Deselect All clears the rows that load after the press', async ({
      page,
    }) => {
      const server = await open(page, grid);
      await selectFiltered(page, grid, 1);
      server.ops.length = 0;
      const releaseRows = server.hold('/query');
      const releaseOps = server.hold('/selection/ops');
      await removeFilter(page);

      await button(page, 'Deselect All').click();

      // The rows arrive while the server still holds the selection.
      releaseRows();
      await expect(checkbox(page, grid, 1)).toBeChecked();
      // A row that the person selects now waits behind the press, and it stays selected.
      await expect.poll(() => server.ops).toHaveLength(1);
      await checkbox(page, grid, 2).check();
      releaseOps();
      await expect(total(page, 1)).toBeVisible();
      await expect(checkbox(page, grid, 1)).not.toBeChecked();
      await expect(checkbox(page, grid, 2)).toBeChecked();
      expect(server.ops).toEqual([
        [{ op: 'deselectAll' }],
        [{ op: 'select', ids: [grid.id(2)] }],
      ]);
    });

    test('Deselect All drops a selection that waits behind a slow request', async ({
      page,
    }) => {
      const server = await open(page, grid);
      await addFilter(page, grid, grid.text(240).slice(0, -1));
      const release = server.hold('/selection/ops');
      await checkbox(page, grid, 240).check();
      await expect.poll(() => server.ops).toHaveLength(1);
      await checkbox(page, grid, 241).check();
      await removeFilter(page);
      await expect(checkbox(page, grid, 1)).toBeVisible();

      await button(page, 'Deselect All').click();
      release();
      await expect.poll(() => server.ops).toHaveLength(2);
      // A later selection flushes the queue, so nothing else waits in it.
      await checkbox(page, grid, 1).check();

      await expect(total(page, 1)).toBeVisible();
      expect(server.ops).toEqual([
        [{ op: 'select', ids: [grid.id(240)] }],
        [{ op: 'deselectAll' }],
        [{ op: 'select', ids: [grid.id(1)] }],
      ]);
    });

    test('the selected view keeps Select All to its rows and clears without rows', async ({
      page,
    }) => {
      const server = await open(page, grid);
      await checkbox(page, grid, 1).check();
      await checkbox(page, grid, 2).check();
      await button(page, 'Show All Selected (2)').click();
      await expect(button(page, 'Select All (2)')).toBeVisible();
      server.ops.length = 0;

      await button(page, 'Select All (2)').click();
      // The next change flushes the queue. Select All left nothing in it.
      await checkbox(page, grid, 1).uncheck();
      await expect(total(page, 1)).toBeVisible();
      expect(server.ops).toEqual([[{ op: 'deselect', ids: [grid.id(1)] }]]);

      // The filter matches no selected row, so the view holds no row.
      await addFilter(page, grid, grid.text(rowCount));
      await expect(button(page, 'Select All (0)')).toBeVisible();
      server.ops.length = 0;
      await button(page, 'Deselect All').click();
      await expect(total(page, 0)).toBeVisible();
      expect(server.ops).toEqual([[{ op: 'deselectAll' }]]);
    });
  });

test('Bulk Actions has no device to act on after Deselect All', async ({
  page,
}) => {
  await open(page, devices);
  await selectFiltered(page, devices, rowCount);
  await removeFilter(page);
  await expect(checkbox(page, devices, 1)).toBeVisible();
  const entries = ['Update device', 'Send command', 'Change status'];
  await button(page, 'Bulk Actions').click();
  for (const name of entries)
    await expect(page.getByRole('menuitem', { name })).toBeEnabled();
  await page.keyboard.press('Escape');

  await button(page, 'Deselect All').click();
  await expect(total(page, 0)).toBeVisible();

  await button(page, 'Bulk Actions').click();
  for (const name of entries)
    await expect(page.getByRole('menuitem', { name })).toBeDisabled();
});
