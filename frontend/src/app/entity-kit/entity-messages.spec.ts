import { describe, expect, it } from 'vitest';
import { deviceDescriptor } from '../devices/device-descriptor';
import { userDescriptor } from '../users/user-descriptor';
import { entityFreshnessBanner } from './entity-freshness';
import {
  DOMAIN_REFRESHED_TEXT,
  DRILL_THROUGH_INVALID_TEXT,
  REFRESH_DOMAIN_SUPPORT,
  domainFailureText,
  nothingSelectedText,
  refreshAlreadyReadingText,
  refreshSelectedSupportText,
  refreshStartFailureText,
  refreshStartedText,
  selectionExpiredText,
  selectionTooLargeText,
} from './entity-messages';

/**
 * Every text equals the text of the twin file at `1d1bd06`. Each expectation is copied as a
 * literal from `device-refresh-messages.ts`, `user-refresh-messages.ts`, `device-freshness.ts`,
 * or `user-freshness.ts` at that commit.
 */

const base = {
  stale: 0,
  matching: 0,
  refreshing: false,
  jobFailure: '',
  syncFailure: '',
  syncFailed: false,
};

describe('the refresh messages of the devices', () => {
  it('keeps the supporting texts', () => {
    expect(refreshSelectedSupportText(deviceDescriptor)).toBe(
      'Select devices to refresh.',
    );
    expect(REFRESH_DOMAIN_SUPPORT).toBe(
      'Requires the Check Google connection permission.',
    );
    expect(DOMAIN_REFRESHED_TEXT).toBe('Domain details refreshed.');
    expect(DRILL_THROUGH_INVALID_TEXT).toBe(
      'This Fleet Status link is not valid. The filters did not change.',
    );
  });

  it('keeps the answers of a lapsed or empty selection', () => {
    expect(selectionExpiredText(deviceDescriptor)).toBe(
      'Your selection expired. Select the devices again.',
    );
    expect(nothingSelectedText(deviceDescriptor)).toBe(
      'The selection holds no devices.',
    );
    expect(selectionTooLargeText(deviceDescriptor)).toBe(
      'The selection holds more than 100,000 devices. Use Refresh Devices to read every device.',
    );
  });

  it('counts the started refresh', () => {
    expect(refreshStartedText(deviceDescriptor, 1)).toBe(
      'Refresh started for 1 device. Rows update as Google answers.',
    );
    expect(refreshStartedText(deviceDescriptor, 1234)).toBe(
      'Refresh started for 1,234 devices. Rows update as Google answers.',
    );
  });

  it('names the selection that another refresh already reads', () => {
    expect(refreshAlreadyReadingText(deviceDescriptor, 1)).toBe(
      'Another refresh already reads this device.',
    );
    expect(refreshAlreadyReadingText(deviceDescriptor, 2)).toBe(
      'Another refresh already reads these 2 devices.',
    );
  });

  it('names the cause of a failed domain check', () => {
    expect(domainFailureText(deviceDescriptor, 'busy')).toBe(
      'Domain details did not refresh: another Google check ran in the last 30 seconds.',
    );
    expect(domainFailureText(deviceDescriptor, 'unavailable')).toBe(
      'Domain details did not refresh: Campus Commander cannot run the Google check now.',
    );
    expect(domainFailureText(deviceDescriptor, 'credential-rejected')).toBe(
      'Domain details did not refresh: Credential rejected.',
    );
    expect(domainFailureText(deviceDescriptor, null)).toBe(
      'Domain details did not refresh: Campus Commander cannot run the Google check now.',
    );
  });

  it('names the reason of a refresh that could not start', () => {
    expect(
      refreshStartFailureText(deviceDescriptor, 'orchestration-unavailable'),
    ).toBe('Campus Commander could not start the refresh. Check Diagnostics.');
    expect(refreshStartFailureText(deviceDescriptor, null)).toBe(
      'The refresh could not start.',
    );
  });

  it('stays absent while the inventory is fresh', () => {
    expect(
      entityFreshnessBanner(deviceDescriptor, { ...base, matching: 450 }),
    ).toBeNull();
  });

  it('counts the stale devices of the result set', () => {
    expect(
      entityFreshnessBanner(deviceDescriptor, {
        ...base,
        stale: 3,
        matching: 450,
      }),
    ).toEqual({
      refreshing: false,
      title: 'Inventory observation is stale',
      body: '3 of 450 devices were last read from Google more than 24 hours ago. Current data stays visible during refresh.',
    });
  });

  it('names one stale device in the singular', () => {
    const banner = entityFreshnessBanner(deviceDescriptor, {
      ...base,
      stale: 1,
      matching: 1,
    });
    expect(banner?.body).toBe(
      '1 of 1 device was last read from Google more than 24 hours ago. Current data stays visible during refresh.',
    );
  });

  it('reports the refresh progress instead of asking for one', () => {
    expect(
      entityFreshnessBanner(deviceDescriptor, {
        ...base,
        stale: 12,
        matching: 450,
        refreshing: true,
      }),
    ).toEqual({
      refreshing: true,
      title: 'Refreshing 12 of 450 devices',
      body: 'Current data stays visible. Rows update as Google answers.',
    });
  });

  it('names the job failure beside the stale count', () => {
    const banner = entityFreshnessBanner(deviceDescriptor, {
      ...base,
      stale: 2,
      matching: 2,
      jobFailure: 'The refresh stopped.',
    });
    expect(banner?.body).toBe(
      '2 of 2 devices were last read from Google more than 24 hours ago. The refresh stopped. Current data stays visible during refresh.',
    );
  });

  it('names the cause of a failed sync when no device is stale yet', () => {
    expect(
      entityFreshnessBanner(deviceDescriptor, {
        ...base,
        matching: 450,
        syncFailed: true,
        syncFailure: 'The full sync failed.',
      }),
    ).toEqual({
      refreshing: false,
      title: 'Inventory observation is stale',
      body: 'The full sync failed. Current data stays visible during refresh.',
    });
  });
});

