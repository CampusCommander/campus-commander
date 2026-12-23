import { provideRouter, Router } from '@angular/router';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import {
  type Grant,
  type JobSchedule,
  type JobScheduleList,
  type JobSettingsState,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import type { JobEventSource } from '../jobs/job-stream';
import { SchedulesStore } from '../jobs/schedules.store';
import { TimeZoneStore } from '../jobs/time-zone.store';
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

interface PendingRecord {
  request: SaveBody;
  changed: string[];
  installerBatchConcurrency: number;
}

type RequestHandler = (path: string, body?: SaveBody) => Promise<Response>;

interface MountOptions {
  state?: JobSettingsState | null;
  loaded?: boolean;
  canWrite?: boolean;
  pending?: PendingRecord;
  request?: RequestHandler;
  refresh?: () => Promise<void>;
  grants?: readonly unknown[];
  assetCoverage?: { action: string; coverage: 'all' | 'scoped' }[];
  phase?: number;
  timeZone?: boolean;
}

const defaultRequest: RequestHandler = async (path, body) =>
  path === '/api/job-settings' && body
    ? Response.json(receiptFor(body, body.expectedRevision + 1))
    : new Response(null, { status: 404 });

async function mount(options: MountOptions = {}) {
  const state = options.state === undefined ? saved : options.state;
  const stateSignal = signal<JobSettingsState | null>(state);
  const request = vi.fn(options.request ?? defaultRequest);
  const refresh = vi.fn(options.refresh ?? (async () => undefined));
  await TestBed.configureTestingModule({
    imports: [JobSettingsPage],
    providers: [
      provideRouter([{ path: '', children: [] }]),
      {
        provide: AuthStore,
        useValue: {
          request,
          session: () => ({
            identity: {
              ...identity,
              grants: options.grants ?? identity.grants,
              assetCoverage: options.assetCoverage ?? [],
            },
            csrfToken: 'session',
          }),
          metadata: () => ({ phase: options.phase ?? 3 }),
          interrupted: () => false,
          can: (action: string, scope?: { kind?: string }) => {
            if (action === 'connection:read')
              return (options.grants ?? identity.grants).some((grant) => {
                if (!grant || typeof grant !== 'object') return false;
                const entry = grant as {
                  action?: string;
                  scope?: { kind?: string };
                };
                return (
                  entry.action === 'connection:read' &&
                  (!scope || entry.scope?.kind === scope.kind)
                );
              });
            return options.canWrite !== false;
          },
        },
      },
      {
        provide: JobSettingsStore,
        useValue: {
          state: stateSignal,
          loaded: signal(options.loaded ?? true),
          loading: signal(false),
          stale: signal(false),
          error: signal(''),
          readable: () => true,
          refresh,
        },
      },
      ...(options.timeZone
        ? [
            {
              provide: TimeZoneStore,
              useValue: {
                defaultZone: signal('America/New_York'),
                browserZone: () => 'America/New_York',
                ensureLoaded: vi.fn(async () => undefined),
              },
            },
          ]
        : []),
    ],
  }).compileComponents();
  if (options.pending)
    sessionStorage.setItem(
      `cc.job-settings.pending.${identity.id}`,
      JSON.stringify(options.pending),
    );
  const fixture = TestBed.createComponent(JobSettingsPage);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  const flush = async () => {
    for (let step = 0; step < 3; step += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await fixture.whenStable();
      fixture.detectChanges();
    }
  };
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
    await flush();
  };
  const onClick = async (label: string) => {
    button(label).click();
    await flush();
  };
  const clickNow = (label: string) => {
    button(label).click();
    fixture.detectChanges();
  };
  const button = (label: string) =>
    Array.from(element.querySelectorAll('button')).find((candidate) =>
      candidate.textContent?.includes(label),
    )!;
  const hasButton = (label: string) =>
    Array.from(element.querySelectorAll('button')).some((candidate) =>
      candidate.textContent?.includes(label),
    );
  const draft = (key: string) =>
    (
      fixture.componentInstance as unknown as {
        drafts: () => Record<string, string>;
      }
    ).drafts()[key];
  return {
    fixture,
    element,
    state: stateSignal,
    input,
    draft,
    type,
    submit,
    click: onClick,
    clickNow,
    button,
    hasButton,
    request,
    refresh,
    flush,
  };
}

const pendingRecord = (
  request: SaveBody,
  changed: string[],
  installerBatchConcurrency = 4,
): PendingRecord => ({ request, changed, installerBatchConcurrency });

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
  expect(body!['customerId']).toBe('C0123456');
  expect(body!['expectedRevision']).toBe(2);
  expect(body!['settings']).toEqual({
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
  expect(body!.settings['batchConcurrency']).toBeNull();
  expect(body!.settings['quotaTimeLimitSeconds']).toBe(900);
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
  expect(page.element.querySelector('.save-state')?.textContent?.trim()).toBe(
    '',
  );
  expect(page.element.querySelector('.is-invalid')).toBeNull();
  page.type('jobBatchSize', '400');
  await page.submit();
  const [, body] = page.request.mock.calls[0];
  expect(body!.settings['quotaTimeLimitSeconds']).toBe(90);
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
  expect(
    element.querySelector<HTMLInputElement>('input#jobBatchSize')?.value,
  ).toBe('500');
  element
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { cancelable: true }));
  expect(
    element.querySelector<HTMLButtonElement>('form button[type="submit"]')
      ?.disabled,
  ).toBe(true);
});

