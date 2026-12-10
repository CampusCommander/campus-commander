/**
 * Unit tests of the review walk: the two guards, the arguments, and the report.
 *
 * The tests reach no stack. The mock helpers run the port guard before any network call, so a
 * stubbed `fetch` records no call.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  collectResults,
  exitCode,
  formatReport,
  parseArguments,
  readEnvironment,
  redactDiagnostics,
  stepRows,
  summary,
} from '../client-review-walk.mjs';
import {
  addFault,
  clearFaults,
  listFaults,
  readBackend,
  readDomain,
  readHealth,
  removeEntity,
  restoreEntity,
} from '../walks/lib/mock-control.ts';
import { displayOrder } from '../walks/lib/order.ts';
import { countInContext } from '../walks/lib/scoped-admin-count.ts';
import { observeSync } from '../walks/lib/sync-observation.ts';

/** A stubbed `fetch` that records each address it receives. */
function stubFetch(body = '[]') {
  const calls = [];
  const impl = async (address) => {
    calls.push(String(address));
    return {
      status: 200,
      text: async () => body,
    };
  };
  return { calls, impl };
}

// A shell that holds the stack variables must not hide a missing port from the guard.
const savedPort = process.env.CC_MOCK_CONTROL_PORT;
delete process.env.CC_MOCK_CONTROL_PORT;
test.after(() => {
  if (savedPort !== undefined) process.env.CC_MOCK_CONTROL_PORT = savedPort;
});

/** The helpers that send a control call, in the order of the module. */
const HELPERS = [
  ['readDomain', (options) => readDomain(options)],
  ['readHealth', (options) => readHealth(options)],
  ['readBackend', (options) => readBackend(options)],
  ['listFaults', (options) => listFaults(options)],
  [
    'addFault',
    (options) =>
      addFault(options, { kind: 'status', method: 'x', status: 500 }),
  ],
  ['clearFaults', (options) => clearFaults(options)],
  ['removeEntity', (options) => removeEntity(options, 'entity-1')],
  ['restoreEntity', (options) => restoreEntity(options)],
];

for (const [name, call] of HELPERS) {
  test(`the port guard stops ${name} with no call`, async () => {
    for (const port of [undefined, '', '  ', '12a', '0', '70000']) {
      const stub = stubFetch();
      await assert.rejects(
        () => call({ port, fetchImpl: stub.impl }),
        /CC_MOCK_CONTROL_PORT/,
        `${name} accepted the port ${String(port)}.`,
      );
      assert.equal(
        stub.calls.length,
        0,
        `${name} sent a call with the port ${String(port)}.`,
      );
    }
  });
}

test('a valid port gives the control address and nothing else', async () => {
  const stub = stubFetch(
    JSON.stringify([
      {
        customerId: 'C0123456',
        counts: { devices: 1 },
        spec: { tier: 'medium' },
      },
    ]),
  );
  await readDomain({ port: '41000', fetchImpl: stub.impl });
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0], 'http://127.0.0.1:41000/domains');
});

test('the URL guard refuses http, another host, and an empty value', () => {
  const refused = [
    'http://127.0.0.1:4000',
    'https://example.org',
    'https://10.0.0.5:4000',
    '',
  ];
  for (const url of refused) {
    const environment = readEnvironment({
      CC_REVIEW_URL: url,
      CC_MOCK_CONTROL_PORT: '41000',
      CC_MOCK_KEY_FILE: 'key.json',
      CC_MOCK_ADMIN_EMAIL: 'admin@example.org',
    });
    assert.notEqual(
      environment.errors.length,
      0,
      `The URL guard accepted ${url}.`,
    );
  }
});

test('the URL guard accepts a loopback https address', () => {
  const environment = readEnvironment({
    CC_REVIEW_URL: 'https://127.0.0.1:4443',
    CC_MOCK_CONTROL_PORT: '41000',
    CC_MOCK_KEY_FILE: 'key.json',
    CC_MOCK_ADMIN_EMAIL: 'admin@example.org',
  });
  assert.deepEqual(environment.errors, []);
  assert.equal(environment.origin, 'https://127.0.0.1:4443');
});

test('the header order follows the screen, not the DOM', () => {
  // The DOM draws Last sign-in before Admin role. The screen draws Admin role after Status.
  const cells = [
    { colId: 'status', ariaColIndex: 6, left: 500, domIndex: 0 },
    { colId: 'lastLoginTime', ariaColIndex: 8, left: 800, domIndex: 1 },
    { colId: 'adminRole', ariaColIndex: 7, left: 700, domIndex: 2 },
  ];
  assert.deepEqual(
    displayOrder(cells).map((cell) => cell.colId),
    ['status', 'adminRole', 'lastLoginTime'],
  );
});

test('the header order falls back to the left edge without an index', () => {
  const cells = [
    { colId: 'adminRole', ariaColIndex: null, left: 700, domIndex: 0 },
    { colId: 'status', ariaColIndex: null, left: 500, domIndex: 1 },
  ];
  assert.deepEqual(
    displayOrder(cells).map((cell) => cell.colId),
    ['status', 'adminRole'],
  );
});

