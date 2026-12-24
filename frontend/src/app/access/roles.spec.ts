import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import {
  ASSET_ACTIONS,
  assetActionIncludes,
  assetActionLabels,
  wholeDomainActions,
  type AssetAction,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import type { AccessPermissionCatalog } from './access.store';
import { AccessRoles } from './roles';

const IDS = {
  platform: '11111111-1111-4111-8111-111111111111',
  superAdmin: '22222222-2222-4222-8222-222222222222',
  building: '33333333-3333-4333-8333-333333333333',
  techLead: '44444444-4444-4444-8444-444444444444',
};

const BT: AssetAction[] = [
  'devices:read',
  'devices:write',
  'devices:bulk-actions',
  'devices:commands',
  'devices:status',
  'users:read',
];

const catalog: AccessPermissionCatalog = {
  areas: [
    { area: 'devices', actions: ASSET_ACTIONS.slice(0, 8) },
    { area: 'users', actions: ASSET_ACTIONS.slice(8, 13) },
    { area: 'jobs', actions: ASSET_ACTIONS.slice(13) },
  ].map(({ area, actions }) => ({
    area: area as 'devices' | 'users' | 'jobs',
    permissions: actions.map((action) => ({
      action,
      label: assetActionLabels[action],
      includes: [...assetActionIncludes[action]],
      wholeDomain: (wholeDomainActions as readonly string[]).includes(action),
    })),
  })),
};

const baseRows = () => [
  {
    roleId: IDS.superAdmin,
    name: 'Asset Super Admin',
    builtin: 'asset-super-admin',
    permissionCount: 15,
    assignmentCount: 1,
    revision: 1,
  },
  {
    roleId: IDS.platform,
    name: 'Platform Admin',
    builtin: 'platform-admin',
    permissionCount: 15,
    assignmentCount: 2,
    revision: 1,
  },
  {
    roleId: IDS.building,
    name: 'Building Technician',
    builtin: null,
    permissionCount: BT.length,
    assignmentCount: 1,
    revision: 3,
  },
  {
    roleId: IDS.techLead,
    name: 'Tech Lead',
    builtin: null,
    permissionCount: 3,
    assignmentCount: 0,
    revision: 1,
  },
];

const detail = () => ({
  roleId: IDS.building,
  name: 'Building Technician',
  builtin: null,
  revision: 3,
  permissions: BT,
  coverage: BT,
});

interface RunningJob {
  displayId: string;
  entity: 'device' | 'user';
  skippedCount: number;
}

const SESSION_LINE =
  'Signed-in people keep their session. Their next request uses the new permissions.';

const savedRole = () => ({
  roleId: IDS.building,
  name: 'Building Technician',
  builtin: null,
  revision: 4,
  permissions: BT.filter((action) => action !== 'devices:write'),
});

function saveResponse(runningJobs: RunningJob[]): Response {
  return Response.json({
    receiptId: IDS.building,
    correlationId: IDS.building,
    role: savedRole(),
    affectedPrincipals: 1,
    runningJobs,
  });
}

function setup(options: {
  canManage?: boolean;
  rows?: () => ReturnType<typeof baseRows>;
  rolesAnswer?: () => Response;
  permissionsAnswer?: () => Response;
  save?: () => Response;
}) {
  const request = vi.fn(async (path: string, body?: unknown) => {
    if (path === '/api/access/permissions')
      return options.permissionsAnswer?.() ?? Response.json(catalog);
    if (path === '/api/access/roles')
      return (
        options.rolesAnswer?.() ??
        Response.json({ items: options.rows?.() ?? baseRows() })
      );
    if (path.endsWith('/delete') && body !== undefined)
      return Response.json({
        receiptId: IDS.building,
        correlationId: IDS.building,
        affectedPrincipals: 0,
      });
    if (body !== undefined) return options.save?.() ?? saveResponse([]);
    if (path === `/api/access/roles/${IDS.building}`)
      return Response.json(detail());
    return Response.json({});
  });
  TestBed.configureTestingModule({
    imports: [AccessRoles],
    providers: [
      {
        provide: AuthStore,
        useValue: {
          request,
          session: () => ({
            identity: {
              id: 'actor',
              permissionVersion: 1,
              grants: [],
              preferences: { theme: 'light', navigationCollapsed: false },
            },
            csrfToken: 'session',
          }),
          interrupted: () => false,
          metadata: () => ({ phase: 3 }),
          can: () => options.canManage ?? true,
        },
      },
    ],
  });
  return { request };
}

async function render(options: Parameters<typeof setup>[0] = {}) {
  const { request } = setup(options);
  const fixture = TestBed.createComponent(AccessRoles);
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('table')).not.toBeNull();
  });
  return { fixture, element: fixture.nativeElement as HTMLElement, request };
}

