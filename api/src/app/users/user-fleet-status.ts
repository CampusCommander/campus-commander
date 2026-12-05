import type { UserFleetOrgUnitRow } from '@campus/application-contracts';
import {
  DEVICE_FLEET_ORG_UNIT_LIMIT,
  ancestorPaths,
} from '../devices/device-fleet-status';

/** One path's own user counts, as the count statement groups them. */
export interface UserFleetOrgUnitGroup {
  path: string;
  ownUsers: number;
  ownSuspended: number;
}

export interface UserFleetOrgUnits {
  rows: UserFleetOrgUnitRow[];
  truncated: boolean;
}

/**
 * The user organization unit tree of design section 7.3. Each path adds its own users and its own
 * suspended users to itself and to every ancestor, so `/Staff Room` stays outside `/Staff`. An
 * ancestor without its own users gets a row with its own counts at 0. The root row equals the
 * total, and a total of zero answers no rows. The list holds at most 10,000 rows in path order.
 */
export function userFleetOrgUnits(
  groups: readonly UserFleetOrgUnitGroup[],
): UserFleetOrgUnits {
  const own = new Map<string, { users: number; suspended: number }>();
  for (const group of groups) {
    if (group.ownUsers <= 0) continue;
    const current = own.get(group.path) ?? { users: 0, suspended: 0 };
    own.set(group.path, {
      users: current.users + group.ownUsers,
      suspended: current.suspended + group.ownSuspended,
    });
  }
  const totals = new Map<string, { users: number; suspended: number }>();
  for (const [path, counts] of own)
    for (const ancestor of ancestorPaths(path)) {
      const current = totals.get(ancestor) ?? { users: 0, suspended: 0 };
      totals.set(ancestor, {
        users: current.users + counts.users,
        suspended: current.suspended + counts.suspended,
      });
    }
  const rows = [...totals.entries()]
    .map(([path, counts]) => ({
      path,
      ownUsers: own.get(path)?.users ?? 0,
      totalUsers: counts.users,
      ownSuspended: own.get(path)?.suspended ?? 0,
      totalSuspended: counts.suspended,
    }))
    .sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    );
  return {
    rows: rows.slice(0, DEVICE_FLEET_ORG_UNIT_LIMIT),
    truncated: rows.length > DEVICE_FLEET_ORG_UNIT_LIMIT,
  };
}
