import * as z from 'zod';
import {
  batteryFilterValueSchema,
  calendarDateSchema,
  devicePredicateSchema,
  deviceSyncStateSchema,
  type DevicePredicate,
} from './devices';
import {
  userPredicateSchema,
  userSyncStateSchema,
  type UserPredicate,
} from './users';

const count = z.number().int().min(0);

const deviceCountsSchema = z.strictObject({
  /** Active plus Disabled: the population chips of the built links. */
  population: count,
  /** Every device of the district. */
  total: count,
  active: count,
  disabled: count,
  deprovisioned: count,
  otherStatus: count,
});

const cutoffsSchema = z.strictObject({
  contact7: z.iso.datetime({ offset: true }),
  contact28: z.iso.datetime({ offset: true }),
  contact90: z.iso.datetime({ offset: true }),
  today: calendarDateSchema,
  expirationLater: calendarDateSchema,
});

const orgUnitRowSchema = z.strictObject({
  path: z.string().min(1).max(4096).startsWith('/'),
  /** The devices whose own path equals this path. */
  own: count,
  /** The devices at this path and under it. */
  total: count,
});

const orgUnitsSchema = z.strictObject({
  rows: z.array(orgUnitRowSchema).max(10_000),
  truncated: z.boolean(),
});

const contactSchema = z.strictObject({
  days0to7: count,
  days8to28: count,
  days29to90: count,
  over90: count,
  never: count,
  /** Includes the never band (FS10 B). */
  noRecentContact: count,
});

const batterySchema = z.strictObject({
  normal: count,
  replaceSoon: count,
  replaceNow: count,
  noReport: count,
  unavailable: count,
});

const autoUpdateSchema = z.strictObject({
  expired: count,
  within12Months: count,
  later: count,
  noData: count,
});

/** The device answer of design section 8.2. Slice FS2 fills `autoUpdate`. */
export const deviceFleetStatusSchema = z.strictObject({
  /** Null means no Google connection, and every count is then absent. */
  sync: deviceSyncStateSchema.nullable(),
  /** The server time of the statement. */
  readAt: z.iso.datetime({ offset: true }),
  timeZone: z.string().min(1).max(64),
  cutoffs: cutoffsSchema.nullable(),
  devices: deviceCountsSchema.nullable(),
  orgUnits: orgUnitsSchema.nullable(),
  contact: contactSchema.nullable(),
  battery: batterySchema.nullable(),
  autoUpdate: autoUpdateSchema.nullable(),
});
export type DeviceFleetStatus = z.infer<typeof deviceFleetStatusSchema>;
export type DeviceFleetDevices = z.infer<typeof deviceCountsSchema>;
export type DeviceFleetCutoffs = z.infer<typeof cutoffsSchema>;
export type DeviceFleetOrgUnitRow = z.infer<typeof orgUnitRowSchema>;
export type DeviceFleetContact = z.infer<typeof contactSchema>;
export type DeviceFleetBattery = z.infer<typeof batterySchema>;
export type DeviceFleetAutoUpdate = z.infer<typeof autoUpdateSchema>;

/** The URL-only entry of a drill-through link. The page expands it on arrival. */
export const deviceDrillThroughEntrySchema = z.union([
  devicePredicateSchema,
  z.strictObject({
    field: z.literal('orgUnitPath'),
    operator: z.literal('within'),
    path: z.string().min(1).max(4096).startsWith('/'),
  }),
]);
export type DeviceDrillThroughEntry = z.infer<
  typeof deviceDrillThroughEntrySchema
>;

/** The `?filters=` JSON of a drill-through link. One chip per field. */
export const deviceDrillThroughSchema = z
  .array(deviceDrillThroughEntrySchema)
  .max(20)
  .refine(
    (entries) =>
      new Set(entries.map((entry) => entry.field)).size === entries.length,
    { message: 'Each field occurs once.' },
  );
export type DeviceDrillThrough = z.infer<typeof deviceDrillThroughSchema>;

