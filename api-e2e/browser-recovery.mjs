import {
  navigateAfterNetworkChange,
  reloadAfterNetworkChange,
} from './navigation-fixture.mjs';
import { qualificationBrowserStep } from './qualification-sign-in.mjs';

// Playwright budgets a navigation and an action at 30 s. A recovery must not
// shorten a wait that passed before the recovery wrapped it.
const navigationTimeoutMs = 30000;
const actionTimeoutMs = 30000;
// The settings field assertion after a reload uses 15 s. The ready check
// stands in for the first part of that assertion.
const settingsViewTimeoutMs = 15000;
// The post-restart sign-in wait of the all-Docker qualification uses 15 s.
// The sign-in heading assertion of the auth test used the Playwright default
// of 5 s, and the run of 2026-10-23 expired that budget after the test paused
// and resumed PostgreSQL and Redis.
const signInViewTimeoutMs = 15000;
// The diagnostics assertion after a service restart uses 15 s. The ready check
// stands in for that assertion.
const diagnosticsViewTimeoutMs = 15000;
// A page that loads signed out reads the session and answers 401 by design.
// That status is not a server failure, and it must not suppress the recovery
// of a network change in the same attempt.
const signedOutSessionStatuses = [401];

/**
 * Reload the customer settings page and recover a reload that an installation
 * network change aborts. The ready check waits for the settings field, so a
 * reload that leaves the document blank fails the attempt instead of passing.
 * The load keeps the Playwright navigation budget.
 *
 * A failed reload can end on another route: the customer settings guard sends
 * the page to `/account` when the store of the page cannot read the customer
 * data. A later attempt must reach the settings address again, because a reload
 * of `/account` never shows the settings field. `url` is that address.
 */
export function reloadCustomerSettings(page, options = {}) {
  const { url, ...rest } = options;
  return reloadAfterNetworkChange(page, {
    ...rest,
    timeoutMs: navigationTimeoutMs + settingsViewTimeoutMs,
    loadTimeoutMs: navigationTimeoutMs,
    ...(url ? { retryLoad: (timeout) => page.goto(url, { timeout }) } : {}),
    ready: () =>
      page.getByLabel('Customer display name').waitFor({
        state: 'visible',
        timeout: settingsViewTimeoutMs,
      }),
  });
}

/**
 * Reload the diagnostics page after a service restart and recover a reload
 * that an installation network change aborts. The ready check waits for the
 * diagnostics heading, so a reload that leaves the document blank fails the
 * attempt instead of passing. The load keeps the Playwright navigation budget,
 * and the ready check keeps the 15 s wait that the qualification flows used
 * before the recovery.
 */
export function reloadDiagnosticsPage(page, options = {}) {
  const heading = page.getByRole('heading', {
    name: 'Diagnostics',
    exact: true,
  });
  return reloadAfterNetworkChange(page, {
    timeoutMs: navigationTimeoutMs + diagnosticsViewTimeoutMs,
    loadTimeoutMs: navigationTimeoutMs,
    ...options,
    ready: () =>
      heading.waitFor({
        state: 'visible',
        timeout: diagnosticsViewTimeoutMs,
      }),
  });
}

/**
 * Navigate to a page that loads signed out, such as the sign-in page, and
 * recover a navigation that an installation network change aborts. The page
 * reads the session and answers 401 before it renders, so that status is not a
 * server failure and it does not suppress the recovery. Every other server
 * error keeps its failure. The load keeps the Playwright navigation budget.
 * `ready` reports that the page reached the view that the caller needs.
 */
export function navigateToSignInPage(page, url, options = {}) {
  return navigateAfterNetworkChange(page, url, {
    timeoutMs: navigationTimeoutMs + signInViewTimeoutMs,
    loadTimeoutMs: navigationTimeoutMs,
    ...options,
    ignoreHttpStatuses: [
      ...signedOutSessionStatuses,
      ...(options.ignoreHttpStatuses ?? []),
    ],
  });
}

