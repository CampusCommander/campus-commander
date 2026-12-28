import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { vi } from 'vitest';
import {
  ASSET_ACTIONS,
  assetActionIncludes,
  assetActionLabels,
  wholeDomainActions,
  type AssetAction,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { AccessStore, type AccessPermissionCatalog } from './access.store';
import { AccessRoleEditor } from './role-editor';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const REVISION = 7;

const AREA_ACTIONS: Readonly<Record<string, readonly AssetAction[]>> = {
  devices: ASSET_ACTIONS.slice(0, 8),
  users: ASSET_ACTIONS.slice(8, 14),
  jobs: ASSET_ACTIONS.slice(14),
};

const catalog: AccessPermissionCatalog = {
  areas: Object.entries(AREA_ACTIONS).map(([area, actions]) => ({
    area: area as 'devices' | 'users' | 'jobs',
    permissions: actions.map((action) => ({
      action,
      label: assetActionLabels[action],
      includes: [...assetActionIncludes[action]],
      wholeDomain: (wholeDomainActions as readonly string[]).includes(action),
    })),
  })),
};

const BT: AssetAction[] = [
  'devices:read',
  'devices:write',
  'devices:bulk-actions',
  'devices:commands',
  'devices:status',
  'users:read',
];

const BT_AFTER: AssetAction[] = [
  'devices:read',
  'devices:bulk-actions',
  'devices:commands',
  'devices:status',
  'users:read',
];

const roleRecord = (permissions = BT_AFTER) => ({
  roleId: ROLE_ID,
  name: 'Building Technician',
  builtin: null,
  revision: REVISION,
  permissions,
});

const roleDetail = { ...roleRecord(BT), coverage: BT };

const saveAnswer = () =>
  Response.json({
    receiptId: '22222222-2222-4222-8222-222222222222',
    correlationId: '33333333-3333-4333-8333-333333333333',
    role: roleRecord(),
    affectedPrincipals: 1,
    runningJobs: [],
  });

function setup(
  answer: (path: string, body?: unknown) => Promise<Response>,
  assignmentCount = 1,
  roleAnswer: () => Response = () => Response.json(roleDetail),
) {
  const request = vi.fn(async (path: string, body?: unknown) => {
    if (body === undefined && path === `/api/access/roles/${ROLE_ID}`)
      return roleAnswer();
    return answer(path, body);
  });
  TestBed.configureTestingModule({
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
          can: () => true,
        },
      },
    ],
  });
  const store = TestBed.inject(AccessStore);
  return { request, store, assignmentCount };
}

async function openEditor(
  answer: (path: string, body?: unknown) => Promise<Response>,
  assignmentCount = 1,
  roleAnswer: () => Response = () => Response.json(roleDetail),
): Promise<{
  fixture: ComponentFixture<AccessRoleEditor>;
  element: HTMLElement;
  request: ReturnType<typeof vi.fn>;
  store: InstanceType<typeof AccessStore>;
}> {
  const {
    request,
    store,
    assignmentCount: count,
  } = setup(answer, assignmentCount, roleAnswer);
  await store.loadRole(ROLE_ID);
  const fixture = TestBed.createComponent(AccessRoleEditor);
  fixture.componentRef.setInput('mode', 'edit');
  fixture.componentRef.setInput('roleId', ROLE_ID);
  fixture.componentRef.setInput('roleName', 'Building Technician');
  fixture.componentRef.setInput('assignmentCount', count);
  fixture.componentRef.setInput('catalog', catalog);
  fixture.detectChanges();
  TestBed.tick();
  await fixture.whenStable();
  fixture.detectChanges();
  return {
    fixture,
    element: fixture.nativeElement,
    request,
    store,
  };
}

function checkbox(element: HTMLElement, label: string): HTMLInputElement {
  const input = element.querySelector<HTMLInputElement>(
    `input[type="checkbox"][aria-label="${label}"]`,
  );
  if (!input) throw new Error(`No checkbox ${label}`);
  return input;
}

