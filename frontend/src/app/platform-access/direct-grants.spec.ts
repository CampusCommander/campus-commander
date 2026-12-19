import { TestBed } from '@angular/core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ASSET_ACTIONS,
  actionSchema,
  assetActionLabels,
} from '@campus/application-contracts';
import { PlatformAccess } from './platform-access';
import { AuthStore } from '../auth.store';
import { grantEditorActions } from '../action-labels';

/**
 * S1 design 3.7, S1-Q3 option 1: the Platform access editor lists no asset action, the Platform Administrator preset
 * still chooses every action, and a partial set sends no asset action (S1-Q3 option 1).
 */
const actor = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  issuer: 'https://identity.example.invalid',
  subject: 'administrator',
  displayName: 'Administrator',
  enabled: true,
  permissionVersion: 1,
  permissions: ['identity:read'],
  preferences: { theme: 'light', navigationCollapsed: false },
  grants: actionSchema.options.map((action) => ({
    action,
    scope: { kind: 'platform' as const },
  })),
};
const target = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  issuer: 'https://identity.example.invalid',
  subject: 'school-operator',
  displayName: 'School operator',
  enabled: true,
  permissionVersion: 1,
  permissions: ['identity:read'],
  grants: [] as { action: string; scope: unknown }[],
};
const fullSet = () =>
  actionSchema.options.map((action) => ({
    action,
    scope: { kind: 'platform' as const },
  }));

async function openEditor(
  grants: { action: string; scope: unknown }[],
  reviewAnswer: (body: unknown) => Response = () =>
    new Response('{}', { status: 500 }),
) {
  const principal = { ...target, grants: structuredClone(grants) };
  const requests: { path: string; body: unknown }[] = [];
  const request = vi.fn(async (path: string, body?: unknown) => {
    requests.push({ path, body });
    if (path.endsWith('/review'))
      return reviewAnswer(body) ?? new Response('{}', { status: 500 });
    if (path.includes('/receipts'))
      return new Response(JSON.stringify({ items: [], offset: 0, total: 0 }));
    if (path === '/api/customer')
      return new Response(
        JSON.stringify({
          customer: {
            customerId: 'C0123456',
            primaryDomain: 'example.org',
            settings: { displayName: 'Fixture district' },
            revision: 1,
            lastRequestId: null,
            onboarding: {
              customerConfirmedAt: new Date().toISOString(),
              settingsConfirmedAt: null,
              lastGoogleObservationAt: new Date().toISOString(),
            },
          },
        }),
      );
    if (path.startsWith('/api/schools'))
      return new Response(
        JSON.stringify({ total: 0, items: [], limit: 20, offset: 0 }),
      );
    if (path.includes('?offset='))
      return new Response(
        JSON.stringify({ items: [principal], total: 1, offset: 0, limit: 50 }),
      );
    return new Response(JSON.stringify(principal));
  });
  await TestBed.configureTestingModule({
    imports: [PlatformAccess],
    providers: [
      {
        provide: AuthStore,
        useValue: {
          request,
          metadata: () => ({ phase: 3 }),
          can: () => true,
          interrupted: () => false,
          session: () => ({ identity: actor, csrfToken: 'a'.repeat(64) }),
        },
      },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(PlatformAccess);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  const click = async (label: string) => {
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        [...element.querySelectorAll('button')].some(
          (item) => item.textContent?.trim() === label && !item.disabled,
        ),
        element.textContent ?? '',
      ).toBe(true);
    });
    const button = [...element.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === label && !item.disabled,
    );
    expect(button, label).toBeDefined();
    button?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const open = async () => {
    await click('Review access');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('fieldset')).not.toBeNull();
    });
  };
  const boxFor = (label: string) => {
    const boxes = [...element.querySelectorAll<HTMLElement>('mat-checkbox')];
    const box = boxes.find((item) => item.textContent?.trim() === label);
    expect(box, label).toBeDefined();
    return box!.querySelector('input') as HTMLInputElement;
  };
  return { fixture, element, principal, requests, click, open, boxFor };
}

afterEach(() => TestBed.resetTestingModule());

it('renders one checkbox for each editor action and none for an asset action', async () => {
  const { element, open } = await openEditor(fullSet());
  await open();
  const labels = [...element.querySelectorAll('mat-checkbox')].map((item) =>
    item.textContent?.trim(),
  );
  for (const action of grantEditorActions)
    expect(
      labels.filter((label) => label === actionLabel(action)),
    ).toHaveLength(1);
  for (const action of ASSET_ACTIONS)
    expect(labels).not.toContain(assetActionLabels[action]);
  expect(grantEditorActions).toHaveLength(14);
});

function actionLabel(action: string) {
  const labels: Record<string, string> = {
    'customer:read': 'View customer settings',
    'customer:write': 'Change customer settings',
    'connection:read': 'View Google connection status',
    'connection:diagnose': 'Check Google connection',
    'connection:manage': 'Manage Google credentials',
    'platform-users:read': 'View platform access',
    'platform-users:invite': 'Invite platform users',
    'platform-users:manage': 'Manage platform access',
    'schools:read': 'View schools',
    'schools:manage': 'Manage schools',
    'security-events:read': 'View security events',
    'audit:read': 'View audit records',
    'job-settings:read': 'View job settings',
    'job-settings:manage': 'Manage job settings',
  };
  return labels[action];
}

