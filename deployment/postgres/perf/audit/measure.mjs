// Measure cc.read_audit_records as the application role on the seeded audit volume.
//
// Connection: AUDIT_PERF_APP_URL (for example postgresql://cc-app@127.0.0.1:5432/cc-app)
// with PGPASSWORD in the environment. Optional: --out <path> writes the JSON result.
//
// Each case runs on page 1 and on page 20. Page 20 follows nextCursor through pages 1
// to 19 once on the static data, then times the page-20 call. Every measured page warms
// for 3 calls, then takes 20 samples. p50 is the median of the 20 samples, p95 is the
// nearest-rank 19th sample, and max is the largest sample. Page 1 passes at p95 <= 300
// ms. Page 20 passes at p95 <= 300 ms and at most twice the page-1 p95.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import pg from 'pg';

const connectionString = process.env.AUDIT_PERF_APP_URL;
assert.ok(
  connectionString,
  'Set AUDIT_PERF_APP_URL to the application role connection.',
);
const outIndex = process.argv.indexOf('--out');
const outPath = outIndex >= 0 ? process.argv[outIndex + 1] : null;

const LIMIT = 50;
const WARMUPS = 3;
const SAMPLES = 20;
const PAGE_TARGET_MS = 300;
const SLOW_PLAN_MS = 100;

const uuidOf = (text) => {
  const hex = createHash('md5').update(text).digest('hex');
  const versioned = `${hex.slice(0, 12)}4${hex.slice(13, 16)}8${hex.slice(17)}`;
  return `${versioned.slice(0, 8)}-${versioned.slice(8, 12)}-${versioned.slice(12, 16)}-${versioned.slice(16, 20)}-${versioned.slice(20)}`;
};
const AUDITOR = uuidOf('cc-audit-perf-auditor');
const OWNER_ONE = uuidOf('cc-audit-perf-owner:1');
const DEVICE_HISTORY = 'DEV-000001';
const USER_HISTORY = 'USER-000001';
const ENTITY_ID_CASE = 'DEV-000002';

const iso = (date) =>
  `${date.toISOString().slice(0, 19)}.${String(date.getUTCMilliseconds()).padStart(3, '0')}000Z`;

const now = new Date();
const daysAgo = (days) => new Date(now.getTime() - days * 86400000);
const pastFridayDays = (now.getUTCDay() - 5 + 7) % 7 || 7;
const pastFriday = new Date(
  Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() - pastFridayDays,
  ),
);
const pastFridayFrom = `${pastFriday.toISOString().slice(0, 10)}T00:00:00.000000Z`;
const pastFridayTo = `${pastFriday.toISOString().slice(0, 10)}T23:59:59.999999Z`;
const julyRef = new Date(
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1),
);
let julyYear = julyRef.getUTCFullYear();
if (Date.UTC(julyYear, 6, 1) > now.getTime()) julyYear -= 1;
const julyFrom = `${julyYear}-07-01T00:00:00.000000Z`;
const julyTo = `${julyYear}-07-31T23:59:59.999999Z`;

const cases = [
  {
    id: 'device-past-friday',
    label: `Entity type Device + Date range past Friday (${pastFridayFrom.slice(0, 10)})`,
    filters: { entityType: 'device', from: pastFridayFrom, to: pastFridayTo },
    pages: [1, 20],
  },
  {
    id: 'user-july',
    label: `Entity type User + Date range July ${julyYear}`,
    filters: { entityType: 'user', from: julyFrom, to: julyTo },
    pages: [1, 20],
  },
  {
    id: 'no-filter',
    label: 'No filter',
    filters: {},
    pages: [1, 20],
  },
  {
    id: 'record-type',
    label: 'Record type: Jobs (source=jobs)',
    filters: { source: 'jobs' },
    pages: [1, 20],
  },
  {
    id: 'action-type',
    label: 'Action type (card: Job type): login-started',
    filters: { actionType: ['login-started'] },
    pages: [1, 20],
  },
  {
    id: 'entity-type',
    label: 'Entity type: Device',
    filters: { entityType: 'device' },
    pages: [1, 20],
  },
  {
    id: 'entity-id',
    label: `Entity ID: ${ENTITY_ID_CASE}`,
    filters: { entityType: 'device', entityId: ENTITY_ID_CASE },
    pages: [1, 20],
  },
  {
    id: 'job-owner',
    label: 'Job owner: Job Owner 01',
    filters: { owner: [OWNER_ONE] },
    pages: [1, 20],
  },
  {
    id: 'date-past-week',
    label: 'Date range: past week',
    filters: { from: iso(daysAgo(7)), to: iso(now) },
    pages: [1, 20],
  },
  {
    id: 'date-past-year',
    label: 'Date range: past year',
    filters: { from: iso(daysAgo(365)), to: iso(now) },
    pages: [1, 20],
  },
  {
    id: 'combo-jobs-device-month',
    label: 'Jobs + Entity type Device + Date range past month',
    filters: {
      source: 'jobs',
      entityType: 'device',
      from: iso(daysAgo(30)),
      to: iso(now),
    },
    pages: [1, 20],
  },
  {
    id: 'combo-entity-date',
    label: `Entity ID ${ENTITY_ID_CASE} + Date range past year`,
    filters: {
      entityType: 'device',
      entityId: ENTITY_ID_CASE,
      from: iso(daysAgo(365)),
      to: iso(now),
    },
    pages: [1, 20],
  },
  {
    id: 'combo-owner-action',
    label: 'Job owner + Action type login-started',
    filters: { owner: [OWNER_ONE], actionType: ['login-started'] },
    pages: [1, 20],
  },
  {
    id: 'no-match',
    label: 'Filter that matches nothing: Entity ID NO-SUCH-DEVICE',
    filters: { entityType: 'device', entityId: 'NO-SUCH-DEVICE' },
    pages: [1, 20],
  },
  {
    id: 'device-history',
    label: `Device history: ${DEVICE_HISTORY} (500 jobs)`,
    filters: { source: 'jobs', entityType: 'device', entityId: DEVICE_HISTORY },
    pages: [1, 10],
  },
  {
    id: 'user-history',
    label: `User history: ${USER_HISTORY} (500 jobs)`,
    filters: { source: 'jobs', entityType: 'user', entityId: USER_HISTORY },
    pages: [1, 10],
  },
];

