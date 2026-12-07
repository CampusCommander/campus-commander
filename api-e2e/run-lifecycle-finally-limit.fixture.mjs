import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { RunLifecycle } from './run-lifecycle.mjs';

// The test body ends at once, so the finally block already awaits the
// teardown when the limit expires. The limit must end the process after the
// teardown, and a close call that never settles must not extend that wait.
// The listening server is a live handle that survives the unsuccessful close,
// so a suppressed exit guard leaves the process running and the parent test
// watchdog reports the failure.
test(
  'fixture run reaches its limit inside the finally block',
  { timeout: 500 },
  async (t) => {
    const held = createServer(() => undefined);
    held.listen(0, '127.0.0.1');
    await once(held, 'listening');
    const lifecycle = new RunLifecycle({
      label: 'fixture-finally',
      signal: t.signal,
      limitMs: 500,
    });
    lifecycle.enter('fixture-finally-check');
    lifecycle.bindTeardown(async (step) => {
      await step('browser close', () => new Promise(() => undefined), 1500);
      await step(
        'container removal',
        async () =>
          process.stderr.write('fixture finally teardown continued\n'),
        50,
      );
    });
    lifecycle.watch();
    try {
      // The body leaves its work to the teardown.
      await Promise.resolve();
    } finally {
      await lifecycle.teardown('finally');
      await lifecycle.finish();
    }
  },
);
