import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deviceDrillThroughSchema,
  deviceFleetStatusSchema,
  deviceFleetStatusLink,
  expandDeviceDrillThrough,
  expandUserDrillThrough,
  suspendedUnitRows,
  userDrillThroughSchema,
  userFleetStatusLink,
  userFleetStatusSchema,
} from './fleet-status.ts';
import { devicePredicateSchema } from './devices.ts';
import { userPredicateSchema } from './users.ts';

const sync = {
  customerId: 'C0123456',
  generation: 7,
  status: 'ready',
  observedAt: '2026-11-30T12:12:00.000Z',
  deviceCount: 4849,
  failure: null,
  telemetryFailure: null,
  startedAt: '2026-11-30T12:10:00.000Z',
  checkedAt: '2026-11-30T12:12:00.000Z',
  stale: false,
};

const cutoffs = {
  contact7: '2026-11-23T05:00:00.000Z',
  contact28: '2026-11-02T05:00:00.000Z',
  contact90: '2026-09-01T04:00:00.000Z',
  today: '2026-11-30',
  expirationLater: '2027-11-30',
};

const answer = {
  sync,
  readAt: '2026-11-30T14:15:00.000Z',
  timeZone: 'America/New_York',
  cutoffs,
  devices: {
    population: 4812,
    total: 4849,
    active: 4780,
    disabled: 32,
    deprovisioned: 37,
    otherStatus: 0,
  },
  orgUnits: {
    rows: [
      { path: '/', own: 0, total: 4849 },
      { path: '/Carts', own: 0, total: 775 },
      { path: '/Carts/Library', own: 775, total: 775 },
      { path: '/Staff', own: 622, total: 622 },
      { path: '/Staff Room', own: 3, total: 3 },
      { path: '/Students', own: 0, total: 3415 },
      { path: '/Students/High School', own: 1904, total: 1904 },
      { path: '/Students/Middle School', own: 1511, total: 1511 },
    ],
    truncated: false,
  },
  contact: {
    days0to7: 3960,
    days8to28: 488,
    days29to90: 241,
    over90: 96,
    never: 27,
    noRecentContact: 364,
  },
  battery: {
    normal: 3702,
    replaceSoon: 418,
    replaceNow: 205,
    noReport: 451,
    unavailable: 36,
  },
  autoUpdate: {
    expired: 312,
    within12Months: 640,
    later: 3801,
    noData: 59,
  },
};

const statusEntry = {
  field: 'status',
  operator: 'is',
  values: ['ACTIVE', 'DISABLED'],
};

/** An answer whose OU tree holds these rows. */
function orgAnswer(rows, truncated = false) {
  return { ...answer, orgUnits: { rows, truncated } };
}

/** The URL-only subtree entry of a link. */
function withinEntry(path) {
  return { field: 'orgUnitPath', operator: 'within', path };
}

/** The entries of a link URL. */
function entriesOf(link) {
  assert.equal(typeof link, 'string');
  assert.match(link, /^\/devices\?filters=/);
  const url = new URL(link, 'https://example.org');
  const filters = url.searchParams.get('filters');
  return deviceDrillThroughSchema.parse(JSON.parse(filters));
}

test('the device answer schema accepts the design section 8.2 answer', () => {
  const parsed = deviceFleetStatusSchema.parse(answer);
  assert.equal(parsed.timeZone, 'America/New_York');
  assert.equal(parsed.contact.noRecentContact, 364);
  assert.equal(parsed.autoUpdate.noData, 59);
  // A connection-less answer keeps every section absent.
  assert.equal(
    deviceFleetStatusSchema.safeParse({
      sync: null,
      readAt: answer.readAt,
      timeZone: answer.timeZone,
      cutoffs: null,
      devices: null,
      orgUnits: null,
      contact: null,
      battery: null,
      autoUpdate: null,
    }).success,
    true,
  );
});

test('the answer schema is strict and bounds the OU rows', () => {
  assert.equal(
    deviceFleetStatusSchema.safeParse({ ...answer, extra: true }).success,
    false,
  );
  assert.equal(
    deviceFleetStatusSchema.safeParse({
      ...answer,
      orgUnits: {
        rows: Array.from({ length: 10_001 }, () => ({
          path: '/',
          own: 0,
          total: 0,
        })),
        truncated: true,
      },
    }).success,
    false,
  );
  assert.equal(
    deviceFleetStatusSchema.safeParse({
      ...answer,
      cutoffs: { ...cutoffs, today: '2026-11-30T00:00:00Z' },
    }).success,
    false,
    'A local day is YYYY-MM-DD, not a timestamp.',
  );
  assert.equal(
    deviceFleetStatusSchema.safeParse({
      ...answer,
      cutoffs: { ...cutoffs, contact28: '2026-11-02' },
    }).success,
    false,
    'A cutoff is an ISO timestamp.',
  );
});

test('the drill-through schema holds device predicates and the within entry', () => {
  const entries = [
    statusEntry,
    {
      field: 'lastContact',
      operator: 'beforeOrEmpty',
      value: cutoffs.contact28,
    },
    { field: 'orgUnitPath', operator: 'within', path: '/Students' },
  ];
  assert.deepEqual(deviceDrillThroughSchema.parse(entries), entries);
  assert.deepEqual(
    deviceDrillThroughSchema.parse([]),
    [],
    'The In district link carries no entry and clears every chip.',
  );
  assert.equal(
    deviceDrillThroughSchema.safeParse(Array(21).fill(statusEntry)).success,
    false,
    'A link holds at most 20 entries.',
  );
  assert.equal(
    deviceDrillThroughSchema.safeParse([
      statusEntry,
      { field: 'status', operator: 'is', values: ['DEPROVISIONED'] },
    ]).success,
    false,
    'Each field occurs once.',
  );
  assert.equal(
    deviceDrillThroughSchema.safeParse([
      { field: 'orgUnitPath', operator: 'within', path: 'Students' },
    ]).success,
    false,
    'A within path starts at the root.',
  );
});

