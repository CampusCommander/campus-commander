import assert from 'node:assert/strict';
import test from 'node:test';
import {
  pairingCodePollMs,
  waitForPairingCode,
} from './pairing-code.mjs';

// The setup step that prints the pairing code keeps the 30 s action budget
// of the qualification flows. This test file states that budget on its own,
// so a poll that keeps the predecessor's 10 s bound fails here.
const setupBudgetMs = 30000;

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
  // The second enrollment can reuse the output buffer of the first, so the
  // buffer still holds the code of the cancelled enrollment. The poll must
  // wait for the new code. This is a defensive control: the caller clears the
  // buffer before the second enrollment, and the recorded failure of
  // 2026-11-24 was the 10 s bound, not a stale code.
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

test('the first pairing poll returns the code it finds', async () => {
  const clock = fakeClock();
  const result = await waitForPairingCode({
    lines: () => ['Starting administrator enrollment', line('first-code')],
    clock,
  });
  assert.equal(result, 'first-code');
  assert.equal(clock.sleeps, 0);
});

test('the pairing poll waits past the predecessor 10 s bound for a first code', async () => {
  // The buffer starts empty, as it does for the second enrollment at the
  // base caller. The code arrives at 12 s, after the base bound of 10 s. A
  // poll that keeps that bound returns undefined and fails this test.
  const clock = fakeClock();
  const lines = [];
  const result = await waitForPairingCode({
    lines: () => {
      if (!lines.length && clock.elapsedMs >= 12000)
        lines.push(line('slow-code'));
      return lines;
    },
    clock,
  });
  assert.equal(result, 'slow-code');
  assert.ok(clock.elapsedMs >= 12000);
});

test('the pairing poll stops at the 30 s setup budget when no code appears', async () => {
  const clock = fakeClock();
  const result = await waitForPairingCode({
    lines: () => [],
    clock,
  });
  assert.equal(result, undefined);
  assert.ok(
    clock.elapsedMs >= setupBudgetMs,
    `the poll must wait ${setupBudgetMs} ms; it waited ${clock.elapsedMs} ms`,
  );
  assert.ok(clock.elapsedMs < setupBudgetMs + pairingCodePollMs);
});