/** The count that a link opens. */
export type DeviceFleetCountKey =
  | { section: 'devices'; key: keyof DeviceFleetDevices }
  | { section: 'orgUnits'; path: string }
  | { section: 'contact'; key: keyof DeviceFleetContact }
  | { section: 'battery'; key: keyof DeviceFleetBattery }
  | { section: 'autoUpdate'; key: keyof DeviceFleetAutoUpdate };

type BatteryFilterValue = z.infer<typeof batteryFilterValueSchema>;

/** The battery predicate value of each answer key. */
const batteryFilterValues: Record<
  keyof DeviceFleetBattery,
  BatteryFilterValue
> = {
  normal: 'normal',
  replaceSoon: 'replace-soon',
  replaceNow: 'replace-now',
  noReport: 'no-report',
  unavailable: 'unavailable',
};

/** E14: every device link carries the population status chip. */
function activeDevices(): DevicePredicate {
  return { field: 'status', operator: 'is', values: ['ACTIVE', 'DISABLED'] };
}

/**
 * The entries of one Devices status count, in chip order. A status count carries its own single
 * value (the E14 exception of Decision 2). Other status has no link (E3), and In district clears
 * every chip, as the user total link does.
 */
function deviceCountEntries(
  key: keyof DeviceFleetDevices,
): DeviceDrillThroughEntry[] | null {
  switch (key) {
    case 'population':
      return [activeDevices()];
    case 'total':
      return [];
    case 'active':
      return [{ field: 'status', operator: 'is', values: ['ACTIVE'] }];
    case 'disabled':
      return [{ field: 'status', operator: 'is', values: ['DISABLED'] }];
    case 'deprovisioned':
      return [{ field: 'status', operator: 'is', values: ['DEPROVISIONED'] }];
    case 'otherStatus':
      return null;
  }
}

function contactEntries(
  key: keyof DeviceFleetContact,
  cutoffs: DeviceFleetCutoffs,
): DevicePredicate[] {
  switch (key) {
    case 'days0to7':
      return [
        { field: 'lastContact', operator: 'after', value: cutoffs.contact7 },
      ];
    case 'days8to28':
      return [
        {
          field: 'lastContact',
          operator: 'between',
          after: cutoffs.contact28,
          before: cutoffs.contact7,
        },
      ];
    case 'days29to90':
      return [
        {
          field: 'lastContact',
          operator: 'between',
          after: cutoffs.contact90,
          before: cutoffs.contact28,
        },
      ];
    case 'over90':
      return [
        { field: 'lastContact', operator: 'before', value: cutoffs.contact90 },
      ];
    case 'never':
      return [{ field: 'lastContact', operator: 'isEmpty' }];
    case 'noRecentContact':
      return [
        {
          field: 'lastContact',
          operator: 'beforeOrEmpty',
          value: cutoffs.contact28,
        },
      ];
  }
}

/** The auto-update entry of each count (design sections 7.2 and 8.3). */
function autoUpdateEntries(
  key: keyof DeviceFleetAutoUpdate,
  cutoffs: DeviceFleetCutoffs,
): DevicePredicate[] {
  switch (key) {
    case 'expired':
      return [
        {
          field: 'autoUpdateThrough',
          operator: 'before',
          value: cutoffs.today,
        },
      ];
    case 'within12Months':
      return [
        {
          field: 'autoUpdateThrough',
          operator: 'between',
          after: cutoffs.today,
          before: cutoffs.expirationLater,
        },
      ];
    case 'later':
      return [
        {
          field: 'autoUpdateThrough',
          operator: 'after',
          value: cutoffs.expirationLater,
        },
      ];
    case 'noData':
      return [{ field: 'autoUpdateThrough', operator: 'isEmpty' }];
  }
}

/** A path lies under P when it equals P or starts with P plus `/` (section 7.3). */
function liesUnder(path: string, parent: string): boolean {
  return path === parent || path.startsWith(`${parent}/`);
}

