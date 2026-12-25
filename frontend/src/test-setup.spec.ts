import { vi } from 'vitest';

/** The time that a busy computer took from one wait: more than the limit of Vitest. */
const STANDSTILL_MS = 1_100;

it('gives vi.waitFor more time than one standstill of the computer', async () => {
  const from = performance.now();
  await vi.waitFor(() =>
    expect(performance.now() - from).toBeGreaterThan(STANDSTILL_MS),
  );
});

it('keeps the limit that a wait sets for itself', async () => {
  const from = performance.now();
  await expect(
    vi.waitFor(() => expect(true).toBe(false), { timeout: 100 }),
  ).rejects.toThrow();
  await expect(
    vi.waitFor(() => expect(true).toBe(false), 100),
  ).rejects.toThrow();
  expect(performance.now() - from).toBeGreaterThan(190);
});
