import { provideRouter } from '@angular/router';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import type { JobSettingsState } from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { JobSettingsStore } from './job-settings.store';
import { JobSettingsPage } from './job-settings';

const identity = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  permissionVersion: 1,
  grants: [
    { action: 'job-settings:read', scope: { kind: 'platform' } },
    { action: 'job-settings:manage', scope: { kind: 'platform' } },
  ],
};

const saved: JobSettingsState = {
  customerId: 'C0123456',
  revision: 2,
  lastRequestId: null,
  settings: {
    batchConcurrency: 8,
    jobBatchSize: 500,
    googleBatchLimit: 250,
    quotaTimeLimitSeconds: 900,
    quotaMaxWaitSeconds: 60,
  },
  effective: {
    batchConcurrency: 8,
    jobBatchSize: 500,
    googleBatchLimit: 250,
    quotaTimeLimitSeconds: 900,
    quotaMaxWaitSeconds: 60,
  },
  installerBatchConcurrency: 4,
  lastChange: null,
};

const receiptFor = (body: SaveBody, revision: number) => ({
  requestId: body.requestId,
  customerId: body.customerId,
  revision,
  settings: body.settings,
  savedAt: '2026-11-30T15:42:15Z',
});

interface SaveBody {
  requestId: string;
  customerId: string;
  expectedRevision: number;
  settings: Record<string, unknown>;
}

interface MountOptions {
  state?: JobSettingsState | null;
  loaded?: boolean;
  canWrite?: boolean;
  pending?: string | null;
}

async function mount(options: MountOptions = {}) {
  const state = options.state === undefined ? saved : options.state;
  const request = vi.fn(async (path: string, body: SaveBody) =>
    path === '/api/job-settings'
      ? Response.json(receiptFor(body, 3))
      : new Response(null, { status: 404 }),
  );
  const refresh = vi.fn(async () => undefined);
  await TestBed.configureTestingModule({
    imports: [JobSettingsPage],
    providers: [
      provideRouter([]),
      {
        provide: AuthStore,
        useValue: {
          request,
          session: () => ({ identity, csrfToken: 'session' }),
          metadata: () => ({ phase: 3 }),
          interrupted: () => false,
          can: () => options.canWrite !== false,
        },
      },
      {
        provide: JobSettingsStore,
        useValue: {
          state: signal(state),
          loaded: signal(options.loaded ?? true),
          loading: signal(false),
          stale: signal(false),
          error: signal(''),
          readable: () => true,
          refresh,
        },
      },
    ],
  }).compileComponents();
  if (options.pending) sessionStorage.setItem(
    `cc.job-settings.pending.${identity.id}`,
    options.pending,
  );
  const fixture = TestBed.createComponent(JobSettingsPage);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  const input = (key: string) =>
    element.querySelector<HTMLInputElement>(`input[name="${key}"]`)!;
  const type = (key: string, value: string) => {
    const field = input(key);
    field.value = value;
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
  };
  const submit = async () => {
    element
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { cancelable: true }));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const button = (label: string) =>
    Array.from(element.querySelectorAll('button')).find((candidate) =>
      candidate.textContent?.includes(label),
    )!;
  return { fixture, element, input, type, submit, button, request, refresh };
}

afterEach(() => sessionStorage.clear());

it('sends every value in the stored unit and keeps a saved value unchanged', async () => {
  const page = await mount();
  expect(page.input('batchConcurrency').value).toBe('8');
  expect(page.input('quotaTimeLimitSeconds').value).toBe('15');
  page.type('quotaTimeLimitSeconds', '20');
  page.type('jobBatchSize', '400');
  await page.submit();
  expect(page.request).toHaveBeenCalledTimes(1);
  const [path, body] = page.request.mock.calls[0];
  expect(path).toBe('/api/job-settings');
  expect(body['customerId']).toBe('C0123456');
  expect(body['expectedRevision']).toBe(2);
  expect(body['settings']).toEqual({
    batchConcurrency: 8,
    jobBatchSize: 400,
    googleBatchLimit: 250,
    quotaTimeLimitSeconds: 1200,
    quotaMaxWaitSeconds: 60,
  });
  expect(page.element.querySelector('#receipt-title')?.textContent).toContain(
    'Save confirmed',
  );
  expect(page.element.querySelector('.saved-changes')?.textContent).toContain(
    'Quota wait limit: 20 minutes. Applies to batches that start after this save.',
  );
  expect(page.refresh).toHaveBeenCalled();
});

it('sends a null Parallel batches value after Use installer value', async () => {
  const page = await mount();
  page.button('Use installer value').click();
  page.fixture.detectChanges();
  await page.submit();
  const [, body] = page.request.mock.calls[0];
  expect(body.settings['batchConcurrency']).toBeNull();
  expect(body.settings['quotaTimeLimitSeconds']).toBe(900);
});