it('sends every action of the schema after the platform administrator preset', async () => {
  const { requests, click, open } = await openEditor(fullSet(), (body) => {
    const input = body as { grants: { action: string; scope: unknown }[] };
    return new Response(
      JSON.stringify({
        current: { ...target, grants: fullSet() },
        proposed: { enabled: true, grants: input.grants },
        actorVersion: 1,
        targetVersion: 1,
        schoolRevisions: [],
        invitationsToRevoke: [],
      }),
    );
  });
  await open();
  await click('Use platform administrator preset');
  await click('Review access changes');
  const review = requests.find((entry) => entry.path.endsWith('/review'));
  const grants = (review?.body as { grants: { action: string }[] }).grants;
  expect(grants.map((grant) => grant.action).sort()).toEqual(
    [...actionSchema.options].sort(),
  );
  for (const grant of grants)
    expect(grant).toMatchObject({ scope: { kind: 'platform' } });
});

it('sends no asset action after a loaded Platform Admin clears View security events', async () => {
  const { requests, click, open, boxFor } = await openEditor(
    fullSet(),
    (body) => {
      const input = body as { grants: unknown[] };
      return new Response(
        JSON.stringify({
          current: { ...target, grants: fullSet() },
          proposed: { enabled: true, grants: input.grants },
          actorVersion: 1,
          targetVersion: 1,
          schoolRevisions: [],
          invitationsToRevoke: [],
        }),
      );
    },
  );
  await open();
  boxFor('View security events').click();
  click('Review access changes');
  await vi.waitFor(() =>
    expect(requests.some((entry) => entry.path.endsWith('/review'))).toBe(true),
  );
  const review = requests.find((entry) => entry.path.endsWith('/review'));
  const grants = (review?.body as { grants: { action: string }[] }).grants;
  for (const action of ASSET_ACTIONS)
    expect(grants.map((grant) => grant.action)).not.toContain(action);
  expect(grants.map((grant) => grant.action)).not.toContain(
    'security-events:read',
  );
});

it('sends the full set after a sign-in change alone', async () => {
  const { requests, click, open, boxFor } = await openEditor(
    fullSet(),
    (body) => {
      const input = body as { grants: unknown[] };
      return new Response(
        JSON.stringify({
          current: { ...target, grants: fullSet() },
          proposed: { enabled: false, grants: input.grants },
          actorVersion: 1,
          targetVersion: 1,
          schoolRevisions: [],
          invitationsToRevoke: [],
        }),
      );
    },
  );
  await open();
  boxFor('Enable application sign-in').click();
  await click('Review access changes');
  const review = requests.find((entry) => entry.path.endsWith('/review'));
  const grants = (review?.body as { grants: { action: string }[] }).grants;
  expect(grants.map((grant) => grant.action).sort()).toEqual(
    [...actionSchema.options].sort(),
  );
});

it('sends no asset grant of a district or school scope', async () => {
  const { requests, click, open } = await openEditor(
    [
      { action: 'customer:read', scope: { kind: 'platform' } },
      {
        action: 'customer:read',
        scope: { kind: 'district', customerId: 'C0123456' },
      },
      {
        action: 'devices:read',
        scope: { kind: 'district', customerId: 'C0123456' },
      },
    ],
    (body) => {
      const input = body as { grants: unknown[] };
      return new Response(
        JSON.stringify({
          current: { ...target, grants: [] },
          proposed: { enabled: true, grants: input.grants },
          actorVersion: 1,
          targetVersion: 1,
          schoolRevisions: [],
          invitationsToRevoke: [],
        }),
      );
    },
  );
  await open();
  await click('Review access changes');
  const review = requests.find((entry) => entry.path.endsWith('/review'));
  const grants = (review?.body as { grants: { action: string }[] }).grants;
  expect(grants).not.toContainEqual(
    expect.objectContaining({
      action: 'devices:read',
      scope: { kind: 'district', customerId: 'C0123456' },
    }),
  );
  expect(grants).toContainEqual({
    action: 'customer:read',
    scope: { kind: 'district', customerId: 'C0123456' },
  });
});

it('lists no asset action in the Actions for this resource group', async () => {
  const { fixture, element, click, open } = await openEditor([
    { action: 'customer:read', scope: { kind: 'platform' } },
  ]);
  await open();
  await click('Choose district or school');
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(
      [...element.querySelectorAll('button')].some((item) =>
        item.textContent?.trim().startsWith('Select district'),
      ),
    ).toBe(true);
  });
  const choose = [...element.querySelectorAll('button')].find((item) =>
    item.textContent?.trim().startsWith('Select district'),
  );
  choose?.click();
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const legend = [...element.querySelectorAll('legend')].find(
    (item) => item.textContent?.trim() === 'Actions for this resource',
  );
  expect(legend).toBeDefined();
  const labels = [
    ...legend!.closest('fieldset')!.querySelectorAll('mat-checkbox'),
  ].map((item) => item.textContent?.trim());
  expect(labels.length).toBeGreaterThan(0);
  for (const action of ASSET_ACTIONS)
    expect(labels).not.toContain(assetActionLabels[action]);
});

it('shows the drafted refusal text and keeps the edits', async () => {
  const { element, click, open, boxFor } = await openEditor(
    [{ action: 'customer:read', scope: { kind: 'platform' } }],
    () =>
      new Response(JSON.stringify({ reason: 'asset-grant-refused' }), {
        status: 400,
      }),
  );
  await open();
  boxFor('View schools').click();
  await click('Review access changes');
  await vi.waitFor(() => {
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(
      'Device, user, and job permissions come from Access assignments. Remove them, or use the platform administrator preset.',
    );
  });
  expect(boxFor('View schools').checked).toBe(true);
  expect(
    [...element.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === 'Review access changes',
    )?.disabled,
  ).toBe(false);
});
