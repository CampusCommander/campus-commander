import { Module } from '@nestjs/common';
import { createJobFileStore } from '@campus/job-files';
import { AuthModule } from '../auth/auth.module';
import { CacheModule } from '../cache/cache.module';
import { ConfigurationModule } from '../configuration/configuration.module';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseService } from '../database/database.service';
import { DatabaseModule } from '../database/database.module';
import { DevicesModule } from '../devices/devices.module';
import { OrchestrationService } from '../orchestration/orchestration.service';
import { OrchestrationModule } from '../orchestration/orchestration.module';
import { StorageService } from '../storage/storage.service';
import { StorageModule } from '../storage/storage.module';
import { JobBatchCancel } from './job-batch-cancel';
import { JobBatchReconcile } from './job-batch-reconcile';
import { JobDetailLoader } from './job-detail-loader';
import { JobDetailReads } from './job-detail-reads';
import { JobExecutionCancel } from './job-execution-cancel';
import { JobRouteSwitch } from './job-route-switch';
import { JobStartModule } from './job-start.module';
import { JobServiceModule } from './job-service.module';
import { JobServiceProcess } from './job-service.process';
import { JobSettingsController } from './job-settings.controller';
import { JobSettingsService } from './job-settings.service';
import { JobSchedulesController } from './job-schedules.controller';
import { JobSchedulesService } from './job-schedules';
import { JobsController } from './jobs.controller';
import { JobsService } from './jobs.service';

@Module({
  // DevicesModule exports the one DeviceEventsService subscriber connection of the API instance.
  // ConfigurationModule provides the ConfigurationService that AuthGuard resolves.
  imports: [
    AuthModule,
    CacheModule,
    ConfigurationModule,
    DatabaseModule,
    DevicesModule,
    JobServiceModule,
    JobStartModule,
    OrchestrationModule,
    StorageModule,
  ],
  controllers: [JobsController, JobSettingsController, JobSchedulesController],
  providers: [
    // The jobs reads take the job file store of the export detail, built as `JobStart` builds it
    // (design 5.1). The store opens a folder on its first use, so a missing root fails a detail
    // read with 503 rather than the application boot.
    {
      provide: JobsService,
      useFactory: (
        database: DatabaseService,
        configuration: ConfigurationService,
      ) =>
        new JobsService(database, {
          location: configuration.deployment?.artifacts.location ?? '',
          store: (location) => createJobFileStore({ location }),
        }),
      inject: [DatabaseService, ConfigurationService],
    },
    JobServiceProcess,
    JobSettingsService,
    // The schedule routes of slice 11a. Each SQL writer decides the authority, and the service
    // maps its refusal to one answer.
    {
      provide: JobSchedulesService,
      useFactory: (
        configuration: ConfigurationService,
        database: DatabaseService,
      ) => new JobSchedulesService(configuration, database),
      inject: [ConfigurationService, DatabaseService],
    },
    // One loader serves the pipeline reads, the reconcile, and the route switch of this module.
    {
      provide: JobDetailLoader,
      useFactory: (database: DatabaseService, storage: StorageService) =>
        new JobDetailLoader({
          database,
          transaction: (run) => database.transaction((client) => run(client)),
          storage,
        }),
      inject: [DatabaseService, StorageService],
    },
    {
      provide: JobDetailReads,
      useFactory: (
        database: DatabaseService,
        loader: JobDetailLoader,
        configuration: ConfigurationService,
      ) =>
        new JobDetailReads({
          database,
          loader,
          // The activity panel attaches the export purpose from jobConfig, so it reads the same
          // store as the JobsService factory above (review R6).
          location: configuration.deployment?.artifacts.location ?? '',
          store: (location) => createJobFileStore({ location }),
        }),
      inject: [DatabaseService, JobDetailLoader, ConfigurationService],
    },
    {
      provide: JobBatchCancel,
      useFactory: (database: DatabaseService, jobs: JobsService) =>
        new JobBatchCancel({ database, jobs }),
      inject: [DatabaseService, JobsService],
    },
    {
      provide: JobExecutionCancel,
      useFactory: (database: DatabaseService, jobs: JobsService) =>
        new JobExecutionCancel({ database, jobs }),
      inject: [DatabaseService, JobsService],
    },
    // The start path of the job execution pattern lives in JobStartModule, so this module and the
    // entity family modules share one provider.
    {
      provide: JobBatchReconcile,
      useFactory: (
        database: DatabaseService,
        jobs: JobsService,
        loader: JobDetailLoader,
        orchestration: OrchestrationService,
      ) => new JobBatchReconcile({ database, jobs, loader, orchestration }),
      inject: [
        DatabaseService,
        JobsService,
        JobDetailLoader,
        OrchestrationService,
      ],
    },
    {
      provide: JobRouteSwitch,
      useFactory: (
        jobs: JobsService,
        reads: JobDetailReads,
        batchCancel: JobBatchCancel,
        executionCancel: JobExecutionCancel,
        batchReconcile: JobBatchReconcile,
      ) =>
        new JobRouteSwitch({
          jobs,
          reads,
          batchCancel,
          executionCancel,
          batchReconcile,
        }),
      inject: [
        JobsService,
        JobDetailReads,
        JobBatchCancel,
        JobExecutionCancel,
        JobBatchReconcile,
      ],
    },
  ],
  exports: [JobsService],
})
export class JobsModule {}
