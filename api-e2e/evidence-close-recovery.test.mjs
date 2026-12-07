import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EvidenceSecurity } from './evidence-security.mjs';

// The scan failed in the runs of 2026-11-25 and 2026-12-03 with a font
// response whose header read rejected after its page closed. The scan skips
// that observation only when the font route fetched one response and fulfilled
// that same response to the page. A prefetched response followed by a separate
// continue would be a different request with potentially different headers.
// The capture holds every Set-Cookie value of the delivered response, so a
// browser cookie store snapshot is not needed: Chromium keeps one value for an
// overwritten cookie and no value for an immediately expired one. Every route
// that can carry a token, every open page, every non-font response, and every
// font response without a delivered capture keeps the check.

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
 * route keeps the handler, so a test can run the real font route. It models
 * both delivery paths: `fulfill` delivers the fetched response, while
 * `continue` would deliver a separately requested reply with its own headers.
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
  context.capture = async (
    request,
    { setCookie = [], secondReply = null, fulfillFails = false } = {},
  ) => {
    const result = {
      continued: false,
      fulfilled: false,
      deliveredSetCookie: null,
    };
    // A scan without the font route cannot capture anything.
    if (!handler) return result;
    const response = {
      headersArray: async () =>
        setCookie.map((value) => ({ name: 'set-cookie', value })),
    };
    await handler({
      request: () => request,
      fetch: async () => response,
      continue: async () => {
        result.continued = true;
        // The removed design sent a second request. Model the reply that
        // the browser then received, with headers of its own.
        result.deliveredSetCookie = secondReply ?? setCookie;
      },
      fulfill: async ({ response: delivered }) => {
        if (fulfillFails) throw closedError();
        assert.equal(
          delivered,
          response,
          'the font route must deliver the response it captured',
        );
        result.fulfilled = true;
        result.deliveredSetCookie = setCookie;
      },
    });
    return result;
  };
  if (!capture)
    context.capture = async () => ({
      continued: false,
      fulfilled: false,
      deliveredSetCookie: null,
    });
  return context;
};

const cookieValue = (header) =>
  header.split(';')[0].slice(header.indexOf('=') + 1);

test('a cookie-free closed font response with a complete capture does not fail the scan', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest('https://fixture.invalid/assets/inter.woff2');
  const result = await context.capture(request, { setCookie: [] });
  assert.equal(result.continued, false);
  assert.equal(result.fulfilled, true);
  context.emit('response', fontResponse({ page: closedPage(), request }));
  await security.observePendingResponses();
  const directory = await mkdtemp(join(tmpdir(), 'cc-closed-font-'));
  try {
    const report = await security.scan(directory);
    assert.equal(report.status, 'passed');
    assert.equal(report.skippedClosedFontResponses, 1);
    assert.match(
      report.limits.join('\n'),
      /skipped only after the same response was fetched and fulfilled to the page/,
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
  await context.capture(request, {
    setCookie: ['asset=font-cookie-value; Secure'],
  });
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
  await context.capture(request, {
    setCookie: [
      'theme=replaced-value; Path=/',
      'theme=replacement-value; Path=/',
    ],
  });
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
  await context.capture(request, {
    setCookie: ['theme=expired-value; Max-Age=0; Path=/'],
  });
  context.emit('response', fontResponse({ page: closedPage(), request }));
  await security.observePendingResponses();
  assert.equal((await context.cookies()).length, 0);
  assert.throws(
    () => security.assertSafe('expired-value', 'report'),
    /protected browser-cookie/,
  );
});

test('a font route fulfills the captured response instead of continuing a second reply', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest('https://fixture.invalid/assets/inter.woff2');
  // The fetched reply and the reply of a separately continued request carry
  // different cookie values. Only the delivered response's value may count.
  const result = await context.capture(request, {
    setCookie: ['proof=fetched-value; Path=/'],
    secondReply: ['proof=browser-value; Path=/'],
  });
  // The cookie of the response the page actually received is protected.
  // At the predecessor the delivered value was the separately continued
  // reply, and this assertion failed with no protection for it.
  assert.throws(
    () =>
      security.assertSafe(cookieValue(result.deliveredSetCookie[0]), 'report'),
    /protected browser-cookie/,
  );
  assert.equal(result.continued, false);
  assert.equal(result.fulfilled, true);
  assert.deepEqual(result.deliveredSetCookie, ['proof=fetched-value; Path=/']);
});

test('a closed font response refuses the scan when the captured response was not delivered', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest('https://fixture.invalid/assets/inter.woff2');
  // The fetch succeeds, but delivery fails. A header observation that then
  // reports a close must not use the undelivered prefetch as proof.
  const result = await context.capture(request, {
    setCookie: ['proof=fetched-value; Path=/'],
    fulfillFails: true,
  });
  assert.equal(result.fulfilled, false);
  context.emit('response', fontResponse({ page: closedPage(), request }));
  await assert.rejects(
    security.observePendingResponses(),
    /Browser response secret registration did not complete\./,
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
  await context.capture(request, { setCookie: [] });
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
  await context.capture(request, { setCookie: [] });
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
