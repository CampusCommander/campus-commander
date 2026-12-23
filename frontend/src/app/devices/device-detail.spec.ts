import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { vi } from 'vitest';
import type { DeviceDetail } from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { DeviceDetailPage } from './device-detail';
import { DeviceSingleUpdateDraftStore } from './device-update-draft.store';
import { DEVICE_UPDATE_PERMISSION_MESSAGE } from './device-update-messages';
import { DevicesStore } from './devices.store';

const device = (extra: Partial<DeviceDetail> = {}): DeviceDetail => ({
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
  batteryReports: [
    {
      reportedAt: '2026-10-05T13:50:00.000Z',
      health: 'replace-soon',
      capacityPercent: 78,
    },
    {
      reportedAt: '2026-10-04T13:50:00.000Z',
      health: 'replace-soon',
      capacityPercent: null,
    },
  ],
  ...extra,
});

const UPDATE_COVERAGE = [
  'devices:read',
  'devices:write',
  'devices:bulk-actions',
] as const;

/** The typed read that the details page consumes (I1). */
type DeviceRead = Awaited<ReturnType<DevicesStore['device']>>;

const deviceRead = (extra: Partial<DeviceDetail> = {}): DeviceRead => ({
  kind: 'device',
  device: device(extra),
});

async function setup(options: {
  /** The answer of the typed device read: a device, a missing device, or a failure (I1). */
  read: DeviceRead;
  position?: number | null;
  positionDevice?: string;
  nextPending?: boolean;
  matching?: number;
  count?: number;
  offline?: boolean;
  /** The three Update device permissions (docs/ui/rules.md:73). */
  allowed?: boolean;
  /** The asset coverage of the person. The default follows `allowed`. */
  coverage?: readonly string[];
  /** The `audit:read` answer of the mocked AuthStore (card 16). */
  audit?: boolean;
  /** False leaves the customer scope unread, as a slow sync answer does. */
  sync?: boolean;
}) {
  const can = vi.fn(
    (action: string) => action === 'audit:read' && (options.audit ?? false),
  );
  const store = {
    device: options.nextPending
      ? vi
          .fn()
          .mockResolvedValueOnce(options.read)
          .mockReturnValueOnce(new Promise(() => undefined))
      : vi.fn().mockResolvedValue(options.read),
    neighbor: vi.fn().mockResolvedValue({
      ...device(),
      deviceId: 'synthetic-device-2',
      serialNumber: 'C0A1-0002',
    }),
    position: signal<{
      index: number;
      deviceId: string;
      count?: number;
    } | null>(
      options.position === undefined || options.position === null
        ? null
        : {
            index: options.position,
            deviceId: options.positionDevice ?? 'synthetic-device-1',
            ...(options.count === undefined ? {} : { count: options.count }),
          },
    ),
    page: signal(
      options.matching === undefined
        ? null
        : { matching: options.matching, total: 450, observedAt: null },
    ),
    offline: signal(options.offline ?? false),
    // The Update device permission reads the connected customer.
    sync: signal(
      options.sync === false ? null : { customerId: 'synthetic-customer' },
    ),
    loadSync: vi.fn(async () => true),
  };
  const request = vi.fn(async (path: string) =>
    path.startsWith('/api/audit/records')
      ? Response.json({
          rows: [],
          matching: 0,
          nextCursor: null,
          observedAt: '2026-10-05T14:00:00.000Z',
        })
      : Response.json({}, { status: 404 }),
  );
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: DevicesStore, useValue: store },
      {
        provide: AuthStore,
        useValue: {
          can,
          session: signal({
            identity: {
              id: 'synthetic-device-detail',
              grants: [],
              assetCoverage: (
                options.coverage ?? (options.allowed ? UPDATE_COVERAGE : [])
              ).map((action) => ({ action, coverage: 'all' })),
            },
            expiresAt: '2026-10-20T12:00:00.000Z',
            csrfToken: 'a'.repeat(64),
          }),
          metadata: signal({
            phase: 3,
            authenticationConfigured: true,
            version: 'test',
            build: 'client-review',
          }),
          request,
        },
      },
    ],
  });
  const router = TestBed.inject(Router);
  const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(DeviceDetailPage);
  fixture.componentRef.setInput('deviceId', 'synthetic-device-1');
  const element: HTMLElement = fixture.nativeElement;
  // The app is zoneless, so wait for the untracked device read to render.
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.textContent).not.toContain('Loading device details');
  });
  const button = (name: string) =>
    [...element.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === name,
    );
  return { store, element, navigate, button, fixture, request, can };
}

