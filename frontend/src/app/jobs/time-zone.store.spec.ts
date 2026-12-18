import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { TimeZoneStore } from './time-zone.store';

const zone = (timeZone: string, isDefault: boolean, revision = 0) => ({
  timeZone: {
    customerId: 'C0123456',
    timeZone,
    isDefault,
    revision,
    lastRequestId: null,
    savedAt: null,
  },
});

function setup(
  request: (path: string) => Promise<Response>,
  identity = 'user-a',
) {
  const session = signal<{ identity: { id: string } } | null>(
    identity ? { identity: { id: identity } } : null,
  );
  const auth = { session, request: vi.fn(request) };
  TestBed.configureTestingModule({
    providers: [{ provide: AuthStore, useValue: auth }],
  });
  const store = TestBed.inject(TimeZoneStore);
  // The session effect records the current person.
  TestBed.tick();
  return { store, session, request: auth.request };
}

describe('TimeZoneStore', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('reads the customer time zone once per session', async () => {
    const { store, request } = setup(async () =>
      Response.json(zone('America/Chicago', false)),
    );
    expect(store.defaultZone()).toBeNull();
    expect(store.loading()).toBe(false);

    await Promise.all([store.ensureLoaded(), store.ensureLoaded()]);

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('/api/customer/time-zone');
    expect(store.loaded()).toBe(true);
    expect(store.loading()).toBe(false);
    expect(store.failed()).toBe(false);
    expect(store.defaultZone()).toBe('America/Chicago');
    expect(store.isDefault()).toBe(false);

    await store.ensureLoaded();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('maps the built-in default answer', async () => {
    const { store } = setup(async () =>
      Response.json(zone('America/New_York', true)),
    );

    await store.ensureLoaded();

    expect(store.loaded()).toBe(true);
    expect(store.failed()).toBe(false);
    expect(store.defaultZone()).toBe('America/New_York');
    expect(store.isDefault()).toBe(true);
  });

  it('leaves the default null when the setting is unset', async () => {
    const { store } = setup(async () => Response.json({ timeZone: null }));

    await store.ensureLoaded();

    expect(store.loaded()).toBe(true);
    expect(store.failed()).toBe(false);
    expect(store.defaultZone()).toBeNull();
    expect(store.isDefault()).toBe(false);
  });

  it('leaves the default null after a failed read and does not retry in the session', async () => {
    const { store, request } = setup(async () =>
      Response.json({ message: 'Unavailable' }, { status: 503 }),
    );

    await store.ensureLoaded();

    expect(request).toHaveBeenCalledTimes(1);
    expect(store.loaded()).toBe(true);
    expect(store.failed()).toBe(true);
    expect(store.loading()).toBe(false);
    expect(store.defaultZone()).toBeNull();

    await store.ensureLoaded();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('resets on another person and ignores the late answer of the first person', async () => {
    const answers: ((response: Response) => void)[] = [];
    const { store, session, request } = setup(
      () =>
        new Promise<Response>((resolve) => {
          answers.push(resolve);
        }),
      'user-a',
    );

    const loadA = store.ensureLoaded();
    expect(request).toHaveBeenCalledTimes(1);

    session.set({ identity: { id: 'user-b' } });
    TestBed.tick();
    expect(store.loaded()).toBe(false);
    expect(store.loading()).toBe(false);
    expect(store.defaultZone()).toBeNull();

    const loadB = store.ensureLoaded();
    expect(request).toHaveBeenCalledTimes(2);
    answers[1](Response.json(zone('America/Denver', false)));
    await loadB;
    expect(store.defaultZone()).toBe('America/Denver');
    expect(store.loaded()).toBe(true);

    answers[0](Response.json(zone('America/Chicago', false)));
    await loadA;
    expect(store.defaultZone()).toBe('America/Denver');
    expect(store.loaded()).toBe(true);
  });

  it('does not read without a signed-in person', async () => {
    const { store, request } = setup(
      async () => Response.json(zone('America/Chicago', false)),
      '',
    );

    await store.ensureLoaded();

    expect(request).not.toHaveBeenCalled();
    expect(store.loaded()).toBe(false);
  });

  it('rereads the setting on refresh and replaces the cached default', async () => {
    const { store, request } = setup(
      vi
        .fn()
        .mockResolvedValueOnce(Response.json(zone('America/New_York', true)))
        .mockResolvedValueOnce(
          Response.json(zone('America/Chicago', false, 1)),
        ),
    );

    await store.ensureLoaded();
    expect(store.defaultZone()).toBe('America/New_York');
    expect(store.isDefault()).toBe(true);

    await store.refresh();
    expect(request).toHaveBeenCalledTimes(2);
    expect(store.defaultZone()).toBe('America/Chicago');
    expect(store.isDefault()).toBe(false);
    expect(store.state()?.revision).toBe(1);
    expect(store.failed()).toBe(false);
  });

  it('keeps the confirmed default when an older in-flight read answers after the receipt', async () => {
    const answers: ((response: Response) => void)[] = [];
    const { store, request } = setup(
      () =>
        new Promise<Response>((resolve) => {
          answers.push(resolve);
        }),
    );
    const receipt = {
      requestId: '11111111-1111-4111-8111-111111111111',
      customerId: 'C0123456',
      revision: 2,
      timeZone: 'America/Chicago',
      savedAt: '2026-12-13T15:00:00.000Z',
    };

    const older = store.refresh();
    expect(request).toHaveBeenCalledTimes(1);
    store.applyReceipt(receipt);
    expect(store.defaultZone()).toBe('America/Chicago');
    expect(store.isDefault()).toBe(false);
    expect(store.state()?.revision).toBe(2);
    expect(store.state()?.lastRequestId).toBe(receipt.requestId);

    const reread = store.refresh();
    expect(request).toHaveBeenCalledTimes(2);
    answers[1](Response.json(zone('America/Chicago', false, 2)));
    await reread;
    answers[0](Response.json(zone('America/New_York', true, 1)));
    await older;

    expect(store.defaultZone()).toBe('America/Chicago');
    expect(store.state()?.revision).toBe(2);
    expect(store.loading()).toBe(false);
  });

  it('keeps the confirmed default when the post-save reread fails', async () => {
    const { store, request } = setup(
      vi
        .fn()
        .mockResolvedValueOnce(Response.json(zone('America/New_York', true, 0)))
        .mockResolvedValueOnce(new Response(null, { status: 503 })),
    );

    await store.ensureLoaded();
    expect(store.defaultZone()).toBe('America/New_York');
    store.applyReceipt({
      requestId: '11111111-1111-4111-8111-111111111111',
      customerId: 'C0123456',
      revision: 2,
      timeZone: 'America/Chicago',
      savedAt: '2026-12-13T15:00:00.000Z',
    });
    await store.refresh();

    expect(request).toHaveBeenCalledTimes(2);
    expect(store.failed()).toBe(true);
    expect(store.defaultZone()).toBe('America/Chicago');
    expect(store.isDefault()).toBe(false);
    expect(store.state()?.revision).toBe(2);
  });

  it('retries a failed read on refresh while ensureLoaded keeps its first answer', async () => {
    const { store, request } = setup(
      vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(Response.json(zone('America/Denver', false))),
    );

    await store.ensureLoaded();
    expect(store.failed()).toBe(true);
    await store.ensureLoaded();
    expect(request).toHaveBeenCalledTimes(1);

    await store.refresh();
    expect(request).toHaveBeenCalledTimes(2);
    expect(store.failed()).toBe(false);
    expect(store.defaultZone()).toBe('America/Denver');
  });
});
