import { Injectable } from '@nestjs/common';
import { CacheService } from '../cache/cache.service';
import { DatabaseService } from '../database/database.service';
import { DeviceUpdates } from './device-updates';
import { DeviceWriteConfirm } from './device-write-confirm';

@Injectable()
export class DeviceUpdatesService extends DeviceUpdates {
  constructor(
    database: DatabaseService,
    cache: CacheService,
    confirmations: DeviceWriteConfirm,
  ) {
    super(database, cache, confirmations);
  }
}