it('restores a pending save from tab storage and hides the action row', async () => {
  const request: SaveBody = {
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
  const page = await mount({
    pending: pendingRecord(request, [
      'batchConcurrency',
      'jobBatchSize',
      'quotaTimeLimitSeconds',
    ]),
  });
  expect(page.element.querySelector('#pending-title')?.textContent).toContain(
    'Check whether your changes saved',
  );
  expect(page.input('jobBatchSize').value).toBe('400');
  expect(page.input('quotaTimeLimitSeconds').value).toBe('20');
  expect(page.input('batchConcurrency').value).toBe('4');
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

// R1: the draft takes no change while a request runs, and after an uncertain answer.
it('freezes all five inputs and the installer action while a save answer is held', async () => {
  let release: (response: Response) => void = () => undefined;
  const held = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const page = await mount({ request: async () => held });
  page.type('batchConcurrency', '16');
  page.clickNow('Save job settings');
  for (const key of [
    'batchConcurrency',
    'jobBatchSize',
    'googleBatchLimit',
    'quotaTimeLimitSeconds',
    'quotaMaxWaitSeconds',
  ])
    expect(page.input(key).readOnly).toBe(true);
  expect(page.button('Use installer value').getAttribute('aria-disabled')).toBe(
    'true',
  );
  page.type('jobBatchSize', '400');
  expect(page.draft('jobBatchSize')).toBe('500');
  const [, body] = page.request.mock.calls[0];
  expect(body!.settings['jobBatchSize']).toBe(500);
  release(Response.json(receiptFor(body!, 3)));
  await page.flush();
  expect(page.draft('jobBatchSize')).toBe('500');
  expect(page.element.querySelector('#receipt-title')?.textContent).toContain(
    'Save confirmed',
  );
});

it('keeps the draft frozen after an uncertain save answer', async () => {
  const page = await mount({
    request: async () => {
      throw new Error('offline');
    },
  });
  page.type('jobBatchSize', '400');
  await page.submit();
  expect(page.element.querySelector('#pending-title')).not.toBeNull();
  expect(page.input('jobBatchSize').readOnly).toBe(true);
  page.type('jobBatchSize', '450');
  expect(page.draft('jobBatchSize')).toBe('400');
  expect(page.button('Use installer value').getAttribute('aria-disabled')).toBe(
    'true',
  );
  const stored = sessionStorage.getItem(
    `cc.job-settings.pending.${identity.id}`,
  );
  expect(JSON.parse(stored!)).toMatchObject({
    request: { settings: { jobBatchSize: 400 } },
    changed: ['jobBatchSize'],
  });
});

// R2: a committed save keeps its confirmation and focus after a reload.
const committedRequest: SaveBody = {
  requestId: '11111111-1111-4111-8111-111111111111',
  customerId: 'C0123456',
  expectedRevision: 2,
  settings: {
    batchConcurrency: 8,
    jobBatchSize: 500,
    googleBatchLimit: 250,
    quotaTimeLimitSeconds: 1200,
    quotaMaxWaitSeconds: 60,
  },
};

const committedState: JobSettingsState = {
  ...saved,
  revision: 3,
  lastRequestId: committedRequest.requestId,
  settings: { ...saved.settings!, quotaTimeLimitSeconds: 1200 },
  effective: { ...saved.effective, quotaTimeLimitSeconds: 1200 },
};

const committedRecord = pendingRecord(committedRequest, [
  'batchConcurrency',
  'quotaTimeLimitSeconds',
]);

const confirmedItems = [
  'Parallel batches: 8 batches. Applies now. Running batches continue.',
  'Quota wait limit: 20 minutes. Applies to batches that start after this save.',
];

it('confirms a committed save after a reload through the receipt read', async () => {
  const page = await mount({
    state: committedState,
    pending: committedRecord,
    request: async (path) =>
      path.startsWith('/api/job-settings/receipts/')
        ? Response.json(receiptFor(committedRequest, 3))
        : new Response(null, { status: 404 }),
  });
  await page.click('Check save status');
  expect(document.activeElement?.id).toBe('receipt-title');
  expect(
    Array.from(page.element.querySelectorAll('.saved-changes li')).map((item) =>
      item.textContent?.trim(),
    ),
  ).toEqual(confirmedItems);
  expect(page.element.querySelector('#pending-title')).toBeNull();
  expect(page.element.querySelector('#receipt-title')?.textContent).toContain(
    'Save confirmed',
  );
});

it('confirms a committed save after a reload through Retry save with one request ID', async () => {
  const page = await mount({
    state: committedState,
    pending: committedRecord,
    request: async (path, body) =>
      path === '/api/job-settings' && body
        ? Response.json(receiptFor(body, 3))
        : new Response(null, { status: 404 }),
  });
  await page.click('Retry save');
  expect(document.activeElement?.id).toBe('receipt-title');
  expect(
    Array.from(page.element.querySelectorAll('.saved-changes li')).map((item) =>
      item.textContent?.trim(),
    ),
  ).toEqual(confirmedItems);
  expect(page.request).toHaveBeenCalledTimes(1);
  const [, body] = page.request.mock.calls[0];
  expect(body!.requestId).toBe(committedRequest.requestId);
});

// R3: a malformed or mismatched 200 answer keeps the pending save and finishes the state.
it('keeps the pending save when a successful save answer is not a receipt', async () => {
  const page = await mount({ request: async () => Response.json(null) });
  page.type('jobBatchSize', '400');
  await page.submit();
  expect(page.element.textContent).toContain(
    'We have not received a save confirmation. Check the save status before editing.',
  );
  expect(page.element.querySelector('#pending-title')).not.toBeNull();
  expect(page.element.querySelector('#pending-title')).toBe(
    document.activeElement,
  );
  expect(
    sessionStorage.getItem(`cc.job-settings.pending.${identity.id}`),
  ).not.toBeNull();
});

it('keeps the pending save when a successful save answer names another request', async () => {
  const page = await mount({
    request: async (path, body) =>
      Response.json(
        receiptFor(
          { ...body!, requestId: '22222222-2222-4222-8222-222222222222' },
          body!.expectedRevision + 1,
        ),
      ),
  });
  page.type('jobBatchSize', '400');
  await page.submit();
  expect(page.element.textContent).toContain(
    'We have not received a save confirmation. Check the save status before editing.',
  );
  expect(page.element.querySelector('#pending-title')).not.toBeNull();
});

it('finishes the checking state when a successful receipt answer is not a receipt', async () => {
  const page = await mount({
    state: committedState,
    pending: committedRecord,
    request: async () => Response.json(null),
  });
  await page.click('Check save status');
  expect(page.element.textContent).toContain(
    'The save status is unavailable. Check your connection and account access, then try again.',
  );
  expect(page.element.textContent).not.toContain('Checking the save receipt.');
  expect(page.element.querySelector('#pending-title')).not.toBeNull();
});

it('finishes the checking state when a successful receipt answer does not match', async () => {
  const page = await mount({
    state: committedState,
    pending: committedRecord,
    request: async () =>
      Response.json(
        receiptFor(
          {
            ...committedRequest,
            requestId: '22222222-2222-4222-8222-222222222222',
          },
          3,
        ),
      ),
  });
  await page.click('Check save status');
  expect(page.element.textContent).toContain(
    'The save status is unavailable. Check your connection and account access, then try again.',
  );
  expect(page.element.textContent).not.toContain('Checking the save receipt.');
  expect(page.element.querySelector('#pending-title')).not.toBeNull();
});

// R4: a restored installer mode shows the loaded installer value, never a hard-coded 1.
it('shows the loaded installer value for a restored uncommitted installer save', async () => {
  const request: SaveBody = {
    ...committedRequest,
    expectedRevision: 2,
    settings: { ...committedRequest.settings, batchConcurrency: null },
  };
  const page = await mount({
    state: {
      ...saved,
      installerBatchConcurrency: 6,
      effective: { ...saved.effective, batchConcurrency: 6 },
    },
    pending: pendingRecord(request, ['batchConcurrency'], 6),
  });
  expect(page.input('batchConcurrency').value).toBe('6');
  expect(page.input('batchConcurrency').readOnly).toBe(true);
  const stored = JSON.parse(
    sessionStorage.getItem(`cc.job-settings.pending.${identity.id}`)!,
  );
  expect(stored.request.settings.batchConcurrency).toBeNull();
});

it('confirms a restored committed installer save with the installer value', async () => {
  const request: SaveBody = {
    ...committedRequest,
    expectedRevision: 2,
    settings: { ...committedRequest.settings, batchConcurrency: null },
  };
  const page = await mount({
    state: {
      ...committedState,
      settings: { ...committedState.settings!, batchConcurrency: null },
      effective: { ...committedState.effective, batchConcurrency: 6 },
      installerBatchConcurrency: 6,
    },
    pending: pendingRecord(request, ['batchConcurrency'], 6),
    request: async (path) =>
      path.startsWith('/api/job-settings/receipts/')
        ? Response.json(receiptFor(request, 3))
        : new Response(null, { status: 404 }),
  });
  expect(page.input('batchConcurrency').value).toBe('6');
  await page.click('Check save status');
  expect(
    page.element.querySelector('.saved-changes')?.textContent?.trim(),
  ).toContain(
    'Parallel batches: 6 batches. Applies now. Running batches continue.',
  );
});

// R5: a newer read never turns an untouched field into an edit that overwrites a change.
const conflictedState: JobSettingsState = {
  customerId: 'C0123456',
  revision: 3,
  lastRequestId: '33333333-3333-4333-8333-333333333333',
  settings: {
    batchConcurrency: 12,
    jobBatchSize: 500,
    googleBatchLimit: 200,
    quotaTimeLimitSeconds: 1800,
    quotaMaxWaitSeconds: 60,
  },
  effective: {
    batchConcurrency: 12,
    jobBatchSize: 500,
    googleBatchLimit: 200,
    quotaTimeLimitSeconds: 1800,
    quotaMaxWaitSeconds: 60,
  },
  installerBatchConcurrency: 4,
  lastChange: null,
};

it('keeps only the edited field through a conflict and sends the new saved values', async () => {
  let attempts = 0;
  const target: { refresh?: () => void } = {};
  const page = await mount({
    state: saved,
    refresh: async () => target.refresh?.(),
    request: async (path, body) => {
      if (path !== '/api/job-settings' || !body)
        return new Response(null, { status: 404 });
      attempts += 1;
      if (attempts === 1)
        return new Response(JSON.stringify({ reason: 'revision-conflict' }), {
          status: 409,
        });
      return Response.json(receiptFor(body, body.expectedRevision + 1));
    },
  });
  target.refresh = () => page.state.set(conflictedState);
  page.type('quotaMaxWaitSeconds', '90');
  await page.submit();
  expect(page.element.querySelector('#conflict-title')).toBe(
    document.activeElement,
  );
  // Untouched fields take the new saved values; the edit stays.
  expect(page.input('batchConcurrency').value).toBe('12');
  expect(page.input('jobBatchSize').value).toBe('500');
  expect(page.input('googleBatchLimit').value).toBe('200');
  expect(page.input('quotaTimeLimitSeconds').value).toBe('30');
  expect(page.input('quotaMaxWaitSeconds').value).toBe('90');
  expect(
    page.element.querySelector('#quotaMaxWaitSeconds-end')?.textContent,
  ).toBe('Changed from 60. Applies to batches that start after you save.');
  await page.click('Keep my edits');
  await page.submit();
  expect(page.request).toHaveBeenCalledTimes(2);
  const [, body] = page.request.mock.calls[1];
  expect(body!.expectedRevision).toBe(3);
  expect(body!.settings).toEqual({
    batchConcurrency: 12,
    jobBatchSize: 500,
    googleBatchLimit: 200,
    quotaTimeLimitSeconds: 1800,
    quotaMaxWaitSeconds: 90,
  });
});

it('rebases untouched fields on an ordinary refresh of a dirty form', async () => {
  const target: { refresh?: () => void } = {};
  const page = await mount({
    state: saved,
    refresh: async () => target.refresh?.(),
  });
  target.refresh = () => page.state.set(conflictedState);
  page.type('quotaMaxWaitSeconds', '90');
  await page.click('Refresh saved settings');
  expect(page.input('batchConcurrency').value).toBe('12');
  expect(page.input('quotaTimeLimitSeconds').value).toBe('30');
  expect(page.input('quotaMaxWaitSeconds').value).toBe('90');
  await page.submit();
  const [, body] = page.request.mock.calls[0];
  expect(body!.expectedRevision).toBe(3);
  expect(body!.settings).toEqual({
    batchConcurrency: 12,
    jobBatchSize: 500,
    googleBatchLimit: 200,
    quotaTimeLimitSeconds: 1800,
    quotaMaxWaitSeconds: 90,
  });
});

it('keeps the installer mode of an edited field through a refresh', async () => {
  const target: { refresh?: () => void } = {};
  const page = await mount({
    state: {
      ...saved,
      settings: { ...saved.settings!, batchConcurrency: 8 },
    },
    refresh: async () => target.refresh?.(),
  });
  target.refresh = () => page.state.set(conflictedState);
  page.button('Use installer value').click();
  page.fixture.detectChanges();
  await page.click('Refresh saved settings');
  expect(page.input('batchConcurrency').value).toBe('4');
  expect(page.button('Use installer value').getAttribute('aria-disabled')).toBe(
    'true',
  );
  await page.submit();
  const [, body] = page.request.mock.calls[0];
  expect(body!.settings['batchConcurrency']).toBeNull();
});

// R6: a reader with a pending save sees no save control.
it('shows no Retry save to a reader with a pending save and keeps the receipt check', async () => {
  const page = await mount({
    canWrite: false,
    pending: pendingRecord(committedRequest, [
      'batchConcurrency',
      'quotaTimeLimitSeconds',
    ]),
  });
  expect(page.element.querySelector('input')).toBeNull();
  expect(page.hasButton('Retry save')).toBe(false);
  expect(page.hasButton('Check save status')).toBe(true);
  expect(page.element.querySelector('#pending-title')).not.toBeNull();
});

// R7: bounded precision, and the decimal exemption ends at the first edit.
it('shows 61 saved seconds as 1.02 and sends the exact 61 when untouched', async () => {
  const page = await mount({
    state: {
      ...saved,
      settings: { ...saved.settings!, quotaTimeLimitSeconds: 61 },
      effective: { ...saved.effective, quotaTimeLimitSeconds: 61 },
    },
  });
  expect(page.input('quotaTimeLimitSeconds').value).toBe('1.02');
  expect(page.element.querySelector('.is-invalid')).toBeNull();
  expect(page.element.querySelector('.save-state')?.textContent?.trim()).toBe(
    '',
  );
  page.type('jobBatchSize', '400');
  await page.submit();
  const [, body] = page.request.mock.calls[0];
  expect(body!.settings['quotaTimeLimitSeconds']).toBe(61);
});

it('rejects a fractional text after an edit of the quota field', async () => {
  const page = await mount({
    state: {
      ...saved,
      settings: { ...saved.settings!, quotaTimeLimitSeconds: 90 },
      effective: { ...saved.effective, quotaTimeLimitSeconds: 90 },
    },
  });
  expect(page.input('quotaTimeLimitSeconds').value).toBe('1.5');
  page.type('quotaTimeLimitSeconds', '2');
  page.type('quotaTimeLimitSeconds', '1.5');
  page.type('jobBatchSize', '400');
  expect(
    page.element.querySelector('#quotaTimeLimitSeconds-error')?.textContent,
  ).toContain('Enter 1 to 60.');
  expect(page.input('quotaTimeLimitSeconds').getAttribute('aria-invalid')).toBe(
    'true',
  );
  expect(page.element.querySelector('.save-state')?.textContent?.trim()).toBe(
    '1 field has errors',
  );
  expect(page.button('Save job settings').hasAttribute('disabled')).toBe(true);
  await page.submit();
  expect(page.request).not.toHaveBeenCalled();
});

const reservedPerson = {
  id: '6b1e7c10-3f5a-4a2e-9d8c-1a2b3c4d5e6f',
  displayName: 'Campus Commander',
};

const syncSchedule = (overrides: Partial<JobSchedule> = {}): JobSchedule => ({
  scheduleId: '22222222-2222-4222-8222-222222222221',
  displayId: 'SCH-001',
  system: true,
  status: 'active',
  enabled: true,
  frequency: 'daily',
  weekdays: null,
  weekInterval: null,
  monthEdge: null,
  monthWeekday: null,
  monthWeekdayPosition: null,
  runTime: '02:00',
  timeZone: 'America/New_York',
  startDate: '2026-12-01',
  endDate: null,
  pausedReason: null,
  lastSkip: null,
  nextRunAt: '2026-12-14T07:00:00.000Z',
  createdAt: '2026-12-01T00:00:00.000Z',
  changedAt: '2026-12-01T00:00:00.000Z',
  createdBy: reservedPerson,
  changedBy: reservedPerson,
  pausedBy: null,
  pausedAt: null,
  job: {
    displayId: 'REF-231',
    action: 'refresh-inventory',
    entityType: 'device',
    targetCount: null,
  },
  canManage: true,
  lastRun: {
    number: 1,
    status: 'completed',
    createdAt: '2026-12-13T07:00:00.000Z',
    startedAt: '2026-12-13T07:00:00.000Z',
    finishedAt: '2026-12-13T07:14:00.000Z',
  },
  ...overrides,
});

const syncUserSchedule = syncSchedule({
  scheduleId: '22222222-2222-4222-8222-222222222222',
  displayId: 'SCH-002',
  runTime: '03:00',
  nextRunAt: '2026-12-14T08:00:00.000Z',
  job: {
    displayId: 'REF-232',
    action: 'refresh-inventory',
    entityType: 'user',
    targetCount: null,
  },
  canManage: false,
  lastRun: {
    number: 1,
    status: 'completed',
    createdAt: '2026-12-13T08:00:00.000Z',
    startedAt: '2026-12-13T08:00:00.000Z',
    finishedAt: '2026-12-13T08:14:00.000Z',
  },
});

const syncList = (
  schedules: JobSchedule[],
  matching = schedules.length,
): JobScheduleList => ({
  schedules,
  matching,
  nextCursor: null,
  observedAt: '2026-12-13T15:00:00.000Z',
});

const SYNC_LIST_PATH = '/api/job-schedules?system=true&limit=50';

class FakeSyncStream {
  readyState = 0;
  addEventListener(): void {
    /* No events arrive on this stream. */
  }
  close(): void {
    this.readyState = 2;
  }
}

const jobsReadGrants: Grant[] = [
  { action: 'job-settings:read', scope: { kind: 'platform' } },
  { action: 'jobs:read', scope: { kind: 'district', customerId: 'C0123456' } },
];

const jobsManageGrants: Grant[] = [
  { action: 'job-settings:read', scope: { kind: 'platform' } },
  {
    action: 'jobs:manage',
    scope: { kind: 'district', customerId: 'C0123456' },
  },
];

const jobsReadCoverage = [{ action: 'jobs:read', coverage: 'all' as const }];
const jobsManageCoverage = [
  { action: 'jobs:manage', coverage: 'all' as const },
];

function syncRequest(
  state: {
    device?: JobSchedule;
    failList?: 'network' | 'server' | 'connection-required' | null;
    change?: (body: unknown) => JobSchedule | null;
  } = {},
): RequestHandler {
  let device = state.device ?? syncSchedule();
  return async (path, body) => {
    if (path === SYNC_LIST_PATH) {
      if (state.failList === 'network') throw new TypeError('Failed to fetch');
      if (state.failList === 'connection-required')
        return Response.json(
          { reason: 'connection-required' },
          { status: 503 },
        );
      if (state.failList === 'server')
        return new Response(null, { status: 500 });
      return Response.json(syncList([device, syncUserSchedule], 2));
    }
    if (path === '/api/jobs/REF-231/schedule/change' && body) {
      const next = state.change?.(body);
      if (next) device = next;
      return Response.json({ schedule: next ?? device });
    }
    return new Response(null, { status: 404 });
  };
}

async function openSyncTab(page: Awaited<ReturnType<typeof mount>>) {
  const store = page.fixture.debugElement.injector.get(SchedulesStore);
  store.eventSource = () => new FakeSyncStream() as unknown as JobEventSource;
  page.element.querySelector<HTMLButtonElement>('#sync-schedules-tab')!.click();
  await page.flush();
  await page.flush();
}

describe('Job settings Sync schedules tab', () => {
  it('hides the tab bar from a reader without a jobs grant (G10)', async () => {
    const page = await mount();
    expect(page.element.querySelector('mat-tab-nav-bar')).toBeNull();
    expect(page.element.querySelector('#sync-schedules-tab')).toBeNull();
    expect(page.element.querySelector('h1')?.textContent?.trim()).toBe(
      'Job settings',
    );
    expect(page.input('batchConcurrency').value).toBe('8');
  });

  it('hides the tab bar from a school-scope jobs:read holder (G10)', async () => {
    const page = await mount({
      grants: [
        { action: 'job-settings:read', scope: { kind: 'platform' } },
        {
          action: 'jobs:read',
          scope: {
            kind: 'school',
            customerId: 'C0123456',
            schoolId: '33333333-3333-4333-8333-333333333333',
          },
        },
      ],
      assetCoverage: [{ action: 'jobs:read', coverage: 'scoped' }],
    });
    expect(page.element.querySelector('mat-tab-nav-bar')).toBeNull();
    expect(page.element.querySelector('#sync-schedules-tab')).toBeNull();
  });

  it('hides the tab bar from a jobs:read grant without scoped coverage', async () => {
    const page = await mount({ grants: jobsReadGrants });
    expect(page.element.querySelector('#sync-schedules-tab')).toBeNull();
  });

  it('shows both tabs and puts view=sync in the query when Sync schedules opens', async () => {
    const page = await mount({
      grants: jobsReadGrants,
      assetCoverage: jobsReadCoverage,
      request: syncRequest(),
    });
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate');
    const tabs = [
      ...page.element.querySelectorAll<HTMLElement>('button[mat-tab-link]'),
    ];
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
      'Job limits',
      'Sync schedules',
    ]);
    expect(
      page.element
        .querySelector('#job-limits-tab')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(page.element.querySelector('form')).not.toBeNull();
    await openSyncTab(page);
    expect(
      page.element
        .querySelector('#sync-schedules-tab')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(navigate).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ queryParams: { view: 'sync' } }),
    );
    expect(page.element.querySelector('form')).toBeNull();
  });

  it('reads system=true, shows two rows with no Delete, and opens the sync sheet without End date (G6)', async () => {
    const page = await mount({
      grants: jobsManageGrants,
      assetCoverage: jobsManageCoverage,
      request: syncRequest(),
      timeZone: true,
    });
    await openSyncTab(page);
    expect(page.request).toHaveBeenCalledWith(SYNC_LIST_PATH);
    expect(
      [...page.element.querySelectorAll('.sync-table thead th')].map((th) =>
        th.textContent?.trim(),
      ),
    ).toEqual(['Sync', 'Repeats', 'Next run', 'Last run', 'Status', 'Actions']);
    const rows = [...page.element.querySelectorAll('.sync-table tbody tr')];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Full device sync');
    expect(rows[0].textContent).toContain('SCH-001 · Refresh inventory');
    expect(rows[0].textContent).toContain('Every day at 2:00 AM Eastern');
    expect(rows[0].textContent).toContain('Mon, Dec 14');
    expect(rows[0].textContent).toContain('Completed');
    expect(rows[0].textContent).toContain('Active');
    expect(rows[1].textContent).toContain('Full user sync');
    expect(rows[1].textContent).toContain('SCH-002 · Refresh inventory');
    expect(rows[1].textContent).toContain('Every day at 3:00 AM Eastern');
    expect(
      page.element
        .querySelector('.sync-grid .footer-count')
        ?.textContent?.trim(),
    ).toBe('2 sync schedules');
    expect(page.element.textContent).not.toContain('Delete');
    expect(
      page.element.querySelector('.sync-table a.details')?.getAttribute('href'),
    ).toBe('/jobs/schedules/SCH-001');

    page.element
      .querySelector<HTMLButtonElement>('#edit-schedule-SCH-001')!
      .click();
    await page.flush();
    await page.flush();
    const sheet = page.element.querySelector('app-schedule-edit-sheet');
    expect(sheet).not.toBeNull();
    expect(sheet!.textContent).toContain(
      'SCH-001 · Full device sync · All devices',
    );
    expect(sheet!.textContent).toContain(
      'Change when Campus Commander reads every device from Google.',
    );
    expect(sheet!.textContent).not.toContain('End date');
    expect(sheet!.textContent).not.toContain('Delete');
  });

  it('shows Edit schedule per row from canManage, without any jobs grant', async () => {
    const page = await mount({
      grants: [{ action: 'job-settings:read', scope: { kind: 'platform' } }],
      assetCoverage: jobsReadCoverage,
      request: syncRequest(),
    });
    await openSyncTab(page);
    expect(
      [
        ...page.element.querySelectorAll<HTMLElement>(
          'button[id^="edit-schedule-"]',
        ),
      ].map((button) => button.id),
    ).toEqual(['edit-schedule-SCH-001']);
    page.element
      .querySelector<HTMLButtonElement>('#edit-schedule-SCH-001')!
      .click();
    await page.flush();
    expect(
      page.element.querySelector('app-schedule-edit-sheet'),
    ).not.toBeNull();
  });

  it('hides Edit schedule from a jobs:manage holder when canManage is false', async () => {
    const schedule = syncSchedule({ canManage: false });
    const page = await mount({
      grants: jobsManageGrants,
      assetCoverage: jobsManageCoverage,
      request: syncRequest({
        device: schedule,
      }),
    });
    await openSyncTab(page);
    expect(
      page.element.querySelectorAll('button[id^="edit-schedule-"]'),
    ).toHaveLength(0);
    (
      page.fixture.componentInstance as unknown as {
        openEdit: (value: typeof schedule) => void;
      }
    ).openEdit(schedule);
    await page.flush();
    expect(page.element.querySelector('app-schedule-edit-sheet')).toBeNull();
  });

  it('ignores openEdit for a schedule with canManage false even when its row allows Edit', async () => {
    const row = syncSchedule({ canManage: true });
    const page = await mount({
      grants: jobsManageGrants,
      assetCoverage: jobsManageCoverage,
      request: syncRequest({ device: row }),
    });
    await openSyncTab(page);
    expect(
      page.element.querySelectorAll('button[id^="edit-schedule-"]'),
    ).toHaveLength(1);
    (
      page.fixture.componentInstance as unknown as {
        openEdit: (value: typeof row) => void;
      }
    ).openEdit({ ...row, canManage: false });
    await page.flush();
    expect(page.element.querySelector('app-schedule-edit-sheet')).toBeNull();
  });

  it('shows Edit on the row whose canManage is true for a jobs:read holder', async () => {
    const page = await mount({
      grants: jobsReadGrants,
      assetCoverage: jobsReadCoverage,
      request: syncRequest(),
    });
    await openSyncTab(page);
    expect(
      [
        ...page.element.querySelectorAll<HTMLElement>(
          'button[id^="edit-schedule-"]',
        ),
      ].map((button) => button.id),
    ).toEqual(['edit-schedule-SCH-001']);
  });

  it('saves the timing body, rereads the rows, and returns focus to Edit schedule', async () => {
    const changeBodies: unknown[] = [];
    const page = await mount({
      grants: jobsManageGrants,
      assetCoverage: jobsManageCoverage,
      timeZone: true,
      request: syncRequest({
        change: (body) => {
          changeBodies.push(body);
          return syncSchedule({
            runTime: '04:00',
            nextRunAt: '2026-12-14T09:00:00.000Z',
            changedAt: '2026-12-13T15:00:00.000Z',
          });
        },
      }),
    });
    const store = page.fixture.debugElement.injector.get(SchedulesStore);
    store.eventSource = () => new FakeSyncStream() as unknown as JobEventSource;
    page.element
      .querySelector<HTMLButtonElement>('#sync-schedules-tab')!
      .click();
    await page.flush();
    await page.flush();
    page.element
      .querySelector<HTMLButtonElement>('#edit-schedule-SCH-001')!
      .click();
    await page.flush();
    const save = page.button('Save schedule') as HTMLButtonElement;
    expect(save.hasAttribute('disabled')).toBe(false);
    save.click();
    await page.flush();
    await page.flush();
    await page.flush();
    expect(changeBodies).toEqual([
      {
        frequency: 'daily',
        runTime: '02:00',
        timeZone: 'America/New_York',
        startDate: '2026-12-01',
      },
    ]);
    expect(
      page.request.mock.calls.filter(([path]) => path === SYNC_LIST_PATH),
    ).toHaveLength(2);
    expect(page.element.querySelector('app-schedule-edit-sheet')).toBeNull();
    const rows = [...page.element.querySelectorAll('.sync-table tbody tr')];
    expect(rows[0].textContent).toContain('Every day at 4:00 AM Eastern');
    expect(document.activeElement?.id).toBe('edit-schedule-SCH-001');

    page.element
      .querySelector<HTMLButtonElement>('#edit-schedule-SCH-001')!
      .click();
    await page.flush();
    page.button('Cancel').click();
    await page.flush();
    expect(page.element.querySelector('app-schedule-edit-sheet')).toBeNull();
    expect(document.activeElement?.id).toBe('edit-schedule-SCH-001');
    expect(changeBodies).toHaveLength(1);
  });

  it('shows the offline and stale states of the Schedules grid', async () => {
    const state: { failList?: 'network' | 'server' | null } = {
      failList: null,
    };
    const page = await mount({
      grants: jobsReadGrants,
      assetCoverage: jobsReadCoverage,
      request: syncRequest(state),
    });
    await openSyncTab(page);
    const store = page.fixture.debugElement.injector.get(SchedulesStore);
    state.failList = 'network';
    await store.refresh();
    await page.flush();
    expect(page.element.textContent).toContain('Offline');
    state.failList = 'server';
    await store.refresh();
    await page.flush();
    expect(page.element.textContent).toContain('Schedule state is stale');
    expect(page.button('Refresh')).not.toBeNull();
  });

  it('shows no sync count until the list answers and keeps it after a failed refresh (R2)', async () => {
    const state: { failList?: 'network' | 'server' | null } = {
      failList: 'server',
    };
    const page = await mount({
      grants: jobsReadGrants,
      assetCoverage: jobsReadCoverage,
      request: syncRequest(state),
    });
    await openSyncTab(page);
    const footer = () =>
      page.element
        .querySelector('.sync-grid .footer-count')
        ?.textContent?.trim();
    expect(footer()).toBe('Sync schedules unavailable');
    expect(page.element.querySelector('.sync-grid')?.textContent).not.toContain(
      '0 sync schedules',
    );

    const store = page.fixture.debugElement.injector.get(SchedulesStore);
    state.failList = null;
    await store.refresh();
    await page.flush();
    expect(page.element.querySelectorAll('.sync-table tbody tr')).toHaveLength(
      2,
    );
    expect(footer()).toBe('2 sync schedules');

    state.failList = 'network';
    await store.refresh();
    await page.flush();
    expect(page.element.querySelectorAll('.sync-table tbody tr')).toHaveLength(
      2,
    );
    expect(footer()).toBe('2 sync schedules');
    expect(page.element.textContent).toContain('Offline');
  });

  it('shows the unavailable sync count after an initial network failure (R2)', async () => {
    const page = await mount({
      grants: jobsReadGrants,
      assetCoverage: jobsReadCoverage,
      request: syncRequest({ failList: 'network' }),
    });
    await openSyncTab(page);
    expect(
      page.element
        .querySelector('.sync-grid .footer-count')
        ?.textContent?.trim(),
    ).toBe('Sync schedules unavailable');
    expect(page.element.querySelector('.sync-grid')?.textContent).not.toContain(
      '0 sync schedules',
    );
    expect(page.element.textContent).toContain('Offline');
  });

  it('shows the connect-first sentence and link on a 503 connection-required list (OWNER-1)', async () => {
    const readWithConnection: unknown[] = [
      ...jobsReadGrants,
      { action: 'connection:read', scope: { kind: 'platform' } },
    ];
    const page = await mount({
      grants: readWithConnection,
      assetCoverage: jobsReadCoverage,
      request: syncRequest({ failList: 'connection-required' }),
    });
    await openSyncTab(page);
    expect(page.element.textContent).toContain(
      'Connect your Google Workspace account before saving these settings.',
    );
    const link = page.element.querySelector<HTMLAnchorElement>(
      'a[href="/google-connection"]',
    );
    expect(link?.textContent?.trim()).toBe('Connect Google customer');
    expect(page.element.textContent).not.toContain(
      'Schedule state is unavailable.',
    );
    expect(page.element.querySelector('.sync-table')).toBeNull();
    expect(page.element.querySelector('.sync-grid')).toBeNull();
    TestBed.resetTestingModule();

    const reader = await mount({
      grants: jobsReadGrants,
      assetCoverage: jobsReadCoverage,
      request: syncRequest({ failList: 'connection-required' }),
    });
    await openSyncTab(reader);
    expect(reader.element.textContent).toContain(
      'Connect your Google Workspace account before saving these settings.',
    );
    expect(
      reader.element.querySelector('a[href="/google-connection"]'),
    ).toBeNull();
  });

  it('closes the sheet and focuses the error line after a 403 when the row loses canManage', async () => {
    let rows = [syncSchedule({ canManage: true }), syncUserSchedule];
    let listReads = 0;
    const page = await mount({
      grants: jobsManageGrants,
      assetCoverage: jobsManageCoverage,
      timeZone: true,
      request: async (path, body) => {
        if (path === SYNC_LIST_PATH) {
          listReads += 1;
          return Response.json(syncList(rows, rows.length));
        }
        if (path === '/api/jobs/REF-231/schedule/change' && body) {
          rows = [syncSchedule({ canManage: false }), syncUserSchedule];
          return Response.json({ reason: 'forbidden' }, { status: 403 });
        }
        return new Response(null, { status: 404 });
      },
    });
    await openSyncTab(page);
    page.element
      .querySelector<HTMLButtonElement>('#edit-schedule-SCH-001')!
      .click();
    await page.flush();
    page.button('Save schedule').click();
    await page.flush();
    await page.flush();
    await page.flush();
    expect(listReads).toBe(2);
    expect(page.element.querySelector('app-schedule-edit-sheet')).toBeNull();
    const error = page.element.querySelector('#sync-edit-error');
    expect(error?.textContent?.trim()).toBe(
      'You can no longer change this schedule.',
    );
    expect(document.activeElement?.id).toBe('sync-edit-error');
    expect(
      page.element.querySelectorAll('button[id^="edit-schedule-"]'),
    ).toHaveLength(0);
  });

  it('keeps the sheet open with the 403 sentence when the row keeps canManage', async () => {
    const page = await mount({
      grants: jobsManageGrants,
      assetCoverage: jobsManageCoverage,
      timeZone: true,
      request: async (path, body) => {
        if (path === SYNC_LIST_PATH)
          return Response.json(syncList([syncSchedule(), syncUserSchedule], 2));
        if (path === '/api/jobs/REF-231/schedule/change' && body)
          return Response.json({ reason: 'forbidden' }, { status: 403 });
        return new Response(null, { status: 404 });
      },
    });
    await openSyncTab(page);
    page.element
      .querySelector<HTMLButtonElement>('#edit-schedule-SCH-001')!
      .click();
    await page.flush();
    page.button('Save schedule').click();
    await page.flush();
    await page.flush();
    await page.flush();
    const sheet = page.element.querySelector('app-schedule-edit-sheet');
    expect(sheet).not.toBeNull();
    expect(sheet!.textContent).toContain(
      'You can no longer change this schedule.',
    );
    expect(page.element.querySelector('#sync-edit-error')).toBeNull();
  });

  it('closes the sheet with the 404 sentence when the row leaves the list', async () => {
    let rows = [syncSchedule(), syncUserSchedule];
    let listReads = 0;
    const page = await mount({
      grants: jobsManageGrants,
      assetCoverage: jobsManageCoverage,
      timeZone: true,
      request: async (path, body) => {
        if (path === SYNC_LIST_PATH) {
          listReads += 1;
          return Response.json(syncList(rows, rows.length));
        }
        if (path === '/api/jobs/REF-231/schedule/change' && body) {
          rows = [syncUserSchedule];
          return Response.json(
            { reason: 'schedule-not-found' },
            { status: 404 },
          );
        }
        return new Response(null, { status: 404 });
      },
    });
    await openSyncTab(page);
    page.element
      .querySelector<HTMLButtonElement>('#edit-schedule-SCH-001')!
      .click();
    await page.flush();
    page.button('Save schedule').click();
    await page.flush();
    await page.flush();
    await page.flush();
    expect(listReads).toBe(2);
    expect(page.element.querySelector('app-schedule-edit-sheet')).toBeNull();
    expect(
      page.element.querySelector('#sync-edit-error')?.textContent?.trim(),
    ).toBe('This schedule no longer exists.');
    expect(document.activeElement?.id).toBe('sync-edit-error');
    expect(page.element.querySelectorAll('.sync-table tbody tr')).toHaveLength(
      1,
    );
  });
});
