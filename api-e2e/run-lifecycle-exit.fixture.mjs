import test from 'node:test';
import { RunLifecycle } from './run-lifecycle.mjs';

// A run whose test function never settles. The node:test limit aborts the
// context signal; the lifecycle must run its teardown and end the process.
test('fixture run never settles', { timeout: 500 }, async (t) => {
  const lifecycle = new RunLifecycle({
    label: 'fixture-run',
    signal: t.signal,
    limitMs: 500,
  });
  lifecycle.enter('fixture-check');
  lifecycle.bindTeardown(async (step) => {
    await step('browser close', () => new Promise(() => undefined), 300);
    await step(
      'container removal',
      async () => process.stderr.write('fixture teardown continued\n'),
      300,
    );
  });
  lifecycle.watch();
  await new Promise(() => undefined);
});
