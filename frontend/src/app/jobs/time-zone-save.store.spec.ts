import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CustomerTimeZoneState } from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { TimeZoneStore } from './time-zone.store';
import { TimeZoneSaveStore } from './time-zone-save.store';

const customerId = 'C0123456';
const principal = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const savedAt = '2026-12-13T15:00:00.000Z';

const zoneState = (
  overrides: Partial<CustomerTimeZoneState> = {},
): CustomerTimeZoneState => ({
  customerId,
  timeZone: 'America/New_York',
  isDefault: true,
  revision: 0,
  lastRequestId: null,
  savedAt: null,
  ...overrides,
});

type Request = (
  path: string,
  input: {
    requestId: string;
    customerId: string;
    expectedRevision: number;
    timeZone: string;
  },
) => Promise<Response>;

function setup(
  request: Request,
  options: {
    state?: CustomerTimeZoneState | null;
    identity?: string;
    csrf?: string;
  } = {},
) {
  const session = signal({
    identity: { id: options.identity ?? principal },
    csrfToken: options.csrf ?? 'csrf-1',
  });
  const interrupted = signal(false);
  const state = signal<CustomerTimeZoneState | null>(
    options.state === undefined ? zoneState() : options.state,
  );
  const refresh = vi.fn(async () => undefined);
  const applyReceipt = vi.fn();
  const auth = {
    session,
    interrupted,
    request: vi.fn(request),
  };
  TestBed.configureTestingModule({
    providers: [
      TimeZoneSaveStore,
      { provide: AuthStore, useValue: auth },
      { provide: TimeZoneStore, useValue: { state, refresh, applyReceipt } },
    ],
  });
  const store = TestBed.inject(TimeZoneSaveStore);
  return {
    store,
    request: auth.request,
    session,
    interrupted,
    refresh,
    applyReceipt,
  };
}

const receiptOf = (input: {
  requestId: string;
  customerId: string;
  expectedRevision: number;
  timeZone: string;
}) => ({
  requestId: input.requestId,
  customerId: input.customerId,
  revision: input.expectedRevision + 1,
  timeZone: input.timeZone,
  savedAt,
});

