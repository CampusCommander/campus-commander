import {
  DEVICE_BY_IDS_LIMIT,
  deviceRowsSchema,
  deviceStreamEventSchema,
  type DeviceRow,
  type DeviceStreamEvent,
} from '@campus/application-contracts';
import type { EntityDescriptor } from '../entity-kit/entity-descriptor';

/** The browser descriptor of the device entity (design section 4). */
export const deviceDescriptor: EntityDescriptor<DeviceRow, DeviceStreamEvent> =
  {
    type: 'device',
    route: '/api/devices',
    rowId: 'deviceId',
    byIdsField: 'deviceIds',
    byIdsLimit: DEVICE_BY_IDS_LIMIT,
    rowsSchema: deviceRowsSchema,
    streamEventSchema: deviceStreamEventSchema,
    events: ['entity-batch', 'job-finished', 'full-sync'],
    bannerTitle: 'Inventory observation is stale',
    nouns: { one: 'device', many: 'devices' },
    refreshButton: 'Refresh Devices',
    rowPatch: true,
  };