function row(element: HTMLElement, name: string): HTMLElement {
  const found = [...element.querySelectorAll('tbody tr')].find((item) =>
    item.textContent?.includes(name),
  );
  if (!found) throw new Error(`No row ${name}`);
  return found as HTMLElement;
}

it('renders built-in rows as plain text and Platform Admin as All', async () => {
  const { element } = await render();
  const platform = row(element, 'Platform Admin');
  const superAdmin = row(element, 'Asset Super Admin');
  expect(platform.querySelector('button')).toBeNull();
  expect(superAdmin.querySelector('button')).toBeNull();
  expect(platform.querySelectorAll('td')[2].textContent?.trim()).toBe('All');
  expect(superAdmin.querySelectorAll('td')[2].textContent?.trim()).toBe('15');
  expect(platform.querySelectorAll('td')[1].textContent?.trim()).toBe(
    'Built-in',
  );
});

it('shows the empty card for built-in rows and the toolbar button for one custom row', async () => {
  const empty = await render({ rows: () => baseRows().slice(0, 2) });
  expect(empty.element.querySelector('#create-role-empty')).not.toBeNull();
  expect(empty.element.querySelector('#create-role-toolbar')).toBeNull();
  expect(empty.element.textContent).toContain('No custom roles yet');
  TestBed.resetTestingModule();
  const full = await render();
  expect(full.element.querySelector('#create-role-toolbar')).not.toBeNull();
  expect(full.element.querySelector('#create-role-empty')).toBeNull();
});

it('hides every write control and every custom link without manage', async () => {
  const { element } = await render({ canManage: false });
  expect(element.querySelector('#create-role-toolbar')).toBeNull();
  expect(element.querySelector('#create-role-empty')).toBeNull();
  expect(
    element.querySelector('[aria-label="Open role Building Technician"]'),
  ).toBeNull();
  expect(element.textContent).toContain('Building Technician');
});

async function openBuilding(
  fixture: ReturnType<typeof TestBed.createComponent<AccessRoles>>,
  element: HTMLElement,
): Promise<void> {
  (
    element.querySelector(
      '[aria-label="Open role Building Technician"]',
    ) as HTMLElement
  ).click();
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      element.querySelector<HTMLInputElement>('input[type="text"]')?.value,
    ).toBe('Building Technician');
  });
}

function saveButton(element: HTMLElement): HTMLButtonElement {
  return [...element.querySelectorAll('button')].find(
    (item) => item.textContent?.trim() === 'Save role',
  ) as HTMLButtonElement;
}

function noteLines(element: HTMLElement): string[] {
  return [...element.querySelectorAll('.saved-note p')].map(
    (item) => item.textContent?.replace(/\s+/g, ' ').trim() ?? '',
  );
}

function savedTitle(element: HTMLElement): string {
  const spans = element.querySelectorAll('.saved-note .saved-head span');
  return spans[spans.length - 1]?.textContent?.trim() ?? '';
}

async function changeAndSave(
  fixture: ReturnType<typeof TestBed.createComponent<AccessRoles>>,
  element: HTMLElement,
): Promise<void> {
  await openBuilding(fixture, element);
  (
    element.querySelector(
      'input[type="checkbox"][aria-label="Device Write"]',
    ) as HTMLInputElement
  ).click();
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(saveButton(element).disabled).toBe(false);
  });
  saveButton(element).click();
}

it('shows no empty-card button without manage when every row is built-in', async () => {
  const { element } = await render({
    canManage: false,
    rows: () => baseRows().slice(0, 2),
  });
  expect(element.textContent).toContain('No custom roles yet');
  expect(element.querySelector('#create-role-empty')).toBeNull();
  expect(element.querySelector('#create-role-toolbar')).toBeNull();
  expect(element.querySelector('[aria-label^="Open role"]')).toBeNull();
});