function deviceLink(entries: DeviceDrillThroughEntry[]): string | null {
  const parsed = deviceDrillThroughSchema.safeParse(entries);
  if (!parsed.success) return null;
  return `/devices?filters=${encodeURIComponent(JSON.stringify(parsed.data))}`;
}

/**
 * The drill-through link of one count of the device answer, or null for a count without a link.
 * Design section 8.4. A zero count, a null section, and a null sync have no link.
 */
export function deviceFleetStatusLink(
  answer: DeviceFleetStatus,
  countKey: DeviceFleetCountKey,
): string | null {
  if (!answer.sync) return null;
  if (countKey.section === 'devices') {
    const devices = answer.devices;
    if (!devices || devices[countKey.key] <= 0) return null;
    const entries = deviceCountEntries(countKey.key);
    if (!entries) return null;
    return deviceLink(entries);
  }
  if (countKey.section === 'orgUnits') {
    const orgUnits = answer.orgUnits;
    if (!orgUnits) return null;
    const row = orgUnits.rows.find(
      (candidate) => candidate.path === countKey.path,
    );
    if (!row || row.total <= 0) return null;
    // The root row equals the population link: the status entry alone.
    if (countKey.path === '/') return deviceLink([activeDevices()]);
    // E8: the landing must honor this link. The expansion refuses more than 1,000 paths and a
    // subtree that the answer truncates, so the link and the landing hold one path set.
    const entries: DeviceDrillThroughEntry[] = [
      activeDevices(),
      { field: 'orgUnitPath', operator: 'within', path: countKey.path },
    ];
    if (!expandDeviceDrillThrough(entries, orgUnits)) return null;
    return deviceLink(entries);
  }
  if (countKey.section === 'contact') {
    const contact = answer.contact;
    const cutoffs = answer.cutoffs;
    if (!contact || !cutoffs || contact[countKey.key] <= 0) return null;
    return deviceLink([
      activeDevices(),
      ...contactEntries(countKey.key, cutoffs),
    ]);
  }
  if (countKey.section === 'battery') {
    const battery = answer.battery;
    if (!battery || battery[countKey.key] <= 0) return null;
    return deviceLink([
      activeDevices(),
      {
        field: 'battery',
        operator: 'is',
        values: [batteryFilterValues[countKey.key]],
      },
    ]);
  }
  if (countKey.section === 'autoUpdate') {
    const autoUpdate = answer.autoUpdate;
    const cutoffs = answer.cutoffs;
    if (!autoUpdate || !cutoffs || autoUpdate[countKey.key] <= 0) return null;
    return deviceLink([
      activeDevices(),
      ...autoUpdateEntries(countKey.key, cutoffs),
    ]);
  }
  return null;
}

/**
 * The landing of a drill-through URL: `within` P becomes the `orgUnitPath` `in` predicate of P and
 * each answer row under P, sorted. Returns null when the answer holds no row for P, when the
 * subtree is incomplete because a truncated answer omitted rows, or when a result fails the device
 * predicate schema, for example more than 1,000 paths.
 */
export function expandDeviceDrillThrough(
  entries: readonly DeviceDrillThroughEntry[],
  orgUnits: DeviceFleetStatus['orgUnits'],
): DevicePredicate[] | null {
  const expanded = entries.map((entry): unknown => {
    if (entry.field !== 'orgUnitPath' || entry.operator !== 'within')
      return entry;
    if (!orgUnits) return null;
    const parent = orgUnits.rows.find((row) => row.path === entry.path);
    // A path without a row holds no population device.
    if (!parent) return null;
    const subtree = orgUnits.rows.filter((row) =>
      liesUnder(row.path, entry.path),
    );
    // A truncated answer omits rows past the cut, so the own counts of the subtree add up to
    // less than the row's total. Only a complete subtree expands to the whole count.
    const own = subtree.reduce((total, row) => total + row.own, 0);
    if (own < parent.total) return null;
    return {
      field: 'orgUnitPath',
      operator: 'in',
      values: subtree.map((row) => row.path).sort(),
    };
  });
  const parsed = z.array(devicePredicateSchema).max(20).safeParse(expanded);
  return parsed.success ? parsed.data : null;
}

