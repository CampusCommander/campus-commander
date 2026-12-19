import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import type { JobSettingsState } from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { JobSettingsStore, jobSettingsReadable } from './job-settings.store';

const identity = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  permissionVersion: 1,
  grants: [{ action: 'job-settings:read', scope: { kind: 'platform' } }],
};
const state: JobSettingsState = {
  customerId: 'C0123456',
  revision: 2,
  lastRequestId: null,
  settings: {
    batchConcurrency: 8,
    jobBatchSize: 400,
    googleBatchLimit: 200,
    quotaTimeLimitSeconds: 1200,
    quotaMaxWaitSeconds: 90,
  },
  effective: {
    batchConcurrency: 8,
    jobBatchSize: 400,
    googleBatchLimit: 200,
    quotaTimeLimitSeconds: 1200,
    quotaMaxWaitSeconds: 90,
  },
  installerBatchConcurrency: 4,
  lastChange: null,
};

function authFor(overrides: Record<string, unknown> = {}) {
  return {
    request: vi.fn(async () => Response.json(state)),
    metadata: () => ({ phase: 3 }),
    session: () => ({ identity, csrfToken: 'session' }),
    interrupted: () => false,
    can: () => true,
    ...overrides,
  };
}

it('keeps a newer read when an older response finishes last', async () => {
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
    .mockResolvedValueOnce(Response.json(state));
  TestBed.configureTestingModule({
    providers: [{ provide: AuthStore, useValue: authFor({ request }) }],
  });
  const store = TestBed.inject(JobSettingsStore);
  TestBed.tick();
  await store.refresh();
  expect(store.state()).toEqual(state);
  release(Response.json({ ...state, revision: 1 }));
  await Promise.resolve();
  await Promise.resolve();
  expect(store.state()).toEqual(state);
});

it('keeps the last settings and marks them stale when a later read fails', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json(state))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  TestBed.configureTestingModule({
    providers: [{ provide: AuthStore, useValue: authFor({ request }) }],
  });
  const store = TestBed.inject(JobSettingsStore);
  await store.refresh();
  expect(store.state()).toEqual(state);
  expect(store.loaded()).toBe(true);
  expect(store.stale()).toBe(false);
  await store.refresh();
  // The page shows the last values, never a default value in place of a failed read.
  expect(store.state()).toEqual(state);
  expect(store.loaded()).toBe(true);
  expect(store.stale()).toBe(true);
  expect(store.error()).toBe(
    'Saved job settings are unavailable. Check your connection and access, then refresh.',
  );
  expect(store.loading()).toBe(false);
});

it('shows no value at all when the first read fails', async () => {
  const request = vi.fn(async () => {
    throw new Error('offline');
  });
  TestBed.configureTestingModule({
    providers: [{ provide: AuthStore, useValue: authFor({ request }) }],
  });
  const store = TestBed.inject(JobSettingsStore);
  await store.refresh();
  expect(store.state()).toBeNull();
  expect(store.loaded()).toBe(false);
  expect(store.stale()).toBe(true);
  expect(store.error()).toContain('Saved job settings are unavailable');
});

it('reads a null answer as an installation without a Google connection', async () => {
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: authFor({ request: vi.fn(async () => Response.json(null)) }),
      },
    ],
  });
  const store = TestBed.inject(JobSettingsStore);
  await store.refresh();
  expect(store.state()).toBeNull();
  expect(store.loaded()).toBe(true);
  expect(store.stale()).toBe(false);
  expect(store.error()).toBe('');
});

it('reads an empty 200 body as the null state and keeps non-JSON text as an error', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockResolvedValueOnce(new Response('not json', { status: 200 }));
  TestBed.configureTestingModule({
    providers: [{ provide: AuthStore, useValue: authFor({ request }) }],
  });
  const store = TestBed.inject(JobSettingsStore);
  await store.refresh();
  expect(store.state()).toBeNull();
  expect(store.loaded()).toBe(true);
  expect(store.stale()).toBe(false);
  expect(store.error()).toBe('');
  await store.refresh();
  expect(store.state()).toBeNull();
  expect(store.stale()).toBe(true);
  expect(store.error()).toBe(
    'Saved job settings are unavailable. Check your connection and access, then refresh.',
  );
});

it('drops the previous settings when the session changes', async () => {
  const session = signal({ identity, csrfToken: 'original' });
  const request = vi.fn(async () => Response.json(state));
  TestBed.configureTestingModule({
    providers: [
      { provide: AuthStore, useValue: authFor({ request, session }) },
    ],
  });
  const store = TestBed.inject(JobSettingsStore);
  TestBed.tick();
  await vi.waitFor(() => expect(store.state()).toEqual(state));
  session.set({ identity, csrfToken: 'renewed' });
  TestBed.tick();
  expect(store.state()).toBeNull();
  expect(store.stale()).toBe(true);
  await vi.waitFor(() => expect(store.state()).toEqual(state));
});

describe('jobSettingsReadable', () => {
  it('needs phase 3', () => {
    const auth = {
      metadata: () => ({ phase: 2 }),
      session: () => ({ identity }),
    };
    expect(jobSettingsReadable(auth as never)).toBe(false);
  });

  it('needs a read grant of platform or district scope', () => {
    const readable = (grants: unknown[]) =>
      jobSettingsReadable({
        metadata: () => ({ phase: 3 }),
        session: () => ({ identity: { ...identity, grants } }),
      } as never);
    expect(
      readable([{ action: 'job-settings:read', scope: { kind: 'platform' } }]),
    ).toBe(true);
    expect(
      readable([{ action: 'job-settings:read', scope: { kind: 'district' } }]),
    ).toBe(true);
    expect(
      readable([{ action: 'job-settings:read', scope: { kind: 'customer' } }]),
    ).toBe(false);
    expect(
      readable([
        { action: 'job-settings:manage', scope: { kind: 'platform' } },
      ]),
    ).toBe(false);
    expect(readable([])).toBe(false);
  });
});
