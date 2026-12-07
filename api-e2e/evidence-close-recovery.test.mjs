import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EvidenceSecurity } from './evidence-security.mjs';

// The scan failed in the runs of 2026-11-25 and 2026-12-03 with a font
// response whose header read rejected after its page closed. A font cannot
// carry a token, so that rejection must not fail the scan. Every route that
// can carry a token, and every response that completes its header read, keeps
// the check.

const closedError = () =>
  new Error('Target page, context or browser has been closed');

const closedPage = () => ({
  isClosed: () => true,
  on: () => undefined,
});

const fontResponse = ({
  page,
  url = 'https://fixture.invalid/assets/inter.woff2',
}) => {
  const request = {
    url: () => url,
    method: () => 'GET',
    frame: () => ({ page: () => page }),
    resourceType: () => 'font',
  };
  return {
    url: () => url,
    status: () => 200,
    request: () => request,
    headersArray: async () => {
      throw closedError();
    },
  };
};

/** Build a context that the scan observes, as `newContext` does. */
const observedContext = async (security) => {
  const context = new EventEmitter();
  const page = closedPage();
  await security.newContext({ newContext: async () => context }, {});
  context.emit('page', page);
  return context;
};

test('a font response whose page closed does not fail the scan', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  context.emit('response', fontResponse({ page: closedPage() }));
  await security.observePendingResponses();
  const directory = await mkdtemp(join(tmpdir(), 'cc-closed-font-'));
  try {
    const report = await security.scan(directory);
    assert.equal(report.status, 'passed');
    assert.equal(report.skippedClosedFontResponses, 1);
    assert.match(
      report.limits.join('\n'),
      /A font response whose page closed before its headers arrived is skipped/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a token response with the same closed-target rejection still fails the scan', async () => {
  const security = new EvidenceSecurity();
  const context = await observedContext(security);
  context.emit(
    'response',
    fontResponse({
      page: closedPage(),
      url: 'https://fixture.invalid/api/auth/session',
    }),
  );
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
