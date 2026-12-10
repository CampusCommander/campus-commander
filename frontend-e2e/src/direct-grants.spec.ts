import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import {
  ASSET_ACTIONS,
  actionSchema,
  assetActionLabels,
  platformAccessChangeSchema,
  type Grant,
} from '@campus/application-contracts';

/**
 * S1 design 3.7, S1-Q3 option 1: the two built grant editors list no asset action (S1-Q3 option 1).
 *
 * The screens are Platform access and Platform invitations. No frame draws either screen, and
 * the owner accepted that cost when he chose S1-Q3 option 1. The capture test compares the two
 * rendered screens across a run. It writes to `DIRECT_GRANT_SHOTS`, and its default sits under
 * `dist/`.
 */
test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });

const customerId = 'C0123456';
const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const targetId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const fullSet = (): Grant[] =>
  actionSchema.options.map((action) => ({
    action,
    scope: { kind: 'platform' as const },
  }));
const spotLabels = [
  'View customer settings',
  'Manage schools',
  'View security events',
  'Manage job settings',
  'Manage platform access',
];

async function fixture(page: Page) {
  let proposed: { enabled: boolean; grants: Grant[] } | null = null;
  const principal = {
    id: targetId,
    issuer: 'https://identity.fixture.invalid',
    subject: 'administrator',
    displayName: 'Platform Admin',
    enabled: true,
    permissionVersion: 1,
    permissions: ['identity:read'],
    grants: fullSet(),
  };
  await page.route('**/api/application', (route) =>
    route.fulfill({
      json: {
        phase: 3,
        authenticationConfigured: true,
        version: 'development',
        build: 'unreleased',
      },
    }),
  );
  await page.route('**/api/auth/session', (route) =>
    route.fulfill({
      json: {
        identity: {
          id: actorId,
          displayName: 'Grant manager',
          permissionVersion: 1,
          permissions: ['identity:read'],
          preferences: { theme: 'light', navigationCollapsed: false },
          grants: fullSet(),
          assetCoverage: ASSET_ACTIONS.map((action) => ({
            action,
            coverage: 'all' as const,
          })),
        },
        csrfToken: 'a'.repeat(64),
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
      },
    }),
  );
  await page.route('**/api/auth/preferences', (route) =>
    route.fulfill({ json: {} }),
  );
  await page.route('**/api/auth/invitations', (route) => {
    if (route.request().method() === 'POST')
      return route.fulfill({
        json: {
          id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          url: 'https://review.example.org/invitation#created-token',
        },
      });
    return route.fulfill({ json: [] });
  });
  await page.route('**/api/customer', (route) =>
    route.fulfill({
      json: {
        customer: {
          customerId,
          primaryDomain: 'fixture.invalid',
          settings: { displayName: 'Fixture district' },
          revision: 1,
          lastRequestId: null,
          onboarding: {
            customerConfirmedAt: new Date().toISOString(),
            settingsConfirmedAt: null,
            lastGoogleObservationAt: new Date().toISOString(),
          },
        },
      },
    }),
  );
  await page.route('**/api/google-connection**', (route) =>
    route.fulfill({ status: 503, json: {} }),
  );
  await page.route('**/api/schools**', (route) =>
    route.fulfill({ json: { total: 0, items: [], limit: 20, offset: 0 } }),
  );
  await page.route('**/api/platform-users**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/review')) {
      const input = platformAccessChangeSchema.parse(
        route.request().postDataJSON(),
      );
      proposed = { enabled: input.enabled, grants: input.grants };
      return route.fulfill({
        json: {
          current: principal,
          proposed,
          actorVersion: 1,
          targetVersion: 1,
          schoolRevisions: [],
          invitationsToRevoke: [],
        },
      });
    }
    if (path.endsWith('/receipts'))
      return route.fulfill({ json: { total: 0, offset: 0, items: [] } });
    return route.fulfill({
      json: path.endsWith(targetId)
        ? principal
        : { items: [principal], total: 1, offset: 0, limit: 50 },
    });
  });
  return {
    proposed: () => proposed,
    openEditor: async () => {
      await page.goto('/platform-users');
      await page
        .getByRole('button', { name: 'Review access for Platform Admin' })
        .click();
      await expect(page.locator('fieldset')).toBeVisible();
    },
  };
}

const labelsOf = (page: Page, selector: string) =>
  page
    .locator(selector)
    .allTextContents()
    .then((labels) => labels.map((label) => label.trim()));

test('the Platform access editor of a full Platform Admin lists no asset action', async ({
  page,
}) => {
  const state = await fixture(page);
  await state.openEditor();
  const labels = (await labelsOf(page, 'fieldset mat-checkbox')).filter(
    (label) => label !== 'Enable application sign-in',
  );
  expect(labels).toHaveLength(
    actionSchema.options.length - ASSET_ACTIONS.length,
  );
  for (const action of ASSET_ACTIONS)
    expect(labels).not.toContain(assetActionLabels[action]);
  for (const label of spotLabels) expect(labels).toContain(label);
  expect(state.proposed()).toBeNull();
});

test('the invitation form lists no asset action', async ({ page }) => {
  await fixture(page);
  await page.goto('/invitations');
  await expect(
    page.getByRole('heading', { name: 'Invite a platform user' }),
  ).toBeVisible();
  const labels = await labelsOf(page, 'mat-checkbox');
  expect(labels).toHaveLength(
    actionSchema.options.length - ASSET_ACTIONS.length,
  );
  for (const action of ASSET_ACTIONS)
    expect(labels).not.toContain(assetActionLabels[action]);
  for (const label of spotLabels) expect(labels).toContain(label);
});

test('captures the Platform access editor and the invitation form', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const folder =
    process.env['DIRECT_GRANT_SHOTS'] ?? resolve('dist', 'direct-grants-b11');
  mkdirSync(folder, { recursive: true });
  const state = await fixture(page);
  await state.openEditor();
  await page
    .locator('fieldset')
    .evaluate((element) => element.scrollIntoView({ block: 'start' }));
  await page.screenshot({
    path: join(folder, 'platform-access.png'),
    animations: 'disabled',
    caret: 'hide',
  });
  await page.goto('/invitations');
  await expect(
    page.getByRole('heading', { name: 'Invite a platform user' }),
  ).toBeVisible();
  await page
    .locator('fieldset')
    .first()
    .evaluate((element) => element.scrollIntoView({ block: 'start' }));
  await page.screenshot({
    path: join(folder, 'invitations.png'),
    animations: 'disabled',
    caret: 'hide',
  });
  testInfo.attach('platform-access', {
    path: join(folder, 'platform-access.png'),
  });
  testInfo.attach('invitations', {
    path: join(folder, 'invitations.png'),
  });
});
