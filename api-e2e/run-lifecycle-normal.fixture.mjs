import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { RunLifecycle } from './run-lifecycle.mjs';

// A run that finishes on its own. node:test aborts the context signal when the
// test function settles, and the lifecycle must not treat that abort as a
// limit: the process ends with the code of the test, not a forced failure.
test('fixture run finishes', { timeout: 10000 }, async (t) => {
  const lifecycle = new RunLifecycle({
    label: 'fixture-run',
    signal: t.signal,
    limitMs: 10000,
  });
  lifecycle.enter('fixture-check');
  lifecycle.bindTeardown(async (step) => {
    await step('quick teardown', async () => undefined, 1000);
  });
  lifecycle.watch();
  await delay(50);
  await lifecycle.teardown('finally');
  await lifecycle.finish();
});
