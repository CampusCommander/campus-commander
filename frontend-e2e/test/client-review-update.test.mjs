/**
 * Unit tests of the Update device review runner: the runtime record, the container report,
 * and the spec arguments.
 *
 * The tests reach no stack. The file system, the reachability check, the clock, and the
 * Docker listing are stubs. No Docker container and no review environment starts here.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  findRunningRuntime,
  readRuntime,
  reportLeftovers,
  reviewContainers,
  runtimeFromUrl,
  specArguments,
  waitForRuntime,
} from '../client-review-update.mjs';

/** A file system stub whose record and modification time a test changes. */
function fakeFiles(record, mtimeMs, exists = true) {
  const state = { record, mtimeMs, exists };
  const files = {
    exists: () => state.exists,
    stat: async () => ({ mtimeMs: state.mtimeMs }),
    readFile: async () => JSON.stringify(state.record),
  };
  return { state, files };
}

/** A clock stub that advances only when the wait sleeps. */
function fakeClock(start) {
  const state = { now: start };
  return {
    state,
    now: () => state.now,
    sleep: async (ms) => {
      state.now += ms;
    },
  };
}

/** A review runtime record written by the Admin SDK mock. */
function record(url, extra = {}) {
  return { googleServices: 'admin-sdk-mock', url, ...extra };
}

test('G1: a record written before the start never answers for this run', async () => {
  const stale = record('https://127.0.0.1:4001');
  const fresh = record('https://127.0.0.1:4002');
  const { state, files } = fakeFiles(stale, 1_000);
  const clock = fakeClock(1_500);
  const checked = [];
  let sleeps = 0;
  const runtime = await waitForRuntime(5_000, 1_500, {
    fileSystem: files,
    reachable: async (url) => {
      checked.push(url);
      return url === fresh.url;
    },
    now: clock.now,
    sleep: async (ms) => {
      await clock.sleep(ms);
      sleeps += 1;
      if (sleeps === 1) {
        state.record = fresh;
        state.mtimeMs = 1_501;
      }
    },
  });
  assert.equal(runtime.url, fresh.url);
  assert.equal(sleeps, 1);
  assert.deepEqual(checked, [fresh.url], 'the stale record reached the wait');
});

test('G2: a record written after the start waits for its URL to answer', async () => {
  const current = record('https://127.0.0.1:4003');
  const { files } = fakeFiles(current, 2_000);
  const clock = fakeClock(1_500);
  let checks = 0;
  const runtime = await waitForRuntime(5_000, 1_500, {
    fileSystem: files,
    reachable: async () => {
      checks += 1;
      return checks >= 3;
    },
    now: clock.now,
    sleep: (ms) => clock.sleep(ms),
  });
  assert.equal(runtime.url, current.url);
  assert.equal(checks, 3, 'the wait accepted the record before it answered');
});

test('G2: a record that never answers times out', async () => {
  const current = record('https://127.0.0.1:4004');
  const { files } = fakeFiles(current, 2_000);
  const clock = fakeClock(1_500);
  let checks = 0;
  await assert.rejects(
    waitForRuntime(1_000, 1_500, {
      fileSystem: files,
      reachable: async () => {
        checks += 1;
        return false;
      },
      now: clock.now,
      sleep: (ms) => clock.sleep(ms),
    }),
    /did not report a runtime/,
  );
  assert.equal(checks, 2);
});

test('a partial record is not a runtime', async () => {
  const clock = fakeClock(0);
  const files = {
    exists: () => true,
    stat: async () => ({ mtimeMs: 1 }),
    readFile: async () => '{"googleServices":',
  };
  await assert.rejects(
    waitForRuntime(1_000, 0, {
      fileSystem: files,
      reachable: async () => true,
      now: clock.now,
      sleep: (ms) => clock.sleep(ms),
    }),
    /did not report a runtime/,
  );
});

test('a record of another backend is refused', async () => {
  const { files } = fakeFiles(
    { googleServices: 'google', url: 'https://127.0.0.1:4005' },
    1_000,
  );
  await assert.rejects(
    readRuntime('runtime.json', files),
    /client-review-mock is required/,
  );
  await assert.rejects(
    findRunningRuntime({ fileSystem: files, reachable: async () => true }),
    /client-review-mock is required/,
  );
});

test('a running environment with an old record is reused when it answers', async () => {
  const current = record('https://127.0.0.1:4006');
  const { files } = fakeFiles(current, 1_000);
  const runtime = await findRunningRuntime({
    fileSystem: files,
    reachable: async () => true,
  });
  assert.equal(runtime.url, current.url);
});

test('a record that does not answer starts a new environment', async () => {
  const current = record('https://127.0.0.1:4007');
  const { state, files } = fakeFiles(current, 1_000);
  assert.equal(
    await findRunningRuntime({
      fileSystem: files,
      reachable: async () => false,
    }),
    null,
  );
  state.exists = false;
  assert.equal(
    await findRunningRuntime({
      fileSystem: files,
      reachable: async () => true,
    }),
    null,
  );
});

test('CC_REVIEW_URL is used only when it answers', async () => {
  const url = 'https://127.0.0.1:4443';
  assert.deepEqual(await runtimeFromUrl(url, async () => true), { url });
  await assert.rejects(
    runtimeFromUrl(url, async () => false),
    /does not answer/,
  );
});

test('the container listing keeps only phase-2 review names', () => {
  assert.deepEqual(reviewContainers('cc-phase2-a\nother\n cc-phase2-b \n\n'), [
    'cc-phase2-a',
    'cc-phase2-b',
  ]);
  assert.deepEqual(reviewContainers(null), []);
  assert.deepEqual(reviewContainers(''), []);
});

test('G3: a container that existed before the start never fails the run', () => {
  const messages = [];
  const code = reportLeftovers(
    0,
    ['cc-phase2-foreign'],
    ['cc-phase2-foreign'],
    (text) => messages.push(text),
  );
  assert.equal(code, 0);
  assert.deepEqual(messages, []);
});

test('G3: a container that this run created fails the run by name', () => {
  const messages = [];
  const code = reportLeftovers(
    0,
    ['cc-phase2-foreign'],
    ['cc-phase2-foreign', 'cc-phase2-own'],
    (text) => messages.push(text),
  );
  assert.equal(code, 1);
  assert.deepEqual(messages, [
    'Review containers remain: cc-phase2-own. Remove them with docker rm -f.\n',
  ]);
});

test('G3: a failed run keeps its exit code', () => {
  assert.equal(
    reportLeftovers(1, [], ['cc-phase2-own'], () => undefined),
    1,
  );
});

test('G4: the spec runs with the review configuration and the kept arguments', () => {
  assert.deepEqual(specArguments(), [
    'run',
    'frontend-e2e:e2e',
    '--skip-nx-cache',
    '--excludeTaskDependencies',
    '--args=src/device-update-u6-review.spec.ts --project=chromium --workers=1 --retries=0 --config=playwright.review.config.mts',
  ]);
});
