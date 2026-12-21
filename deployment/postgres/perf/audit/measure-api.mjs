// Measure five Audit cases through the running API (api-e2e review stack) with a real
// browser timing each request. The route adds validation, the cursor codec, and JSON
// mapping, so the API p95 should stay near the SQL p95 plus a small fixed cost.
//
// Before the API cases, the script runs an immediate-body control and a delayed-body
// control through the same readPage timer. The run fails if the timer stops before the
// response body decodes.
//
// Connection: AUDIT_PERF_API_URL (for example https://127.0.0.1:29320), the URL of a
// running api-e2e client-review stack that this script's seed.sql has seeded. Optional:
// --out <path> writes the JSON result. The review administrator signs in through the
// simulated provider page.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const baseUrl = process.env.AUDIT_PERF_API_URL?.replace(/\/$/, '');
assert.ok(
  baseUrl,
  'Set AUDIT_PERF_API_URL to the review stack URL (for example https://127.0.0.1:29320).',
);
const outIndex = process.argv.indexOf('--out');
const outPath = outIndex >= 0 ? process.argv[outIndex + 1] : null;

const LIMIT = 50;
const WARMUPS = 3;
const SAMPLES = 20;
const PAGE_TARGET_MS = 500;
const DELAYED_BODY_MS = 650;
const BODY_CONTROL_TOLERANCE_MS = 25;
const ENTITY_ID_CASE = 'DEV-000002';

const now = new Date();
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
  },
  {
    id: 'user-july',
    label: `Entity type User + Date range July ${julyYear}`,
    filters: { entityType: 'user', from: julyFrom, to: julyTo },
  },
  {
    id: 'no-filter',
    label: 'No filter',
    filters: {},
  },
  {
    id: 'entity-id',
    label: `Entity ID: ${ENTITY_ID_CASE}`,
    filters: { entityType: 'device', entityId: ENTITY_ID_CASE },
  },
  {
    id: 'no-match',
    label: 'Filter that matches nothing: Entity ID NO-SUCH-DEVICE',
    filters: { entityType: 'device', entityId: 'NO-SUCH-DEVICE' },
  },
];

let browser;
let page;
let timerControlServer;
let controlBodyDelayMs = 0;

function queryString(filters, cursor) {
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    parameters.set(key, Array.isArray(value) ? value.join(',') : String(value));
  }
  if (cursor !== null) parameters.set('cursor', cursor);
  parameters.set('limit', String(LIMIT));
  return parameters.toString();
}

async function readPage(filters, cursor) {
  return page.evaluate(
    async ({ query }) => {
      const started = performance.now();
      const response = await fetch(`/api/audit/records?${query}`, {
        headers: { accept: 'application/json' },
      });
      if (!response.ok)
        throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      const body = await response.json();
      const elapsed = performance.now() - started;
      return {
        elapsed,
        rows: body.rows.length,
        matching: body.matching,
        nextCursor: body.nextCursor ?? null,
      };
    },
    { query: queryString(filters, cursor) },
  );
}

async function cursorForPage(filters, targetPage, firstPage) {
  if (targetPage === 1) return { cursor: null, pages: 1 };
  let cursor = firstPage.nextCursor;
  let pages = 1;
  while (pages < targetPage - 1 && cursor !== null) {
    const result = await readPage(filters, cursor);
    pages += 1;
    cursor = result.nextCursor;
  }
  if (cursor === null) return { cursor: null, pages };
  return { cursor, pages: targetPage };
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
  return {
    ...summarize(samples),
    rows: last.rows,
    matching: last.matching,
    nextCursor: last.nextCursor !== null,
  };
}