it('keeps a saved value that is not a whole minute until a person edits it', async () => {
  const page = await mount({
    state: {
      ...saved,
      settings: { ...saved.settings!, quotaTimeLimitSeconds: 90 },
      effective: { ...saved.effective, quotaTimeLimitSeconds: 90 },
    },
  });
  expect(page.input('quotaTimeLimitSeconds').value).toBe('1.5');
  // The saved value is unchanged, so it raises no error and no change.
  expect(page.element.querySelector('.save-state')?.textContent?.trim()).toBe('');
  expect(page.element.querySelector('.is-invalid')).toBeNull();
  page.type('jobBatchSize', '400');
  await page.submit();
  const [, body] = page.request.mock.calls[0];
  expect(body.settings['quotaTimeLimitSeconds']).toBe(90);
});

it('shows no value in place of a failed read', async () => {
  TestBed.resetTestingModule();
  await TestBed.configureTestingModule({
    imports: [JobSettingsPage],
    providers: [
      provideRouter([]),
      {
        provide: AuthStore,
        useValue: {
          request: vi.fn(),
          session: () => ({ identity, csrfToken: 'session' }),
          metadata: () => ({ phase: 3 }),
          interrupted: () => false,
          can: () => true,
        },
      },
      {
        provide: JobSettingsStore,
        useValue: {
          state: signal(null),
          loaded: signal(false),
          loading: signal(false),
          stale: signal(true),
          error: signal(
            'Saved job settings are unavailable. Check your connection and access, then refresh.',
          ),
          readable: () => true,
          refresh: vi.fn(),
        },
      },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(JobSettingsPage);
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  expect(element.querySelector('input')).toBeNull();
  expect(element.textContent).toContain('Saved job settings are unavailable.');
  expect(element.textContent).not.toContain('500');
  expect(element.textContent).not.toContain('250');
});

async function mountStore(store: Record<string, unknown>) {
  TestBed.resetTestingModule();
  await TestBed.configureTestingModule({
    imports: [JobSettingsPage],
    providers: [
      provideRouter([]),
      {
        provide: AuthStore,
        useValue: {
          request: vi.fn(),
          session: () => ({ identity, csrfToken: 'session' }),
          metadata: () => ({ phase: 3 }),
          interrupted: () => false,
          can: () => true,
        },
      },
      { provide: JobSettingsStore, useValue: store },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(JobSettingsPage);
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

it('shows the loading section while the first read runs', async () => {
  const element = await mountStore({
    state: signal(null),
    loaded: signal(false),
    loading: signal(true),
    stale: signal(true),
    error: signal(''),
    readable: () => true,
    refresh: vi.fn(),
  });
  expect(
    element.querySelector('[aria-label="Loading job settings"]'),
  ).not.toBeNull();
  expect(element.textContent).toContain('Loading saved job settings.');
  expect(element.querySelector('[aria-busy="true"] .skeleton')).not.toBeNull();
  expect(element.querySelector('input')).toBeNull();
});

it('keeps the values of a stale read and asks for a refresh before saving', async () => {
  const element = await mountStore({
    state: signal(saved),
    loaded: signal(true),
    loading: signal(false),
    stale: signal(true),
    error: signal(''),
    readable: () => true,
    refresh: vi.fn(),
  });
  expect(element.textContent).toContain(
    'These settings are out of date. Refresh them before saving.',
  );
  expect(element.querySelector<HTMLInputElement>('input#jobBatchSize')?.value).toBe(
    '500',
  );
  element
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { cancelable: true }));
  expect(element.querySelector<HTMLButtonElement>('form button[type="submit"]')?.disabled).toBe(
    true,
  );
});

it('restores a pending save from tab storage and hides the action row', async () => {
  const pending = {
    requestId: '11111111-1111-4111-8111-111111111111',
    customerId: 'C0123456',
    expectedRevision: 2,
    settings: {
      batchConcurrency: null,
      jobBatchSize: 400,
      googleBatchLimit: 250,
      quotaTimeLimitSeconds: 1200,
      quotaMaxWaitSeconds: 60,
    },
  };
  const page = await mount({ pending: JSON.stringify(pending) });
  expect(page.element.querySelector('#pending-title')?.textContent).toContain(
    'Check whether your changes saved',
  );
  expect(page.input('jobBatchSize').value).toBe('400');
  expect(page.input('quotaTimeLimitSeconds').value).toBe('20');
  expect(page.element.querySelector('form .actions')).toBeNull();
  page.fixture.destroy();
});

it('reports two fields with errors and keeps the typed text', async () => {
  const page = await mount();
  page.type('jobBatchSize', '1500');
  page.type('googleBatchLimit', '300');
  const batch = page.input('jobBatchSize');
  expect(page.element.querySelector('.save-state')?.textContent?.trim()).toBe(
    '2 fields have errors',
  );
  expect(batch.value).toBe('1500');
  expect(batch.getAttribute('aria-invalid')).toBe('true');
  expect(page.element.textContent).toContain('Enter 1 to 1,000.');
  expect(page.button('Save job settings').hasAttribute('disabled')).toBe(true);
});