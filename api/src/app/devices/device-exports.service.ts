import { Injectable } from '@nestjs/common';
import { JobStart } from '../jobs/job-start';
import { DriveService } from '../drive/drive.service';
import { CacheService } from '../cache/cache.service';
import { DatabaseService } from '../database/database.service';
import { DeviceExports, type ExportsFiles } from './device-exports';

@Injectable()
export class DeviceExportsService extends DeviceExports {
  constructor(
    database: DatabaseService,
    cache: CacheService,
    files: ExportsFiles,
    launch: JobStart,
    drive: DriveService,
  ) {
    super(database, cache, files, launch, drive);
  }
}
