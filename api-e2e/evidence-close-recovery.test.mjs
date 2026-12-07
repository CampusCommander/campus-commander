import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EvidenceSecurity } from './evidence-security.mjs';

// The scan failed in the runs of 2026-11-25 and 2026-12-03 with a font
// response whose header read rejected after its page closed. The scan skips
// that observation only when the font route captured that response's own
// Set-Cookie values before the page received it. A cookie-store snapshot
// cannot prove completeness: Chromium keeps one value for an overwritten
// cookie and no value for an immediately expired one. Every route that can
// carry a token, every open page, every non-font response, and every font
// response without a capture keeps the check.

const closedError = () =>
  new Error('Target page, context or browser has been closed');

const pageState = (isClosed) => ({
  isClosed: () => isClosed,
  on: () => undefined,
});

const closedPage = () => pageState(true);
const openPage = () => pageState(false);

const fontRequest = (url, page = closedPage()) => ({
  url: () => url,
  method: () => 'GET',
  frame: () => ({ page: () => page }),
  resourceType: () => 'font',
});

const fontResponse = ({
  page,
  request,
  url = 'https://fixture.invalid/assets/inter.woff2',
}) => ({
  url: () => url,
  status: () => 200,
  request: () => request ?? fontRequest(url, page),
  headersArray: async () => {
    throw closedError();
  },
});

/**
 * Build a context that the scan observes, as `newContext` does. The fake
 * route keeps the handler, so a test can record the capture that the real
 * font route records before the page receives the response.
 */
const observedContext = async (
  security,
  { cookies = async () => [], capture = true } = {},
) => {
  const context = new EventEmitter();
  context.cookies = cookies;
  let handler;
  context.route = async (pattern, next) => {
    if (pattern instanceof RegExp) handler = next;
  };
  await security.newContext({ newContext: async () => context }, {});
  context.emit('page', closedPage());
  context.capture = async (request, setCookie = []) => {
    // A scan without the font route relies on the browser cookie store, as
    // the head under review did. The capture below then changes nothing.
    if (!handler) return;
    let continued = false;
    await handler({
      request: () => request,
      fetch: async () => ({
        headersArray: async () =>
          setCookie.map((value) => ({ name: 'set-cookie', value })),
      }),
      continue: async () => {
        continued = true;
      },
      fulfill: async () => {
        throw new Error('the scan must not replace the font response');
      },
    });
    assert.equal(
      continued,
      true,
      'the font route did not continue the request',
    );
  };
  if (!capture) context.capture = async () => undefined;
  return context;
};