function button(element: HTMLElement, label: string): HTMLButtonElement {
  const match = [...element.querySelectorAll('button')].find(
    (item) => item.textContent?.trim() === label,
  );
  if (!match)
    throw new Error(`No button ${label}: ${element.textContent ?? ''}`);
  return match as HTMLButtonElement;
}

async function click(
  fixture: ReturnType<typeof TestBed.createComponent<AccessRoleEditor>>,
  element: HTMLElement,
  label: string,
): Promise<void> {
  button(element, label).click();
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
}

it('shows an included Read checked, disabled, and Included, and releases it', async () => {
  const { fixture, element } = await openEditor(async () => saveAnswer());
  const read = checkbox(element, 'Device Read');
  const write = checkbox(element, 'Device Write');
  expect(write.checked).toBe(true);
  expect(read.checked).toBe(true);
  expect(read.disabled).toBe(true);
  expect(element.textContent).toContain('Included');
  for (const label of [
    'Device Write',
    'Device Bulk Actions',
    'Device Commands',
    'Device Status',
  ]) {
    checkbox(element, label).click();
    fixture.detectChanges();
    await fixture.whenStable();
  }
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(checkbox(element, 'Device Read').disabled).toBe(false);
  });
  checkbox(element, 'Device Write').click();
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(checkbox(element, 'Device Read').disabled).toBe(true);
  });
});

it('sends every effective permission in catalog order with the opened revision', async () => {
  const { fixture, element, request } = await openEditor(async () =>
    saveAnswer(),
  );
  checkbox(element, 'Device Write').click();
  fixture.detectChanges();
  await fixture.whenStable();
  await click(fixture, element, 'Save role');
  expect(request).toHaveBeenCalledWith(`/api/access/roles/${ROLE_ID}`, {
    expectedRevision: REVISION,
    name: 'Building Technician',
    permissions: BT_AFTER,
  });
});

it('emits the saved role and its running jobs', async () => {
  const runningJobs = [
    { displayId: 'UPD-041', entity: 'device' as const, skippedCount: 48 },
    { displayId: 'UAT-012', entity: 'user' as const, skippedCount: 1 },
  ];
  const { fixture, element } = await openEditor(async () =>
    Response.json({
      receiptId: '22222222-2222-4222-8222-222222222222',
      correlationId: '33333333-3333-4333-8333-333333333333',
      role: roleRecord(),
      affectedPrincipals: 1,
      runningJobs,
    }),
  );
  const emitted: unknown[] = [];
  fixture.componentInstance.saved.subscribe((value) => emitted.push(value));
  checkbox(element, 'Device Write').click();
  fixture.detectChanges();
  await fixture.whenStable();
  await click(fixture, element, 'Save role');
  await vi.waitFor(() =>
    expect(emitted).toEqual([{ role: roleRecord(), runningJobs }]),
  );
});

it('enables Save role only after a change and disables it on return', async () => {
  const { fixture, element } = await openEditor(async () => saveAnswer());
  expect(button(element, 'Save role').disabled).toBe(true);
  checkbox(element, 'Device Write').click();
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(button(element, 'Save role').disabled).toBe(false);
  });
  checkbox(element, 'Device Write').click();
  fixture.detectChanges();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(button(element, 'Save role').disabled).toBe(true);
  });
});

it('keeps Delete role disabled while an assignment uses the role', async () => {
  const { element } = await openEditor(async () => saveAnswer(), 3);
  expect(element.textContent).toContain('3 access assignments use this role');
  expect(button(element, 'Delete role').disabled).toBe(true);
});

it('enables Delete role at no assignment and sends the opened revision', async () => {
  const { fixture, element, request } = await openEditor(
    async () =>
      Response.json({
        receiptId: ROLE_ID,
        correlationId: ROLE_ID,
        affectedPrincipals: 0,
      }),
    0,
  );
  expect(element.textContent).toContain('No access assignment uses this role');
  expect(button(element, 'Delete role').disabled).toBe(false);
  await click(fixture, element, 'Delete role');
  expect(request).toHaveBeenCalledWith(`/api/access/roles/${ROLE_ID}/delete`, {
    expectedRevision: REVISION,
  });
});

