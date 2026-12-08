import { setTimeout as delay } from 'node:timers/promises';

// The installer prints the pairing code on one line of its output. The run
// polls the output buffer, and the second enrollment reuses that buffer: it
// still holds the code of the cancelled enrollment. A poll that stops at the
// first code it reads therefore answers the cancelled code, and the new
// enrollment fails. The poll skips the code it has already used.
export const pairingCodePrefix = 'Private administrator pairing code: ';
// The setup step that prints the code keeps the 30 s action budget of the
// qualification flows. The poll stops at that budget, so a missing code fails
// the step instead of the 300 s limit of the test.
export const pairingCodeWaitMs = 30000;
export const pairingCodePollMs = 100;

/** Read the pairing code of one installer output line. */
export const pairingCodeOf = (line) => {
  if (!line.startsWith(pairingCodePrefix)) return undefined;
  const code = line.slice(pairingCodePrefix.length);
  return code === '' ? undefined : code;
};

/** The clock of a real run. A test injects a clock that advances on its own. */
export const systemClock = {
  now: () => Date.now(),
  sleep: (ms) => delay(ms),
};

/**
 * Wait for a pairing code that differs from the code the run has used.
 *
 * `lines()` answers the installer output printed so far. `clock.now()` and
 * `clock.sleep(ms)` drive the wait; a test injects a fake clock, so the poll
 * runs without real time. The poll returns the code, or `undefined` when the
 * bound expires. `previousCode` is the code of the cancelled enrollment, or
 * `undefined` for the first enrollment.
 */
export async function waitForPairingCode({
  lines,
  previousCode,
  clock = systemClock,
  timeoutMs = pairingCodeWaitMs,
  intervalMs = pairingCodePollMs,
}) {
  const startedAt = clock.now();
  for (;;) {
    for (const line of lines()) {
      const code = pairingCodeOf(line);
      if (code && code !== previousCode) return code;
    }
    if (clock.now() - startedAt >= timeoutMs) return undefined;
    await clock.sleep(intervalMs);
  }
}
