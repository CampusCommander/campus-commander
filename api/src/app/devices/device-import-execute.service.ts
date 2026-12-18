import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { JobStart } from '../jobs/job-start';
import { DeviceImportExecute } from './device-import-execute';
import type { ImportFiles } from './device-imports';

@Injectable()
export class DeviceImportExecuteService extends DeviceImportExecute {
  constructor(
    database: DatabaseService,
    jobStart: JobStart,
    files: ImportFiles,
  ) {
    super(database, jobStart, files);
  }
}
