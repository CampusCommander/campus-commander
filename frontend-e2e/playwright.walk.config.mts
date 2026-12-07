import { defineConfig, devices } from '@playwright/test';
import path from 'node:path';

/**
 * The Playwright configuration of the scripted review walk.
 *
 * The walk drives the running `api-e2e:client-review-mock` stack. It serves no frontend, starts
 * no server, and uses no port from 4301 upward. `CC_REVIEW_URL` names the stack, and the runner
 * (`frontend-e2e/client-review-walk.mjs`) checks it before Chromium starts.
 *
 * The main configuration keeps `testDir: './src'`, so `frontend-e2e:e2e` collects no walk step.
 */
const outputRoot = path.resolve(
  process.cwd(),
  process.env['CC_WALK_SHOTS'] ?? 'dist/client-review-walk/playwright',
);
const jsonReport =
  process.env['PLAYWRIGHT_JSON_OUTPUT_NAME'] ??
  path.join(outputRoot, 'results.json');

export default defineConfig({
  testDir: './walks',
  testMatch: '**/*.walk.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 900_000,
  expect: { timeout: 30_000 },
  reporter: [
    ['list'],
    ['json', { outputFile: jsonReport }],
  ],
  outputDir: path.join(outputRoot, 'artifacts'),
  use: {
    baseURL: process.env['CC_REVIEW_URL'],
    ignoreHTTPSErrors: true,
    timezoneId: 'America/New_York',
    locale: 'en-US',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
        ignoreHTTPSErrors: true,
        timezoneId: 'America/New_York',
        locale: 'en-US',
        baseURL: process.env['CC_REVIEW_URL'],
      },
    },
  ],
});