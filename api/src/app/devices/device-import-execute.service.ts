import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { JobService } from '../jobs/job-service';
import { StorageService } from '../storage/storage.service';
import { DeviceImportExecute } from './device-import-execute';
import { DeviceWriteConfirm } from './device-write-confirm';

@Injectable()
export class DeviceImportExecuteService extends DeviceImportExecute {
  constructor(
    database: DatabaseService,
    storage: StorageService,
    jobs: JobService,
    confirmations: DeviceWriteConfirm,
  ) {
    super(database, storage, jobs, { confirm: confirmations });
  }
}
