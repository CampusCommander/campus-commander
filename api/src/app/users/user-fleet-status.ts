import type { UserFleetOrgUnitRow } from '@campus/application-contracts';
import {
  DEVICE_FLEET_ORG_UNIT_LIMIT,
  ancestorPaths,
} from '../devices/device-fleet-status';

/** One path's own user count, as the count statement groups it. */
export interface UserFleetOrgUnitGroup {
  path: string;
  ownUsers: number;
}

export interface UserFleetOrgUnits {
  rows: UserFleetOrgUnitRow[];
  truncated: boolean;
}

/**
 * The user organization unit tree of design section 7.3. Each path adds its own users to itself
 * and to every ancestor, so `/Staff Room` stays outside `/Staff`. An ancestor without its own
 * users gets a row with its own count at 0. The root row equals the total, and a total of zero
 * answers no rows. The list holds at most 10,000 rows in path order.
 */
export function userFleetOrgUnits(
  groups: readonly UserFleetOrgUnitGroup[],
): UserFleetOrgUnits {
  const own = new Map<string, number>();
  for (const group of groups) {
    if (group.ownUsers <= 0) continue;
    own.set(group.path, (own.get(group.path) ?? 0) + group.ownUsers);
  }
  const totals = new Map<string, number>();
  for (const [path, users] of own)
    for (const ancestor of ancestorPaths(path))
      totals.set(ancestor, (totals.get(ancestor) ?? 0) + users);
  const rows = [...totals.entries()]
    .map(([path, totalUsers]) => ({
      path,
      ownUsers: own.get(path) ?? 0,
      totalUsers,
    }))
    .sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    );
  return {
    rows: rows.slice(0, DEVICE_FLEET_ORG_UNIT_LIMIT),
    truncated: rows.length > DEVICE_FLEET_ORG_UNIT_LIMIT,
  };
}
