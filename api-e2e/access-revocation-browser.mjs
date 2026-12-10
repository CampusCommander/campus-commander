import { evidenceSecurity } from './evidence-security.mjs';
import { expect } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { openPlatformUsers } from './browser-recovery.mjs';
import {
  qualificationBrowserStep,
  qualificationSignIn,
} from './qualification-sign-in.mjs';

export async function qualifyAccessRevocationBrowser({
  browser,
  publicOrigin,
  migrator,
  setSubject,
  auditAccessibility,
  evidenceDirectory,
}) {
  const context = await evidenceSecurity.newContext(browser, {
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });
  try {
    setSubject('administrator');
    const invitations = await context.newPage();
    await qualificationSignIn(
      invitations,
      publicOrigin,
      evidenceDirectory,
      'access-revocation',
    );
    const session = await (
      await context.request.get(`${publicOrigin}/api/auth/session`)
    ).json();
    evidenceSecurity.register('csrf-token', session.csrfToken);
    const target = (
      await (
        await context.request.get(`${publicOrigin}/api/platform-users`)
      ).json()
    ).items.find((item) => item.id !== session.identity.id && item.enabled);
    expect(target).toBeTruthy();
    const label = invitations.getByRole('textbox', {
      name: 'Recipient name',
      exact: true,
    });
    await qualificationBrowserStep(
      invitations,
      publicOrigin,
      evidenceDirectory,
      'access-revocation-invitation',
      async () => {
        await invitations.goto(`${publicOrigin}/invitations`);
        await label.fill('Recoverable unsent invitation');
      },
    );
    const access = await context.newPage();
    await openPlatformUsers(access, {
      publicOrigin,
      principalId: target.id,
      evidenceDirectory,
      label: 'access-revocation-platform-users',
    });
    const grant = access.getByRole('checkbox', {
      name: 'View security events',
      exact: true,
    });
    await grant.check();
    await access
      .getByRole('button', { name: 'Review access changes', exact: true })
      .click();
    await access
      .getByRole('checkbox', {
        name: 'I checked the person and the permissions shown above.',
        exact: true,
      })
      .check();
    await expect(
      access.getByRole('button', {
        name: 'Confirm access changes',
        exact: true,
      }),
    ).toBeEnabled();
    const changeVersion = async () => {
      // A disabled person keeps the session refusal that this flow reads (S1 design 3.9). An
      // enabled person continues on the new version.
      await migrator.query(
        'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
        [session.identity.id],
      );
    };
    const enablePerson = async () => {
      await migrator.query(
        'UPDATE cc.application_principals SET enabled=true WHERE id=$1',
        [session.identity.id],
      );
    };
    await changeVersion();
    await invitations
      .getByRole('button', { name: 'Refresh invitations', exact: true })
      .click();
    await expect(
      invitations.getByRole('region', { name: 'Restore application access' }),
    ).toBeVisible();
    await expect(
      invitations
        .getByRole('alert')
        .filter({ hasText: 'Your application access changed.' }),
    ).toBeVisible();
    await access
      .getByRole('button', { name: 'Refresh platform users', exact: true })
      .click();
    await expect(
      access.getByRole('region', { name: 'Restore application access' }),
    ).toBeVisible();
    await expect(grant).toBeChecked();
    await expect(grant).toBeDisabled();
    await expect(
      access.getByRole('heading', {
        name: 'Confirm access changes',
        exact: true,
      }),
    ).toHaveCount(0);
    await auditAccessibility(access, 'access-revocation-interrupted');
    await evidenceSecurity.screenshot(access, {
      path: `${evidenceDirectory}/access-revocation-interrupted.png`,
      fullPage: true,
    });
    const signIn = async (page) => {
      const popupPromise = context.waitForEvent('page');
      await page
        .getByRole('link', { name: 'Sign in in another tab', exact: true })
        .click();
      const popup = await popupPromise;
      await expect(
        popup.getByRole('heading', { name: 'Your account', exact: true }),
      ).toBeVisible();
      return popup;
    };
    await enablePerson();
    const popup = await signIn(invitations);
    await invitations
      .getByRole('button', { name: 'Recheck access', exact: true })
      .click();
    await expect(label).toHaveValue('Recoverable unsent invitation');
    await expect(
      invitations.getByRole('button', {
        name: 'Create invitation',
        exact: true,
      }),
    ).toBeDisabled();
    await invitations
      .getByRole('button', { name: 'Refresh invitations', exact: true })
      .click();
    await expect(
      invitations.getByRole('button', {
        name: 'Create invitation',
        exact: true,
      }),
    ).toBeEnabled();
    await access
      .getByRole('button', { name: 'Recheck access', exact: true })
      .click();
    await expect(grant).toBeChecked();
    await expect(
      access.getByRole('button', {
        name: 'Review access changes',
        exact: true,
      }),
    ).toBeDisabled();
    await access
      .getByRole('button', { name: 'Refresh platform users', exact: true })
      .click();
    await access
      .getByRole('button', { name: 'Review access changes', exact: true })
      .click();
    await expect(
      access.getByRole('button', {
        name: 'Confirm access changes',
        exact: true,
      }),
    ).toBeDisabled();
    await evidenceSecurity.close(popup);
    await changeVersion();
    await invitations
      .getByRole('button', { name: 'Refresh invitations', exact: true })
      .click();
    await expect(
      invitations.getByRole('region', { name: 'Restore application access' }),
    ).toBeVisible();
    setSubject(target.subject);
    await enablePerson();
    const other = await signIn(invitations);
    await invitations
      .getByRole('button', { name: 'Recheck access', exact: true })
      .click();
    await expect(
      invitations.getByRole('heading', { name: 'Sign in', exact: true }),
    ).toBeVisible();
    await expect(label).toHaveCount(0);
    await evidenceSecurity.close(other);
    await writeFile(
      `${evidenceDirectory}/access-revocation-browser.json`,
      JSON.stringify(
        {
          status: 'passed',
          sourceRevision: execFileSync('git', ['rev-parse', 'HEAD'], {
            encoding: 'utf8',
          }).trim(),
          recordedAt: new Date().toISOString(),
          checks: [
            'stale invitation and access tabs remain open with recoverable values',
            'revocation clears reviewed confirmation and disables changes',
            'separate-tab sign-in restores only the same principal',
            'fresh observations and explicit review required after recovery',
            'different principal closes the previous draft',
            'interrupted state passes automated accessibility',
          ],
          limits: [
            'Human screen-reader validation and school integration remain pending.',
          ],
        },
        null,
        2,
      ),
    );
  } finally {
    setSubject('administrator');
    await evidenceSecurity.close(context);
  }
}