test('each devices count gives its entries in table order', () => {
  assert.deepEqual(
    entriesOf(
      deviceFleetStatusLink(answer, { section: 'devices', key: 'population' }),
    ),
    [statusEntry],
  );
  assert.deepEqual(
    entriesOf(
      deviceFleetStatusLink(answer, { section: 'devices', key: 'total' }),
    ),
    [],
    'In district clears every chip.',
  );
  assert.deepEqual(
    entriesOf(
      deviceFleetStatusLink(answer, { section: 'devices', key: 'active' }),
    ),
    [{ field: 'status', operator: 'is', values: ['ACTIVE'] }],
    'A status row carries its own single value.',
  );
  assert.deepEqual(
    entriesOf(
      deviceFleetStatusLink(answer, { section: 'devices', key: 'disabled' }),
    ),
    [{ field: 'status', operator: 'is', values: ['DISABLED'] }],
  );
  assert.deepEqual(
    entriesOf(
      deviceFleetStatusLink(answer, {
        section: 'devices',
        key: 'deprovisioned',
      }),
    ),
    [{ field: 'status', operator: 'is', values: ['DEPROVISIONED'] }],
  );
  assert.equal(
    deviceFleetStatusLink(answer, { section: 'devices', key: 'otherStatus' }),
    null,
  );
  const zero = { ...answer, devices: { ...answer.devices, population: 0 } };
  assert.equal(
    deviceFleetStatusLink(zero, { section: 'devices', key: 'population' }),
    null,
  );
  const absent = { ...answer, devices: null };
  assert.equal(
    deviceFleetStatusLink(absent, { section: 'devices', key: 'population' }),
    null,
  );
  assert.equal(
    deviceFleetStatusLink(
      { ...answer, sync: null },
      { section: 'devices', key: 'population' },
    ),
    null,
  );
});

test('the Deprovisioned link holds the status entry alone', () => {
  const link = deviceFleetStatusLink(answer, {
    section: 'devices',
    key: 'deprovisioned',
  });
  const entries = entriesOf(link);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].values, ['DEPROVISIONED']);
});

test('an OU row gives the status entry and its subtree', () => {
  assert.deepEqual(
    entriesOf(
      deviceFleetStatusLink(answer, { section: 'orgUnits', path: '/Students' }),
    ),
    [
      statusEntry,
      { field: 'orgUnitPath', operator: 'within', path: '/Students' },
    ],
  );
  assert.deepEqual(
    entriesOf(
      deviceFleetStatusLink(answer, { section: 'orgUnits', path: '/Staff' }),
    ),
    [statusEntry, { field: 'orgUnitPath', operator: 'within', path: '/Staff' }],
  );
  const rootLink = deviceFleetStatusLink(answer, {
    section: 'orgUnits',
    path: '/',
  });
  assert.deepEqual(entriesOf(rootLink), [statusEntry]);
  assert.equal(
    rootLink,
    deviceFleetStatusLink(answer, { section: 'devices', key: 'population' }),
    'The root row equals the population link.',
  );
  const zeroRoot = {
    ...answer,
    orgUnits: { rows: [{ path: '/', own: 0, total: 0 }], truncated: false },
  };
  assert.equal(
    deviceFleetStatusLink(zeroRoot, { section: 'orgUnits', path: '/' }),
    null,
    'A zero root row has no link.',
  );
  assert.equal(
    deviceFleetStatusLink(answer, { section: 'orgUnits', path: '/Missing' }),
    null,
  );
  assert.equal(
    deviceFleetStatusLink(
      { ...answer, orgUnits: null },
      { section: 'orgUnits', path: '/Staff' },
    ),
    null,
  );
});

test('an OU row with more than 1,000 subtree rows has no link', () => {
  const children = (count, own) =>
    Array.from({ length: count }, (_, index) => ({
      path: `/Big/Unit ${String(index).padStart(4, '0')}`,
      own,
      total: own,
    }));
  const atLimit = orgAnswer([
    { path: '/', own: 0, total: 1998 },
    { path: '/Big', own: 0, total: 1998 },
    ...children(999, 2),
  ]);
  const link = deviceFleetStatusLink(atLimit, {
    section: 'orgUnits',
    path: '/Big',
  });
  assert.ok(link, '1,000 subtree rows stay inside the chip cap.');
  const expanded = expandDeviceDrillThrough(entriesOf(link), atLimit.orgUnits);
  assert.equal(expanded[1].values.length, 1000);

  const over = orgAnswer([
    { path: '/', own: 0, total: 1000 },
    { path: '/Big', own: 0, total: 1000 },
    ...children(1000, 1),
  ]);
  assert.equal(
    deviceFleetStatusLink(over, { section: 'orgUnits', path: '/Big' }),
    null,
    '1,001 subtree rows exceed the OU chip cap (E8).',
  );
  assert.equal(
    expandDeviceDrillThrough([statusEntry, withinEntry('/Big')], over.orgUnits),
    null,
  );
});

