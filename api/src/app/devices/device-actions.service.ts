import { Injectable } from '@nestjs/common';
import { CacheService } from '../cache/cache.service';
import { DatabaseService } from '../database/database.service';
import { DeviceActions } from './device-actions';
import { DeviceWriteConfirm } from './device-write-confirm';

@Injectable()
export class DeviceActionsService extends DeviceActions {
  constructor(
    database: DatabaseService,
    cache: CacheService,
    confirmations: DeviceWriteConfirm,
  ) {
    super(database, cache, confirmations);
  }
}