/**
 * Reload a page that loads signed out after a service resume and recover a
 * reload that an installation network change aborts. The ready check waits for
 * the sign-in heading, so a reload that leaves the previous document or a blank
 * document fails the attempt instead of passing. The load keeps the Playwright
 * navigation budget, and the ready check keeps the 15 s wait of the resume
 * gate.
 */
export function reloadSignInView(page, options = {}) {
  const heading = page.getByRole('heading', { name: 'Sign in', exact: true });
  return reloadAfterNetworkChange(page, {
    timeoutMs: navigationTimeoutMs + signInViewTimeoutMs,
    loadTimeoutMs: navigationTimeoutMs,
    ...options,
    ignoreHttpStatuses: [
      ...signedOutSessionStatuses,
      ...(options.ignoreHttpStatuses ?? []),
    ],
    ready: () =>
      heading.waitFor({ state: 'visible', timeout: signInViewTimeoutMs }),
  });
}

/**
 * Open the sign-in page and recover a navigation that an installation network
 * change aborts. The ready check waits for the sign-in heading, so a document
 * that loads without a sign-in view fails the attempt instead of passing. The
 * navigation keeps the Playwright navigation budget, and the ready check keeps
 * the 15 s budget of the post-restart sign-in wait.
 */
export function openSignInPage(
  page,
  { publicOrigin, evidenceDirectory, label },
) {
  const heading = page.getByRole('heading', { name: 'Sign in', exact: true });
  return qualificationBrowserStep(
    page,
    publicOrigin,
    evidenceDirectory,
    label,
    async () => {
      await navigateToSignInPage(page, publicOrigin, {
        ready: () =>
          heading.waitFor({ state: 'visible', timeout: signInViewTimeoutMs }),
      });
    },
    // The navigation helper recovers the network change. A step retry would
    // multiply the navigation attempts and the recovery records.
    { retryOnNetworkChange: false },
  );
}

/**
 * Reach the customer settings view after the page guard moved the page away.
 *
 * The customer settings guard sends the page to `/account` when the page
 * cannot read the customer data, and a failed read after an API restart is
 * such a case. A later check of that page must reach the settings address
 * again: a reload of `/account` never shows the settings field. This helper
 * navigates only when the page holds another path, and it keeps the
 * navigation and view budgets of the settings step.
 */
export async function ensureCustomerSettingsView(
  page,
  { url, label = 'customer-settings' },
) {
  const target = new URL(url);
  if (new URL(page.url()).pathname === target.pathname) return false;
  const from = new URL(page.url()).pathname;
  console.log(
    `${label}: the page was on ${from} instead of ${target.pathname}; navigating to the settings address.`,
  );
  await navigateAfterNetworkChange(page, url, {
    timeoutMs: navigationTimeoutMs + settingsViewTimeoutMs,
    loadTimeoutMs: navigationTimeoutMs,
    ready: () =>
      page.getByLabel('Customer display name').waitFor({
        state: 'visible',
        timeout: settingsViewTimeoutMs,
      }),
  });
  return true;
}

/**
 * Open the platform users page and click the access button of one principal.
 * A network change that aborts the navigation or a request of the page starts
 * the navigation again. The navigation and the click keep the Playwright
 * budgets, and the click waits for the row that it needs. A final failure
 * writes the page URL, the document state, the console errors, and the failed
 * requests.
 */
export function openPlatformUsers(
  page,
  { publicOrigin, principalId, evidenceDirectory, label },
) {
  const rowButton = page
    .locator(`[data-principal-id="${principalId}"]`)
    .getByRole('button');
  return qualificationBrowserStep(
    page,
    publicOrigin,
    evidenceDirectory,
    label,
    async () => {
      await navigateAfterNetworkChange(page, `${publicOrigin}/platform-users`, {
        timeoutMs: navigationTimeoutMs + actionTimeoutMs,
        loadTimeoutMs: navigationTimeoutMs,
        ready: () =>
          rowButton.waitFor({ state: 'visible', timeout: actionTimeoutMs }),
      });
      await rowButton.click({ timeout: actionTimeoutMs });
    },
    // The navigation helper recovers the network change. A step retry would
    // multiply the navigation attempts and the recovery records.
    { retryOnNetworkChange: false },
  );
}
