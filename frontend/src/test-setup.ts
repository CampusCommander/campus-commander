import { vi } from 'vitest';

/**
 * The shared time limit of `vi.waitFor`. Its own limit is 1,000 ms, and a busy computer can
 * stop the test process for that long. The wait then gives up without another look, although
 * the state that it waits for is there.
 *
 * The limit is below the 5,000 ms of a whole test, so a failed wait still names its assertion.
 * It is not room for a delay of the app: a test drives such a delay with the fake clock.
 */
const WAIT_LIMIT_MS = 4_000;

// The spec files of one worker share `vi`, and this file runs again for each of them.
const installed = Symbol.for('campus-commander/wait-limit');
if (!Reflect.has(globalThis, installed)) {
  Reflect.set(globalThis, installed, true);
  const waitFor = vi.waitFor;
  vi.waitFor = (callback, options) =>
    waitFor(callback, {
      timeout: WAIT_LIMIT_MS,
      ...(typeof options === 'number' ? { timeout: options } : options),
    });
}
