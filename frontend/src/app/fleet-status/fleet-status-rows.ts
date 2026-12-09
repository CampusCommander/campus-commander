import {
  BATTERY_LABELS,
  deviceFleetStatusLink,
  userFleetStatusLink,
  type DeviceFleetAutoUpdate,
  type DeviceFleetBattery,
  type DeviceFleetStatus,
  type UserFleetStatus,
} from '@campus/application-contracts';
import { countLabel } from '../count-label';
import {
  inScope,
  relativeDepth,
  type ScopeCut,
} from '../access-scope/scoped-units';

/** How a count row sits in its section: plain, secondary, warning edged, or the section total. */
export type FleetRowKind = 'row' | 'aside' | 'attention' | 'total';

/** One row of a section count table: a label and one count in tabular numerals. */
export interface FleetCountRow {
  /** A stable identity for the row. */
  key: string;
  label: string;
  /** The tree depth of an organization unit row. The root is 0. */
  depth: number;
  /** The row holds units inside it, so it carries a toggle. */
  toggle: boolean;
  /** The toggle of this row is open. */
  open: boolean;
  count: number;
  /** The drill-through link of the count, or null for a count without a link. */
  link: string | null;
  /** The accessible name of the count link. Empty for a plain count. */
  aria: string;
  kind: FleetRowKind;
  /** The row starts a later group, so it draws the group border above it. */
  groupStart: boolean;
}

export function fleetCount(count: number): string {
  return count.toLocaleString('en-US');
}

/** The label of an organization unit row: the last part of its path (composition choice 7). */
export function orgUnitLabel(path: string): string {
  return path === '/'
    ? 'All organization units'
    : (path.split('/').pop() ?? path);
}

/** The path of the unit that holds `path`, or null for the root. */
function parentOf(path: string): string | null {
  if (path === '/') return null;
  const cut = path.lastIndexOf('/');
  return cut <= 0 ? '/' : path.slice(0, cut);
}

/** The nearest ancestor that has its own row, or null when the root is reached. */
function rowParentOf(
  path: string,
  nodes: Map<string, OrgUnitNode>,
): string | null {
  let parent = parentOf(path);
  while (parent !== null && !nodes.has(parent)) parent = parentOf(parent);
  return parent;
}

/**
 * A unit shows when its root and every ancestor row is open. An ancestor without a counted row
 * is skipped, because the child attaches to the nearest counted row.
 */
function isRowVisible(
  path: string,
  nodes: Map<string, OrgUnitNode>,
  open: ReadonlySet<string>,
): boolean {
  if (path === '/') return true;
  let parent = rowParentOf(path, nodes);
  while (parent !== null) {
    if (!open.has(parent)) return false;
    parent = rowParentOf(parent, nodes);
  }
  return true;
}

/** The number of path segments, so the root is 0 and a top-level unit is 1. */
function depthOf(path: string): number {
  return path === '/' ? 0 : path.split('/').length - 1;
}

interface OrgUnitNode {
  path: string;
  total: number;
  children: string[];
}

/** One counted organization unit row: its path and the count at its path and under it. */
interface UnitCount {
  path: string;
  total: number;
}

/**
 * The tree nodes of a set of counted rows, in path order. An ancestor without its own counted
 * row keeps its aggregated `total`, so `/Carts` holds the count of `/Carts/Library`
 * (section 7.3). A whole-domain tree always holds the root, which counts every row when no root
 * row is answered. A scoped tree stops at its top unit and holds no fallback root (choice 23),
 * so the device tree appends that fallback root after the counted rows, as it always has, and
 * the user tree leads with it, because its root is the first row of the frame.
 */
function unitNodes(
  counted: readonly UnitCount[],
  rootTotal: number,
  rootLeads: boolean,
  scope: ScopeCut | null,
): Map<string, OrgUnitNode> {
  const nodes = new Map<string, OrgUnitNode>();
  // A scoped tree keeps its top unit and the units under it. It never holds the root or an
  // ancestor above the top unit, even when the answer carries an aggregated root row.
  const rows = counted.filter((row) => inScope(row.path, scope));
  const missingRoot =
    scope === null && !rows.some((row) => row.path === '/' && row.total > 0);
  if (missingRoot && rootLeads)
    nodes.set('/', { path: '/', total: rootTotal, children: [] });
  for (const row of rows) {
    if (row.total <= 0) continue;
    nodes.set(row.path, { path: row.path, total: row.total, children: [] });
  }
  // The device tree keeps the base fallback: the root follows the counted rows.
  if (missingRoot && !rootLeads)
    nodes.set('/', { path: '/', total: rootTotal, children: [] });
  for (const path of [...nodes.keys()]) {
    if (path === '/') continue;
    let parent = parentOf(path);
    // An ancestor that holds no counted row is absent from the answer (E5).
    while (parent !== null && !nodes.has(parent)) parent = parentOf(parent);
    nodes.get(parent ?? '/')?.children.push(path);
  }
  return nodes;
}

