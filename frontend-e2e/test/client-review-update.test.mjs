/**
 * Unit tests of the Update device review runner: the runtime record, the container report,
 * and the spec arguments.
 *
 * The tests reach no stack. The file system, the reachability check, the clock, and the
 * Docker listing are stubs. No Docker container and no review environment starts here.
 */
import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';

import {
  effects,
  findRunningRuntime,
  readRuntime,
  reportLeftovers,
  reviewContainers,
  runtimeFromUrl,
  specArguments,
  waitForRuntime,
} from '../client-review-update.mjs';

const production = { ...effects };

afterEach(() => {
  Object.assign(effects, production);
});

/** A file system stub whose record and modification time a test changes. */
function fakeFiles(record, mtimeMs, exists = true) {
  const state = { record, mtimeMs, exists };
  Object.assign(effects, {
    exists: () => state.exists,
    stat: async () => ({ mtimeMs: state.mtimeMs }),
    readFile: async () => JSON.stringify(state.record),
  });
  return state;
}

/** A clock stub that advances only when the wait sleeps. */
function fakeClock(start) {
  const state = { now: start };
  Object.assign(effects, {
    now: () => state.now,
    sleep: async (ms) => {
      state.now += ms;
    },
  });
  return state;
}

/** A review runtime record written by the Admin SDK mock. */
function record(url, extra = {}) {
  return { googleServices: 'admin-sdk-mock', url, ...extra };
}

test('G1: a record written before the start never answers for this run', async () => {
  const stale = record('https://127.0.0.1:4001');
  const fresh = record('https://127.0.0.1:4002');
  const state = fakeFiles(stale, 1_000);
  fakeClock(1_500);
  const checked = [];
  let sleeps = 0;
  const sleep = effects.sleep;
  Object.assign(effects, {
    reachable: async (url) => {
      checked.push(url);
      return url === fresh.url;
    },
    sleep: async (ms) => {
      await sleep(ms);
      sleeps += 1;
      if (sleeps === 1) {
        state.record = fresh;
        state.mtimeMs = 1_501;
      }
    },
  });
  const runtime = await waitForRuntime(5_000, 1_500);
  assert.equal(runtime.url, fresh.url);
  assert.equal(sleeps, 1);
  assert.deepEqual(checked, [fresh.url], 'the stale record reached the wait');
});

test('G2: a record written after the start waits for its URL to answer', async () => {
  const current = record('https://127.0.0.1:4003');
  fakeFiles(current, 2_000);
  fakeClock(1_500);
  let checks = 0;
  effects.reachable = async () => {
    checks += 1;
    return checks >= 3;
  };
  const runtime = await waitForRuntime(5_000, 1_500);
  assert.equal(runtime.url, current.url);
  assert.equal(checks, 3, 'the wait accepted the record before it answered');
});

test('G2: a record that never answers times out', async () => {
  const current = record('https://127.0.0.1:4004');
  fakeFiles(current, 2_000);
  fakeClock(1_500);
  let checks = 0;
  effects.reachable = async () => {
    checks += 1;
    return false;
  };
  await assert.rejects(
    waitForRuntime(1_000, 1_500),
    /did not report a runtime/,
  );
  assert.equal(checks, 2);
});

test('a partial record is not a runtime', async () => {
  fakeClock(0);
  Object.assign(effects, {
    exists: () => true,
    stat: async () => ({ mtimeMs: 1 }),
    readFile: async () => '{"googleServices":',
    reachable: async () => true,
  });
  await assert.rejects(waitForRuntime(1_000, 0), /did not report a runtime/);
});

test('a record of another backend is refused', async () => {
  fakeFiles({ googleServices: 'google', url: 'https://127.0.0.1:4005' }, 1_000);
  effects.reachable = async () => true;
  await assert.rejects(readRuntime(), /client-review-mock is required/);
  await assert.rejects(findRunningRuntime(), /client-review-mock is required/);
});

test('a running environment with an old record is reused when it answers', async () => {
  const current = record('https://127.0.0.1:4006');
  fakeFiles(current, 1_000);
  effects.reachable = async () => true;
  const runtime = await findRunningRuntime();
  assert.equal(runtime.url, current.url);
});

test('a record that does not answer starts a new environment', async () => {
  const current = record('https://127.0.0.1:4007');
  const state = fakeFiles(current, 1_000);
  effects.reachable = async () => false;
  assert.equal(await findRunningRuntime(), null);
  state.exists = false;
  effects.reachable = async () => true;
  assert.equal(await findRunningRuntime(), null);
});

test('CC_REVIEW_URL is used only when it answers', async () => {
  const url = 'https://127.0.0.1:4443';
  effects.reachable = async () => true;
  assert.deepEqual(await runtimeFromUrl(url), { url });
  effects.reachable = async () => false;
  await assert.rejects(runtimeFromUrl(url), /does not answer/);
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