it('shows the Google battery class, capacity, and recent reports', async () => {
  const { element } = await setup({ read: deviceRead() });
  expect(element.querySelector('h1')?.textContent?.trim()).toBe('C0A1-0001');
  expect(element.textContent).toContain('Battery health · Replace soon');
  expect(element.textContent).toContain('78% of design capacity');
  expect(element.textContent).toContain('Classified by Google');
  expect(element.textContent).toContain('Science wing');
  expect(
    [...element.querySelectorAll('.reports li')].map((item) =>
      item.textContent?.replace(/\s+/g, ' ').trim(),
    ),
  ).toHaveLength(2);
  expect(element.textContent).toContain('No capacity');
  expect(element.textContent).toContain('Read from Google');
});

it('shows Annotated user between Annotated location and Notes', async () => {
  const { element } = await setup({
    read: deviceRead({ annotatedUser: 'liam.foster@example.org' }),
  });
  expect(
    [...element.querySelectorAll('.annotation')].map((item) => [
      item.querySelector('dt')?.textContent?.trim(),
      item.querySelector('dd')?.textContent?.trim(),
    ]),
  ).toEqual([
    ['Annotated location', 'Science wing'],
    ['Annotated user', 'liam.foster@example.org'],
    ['Notes', 'Not set'],
  ]);
});

it('shows Not set for a device without an Annotated user', async () => {
  const { element } = await setup({ read: deviceRead() });
  const row = [...element.querySelectorAll('.annotation')].find(
    (item) =>
      item.querySelector('dt')?.textContent?.trim() === 'Annotated user',
  );
  expect(row?.querySelector('dd')?.textContent?.trim()).toBe('Not set');
});

it('names a removed device', async () => {
  const { element } = await setup({
    read: deviceRead({ removedAt: '2026-10-06T01:00:00.000Z' }),
  });
  expect(element.textContent).toContain('Google no longer returns this device');
});

it('names the power-status policy when Google sent no battery report', async () => {
  const { element } = await setup({
    read: deviceRead({ battery: { status: 'no-report' }, batteryReports: [] }),
  });
  expect(element.textContent).toContain('No battery report');
  expect(element.textContent).toContain('ReportDevicePowerStatus');
});

it('explains unavailable battery data', async () => {
  const { element } = await setup({
    read: deviceRead({
      battery: { status: 'unavailable' },
      batteryReports: [],
    }),
  });
  expect(element.textContent).toContain('Battery data unavailable');
});

it('opens the next device in the filtered order', async () => {
  const { store, navigate, button } = await setup({
    read: deviceRead(),
    position: 0,
    matching: 2,
  });
  button('Next device')!.click();
  await vi.waitFor(() => expect(navigate).toHaveBeenCalled());
  expect(store.neighbor).toHaveBeenCalledWith(1);
  expect(store.position()).toEqual({
    index: 1,
    deviceId: 'synthetic-device-2',
  });
  expect(navigate).toHaveBeenCalledWith(['/devices', 'synthetic-device-2']);
});

it('disables Next device on the last matching row', async () => {
  const { button } = await setup({
    read: deviceRead(),
    position: 1,
    matching: 2,
  });
  expect(button('Next device')!.disabled).toBe(true);
});

