import {
  GoogleDeviceReader,
  GoogleUserReader,
} from '@campus/google-connection';
import type { EntityReader } from './sync-job-types';

/**
 * The production readers of one refresh batch, dispatched by the job entity type (document A
 * section 5). The readers take an optional renewal callback per multipart round, so a quota wave
 * keeps the batch claim alive.
 */
export function createEntityReader(
  devices: Pick<
    GoogleDeviceReader,
    'deviceBatch' | 'batteryBatch' | 'readDevicePage' | 'readBatteryPage'
  > = new GoogleDeviceReader(),
  users: Pick<
    GoogleUserReader,
    'users' | 'readUserPage'
  > = new GoogleUserReader(),
): EntityReader {
  return {
    deviceBatch: (credential, customerId, ids, signal, onRound) =>
      devices.deviceBatch(credential, customerId, ids, signal, onRound),
    batteryBatch: (credential, customerId, ids, signal) =>
      devices.batteryBatch(credential, customerId, ids, signal),
    userBatch: (credential, customerId, ids, signal, onRound) =>
      users.users(credential, customerId, ids, signal, onRound),
    devicePage: async (credential, customerId, pageToken, signal, quota) => {
      const page = await devices.readDevicePage(
        credential,
        customerId,
        pageToken,
        signal,
        quota,
      );
      return { devices: page.items, next: page.nextPageToken };
    },
    batteryPage: async (credential, customerId, pageToken, signal, quota) => {
      const page = await devices.readBatteryPage(
        credential,
        customerId,
        pageToken,
        signal,
        quota,
      );
      return { batteries: page.items, next: page.nextPageToken };
    },
    userPage: async (credential, customerId, pageToken, signal, quota) => {
      const page = await users.readUserPage(
        credential,
        customerId,
        pageToken,
        signal,
        quota,
      );
      return { users: page.items, next: page.nextPageToken };
    },
  };
}
