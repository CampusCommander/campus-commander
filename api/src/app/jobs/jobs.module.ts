import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CacheModule } from '../cache/cache.module';
import { ConfigurationModule } from '../configuration/configuration.module';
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
import { JobRouteSwitch } from './job-route-switch';
import { JobServiceModule } from './job-service.module';
import { JobServiceProcess } from './job-service.process';
import { JobSettingsController } from './job-settings.controller';
import { JobSettingsService } from './job-settings.service';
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
    OrchestrationModule,
    StorageModule,
  ],
  controllers: [JobsController, JobSettingsController],
  providers: [
    JobsService,
    JobServiceProcess,
    JobSettingsService,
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
      useFactory: (database: DatabaseService, loader: JobDetailLoader) =>
        new JobDetailReads({ database, loader }),
      inject: [DatabaseService, JobDetailLoader],
    },
    {
      provide: JobBatchCancel,
      useFactory: (database: DatabaseService, jobs: JobsService) =>
        new JobBatchCancel({ database, jobs }),
      inject: [DatabaseService, JobsService],
    },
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
        batchReconcile: JobBatchReconcile,
      ) => new JobRouteSwitch({ jobs, reads, batchCancel, batchReconcile }),
      inject: [JobsService, JobDetailReads, JobBatchCancel, JobBatchReconcile],
    },
  ],
  exports: [JobsService],
})
export class JobsModule {}