const client = new pg.Client({
  connectionString,
  application_name: 'audit-perf-measure',
});
await client.connect();

async function readPage(filters, cursor) {
  const started = performance.now();
  const answer = await client.query(
    'SELECT cc.read_audit_records($1::uuid,$2::integer,$3::jsonb,$4::jsonb,$5::integer) AS result',
    [
      AUDITOR,
      1,
      JSON.stringify(filters),
      cursor === null ? null : JSON.stringify(cursor),
      LIMIT,
    ],
  );
  const elapsed = performance.now() - started;
  return { result: answer.rows[0].result, elapsed };
}

/** Walk pages 1..target-1 once and return the cursor that opens the target page. */
async function cursorForPage(filters, targetPage, firstPage) {
  if (targetPage === 1)
    return { cursor: null, pages: 1, matching: firstPage.matching };
  let cursor = firstPage.nextCursor;
  let pages = 1;
  while (pages < targetPage - 1 && cursor !== null) {
    const { result } = await readPage(filters, cursor);
    pages += 1;
    cursor = result.nextCursor;
  }
  if (cursor === null)
    return { cursor: null, pages, matching: firstPage.matching };
  return { cursor, pages: targetPage, matching: firstPage.matching };
}

function summarize(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  const lower = Math.floor((sorted.length - 1) / 2);
  const upper = Math.ceil((sorted.length - 1) / 2);
  return {
    p50Ms: Number(((sorted[lower] + sorted[upper]) / 2).toFixed(2)),
    p95Ms: Number(sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2)),
    maxMs: Number(sorted.at(-1).toFixed(2)),
    minMs: Number(sorted[0].toFixed(2)),
  };
}

async function measurePage(filters, cursor) {
  for (let warm = 0; warm < WARMUPS; warm++) await readPage(filters, cursor);
  const samples = [];
  let last;
  for (let sample = 0; sample < SAMPLES; sample++) {
    last = await readPage(filters, cursor);
    samples.push(last.elapsed);
  }
  const stats = summarize(samples);
  return {
    ...stats,
    rows: last.result.rows.length,
    matching: last.result.matching,
    nextCursor: last.result.nextCursor !== null,
  };
}

const results = [];
for (const entry of cases) {
  const pageOne = await readPage(entry.filters, null);
  const pageOneMeasured = await measurePage(entry.filters, null);
  const pages = {};
  pages['1'] = {
    page: 1,
    ...pageOneMeasured,
    pass: pageOneMeasured.p95Ms <= PAGE_TARGET_MS,
    slowPlan: pageOneMeasured.p95Ms > SLOW_PLAN_MS,
  };
  for (const targetPage of entry.pages.filter((page) => page !== 1)) {
    const reached = await cursorForPage(
      entry.filters,
      targetPage,
      pageOne.result,
    );
    if (reached.cursor === null) {
      pages[String(targetPage)] = {
        page: targetPage,
        unavailable: true,
        matching: pageOneMeasured.matching,
        pagesAvailable: reached.pages,
        pass: null,
      };
      continue;
    }
    const measured = await measurePage(entry.filters, reached.cursor);
    const ratioLimit = pageOneMeasured.p95Ms * 2;
    pages[String(targetPage)] = {
      page: targetPage,
      ...measured,
      pass: measured.p95Ms <= PAGE_TARGET_MS && measured.p95Ms <= ratioLimit,
      slowPlan: measured.p95Ms > SLOW_PLAN_MS,
      ratioToPage1: Number((measured.p95Ms / pageOneMeasured.p95Ms).toFixed(2)),
    };
  }
  results.push({ ...entry, pages });
  process.stderr.write(
    `measured ${entry.id}: page1 p95=${pages['1'].p95Ms}ms${Object.values(pages)
      .filter((page) => page.page !== 1)
      .map((page) =>
        page.unavailable
          ? ` page${page.page}=n/a(${page.matching} matching)`
          : ` page${page.page} p95=${page.p95Ms}ms`,
      )
      .join('')}\n`,
  );
}

await client.end();
const report = {
  measuredAt: now.toISOString(),
  limit: LIMIT,
  warmups: WARMUPS,
  samples: SAMPLES,
  pageTargetMs: PAGE_TARGET_MS,
  cases: results,
};
const text = `${JSON.stringify(report, null, 2)}\n`;
if (outPath) await writeFile(outPath, text);
process.stdout.write(text);
