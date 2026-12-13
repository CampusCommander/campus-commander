import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DestroyRef } from '@angular/core';
import type { MatTooltip } from '@angular/material/tooltip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  STALE_MARKER_SHOW_DELAY_MS,
  STALE_MARKER_TEXT,
  alignStaleShimmerPhase,
  bindStaleCellTooltip,
  isStaleRow,
  staleMarkerLabel,
} from './stale-marker';

function repoRoot(relative: string): string {
  // The Nx test run starts at the workspace root. Walk up to the marked root for another caller.
  let directory = process.cwd();
  for (let step = 0; step < 6; step++) {
    if (existsSync(join(directory, 'nx.json')))
      return join(directory, relative);
    directory = dirname(directory);
  }
  return join(process.cwd(), relative);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the stale marker', () => {
  it('holds the approved text and delay', () => {
    expect(STALE_MARKER_TEXT).toBe('Out of date. Updating now.');
    expect(STALE_MARKER_SHOW_DELAY_MS).toBe(300);
  });

  it('names the stale state after the details action', () => {
    expect(staleMarkerLabel('Open details for FX7V9HJ3', true)).toBe(
      'Open details for FX7V9HJ3. Out of date. Updating now.',
    );
    expect(staleMarkerLabel('Open details for FX7V9HJ3', false)).toBe(
      'Open details for FX7V9HJ3',
    );
  });

  it('marks a stale data row and no group row', () => {
    expect(isStaleRow({ data: { stale: true }, node: { group: false } })).toBe(
      true,
    );
    expect(isStaleRow({ data: { stale: false }, node: { group: false } })).toBe(
      false,
    );
    expect(isStaleRow({ data: { stale: true }, node: { group: true } })).toBe(
      false,
    );
    expect(isStaleRow({ data: null, node: { group: false } })).toBe(false);
  });

  it('shows the cell tooltip on focus and hides it again', () => {
    const cell = document.createElement('div');
    const tooltip = {
      show: vi.fn(),
      hide: vi.fn(),
    } as unknown as MatTooltip;
    let removed: (() => void) | null = null;
    const destroy = {
      set: (callback: () => void) => {
        removed = callback;
      },
    };
    const destroyRef = {
      onDestroy: (callback: () => void) => destroy.set(callback),
    } as unknown as DestroyRef;
    bindStaleCellTooltip({ cell, tooltip, destroyRef });
    cell.dispatchEvent(new Event('focusin'));
    expect(tooltip.show).toHaveBeenCalledTimes(1);
    cell.dispatchEvent(new Event('focusout'));
    expect(tooltip.hide).toHaveBeenCalledTimes(1);
    const teardown = removed as (() => void) | null;
    teardown?.();
    cell.dispatchEvent(new Event('focusin'));
    expect(tooltip.show).toHaveBeenCalledTimes(1);
  });

  it('aligns the shimmer phase to one shared timeline', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T12:00:01.250Z'));
    const cell = document.createElement('div');
    alignStaleShimmerPhase(cell);
    const phase = cell.style.getPropertyValue('--cc-stale-phase');
    expect(phase).toMatch(/^\d+(\.\d+)?ms$/);
    expect(Number.parseFloat(phase)).toBeLessThan(3200);
  });

  it('stops the shimmer after every shimmer rule under reduced motion', () => {
    const css = readFileSync(
      repoRoot('frontend/src/theme/stale-marker.css'),
      'utf8',
    );
    const motion = css.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(motion).toBeGreaterThan(-1);
    expect(motion).toBeGreaterThan(css.indexOf('@keyframes cc-stale-shimmer'));
    expect(motion).toBeGreaterThan(css.lastIndexOf('animation: cc-stale'));
    expect(css.slice(motion)).toContain('animation: none');
    expect(css.slice(motion)).toContain('background-image: none');
  });
});
