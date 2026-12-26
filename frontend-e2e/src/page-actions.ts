import { expect, type Locator, type Page } from '@playwright/test';
import { liveStreams } from './live-streams';

/** One signed-in person of a session fixture. */
export interface Person {
  id: string;
  displayName: string;
}

/**
 * Wait until no transition runs. The reduced-motion rule of `styles.scss` gives each change a
 * transition of 0.01 ms, so a new width or color is in place one frame later.
 */
export const settle = (page: Page) =>
  page.waitForFunction(
    () =>
      !document
        .getAnimations()
        .some((animation) => animation instanceof CSSTransition),
  );

/** The app reads the session again, as after a change of the access or of the person. */
export async function readSession(page: Page): Promise<void> {
  const streams = liveStreams(page);
  await streams.waitForOpen('/api/events');
  const opened = await streams.constructedCount('/api/events');
  await streams.send('/api/events', 'access-changed', {
    type: 'access-changed',
  });
  // The app opens its stream again after it holds the new session.
  await expect
    .poll(() => streams.constructedCount('/api/events'))
    .toBeGreaterThan(opened);
}

/** Another person takes this tab over. No page loads again. `fixture` answers the session. */
export async function takeOver(
  page: Page,
  fixture: { person?: Person },
  person: Person,
): Promise<void> {
  fixture.person = person;
  await readSession(page);
  await expect(
    page.getByRole('button', { name: person.displayName, exact: true }),
  ).toBeVisible();
}

/** Click twice as a hand does: `next` is on screen when the second click arrives. */
export async function clickTwice(
  page: Page,
  target: Locator,
  next: () => Promise<unknown>,
): Promise<void> {
  // A raw click does not wait for the button, and a typed word enables it one render later.
  await expect(target).toBeEnabled();
  const box = (await target.boundingBox())!;
  await page.mouse.click(box.x + box.width - 12, box.y + box.height / 2);
  await next();
  await settle(page);
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  // A wrong close is on screen after the next render.
  await page.evaluate(
    () =>
      new Promise((drawn) => requestAnimationFrame(() => setTimeout(drawn))),
  );
}
