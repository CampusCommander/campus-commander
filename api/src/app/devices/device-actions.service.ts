import { Inject, Injectable } from '@nestjs/common';
import { CacheService } from '../cache/cache.service';
import { DatabaseService } from '../database/database.service';
import { DevicePreviewFiles } from './device-preview-files';
import { DeviceActions } from './device-actions';
import {
  DEVICE_START_PORT,
  DeviceWriteConfirm,
  type DeviceStartPort,
} from './device-write-confirm';

@Injectable()
export class DeviceActionsService extends DeviceActions {
  constructor(
    database: DatabaseService,
    cache: CacheService,
    confirmations: DeviceWriteConfirm,
    previews: DevicePreviewFiles,
    @Inject(DEVICE_START_PORT) jobStart: DeviceStartPort,
  ) {
    super(database, cache, confirmations, { previews, jobStart });
  }
}
