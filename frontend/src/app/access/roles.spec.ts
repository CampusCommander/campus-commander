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
    { area: 'users', actions: ASSET_ACTIONS.slice(8, 12) },
    { area: 'jobs', actions: ASSET_ACTIONS.slice(12) },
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
    permissionCount: 14,
    assignmentCount: 1,
    revision: 1,
  },
  {
    roleId: IDS.platform,
    name: 'Platform Admin',
    builtin: 'platform-admin',
    permissionCount: 14,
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

function setup(options: {
  canManage?: boolean;
  rows?: () => ReturnType<typeof baseRows>;
  save?: () => Response;
}) {
  const request = vi.fn(async (path: string, body?: unknown) => {
    if (path === '/api/access/permissions') return Response.json(catalog);
    if (path === '/api/access/roles')
      return Response.json({ items: options.rows?.() ?? baseRows() });
    if (body !== undefined)
      return (
        options.save?.() ??
        Response.json({
          receiptId: IDS.building,
          correlationId: IDS.building,
          role: {
            roleId: IDS.building,
            name: 'Building Technician',
            builtin: null,
            revision: 4,
            permissions: BT.filter((action) => action !== 'devices:write'),
          },
          affectedPrincipals: 1,
        })
      );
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
  expect(superAdmin.querySelectorAll('td')[2].textContent?.trim()).toBe('14');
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

it('shows the one-line note after a save with the count of the new read', async () => {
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
  const saveButton = [...element.querySelectorAll('button')].find(
    (item) => item.textContent?.trim() === 'Save role',
  ) as HTMLButtonElement;
  saveButton.click();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(
      request.mock.calls.some((call) => call[1] !== undefined),
      `save request (disabled ${saveButton.disabled}, calls ${request.mock.calls.length}, state ${element.querySelector('.dlg-state')?.textContent})`,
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
  expect(note).not.toContain('session');
  expect(note).not.toContain('Job');
});
