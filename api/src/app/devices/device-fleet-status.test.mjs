import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEVICE_FLEET_ORG_UNIT_LIMIT,
  deviceFleetCutoffs,
  deviceFleetOrgUnits,
  deviceFleetTimeZoneSchema,
} from './device-fleet-status.ts';

/** The wall clock of one instant in a zone, as the cutoff function reads it. */
function wallClock(instant, timeZone) {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const value = {};
  for (const part of format.formatToParts(new Date(instant)))
    if (part.type !== 'literal') value[part.type] = Number(part.value);
  return value;
}

function assertLocalMidnight(instant, date, timeZone = 'America/New_York') {
  const wall = wallClock(instant, timeZone);
  assert.deepEqual(
    { year: wall.year, month: wall.month, day: wall.day },
    date,
    `The cutoff ${instant} is local ${JSON.stringify(wall)}.`,
  );
  assert.equal(wall.hour, 0, `${instant} is local midnight.`);
  assert.equal(wall.minute, 0, `${instant} is on the hour.`);
  assert.equal(wall.second, 0, `${instant} is on the second.`);
}

test('the cutoffs keep local midnight across the spring daylight saving change', () => {
  // 2026-03-08 02:00 EST becomes 03:00 EDT. Three days later, every cutoff is past the change
  // except the earlier ones, which keep the standard offset.
  const cutoffs = deviceFleetCutoffs(
    new Date('2026-03-11T12:00:00.000Z'),
    'America/New_York',
  );
  assert.deepEqual(cutoffs, {
    contact7: '2026-03-04T05:00:00.000Z',
    contact28: '2026-02-11T05:00:00.000Z',
    contact90: '2025-12-11T05:00:00.000Z',
    today: '2026-03-11',
    expirationLater: '2027-03-11',
  });
  assertLocalMidnight(cutoffs.contact7, { year: 2026, month: 3, day: 4 });
  assertLocalMidnight(cutoffs.contact28, { year: 2026, month: 2, day: 11 });
  assertLocalMidnight(cutoffs.contact90, { year: 2025, month: 12, day: 11 });
});

test('the cutoffs keep local midnight across the fall daylight saving change', () => {
  // 2026-11-01 02:00 EDT becomes 01:00 EST. Three days later, the eastern offsets apply.
  const cutoffs = deviceFleetCutoffs(
    new Date('2026-11-04T12:00:00.000Z'),
    'America/New_York',
  );
  assert.deepEqual(cutoffs, {
    contact7: '2026-10-28T04:00:00.000Z',
    contact28: '2026-10-07T04:00:00.000Z',
    contact90: '2026-08-06T04:00:00.000Z',
    today: '2026-11-04',
    expirationLater: '2027-11-04',
  });
  assertLocalMidnight(cutoffs.contact7, { year: 2026, month: 10, day: 28 });
  assertLocalMidnight(cutoffs.contact28, { year: 2026, month: 10, day: 7 });
  assertLocalMidnight(cutoffs.contact90, { year: 2026, month: 8, day: 6 });
});

test('a skipped midnight resolves to the first instant of the local day', () => {
  // America/Havana moves 00:00 to 01:00 on 2026-03-08, so that day has no local midnight. The
  // day starts at the change: local 01:00, which is 05:00Z. Each request below puts its named
  // cutoff on that date.
  const cases = [
    ['2026-03-15T12:00:00.000Z', 'contact7'],
    ['2026-04-05T12:00:00.000Z', 'contact28'],
    ['2026-06-06T12:00:00.000Z', 'contact90'],
  ];
  for (const [readAt, field] of cases) {
    const cutoffs = deviceFleetCutoffs(new Date(readAt), 'America/Havana');
    assert.equal(
      cutoffs[field],
      '2026-03-08T05:00:00.000Z',
      `${field} of ${readAt}`,
    );
    const wall = wallClock(cutoffs[field], 'America/Havana');
    assert.deepEqual(
      { year: wall.year, month: wall.month, day: wall.day },
      { year: 2026, month: 3, day: 8 },
      `${field} is on March 8.`,
    );
    assert.equal(
      wall.hour,
      1,
      `${field} is the first local instant of the day.`,
    );
  }
});