/** The visible tree rows of one answer, in the cells that `describe` fills (composition choice 7). */
function unitRows(
  nodes: Map<string, OrgUnitNode>,
  open: ReadonlySet<string>,
  describe: (node: OrgUnitNode) => { link: string | null; aria: string },
  scope: ScopeCut | null,
): FleetCountRow[] {
  const rows: FleetCountRow[] = [];
  for (const node of nodes.values()) {
    // A scoped tree counts its depth from the top unit, so that unit draws at the left edge.
    const depth =
      scope === null
        ? depthOf(node.path)
        : relativeDepth(node.path, scope.top ?? '/');
    const visible = isRowVisible(node.path, nodes, open);
    if (!visible) continue;
    const { link, aria } = describe(node);
    rows.push({
      key: node.path,
      label: orgUnitLabel(node.path),
      depth,
      toggle: node.children.length > 0,
      open: open.has(node.path),
      count: node.total,
      link,
      aria,
      kind: 'row',
      groupStart: false,
    });
  }
  return rows;
}

/**
 * The visible organization unit rows (composition choice 7): the root, one level of its units,
 * and the units inside every open row. The root counts the population.
 */
export function orgUnitRows(
  answer: DeviceFleetStatus,
  open: ReadonlySet<string>,
  scope: ScopeCut | null = null,
): FleetCountRow[] {
  const nodes = unitNodes(
    (answer.orgUnits?.rows ?? []).map(
      (row: { path: string; total: number }) => ({
        path: row.path,
        total: row.total,
      }),
    ),
    answer.devices?.population ?? 0,
    // The device tree keeps the base fallback order: the root follows the counted rows.
    false,
    scope,
  );
  const rows = unitRows(
    nodes,
    open,
    (node) => ({
      link: deviceFleetStatusLink(answer, {
        section: 'orgUnits',
        path: node.path,
      }),
      aria: `${countLabel(node.total, 'device', 'devices')} in ${
        node.path === '/' ? 'all organization units' : node.path
      }`,
    }),
    scope,
  );
  const devices = answer.devices;
  if (devices) {
    const aside: FleetCountRow[] = [
      {
        key: 'deprovisioned',
        label: 'Deprovisioned',
        depth: 0,
        toggle: false,
        open: false,
        count: devices.deprovisioned,
        link: deviceFleetStatusLink(answer, {
          section: 'devices',
          key: 'deprovisioned',
        }),
        aria: countLabel(
          devices.deprovisioned,
          'deprovisioned device',
          'deprovisioned devices',
        ),
        kind: 'aside',
        groupStart: true,
      },
    ];
    // E3: another status has one count and no link. It shows only when it holds a device.
    if (devices.otherStatus > 0)
      aside.push({
        key: 'otherStatus',
        label: 'Other status',
        depth: 0,
        toggle: false,
        open: false,
        count: devices.otherStatus,
        link: null,
        aria: '',
        kind: 'aside',
        groupStart: false,
      });
    rows.push(...aside);
  }
  return rows;
}

/** The three Google status rows of Devices status, each with one Status value (Decision 2). */
const deviceStatusDefinitions = [
  { key: 'active', label: 'Active' },
  { key: 'disabled', label: 'Disabled' },
  { key: 'deprovisioned', label: 'Deprovisioned' },
] as const;

/**
 * The Devices status rows (composition choice 3): the three status counts, Other status above 0
 * without a link (E3), and the total row. The total reads `In district`, or `In your access` for
 * a scoped person (v2 choice 22).
 */