it('shows the error card and no job line when the post-save read fails', async () => {
  let rolesReads = 0;
  const { fixture, element } = await render({
    rolesAnswer: () => {
      rolesReads += 1;
      if (rolesReads > 1)
        return Response.json({ reason: 'unavailable' }, { status: 503 });
      return Response.json({ items: baseRows() });
    },
    save: () =>
      saveResponse([
        { displayId: 'UPD-041', entity: 'device', skippedCount: 48 },
      ]),
  });
  await changeAndSave(fixture, element);
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.querySelector('.error-card')).not.toBeNull();
  });
  expect(element.querySelector('.saved-note')).toBeNull();
  expect(element.textContent).not.toContain('1 access assignment uses it');
  expect(element.textContent).not.toContain('remaining devices');
});

it('reads the saved count from the fresh row, not the cached one', async () => {
  let rolesReads = 0;
  const rowsWithCount = (count: number) =>
    baseRows().map((item) =>
      item.roleId === IDS.building ? { ...item, assignmentCount: count } : item,
    );
  const { fixture, element } = await render({
    rolesAnswer: () => {
      rolesReads += 1;
      return Response.json({
        items: rowsWithCount(rolesReads === 1 ? 1 : 2),
      });
    },
  });
  expect(element.textContent).toContain('Building Technician');
  await openBuilding(fixture, element);
  (
    element.querySelector(
      'input[type="checkbox"][aria-label="Device Write"]',
    ) as HTMLInputElement
  ).click();
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(saveButton(element).disabled).toBe(false);
  });
  saveButton(element).click();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.querySelector('.saved-note')?.textContent).toContain(
      'Building Technician saved · 2 access assignments use it',
    );
  });
  expect(element.querySelector('.saved-note')?.textContent).not.toContain(
    '1 access assignment uses it',
  );
});

it('retries a failed catalog read and keeps the name draft', async () => {
  let permissionsFail = true;
  const { fixture, element } = await render({
    permissionsAnswer: () =>
      permissionsFail
        ? Response.json({ reason: 'unavailable' }, { status: 503 })
        : Response.json(catalog),
  });
  await openBuilding(fixture, element);
  expect(element.querySelector('.editor-error')?.textContent).toContain(
    'Access settings are unavailable. Try again.',
  );
  const name = element.querySelector<HTMLInputElement>('input[type="text"]');
  name!.value = 'Renamed role';
  name!.dispatchEvent(new Event('input'));
  fixture.detectChanges();
  permissionsFail = false;
  (
    [...element.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === 'Try again',
    ) as HTMLButtonElement
  ).click();
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(
      element.querySelector(
        'input[type="checkbox"][aria-label="Device Write"]',
      ),
    ).not.toBeNull();
  });
  expect(
    element.querySelector<HTMLInputElement>('input[type="text"]')?.value,
  ).toBe('Renamed role');
  expect(element.querySelector('.editor-error')).toBeNull();
});

it('shows the note lines after a save with the count of the new read', async () => {
  const { fixture, element, request } = await render();
  (
    element.querySelector(
      '[aria-label="Open role Building Technician"]',
    ) as HTMLElement
  ).click();
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(
      element.querySelector<HTMLInputElement>('input[type="text"]')?.value,
    ).toBe('Building Technician');
  });
  const write = element.querySelector<HTMLInputElement>(
    'input[type="checkbox"][aria-label="Device Write"]',
  );
  write?.click();
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    const save = [...element.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === 'Save role',
    ) as HTMLButtonElement | undefined;
    expect(save?.disabled).toBe(false);
  });
  const saveControl = [...element.querySelectorAll('button')].find(
    (item) => item.textContent?.trim() === 'Save role',
  ) as HTMLButtonElement;
  saveControl.click();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(
      request.mock.calls.some((call) => call[1] !== undefined),
      `save request (disabled ${saveControl.disabled}, calls ${request.mock.calls.length}, state ${element.querySelector('.dlg-state')?.textContent})`,
    ).toBe(true);
  });
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(
      element.querySelector('.saved-note')?.textContent,
      `note (calls ${request.mock.calls.map((call) => call[0]).join(' ')}, dialog ${!!element.querySelector('[role="dialog"]')}, state ${element.querySelector('.dlg-state')?.textContent})`,
    ).toContain('Building Technician saved · 1 access assignment uses it');
  });
  const note = element.querySelector('.saved-note')?.textContent ?? '';
  expect(note).toContain(
    'Signed-in people keep their session. Their next request uses the new permissions.',
  );
  expect(note).not.toContain('Job');
});

