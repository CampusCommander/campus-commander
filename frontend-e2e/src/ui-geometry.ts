import { expect, type Locator, type Page } from '@playwright/test';

/** The box of the first text of an element, without its white space and its icon glyphs. */
export function textBox(target: Locator) {
  return target.evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const text = node.textContent ?? '';
      if (
        !text.trim() ||
        node.parentElement?.closest('.material-symbols-outlined')
      )
        continue;
      const range = document.createRange();
      range.setStart(node, text.search(/\S/));
      range.setEnd(node, text.trimEnd().length);
      const { left, top, height } = range.getBoundingClientRect();
      return { left, height, center: top + height / 2 };
    }
    throw new Error('The element holds no text.');
  });
}

/** The visible space between the icon of a button and the first letter of its label. */
export async function iconGap(button: Locator) {
  const right = await button
    .locator('.material-symbols-outlined')
    .evaluate((icon) => icon.getBoundingClientRect().right);
  return (await textBox(button)).left - right;
}

/** The space under the subtitle of a page header: to the access caption, then to the page body. */
export function headerGaps(page: Page) {
  return page.evaluate(() => {
    const box = (selector: string) =>
      document.querySelector(selector)?.getBoundingClientRect();
    const subtitle = box('.page-header .subtitle');
    const caption = box('.page-header .scope-line');
    const body = box('.page-header + *');
    if (!subtitle || !body) throw new Error('The page header is missing.');
    const round = (value: number) => Math.round(value * 100) / 100;
    return {
      caption: caption ? round(caption.top - subtitle.bottom) : null,
      body: round(body.top - (caption ?? subtitle).bottom),
    };
  });
}

/**
 * How far the text of an element leaves the content box of that element, in px. Every wrapped line
 * counts, and 0 says that the whole text is inside.
 */
export function textOverflow(target: Locator) {
  return target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const range = document.createRange();
    range.selectNodeContents(element);
    const outside = [...range.getClientRects()].flatMap((line) => [
      box.left + parseFloat(style.paddingLeft) - line.left,
      line.right - (box.right - parseFloat(style.paddingRight)),
      box.top - line.top,
      line.bottom - box.bottom,
    ]);
    if (!outside.length) throw new Error('The element holds no text.');
    return Math.max(0, Math.round(Math.max(...outside)));
  });
}

/** The size of the content that a region holds outside its visible box. */
export function overflowOf(region: Locator) {
  return region.evaluate((element) => ({
    x: element.scrollWidth - element.clientWidth,
    y: element.scrollHeight - element.clientHeight,
  }));
}

/** The header row stays at the top of its region, over its own columns, while the rows scroll. */
export async function expectStickyHeader(region: Locator) {
  const offsets = await region.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    const top = element.getBoundingClientRect().top + element.clientTop;
    const [header, cell] = ['thead th', 'tbody td'].map(
      (selector) =>
        element.querySelector(selector)?.getBoundingClientRect() ??
        new DOMRect(),
    );
    return {
      scrolled: element.scrollTop > 0,
      header: Math.round(header.top - top),
      column: Math.round(header.left - cell.left),
    };
  });
  expect(offsets).toEqual({ scrolled: true, header: 0, column: 0 });
}

/**
 * A wide table on a 320 px window. Tab reaches its named region, the arrow keys bring the last
 * column into view, and the page itself does not scroll sideways.
 */
export async function expectSidewaysTable(
  page: Page,
  name: string,
  last: Locator,
  shot: (step: string) => Promise<void>,
  /** The tab stop before the region. The help control is the last stop of a list toolbar. */
  before: Locator = page.getByRole('button', { name: / help$/ }),
) {
  await page.setViewportSize({ width: 320, height: 800 });
  await expect(last).not.toBeInViewport();
  await shot('start');
  await before.focus();
  await page.keyboard.press('Tab');
  const region = page.getByRole('region', { name, exact: true });
  await expect(region).toBeFocused();
  // A press during a running scroll adds less than one step, so press until the region ends.
  await expect
    .poll(
      async () => {
        await page.keyboard.press('ArrowRight');
        return region.evaluate(
          ({ scrollWidth, clientWidth, scrollLeft }) =>
            scrollWidth - clientWidth - Math.ceil(scrollLeft),
        );
      },
      { intervals: [50] },
    )
    .toBeLessThanOrEqual(0);
  // The observer rounds a fractional row position, so a whole cell can report 0.99.
  await expect(last).toBeInViewport({ ratio: 0.95 });
  await shot('end');
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    ),
  ).toBe(0);
}
