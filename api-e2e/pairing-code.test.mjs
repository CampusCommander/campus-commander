import assert from 'node:assert/strict';
import test from 'node:test';
import {
  pairingCodePollMs,
  pairingCodeWaitMs,
  waitForPairingCode,
} from './pairing-code.mjs';

const line = (code) => `Private administrator pairing code: ${code}`;

// A clock that advances by each sleep, so the poll runs without real time.
const fakeClock = () => {
  const clock = {
    elapsedMs: 0,
    sleeps: 0,
    now: () => clock.elapsedMs,
    sleep: async (ms) => {
      clock.sleeps += 1;
      clock.elapsedMs += ms;
    },
  };
  return clock;
};

test('the pairing poll skips the code of the cancelled enrollment', async () => {
  // The second enrollment reuses the output buffer of the first. The buffer
  // still holds the code of the cancelled enrollment, as it did in the run of
  // 2026-11-24. The poll must wait for the new code.
  const lines = [line('used-code')];
  const clock = fakeClock();
  let appended = false;
  const result = await waitForPairingCode({
    lines: () => {
      if (!appended && clock.sleeps >= 2) {
        lines.push(line('new-code'));
        appended = true;
      }
      return lines;
    },
    previousCode: 'used-code',
    clock,
  });
  assert.equal(result, 'new-code');
  assert.ok(clock.sleeps >= 2, 'the poll must skip the cancelled code');
});

test('the pairing poll stops at its bound when no new code appears', async () => {
  const clock = fakeClock();
  const result = await waitForPairingCode({
    lines: () => [line('used-code')],
    previousCode: 'used-code',
    clock,
  });
  assert.equal(result, undefined);
  assert.ok(
    clock.elapsedMs >= pairingCodeWaitMs,
    `the poll must wait ${pairingCodeWaitMs} ms; it waited ${clock.elapsedMs} ms`,
  );
  assert.ok(clock.elapsedMs < pairingCodeWaitMs + pairingCodePollMs);
});

test('the first pairing poll returns the code it finds', async () => {
  const clock = fakeClock();
  const result = await waitForPairingCode({
    lines: () => ['Starting administrator enrollment', line('first-code')],
    clock,
  });
  assert.equal(result, 'first-code');
  assert.equal(clock.sleeps, 0);
});
