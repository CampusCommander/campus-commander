import { Module } from '@nestjs/common';
import { createJobFileStore } from '@campus/job-files';
import { AuthModule } from '../auth/auth.module';
import { CacheModule } from '../cache/cache.module';
import { CacheService } from '../cache/cache.service';
import { ConfigurationModule } from '../configuration/configuration.module';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseModule } from '../database/database.module';
import { DatabaseService } from '../database/database.service';
import { DirectorySync } from '../jobs/directory-sync';
import { JobStart } from '../jobs/job-start';
import { JobStartModule } from '../jobs/job-start.module';
import { AccessController } from './access.controller';
import { AccessService } from './access.service';
import { OrgUnitRefresh } from './org-unit-refresh';
import { createOrgUnitRefreshPort } from './org-unit-refresh-port';
import { RunningJobCounts } from './running-job-counts';

/**
 * The access routes of S1-B5. AuthModule provides the AuthService that AuthGuard resolves, and
 * ConfigurationModule provides the ConfigurationService of the guard and of the reads. The
 * directory sync owns the Redis claim, the start through `JobStart.start`, and the bounded wait;
 * it reads no Google value and holds no credential.
 */
@Module({
  imports: [
    AuthModule,
    CacheModule,
    ConfigurationModule,
    DatabaseModule,
    JobStartModule,
  ],
  controllers: [AccessController],
  providers: [
    {
      provide: DirectorySync,
      useFactory: (
        database: DatabaseService,
        cache: CacheService,
        jobStart: JobStart,
      ) => new DirectorySync({ database, cache, jobStart }),
      inject: [DatabaseService, CacheService, JobStart],
    },
    {
      provide: RunningJobCounts,
      useFactory: (
        configuration: ConfigurationService,
        database: DatabaseService,
      ) =>
        new RunningJobCounts(
          (text, values) => database.connection.query(text, values),
          () =>
            createJobFileStore({
              location: configuration.deployment?.artifacts.location ?? '',
            }),
        ),
      inject: [ConfigurationService, DatabaseService],
    },
    {
      provide: AccessService,
      useFactory: (
        configuration: ConfigurationService,
        database: DatabaseService,
        directorySync: DirectorySync,
        runningJobCounts: RunningJobCounts,
      ) =>
        new AccessService(
          configuration,
          database,
          directorySync,
          runningJobCounts,
        ),
      inject: [
        ConfigurationService,
        DatabaseService,
        DirectorySync,
        RunningJobCounts,
      ],
    },
    {
      provide: OrgUnitRefresh,
      useFactory: (database: DatabaseService, directorySync: DirectorySync) =>
        new OrgUnitRefresh(createOrgUnitRefreshPort(database, directorySync)),
      inject: [DatabaseService, DirectorySync],
    },
  ],
})
export class AccessModule {}
