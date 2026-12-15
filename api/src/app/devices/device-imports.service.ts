import { DatabaseService } from '../database/database.service';
import { DriveService } from '../drive/drive.service';
import { JobDetailReads } from '../jobs/job-detail-reads';
import { JobStart } from '../jobs/job-start';
import { DeviceImports, type ImportFiles } from './device-imports';

/** The Nest provider of the import routes, built by the devices module factory. */
export class DeviceImportsService extends DeviceImports {
  constructor(
    database: DatabaseService,
    files: ImportFiles,
    jobStart: JobStart,
    drive: DriveService,
    reportReads: JobDetailReads,
  ) {
    super(database, files, jobStart, drive, reportReads);
  }
}