test('/Staff Room lies outside the subtree of /Staff', () => {
  const narrow = orgAnswer([
    { path: '/', own: 0, total: 1002 },
    { path: '/Staff', own: 1, total: 1 },
    { path: '/Staff Room', own: 1000, total: 1000 },
    { path: '/Staff/Office', own: 1, total: 1 },
  ]);
  const link = deviceFleetStatusLink(narrow, {
    section: 'orgUnits',
    path: '/Staff',
  });
  assert.deepEqual(entriesOf(link)[1], withinEntry('/Staff'));
  const expanded = expandDeviceDrillThrough(entriesOf(link), narrow.orgUnits);
  assert.deepEqual(expanded[1], {
    field: 'orgUnitPath',
    operator: 'in',
    values: ['/Staff', '/Staff/Office'],
  });
});

test('each contact count gives its entries in table order', () => {
  const cases = [
    [
      'days0to7',
      { field: 'lastContact', operator: 'after', value: cutoffs.contact7 },
    ],
    [
      'days8to28',
      {
        field: 'lastContact',
        operator: 'between',
        after: cutoffs.contact28,
        before: cutoffs.contact7,
      },
    ],
    [
      'days29to90',
      {
        field: 'lastContact',
        operator: 'between',
        after: cutoffs.contact90,
        before: cutoffs.contact28,
      },
    ],
    [
      'over90',
      { field: 'lastContact', operator: 'before', value: cutoffs.contact90 },
    ],
    ['never', { field: 'lastContact', operator: 'isEmpty' }],
    [
      'noRecentContact',
      {
        field: 'lastContact',
        operator: 'beforeOrEmpty',
        value: cutoffs.contact28,
      },
    ],
  ];
  for (const [key, entry] of cases) {
    assert.deepEqual(
      entriesOf(deviceFleetStatusLink(answer, { section: 'contact', key })),
      [statusEntry, entry],
      key,
    );
    assert.equal(
      deviceFleetStatusLink(
        { ...answer, contact: { ...answer.contact, [key]: 0 } },
        { section: 'contact', key },
      ),
      null,
      `${key} at zero has no link.`,
    );
  }
  assert.equal(
    deviceFleetStatusLink(
      { ...answer, cutoffs: null },
      { section: 'contact', key: 'never' },
    ),
    null,
  );
  const headline = deviceFleetStatusLink(answer, {
    section: 'contact',
    key: 'noRecentContact',
  });
  assert.deepEqual(entriesOf(headline), [
    statusEntry,
    {
      field: 'lastContact',
      operator: 'beforeOrEmpty',
      value: cutoffs.contact28,
    },
  ]);
});

test('each battery class links with its filter value', () => {
  const cases = [
    ['normal', 'normal'],
    ['replaceSoon', 'replace-soon'],
    ['replaceNow', 'replace-now'],
    ['noReport', 'no-report'],
    ['unavailable', 'unavailable'],
  ];
  for (const [key, value] of cases)
    assert.deepEqual(
      entriesOf(deviceFleetStatusLink(answer, { section: 'battery', key })),
      [statusEntry, { field: 'battery', operator: 'is', values: [value] }],
      key,
    );
  const replaceNow = deviceFleetStatusLink(answer, {
    section: 'battery',
    key: 'replaceNow',
  });
  assert.deepEqual(entriesOf(replaceNow), [
    { field: 'status', operator: 'is', values: ['ACTIVE', 'DISABLED'] },
    { field: 'battery', operator: 'is', values: ['replace-now'] },
  ]);
  assert.equal(
    deviceFleetStatusLink(
      { ...answer, battery: { ...answer.battery, normal: 0 } },
      { section: 'battery', key: 'normal' },
    ),
    null,
  );
  assert.equal(
    deviceFleetStatusLink(
      { ...answer, battery: null },
      { section: 'battery', key: 'normal' },
    ),
    null,
  );
});

test('each auto-update count links after the status entry', () => {
  // A leap day proves the calendar values stay calendar dates.
  const leap = {
    ...answer,
    cutoffs: { ...cutoffs, today: '2027-02-28', expirationLater: '2028-02-29' },
  };
  const cases = [
    [
      'expired',
      {
        field: 'autoUpdateThrough',
        operator: 'before',
        value: '2027-02-28',
      },
    ],
    [
      'within12Months',
      {
        field: 'autoUpdateThrough',
        operator: 'between',
        after: '2027-02-28',
        before: '2028-02-29',
      },
    ],
    [
      'later',
      {
        field: 'autoUpdateThrough',
        operator: 'after',
        value: '2028-02-29',
      },
    ],
    ['noData', { field: 'autoUpdateThrough', operator: 'isEmpty' }],
  ];
  for (const [key, entry] of cases) {
    assert.deepEqual(
      entriesOf(deviceFleetStatusLink(leap, { section: 'autoUpdate', key })),
      [statusEntry, entry],
      key,
    );
    assert.equal(
      deviceFleetStatusLink(
        { ...leap, autoUpdate: { ...leap.autoUpdate, [key]: 0 } },
        { section: 'autoUpdate', key },
      ),
      null,
      `${key} at zero has no link.`,
    );
  }
  for (const missing of [
    { ...leap, autoUpdate: null },
    { ...leap, cutoffs: null },
    { ...leap, sync: null },
  ])
    assert.equal(
      deviceFleetStatusLink(missing, {
        section: 'autoUpdate',
        key: 'expired',
      }),
      null,
    );
});

