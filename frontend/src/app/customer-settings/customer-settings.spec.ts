import { provideRouter } from '@angular/router';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import {
  grantsForPreset,
  type CustomerTimeZoneState,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { TimeZoneStore } from '../jobs/time-zone.store';
import { CustomerStore } from './customer.store';
import { CustomerSettingsPage } from './customer-settings';

const identity = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  permissionVersion: 1,
  grants: [{ action: 'customer:read', scope: { kind: 'platform' } }],
};
const customer = {
  customerId: 'C0123456',
  primaryDomain: 'fixture.invalid',
  settings: { displayName: 'Fixture' },
  revision: 0,
  lastRequestId: null,
  onboarding: {
    customerConfirmedAt: '2026-09-16T10:00:00Z',
    settingsConfirmedAt: null,
    lastGoogleObservationAt: '2026-09-16T10:00:00Z',
  },
};

it('keeps a newer customer read when an older response finishes last', async () => {
  let release: (response: Response) => void = () => {
    throw new Error('Read not started');
  };
  const request = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValueOnce(Response.json({ customer }));
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          request,
          metadata: () => ({ phase: 3 }),
          session: () => ({ identity, csrfToken: 'session' }),
          interrupted: () => false,
        },
      },
    ],
  });
  const store = TestBed.inject(CustomerStore);
  TestBed.tick();
  await store.refresh();
  expect(store.customer()).toEqual(customer);
  release(Response.json({ customer: null }));
  await Promise.resolve();
  await Promise.resolve();
  expect(store.customer()).toEqual(customer);
});