describe('the refresh messages of the users', () => {
  it('keeps the supporting texts', () => {
    expect(refreshSelectedSupportText(userDescriptor)).toBe(
      'Select users to refresh.',
    );
    expect(REFRESH_DOMAIN_SUPPORT).toBe(
      'Requires the Check Google connection permission.',
    );
    expect(DOMAIN_REFRESHED_TEXT).toBe('Domain details refreshed.');
    expect(DRILL_THROUGH_INVALID_TEXT).toBe(
      'This Fleet Status link is not valid. The filters did not change.',
    );
  });

  it('keeps the answers of a lapsed or empty selection', () => {
    expect(selectionExpiredText(userDescriptor)).toBe(
      'Your selection expired. Select the users again.',
    );
    expect(nothingSelectedText(userDescriptor)).toBe(
      'The selection holds no users.',
    );
    expect(selectionTooLargeText(userDescriptor)).toBe(
      'The selection holds more than 100,000 users. Use Refresh Users to read every user.',
    );
  });

  it('counts the started refresh', () => {
    expect(refreshStartedText(userDescriptor, 1)).toBe(
      'Refresh started for 1 user. Rows update as Google answers.',
    );
    expect(refreshStartedText(userDescriptor, 1234)).toBe(
      'Refresh started for 1,234 users. Rows update as Google answers.',
    );
  });

  it('names the selection that another refresh already reads', () => {
    expect(refreshAlreadyReadingText(userDescriptor, 1)).toBe(
      'Another refresh already reads this user.',
    );
    expect(refreshAlreadyReadingText(userDescriptor, 2)).toBe(
      'Another refresh already reads these 2 users.',
    );
  });

  it('names the cause of a failed domain check', () => {
    expect(domainFailureText(userDescriptor, 'busy')).toBe(
      'Domain details did not refresh: another Google check ran in the last 30 seconds.',
    );
    expect(domainFailureText(userDescriptor, 'unavailable')).toBe(
      'Domain details did not refresh: Campus Commander cannot run the Google check now.',
    );
    expect(domainFailureText(userDescriptor, 'credential-rejected')).toBe(
      'Domain details did not refresh: Credential rejected.',
    );
    expect(domainFailureText(userDescriptor, null)).toBe(
      'Domain details did not refresh: Campus Commander cannot run the Google check now.',
    );
  });

  it('names the reason of a refresh that could not start', () => {
    expect(
      refreshStartFailureText(userDescriptor, 'orchestration-unavailable'),
    ).toBe('Campus Commander could not start the refresh. Check Diagnostics.');
    expect(refreshStartFailureText(userDescriptor, null)).toBe(
      'The refresh could not start.',
    );
  });

  it('stays absent while the directory is fresh', () => {
    expect(
      entityFreshnessBanner(userDescriptor, { ...base, matching: 450 }),
    ).toBeNull();
  });

  it('counts the stale users of the result set', () => {
    expect(
      entityFreshnessBanner(userDescriptor, {
        ...base,
        stale: 3,
        matching: 450,
      }),
    ).toEqual({
      refreshing: false,
      title: 'Directory observation is stale',
      body: '3 of 450 users were last read from Google more than 24 hours ago. Current data stays visible during refresh.',
    });
  });

  it('names one stale user in the singular', () => {
    const banner = entityFreshnessBanner(userDescriptor, {
      ...base,
      stale: 1,
      matching: 1,
    });
    expect(banner?.body).toBe(
      '1 of 1 user was last read from Google more than 24 hours ago. Current data stays visible during refresh.',
    );
  });

  it('reports the refresh progress instead of asking for one', () => {
    expect(
      entityFreshnessBanner(userDescriptor, {
        ...base,
        stale: 12,
        matching: 450,
        refreshing: true,
      }),
    ).toEqual({
      refreshing: true,
      title: 'Refreshing 12 of 450 users',
      body: 'Current data stays visible. Rows update as Google answers.',
    });
  });

  it('names the job failure beside the stale count', () => {
    const banner = entityFreshnessBanner(userDescriptor, {
      ...base,
      stale: 2,
      matching: 2,
      jobFailure: 'The refresh stopped.',
    });
    expect(banner?.body).toBe(
      '2 of 2 users were last read from Google more than 24 hours ago. The refresh stopped. Current data stays visible during refresh.',
    );
  });

  it('names the cause of a failed sync when no user is stale yet', () => {
    expect(
      entityFreshnessBanner(userDescriptor, {
        ...base,
        matching: 450,
        syncFailed: true,
        syncFailure: 'The full sync failed.',
      }),
    ).toEqual({
      refreshing: false,
      title: 'Directory observation is stale',
      body: 'The full sync failed. Current data stays visible during refresh.',
    });
  });
});