test('the landing expands within over the answer rows', () => {
  const expanded = expandDeviceDrillThrough(
    [statusEntry, withinEntry('/Students')],
    answer.orgUnits,
  );
  assert.deepEqual(expanded, [
    statusEntry,
    {
      field: 'orgUnitPath',
      operator: 'in',
      values: ['/Students', '/Students/High School', '/Students/Middle School'],
    },
  ]);
  // Every expanded predicate passes the device predicate schema.
  for (const predicate of expanded)
    assert.ok(devicePredicateSchema.safeParse(predicate).success);
});

test('a within path without a row has no link and no expansion', () => {
  assert.equal(
    deviceFleetStatusLink(answer, { section: 'orgUnits', path: '/Missing' }),
    null,
  );
  assert.equal(
    expandDeviceDrillThrough(
      [statusEntry, withinEntry('/Missing')],
      answer.orgUnits,
    ),
    null,
  );
  assert.equal(
    expandDeviceDrillThrough([statusEntry, withinEntry('/Students')], null),
    null,
    'No answer holds no path set.',
  );
  assert.deepEqual(
    expandDeviceDrillThrough([statusEntry], null),
    [statusEntry],
    'A link without within lands without an answer.',
  );
});

test('a truncated answer refuses an incomplete subtree', () => {
  const truncated = orgAnswer(
    [
      { path: '/', own: 0, total: 5 },
      { path: '/Kept', own: 2, total: 2 },
      { path: '/Cut', own: 0, total: 3 },
      { path: '/Cut/A', own: 1, total: 1 },
    ],
    true,
  );
  assert.equal(
    expandDeviceDrillThrough(
      [statusEntry, withinEntry('/Cut')],
      truncated.orgUnits,
    ),
    null,
    'The own counts of the subtree add up to less than its total.',
  );
  assert.equal(
    deviceFleetStatusLink(truncated, { section: 'orgUnits', path: '/Cut' }),
    null,
    'An incomplete subtree holds no link.',
  );
  const kept = expandDeviceDrillThrough(
    [statusEntry, withinEntry('/Kept')],
    truncated.orgUnits,
  );
  assert.deepEqual(kept[1], {
    field: 'orgUnitPath',
    operator: 'in',
    values: ['/Kept'],
  });
  assert.ok(
    deviceFleetStatusLink(truncated, { section: 'orgUnits', path: '/Kept' }),
    'A complete subtree of a truncated answer keeps its link.',
  );
});

test('each OU row links exactly when its subtree expands', () => {
  const big = orgAnswer([
    { path: '/', own: 0, total: 1000 },
    { path: '/Big', own: 0, total: 1000 },
    ...Array.from({ length: 1000 }, (_, index) => ({
      path: `/Big/Unit ${String(index).padStart(4, '0')}`,
      own: 1,
      total: 1,
    })),
  ]);
  const truncated = orgAnswer(
    [
      { path: '/', own: 0, total: 5 },
      { path: '/Kept', own: 2, total: 2 },
      { path: '/Cut', own: 0, total: 3 },
      { path: '/Cut/A', own: 1, total: 1 },
    ],
    true,
  );
  for (const candidate of [answer, big, truncated]) {
    for (const row of candidate.orgUnits.rows) {
      const link = deviceFleetStatusLink(candidate, {
        section: 'orgUnits',
        path: row.path,
      });
      const entries = link
        ? entriesOf(link)
        : [statusEntry, withinEntry(row.path)];
      const expanded = expandDeviceDrillThrough(entries, candidate.orgUnits);
      assert.equal(link === null, expanded === null, `${row.path} agrees.`);
    }
  }
});

test('the landing keeps predicates that need no expansion', () => {
  const entries = [
    statusEntry,
    {
      field: 'lastContact',
      operator: 'beforeOrEmpty',
      value: cutoffs.contact28,
    },
  ];
  assert.deepEqual(expandDeviceDrillThrough(entries, null), entries);
});

const userSync = {
  customerId: 'C0123456',
  generation: 3,
  status: 'ready',
  observedAt: '2026-11-30T11:08:00.000Z',
  userCount: 6240,
  failure: null,
  startedAt: '2026-11-30T11:05:00.000Z',
  checkedAt: '2026-11-30T11:08:00.000Z',
  stale: false,
};

/** The frame 01 user answer: notes line 145 with the ancestors of each unit. */
const userAnswer = {
  sync: userSync,
  readAt: '2026-11-30T14:15:00.000Z',
  users: {
    total: 6240,
    active: 5986,
    suspended: 112,
    archived: 142,
    admins: 48,
    adminsWithoutTwoStep: 9,
  },
  orgUnits: {
    rows: [
      {
        path: '/',
        ownUsers: 0,
        totalUsers: 6240,
        ownSuspended: 0,
        totalSuspended: 112,
      },
      {
        path: '/Staff',
        ownUsers: 850,
        totalUsers: 850,
        ownSuspended: 13,
        totalSuspended: 13,
      },
      {
        path: '/Students',
        ownUsers: 0,
        totalUsers: 5390,
        ownSuspended: 0,
        totalSuspended: 99,
      },
      {
        path: '/Students/High School',
        ownUsers: 2980,
        totalUsers: 2980,
        ownSuspended: 61,
        totalSuspended: 61,
      },
      {
        path: '/Students/Middle School',
        ownUsers: 2410,
        totalUsers: 2410,
        ownSuspended: 38,
        totalSuspended: 38,
      },
    ],
    truncated: false,
  },
};

