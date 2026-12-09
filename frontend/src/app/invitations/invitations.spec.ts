import { TestBed } from '@angular/core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ASSET_ACTIONS,
  actionSchema,
  assetActionLabels,
} from '@campus/application-contracts';
import { Invitations } from './invitations';
import { AuthStore } from '../auth.store';
import { grantEditorActions } from '../action-labels';

/**
 * S1 design 3.7, S1-Q3 option 1: the invitation form lists no asset action, and its create body holds only the checked
 * non-asset grants (S1-Q3 option 1, S1 design 3.7).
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

async function openForm() {
  const created: { path: string; body: unknown }[] = [];
  const request = vi.fn(async (path: string, body?: unknown) => {
    if (path === '/api/auth/invitations' && body !== undefined) {
      created.push({ path, body });
      return new Response(
        JSON.stringify({
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          url: 'https://review.example.org/invitation#token',
        }),
      );
    }
    return new Response(JSON.stringify([]));
  });
  await TestBed.configureTestingModule({
    imports: [Invitations],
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
  const fixture = TestBed.createComponent(Invitations);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  return { fixture, element, request, created };
}

const boxFor = (element: HTMLElement, label: string) => {
  const boxes = [...element.querySelectorAll<HTMLElement>('mat-checkbox')];
  const box = boxes.find((item) => item.textContent?.trim() === label);
  expect(box, label).toBeDefined();
  return box!.querySelector('input') as HTMLInputElement;
};

afterEach(() => TestBed.resetTestingModule());

it('renders the 13 editor actions and no asset checkbox', async () => {
  const { element } = await openForm();
  const labels = [...element.querySelectorAll('mat-checkbox')].map((item) =>
    item.textContent?.trim(),
  );
  expect(labels).toHaveLength(grantEditorActions.length);
  for (const action of ASSET_ACTIONS)
    expect(labels).not.toContain(assetActionLabels[action]);
});

it('sends only the checked non-asset grants in the create body', async () => {
  const { fixture, element, created } = await openForm();
  const recipient = element.querySelector<HTMLInputElement>(
    'input[name="label"]',
  )!;
  recipient.value = 'Invited person';
  recipient.dispatchEvent(new Event('input'));
  fixture.detectChanges();
  await fixture.whenStable();
  boxFor(element, 'View customer settings').click();
  boxFor(element, 'View schools').click();
  fixture.detectChanges();
  await fixture.whenStable();
  const create = [...element.querySelectorAll('button')].find(
    (item) => item.textContent?.trim() === 'Create invitation',
  );
  expect(create?.disabled).toBe(false);
  create?.click();
  await vi.waitFor(() => expect(created).toHaveLength(1));
  expect(created[0].body).toMatchObject({
    label: 'Invited person',
    grants: [
      { action: 'customer:read', scope: { kind: 'platform' } },
      { action: 'schools:read', scope: { kind: 'platform' } },
    ],
  });
});
