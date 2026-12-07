/**
 * Keyboard movement of the walk.
 *
 * A step that reaches a control by Tab records what the focus holds, so an assertion names the
 * control it reached instead of counting keystrokes.
 */
import type { Page } from '@playwright/test';

/** What the focused element holds. */
export interface FocusInfo {
  tag: string;
  role: string | null;
  ariaLabel: string | null;
  text: string;
}

/** Read the focused element of the page. */
export async function focused(page: Page): Promise<FocusInfo> {
  return page.evaluate(() => {
    const element = document.activeElement;
    if (!element)
      return { tag: '', role: null, ariaLabel: null, text: '' };
    const label = element.getAttribute('aria-label');
    const text = (element.textContent ?? '').replace(/\s+/g, ' ').trim();
    return {
      tag: element.tagName.toLowerCase(),
      role: element.getAttribute('role'),
      ariaLabel: label,
      text,
    };
  });
}

/**
 * Press Tab until the focus reaches a control that matches, and answer that control.
 *
 * The loop is bounded, so a control that never takes focus fails the step instead of hanging it.
 */
export async function tabUntil(
  page: Page,
  match: (info: FocusInfo) => boolean,
  max = 400,
): Promise<FocusInfo> {
  for (let press = 0; press < max; press++) {
    await page.keyboard.press('Tab');
    const info = await focused(page);
    if (match(info)) return info;
  }
  throw new Error(`Tab did not reach the control within ${max} presses.`);
}