const suspendedEntry = {
  field: 'status',
  operator: 'is',
  values: ['suspended'],
};

/** A user answer whose OU tree holds these rows. */
function userOrgAnswer(rows, truncated = false) {
  return { ...userAnswer, orgUnits: { rows, truncated } };
}

/** The entries of a user link URL. */
function userEntriesOf(link) {
  assert.equal(typeof link, 'string');
  assert.match(link, /^\/users\?filters=/);
  const url = new URL(link, 'https://example.org');
  const filters = url.searchParams.get('filters');
  return userDrillThroughSchema.parse(JSON.parse(filters));
}

test('the user answer schema accepts the frame 01 answer', () => {
  const parsed = userFleetStatusSchema.parse(userAnswer);
  assert.equal(parsed.users.total, 6240);
  assert.equal(parsed.users.suspended, 112);
  assert.equal(parsed.orgUnits.rows.length, 5);
  assert.equal(
    parsed.orgUnits.rows.find((row) => row.path === '/Students').totalUsers,
    5390,
    'The ancestor adds its descendants.',
  );
  // A connection-less answer keeps every section absent.
  assert.equal(
    userFleetStatusSchema.safeParse({
      sync: null,
      readAt: userAnswer.readAt,
      users: null,
      orgUnits: null,
    }).success,
    true,
  );
});

test('the user answer schema is strict and bounds the OU rows', () => {
  assert.equal(
    userFleetStatusSchema.safeParse({ ...userAnswer, extra: true }).success,
    false,
  );
  assert.equal(
    userFleetStatusSchema.safeParse({
      ...userAnswer,
      timeZone: 'America/New_York',
    }).success,
    false,
    'The user route takes no time zone.',
  );
  assert.equal(
    userFleetStatusSchema.safeParse({ ...userAnswer, cutoffs: null }).success,
    false,
    'The user answer takes no cutoffs.',
  );
  assert.equal(
    userFleetStatusSchema.safeParse({
      ...userAnswer,
      readAt: '2026-11-30',
    }).success,
    false,
    'readAt is an ISO timestamp.',
  );
  assert.equal(
    userFleetStatusSchema.safeParse({ ...userAnswer, users: { total: 6240 } })
      .success,
    false,
    'The users section holds both counts.',
  );
  assert.equal(
    userFleetStatusSchema.safeParse({
      ...userAnswer,
      orgUnits: {
        rows: Array.from({ length: 10_001 }, () => ({
          ...userAnswer.orgUnits.rows[0],
        })),
        truncated: true,
      },
    }).success,
    false,
    'The answer holds at most 10,000 rows.',
  );
  assert.equal(
    userFleetStatusSchema.safeParse({
      ...userAnswer,
      orgUnits: {
        rows: [{ ...userAnswer.orgUnits.rows[0], extra: true }],
        truncated: false,
      },
    }).success,
    false,
    'An OU row is strict.',
  );
});

test('the user drill-through schema holds user predicates, within, and the empty link', () => {
  assert.deepEqual(
    userDrillThroughSchema.parse([]),
    [],
    'An empty link clears every chip.',
  );
  assert.deepEqual(userDrillThroughSchema.parse([withinEntry('/Students')]), [
    withinEntry('/Students'),
  ]);
  const entries = [
    suspendedEntry,
    { field: 'orgUnitPath', operator: 'in', values: ['/Staff'] },
  ];
  assert.deepEqual(userDrillThroughSchema.parse(entries), entries);
  assert.equal(
    userDrillThroughSchema.safeParse(Array(21).fill(withinEntry('/Students')))
      .success,
    false,
    'A link holds at most 20 entries.',
  );
  assert.equal(
    userDrillThroughSchema.safeParse([suspendedEntry, suspendedEntry]).success,
    false,
    'Each field occurs once.',
  );
  assert.equal(
    userDrillThroughSchema.safeParse([
      { field: 'orgUnitPath', operator: 'within', path: 'Students' },
    ]).success,
    false,
    'A within path starts at the root.',
  );
});

test('each user count gives its entries in table order', () => {
  assert.deepEqual(
    userEntriesOf(
      userFleetStatusLink(userAnswer, { section: 'users', key: 'total' }),
    ),
    [],
  );
  assert.deepEqual(
    userEntriesOf(
      userFleetStatusLink(userAnswer, { section: 'users', key: 'suspended' }),
    ),
    [suspendedEntry],
  );
  assert.deepEqual(
    userEntriesOf(
      userFleetStatusLink(userAnswer, { section: 'users', key: 'active' }),
    ),
    [{ field: 'status', operator: 'is', values: ['active'] }],
  );
  assert.deepEqual(
    userEntriesOf(
      userFleetStatusLink(userAnswer, { section: 'users', key: 'archived' }),
    ),
    [{ field: 'status', operator: 'is', values: ['archived'] }],
  );
  // Admins: the active status entry, then the Admin role entry (V3-5 A chip order).
  assert.deepEqual(
    userEntriesOf(
      userFleetStatusLink(userAnswer, { section: 'users', key: 'admins' }),
    ),
    [
      { field: 'status', operator: 'is', values: ['active'] },
      { field: 'adminRole', operator: 'is', values: ['super', 'delegated'] },
    ],
  );
  assert.deepEqual(
    userEntriesOf(
      userFleetStatusLink(userAnswer, {
        section: 'users',
        key: 'adminsWithoutTwoStep',
      }),
    ),
    [
      { field: 'status', operator: 'is', values: ['active'] },
      { field: 'adminRole', operator: 'is', values: ['super', 'delegated'] },
      { field: 'twoStep', operator: 'is', values: ['not-enrolled'] },
    ],
    'The 2-step entry follows the Admins entries.',
  );
  const rootLink = userFleetStatusLink(userAnswer, {
    section: 'orgUnits',
    path: '/',
  });
  assert.deepEqual(userEntriesOf(rootLink), []);
  assert.equal(
    rootLink,
    userFleetStatusLink(userAnswer, { section: 'users', key: 'total' }),
    'The root row equals the total link.',
  );
  assert.deepEqual(
    userEntriesOf(
      userFleetStatusLink(userAnswer, { section: 'orgUnits', path: '/Staff' }),
    ),
    [withinEntry('/Staff')],
  );
  assert.deepEqual(
    userEntriesOf(
      userFleetStatusLink(userAnswer, {
        section: 'orgUnits',
        path: '/Students',
      }),
    ),
    [withinEntry('/Students')],
    'An OU row counts every status, so it carries no status entry.',
  );
  assert.deepEqual(
    userEntriesOf(
      userFleetStatusLink(userAnswer, { section: 'suspended', path: '/Staff' }),
    ),
    [
      suspendedEntry,
      { field: 'orgUnitPath', operator: 'in', values: ['/Staff'] },
    ],
    'A Suspended row names its own unit after the status entry.',
  );
});

