import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { DeviceStatusPanel } from '../devices/device-status-panel';
import { DevicesStore } from '../devices/devices.store';
import { UserStatusPanel } from '../users/user-status-panel';
import { UsersStore } from '../users/users.store';

/**
 * U7: the status line of each grid. The tail reads `in your access` for scoped coverage of the
 * page's read action, and `in district` for coverage `all` (choice 5, default 7).
 */
const page = {
  matching: 455,
  total: 455,
  observedAt: '2026-11-30T13:21:00.000Z',
};

function devices(scoped: boolean): HTMLElement {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: DevicesStore,
        useValue: {
          page: signal(page),
          pendingMatching: signal<number | null>(null),
          offline: signal(false),
          groupLimit: signal(false),
          sync: signal({ stale: false }),
          refreshStatus: signal(''),
          selection: { spec: signal(null) },
          scoped: signal(scoped),
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(DeviceStatusPanel);
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

function users(scoped: boolean): HTMLElement {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: UsersStore,
        useValue: {
          page: signal({ ...page, total: 462 }),
          offline: signal(false),
          sync: signal({ stale: false }),
          refreshStatus: signal(''),
          categoriesError: signal(''),
          categoriesRecovery: signal(false),
          attributes: signal([]),
          selection: { spec: signal(null) },
          scoped: signal(scoped),
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(UserStatusPanel);
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

it('names the scoped total of the Devices status line', () => {
  expect(devices(true).textContent).toContain(
    '455 matching devices · 455 in your access',
  );
});

it('keeps the district total of the Devices status line', () => {
  expect(devices(false).textContent).toContain(
    '455 matching devices · 455 in district',
  );
});

it('names the scoped total of the Users status line', () => {
  expect(users(true).textContent).toContain(
    '455 matching users · 462 in your access',
  );
});

it('keeps the district total of the Users status line', () => {
  expect(users(false).textContent).toContain(
    '455 matching users · 462 in district',
  );
});
