import assert from 'node:assert/strict';
import test from 'node:test';
import { DEVICE_FLEET_ORG_UNIT_LIMIT } from '../devices/device-fleet-status.ts';
import { userFleetOrgUnits } from './user-fleet-status.ts';

test('the tree adds each path own users and suspended users to its ancestors', () => {
  const tree = userFleetOrgUnits([
    { path: '/Students/Kindergarten', ownUsers: 2, ownSuspended: 1 },
    { path: '/Students/Grade 1', ownUsers: 1, ownSuspended: 1 },
    { path: '/Staff', ownUsers: 2, ownSuspended: 0 },
    { path: '/Staff Room', ownUsers: 1, ownSuspended: 0 },
  ]);
  assert.equal(tree.truncated, false);
  assert.deepEqual(tree.rows, [
    {
      path: '/',
      ownUsers: 0,
      totalUsers: 6,
      ownSuspended: 0,
      totalSuspended: 2,
    },
    {
      path: '/Staff',
      ownUsers: 2,
      totalUsers: 2,
      ownSuspended: 0,
      totalSuspended: 0,
    },
    {
      path: '/Staff Room',
      ownUsers: 1,
      totalUsers: 1,
      ownSuspended: 0,
      totalSuspended: 0,
    },
    {
      path: '/Students',
      ownUsers: 0,
      totalUsers: 3,
      ownSuspended: 0,
      totalSuspended: 2,
    },
    {
      path: '/Students/Grade 1',
      ownUsers: 1,
      totalUsers: 1,
      ownSuspended: 1,
      totalSuspended: 1,
    },
    {
      path: '/Students/Kindergarten',
      ownUsers: 2,
      totalUsers: 2,
      ownSuspended: 1,
      totalSuspended: 1,
    },
  ]);
  // The `/Staff` row holds only its own users, so `/Staff Room` stays outside it (section 7.3).
  const staff = tree.rows.find((row) => row.path === '/Staff');
  assert.equal(staff.totalUsers, 2);
  assert.equal(staff.totalSuspended, 0);
});

test('an ancestor with its own users carries both counts', () => {
  const tree = userFleetOrgUnits([
    { path: '/A', ownUsers: 2, ownSuspended: 1 },
    { path: '/A/B', ownUsers: 3, ownSuspended: 2 },
    { path: '/A/B/C', ownUsers: 5, ownSuspended: 0 },
  ]);
  assert.deepEqual(tree.rows, [
    {
      path: '/',
      ownUsers: 0,
      totalUsers: 10,
      ownSuspended: 0,
      totalSuspended: 3,
    },
    {
      path: '/A',
      ownUsers: 2,
      totalUsers: 10,
      ownSuspended: 1,
      totalSuspended: 3,
    },
    {
      path: '/A/B',
      ownUsers: 3,
      totalUsers: 8,
      ownSuspended: 2,
      totalSuspended: 2,
    },
    {
      path: '/A/B/C',
      ownUsers: 5,
      totalUsers: 5,
      ownSuspended: 0,
      totalSuspended: 0,
    },
  ]);
});

test('the root row equals the total and a total of zero answers no rows', () => {
  const tree = userFleetOrgUnits([
    { path: '/Students', ownUsers: 3, ownSuspended: 1 },
    { path: '/Staff', ownUsers: 2, ownSuspended: 2 },
  ]);
  const root = tree.rows.find((row) => row.path === '/');
  assert.deepEqual(root, {
    path: '/',
    ownUsers: 0,
    totalUsers: 5,
    ownSuspended: 0,
    totalSuspended: 3,
  });
  assert.deepEqual(userFleetOrgUnits([]), { rows: [], truncated: false });
  assert.deepEqual(
    userFleetOrgUnits([{ path: '/Students', ownUsers: 0, ownSuspended: 0 }]),
    { rows: [], truncated: false },
  );
});

test('a full list of 10,000 rows is not truncated', () => {
  // 9,998 leaf paths plus the /Bulk ancestor and the root hold the limit exactly.
  const groups = Array.from({ length: 9_998 }, (_, index) => ({
    path: `/Bulk/P${String(index + 1).padStart(5, '0')}`,
    ownUsers: 1,
    ownSuspended: index % 2,
  }));
  const tree = userFleetOrgUnits(groups);
  assert.equal(tree.rows.length, DEVICE_FLEET_ORG_UNIT_LIMIT);
  assert.equal(tree.truncated, false);
  const root = tree.rows.find((row) => row.path === '/');
  assert.equal(root.totalUsers, 9_998);
  assert.equal(root.totalSuspended, 4_999);
});

test('10,001 paths answer 10,000 rows, truncated, with every section total', () => {
  const groups = Array.from({ length: 10_001 }, (_, index) => ({
    path: `/Bulk/P${String(index + 1).padStart(5, '0')}`,
    ownUsers: 1,
    ownSuspended: index % 2,
  }));
  const tree = userFleetOrgUnits(groups);
  assert.equal(tree.rows.length, DEVICE_FLEET_ORG_UNIT_LIMIT);
  assert.equal(tree.truncated, true);
  // The root and the ancestor still count every row, including the one left out.
  assert.deepEqual(tree.rows[0], {
    path: '/',
    ownUsers: 0,
    totalUsers: 10_001,
    ownSuspended: 0,
    totalSuspended: 5_000,
  });
  assert.deepEqual(tree.rows[1], {
    path: '/Bulk',
    ownUsers: 0,
    totalUsers: 10_001,
    ownSuspended: 0,
    totalSuspended: 5_000,
  });
  assert.equal(tree.rows.at(-1).path, '/Bulk/P09998');
  const paths = tree.rows.map((row) => row.path);
  assert.deepEqual(
    paths,
    [...paths].sort((left, right) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
    'The rows stay in path order.',
  );
});