test('the Suspended 112 link carries the single status chip', () => {
  const link = userFleetStatusLink(userAnswer, {
    section: 'users',
    key: 'suspended',
  });
  assert.equal(typeof link, 'string');
  const filters = new URL(link, 'https://example.org').searchParams.get(
    'filters',
  );
  assert.deepEqual(JSON.parse(filters), [
    { field: 'status', operator: 'is', values: ['suspended'] },
  ]);
});

test('a zero, null, or connection-less user count has no link', () => {
  const zero = {
    ...userAnswer,
    users: {
      total: 0,
      active: 0,
      suspended: 0,
      archived: 0,
      admins: 0,
      adminsWithoutTwoStep: 0,
    },
  };
  assert.equal(
    userFleetStatusLink(zero, { section: 'users', key: 'total' }),
    null,
  );
  assert.equal(
    userFleetStatusLink(zero, { section: 'users', key: 'suspended' }),
    null,
  );
  const noUsers = { ...userAnswer, users: null };
  assert.equal(
    userFleetStatusLink(noUsers, { section: 'users', key: 'total' }),
    null,
  );
  assert.equal(
    userFleetStatusLink(
      { ...userAnswer, sync: null },
      { section: 'users', key: 'total' },
    ),
    null,
    'A null sync has no link.',
  );
  assert.equal(
    userFleetStatusLink(
      { ...userAnswer, sync: null },
      { section: 'suspended', path: '/Staff' },
    ),
    null,
  );
  const zeroRows = userOrgAnswer([
    {
      path: '/',
      ownUsers: 0,
      totalUsers: 0,
      ownSuspended: 0,
      totalSuspended: 0,
    },
  ]);
  assert.equal(
    userFleetStatusLink(zeroRows, { section: 'orgUnits', path: '/' }),
    null,
    'A zero root row has no link.',
  );
  assert.equal(
    userFleetStatusLink(zeroRows, { section: 'suspended', path: '/' }),
    null,
  );
  const unsuspended = userOrgAnswer([
    {
      path: '/',
      ownUsers: 10,
      totalUsers: 10,
      ownSuspended: 0,
      totalSuspended: 0,
    },
    {
      path: '/Staff',
      ownUsers: 10,
      totalUsers: 10,
      ownSuspended: 0,
      totalSuspended: 0,
    },
  ]);
  assert.equal(
    userFleetStatusLink(unsuspended, { section: 'suspended', path: '/Staff' }),
    null,
    'A row without own suspended users has no link.',
  );
  assert.ok(
    userFleetStatusLink(unsuspended, { section: 'orgUnits', path: '/Staff' }),
    'The same OU row keeps its user link.',
  );
  assert.equal(
    userFleetStatusLink(
      { ...userAnswer, orgUnits: null },
      { section: 'orgUnits', path: '/Staff' },
    ),
    null,
  );
  assert.equal(
    userFleetStatusLink(
      { ...userAnswer, orgUnits: null },
      { section: 'suspended', path: '/Staff' },
    ),
    null,
  );
  assert.equal(
    userFleetStatusLink(userAnswer, { section: 'orgUnits', path: '/Missing' }),
    null,
  );
  assert.equal(
    userFleetStatusLink(userAnswer, { section: 'suspended', path: '/Missing' }),
    null,
  );
});

test('the user landing expands within over the answer rows', () => {
  const expanded = expandUserDrillThrough(
    [withinEntry('/Students')],
    userAnswer.orgUnits,
  );
  assert.deepEqual(expanded, [
    {
      field: 'orgUnitPath',
      operator: 'in',
      values: ['/Students', '/Students/High School', '/Students/Middle School'],
    },
  ]);
  // Every expanded predicate passes the user predicate schema.
  for (const predicate of expanded)
    assert.ok(userPredicateSchema.safeParse(predicate).success);
  assert.deepEqual(
    expandUserDrillThrough(
      [suspendedEntry, withinEntry('/Staff')],
      userAnswer.orgUnits,
    ),
    [
      suspendedEntry,
      { field: 'orgUnitPath', operator: 'in', values: ['/Staff'] },
    ],
    'Expansion keeps the entries in order.',
  );
});

