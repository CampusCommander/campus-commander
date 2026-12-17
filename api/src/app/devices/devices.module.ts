import { createJobFileStore } from '@campus/job-files';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CacheModule } from '../cache/cache.module';
import { CacheService } from '../cache/cache.service';
import { ConfigurationModule } from '../configuration/configuration.module';
import { DatabaseService } from '../database/database.service';
import { DatabaseModule } from '../database/database.module';
import { DriveService } from '../drive/drive.service';
import { JobDetailLoader } from '../jobs/job-detail-loader';
import { JobDetailReads } from '../jobs/job-detail-reads';
import { JobPlanner } from '../jobs/job-planner';
import { JobStartModule } from '../jobs/job-start.module';
import { JobServiceModule } from '../jobs/job-service.module';
import { JobStart } from '../jobs/job-start';
import { ConfigurationService } from '../configuration/configuration.service';
import { OrchestrationService } from '../orchestration/orchestration.service';
import { OrchestrationModule } from '../orchestration/orchestration.module';
import { StorageService } from '../storage/storage.service';
import { StorageModule } from '../storage/storage.module';
import { UserPreviewFiles } from '../users/user-preview-files';
import { DeviceEventsService } from './device-events.service';
import { DeviceExportsController } from './device-exports.controller';
import { DeviceExportsService } from './device-exports.service';
import { exportFiles } from './device-exports';
import { DeviceImportExecuteService } from './device-import-execute.service';
import { DeviceImportsController } from './device-imports.controller';
import { importFiles } from './device-imports';
import { DeviceImportsService } from './device-imports.service';
import { DevicePreviewFiles } from './device-preview-files';
import {
  DeviceCommandsController,
  DeviceStatusChangesController,
} from './device-actions.controller';
import { DeviceActionsService } from './device-actions.service';
import { DeviceUpdatesController } from './device-updates.controller';
import { DeviceUpdatesService } from './device-updates.service';
import { DeviceWriteAccessService } from './device-write-access.service';
import { DeviceWriteConfirm, DEVICE_START_PORT } from './device-write-confirm';
import { DevicesController } from './devices.controller';
import { DevicesService } from './devices.service';

