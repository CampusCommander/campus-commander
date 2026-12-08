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

const fontRequest = (url, page = closedPage(), method = 'GET') => ({
  url: () => url,
  method: () => method,
  headers: () => ({ accept: '*/*' }),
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
 * Build a fetched response for one redirect hop. The fake route returns it
 * from `fetch`; the final one is the response that `fulfill` must deliver.
 */
const redirectResponse = (hop) => ({
  url: () => hop.url,
  status: () => hop.status ?? 200,
  headersArray: async () => [
    ...(hop.setCookie ?? []).map((value) => ({ name: 'set-cookie', value })),
    ...(hop.location ? [{ name: 'location', value: hop.location }] : []),
    ...(hop.contentTypes ?? (hop.contentType ? [hop.contentType] : [])).map(
      (value) => ({ name: 'content-type', value }),
    ),
  ],
  text: async () => {
    if (hop.bodyFails) throw closedError();
    return hop.body ?? '';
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
      url: () => request.url(),
      status: () => 200,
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
  /**
   * Run the real font route over a redirect chain. At the fix each hop is
   * fetched with `maxRedirects: 0` and only the final response is fulfilled.
   * At the predecessor `fetch()` had no bound, so Playwright followed the
   * chain internally and returned only the final response.
   */
  context.captureRedirects = async (
    request,
    hops,
    { fulfillFails = false } = {},
  ) => {
    const result = {
      fetches: [],
      fulfilled: false,
      deliveredStatus: null,
      deliveredSameResponse: false,
      abandoned: false,
    };
    if (!handler) return result;
    let index = 0;
    let lastResponse;
    await handler({
      request: () => request,
      fetch: async (options = {}) => {
        const followedInternally = options.maxRedirects !== 0;
        const hop = followedInternally ? hops.at(-1) : hops[index];
        if (!followedInternally) index += 1;
        result.fetches.push({
          url: options.url ?? request.url(),
          maxRedirects: options.maxRedirects ?? null,
          status: hop.status ?? 200,
        });
        lastResponse = redirectResponse(hop);
        return lastResponse;
      },
      fulfill: async ({ response: delivered }) => {
        if (fulfillFails) throw closedError();
        result.fulfilled = true;
        result.deliveredStatus = delivered.status();
        result.deliveredSameResponse = delivered === lastResponse;
      },
      abort: async () => {
        result.abandoned = true;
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

test('a redirect font response protects every hop cookie before the final response is delivered', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest(
    'https://fixture.invalid/assets/entry.woff2',
    openPage(),
  );
  // The redirect response carries a cookie. Playwright would apply it while
  // following the redirect inside fetch(), where no browser response event
  // observes it. The page only sees the final response.
  const result = await context.captureRedirects(request, [
    {
      url: 'https://fixture.invalid/assets/entry.woff2',
      status: 302,
      location: '/assets/final.woff2',
      setCookie: ['redirect=redirect-example-value; Path=/'],
    },
    {
      url: 'https://fixture.invalid/assets/final.woff2',
      status: 200,
    },
  ]);
  assert.throws(
    () => security.assertSafe('redirect-example-value', 'report'),
    /protected browser-cookie/,
  );
  assert.equal(result.fulfilled, true);
  assert.equal(result.deliveredStatus, 200);
  assert.equal(result.deliveredSameResponse, true);
  assert.deepEqual(
    result.fetches.map(({ maxRedirects }) => maxRedirects),
    [0, 0],
    'each redirect hop must be fetched without internal following',
  );
  assert.deepEqual(
    result.fetches.map(({ url }) => url),
    [
      'https://fixture.invalid/assets/entry.woff2',
      'https://fixture.invalid/assets/final.woff2',
    ],
  );
});

test('a closed final font response still protects a redirect cookie', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest('https://fixture.invalid/assets/entry.woff2');
  const result = await context.captureRedirects(request, [
    {
      url: 'https://fixture.invalid/assets/entry.woff2',
      status: 302,
      location: '/assets/final.woff2',
      setCookie: ['redirect=redirect-example-value; Path=/'],
    },
    {
      url: 'https://fixture.invalid/assets/final.woff2',
      status: 200,
    },
  ]);
  assert.equal(result.fulfilled, true);
  context.emit('response', fontResponse({ page: closedPage(), request }));
  await security.observePendingResponses();
  const directory = await mkdtemp(join(tmpdir(), 'cc-redirect-font-'));
  try {
    await writeFile(
      join(directory, 'evidence.json'),
      JSON.stringify({ cookie: 'redirect-example-value' }),
    );
    await assert.rejects(
      security.scan(directory),
      /Evidence redaction failed: .*protected browser-cookie/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a redirect font response that expired a cookie protects the expiry value', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest(
    'https://fixture.invalid/assets/entry.woff2',
    openPage(),
  );
  // An immediately expired cookie leaves the browser store empty. The
  // response value still requires protection.
  const result = await context.captureRedirects(request, [
    {
      url: 'https://fixture.invalid/assets/entry.woff2',
      status: 302,
      location: '/assets/final.woff2',
      setCookie: ['redirect=redirect-expired-example; Max-Age=0; Path=/'],
    },
    {
      url: 'https://fixture.invalid/assets/final.woff2',
      status: 200,
    },
  ]);
  assert.equal(result.fulfilled, true);
  assert.equal((await context.cookies()).length, 0);
  assert.throws(
    () => security.assertSafe('redirect-expired-example', 'report'),
    /protected browser-cookie/,
  );
});

test('a cookie-free redirect font response keeps the closed-font recovery', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest('https://fixture.invalid/assets/entry.woff2');
  await context.captureRedirects(request, [
    {
      url: 'https://fixture.invalid/assets/entry.woff2',
      status: 302,
      location: '/assets/final.woff2',
    },
    {
      url: 'https://fixture.invalid/assets/final.woff2',
      status: 200,
    },
  ]);
  context.emit('response', fontResponse({ page: closedPage(), request }));
  await security.observePendingResponses();
  const directory = await mkdtemp(join(tmpdir(), 'cc-redirect-font-free-'));
  try {
    const report = await security.scan(directory);
    assert.equal(report.status, 'passed');
    assert.equal(report.skippedClosedFontResponses, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a multiple redirect font chain protects every hop cookie', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest(
    'https://fixture.invalid/assets/entry.woff2',
    openPage(),
  );
  const result = await context.captureRedirects(request, [
    {
      url: 'https://fixture.invalid/assets/entry.woff2',
      status: 302,
      location: '/assets/middle.woff2',
      setCookie: ['first=first-example-value; Path=/'],
    },
    {
      url: 'https://fixture.invalid/assets/middle.woff2',
      status: 307,
      location: '/assets/final.woff2',
      setCookie: ['second=second-example-value; Max-Age=0; Path=/'],
    },
    {
      url: 'https://fixture.invalid/assets/final.woff2',
      status: 200,
      setCookie: ['third=third-example-value; Path=/'],
    },
  ]);
  for (const value of [
    'first-example-value',
    'second-example-value',
    'third-example-value',
  ])
    assert.throws(
      () => security.assertSafe(value, 'report'),
      /protected browser-cookie/,
    );
  assert.equal(result.deliveredStatus, 200);
  assert.deepEqual(
    result.fetches.map(({ maxRedirects }) => maxRedirects),
    [0, 0, 0],
  );
});

test('a font redirect to the session token route protects its response body', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest(
    'https://fixture.invalid/assets/entry.woff2',
    openPage(),
  );
  // The browser names this request by the font URL. The final response is the
  // session route, so the token-body rule must follow the fetched final URL.
  const result = await context.captureRedirects(request, [
    {
      url: 'https://fixture.invalid/assets/entry.woff2',
      status: 307,
      location: '/api/auth/session',
    },
    {
      url: 'https://fixture.invalid/api/auth/session',
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({ csrfToken: 'session-redirect-example' }),
    },
  ]);
  assert.equal(result.fulfilled, true);
  assert.equal(result.deliveredStatus, 200);
  assert.throws(
    () => security.assertSafe('session-redirect-example', 'report'),
    /protected response-secret/,
  );
});

test('a font redirect to the pair token route protects its response body', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest(
    'https://fixture.invalid/assets/entry.woff2',
    openPage(),
  );
  const result = await context.captureRedirects(request, [
    {
      url: 'https://fixture.invalid/assets/entry.woff2',
      status: 307,
      location: '/pair',
    },
    {
      url: 'https://fixture.invalid/pair',
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ csrfToken: 'pair-redirect-example' }),
    },
  ]);
  assert.equal(result.fulfilled, true);
  assert.throws(
    () => security.assertSafe('pair-redirect-example', 'report'),
    /protected response-secret/,
  );
});

test('a font redirect to the invitation token route protects its response body', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest(
    'https://fixture.invalid/assets/entry.woff2',
    openPage(),
    'POST',
  );
  // A 307 keeps the POST method. The invitation route requires both the 201
  // status and the POST method, as the direct request rule does.
  const result = await context.captureRedirects(request, [
    {
      url: 'https://fixture.invalid/assets/entry.woff2',
      status: 307,
      location: '/api/auth/invitations',
    },
    {
      url: 'https://fixture.invalid/api/auth/invitations',
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({ token: 'invitation-redirect-example' }),
    },
  ]);
  assert.equal(result.fulfilled, true);
  assert.equal(result.deliveredStatus, 201);
  assert.deepEqual(result.fetches, [
    {
      url: 'https://fixture.invalid/assets/entry.woff2',
      maxRedirects: 0,
      status: 307,
    },
    {
      url: 'https://fixture.invalid/api/auth/invitations',
      maxRedirects: 0,
      status: 201,
    },
  ]);
  assert.throws(
    () => security.assertSafe('invitation-redirect-example', 'report'),
    /protected response-secret/,
  );
});

test('a font redirect to the session token route combines repeated Content-Type fields', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest(
    'https://fixture.invalid/assets/entry.woff2',
    openPage(),
  );
  // Chromium joins repeated Content-Type fields with ", ". The browser path
  // reads that combined value, so a text/plain first field must not hide a
  // second JSON field from the token-body rule on the font route.
  const result = await context.captureRedirects(request, [
    {
      url: 'https://fixture.invalid/assets/entry.woff2',
      status: 307,
      location: '/api/auth/session',
    },
    {
      url: 'https://fixture.invalid/api/auth/session',
      status: 200,
      contentTypes: ['text/plain', 'application/json; charset=utf-8'],
      body: JSON.stringify({
        csrfToken: 'session-combined-header-example',
      }),
    },
  ]);
  assert.equal(result.fulfilled, true);
  assert.throws(
    () => security.assertSafe('session-combined-header-example', 'report'),
    /protected response-secret/,
  );
});

test('a font redirect to the pair token route combines repeated Content-Type fields', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest(
    'https://fixture.invalid/assets/entry.woff2',
    openPage(),
  );
  const result = await context.captureRedirects(request, [
    {
      url: 'https://fixture.invalid/assets/entry.woff2',
      status: 307,
      location: '/pair',
    },
    {
      url: 'https://fixture.invalid/pair',
      status: 200,
      contentTypes: ['text/plain', 'application/json'],
      body: JSON.stringify({ csrfToken: 'pair-combined-header-example' }),
    },
  ]);
  assert.equal(result.fulfilled, true);
  assert.throws(
    () => security.assertSafe('pair-combined-header-example', 'report'),
    /protected response-secret/,
  );
});

test('a font redirect to the invitation token route combines repeated Content-Type fields', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest(
    'https://fixture.invalid/assets/entry.woff2',
    openPage(),
    'POST',
  );
  const result = await context.captureRedirects(request, [
    {
      url: 'https://fixture.invalid/assets/entry.woff2',
      status: 307,
      location: '/api/auth/invitations',
    },
    {
      url: 'https://fixture.invalid/api/auth/invitations',
      status: 201,
      contentTypes: ['text/plain', 'application/json'],
      body: JSON.stringify({
        token: 'invitation-combined-header-example',
      }),
    },
  ]);
  assert.equal(result.fulfilled, true);
  assert.throws(
    () => security.assertSafe('invitation-combined-header-example', 'report'),
    /protected response-secret/,
  );
});

test('a font redirect to a token route refuses the scan when its body cannot be read', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  const request = fontRequest(
    'https://fixture.invalid/assets/entry.woff2',
    openPage(),
  );
  // The final route is a token route, but its body is unavailable. The scan
  // must refuse the observation instead of delivering an unchecked body.
  const result = await context.captureRedirects(request, [
    {
      url: 'https://fixture.invalid/assets/entry.woff2',
      status: 307,
      location: '/api/auth/session',
    },
    {
      url: 'https://fixture.invalid/api/auth/session',
      status: 200,
      contentType: 'application/json',
      bodyFails: true,
    },
  ]);
  assert.equal(result.fulfilled, false);
  assert.equal(result.abandoned, true);
  await assert.rejects(
    security.observePendingResponses(),
    /Browser response secret registration did not complete\./,
  );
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
