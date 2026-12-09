import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { AuthStore } from '../auth.store';
import {
  AccessAssignmentEditor,
  type AccessCollectionOption,
  type AccessPrincipalOption,
  type AccessRoleOption,
} from './assignment-editor';

const PRINCIPAL_ID = '11111111-1111-4111-8111-111111111111';
const SUPER_ADMIN = '22222222-2222-4222-8222-222222222222';
const TECHNICIAN = '33333333-3333-4333-8333-333333333333';
const COLLECTION_ID = '44444444-4444-4444-8444-444444444444';

const principals: AccessPrincipalOption[] = [
  { id: PRINCIPAL_ID, displayName: 'ruiz@example.org' },
];
const roles: AccessRoleOption[] = [
  {
    roleId: SUPER_ADMIN,
    name: 'Asset Super Admin',
    builtin: 'asset-super-admin',
    needsCollection: false,
  },
  {
    roleId: TECHNICIAN,
    name: 'Building Technician',
    builtin: null,
    needsCollection: true,
  },
];
const collections: AccessCollectionOption[] = [
  {
    collectionId: COLLECTION_ID,
    name: 'Jones Middle',
    paths: ['/Schools/Jones'],
    deviceCount: 455,
  },
  {
    collectionId: '77777777-7777-4777-8777-777777777777',
    name: 'North Cluster',
    paths: ['/Schools/Smith', '/Schools/Jones'],
    deviceCount: 512,
  },
];

const savedAnswer = () =>
  Response.json({
    receiptId: '55555555-5555-4555-8555-555555555555',
    correlationId: '55555555-5555-4555-8555-555555555555',
    assignment: {
      assignmentId: '66666666-6666-4666-8666-666666666666',
      principalId: PRINCIPAL_ID,
      roleId: TECHNICIAN,
      collectionId: COLLECTION_ID,
    },
    affectedPrincipals: 1,
  });

function setup(answer: () => Promise<Response>) {
  const request = vi.fn(async () => answer());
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
  return { request };
}

async function openEditor(
  answer: () => Promise<Response> = async () => savedAnswer(),
) {
  const { request } = setup(answer);
  const fixture = TestBed.createComponent(AccessAssignmentEditor);
  fixture.componentRef.setInput('principals', principals);
  fixture.componentRef.setInput('roles', roles);
  fixture.componentRef.setInput('collections', collections);
  const saved = vi.fn();
  fixture.componentInstance.saved.subscribe(saved);
  fixture.detectChanges();
  fixture.detectChanges();
  return {
    fixture,
    element: fixture.nativeElement as HTMLElement,
    request,
    saved,
    instance: fixture.componentInstance,
  };
}

function button(element: HTMLElement, label: string): HTMLButtonElement {
  const found = [...element.querySelectorAll('button')].find(
    (item) => item.textContent?.trim() === label,
  );
  if (!found) throw new Error(`No button ${label}`);
  return found as HTMLButtonElement;
}

function labels(element: HTMLElement): string[] {
  return [...element.querySelectorAll('mat-label')].map(
    (item) => item.textContent?.trim() ?? '',
  );
}

it('hides the collection select for a built-in role and sends a null collection', async () => {
  const { fixture, element, request, instance, saved } = await openEditor();
  instance.setPrincipal(PRINCIPAL_ID);
  instance.setRole(SUPER_ADMIN);
  fixture.detectChanges();
  expect(labels(element)).not.toContain('OrgUnit collection');
  expect(button(element, 'Create access assignment').disabled).toBe(false);
  button(element, 'Create access assignment').click();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(saved).toHaveBeenCalled();
  });
  expect(request).toHaveBeenCalledWith('/api/access/assignments', {
    principalId: PRINCIPAL_ID,
    roleId: SUPER_ADMIN,
    collectionId: null,
  });
});

it('shows the paths and the device count of the chosen collection and changes with the choice (U15h)', async () => {
  const { fixture, element, instance } = await openEditor();
  instance.setPrincipal(PRINCIPAL_ID);
  instance.setRole(TECHNICIAN);
  fixture.detectChanges();
  const hint = () =>
    element.querySelector('mat-hint')?.textContent?.trim() ?? '';
  // No hint while no collection is chosen.
  expect(hint()).toBe('');
  instance.setCollection(COLLECTION_ID);
  fixture.detectChanges();
  expect(hint()).toBe('/Schools/Jones · 455 devices');
  instance.setCollection('77777777-7777-4777-8777-777777777777');
  fixture.detectChanges();
  expect(hint()).toBe('/Schools/Smith, /Schools/Jones · 512 devices');
});

it('keeps Create disabled for a custom role with no collection', async () => {
  const { fixture, element, instance, request, saved } = await openEditor();
  instance.setPrincipal(PRINCIPAL_ID);
  instance.setRole(TECHNICIAN);
  fixture.detectChanges();
  expect(labels(element)).toContain('OrgUnit collection');
  expect(button(element, 'Create access assignment').disabled).toBe(true);
  instance.setCollection(COLLECTION_ID);
  fixture.detectChanges();
  expect(button(element, 'Create access assignment').disabled).toBe(false);
  button(element, 'Create access assignment').click();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(saved).toHaveBeenCalled();
  });
  expect(request).toHaveBeenCalledWith('/api/access/assignments', {
    principalId: PRINCIPAL_ID,
    roleId: TECHNICIAN,
    collectionId: COLLECTION_ID,
  });
});

it('sends no second create while the first is pending', async () => {
  const gate: { resolve?: (response: Response) => void } = {};
  const { fixture, element, instance, request } = await openEditor(
    () =>
      new Promise<Response>((resolve) => {
        gate.resolve = resolve;
      }),
  );
  instance.setPrincipal(PRINCIPAL_ID);
  instance.setRole(SUPER_ADMIN);
  fixture.detectChanges();
  const create = button(element, 'Create access assignment');
  create.click();
  create.click();
  expect(request).toHaveBeenCalledTimes(1);
  gate.resolve?.(savedAnswer());
  await fixture.whenStable();
});

it('shows each refusal in the action bar and keeps the choices', async () => {
  const cases: ReadonlyArray<[number, string, string]> = [
    [
      409,
      'assignment-exists',
      'This platform user already holds this role with this collection.',
    ],
    [400, 'collection-required', 'Choose an OrgUnit collection.'],
    [
      400,
      'limit-reached',
      'This platform user holds 50 access assignments, the maximum.',
    ],
    [
      403,
      '',
      'You need the platform-users:manage permission to change access.',
    ],
    [404, '', 'This access assignment no longer exists.'],
    [500, '', 'Access settings are unavailable. Try again.'],
  ];
  for (const [status, reason, text] of cases) {
    TestBed.resetTestingModule();
    const { fixture, element, instance } = await openEditor(async () =>
      Response.json(reason ? { reason } : {}, { status }),
    );
    instance.setPrincipal(PRINCIPAL_ID);
    instance.setRole(TECHNICIAN);
    instance.setCollection(COLLECTION_ID);
    fixture.detectChanges();
    button(element, 'Create access assignment').click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('.dlg-state')?.textContent,
        String(status),
      ).toContain(text);
    });
    expect(labels(element)).toContain('OrgUnit collection');
    expect(button(element, 'Create access assignment').disabled).toBe(false);
  }
});