test('the user landing expands the accepted root within over every row', () => {
  const rootEntry = withinEntry('/');
  assert.deepEqual(
    userDrillThroughSchema.parse([rootEntry]),
    [rootEntry],
    'The drill-through schema accepts within /.',
  );
  const allPaths = [
    '/',
    '/Staff',
    '/Students',
    '/Students/High School',
    '/Students/Middle School',
  ];
  assert.deepEqual(
    expandUserDrillThrough([rootEntry], userAnswer.orgUnits),
    [{ field: 'orgUnitPath', operator: 'in', values: allPaths }],
    'The root row holds itself and every answer row under it.',
  );
  assert.deepEqual(
    expandUserDrillThrough([suspendedEntry, rootEntry], userAnswer.orgUnits),
    [
      suspendedEntry,
      { field: 'orgUnitPath', operator: 'in', values: allPaths },
    ],
    'A status chip before the root keeps its place.',
  );
  // The generated root link stays empty: it equals the total and clears every chip.
  assert.deepEqual(
    userEntriesOf(
      userFleetStatusLink(userAnswer, { section: 'orgUnits', path: '/' }),
    ),
    [],
  );
  const truncated = userOrgAnswer(
    [
      {
        path: '/',
        ownUsers: 0,
        totalUsers: 5,
        ownSuspended: 0,
        totalSuspended: 0,
      },
      {
        path: '/Kept',
        ownUsers: 2,
        totalUsers: 2,
        ownSuspended: 0,
        totalSuspended: 0,
      },
    ],
    true,
  );
  assert.equal(
    expandUserDrillThrough([rootEntry], truncated.orgUnits),
    null,
    'A truncated root subtree stays incomplete.',
  );
  const over = userOrgAnswer([
    {
      path: '/',
      ownUsers: 0,
      totalUsers: 1001,
      ownSuspended: 0,
      totalSuspended: 0,
    },
    ...Array.from({ length: 1001 }, (_, index) => ({
      path: `/Root/Unit ${String(index).padStart(4, '0')}`,
      ownUsers: 1,
      totalUsers: 1,
      ownSuspended: 0,
      totalSuspended: 0,
    })),
  ]);
  assert.equal(
    expandUserDrillThrough([rootEntry], over.orgUnits),
    null,
    '1,001 root rows exceed the OU chip cap.',
  );
});

test('a user within path without a row has no link and no expansion', () => {
  assert.equal(
    expandUserDrillThrough([withinEntry('/Missing')], userAnswer.orgUnits),
    null,
  );
  assert.equal(
    expandUserDrillThrough([withinEntry('/Students')], null),
    null,
    'No answer holds no path set.',
  );
  assert.deepEqual(
    expandUserDrillThrough([suspendedEntry], null),
    [suspendedEntry],
    'A link without within lands without an answer.',
  );
});

test('/Staff Room lies outside the user subtree of /Staff', () => {
  const narrow = userOrgAnswer([
    {
      path: '/',
      ownUsers: 0,
      totalUsers: 1002,
      ownSuspended: 1,
      totalSuspended: 1,
    },
    {
      path: '/Staff',
      ownUsers: 1,
      totalUsers: 1,
      ownSuspended: 1,
      totalSuspended: 1,
    },
    {
      path: '/Staff Room',
      ownUsers: 1000,
      totalUsers: 1000,
      ownSuspended: 0,
      totalSuspended: 0,
    },
    {
      path: '/Staff/Office',
      ownUsers: 1,
      totalUsers: 1,
      ownSuspended: 0,
      totalSuspended: 0,
    },
  ]);
  const link = userFleetStatusLink(narrow, {
    section: 'orgUnits',
    path: '/Staff',
  });
  assert.deepEqual(userEntriesOf(link), [withinEntry('/Staff')]);
  assert.deepEqual(
    expandUserDrillThrough(userEntriesOf(link), narrow.orgUnits),
    [
      {
        field: 'orgUnitPath',
        operator: 'in',
        values: ['/Staff', '/Staff/Office'],
      },
    ],
  );
  assert.deepEqual(
    userEntriesOf(
      userFleetStatusLink(narrow, { section: 'suspended', path: '/Staff' }),
    ),
    [
      suspendedEntry,
      { field: 'orgUnitPath', operator: 'in', values: ['/Staff'] },
    ],
    'The Suspended row link names the unit alone.',
  );
});

test('a truncated user answer refuses an incomplete subtree', () => {
  const truncated = userOrgAnswer(
    [
      {
        path: '/',
        ownUsers: 0,
        totalUsers: 5,
        ownSuspended: 0,
        totalSuspended: 0,
      },
      {
        path: '/Kept',
        ownUsers: 2,
        totalUsers: 2,
        ownSuspended: 0,
        totalSuspended: 0,
      },
      {
        path: '/Cut',
        ownUsers: 0,
        totalUsers: 3,
        ownSuspended: 0,
        totalSuspended: 0,
      },
      {
        path: '/Cut/A',
        ownUsers: 1,
        totalUsers: 1,
        ownSuspended: 0,
        totalSuspended: 0,
      },
    ],
    true,
  );
  assert.equal(
    expandUserDrillThrough([withinEntry('/Cut')], truncated.orgUnits),
    null,
    'The own users of the subtree add up to less than its total.',
  );
  assert.equal(
    userFleetStatusLink(truncated, { section: 'orgUnits', path: '/Cut' }),
    null,
    'An incomplete subtree holds no link.',
  );
  assert.deepEqual(
    expandUserDrillThrough([withinEntry('/Kept')], truncated.orgUnits),
    [{ field: 'orgUnitPath', operator: 'in', values: ['/Kept'] }],
  );
  assert.ok(
    userFleetStatusLink(truncated, { section: 'orgUnits', path: '/Kept' }),
    'A complete subtree of a truncated answer keeps its link.',
  );
});

