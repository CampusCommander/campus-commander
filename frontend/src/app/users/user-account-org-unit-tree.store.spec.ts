import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import type { DeviceOrgUnitTree } from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import {
  DEVICE_ORG_UNIT_TREE_REFRESH,
  DeviceOrgUnitTreeStore,
} from '../devices/device-org-unit-tree.store';
import {
  USER_ACCOUNT_ORG_UNIT_TREE_REFRESH,
  UserAccountOrgUnitTreeStore,
} from './user-account-org-unit-tree.store';

const scope =
  'https://www.googleapis.com/auth/admin.directory.orgunit.readonly';
const observedAt = new Date(Date.now() - 60_000).toISOString();
const deviceJobId = '33333333-3333-4333-8333-333333333333';
const usersJobId = '44444444-4444-4444-8444-444444444444';
const lee = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const kim = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const granted = (over: Partial<DeviceOrgUnitTree> = {}): DeviceOrgUnitTree => ({
  state: 'granted',
  scope,
  failure: null,
  orgUnits: [
    {
      orgUnitId: 'ou-root',
      name: 'example.org',
      orgUnitPath: '/',
      parentOrgUnitId: null,
      writable: true,
    },
    {
      orgUnitId: 'ou-staff',
      name: 'Staff',
      orgUnitPath: '/Staff',
      parentOrgUnitId: 'ou-root',
      writable: false,
    },
  ],
  observedAt,
  stale: false,
  refreshJobId: null,
  ...over,
});

class FakeRefreshes {
  readonly follows: { jobId: string; onSettled: () => void }[] = [];
  stops = 0;
  follow(jobId: string, onSettled: () => void): void {
    this.follows.push({ jobId, onSettled });
  }
  stop(): void {
    this.stops += 1;
  }
}

function setup(answer: (path: string) => Promise<Response>) {
  const session = signal<{ identity: { id: string } } | null>({
    identity: { id: lee },
  });
  const request = vi.fn(answer);
  const deviceRefreshes = new FakeRefreshes();
  const usersRefreshes = new FakeRefreshes();
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthStore,
        useValue: {
          session,
          interruptedPrincipalId: signal<string | null>(null),
          request,
        },
      },
      { provide: DEVICE_ORG_UNIT_TREE_REFRESH, useValue: deviceRefreshes },
      {
        provide: USER_ACCOUNT_ORG_UNIT_TREE_REFRESH,
        useValue: usersRefreshes,
      },
    ],
  });
  return {
    users: TestBed.inject(UserAccountOrgUnitTreeStore),
    device: TestBed.inject(DeviceOrgUnitTreeStore),
    request,
    session,
    deviceRefreshes,
    usersRefreshes,
  };
}

it('reads the users route and keeps the writable flag of every row (S4-F2)', async () => {
  const { users, request } = setup(async () => Response.json(granted()));
  expect(await users.load()).toMatchObject({ state: 'granted' });
  expect(request).toHaveBeenCalledWith('/api/users/account-org-units');
  expect(users.units()).toEqual([
    {
      id: 'ou-root',
      name: 'example.org',
      path: '/',
      parentId: null,
      writable: true,
    },
    {
      id: 'ou-staff',
      name: 'Staff',
      path: '/Staff',
      parentId: 'ou-root',
      writable: false,
    },
  ]);
});

it('shows a stale users tree at once and reads again when its refresh job ends', async () => {
  let reads = 0;
  const { users, request, usersRefreshes } = setup(async () => {
    reads += 1;
    return Response.json(
      reads === 1
        ? granted({ stale: true, refreshJobId: usersJobId })
        : granted(),
    );
  });
  const shown = await users.load();
  expect(shown).toMatchObject({ stale: true, refreshJobId: usersJobId });
  expect(users.stale()).toBe(true);
  expect(usersRefreshes.follows.map((entry) => entry.jobId)).toEqual([
    usersJobId,
  ]);
  usersRefreshes.follows[0]!.onSettled();
  await vi.waitFor(() => {
    if (request.mock.calls.length < 2 || users.loading())
      throw new Error('The replacement read has not settled.');
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(
    request.mock.calls.every(
      ([path]) => path === '/api/users/account-org-units',
    ),
  ).toBe(true);
  expect(users.stale()).toBe(false);
});

it('keeps the follower of the device tree when the users tree loads (S4-F2)', async () => {
  const { users, device, deviceRefreshes, usersRefreshes } = setup(
    async (path) => {
      if (path === '/api/users/account-org-units')
        return Response.json(
          granted({ stale: true, refreshJobId: usersJobId }),
        );
      return Response.json(granted({ stale: true, refreshJobId: deviceJobId }));
    },
  );
  await device.load();
  const deviceStops = deviceRefreshes.stops;
  const usersStops = usersRefreshes.stops;
  await users.load();
  // Each store stops and follows through its own instance alone.
  expect(deviceRefreshes.stops).toBe(deviceStops);
  expect(usersRefreshes.stops).toBe(usersStops + 1);
  expect(deviceRefreshes.follows.map((entry) => entry.jobId)).toEqual([
    deviceJobId,
  ]);
  expect(usersRefreshes.follows.map((entry) => entry.jobId)).toEqual([
    usersJobId,
  ]);
});

it('hides the tree and its message from another person of the tab (S4-F2)', async () => {
  const { users, session } = setup(async () => Response.json(granted()));
  await users.load();
  expect(users.units()).toHaveLength(2);
  session.set({ identity: { id: kim } });
  expect(users.tree()).toBeNull();
  expect(users.units()).toBeNull();
  expect(users.message()).toBe('');
  // The person who read the tree can see it again.
  session.set({ identity: { id: lee } });
  expect(users.units()).toHaveLength(2);
});

it('hides the failure message of another person of the tab (S4-F2)', async () => {
  const { users, session } = setup(async () =>
    Response.json({ reason: 'unavailable' }, { status: 503 }),
  );
  await users.load();
  expect(users.message()).toBe(
    'Google organization unit reads are unavailable.',
  );
  session.set({ identity: { id: kim } });
  expect(users.message()).toBe('');
  expect(users.tree()).toBeNull();
});

it('drops a read that settles after another person takes the tab (S4-F2)', async () => {
  let answer: (response: Response) => void = () => undefined;
  const { users, session } = setup(
    () =>
      new Promise<Response>((resolve) => {
        answer = resolve;
      }),
  );
  const pending = users.load();
  session.set({ identity: { id: kim } });
  answer(Response.json(granted()));
  expect(await pending).toBeNull();
  expect(users.tree()).toBeNull();
});
