/**
 * The screenshots of the walk.
 *
 * One screenshot per step, named `<step id>-<name>.png`, in `CC_WALK_SHOTS`. The folder holds no
 * repository path, so a walk writes outside the ignored `dist/` tree when the caller asks it to.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { environment } from './env';

/** The folder of one run. */
export function shotsDirectory(): string {
  return environment().shots;
}

/** The absolute path of one screenshot. */
export function screenshotPath(stepId: string, name: string): string {
  return path.join(shotsDirectory(), `${stepId}-${name}.png`);
}

/** Write one screenshot of the whole page. A failure names the file it could not write. */
export async function shot(
  page: Page,
  stepId: string,
  name: string,
  fullPage = true,
): Promise<string> {
  const file = screenshotPath(stepId, name);
  mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ path: file, fullPage });
  return file;
}