export function deviceStatusRows(
  answer: DeviceFleetStatus,
  scoped = false,
): FleetCountRow[] {
  const devices = answer.devices;
  if (!devices) return [];
  const rows = deviceStatusDefinitions.map(
    (item): FleetCountRow => ({
      key: item.key,
      label: item.label,
      depth: 0,
      toggle: false,
      open: false,
      count: devices[item.key],
      link: deviceFleetStatusLink(answer, {
        section: 'devices',
        key: item.key,
      }),
      aria: `${countLabel(devices[item.key], 'device', 'devices')}, ${item.label.toLowerCase()}`,
      kind: 'row',
      groupStart: false,
    }),
  );
  // E3: another status has one count and no link. It shows only when it holds a device.
  if (devices.otherStatus > 0)
    rows.push({
      key: 'otherStatus',
      label: 'Other status',
      depth: 0,
      toggle: false,
      open: false,
      count: devices.otherStatus,
      link: null,
      aria: '',
      kind: 'row',
      groupStart: false,
    });
  rows.push({
    key: 'total',
    label: scoped ? 'In your access' : 'In district',
    depth: 0,
    toggle: false,
    open: false,
    count: devices.total,
    link: deviceFleetStatusLink(answer, { section: 'devices', key: 'total' }),
    aria: `${countLabel(devices.total, 'device', 'devices')} in ${
      scoped ? 'your access' : 'district'
    }`,
    kind: 'total',
    groupStart: false,
  });
  return rows;
}

/** The four bands of FS5 A, in chip order. */
const autoUpdateDefinitions: readonly {
  key: keyof DeviceFleetAutoUpdate;
  label: string;
}[] = [
  { key: 'expired', label: 'Expired' },
  { key: 'within12Months', label: 'Within 12 months' },
  { key: 'later', label: 'Later' },
  { key: 'noData', label: 'No data' },
];

/** The Auto-update expiration rows. A null section answers no row, as batteryRows does. */
export function autoUpdateRows(answer: DeviceFleetStatus): FleetCountRow[] {
  const autoUpdate = answer.autoUpdate;
  if (!autoUpdate) return [];
  return autoUpdateDefinitions.map(
    (item): FleetCountRow => ({
      key: item.key,
      label: item.label,
      depth: 0,
      toggle: false,
      open: false,
      count: autoUpdate[item.key],
      link: deviceFleetStatusLink(answer, {
        section: 'autoUpdate',
        key: item.key,
      }),
      aria: `${countLabel(autoUpdate[item.key], 'device', 'devices')}, auto-update ${item.label}`,
      kind: 'row',
      groupStart: false,
    }),
  );
}

/** The three Google status rows of Users status (C1 A). */
const userStatusDefinitions = [
  { key: 'active', label: 'Active' },
  { key: 'suspended', label: 'Suspended' },
  { key: 'archived', label: 'Archived' },
] as const;

/**
 * The Users status rows (composition choices 3 and 4): the three status counts, the total row, and
 * the two admin counts as aside rows outside the status sum (V3-1 A). The total reads
 * `In district`, or `In your access` for a scoped person (v2 choice 22).
 */
export function userStatusRows(
  answer: UserFleetStatus,
  scoped = false,
): FleetCountRow[] {
  const users = answer.users;
  if (!users) return [];
  const rows = userStatusDefinitions.map(
    (item): FleetCountRow => ({
      key: item.key,
      label: item.label,
      depth: 0,
      toggle: false,
      open: false,
      count: users[item.key],
      link: userFleetStatusLink(answer, { section: 'users', key: item.key }),
      aria: `${countLabel(users[item.key], 'user', 'users')}, ${item.label.toLowerCase()}`,
      kind: 'row',
      groupStart: false,
    }),
  );
  rows.push({
    key: 'total',
    label: scoped ? 'In your access' : 'In district',
    depth: 0,
    toggle: false,
    open: false,
    count: users.total,
    link: userFleetStatusLink(answer, { section: 'users', key: 'total' }),
    aria: `${countLabel(users.total, 'user', 'users')} in ${
      scoped ? 'your access' : 'district'
    }`,
    kind: 'total',
    groupStart: false,
  });
  rows.push({
    key: 'admins',
    label: 'Admins',
    depth: 0,
    toggle: false,
    open: false,
    count: users.admins,
    link: userFleetStatusLink(answer, { section: 'users', key: 'admins' }),
    aria: `${countLabel(users.admins, 'user', 'users')}, admins`,
    kind: 'aside',
    groupStart: true,
  });
  rows.push({
    key: 'adminsWithoutTwoStep',
    label: 'Admins without 2-step verification',
    depth: 0,
    toggle: false,
    open: false,
    count: users.adminsWithoutTwoStep,
    link: userFleetStatusLink(answer, {
      section: 'users',
      key: 'adminsWithoutTwoStep',
    }),
    aria: `${countLabel(users.adminsWithoutTwoStep, 'user', 'users')}, admins without 2-step verification`,
    kind: 'aside',
    groupStart: false,
  });
  return rows;
}