const userCountsSchema = z.strictObject({
  total: count,
  active: count,
  suspended: count,
  archived: count,
  admins: count,
  adminsWithoutTwoStep: count,
});

const userOrgUnitRowSchema = z.strictObject({
  path: z.string().min(1).max(4096).startsWith('/'),
  /** The users whose own path equals this path. */
  ownUsers: count,
  /** The users at this path and under it. */
  totalUsers: count,
  /** The suspended users whose own path equals this path. */
  ownSuspended: count,
  /** The suspended users at this path and under it. */
  totalSuspended: count,
});

const userOrgUnitsSchema = z.strictObject({
  rows: z.array(userOrgUnitRowSchema).max(10_000),
  truncated: z.boolean(),
});

/** The user answer of design section 8.2. The user route takes no zone and no cutoffs. */
export const userFleetStatusSchema = z.strictObject({
  /** Null means no Google connection, and every count is then absent. */
  sync: userSyncStateSchema.nullable(),
  /** The server time of the statement. */
  readAt: z.iso.datetime({ offset: true }),
  users: userCountsSchema.nullable(),
  orgUnits: userOrgUnitsSchema.nullable(),
});
export type UserFleetStatus = z.infer<typeof userFleetStatusSchema>;
export type UserFleetUsers = z.infer<typeof userCountsSchema>;
export type UserFleetOrgUnitRow = z.infer<typeof userOrgUnitRowSchema>;

/** The URL-only entry of a user drill-through link. The page expands it on arrival. */
const userDrillThroughEntrySchema = z.union([
  userPredicateSchema,
  z.strictObject({
    field: z.literal('orgUnitPath'),
    operator: z.literal('within'),
    path: z.string().min(1).max(4096).startsWith('/'),
  }),
]);
export type UserDrillThroughEntry = z.infer<typeof userDrillThroughEntrySchema>;

/** The `?filters=` JSON of a user drill-through link. One chip per field. */
export const userDrillThroughSchema = z
  .array(userDrillThroughEntrySchema)
  .max(20)
  .refine(
    (entries) =>
      new Set(entries.map((entry) => entry.field)).size === entries.length,
    { message: 'Each field occurs once.' },
  );
export type UserDrillThrough = z.infer<typeof userDrillThroughSchema>;

/** The count that a user link opens. */
export type UserFleetCountKey =
  | { section: 'users'; key: keyof UserFleetUsers }
  | { section: 'orgUnits'; path: string }
  | { section: 'suspended'; path: string };

function suspendedUsers(): UserPredicate {
  return { field: 'status', operator: 'is', values: ['suspended'] };
}

/** The Admins entries of Decision 1: an active user with either admin flag. */
function activeAdmins(): UserPredicate[] {
  return [
    { field: 'status', operator: 'is', values: ['active'] },
    { field: 'adminRole', operator: 'is', values: ['super', 'delegated'] },
  ];
}

/** The entries of one Users status count, in the chip order of V3-5 A. */
function userCountEntries(key: keyof UserFleetUsers): UserDrillThroughEntry[] {
  switch (key) {
    case 'total':
      return [];
    case 'active':
      return [{ field: 'status', operator: 'is', values: ['active'] }];
    case 'suspended':
      return [suspendedUsers()];
    case 'archived':
      return [{ field: 'status', operator: 'is', values: ['archived'] }];
    case 'admins':
      return activeAdmins();
    case 'adminsWithoutTwoStep':
      return [
        ...activeAdmins(),
        { field: 'twoStep', operator: 'is', values: ['not-enrolled'] },
      ];
  }
}

function userLink(entries: UserDrillThroughEntry[]): string | null {
  const parsed = userDrillThroughSchema.safeParse(entries);
  if (!parsed.success) return null;
  return `/users?filters=${encodeURIComponent(JSON.stringify(parsed.data))}`;
}