it('sends no second save while the first is pending', async () => {
  const gate: { resolve?: (response: Response) => void } = {};
  const { fixture, element, request } = await openEditor(
    () =>
      new Promise<Response>((resolve) => {
        gate.resolve = resolve;
      }),
  );
  checkbox(element, 'Device Write').click();
  fixture.detectChanges();
  await fixture.whenStable();
  const writes = () =>
    request.mock.calls.filter((call) => call[1] !== undefined).length;
  button(element, 'Save role').click();
  fixture.detectChanges();
  button(element, 'Save role').click();
  fixture.detectChanges();
  expect(writes()).toBe(1);
  gate.resolve?.(saveAnswer());
  await fixture.whenStable();
});

it('shows each refusal in its place and keeps the inputs', async () => {
  const cases: ReadonlyArray<[string, string, 'field' | 'bar', number]> = [
    ['name-taken', 'Another role has this name.', 'field', 400],
    ['name-invalid', 'Enter a name of 1 to 100 characters.', 'field', 400],
    ['permission-invalid', 'Choose at least one permission.', 'bar', 400],
    [
      'revision-changed',
      'Someone changed this role after you opened it. Close it and open it again.',
      'bar',
      400,
    ],
    ['builtin-fixed', 'Built-in roles stay fixed.', 'bar', 400],
    ['collection-required', 'Choose an OrgUnit collection.', 'bar', 400],
    [
      'access-reloaded',
      'Access settings are unavailable. Try again.',
      'bar',
      409,
    ],
    ['unavailable', 'Access settings are unavailable. Try again.', 'bar', 503],
  ];
  for (const [reason, text, place, status] of cases) {
    TestBed.resetTestingModule();
    const { fixture, element } = await openEditor(async () =>
      Response.json({ reason }, { status }),
    );
    checkbox(element, 'Device Write').click();
    fixture.detectChanges();
    await fixture.whenStable();
    const name = element.querySelector<HTMLInputElement>('input[type="text"]');
    if (name) {
      name.value = 'Changed name';
      name.dispatchEvent(new Event('input'));
    }
    fixture.detectChanges();
    await click(fixture, element, 'Save role');
    const shown = () =>
      element.querySelector(place === 'field' ? '.field-error' : '.dlg-state')
        ?.textContent;
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(shown(), reason).toContain(text);
    });
    // The refusal keeps the typed name and the changed permission values.
    expect(name?.value).toBe('Changed name');
    expect(checkbox(element, 'Device Write').checked).toBe(false);
    expect(checkbox(element, 'Device Read').checked).toBe(true);
    expect(checkbox(element, 'Device Read').disabled).toBe(true);
  }
});

it('shows the in-use count from the answer and keeps Delete disabled', async () => {
  const { fixture, element } = await openEditor(
    async () =>
      Response.json({ reason: 'in-use', assignmentCount: 4 }, { status: 409 }),
    0,
  );
  await click(fixture, element, 'Delete role');
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.querySelector('.dlg-state')?.textContent).toContain(
      '4 access assignments use this role',
    );
  });
  expect(button(element, 'Delete role').disabled).toBe(true);
});

it('maps a 403, a 404, a limit, and an unknown answer to their texts', async () => {
  const cases: ReadonlyArray<[number, string, string]> = [
    [
      403,
      'You need the platform-users:manage permission to change access.',
      '',
    ],
    [404, 'This role no longer exists.', ''],
    [400, 'Campus Commander holds 200 roles, the maximum.', 'limit-reached'],
    [500, 'Access settings are unavailable. Try again.', ''],
  ];
  for (const [status, text, reason] of cases) {
    TestBed.resetTestingModule();
    const { fixture, element } = await openEditor(async () =>
      Response.json(reason ? { reason } : {}, { status }),
    );
    checkbox(element, 'Device Write').click();
    fixture.detectChanges();
    await fixture.whenStable();
    await click(fixture, element, 'Save role');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('.dlg-state')?.textContent,
        String(status),
      ).toContain(text);
    });
  }
});

