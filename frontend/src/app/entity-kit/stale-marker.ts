import type { DestroyRef } from '@angular/core';
import type { MatTooltip } from '@angular/material/tooltip';

/**
 * STALE-01: the stale value marker of the entity grids.
 *
 * The server flags a row stale while a background sync job refreshes it. The marker
 * keeps the cached value, marks the row details cell, and states the stale state.
 */

/** The tooltip text of a stale details cell. */
export const STALE_MARKER_TEXT = 'Out of date. Updating now.';

/** The pointer shows the tooltip after this delay. */
export const STALE_MARKER_SHOW_DELAY_MS = 300;

/** Mirrors the shimmer cycle in `frontend/src/theme/stale-marker.css`. */
const SHIMMER_CYCLE_FALLBACK_MS = 3200;

/** A stale row that is not a group row carries the marker. */
export function isStaleRow<TData extends { stale?: boolean }>(params: {
  data?: TData | null;
  node?: { group?: boolean } | null;
}): boolean {
  return !!params.data && !params.node?.group && params.data.stale === true;
}

/** The details action comes first, so a stale button keeps its purpose in its name. */
export function staleMarkerLabel(base: string, stale: boolean): string {
  return stale ? `${base}. ${STALE_MARKER_TEXT}` : base;
}

/**
 * The details cell holds keyboard focus while a person moves through the grid, so the
 * cell itself shows and hides the tooltip. The tooltip host covers the whole cell.
 */
export function bindStaleCellTooltip(options: {
  cell: HTMLElement | null | undefined;
  tooltip: MatTooltip | null | undefined;
  destroyRef: DestroyRef;
}): void {
  const { cell, tooltip, destroyRef } = options;
  if (!cell || !tooltip) return;
  const show = () => tooltip.show();
  const hide = () => tooltip.hide();
  cell.addEventListener('focusin', show);
  cell.addEventListener('focusout', hide);
  destroyRef.onDestroy(() => {
    cell.removeEventListener('focusin', show);
    cell.removeEventListener('focusout', hide);
    tooltip.hide();
  });
}

/**
 * Every stale cell shares one shimmer timeline. A cell that becomes stale later starts its
 * animation later, so this moves that animation's start back to the shared timeline. The
 * bands of all stale cells then cross at the same moment.
 */
export function alignStaleShimmerPhase(
  cell: HTMLElement | null | undefined,
): void {
  if (!cell) return;
  const cycle = shimmerCycle(cell);
  const at = timelineNow();
  const phase = at % cycle;
  cell.style.setProperty('--cc-stale-phase', `${phase}ms`);
  const align = () => {
    if (typeof cell.getAnimations !== 'function') return;
    for (const animation of cell.getAnimations({ subtree: true })) {
      if (
        'animationName' in animation &&
        animation.animationName === 'cc-stale-shimmer'
      )
        animation.startTime = at - phase;
    }
  };
  if (typeof requestAnimationFrame === 'function')
    requestAnimationFrame(() => {
      // The first frame may run before the style change that starts the animation.
      align();
      requestAnimationFrame(align);
    });
  else align();
}

/** The shared animation timeline. Pseudo-element animations start on this clock. */
function timelineNow(): number {
  const current = document.timeline?.currentTime;
  return typeof current === 'number' ? current : performance.now();
}

/** The shimmer cycle that the shared stylesheet declares. */
function shimmerCycle(cell: HTMLElement): number {
  const declared = getComputedStyle(cell)
    .getPropertyValue('--cc-stale-cycle')
    .trim();
  const parsed = Number.parseFloat(declared);
  if (declared.endsWith('ms') && Number.isFinite(parsed) && parsed > 0)
    return parsed;
  return SHIMMER_CYCLE_FALLBACK_MS;
}