try {
  browser = await chromium.launch();
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  page = await context.newPage();

  // The control server flushes successful JSON headers, then delays the body for the
  // delayed request, so a timer that stops at the headers reports about 0 ms.
  const controlPayload = JSON.stringify({
    rows: [{ id: 'timer-control' }],
    matching: 1,
    nextCursor: null,
  });
  timerControlServer = createServer((request, response) => {
    if (request.url?.startsWith('/api/audit/records?')) {
      if (controlBodyDelayMs > 0) {
        response.writeHead(200, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(controlPayload),
        });
        response.flushHeaders();
        setTimeout(() => response.end(controlPayload), controlBodyDelayMs);
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(controlPayload);
      return;
    }
    if (request.url === '/') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><title>Audit timer control</title>');
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{}');
  });
  await new Promise((resolve) =>
    timerControlServer.listen(0, '127.0.0.1', resolve),
  );
  const controlBaseUrl = `http://127.0.0.1:${timerControlServer.address().port}`;
  await page.goto(`${controlBaseUrl}/`, { waitUntil: 'domcontentloaded' });

  controlBodyDelayMs = 0;
  const immediateStarted = performance.now();
  const immediateControl = await readPage({}, null);
  const immediateCallerMs = performance.now() - immediateStarted;

  controlBodyDelayMs = DELAYED_BODY_MS;
  const delayedStarted = performance.now();
  const delayedControl = await readPage({}, null);
  const delayedCallerMs = performance.now() - delayedStarted;
  controlBodyDelayMs = 0;

  const timerControlsPass =
    immediateControl.rows === 1 &&
    immediateControl.matching === 1 &&
    immediateControl.nextCursor === null &&
    delayedControl.rows === 1 &&
    delayedControl.matching === 1 &&
    delayedControl.nextCursor === null &&
    immediateControl.elapsed <= PAGE_TARGET_MS &&
    delayedControl.elapsed >= DELAYED_BODY_MS - BODY_CONTROL_TOLERANCE_MS;
  assert.ok(
    timerControlsPass,
    `Timer control failed: immediate ${immediateControl.elapsed.toFixed(2)} ms, delayed ${delayedControl.elapsed.toFixed(2)} ms after a ${DELAYED_BODY_MS} ms body delay`,
  );
  process.stderr.write(
    `timer control: immediate=${immediateControl.elapsed.toFixed(2)}ms delayed=${delayedControl.elapsed.toFixed(2)}ms (${DELAYED_BODY_MS}ms body delay)\n`,
  );

  await page.goto(`${baseUrl}/api/auth/login`, {
    waitUntil: 'domcontentloaded',
  });
  const identityButton = page.getByRole('button', {
    name: /Sign in as review administrator/i,
  });
  if ((await identityButton.count()) > 0) {
    await identityButton.click();
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(1000);
  }
  // Confirm the session works before timing anything.
  let probe;
  for (let attempt = 0; attempt < 30; attempt++) {
    probe = await page.evaluate(async () => {
      const response = await fetch('/api/audit/records?limit=1', {
        headers: { accept: 'application/json' },
      });
      return {
        status: response.status,
        body: (await response.text()).slice(0, 300),
      };
    });
    if (probe.status === 200) break;
    await page.waitForTimeout(500);
  }
  if (probe.status !== 200) {
    throw new Error(
      `Signed-in audit probe returned ${probe.status}: ${probe.body}`,
    );
  }

  const results = [];
  for (const entry of cases) {
    const first = await readPage(entry.filters, null);
    const pageOne = await measurePage(entry.filters, null);
    const pages = {
      1: {
        page: 1,
        ...pageOne,
        pass: pageOne.p95Ms <= PAGE_TARGET_MS,
      },
    };
    const reached = await cursorForPage(entry.filters, 20, first);
    if (reached.cursor === null) {
      pages['20'] = {
        page: 20,
        unavailable: true,
        matching: pageOne.matching,
        pagesAvailable: reached.pages,
        pass: null,
      };
    } else {
      const measured = await measurePage(entry.filters, reached.cursor);
      pages['20'] = {
        page: 20,
        ...measured,
        pass:
          measured.p95Ms <= PAGE_TARGET_MS &&
          measured.p95Ms <= pageOne.p95Ms * 2,
        ratioToPage1: Number((measured.p95Ms / pageOne.p95Ms).toFixed(2)),
      };
    }
    results.push({ ...entry, pages });
    process.stderr.write(
      `measured ${entry.id}: page1 p95=${pages['1'].p95Ms}ms${
        pages['20'].unavailable
          ? ` page20=n/a(${pages['20'].matching} matching)`
          : ` page20 p95=${pages['20'].p95Ms}ms`
      }\n`,
    );
  }

  const report = {
    measuredAt: now.toISOString(),
    baseUrl,
    limit: LIMIT,
    warmups: WARMUPS,
    samples: SAMPLES,
    pageTargetMs: PAGE_TARGET_MS,
    timerControls: {
      delayedBodyMs: DELAYED_BODY_MS,
      immediate: {
        collectorElapsedMs: Number(immediateControl.elapsed.toFixed(2)),
        callerCompletedMs: Number(immediateCallerMs.toFixed(2)),
        rows: immediateControl.rows,
      },
      delayed: {
        collectorElapsedMs: Number(delayedControl.elapsed.toFixed(2)),
        callerCompletedMs: Number(delayedCallerMs.toFixed(2)),
        rows: delayedControl.rows,
      },
      pass: timerControlsPass,
    },
    cases: results,
  };
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (outPath) await writeFile(outPath, text);
  process.stdout.write(text);
} finally {
  if (browser) await browser.close();
  if (timerControlServer?.listening) {
    timerControlServer.closeAllConnections();
    await new Promise((resolve) => timerControlServer.close(resolve));
  }
}