test('a repeated midnight resolves to its first occurrence', () => {
  // America/Havana returns 01:00 to 00:00 on 2026-11-01, so that day starts at the first 00:00.
  const cutoffs = deviceFleetCutoffs(
    new Date('2026-11-08T12:00:00.000Z'),
    'America/Havana',
  );
  assert.equal(cutoffs.contact7, '2026-11-01T04:00:00.000Z');
  assertLocalMidnight(
    cutoffs.contact7,
    { year: 2026, month: 11, day: 1 },
    'America/Havana',
  );
});

test('a backward change at midnight starts the day at the next local midnight', () => {
  // America/Santiago returns 00:00 to 23:00 on 2026-04-05, so local midnight of that date does
  // not exist until an hour later. The forward change on 2026-09-06 skips midnight too.
  const autumn = deviceFleetCutoffs(
    new Date('2026-04-12T12:00:00.000Z'),
    'America/Santiago',
  );
  assert.equal(autumn.contact7, '2026-04-05T04:00:00.000Z');
  assertLocalMidnight(
    autumn.contact7,
    { year: 2026, month: 4, day: 5 },
    'America/Santiago',
  );
  const spring = deviceFleetCutoffs(
    new Date('2026-09-13T12:00:00.000Z'),
    'America/Santiago',
  );
  assert.equal(spring.contact7, '2026-09-06T04:00:00.000Z');
  const wall = wallClock(spring.contact7, 'America/Santiago');
  assert.deepEqual(
    { year: wall.year, month: wall.month, day: wall.day },
    { year: 2026, month: 9, day: 6 },
  );
  assert.equal(wall.hour, 1);
});

test('a cutoff date after the spring change uses the daylight offset', () => {
  // 2026-03-20 is after the change, so c7 uses EDT and the older cutoffs keep EST.
  const cutoffs = deviceFleetCutoffs(
    new Date('2026-03-20T12:00:00.000Z'),
    'America/New_York',
  );
  assert.deepEqual(cutoffs, {
    contact7: '2026-03-13T04:00:00.000Z',
    contact28: '2026-02-20T05:00:00.000Z',
    contact90: '2025-12-20T05:00:00.000Z',
    today: '2026-03-20',
    expirationLater: '2027-03-20',
  });
  assertLocalMidnight(cutoffs.contact7, { year: 2026, month: 3, day: 13 });
  assertLocalMidnight(cutoffs.contact28, { year: 2026, month: 2, day: 20 });
  assertLocalMidnight(cutoffs.contact90, { year: 2025, month: 12, day: 20 });
});

test('today is the local date, not the UTC date', () => {
  // 03:30 UTC on November 4 is 23:30 EDT on November 3.
  const cutoffs = deviceFleetCutoffs(
    new Date('2026-11-04T03:30:00.000Z'),
    'America/New_York',
  );
  assert.equal(cutoffs.today, '2026-11-03');
  assert.equal(cutoffs.expirationLater, '2027-11-03');
  assertLocalMidnight(cutoffs.contact7, { year: 2026, month: 10, day: 27 });
});

test('expirationLater is today plus twelve months, clamped to the last day', () => {
  const leap = deviceFleetCutoffs(
    new Date('2028-02-29T15:00:00.000Z'),
    'America/New_York',
  );
  assert.equal(leap.today, '2028-02-29');
  assert.equal(leap.expirationLater, '2029-02-28');
  const ordinary = deviceFleetCutoffs(
    new Date('2026-08-31T15:00:00.000Z'),
    'America/New_York',
  );
  assert.equal(ordinary.today, '2026-08-31');
  assert.equal(ordinary.expirationLater, '2027-08-31');
});