it('renders the approved permission order and saves in catalog order', async () => {
  const { fixture, element, request } = await openEditor(async () =>
    saveAnswer(),
  );
  const labels = [...element.querySelectorAll('.perm .name')].map(
    (item) => item.textContent?.trim() ?? '',
  );
  expect(labels.slice(0, 8)).toEqual([
    'Device Read',
    'Device Write',
    'Device Bulk Actions',
    'Device Commands',
    'Device Wipe',
    'Device Status',
    'Device Deprovision',
    'Device Export',
  ]);
  expect(labels.slice(8, 14)).toEqual([
    'User Read',
    'User Write',
    'User Password Reset',
    'User Bulk Actions',
    'User Export',
    'User Schema Manage',
  ]);
  checkbox(element, 'Device Deprovision').click();
  checkbox(element, 'User Schema Manage').click();
  fixture.detectChanges();
  await fixture.whenStable();
  await click(fixture, element, 'Save role');
  expect(request).toHaveBeenCalledWith(`/api/access/roles/${ROLE_ID}`, {
    expectedRevision: REVISION,
    name: 'Building Technician',
    permissions: [
      'devices:read',
      'devices:write',
      'devices:deprovision',
      'devices:bulk-actions',
      'devices:commands',
      'devices:status',
      'users:read',
      'users:schema-manage',
    ],
  });
});

it('shows the User Password Reset row note, leaves it unchecked for User Write, and keeps catalog order on save', async () => {
  const { fixture, element, request } = await openEditor(async () =>
    saveAnswer(),
  );
  const rows = [...element.querySelectorAll<HTMLElement>('.perm')];
  const rowOf = (label: string) =>
    rows.find(
      (row) => row.querySelector('.name')?.textContent?.trim() === label,
    )!;
  const resetRow = rowOf('User Password Reset');
  expect(resetRow.querySelector('.why')?.textContent?.trim()).toBe(
    'Reset password · Includes User Read',
  );
  const resetBox = checkbox(element, 'User Password Reset');
  expect(resetBox.checked).toBe(false);
  expect(resetBox.disabled).toBe(false);

  checkbox(element, 'User Write').click();
  checkbox(element, 'User Password Reset').click();
  checkbox(element, 'User Bulk Actions').click();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(checkbox(element, 'User Write').checked).toBe(true);
  expect(resetBox.checked).toBe(true);
  expect(checkbox(element, 'User Read').checked).toBe(true);
  expect(checkbox(element, 'User Read').disabled).toBe(true);
  await click(fixture, element, 'Save role');
  expect(request).toHaveBeenCalledWith(`/api/access/roles/${ROLE_ID}`, {
    expectedRevision: REVISION,
    name: 'Building Technician',
    permissions: [
      'devices:read',
      'devices:write',
      'devices:bulk-actions',
      'devices:commands',
      'devices:status',
      'users:read',
      'users:write',
      'users:bulk-actions',
      'users:reset-password',
    ],
  });
});