@Module({
  imports: [
    AuthModule,
    CacheModule,
    ConfigurationModule,
    DatabaseModule,
    JobServiceModule,
    JobStartModule,
    OrchestrationModule,
    StorageModule,
  ],
  controllers: [
    DeviceExportsController,
    DeviceImportsController,
    DeviceUpdatesController,
    DeviceCommandsController,
    DeviceStatusChangesController,
    DevicesController,
  ],
  providers: [
    DevicesService,
    DeviceEventsService,
    // The export start writes its jobConfig and starts its flow through the job start seam, and the
    // file route reads the export file from the job folder (design 5.1, decision F). The store is
    // built on the first file read, as the job start module builds its own, so an instance without
    // a configured artifacts location still starts and only an export file call fails (503).
    {
      provide: DeviceExportsService,
      useFactory: (
        database: DatabaseService,
        cache: CacheService,
        jobStart: JobStart,
        drive: DriveService,
        configuration: ConfigurationService,
      ) =>
        new DeviceExportsService(
          database,
          cache,
          exportFiles(
            configuration.deployment?.artifacts.location ?? '',
            (location) => createJobFileStore({ location }),
          ),
          jobStart,
          drive,
        ),
      inject: [
        DatabaseService,
        CacheService,
        JobStart,
        DriveService,
        ConfigurationService,
      ],
    },
    {
      provide: DeviceImportsService,
      useFactory: (
        database: DatabaseService,
        jobStart: JobStart,
        drive: DriveService,
        reportReads: JobDetailReads,
        configuration: ConfigurationService,
      ) =>
        new DeviceImportsService(
          database,
          importFiles(
            configuration.deployment?.artifacts.location ?? '',
            (location) => createJobFileStore({ location }),
          ),
          jobStart,
          drive,
          reportReads,
        ),
      inject: [
        DatabaseService,
        JobStart,
        DriveService,
        JobDetailReads,
        ConfigurationService,
      ],
    },
    // Execute builds its CHG job on the JobStart seam and reads the validation and plan files from
    // the job folder (slice 9c scope item 6.10). The store opens on the first call, as the other
    // import routes open theirs.
    {
      provide: DeviceImportExecuteService,
      useFactory: (
        database: DatabaseService,
        jobStart: JobStart,
        configuration: ConfigurationService,
      ) =>
        new DeviceImportExecuteService(
          database,
          jobStart,
          importFiles(
            configuration.deployment?.artifacts.location ?? '',
            (location) => createJobFileStore({ location }),
          ),
        ),
      inject: [DatabaseService, JobStart, ConfigurationService],
    },
    // Stateless previews (slice 6c1). The factory only holds the location. The slice 8a store
    // creates folders on the first read or write, so the built API starts with no deployment
    // configuration and a preview store call answers 503.
    {
      provide: DevicePreviewFiles,
      useFactory: (configuration: ConfigurationService) =>
        new DevicePreviewFiles(
          new UserPreviewFiles(
            configuration.deployment?.artifacts.location ?? '',
          ),
        ),
      inject: [ConfigurationService],
    },
    DeviceUpdatesService,
    DeviceActionsService,
    {
      provide: DEVICE_START_PORT,
      useExisting: JobStart,
    },
    DeviceWriteAccessService,
    // The planner stages the manifest and the batch input files on the confirmation transaction.
    {
      provide: JobPlanner,
      useFactory: (storage: StorageService) => new JobPlanner(storage),
      inject: [StorageService],
    },
    // One confirmation transaction: the begin check, the confirmation switch, and the finish
    // check (card B9c, slice 6a). The switch runs its own JobStart instance, so the devices module
    // needs no import from the jobs module, as the detail reads above.
    {
      provide: JobStart,
      useFactory: (
        database: DatabaseService,
        orchestration: OrchestrationService,
        configuration: ConfigurationService,
      ) =>
        new JobStart({
          database,
          orchestration,
          location: configuration.deployment?.artifacts.location ?? '',
          installerBatchConcurrency: configuration.jobBatchConcurrency,
        }),
      inject: [DatabaseService, OrchestrationService, ConfigurationService],
    },
    {
      provide: DeviceWriteConfirm,
      useFactory: (
        database: DatabaseService,
        planner: JobPlanner,
        storage: StorageService,
        jobStart: JobStart,
        previews: DevicePreviewFiles,
      ) =>
        new DeviceWriteConfirm(database, planner, storage, jobStart, previews),
      inject: [
        DatabaseService,
        JobPlanner,
        StorageService,
        JobStart,
        DevicePreviewFiles,
      ],
    },
    // The export and import routes run the Drive exchange of this service, and the Drive module
    // declares its controller against it.
    DriveService,
    // The import report reads the change outcomes of the detail table (card B9b item 4). The
    // factory builds its own loader, so the module needs no import from the jobs module.
    {
      provide: JobDetailReads,
      useFactory: (
        database: DatabaseService,
        storage: StorageService,
        configuration: ConfigurationService,
      ) =>
        new JobDetailReads({
          database,
          loader: new JobDetailLoader({
            database,
            transaction: (run) => database.transaction((client) => run(client)),
            storage,
          }),
          // The activity read attaches the export purpose from jobConfig (review R6), as the
          // jobs module factory does for the same reader.
          location: configuration.deployment?.artifacts.location ?? '',
          store: (location) => createJobFileStore({ location }),
        }),
      inject: [DatabaseService, StorageService, ConfigurationService],
    },
  ],
  // One subscriber connection serves the devices stream and the jobs stream.
  exports: [DeviceEventsService, DevicesService, DriveService],
})
export class DevicesModule {}