it('disables Next device after a deep link', async () => {
  const { button, element } = await setup({
    read: deviceRead(),
    position: null,
  });
  expect(element.querySelector('h1')?.textContent?.trim()).toBe('C0A1-0001');
  expect(button('Next device')!.disabled).toBe(true);
});

it('shows not found for a missing device', async () => {
  const { element } = await setup({ read: { kind: 'missing' } });
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Device not found',
  );
});

it('shows the load-failure card for a failed read', async () => {
  const { element } = await setup({ read: { kind: 'failed' } });
  expect(element.querySelector('h1')?.textContent?.trim()).toBe(
    'Device details are unavailable',
  );
  expect(element.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
    'Could not load this device. Try again.',
  );
  // A failed read is not a missing device.
  expect(element.textContent).not.toContain('Device not found');
});

it('reads the device again from the failed card', async () => {
  const { store, element, button, fixture } = await setup({
    read: { kind: 'failed' },
  });
  store.device.mockResolvedValue(deviceRead());
  button('Retry')!.click();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.querySelector('h1')?.textContent?.trim()).toBe('C0A1-0001');
  });
  expect(store.device).toHaveBeenCalledTimes(2);
});

it('disables Next device when the remembered row belongs to another device', async () => {
  const { button } = await setup({
    read: deviceRead(),
    position: 0,
    positionDevice: 'synthetic-device-9',
    matching: 2,
  });
  expect(button('Next device')!.disabled).toBe(true);
});

it('keeps the details and Next device in place while the next device loads', async () => {
  const { element, button, fixture } = await setup({
    read: deviceRead(),
    position: 0,
    matching: 3,
    nextPending: true,
  });
  fixture.componentRef.setInput('deviceId', 'synthetic-device-2');
  fixture.detectChanges();
  await Promise.resolve();
  fixture.detectChanges();
  // The previous device stays readable during the read, so focus keeps its target.
  expect(element.querySelector('.page-header h1')?.textContent?.trim()).toBe(
    'C0A1-0001',
  );
  expect(element.querySelector('.device-detail > p[role="status"]')).toBeNull();
  expect(button('Next device')).toBeDefined();
  expect(
    element.querySelector('.device-detail')?.getAttribute('aria-busy'),
  ).toBe('true');
});

it('stops Next device at the last device of its group', async () => {
  const { button } = await setup({
    read: deviceRead(),
    position: 134,
    count: 135,
    matching: 450,
  });
  expect(button('Next device')!.disabled).toBe(true);
});

it('keeps the group size when moving to the next device', async () => {
  const { store, navigate, button } = await setup({
    read: deviceRead(),
    position: 0,
    count: 135,
    matching: 450,
  });
  button('Next device')!.click();
  await vi.waitFor(() => expect(navigate).toHaveBeenCalled());
  expect(store.position()).toEqual({
    index: 1,
    deviceId: 'synthetic-device-2',
    count: 135,
  });
});

it('places Update device between Back to devices and Next device', async () => {
  const { element, button } = await setup({
    read: deviceRead(),
    allowed: true,
  });
  expect(
    [...element.querySelectorAll('.actions > *')].map((item) =>
      item.textContent?.trim(),
    ),
  ).toEqual(['Back to devices', 'Update device', 'Next device']);
  expect(button('Update device')!.disabled).toBe(false);
  expect(element.querySelector('#update-device-note')).toBeNull();
});

it('disables Update device with the permission note beside it', async () => {
  const { element, button } = await setup({ read: deviceRead() });
  const update = button('Update device')!;
  expect(update.disabled).toBe(true);
  expect(update.getAttribute('aria-describedby')).toBe('update-device-note');
  expect(element.querySelector('#update-device-note')?.textContent).toContain(
    DEVICE_UPDATE_PERMISSION_MESSAGE,
  );
});