it('shows the User Export row note and keeps Read included without granting another action', async () => {
  const withExport = {
    ...roleRecord([
      'devices:read',
      'users:read',
      'users:write',
      'users:bulk-actions',
      'users:export',
    ]),
    coverage: [
      'devices:read',
      'users:read',
      'users:write',
      'users:bulk-actions',
      'users:export',
    ],
  } as never;
  const { fixture, element, request } = await openEditor(
    async () => saveAnswer(),
    1,
    () => Response.json(withExport),
  );
  const rows = [...element.querySelectorAll<HTMLElement>('.perm')];
  const rowOf = (label: string) =>
    rows.find(
      (row) => row.querySelector('.name')?.textContent?.trim() === label,
    )!;
  expect(rowOf('User Export').querySelector('.why')?.textContent?.trim()).toBe(
    'Export, Reports · Includes User Read',
  );
  expect(
    rowOf('User Password Reset').querySelector('.why')?.textContent?.trim(),
  ).toBe('Reset password · Includes User Read');
  expect(checkbox(element, 'User Export').checked).toBe(true);
  expect(checkbox(element, 'User Password Reset').checked).toBe(false);
  expect(checkbox(element, 'User Schema Manage').checked).toBe(false);
  checkbox(element, 'User Write').click();
  checkbox(element, 'User Bulk Actions').click();
  checkbox(element, 'User Export').click();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(checkbox(element, 'User Read').checked).toBe(true);
  expect(checkbox(element, 'User Read').disabled).toBe(false);
  await click(fixture, element, 'Save role');
  expect(request).toHaveBeenCalledWith(`/api/access/roles/${ROLE_ID}`, {
    expectedRevision: REVISION,
    name: 'Building Technician',
    permissions: ['devices:read', 'users:read'],
  });
});

it('ticks and locks User Read when only User Export is selected, and releases it on removal', async () => {
  const alone = { ...roleRecord([]), coverage: [] } as never;
  const { fixture, element, request } = await openEditor(
    async () => saveAnswer(),
    1,
    () => Response.json(alone),
  );
  expect(checkbox(element, 'User Read').checked).toBe(false);
  checkbox(element, 'User Export').click();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(checkbox(element, 'User Export').checked).toBe(true);
  expect(checkbox(element, 'User Read').checked).toBe(true);
  expect(checkbox(element, 'User Read').disabled).toBe(true);
  expect(checkbox(element, 'User Write').checked).toBe(false);
  expect(checkbox(element, 'User Bulk Actions').checked).toBe(false);
  await click(fixture, element, 'Save role');
  expect(request).toHaveBeenCalledWith(`/api/access/roles/${ROLE_ID}`, {
    expectedRevision: REVISION,
    name: 'Building Technician',
    permissions: ['users:read', 'users:export'],
  });

  checkbox(element, 'User Export').click();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(checkbox(element, 'User Export').checked).toBe(false);
  expect(checkbox(element, 'User Read').checked).toBe(false);
  expect(checkbox(element, 'User Read').disabled).toBe(false);
});

it('keeps User Read locked when Export is removed with another dependency and saves the combined selection in catalog order', async () => {
  const both = {
    ...roleRecord([
      'users:read',
      'users:write',
      'users:bulk-actions',
      'users:export',
    ]),
    coverage: [
      'users:read',
      'users:write',
      'users:bulk-actions',
      'users:export',
    ],
  } as never;
  const remove = await openEditor(
    async () => saveAnswer(),
    1,
    () => Response.json(both),
  );
  expect(checkbox(remove.element, 'User Export').checked).toBe(true);
  expect(checkbox(remove.element, 'User Read').disabled).toBe(true);
  // Remove Export while Write and Bulk Actions still include Read.
  checkbox(remove.element, 'User Export').click();
  remove.fixture.detectChanges();
  await remove.fixture.whenStable();
  expect(checkbox(remove.element, 'User Export').checked).toBe(false);
  expect(checkbox(remove.element, 'User Read').checked).toBe(true);
  expect(checkbox(remove.element, 'User Read').disabled).toBe(true);
  await click(remove.fixture, remove.element, 'Save role');
  expect(remove.request).toHaveBeenCalledWith(`/api/access/roles/${ROLE_ID}`, {
    expectedRevision: REVISION,
    name: 'Building Technician',
    permissions: ['users:read', 'users:write', 'users:bulk-actions'],
  });
});

