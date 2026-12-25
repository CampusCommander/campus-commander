import { Location } from '@angular/common';
import { Injectable, effect, inject, signal, untracked } from '@angular/core';
import { ActivatedRoute, NavigationStart, Router } from '@angular/router';

/** The state of a history entry holds the ID of the navigation that wrote it. */
const entryKey = (navigationId: number, name: string, value: string | null) =>
  JSON.stringify([navigationId, name, value]);

/**
 * Takes spent parameters out of the browser history. This service outlives the pages, because a
 * navigation can destroy a page before its history entry loses the parameter.
 */
@Injectable({ providedIn: 'root' })
class HistoryEntries {
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  /**
   * The spent parameters of the entries that the browser left before they could change.
   * Accepted limit: a reload clears this set, so browser Forward then applies such a link once more.
   */
  private readonly left = new Set<string>();

  constructor() {
    // Browser Back or Forward opens such an entry again. A navigation without the spent
    // parameters replaces that one, so no page reads them a second time.
    this.router.events.subscribe((event) => {
      if (!(event instanceof NavigationStart) || !event.restoredState) return;
      const { navigationId } = event.restoredState;
      const url = this.router.parseUrl(event.url);
      const spent = url.queryParamMap.keys.filter((name) =>
        this.left.has(
          entryKey(navigationId, name, url.queryParamMap.get(name)),
        ),
      );
      if (!spent.length) return;
      for (const name of spent) delete url.queryParams[name];
      void this.router.navigateByUrl(url, { replaceUrl: true });
    });
  }

  /** Takes the parameter out of the entry of the open page. */
  drop(name: string, value: string): void {
    const url = this.router.parseUrl(this.location.path(true));
    if (url.queryParamMap.get(name) === value) {
      delete url.queryParams[name];
      this.location.replaceState(
        this.router.serializeUrl(url),
        '',
        this.location.getState(),
      );
      return;
    }
    // Browser Back shows another entry while the page is still open. Only the shown entry can
    // change, so the entry of the page changes when the browser opens it again.
    const page = this.router.lastSuccessfulNavigation();
    if (page) this.left.add(entryKey(page.id, name, value));
  }
}

/**
 * Drops one query parameter that the page has used, so a reload, a shared link, or browser Back
 * does not apply it again. Call it in an injection context. The answer takes the spent value.
 *
 * The history entry loses the parameter at once, so the parameter is gone when the person leaves
 * the page. The router follows with a navigation. A new navigation cancels the one that runs, so
 * this one waits until no navigation runs. It never cancels a press or browser Back. When a newer
 * navigation cancels it and keeps the value, it starts again.
 */
export function spentParameter(name: string): (value: string) => void {
  const router = inject(Router);
  const route = inject(ActivatedRoute);
  const entries = inject(HistoryEntries);
  const spent = signal<string | null>(null);
  effect(() => {
    const value = spent();
    if (value === null || router.currentNavigation()) return;
    untracked(() => {
      spent.set(null);
      // The parameter is gone, or a newer link owns it.
      if (route.snapshot.queryParamMap.get(name) !== value) return;
      void router
        .navigate([], {
          relativeTo: route,
          queryParams: { [name]: null },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        })
        .then((dropped) => {
          if (!dropped) spent.update((newer) => newer ?? value);
        });
    });
  });
  return (value) => {
    entries.drop(name, value);
    spent.set(value);
  };
}