it('shows the three lines of state 10 in order after a save with one entry', async () => {
  const { fixture, element } = await render({
    save: () =>
      saveResponse([
        { displayId: 'UPD-041', entity: 'device', skippedCount: 48 },
      ]),
  });
  await changeAndSave(fixture, element);
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(noteLines(element)).toHaveLength(2);
  });
  const note = element.querySelector('.saved-note') as HTMLElement;
  expect(note.getAttribute('role')).toBe('status');
  expect(note.getAttribute('aria-labelledby')).toBe('saved-note-title');
  expect(note.querySelector('#saved-note-title')).not.toBeNull();
  expect(savedTitle(element)).toBe(
    'Building Technician saved · 1 access assignment uses it',
  );
  expect(noteLines(element)).toEqual([
    SESSION_LINE,
    'Job UPD-041 skips its 48 remaining devices.',
  ]);
  const children = [...note.querySelectorAll('.saved-head, p')];
  expect(children.map((child) => child.tagName)).toEqual(['DIV', 'P', 'P']);
});

it('shows one line for each entry in the order of the answer', async () => {
  const { fixture, element } = await render({
    save: () =>
      saveResponse([
        { displayId: 'UPD-041', entity: 'device', skippedCount: 48 },
        { displayId: 'UAT-012', entity: 'user', skippedCount: 48 },
        { displayId: 'UPD-042', entity: 'device', skippedCount: 1 },
      ]),
  });
  await changeAndSave(fixture, element);
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(noteLines(element)).toHaveLength(4);
  });
  expect(noteLines(element)).toEqual([
    SESSION_LINE,
    'Job UPD-041 skips its 48 remaining devices.',
    'Job UAT-012 skips its 48 remaining users.',
    'Job UPD-042 skips its 1 remaining device.',
  ]);
});

it('shows only the two built lines when the list is empty', async () => {
  const { fixture, element } = await render({ save: () => saveResponse([]) });
  await changeAndSave(fixture, element);
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(savedTitle(element)).toBe(
      'Building Technician saved · 1 access assignment uses it',
    );
  });
  expect(noteLines(element)).toEqual([SESSION_LINE]);
  expect(element.querySelector('.saved-note')?.textContent).not.toContain(
    'Job',
  );
});

it('removes the job lines on a second save with an empty list', async () => {
  let saves = 0;
  const { fixture, element } = await render({
    save: () => {
      saves += 1;
      return saveResponse(
        saves === 1
          ? [{ displayId: 'UPD-041', entity: 'device', skippedCount: 48 }]
          : [],
      );
    },
  });
  await changeAndSave(fixture, element);
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(noteLines(element)).toContain(
      'Job UPD-041 skips its 48 remaining devices.',
    );
  });
  await changeAndSave(fixture, element);
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(saves).toBe(2);
    expect(noteLines(element)).toEqual([SESSION_LINE]);
  });
  expect(element.querySelector('.saved-note')?.textContent).not.toContain(
    'Job',
  );
});

it('removes the job lines on a delete', async () => {
  const { fixture, element, request } = await render({
    rows: () =>
      baseRows().map((item) =>
        item.roleId === IDS.building ? { ...item, assignmentCount: 0 } : item,
      ),
    save: () =>
      saveResponse([
        { displayId: 'UPD-041', entity: 'device', skippedCount: 48 },
      ]),
  });
  await changeAndSave(fixture, element);
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(noteLines(element)).toContain(
      'Job UPD-041 skips its 48 remaining devices.',
    );
  });
  await openBuilding(fixture, element);
  const remove = [...element.querySelectorAll('button')].find(
    (item) => item.textContent?.trim() === 'Delete role',
  ) as HTMLButtonElement;
  expect(remove.disabled).toBe(false);
  remove.click();
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.querySelector('.saved-note')).toBeNull();
    expect(
      request.mock.calls.some((call) => String(call[0]).endsWith('/delete')),
    ).toBe(true);
  });
  expect(element.textContent).not.toContain('Job UPD-041');
});