describe('TimeZoneSaveStore', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    sessionStorage.clear();
  });

  it('creates one request, stores it before the answer, and rereads after the receipt', async () => {
    let finish: (response: Response) => void = () => {
      throw new Error('Save not started');
    };
    const held = vi.fn(
      (
        _path: string,
        _input: {
          requestId: string;
          customerId: string;
          expectedRevision: number;
          timeZone: string;
        },
      ) =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    const { store, refresh, applyReceipt } = setup(held);

    const pending = store.save('America/Chicago');
    expect(store.pending()).not.toBeNull();
    const input = store.pending()!;
    expect(input).toMatchObject({
      customerId,
      expectedRevision: 0,
      timeZone: 'America/Chicago',
    });
    expect(input.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(
      JSON.parse(
        sessionStorage.getItem(`cc.customer-time-zone.pending.${principal}`)!,
      ),
    ).toEqual(input);
    expect(held).toHaveBeenCalledWith('/api/customer/time-zone', input);

    const receipt = receiptOf(input);
    finish(Response.json(receipt, { status: 201 }));
    await expect(pending).resolves.toBe('saved');
    expect(store.pending()).toBeNull();
    expect(
      sessionStorage.getItem(`cc.customer-time-zone.pending.${principal}`),
    ).toBeNull();
    expect(store.error()).toBe('');
    expect(applyReceipt).toHaveBeenCalledWith(receipt);
    expect(applyReceipt.mock.invocationCallOrder[0]).toBeLessThan(
      refresh.mock.invocationCallOrder[0],
    );
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('keeps a lost save answer and retries the identical request', async () => {
    const responses: Array<
      (input: Parameters<Request>[1]) => Promise<Response>
    > = [
      () => Promise.reject(new TypeError('Failed to fetch')),
      (input) =>
        Promise.resolve(Response.json(receiptOf(input), { status: 201 })),
    ];
    const request = vi.fn((path: string, input: Parameters<Request>[1]) => {
      const next = responses.shift()!;
      return next(input);
    });
    const { store, refresh } = setup(request);

    await expect(store.save('America/Chicago')).resolves.toBe('ignored');
    expect(store.pending()).not.toBeNull();
    expect(store.error()).toBe(
      'We have not received a save confirmation. Select Retry save to send the same request again.',
    );
    expect(
      sessionStorage.getItem(`cc.customer-time-zone.pending.${principal}`),
    ).not.toBeNull();
    const first = request.mock.calls[0][1];
    expect(first).toMatchObject({
      expectedRevision: 0,
      timeZone: 'America/Chicago',
    });

    await expect(store.save('America/Chicago')).resolves.toBe('saved');
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][1]).toEqual(first);
    expect(store.pending()).toBeNull();
    expect(store.error()).toBe('');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('restores a pending record for the principal and reports a damaged one', () => {
    const record = {
      requestId: '11111111-1111-4111-8111-111111111111',
      customerId,
      expectedRevision: 2,
      timeZone: 'America/Denver',
    };
    sessionStorage.setItem(
      `cc.customer-time-zone.pending.${principal}`,
      JSON.stringify(record),
    );
    const first = setup(async () => Response.json({}));
    expect(first.store.pending()).toEqual(record);
    expect(first.store.storageError()).toBe('');
    TestBed.resetTestingModule();

    sessionStorage.setItem(
      `cc.customer-time-zone.pending.${principal}`,
      JSON.stringify({ requestId: 'not-a-uuid' }),
    );
    const second = setup(async () => Response.json({}));
    expect(second.store.pending()).toBeNull();
    expect(second.store.storageError()).toBe(
      'This tab cannot restore its pending save. Refresh saved settings before editing.',
    );
    TestBed.resetTestingModule();

    sessionStorage.removeItem(`cc.customer-time-zone.pending.${principal}`);
    sessionStorage.setItem(
      'cc.customer-time-zone.pending.someone-else',
      JSON.stringify(record),
    );
    const third = setup(async () => Response.json({}));
    expect(third.store.pending()).toBeNull();
    expect(third.store.storageError()).toBe('');
  });

  it('clears the pending record on 409 and holds Save until a newer revision arrives', async () => {
    let finish: (response: Response) => void = () => {
      throw new Error('Save not started');
    };
    const request = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    const { store, refresh } = setup(request);

    const pending = store.save('America/Chicago');
    finish(Response.json({ error: 'revision-conflict' }, { status: 409 }));
    await expect(pending).resolves.toBe('ignored');

    expect(request).toHaveBeenCalledTimes(1);
    expect(store.pending()).toBeNull();
    expect(
      sessionStorage.getItem(`cc.customer-time-zone.pending.${principal}`),
    ).toBeNull();
    expect(store.error()).toBe(
      'The default time zone changed. Refresh saved settings, then choose again.',
    );
    expect(store.conflictRevision()).toBe(0);
    expect(refresh).not.toHaveBeenCalled();

    store.acknowledgeState(0);
    expect(store.conflictRevision()).toBe(0);
    expect(store.error()).toBe(
      'The default time zone changed. Refresh saved settings, then choose again.',
    );
    store.acknowledgeState(1);
    expect(store.conflictRevision()).toBeNull();
    expect(store.error()).toBe('');
  });

  it('clears the pending record and shows the permission message on 403', async () => {
    const { store, refresh } = setup(async () =>
      Response.json({ error: 'forbidden' }, { status: 403 }),
    );

    await expect(store.save('America/Chicago')).resolves.toBe('ignored');

    expect(store.pending()).toBeNull();
    expect(store.error()).toBe(
      'Only platform administrators can change the default time zone.',
    );
    expect(refresh).not.toHaveBeenCalled();
  });

  it('clears the pending record on 400 and names the invalid zone', async () => {
    const { store } = setup(async () =>
      Response.json({ error: 'invalid-time-zone' }, { status: 400 }),
    );

    await expect(store.save('Mars/Olympus')).resolves.toBe('ignored');

    expect(store.pending()).toBeNull();
    expect(store.error()).toBe(
      'The default time zone is not valid. Choose a time zone from the list and retry.',
    );
  });

  it('keeps the pending record when the server answers 503', async () => {
    const { store, refresh } = setup(async () =>
      Response.json({ error: 'time-zone-store-unavailable' }, { status: 503 }),
    );

    await expect(store.save('America/Chicago')).resolves.toBe('ignored');

    expect(store.pending()).not.toBeNull();
    expect(store.error()).toBe(
      'We have not received a save confirmation. Select Retry save to send the same request again.',
    );
    expect(refresh).not.toHaveBeenCalled();
  });

  it('rejects a receipt that does not match the request', async () => {
    const { store, refresh, applyReceipt } = setup(async (_path, input) =>
      Response.json(
        { ...receiptOf(input), timeZone: 'America/Denver' },
        { status: 201 },
      ),
    );

    await expect(store.save('America/Chicago')).resolves.toBe('ignored');

    expect(store.pending()).not.toBeNull();
    expect(store.error()).toBe(
      'We have not received a save confirmation. Select Retry save to send the same request again.',
    );
    expect(applyReceipt).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('ignores a late answer after the session token changes', async () => {
    let finish: (response: Response) => void = () => {
      throw new Error('Save not started');
    };
    const request = vi.fn(
      (_path: string, _input: Parameters<Request>[1]) =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    const { store, session, interrupted, refresh } = setup(request);

    const pending = store.save('America/Chicago');
    const input = store.pending()!;
    interrupted.set(true);
    session.set({
      identity: { id: principal },
      csrfToken: 'csrf-2',
    });
    interrupted.set(false);
    finish(Response.json(receiptOf(input), { status: 201 }));
    await expect(pending).resolves.toBe('ignored');

    expect(store.pending()).toEqual(input);
    expect(store.error()).toBe('');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('makes no request without a confirmed customer state', async () => {
    const { store, request } = setup(async () => Response.json({}), {
      state: null,
    });

    await expect(store.save('America/Chicago')).resolves.toBe('ignored');

    expect(request).not.toHaveBeenCalled();
    expect(store.pending()).toBeNull();
  });
});
