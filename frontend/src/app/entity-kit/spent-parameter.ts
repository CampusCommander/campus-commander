import { effect, inject, signal, untracked } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';

/**
 * Drops one query parameter that the page has used, so a reload or a shared link does not
 * apply it again. Call it in an injection context. The answer takes the value that is spent.
 *
 * A new navigation cancels the one that runs. The removal therefore waits until no navigation
 * runs, so it never cancels a press or browser Back. When a newer navigation cancels the
 * removal and keeps the value, the removal starts again.
 */
export function spentParameter(name: string): (value: string) => void {
  const router = inject(Router);
  const route = inject(ActivatedRoute);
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
  return (value) => spent.set(value);
}