it('saves Export combined with another Read dependency in catalog order', async () => {
  const withoutExport = {
    ...roleRecord(['users:read', 'users:write']),
    coverage: ['users:read', 'users:write'],
  } as never;
  const add = await openEditor(
    async () => saveAnswer(),
    1,
    () => Response.json(withoutExport),
  );
  checkbox(add.element, 'User Export').click();
  add.fixture.detectChanges();
  await add.fixture.whenStable();
  expect(checkbox(add.element, 'User Export').checked).toBe(true);
  expect(checkbox(add.element, 'User Read').checked).toBe(true);
  expect(checkbox(add.element, 'User Read').disabled).toBe(true);
  await click(add.fixture, add.element, 'Save role');
  expect(add.request).toHaveBeenCalledWith(`/api/access/roles/${ROLE_ID}`, {
    expectedRevision: REVISION,
    name: 'Building Technician',
    permissions: ['users:read', 'users:write', 'users:export'],
  });
});

it('keeps User Read chosen by hand after User Export is removed', async () => {
  const both = {
    ...roleRecord(['users:read', 'users:export']),
    coverage: ['users:read', 'users:export'],
  } as never;
  const { fixture, element, request } = await openEditor(
    async () => saveAnswer(),
    1,
    () => Response.json(both),
  );
  checkbox(element, 'User Export').click();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(checkbox(element, 'User Export').checked).toBe(false);
  expect(checkbox(element, 'User Read').checked).toBe(true);
  expect(checkbox(element, 'User Read').disabled).toBe(false);
  checkbox(element, 'User Read').click();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(checkbox(element, 'User Read').checked).toBe(false);
  await click(fixture, element, 'Save role');
  expect(request).toHaveBeenCalledWith(`/api/access/roles/${ROLE_ID}`, {
    expectedRevision: REVISION,
    name: 'Building Technician',
    permissions: [],
  });
});

it('keeps User Password Reset unchecked when only User Write is checked', async () => {
  const { fixture, element } = await openEditor(async () => saveAnswer());
  checkbox(element, 'User Write').click();
  fixture.detectChanges();
  await fixture.whenStable();
  expect(checkbox(element, 'User Write').checked).toBe(true);
  expect(checkbox(element, 'User Password Reset').checked).toBe(false);
  expect(checkbox(element, 'User Read').checked).toBe(true);
  expect(checkbox(element, 'User Read').disabled).toBe(true);
});

it('freezes the opened revision and invalidates the draft when the role changes', async () => {
  let reads = 0;
  const { fixture, element, request, store } = await openEditor(
    async () => saveAnswer(),
    0,
    () => {
      reads += 1;
      return Response.json(
        reads === 1 ? roleDetail : { ...roleDetail, revision: REVISION + 1 },
      );
    },
  );
  const name = element.querySelector<HTMLInputElement>('input[type="text"]');
  name!.value = 'Changed name';
  name!.dispatchEvent(new Event('input'));
  fixture.detectChanges();
  expect(button(element, 'Save role').disabled).toBe(false);

  await store.loadRole(ROLE_ID);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();

  expect(element.querySelector('.dlg-state')?.textContent).toContain(
    'Someone changed this role after you opened it. Close it and open it again.',
  );
  expect(button(element, 'Save role').disabled).toBe(true);
  expect(button(element, 'Delete role').disabled).toBe(true);
  expect(name?.value).toBe('Changed name');
  expect(
    request.mock.calls.filter((call) => call[1] !== undefined),
  ).toHaveLength(0);
});

it('sends no second delete while the first is pending', async () => {
  const gate: { resolve?: (response: Response) => void } = {};
  const { fixture, element, request } = await openEditor(
    () =>
      new Promise<Response>((resolve) => {
        gate.resolve = resolve;
      }),
    0,
  );
  button(element, 'Delete role').click();
  fixture.detectChanges();
  expect(button(element, 'Delete role').disabled).toBe(true);
  button(element, 'Delete role').click();
  fixture.detectChanges();
  const writes = () =>
    request.mock.calls.filter((call) => call[1] !== undefined).length;
  expect(writes()).toBe(1);
  gate.resolve?.(
    Response.json({
      receiptId: ROLE_ID,
      correlationId: ROLE_ID,
      affectedPrincipals: 0,
    }),
  );
  await fixture.whenStable();
});