test('a cookie-free closed font response with a complete capture does not fail the scan', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest('https://fixture.invalid/assets/inter.woff2');
  await context.capture(request, []);
  context.emit('response', fontResponse({ page: closedPage(), request }));
  await security.observePendingResponses();
  const directory = await mkdtemp(join(tmpdir(), 'cc-closed-font-'));
  try {
    const report = await security.scan(directory);
    assert.equal(report.status, 'passed');
    assert.equal(report.skippedClosedFontResponses, 1);
    assert.match(
      report.limits.join('\n'),
      /skipped after its own Set-Cookie values were captured from the routed request/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a closed font response that retained a cookie fails the scan', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security, {
    cookies: async () => [{ name: 'asset', value: 'font-cookie-value' }],
  });
  const request = fontRequest('https://fixture.invalid/assets/inter.woff2');
  await context.capture(request, ['asset=font-cookie-value; Secure']);
  context.emit('response', fontResponse({ page: closedPage(), request }));
  await security.observePendingResponses();
  const directory = await mkdtemp(join(tmpdir(), 'cc-closed-font-cookie-'));
  try {
    await writeFile(
      join(directory, 'evidence.json'),
      JSON.stringify({ cookie: 'font-cookie-value' }),
    );
    await assert.rejects(
      security.scan(directory),
      /Evidence redaction failed: .*protected browser-cookie/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a closed font response that overwrote a cookie protects the replaced value', async () => {
  const security = new EvidenceSecurity();
  // Chromium keeps only the last value of a cookie that one response sets
  // twice. The capture holds both values, so the replaced one stays protected.
  const context = await observedContext(security, {
    cookies: async () => [{ name: 'theme', value: 'replacement-value' }],
  });
  const request = fontRequest('https://fixture.invalid/assets/inter.woff2');
  await context.capture(request, [
    'theme=replaced-value; Path=/',
    'theme=replacement-value; Path=/',
  ]);
  context.emit('response', fontResponse({ page: closedPage(), request }));
  await security.observePendingResponses();
  for (const value of ['replaced-value', 'replacement-value'])
    assert.throws(
      () => security.assertSafe(value, 'report'),
      /protected browser-cookie/,
    );
});

test('a closed font response that expired a cookie protects the expiry value', async () => {
  const security = new EvidenceSecurity();
  // An immediately expired cookie leaves the browser store empty.
  const context = await observedContext(security);
  const request = fontRequest('https://fixture.invalid/assets/inter.woff2');
  await context.capture(request, ['theme=expired-value; Max-Age=0; Path=/']);
  context.emit('response', fontResponse({ page: closedPage(), request }));
  await security.observePendingResponses();
  assert.equal((await context.cookies()).length, 0);
  assert.throws(
    () => security.assertSafe('expired-value', 'report'),
    /protected browser-cookie/,
  );
});

test('a closed font response refuses the scan when the capture did not complete', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security, { capture: false });
  const request = fontRequest('https://fixture.invalid/assets/inter.woff2');
  context.emit('response', fontResponse({ page: closedPage(), request }));
  await assert.rejects(
    security.observePendingResponses(),
    /Browser response secret registration did not complete\./,
  );
});

test('a font response on an open page with the same rejection still fails the scan', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const page = openPage();
  const request = fontRequest(
    'https://fixture.invalid/assets/inter.woff2',
    page,
  );
  await context.capture(request, []);
  context.emit('response', fontResponse({ page, request }));
  await assert.rejects(
    security.observePendingResponses(),
    /Browser response secret registration did not complete\./,
  );
});

test('a token response with the same closed-target rejection still fails the scan', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const url = 'https://fixture.invalid/api/auth/session';
  const request = fontRequest(url);
  await context.capture(request, []);
  context.emit('response', fontResponse({ page: closedPage(), request, url }));
  await assert.rejects(
    security.observePendingResponses(),
    (error) =>
      error.message ===
        'Browser response secret registration did not complete.' &&
      JSON.parse(error.observations).failures[0].route ===
        '/api/auth/session' &&
      JSON.parse(error.observations).failures[0].reason === 'target-closed',
  );
});

test('a non-font response with the same closed-target rejection still fails the scan', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = {
    url: () => 'https://fixture.invalid/assets/app.js',
    method: () => 'GET',
    frame: () => ({ page: () => closedPage() }),
    resourceType: () => 'script',
  };
  context.emit('response', {
    url: request.url,
    status: () => 200,
    request: () => request,
    headersArray: async () => {
      throw closedError();
    },
  });
  await assert.rejects(
    security.observePendingResponses(),
    /Browser response secret registration did not complete\./,
  );
});

test('a font response keeps its cookie registration when its headers arrive', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const page = closedPage();
  context.emit('response', {
    url: () => 'https://fixture.invalid/assets/inter.woff2',
    status: () => 200,
    request: () => ({
      url: () => 'https://fixture.invalid/assets/inter.woff2',
      method: () => 'GET',
      frame: () => ({ page: () => page }),
      resourceType: () => 'font',
    }),
    headersArray: async () => [
      { name: 'Set-Cookie', value: 'asset=font-cookie-value; Secure' },
    ],
  });
  await security.observePendingResponses();
  assert.throws(
    () => security.assertSafe('font-cookie-value', 'report'),
    /protected browser-cookie/,
  );
});