test('a user OU row with more than 1,000 subtree rows has no link', () => {
  const children = (count, own) =>
    Array.from({ length: count }, (_, index) => ({
      path: `/Big/Unit ${String(index).padStart(4, '0')}`,
      ownUsers: own,
      totalUsers: own,
      ownSuspended: 0,
      totalSuspended: 0,
    }));
  const atLimit = userOrgAnswer([
    {
      path: '/',
      ownUsers: 0,
      totalUsers: 1998,
      ownSuspended: 0,
      totalSuspended: 0,
    },
    {
      path: '/Big',
      ownUsers: 0,
      totalUsers: 1998,
      ownSuspended: 0,
      totalSuspended: 0,
    },
    ...children(999, 2),
  ]);
  const link = userFleetStatusLink(atLimit, {
    section: 'orgUnits',
    path: '/Big',
  });
  assert.ok(link, '1,000 subtree rows stay inside the chip cap.');
  const expanded = expandUserDrillThrough(
    userEntriesOf(link),
    atLimit.orgUnits,
  );
  assert.equal(expanded[0].values.length, 1000);

  const over = userOrgAnswer([
    {
      path: '/',
      ownUsers: 0,
      totalUsers: 1000,
      ownSuspended: 0,
      totalSuspended: 0,
    },
    {
      path: '/Big',
      ownUsers: 0,
      totalUsers: 1000,
      ownSuspended: 0,
      totalSuspended: 0,
    },
    ...children(1000, 1),
  ]);
  assert.equal(
    userFleetStatusLink(over, { section: 'orgUnits', path: '/Big' }),
    null,
    '1,001 subtree rows exceed the OU chip cap (E8).',
  );
  assert.equal(
    expandUserDrillThrough([withinEntry('/Big')], over.orgUnits),
    null,
  );
});

test('each user OU row links exactly when its subtree expands', () => {
  const over = userOrgAnswer([
    {
      path: '/',
      ownUsers: 0,
      totalUsers: 1000,
      ownSuspended: 0,
      totalSuspended: 0,
    },
    {
      path: '/Big',
      ownUsers: 0,
      totalUsers: 1000,
      ownSuspended: 0,
      totalSuspended: 0,
    },
    ...Array.from({ length: 1000 }, (_, index) => ({
      path: `/Big/Unit ${String(index).padStart(4, '0')}`,
      ownUsers: 1,
      totalUsers: 1,
      ownSuspended: 0,
      totalSuspended: 0,
    })),
  ]);
  const truncated = userOrgAnswer(
    [
      {
        path: '/',
        ownUsers: 0,
        totalUsers: 5,
        ownSuspended: 0,
        totalSuspended: 0,
      },
      {
        path: '/Kept',
        ownUsers: 2,
        totalUsers: 2,
        ownSuspended: 0,
        totalSuspended: 0,
      },
      {
        path: '/Cut',
        ownUsers: 0,
        totalUsers: 3,
        ownSuspended: 0,
        totalSuspended: 0,
      },
      {
        path: '/Cut/A',
        ownUsers: 1,
        totalUsers: 1,
        ownSuspended: 0,
        totalSuspended: 0,
      },
    ],
    true,
  );
  for (const candidate of [userAnswer, over, truncated]) {
    for (const row of candidate.orgUnits.rows) {
      const link = userFleetStatusLink(candidate, {
        section: 'orgUnits',
        path: row.path,
      });
      const entries = link ? userEntriesOf(link) : [withinEntry(row.path)];
      const expanded = expandUserDrillThrough(entries, candidate.orgUnits);
      assert.equal(link === null, expanded === null, `${row.path} agrees.`);
    }
  }
});

test('the suspended unit rows list each unit with its own suspended users', () => {
  const rows = suspendedUnitRows(userAnswer);
  assert.deepEqual(rows, [
    { path: '/Staff', count: 13 },
    { path: '/Students/High School', count: 61 },
    { path: '/Students/Middle School', count: 38 },
  ]);
  assert.equal(
    rows.reduce((total, row) => total + row.count, 0),
    userAnswer.users.suspended,
  );
  assert.deepEqual(suspendedUnitRows({ ...userAnswer, orgUnits: null }), []);
  const ordered = userOrgAnswer([
    {
      path: '/',
      ownUsers: 0,
      totalUsers: 3,
      ownSuspended: 0,
      totalSuspended: 3,
    },
    {
      path: '/Students',
      ownUsers: 0,
      totalUsers: 3,
      ownSuspended: 0,
      totalSuspended: 3,
    },
    {
      path: '/Staff/Office',
      ownUsers: 2,
      totalUsers: 2,
      ownSuspended: 2,
      totalSuspended: 2,
    },
    {
      path: '/Staff',
      ownUsers: 1,
      totalUsers: 1,
      ownSuspended: 1,
      totalSuspended: 1,
    },
  ]);
  assert.deepEqual(
    suspendedUnitRows(ordered),
    [
      { path: '/Staff', count: 1 },
      { path: '/Staff/Office', count: 2 },
    ],
    'Rows follow path order, and an ancestor with no own suspended user is absent.',
  );
});
