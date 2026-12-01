import { fleetAge } from './fleet-status-time';

const now = Date.parse('2026-11-30T14:15:00.000Z');
const before = (seconds: number) =>
  new Date(now - seconds * 1000).toISOString();

describe('fleetAge', () => {
  it('reads an absent time as Never', () => {
    expect(fleetAge(null, now)).toBe('Never');
    expect(fleetAge('not a time', now)).toBe('Never');
  });

  it('reads the first minute as Just now', () => {
    expect(fleetAge(before(10), now)).toBe('Just now');
    expect(fleetAge(before(59), now)).toBe('Just now');
  });

  it('reads minutes with a plural noun', () => {
    expect(fleetAge(before(60), now)).toBe('1 minute ago');
    expect(fleetAge(before(5 * 60), now)).toBe('5 minutes ago');
    expect(fleetAge(before(59 * 60), now)).toBe('59 minutes ago');
  });

  it('reads one hour as 1 hour ago', () => {
    expect(fleetAge(before(60 * 60), now)).toBe('1 hour ago');
  });

  it('keeps hours up to 48 hours', () => {
    expect(fleetAge(before(2 * 60 * 60), now)).toBe('2 hours ago');
    expect(fleetAge(before(26 * 60 * 60), now)).toBe('26 hours ago');
    expect(fleetAge(before(48 * 60 * 60), now)).toBe('48 hours ago');
  });

  it('reads a longer age in days', () => {
    expect(fleetAge(before(49 * 60 * 60), now)).toBe('2 days ago');
    expect(fleetAge(before(72 * 60 * 60), now)).toBe('3 days ago');
  });

  it('reads a time ahead of the clock as Just now', () => {
    expect(fleetAge(new Date(now + 60_000).toISOString(), now)).toBe(
      'Just now',
    );
  });
});