it.each([201, 400])(
  'ignores a delayed save body after access recovery (%i)',
  async (status) => {
    const interrupted = signal(false);
    const session = signal({ identity, csrfToken: 'original' });
    let finish: () => void = () => {
      throw new Error('Save not started');
    };
    const request = vi.fn(
      async (
        _path: string,
        input: { requestId: string; settings: { displayName: string } },
      ) =>
        new Response(
          new ReadableStream({
            start(controller) {
              finish = () => {
                controller.enqueue(
                  new TextEncoder().encode(
                    JSON.stringify(
                      status === 201
                        ? {
                            requestId: input.requestId,
                            customerId: customer.customerId,
                            revision: 1,
                            settings: input.settings,
                            savedAt: '2026-09-16T12:00:00Z',
                          }
                        : { reason: 'invalid-settings' },
                    ),
                  ),
                );
                controller.close();
              };
            },
          }),
          { status },
        ),
    );
    await TestBed.configureTestingModule({
      imports: [CustomerSettingsPage],
      providers: [
        provideRouter([]),
        {
          provide: AuthStore,
          useValue: {
            request,
            interrupted,
            session,
            can: () => !interrupted(),
          },
        },
        {
          provide: CustomerStore,
          useValue: {
            customer: signal(customer),
            loaded: signal(true),
            loading: signal(false),
            stale: signal(false),
            error: signal(''),
            readable: () => !interrupted(),
            refresh: vi.fn(),
          },
        },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(CustomerSettingsPage);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const name = element.querySelector<HTMLInputElement>(
      'input[name="displayName"]',
    )!;
    name.value = 'Preserved draft';
    name.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    element
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    interrupted.set(true);
    fixture.detectChanges();
    session.set({ identity, csrfToken: 'renewed' });
    interrupted.set(false);
    fixture.detectChanges();
    finish();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(element.textContent).toContain(
      'We have not received a save confirmation',
    );
    expect(element.textContent).not.toContain('The settings are invalid');
    expect(element.querySelector('#receipt-title')).toBeNull();
    expect(name.value).toBe('Preserved draft');
    expect(
      JSON.parse(
        sessionStorage.getItem(`cc.customer-settings.pending.${identity.id}`)!,
      ).settings.displayName,
    ).toBe('Preserved draft');
    fixture.destroy();
    sessionStorage.clear();
  },
);

const platformGrants = grantsForPreset('platform-administrator', {
  kind: 'platform',
});
const districtGrants = grantsForPreset('district-administrator', {
  kind: 'district',
  customerId: customer.customerId,
});

const zoneState = (
  overrides: Partial<CustomerTimeZoneState> = {},
): CustomerTimeZoneState => ({
  customerId: customer.customerId,
  timeZone: 'America/New_York',
  isDefault: false,
  revision: 1,
  lastRequestId: null,
  savedAt: '2026-12-13T15:00:00.000Z',
  ...overrides,
});

async function renderPage(
  grants: typeof identity.grants | typeof platformGrants,
  zone: CustomerTimeZoneState | null,
  options: { failed?: boolean; loading?: boolean; loaded?: boolean } = {},
) {
  const state = signal<CustomerTimeZoneState | null>(zone);
  const timeZones = {
    state,
    loading: signal(options.loading ?? false),
    loaded: signal(options.loaded ?? true),
    failed: signal(options.failed ?? false),
    defaultZone: () => state()?.timeZone ?? null,
    isDefault: () => state()?.isDefault ?? true,
    ensureLoaded: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
  };
  await TestBed.configureTestingModule({
    imports: [CustomerSettingsPage],
    providers: [
      provideRouter([]),
      {
        provide: AuthStore,
        useValue: {
          request: vi.fn(),
          interrupted: signal(false),
          session: signal({
            identity: { ...identity, grants },
            csrfToken: 'csrf',
          }),
          can: vi.fn(() => true),
        },
      },
      {
        provide: CustomerStore,
        useValue: {
          customer: signal(customer),
          loaded: signal(true),
          loading: signal(false),
          stale: signal(false),
          error: signal(''),
          readable: () => true,
          refresh: vi.fn(),
        },
      },
      { provide: TimeZoneStore, useValue: timeZones },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(CustomerSettingsPage);
  fixture.detectChanges();
  TestBed.tick();
  fixture.detectChanges();
  return {
    fixture,
    element: fixture.nativeElement as HTMLElement,
    timeZones,
  };
}

const buttonNamed = (element: HTMLElement, name: string) =>
  [...element.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === name,
  );

it('shows the editable default time zone to a platform administrator', async () => {
  const { fixture, element, timeZones } = await renderPage(
    platformGrants,
    zoneState(),
  );

  expect(timeZones.ensureLoaded).toHaveBeenCalled();
  expect(element.textContent).toContain(
    'Saved time zone: Eastern Time — New York',
  );
  expect(element.textContent).toMatch(
    /\(America\/New_York, UTC[−+]\d{2}:\d{2}\)/,
  );
  const input = element.querySelector<HTMLInputElement>(
    'app-time-zone-field input',
  );
  expect(input?.value).toBe('Eastern Time');
  expect(input?.disabled).toBe(false);
  expect(buttonNamed(element, 'Save time zone')?.disabled).toBe(true);
  expect(buttonNamed(element, 'Discard edits')?.disabled).toBe(false);
  expect(element.querySelector('form app-time-zone-field')).not.toBeNull();
  expect(element.textContent).not.toContain(
    'Only platform administrators can change the default time zone.',
  );
  fixture.destroy();
});

it('shows the read-only default time zone to a customer writer who is not a platform administrator', async () => {
  const { fixture, element } = await renderPage(districtGrants, zoneState());

  const terms = [...element.querySelectorAll('dl dt')].map((node) =>
    node.textContent?.trim(),
  );
  expect(terms).toContain('Default time zone');
  const definition = [...element.querySelectorAll('dl dd')].find(
    (node) => node.textContent?.trim() === 'Eastern Time — New York',
  );
  expect(definition).toBeDefined();
  expect(element.textContent).toContain(
    'Only platform administrators can change the default time zone.',
  );
  expect(element.querySelector('app-time-zone-field')).toBeNull();
  expect(buttonNamed(element, 'Save time zone')).toBeUndefined();
  expect(buttonNamed(element, 'Retry save')).toBeUndefined();
  fixture.destroy();
});

it('shows the built-in default to a platform administrator before any save', async () => {
  const { fixture, element } = await renderPage(
    platformGrants,
    zoneState({ isDefault: true, revision: 0, savedAt: null }),
  );

  expect(element.textContent).toContain(
    'No default time zone is saved. New schedules start with Eastern Time — New York (America/New_York,',
  );
  expect(element.textContent).not.toContain('Saved time zone:');
  const input = element.querySelector<HTMLInputElement>(
    'app-time-zone-field input',
  );
  expect(input?.value).toBe('Eastern Time');
  expect(buttonNamed(element, 'Save time zone')?.disabled).toBe(true);
  fixture.destroy();
});

it('shows the read-only built-in default to a person without platform administrator access', async () => {
  const { fixture, element } = await renderPage(
    districtGrants,
    zoneState({ isDefault: true, revision: 0, savedAt: null }),
  );

  expect(element.textContent).toContain('Eastern Time — New York');
  expect(element.textContent).not.toContain('No default time zone is saved.');
  expect(element.textContent).toContain(
    'Only platform administrators can change the default time zone.',
  );
  fixture.destroy();
});

it('shows the loading state of the default time zone', async () => {
  const { fixture, element } = await renderPage(platformGrants, null, {
    loading: true,
    loaded: false,
  });

  expect(element.textContent).toContain('Loading the default time zone.');
  expect(element.querySelector('app-time-zone-field')).toBeNull();
  fixture.destroy();
});

it('shows the default time zone read error without a saved value', async () => {
  const { fixture, element } = await renderPage(platformGrants, null, {
    failed: true,
  });

  expect(element.textContent).toContain(
    'The default time zone is unavailable. Check your connection and access, then refresh.',
  );
  expect(element.querySelector('app-time-zone-field')).toBeNull();
  fixture.destroy();
});

it('keeps the saved default time zone and reports a failed refresh', async () => {
  const { fixture, element } = await renderPage(platformGrants, zoneState(), {
    failed: true,
  });

  expect(element.textContent).toContain(
    'The saved default time zone could not be refreshed. Check your connection and access, then refresh.',
  );
  expect(element.textContent).toContain(
    'Saved time zone: Eastern Time — New York',
  );
  expect(buttonNamed(element, 'Save time zone')?.disabled).toBe(true);
  fixture.destroy();
});
