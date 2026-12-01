import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deviceDrillThroughSchema,
  deviceFleetStatusSchema,
  deviceFleetStatusLink,
  expandDeviceDrillThrough,
} from './fleet-status.ts';
import { devicePredicateSchema } from './devices.ts';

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
  devices: { population: 4812, deprovisioned: 37, otherStatus: 0 },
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
  assert.equal(
    deviceDrillThroughSchema.safeParse([]).success,
    false,
    'A link holds at least one entry.',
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

test('the auto-update counts have no link in FS1', () => {
  for (const key of ['expired', 'within12Months', 'later', 'noData'])
    assert.equal(
      deviceFleetStatusLink(answer, { section: 'autoUpdate', key }),
      null,
      key,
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
