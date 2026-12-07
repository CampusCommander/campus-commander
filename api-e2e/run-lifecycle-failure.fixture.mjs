import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { RunLifecycle } from './run-lifecycle.mjs';

// A run that fails early and keeps a live handle. The teardown bounds a close
// call that never settles; the handle it leaves must not hold the process.
test('fixture run fails and keeps a live handle', async (t) => {
  const held = createServer(() => undefined);
  held.listen(0, '127.0.0.1');
  await once(held, 'listening');
  const lifecycle = new RunLifecycle({
    label: 'fixture-failure',
    signal: t.signal,
    limitMs: 30000,
  });
  lifecycle.enter('fixture-failure-check');
  lifecycle.bindTeardown(async (step) => {
    await step('browser close', () => new Promise(() => undefined), 50);
    await step(
      'container removal',
      async () => process.stderr.write('fixture failure teardown continued\n'),
      50,
    );
  });
  lifecycle.watch();
  try {
    throw new Error('fixture failure: the settings field is missing');
  } catch (error) {
    lifecycle.fail();
    lifecycle.report(error.message);
    throw error;
  } finally {
    await lifecycle.teardown('finally');
    await lifecycle.finish();
  }
});
