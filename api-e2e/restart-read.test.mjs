import assert from 'node:assert/strict';
import test from 'node:test';
import { readAfterRestart, resetReadPattern } from './restart-read.mjs';

const url = 'https://example.org/api/auth/session';

test('a read reset by the restart runs once more and reports the retry', async () => {
  const reports = [];
  let calls = 0;
  const response = { status: 200 };
  const result = await readAfterRestart(
    async (readUrl) => {
      calls += 1;
      assert.equal(readUrl, url);
      if (calls === 1) throw new Error('read ECONNRESET');
      return response;
    },
    url,
    { report: (message) => reports.push(message) },
  );
  assert.equal(result, response);
  assert.equal(calls, 2);
  assert.deepEqual(reports, [
    'The read of /api/auth/session after the API restart was reset; retrying once.',
  ]);
});

test('a socket hang up is retried once', async () => {
  let calls = 0;
  const result = await readAfterRestart(
    async () => {
      calls += 1;
      if (calls === 1) throw new Error('socket hang up');
      return 'answer';
    },
    url,
  );
  assert.equal(result, 'answer');
  assert.equal(calls, 2);
});

test('a second reset ends the read with the reset error', async () => {
  let calls = 0;
  await assert.rejects(
    readAfterRestart(
      async () => {
        calls += 1;
        throw new Error(`read ECONNRESET on attempt ${calls}`);
      },
      url,
    ),
    /read ECONNRESET on attempt 2/,
  );
  assert.equal(calls, 2);
});

test('an unrelated error is not retried', async () => {
  let calls = 0;
  await assert.rejects(
    readAfterRestart(
      async () => {
        calls += 1;
        throw new Error('403 Forbidden');
      },
      url,
    ),
    /403 Forbidden/,
  );
  assert.equal(calls, 1);
});

test('an ordinary read runs once and reports nothing', async () => {
  const reports = [];
  let calls = 0;
  const result = await readAfterRestart(
    async () => {
      calls += 1;
      return 'answer';
    },
    url,
    { report: (message) => reports.push(message) },
  );
  assert.equal(result, 'answer');
  assert.equal(calls, 1);
  assert.deepEqual(reports, []);
  assert.equal(resetReadPattern.test('read ECONNRESET'), true);
  assert.equal(resetReadPattern.test('socket hang up'), true);
  assert.equal(resetReadPattern.test('403 Forbidden'), false);
});