/** The five contact bands and the headline row (composition choice 8). */
export function contactRows(answer: DeviceFleetStatus): FleetCountRow[] {
  const contact = answer.contact;
  if (!contact) return [];
  const bands: { key: keyof typeof contact; label: string }[] = [
    { key: 'days0to7', label: '0 to 7 days' },
    { key: 'days8to28', label: '8 to 28 days' },
    { key: 'days29to90', label: '29 to 90 days' },
    { key: 'over90', label: 'Over 90 days' },
    { key: 'never', label: 'Never' },
  ];
  const rows = bands.map((band, index): FleetCountRow => {
    const count = contact[band.key];
    return {
      key: band.key,
      label: band.label,
      depth: 0,
      toggle: false,
      open: false,
      count,
      link: deviceFleetStatusLink(answer, {
        section: 'contact',
        key: band.key,
      }),
      aria: `${countLabel(count, 'device', 'devices')}, last contact ${band.label}`,
      // The three bands past 28 days carry a warning edge (FS4 A).
      kind: index >= 2 ? 'attention' : 'row',
      groupStart: index === 2,
    };
  });
  rows.push({
    key: 'noRecentContact',
    label: 'No recent contact',
    depth: 0,
    toggle: false,
    open: false,
    count: contact.noRecentContact,
    link: deviceFleetStatusLink(answer, {
      section: 'contact',
      key: 'noRecentContact',
    }),
    aria: `${countLabel(contact.noRecentContact, 'device', 'devices')} with no recent contact`,
    kind: 'total',
    groupStart: true,
  });
  return rows;
}

/** The five battery classes with the labels of `BATTERY_LABELS` (composition choice 11). */
export function batteryRows(answer: DeviceFleetStatus): FleetCountRow[] {
  const battery = answer.battery;
  if (!battery) return [];
  const classes: { key: keyof DeviceFleetBattery; value: string }[] = [
    { key: 'normal', value: 'normal' },
    { key: 'replaceSoon', value: 'replace-soon' },
    { key: 'replaceNow', value: 'replace-now' },
    { key: 'noReport', value: 'no-report' },
    { key: 'unavailable', value: 'unavailable' },
  ];
  return classes.map((item): FleetCountRow => {
    const count = battery[item.key];
    const label = BATTERY_LABELS[item.value as keyof typeof BATTERY_LABELS];
    return {
      key: item.key,
      label,
      depth: 0,
      toggle: false,
      open: false,
      count,
      link: deviceFleetStatusLink(answer, {
        section: 'battery',
        key: item.key,
      }),
      aria: `${countLabel(count, 'device', 'devices')}, battery ${label}`,
      kind: 'row',
      groupStart: false,
    };
  });
}

/**
 * The visible user organization unit rows (composition choice 7): the root, one level of its
 * units, and the units inside every open row. The root counts `users.total`.
 */
export function userOrgUnitRows(
  answer: UserFleetStatus,
  open: ReadonlySet<string>,
  scope: ScopeCut | null = null,
): FleetCountRow[] {
  const nodes = unitNodes(
    (answer.orgUnits?.rows ?? []).map(
      (row: { path: string; totalUsers: number }) => ({
        path: row.path,
        total: row.totalUsers,
      }),
    ),
    answer.users?.total ?? 0,
    // The user tree starts at its root (composition choice 7).
    true,
    scope,
  );
  return unitRows(
    nodes,
    open,
    (node) => ({
      link: userFleetStatusLink(answer, {
        section: 'orgUnits',
        path: node.path,
      }),
      aria: `${countLabel(node.total, 'user', 'users')} in ${
        node.path === '/' ? 'all organization units' : node.path
      }`,
    }),
    scope,
  );
}
