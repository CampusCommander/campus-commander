import { Module } from '@nestjs/common';
import { ConfigurationModule } from '../configuration/configuration.module';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseModule } from '../database/database.module';
import { DatabaseService } from '../database/database.service';
import { OrchestrationModule } from '../orchestration/orchestration.module';
import { OrchestrationService } from '../orchestration/orchestration.service';
import { JobStart } from './job-start';

/**
 * The API start path of the job execution pattern (design 6.4). A family module imports this
 * module to start a job of its own types, so `DevicesModule` and `UsersModule` reach `JobStart`
 * without importing `JobsModule` (which imports `DevicesModule`).
 */
@Module({
  imports: [ConfigurationModule, DatabaseModule, OrchestrationModule],
  providers: [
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
  ],
  exports: [JobStart],
})
export class JobStartModule {}