test('the zone schema takes a known zone and refuses a missing or unknown one', () => {
  for (const zone of [
    'America/New_York',
    'UTC',
    'Europe/Paris',
    'Etc/GMT+5',
    'America/Havana',
  ])
    assert.equal(deviceFleetTimeZoneSchema.safeParse(zone).success, true, zone);
  for (const zone of [undefined, null, '', 'Not/AZone', 'x'.repeat(65), 7])
    assert.equal(
      deviceFleetTimeZoneSchema.safeParse(zone).success,
      false,
      String(zone),
    );
});

test('the zone schema refuses a numeric offset', () => {
  // The pinned runtime accepts these strings as time zones, including the Unicode minus.
  // The route takes an IANA name only.
  for (const zone of [
    '+05:30',
    '-04:00',
    '\u221204:00',
    '+0530',
    '+05',
    '-04',
    '+14:00',
  ])
    assert.equal(
      deviceFleetTimeZoneSchema.safeParse(zone).success,
      false,
      zone,
    );
});

test('the tree adds each path own count to itself and to each ancestor', () => {
  const tree = deviceFleetOrgUnits([
    { path: '/Students/Kindergarten', own: 2 },
    { path: '/Students/Grade 1', own: 1 },
    { path: '/Staff', own: 2 },
    { path: '/Staff Room', own: 1 },
  ]);
  assert.equal(tree.truncated, false);
  assert.deepEqual(tree.rows, [
    { path: '/', own: 0, total: 6 },
    { path: '/Staff', own: 2, total: 2 },
    { path: '/Staff Room', own: 1, total: 1 },
    { path: '/Students', own: 0, total: 3 },
    { path: '/Students/Grade 1', own: 1, total: 1 },
    { path: '/Students/Kindergarten', own: 2, total: 2 },
  ]);
});

test('an ancestor with its own rows carries both counts', () => {
  const tree = deviceFleetOrgUnits([
    { path: '/A', own: 2 },
    { path: '/A/B', own: 3 },
    { path: '/A/B/C', own: 5 },
  ]);
  assert.deepEqual(tree.rows, [
    { path: '/', own: 0, total: 10 },
    { path: '/A', own: 2, total: 10 },
    { path: '/A/B', own: 3, total: 8 },
    { path: '/A/B/C', own: 5, total: 5 },
  ]);
});

test('the root row equals the population and a population of zero answers no rows', () => {
  const tree = deviceFleetOrgUnits([
    { path: '/Students', own: 3 },
    { path: '/Staff', own: 2 },
  ]);
  const root = tree.rows.find((row) => row.path === '/');
  assert.deepEqual(root, { path: '/', own: 0, total: 5 });
  assert.deepEqual(deviceFleetOrgUnits([]), { rows: [], truncated: false });
  assert.deepEqual(deviceFleetOrgUnits([{ path: '/Students', own: 0 }]), {
    rows: [],
    truncated: false,
  });
});

test('a full list of 10,000 rows is not truncated', () => {
  // 9,998 leaf paths plus the /Bulk ancestor and the root hold the limit exactly.
  const groups = Array.from({ length: 9_998 }, (_, index) => ({
    path: `/Bulk/P${String(index + 1).padStart(5, '0')}`,
    own: 1,
  }));
  const tree = deviceFleetOrgUnits(groups);
  assert.equal(tree.rows.length, DEVICE_FLEET_ORG_UNIT_LIMIT);
  assert.equal(tree.truncated, false);
  assert.equal(tree.rows.find((row) => row.path === '/')?.total, 9_998);
});

test('10,001 paths answer 10,000 rows, truncated, with every section total', () => {
  const groups = Array.from({ length: 10_001 }, (_, index) => ({
    path: `/Bulk/P${String(index + 1).padStart(5, '0')}`,
    own: 1,
  }));
  const tree = deviceFleetOrgUnits(groups);
  assert.equal(tree.rows.length, DEVICE_FLEET_ORG_UNIT_LIMIT);
  assert.equal(tree.truncated, true);
  // The root and the ancestor still count every row, including the one left out.
  assert.deepEqual(tree.rows[0], { path: '/', own: 0, total: 10_001 });
  assert.deepEqual(tree.rows[1], { path: '/Bulk', own: 0, total: 10_001 });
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
