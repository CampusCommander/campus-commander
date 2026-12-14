import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import {
  deviceDetailSchema,
  type DeviceDetail,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { CustomerStore } from '../customer-settings/customer.store';
import { ConnectionStore } from '../google-connection/connection.store';
import { LiveFeeds } from '../jobs/live-feeds';
import { DevicesStore } from './devices.store';

/** One device as the detail route answers it. */
const detail = (extra: Partial<DeviceDetail> = {}): DeviceDetail =>
  deviceDetailSchema.parse({
    deviceId: 'synthetic-device-1',
    serialNumber: 'C0A1-0001',
    model: 'Lenovo 100e Gen 4',
    assetTag: 'HS-0401',
    orgUnitPath: '/School A',
    lastContact: '2026-10-05T11:58:00.000Z',
    annotatedLocation: 'Science wing',
    annotatedUser: null,
    notes: null,
    status: 'ACTIVE',
    battery: {
      status: 'reported',
      health: 'replace-soon',
      capacityPercent: 78,
      reportedAt: '2026-10-05T13:50:00.000Z',
    },
    lastEntitySync: '2026-10-05T14:00:00.000Z',
    stale: false,
    removedAt: null,
    batteryReports: [],
    ...extra,
  });

function setup(request: ReturnType<typeof vi.fn>): DevicesStore {
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          request,
          metadata: () => ({ phase: 3 }),
          session: signal({
            identity: {
              id: 'synthetic-device-read',
              permissionVersion: 1,
              grants: [{ action: 'devices:read', scope: { kind: 'platform' } }],
              assetCoverage: [
                { action: 'devices:read', coverage: 'all' as const },
              ],
            },
            csrfToken: 'session',
          }),
          interrupted: () => false,
          restore: vi.fn().mockResolvedValue(true),
        },
      },
      {
        provide: CustomerStore,
        useValue: { refresh: vi.fn().mockResolvedValue(undefined) },
      },
      {
        provide: ConnectionStore,
        useValue: { refresh: vi.fn().mockResolvedValue(undefined) },
      },
    ],
  });
  const store = TestBed.inject(DevicesStore);
  // The tab's shared connection. This spec reads one device and opens no stream.
  const feeds = TestBed.inject(LiveFeeds);
  feeds.timeout = 0;
  feeds.reopenDelay = 0;
  return store;
}

it('answers missing for a 404 and nothing else', async () => {
  const request = vi.fn().mockResolvedValue(
    Response.json({ reason: 'device-not-found' }, { status: 404 }),
  );
  const store = setup(request);
  await expect(store.device('synthetic-device-1')).resolves.toEqual({
    kind: 'missing',
  });
  expect(request).toHaveBeenCalledWith(
    '/api/devices/synthetic-device-1',
    undefined,
  );
});

it('answers failed for a 500', async () => {
  const request = vi
    .fn()
    .mockResolvedValue(Response.json({}, { status: 500 }));
  const store = setup(request);
  await expect(store.device('synthetic-device-1')).resolves.toEqual({
    kind: 'failed',
  });
});

it('answers failed for a denied read', async () => {
  const request = vi
    .fn()
    .mockResolvedValue(Response.json({}, { status: 403 }));
  const store = setup(request);
  await expect(store.device('synthetic-device-1')).resolves.toEqual({
    kind: 'failed',
  });
});

it('answers failed for a body that fails the schema', async () => {
  // The battery report list is the shape that the detail schema requires.
  const unreadable: Record<string, unknown> = {
    ...detail(),
    batteryReports: 'none',
  };
  const request = vi
    .fn()
    .mockResolvedValue(Response.json({ device: unreadable }));
  const store = setup(request);
  await expect(store.device('synthetic-device-1')).resolves.toEqual({
    kind: 'failed',
  });
});

it('answers offline when the request does not answer', async () => {
  const request = vi
    .fn()
    .mockRejectedValue(new TypeError('Failed to fetch'));
  const store = setup(request);
  await expect(store.device('synthetic-device-1')).resolves.toEqual({
    kind: 'offline',
  });
  expect(store.offline()).toBe(true);
});

it('answers the parsed device for a successful read', async () => {
  const request = vi
    .fn()
    .mockResolvedValue(Response.json({ device: detail() }));
  const store = setup(request);
  await expect(store.device('synthetic-device-1')).resolves.toEqual({
    kind: 'device',
    device: detail(),
  });
});