it('enables Update device with coverage of its three actions and no grant (S2-F1)', async () => {
  const { element, button, can } = await setup({
    read: deviceRead(),
    allowed: true,
  });
  expect(button('Update device')!.disabled).toBe(false);
  expect(element.querySelector('#update-device-note')).toBeNull();
  expect(can.mock.calls.map(([action]) => action)).not.toContain(
    'devices:read',
  );
  expect(can.mock.calls.map(([action]) => action)).not.toContain(
    'devices:write',
  );
  expect(can.mock.calls.map(([action]) => action)).not.toContain(
    'devices:bulk-actions',
  );
});

for (const missing of [
  'devices:read',
  'devices:write',
  'devices:bulk-actions',
] as const) {
  it(`disables Update device when coverage of ${missing} is missing (S2-F1)`, async () => {
    const { element, button } = await setup({
      read: deviceRead(),
      coverage: UPDATE_COVERAGE.filter((action) => action !== missing),
    });
    expect(button('Update device')!.disabled).toBe(true);
    expect(element.querySelector('#update-device-note')?.textContent).toContain(
      DEVICE_UPDATE_PERMISSION_MESSAGE,
    );
  });
}

it('disables Update device while offline and names the connection', async () => {
  const { element, button } = await setup({
    read: deviceRead(),
    allowed: true,
    offline: true,
  });
  expect(button('Update device')!.disabled).toBe(true);
  expect(element.querySelector('#update-device-note')?.textContent).toContain(
    'Update device is unavailable while you are offline.',
  );
});

it('opens the one-device sheet over the device that the page shows', async () => {
  const { element, button, fixture } = await setup({
    read: deviceRead(),
    allowed: true,
  });
  button('Update device')!.click();
  await fixture.whenStable();
  fixture.detectChanges();
  const sheet = element.querySelector('.bulk-sheet');
  expect(sheet?.classList.contains('is-open')).toBe(true);
  expect(sheet?.textContent).toContain('Update 1 device');
  expect(sheet?.textContent).toContain('Asset tag');
});

test('returns focus to Update device after the sheet closes', async () => {
  const { element, button, fixture } = await setup({
    read: deviceRead(),
    allowed: true,
  });
  button('Update device')!.click();
  await fixture.whenStable();
  fixture.detectChanges();
  element
    .querySelector<HTMLButtonElement>('.sheet-head button[aria-label="Close"]')
    ?.click();
  await fixture.whenStable();
  fixture.detectChanges();
  await new Promise((resolve) => setTimeout(resolve, 20));
  fixture.detectChanges();
  await vi.waitFor(() =>
    expect(document.activeElement?.textContent?.trim()).toBe('Update device'),
  );
});

it('waits for the customer scope before it explains the restriction', async () => {
  const { element, button } = await setup({
    read: deviceRead(),
    allowed: true,
    sync: false,
  });
  expect(button('Update device')!.disabled).toBe(true);
  expect(element.querySelector('#update-device-note')?.textContent).toContain(
    'Checking your device permissions…',
  );
});

it('keeps Update device disabled while another device details load', async () => {
  sessionStorage.clear();
  const { element, button, fixture, store } = await setup({
    read: deviceRead(),
    allowed: true,
    position: 0,
    matching: 3,
  });
  let release!: (value: DeviceRead) => void;
  store.device.mockReturnValueOnce(
    new Promise<DeviceRead>((resolve) => (release = resolve)),
  );
  fixture.componentRef.setInput('deviceId', 'synthetic-device-2');
  fixture.detectChanges();
  await vi.waitFor(() =>
    expect(
      element.querySelector('.device-detail')?.getAttribute('aria-busy'),
    ).toBe('true'),
  );
  // The previous device stays visible, and the note names why the button waits.
  expect(element.querySelector('.page-header h1')?.textContent?.trim()).toBe(
    'C0A1-0001',
  );
  expect(button('Update device')!.disabled).toBe(true);
  expect(
    element.querySelector('#update-device-note')?.textContent?.trim(),
  ).toBe('Loading device details…');

  // A press during the read opens nothing for the page that is leaving.
  button('Update device')!.click();
  await fixture.whenStable();
  fixture.detectChanges();
  expect(
    element.querySelector('.bulk-sheet')?.classList.contains('is-open'),
  ).toBe(false);
  expect(TestBed.inject(DeviceSingleUpdateDraftStore).deviceId()).toBeNull();

  release(
    deviceRead({
      deviceId: 'synthetic-device-2',
      serialNumber: 'C0A1-0002',
      assetTag: 'HS-0402',
    }),
  );
  await vi.waitFor(() =>
    expect(element.querySelector('.page-header h1')?.textContent?.trim()).toBe(
      'C0A1-0002',
    ),
  );
  expect(button('Update device')!.disabled).toBe(false);
  expect(element.querySelector('#update-device-note')).toBeNull();

  // The sheet that opens now holds the displayed device and its values.
  button('Update device')!.click();
  await fixture.whenStable();
  fixture.detectChanges();
  expect(
    element.querySelector('.bulk-sheet')?.classList.contains('is-open'),
  ).toBe(true);
  expect(TestBed.inject(DeviceSingleUpdateDraftStore).deviceId()).toBe(
    'synthetic-device-2',
  );
});