test('the runner refuses a retry count', () => {
  assert.throws(() => parseArguments(['--retries', '2']), /retry/);
  assert.throws(() => parseArguments(['--retries=2']), /retry/);
});

test('the step rows read each result of a report', () => {
  const report = {
    suites: [
      {
        title: 'Fleet Status walk',
        specs: [
          {
            title: 'FS-01 first run',
            tests: [{ results: [{ status: 'passed', duration: 1500 }] }],
          },
          {
            title: 'FS-02 users first',
            tests: [
              {
                results: [
                  {
                    status: 'failed',
                    duration: 2500,
                    errors: [{ message: 'boom\ntrace' }],
                  },
                ],
              },
            ],
          },
          {
            title: 'FS-03 overview',
            tests: [{ results: [{ status: 'timedOut', duration: 3000 }] }],
          },
          {
            title: 'FS-04 trees',
            tests: [{ results: [{ status: 'interrupted', duration: 500 }] }],
          },
          { title: 'FS-05 links', tests: [{ results: [] }] },
        ],
        suites: [],
      },
    ],
  };
  const rows = stepRows(report);
  assert.deepEqual(
    rows.map((row) => [row.id, row.result]),
    [
      ['FS-01', 'PASS'],
      ['FS-02', 'FAIL'],
      ['FS-03', 'FAIL'],
      ['FS-04', 'FAIL'],
      ['FS-05', 'NOT RUN'],
    ],
  );
  assert.equal(rows[1].error, 'boom');
  const totals = summary(rows);
  assert.equal(totals.text, 'FAIL');
  assert.equal(totals.passed, 1);
  assert.equal(exitCode(totals), 1);
});

test('an empty selection is not a pass', () => {
  const totals = summary([]);
  assert.equal(totals.ok, false);
  assert.equal(exitCode(totals), 1);
});

test('a report of passing steps reads PASS and exits 0', () => {
  const rows = [
    {
      id: 'FS-01',
      title: 'first run',
      result: 'PASS',
      seconds: 12.5,
      shots: ['FS-01-a.png'],
    },
  ];
  const totals = summary(rows);
  assert.equal(totals.text, 'PASS');
  assert.equal(exitCode(totals), 0);
  const text = formatReport({
    rows,
    summary: totals,
    head: 'abc1234',
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:01:00.000Z',
    wallSeconds: 60,
    mock: 'admin-sdk-mock 0.0.1, tier medium',
  });
  assert.match(text, /Result: PASS/);
  assert.match(text, /FS-01/);
  assert.match(text, /FS-01-a\.png/);
});

test('the sync verdict refuses an older, equal, and missing observation', () => {
  const baseline = '2026-01-01T00:00:00.000Z';
  const older = {
    status: 'ready',
    checkedAt: '2025-12-31T23:59:59.000Z',
  };
  assert.equal(observeSync(older, baseline), 'unchanged');
  assert.equal(
    observeSync({ status: 'ready', checkedAt: baseline }, baseline),
    'unchanged',
  );
  assert.equal(observeSync({ status: 'ready' }, baseline), 'no-observation');
  assert.equal(
    observeSync({ status: 'ready', checkedAt: null }, baseline),
    'no-observation',
  );
  assert.equal(observeSync(null, baseline), 'missing');
  assert.equal(
    observeSync({ status: 'running', checkedAt: baseline }, baseline),
    'running',
  );
  assert.equal(
    observeSync(
      { status: 'ready', checkedAt: '2026-01-01T00:00:01.000Z' },
      baseline,
    ),
    'finished',
  );
  assert.equal(
    observeSync(
      { status: 'ready', checkedAt: '2026-01-01T00:00:01.000Z' },
      null,
    ),
    'finished',
  );
});

test('a result file of an earlier run does not describe this run', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'walk-stale-'));
  const file = path.join(folder, 'results.json');
  writeFileSync(
    file,
    JSON.stringify({
      suites: [
        {
          title: 'Fleet Status walk',
          specs: [
            {
              title: 'FS-01 first run',
              tests: [{ results: [{ status: 'passed', duration: 10 }] }],
            },
          ],
        },
      ],
    }),
  );
  const old = new Date('2026-01-01T00:00:00.000Z');
  utimesSync(file, old, old);
  const collected = collectResults(
    folder,
    new Date('2026-01-02T00:00:00.000Z'),
    1,
  );
  assert.deepEqual(collected.rows, []);
  assert.match(collected.note, /older than this run/);
  assert.equal(exitCode(summary(collected.rows)), 1);
});

