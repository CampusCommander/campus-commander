import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import * as browserRecovery from './browser-recovery.mjs';

const { reloadCustomerSettings } = browserRecovery;

// The failures of 2026-10-28, 2026-12-01, and the push run of 2026-11-25
// ended on `/account`: the customer settings guard sends the page there when
// the page cannot read the customer data, and the restart reload failed the
// route chunk first. A later attempt must reach the settings address again,
// because a reload of `/account` never shows the settings field.

const publicOrigin = 'https://qualification.invalid';
const settingsUrl = `${publicOrigin}/customer-settings`;

const response = (path) => ({
  status: () => 200,
  url: () => `${publicOrigin}${path}`,
});

/**
 * A fake settings page. The first reload fails a route chunk with a network
 * change and leaves the page on `/account`, as the guard does. A reload of
 * `/account` never shows the settings field.
 */
const fakeSettingsPage = () => {
  const page = new EventEmitter();
  const state = { path: '/customer-settings', reloads: [], navigations: [] };
  page.state = state;
  page.url = () => `${publicOrigin}${state.path}`;
  page.reload = async () => {
    state.reloads.push(state.path);
    if (state.reloads.length === 1) {
      page.emit('requestfailed', {
        url: () => `${publicOrigin}/main-fixture.js`,
        failure: () => ({ errorText: 'net::ERR_NETWORK_CHANGED' }),
      });
      state.path = '/account';
      return response('/account');
    }
    return response(state.path);
  };
  page.goto = async (url) => {
    state.navigations.push(url);
    state.path = new URL(url).pathname;
    return response(state.path);
  };
  page.getByLabel = () => ({
    waitFor: async () => {
      if (state.path !== '/customer-settings')
        throw new Error(
          `locator.waitFor: Timeout 15000ms exceeded waiting for "Customer display name"; the page is on ${state.path}`,
        );
    },
  });
  return page;
};

test('the settings reload recovers a guard redirect by returning to the settings address', async () => {
  const page = fakeSettingsPage();
  const result = await reloadCustomerSettings(page, { url: settingsUrl });
  assert.equal(result.attempts, 2);
  assert.deepEqual(page.state.navigations, [settingsUrl]);
  assert.equal(page.state.path, '/customer-settings');
});

test('a settings reload without an address keeps the reload recovery', async () => {
  const page = fakeSettingsPage();
  // The page stays on the settings address, so the second reload shows the
  // field. The helper must not navigate without a caller address.
  page.reload = async () => {
    page.state.reloads.push(page.state.path);
    if (page.state.reloads.length === 1) {
      page.emit('requestfailed', {
        url: () => `${publicOrigin}/main-fixture.js`,
        failure: () => ({ errorText: 'net::ERR_NETWORK_CHANGED' }),
      });
      return response('/customer-settings');
    }
    return response('/customer-settings');
  };
  const result = await reloadCustomerSettings(page);
  assert.equal(result.attempts, 2);
  assert.equal(page.state.reloads.length, 2);
  assert.deepEqual(page.state.navigations, []);
});

test('the settings view returns from the account page and stays when it is already open', async () => {
  const { ensureCustomerSettingsView } = browserRecovery;
  assert.equal(
    typeof ensureCustomerSettingsView,
    'function',
    'browser-recovery exports ensureCustomerSettingsView',
  );
  const page = fakeSettingsPage();
  page.state.path = '/account';
  assert.equal(
    await ensureCustomerSettingsView(page, { url: settingsUrl }),
    true,
  );
  assert.equal(page.state.path, '/customer-settings');
  assert.deepEqual(page.state.navigations, [settingsUrl]);
  assert.equal(
    await ensureCustomerSettingsView(page, { url: settingsUrl }),
    false,
  );
  assert.equal(page.state.navigations.length, 1);
});