it('closes the open sheet when the route moves to another device', async () => {
  sessionStorage.clear();
  const { element, button, fixture, store } = await setup({
    read: deviceRead(),
    allowed: true,
    position: 0,
    matching: 3,
  });
  button('Update device')!.click();
  await fixture.whenStable();
  fixture.detectChanges();
  expect(
    element.querySelector('.bulk-sheet')?.classList.contains('is-open'),
  ).toBe(true);

  let release!: (value: DeviceRead) => void;
  store.device.mockReturnValueOnce(
    new Promise<DeviceRead>((resolve) => (release = resolve)),
  );
  fixture.componentRef.setInput('deviceId', 'synthetic-device-2');
  fixture.detectChanges();
  // The sheet belongs to the device that opened it, so the route change closes it.
  expect(
    element.querySelector('.bulk-sheet')?.classList.contains('is-open'),
  ).toBe(false);

  release(
    deviceRead({
      deviceId: 'synthetic-device-2',
      serialNumber: 'C0A1-0002',
      assetTag: 'HS-0402',
    }),
  );
  await vi.waitFor(() =>
    expect(element.querySelector('.page-header h1')?.textContent?.trim()).toBe(
      'C0A1-0002',
    ),
  );
  button('Update device')!.click();
  await fixture.whenStable();
  fixture.detectChanges();
  expect(TestBed.inject(DeviceSingleUpdateDraftStore).deviceId()).toBe(
    'synthetic-device-2',
  );
  expect(TestBed.inject(DeviceSingleUpdateDraftStore).changed()).toBe(false);
});

it('G1: hides the Job history section without audit:read and sends no Audit request', async () => {
  const { element, request } = await setup({ read: deviceRead() });
  expect(element.querySelector('app-entity-job-history')).toBeNull();
  expect(element.textContent).not.toContain('Job history');
  expect(
    request.mock.calls.some(([path]) =>
      String(path).startsWith('/api/audit/records'),
    ),
  ).toBe(false);
});

it('shows the Job history section for an audit:read holder and reads the route device ID, never the serial number', async () => {
  const { element, fixture, request } = await setup({
    read: deviceRead(),
    audit: true,
  });
  const history = element.querySelector('app-entity-job-history');
  expect(history).not.toBeNull();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.textContent).toContain('Job history');
    expect(element.textContent).toContain('No jobs yet');
  });
  const path = request.mock.calls
    .map(([candidate]) => String(candidate))
    .find((candidate) => candidate.startsWith('/api/audit/records'));
  expect(path).toBeDefined();
  const url = new URL(path!, 'http://example.test');
  expect(url.searchParams.get('source')).toBe('jobs');
  expect(url.searchParams.get('entityType')).toBe('device');
  expect(url.searchParams.get('entityId')).toBe('synthetic-device-1');
  expect(path).not.toContain('C0A1-0001');
});