test('a missing result file after the browser exits is a failure, not a pass', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'walk-missing-'));
  const collected = collectResults(
    folder,
    new Date('2026-01-02T00:00:00.000Z'),
    1,
  );
  assert.deepEqual(collected.rows, []);
  assert.match(collected.note, /wrote no result file/);
  const totals = summary(collected.rows);
  assert.equal(totals.text, 'FAIL');
  assert.equal(exitCode(totals), 1);
  const text = formatReport({
    folder,
    rows: collected.rows,
    note: collected.note,
    summary: totals,
    head: 'abc1234',
    startedAt: '2026-01-02T00:00:00.000Z',
    endedAt: '2026-01-02T00:00:01.000Z',
    wallSeconds: 1,
    mock: '',
    redactions: [],
  });
  assert.match(text, /Result: FAIL/);
  assert.match(text, /wrote no result file/);
});

test('a selection that matched no step is a failure with a report', () => {
  const rows = stepRows({
    suites: [{ title: 'Fleet Status walk', specs: [] }],
  });
  assert.deepEqual(rows, []);
  const totals = summary(rows);
  assert.equal(exitCode(totals), 1);
  const text = formatReport({
    folder: '/tmp/x',
    rows,
    note: '',
    summary: totals,
    head: 'abc1234',
    startedAt: '2026-01-02T00:00:00.000Z',
    endedAt: '2026-01-02T00:00:01.000Z',
    wallSeconds: 1,
    mock: '',
    grep: 'REVIEW_NO_SUCH_STEP',
    redactions: [],
  });
  assert.match(text, /Result: FAIL/);
  assert.match(text, /Steps: 0/);
});

test('the report removes the tenant values of the running stack', () => {
  const message =
    'The customer C0123456 and admin@example.org were read from 127.0.0.1.';
  const row = {
    id: 'FS-01',
    title: 'first run',
    result: 'FAIL',
    seconds: 1,
    shots: [],
    error: message,
  };
  const text = formatReport({
    folder: '/tmp/x',
    rows: [row],
    note: message,
    summary: summary([row]),
    head: 'abc1234',
    startedAt: '2026-01-02T00:00:00.000Z',
    endedAt: '2026-01-02T00:00:01.000Z',
    wallSeconds: 1,
    mock: '',
    redactions: ['C0123456'],
  });
  assert.doesNotMatch(text, /C0123456/);
  assert.doesNotMatch(text, /admin@example\.org/);
  assert.match(text, /\[tenant\]/);
  assert.match(text, /\[email\]/);
  const privatePath = path.join(path.sep, 'home', 'walk', 'x');
  assert.equal(
    redactDiagnostics(`C0123456 ${privatePath}`, ['C0123456']),
    '[tenant] [path]',
  );
  assert.equal(
    redactDiagnostics('The host example.md answered.', []),
    'The host [domain] answered.',
  );
});

test('the report-only path removes a domain from a stored result', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'walk-report-only-'));
  writeFileSync(
    path.join(folder, 'results.json'),
    JSON.stringify({
      suites: [
        {
          title: 'Users walk',
          specs: [
            {
              title: 'US-01 first run',
              tests: [
                {
                  results: [
                    {
                      status: 'failed',
                      duration: 10,
                      errors: [
                        {
                          message:
                            'The answer named the domain example.org, not the app.',
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }),
  );
  const runner = fileURLToPath(
    new URL('../client-review-walk.mjs', import.meta.url),
  );
  const run = spawnSync(process.execPath, [runner, '--report-only'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CC_REVIEW_URL: 'https://127.0.0.1:4443',
      CC_MOCK_CONTROL_PORT: '41000',
      CC_MOCK_KEY_FILE: 'key.json',
      CC_MOCK_ADMIN_EMAIL: 'admin@example.org',
      CC_WALK_SHOTS: folder,
    },
  });
  assert.equal(run.status, 1, run.stderr);
  const report = readFileSync(path.join(folder, 'REPORT.md'), 'utf8');
  assert.doesNotMatch(report, /example\.org/);
  assert.match(report, /\[domain\]/);
});

/** A browser whose context reports a close to the page, as a real browser does. */
function fakeCountBrowser(delayMs) {
  const state = { closed: false, settled: false };
  const browser = {
    async newContext() {
      return {
        async newPage() {
          return {
            async count() {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
              assert.equal(
                state.closed,
                false,
                'the context closed before the count read settled',
              );
              state.settled = true;
              return 7;
            },
          };
        },
        async close() {
          state.closed = true;
        },
      };
    },
  };
  return { browser, state };
}

test('the scoped count awaits its read before the context closes', async () => {
  // A read that returns without awaiting enters finally at once and cancels the count.
  const { browser, state } = fakeCountBrowser(20);
  const count = await countInContext(browser, (page) => page.count());
  assert.equal(count, 7);
  assert.equal(state.settled, true);
  assert.equal(state.closed, true);
});

test('the scoped count closes its context when the read fails', async () => {
  const { browser, state } = fakeCountBrowser(1);
  await assert.rejects(
    countInContext(browser, async () => {
      throw new Error('count failed');
    }),
    /count failed/,
  );
  assert.equal(state.closed, true);
});
