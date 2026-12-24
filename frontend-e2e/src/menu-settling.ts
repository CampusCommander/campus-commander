import { expect, type Locator } from '@playwright/test';

/**
 * Wait for a Material menu panel to reach its resting open state.
 *
 * A menu panel renders with the exit class before Angular applies the open state.
 * The exit animation can start and then be cancelled as the enter animation replaces
 * it, and a cancelled animation rejects its finished promise. Ignore superseded
 * animations and re-read the panel until no animation runs and the panel holds its
 * resting open classes.
 */
export async function settleMenu(menu: Locator): Promise<void> {
  await menu.evaluate(async (element) => {
    const deadline = performance.now() + 5000;
    for (;;) {
      const exiting = element.classList.contains(
        'mat-menu-panel-exit-animation',
      );
      const animating = element.classList.contains('mat-menu-panel-animating');
      const pending = element
        .getAnimations()
        .filter(
          (animation) =>
            animation.playState === 'running' ||
            animation.playState === 'pending',
        );
      if (!exiting && !animating && pending.length === 0) return;
      if (performance.now() > deadline) {
        throw new Error(
          `The menu panel did not settle: exit=${String(exiting)} animating=${String(animating)} pending=${pending.length}`,
        );
      }
      if (pending.length > 0) {
        await Promise.allSettled(
          pending.map((animation) => animation.finished),
        );
      } else {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
      }
    }
  });
  await expect(menu).not.toHaveClass(/mat-menu-panel-exit-animation/);
  await expect(menu).not.toHaveClass(/mat-menu-panel-animating/);
  await expect(menu).toHaveCSS('opacity', '1');
}