/**
 * The drill-through link of one count of the user answer, or null for a count without a link.
 * Design section 8.4. A zero count, a null section, and a null sync have no link.
 */
export function userFleetStatusLink(
  answer: UserFleetStatus,
  countKey: UserFleetCountKey,
): string | null {
  if (!answer.sync) return null;
  if (countKey.section === 'users') {
    const users = answer.users;
    if (!users || users[countKey.key] <= 0) return null;
    return userLink(userCountEntries(countKey.key));
  }
  if (countKey.section === 'orgUnits') {
    const orgUnits = answer.orgUnits;
    if (!orgUnits) return null;
    const row = orgUnits.rows.find(
      (candidate) => candidate.path === countKey.path,
    );
    if (!row || row.totalUsers <= 0) return null;
    // The root row equals the total link: an empty entry list clears every chip.
    if (countKey.path === '/') return userLink([]);
    const entries: UserDrillThroughEntry[] = [
      { field: 'orgUnitPath', operator: 'within', path: countKey.path },
    ];
    // E8: the landing must honor this link. The expansion refuses more than 1,000 paths and a
    // subtree that the answer truncates, so the link and the landing hold one path set.
    if (!expandUserDrillThrough(entries, orgUnits)) return null;
    return userLink(entries);
  }
  const orgUnits = answer.orgUnits;
  if (!orgUnits) return null;
  const row = orgUnits.rows.find(
    (candidate) => candidate.path === countKey.path,
  );
  if (!row || row.ownSuspended <= 0) return null;
  // The row counts the suspended users whose own path is P, so the chip names P alone.
  return userLink([
    suspendedUsers(),
    { field: 'orgUnitPath', operator: 'in', values: [countKey.path] },
  ]);
}

/**
 * The landing of a user drill-through URL: `within` P becomes the `orgUnitPath` `in` predicate of
 * P and each answer row under P, sorted. Returns null when the answer holds no row for P, when the
 * subtree is incomplete because a truncated answer omitted rows, or when a result fails the user
 * predicate schema, for example more than 1,000 paths.
 */
export function expandUserDrillThrough(
  entries: readonly UserDrillThroughEntry[],
  orgUnits: UserFleetStatus['orgUnits'],
): UserPredicate[] | null {
  const expanded = entries.map((entry): unknown => {
    if (entry.field !== 'orgUnitPath' || entry.operator !== 'within')
      return entry;
    if (!orgUnits) return null;
    const parent = orgUnits.rows.find((row) => row.path === entry.path);
    // A path without a row holds no population user.
    if (!parent) return null;
    // The root path `/` prefixes every row, but `liesUnder` expects a `/` separator and the root
    // carries none. The root subtree is the whole answer. Ordinary paths keep the shared helper.
    const subtree =
      entry.path === '/'
        ? [...orgUnits.rows]
        : orgUnits.rows.filter((row) => liesUnder(row.path, entry.path));
    // A truncated answer omits rows past the cut, so the own counts of the subtree add up to
    // less than the row's total. Only a complete subtree expands to the whole count.
    const own = subtree.reduce((total, row) => total + row.ownUsers, 0);
    if (own < parent.totalUsers) return null;
    return {
      field: 'orgUnitPath',
      operator: 'in',
      values: subtree.map((row) => row.path).sort(),
    };
  });
  const parsed = z.array(userPredicateSchema).max(20).safeParse(expanded);
  return parsed.success ? parsed.data : null;
}

/** The rows of the Suspended users section: each unit with its own suspended users, in path order. */
export function suspendedUnitRows(
  answer: UserFleetStatus,
): { path: string; count: number }[] {
  const orgUnits = answer.orgUnits;
  if (!orgUnits) return [];
  return orgUnits.rows
    .filter((row) => row.ownSuspended > 0)
    .map((row) => ({ path: row.path, count: row.ownSuspended }))
    .sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    );
}
