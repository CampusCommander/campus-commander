import { createJobFileStore } from '@campus/job-files';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CacheModule } from '../cache/cache.module';
import { CacheService } from '../cache/cache.service';
import { ConfigurationModule } from '../configuration/configuration.module';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseModule } from '../database/database.module';
import { DatabaseService } from '../database/database.service';
import { exportFiles } from '../devices/device-exports';
import { importFiles } from '../devices/device-imports';
import { JobStartModule } from '../jobs/job-start.module';
import { JobStart } from '../jobs/job-start';
import { OrchestrationModule } from '../orchestration/orchestration.module';
import { UserExportsController } from './user-exports.controller';
import { UserExports } from './user-exports';
import { UserImportsController } from './user-imports.controller';
import { UserImports } from './user-imports';
import { UserImportExecute } from './user-import-execute';
import { UserPasswordResets } from './user-password-resets';
import { UserPasswordResetsController } from './user-password-resets.controller';
import { UserPreviewFiles } from './user-preview-files';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  imports: [
    AuthModule,
    CacheModule,
    ConfigurationModule,
    DatabaseModule,
    JobStartModule,
    OrchestrationModule,
  ],
  controllers: [
    UsersController,
    UserExportsController,
    UserImportsController,
    UserPasswordResetsController,
  ],
  providers: [
    UsersService,
    {
      // The export start writes its jobConfig and starts its flow through the job start seam, and
      // the file route reads the export file from the job folder. The factory only holds the
      // location, so the store opens on the first file read or write and the built API starts with
      // no deployment configuration (as on Devices).
      provide: UserExports,
      useFactory: (
        database: DatabaseService,
        cache: CacheService,
        jobStart: JobStart,
        users: UsersService,
        configuration: ConfigurationService,
      ) =>
        new UserExports(
          database,
          cache,
          exportFiles(
            configuration.deployment?.artifacts.location ?? '',
            (location) => createJobFileStore({ location }),
          ),
          jobStart,
          users,
          configuration.jobBatchConcurrency,
        ),
      inject: [
        DatabaseService,
        CacheService,
        JobStart,
        UsersService,
        ConfigurationService,
      ],
    },
    {
      // The user import routes write and read the job folder and start their flow through the job
      // start seam. The factory only holds the location, so the store opens on first use and the
      // built API starts with no deployment configuration (as on Devices).
      provide: UserImports,
      useFactory: (
        database: DatabaseService,
        jobStart: JobStart,
        configuration: ConfigurationService,
      ) =>
        new UserImports(
          database,
          importFiles(
            configuration.deployment?.artifacts.location ?? '',
            (location) => createJobFileStore({ location }),
          ),
          jobStart,
        ),
      inject: [DatabaseService, JobStart, ConfigurationService],
    },
    {
      // Execute of a user import plan runs its compare before the access lock and writes both
      // import files before the write transaction. The factory only holds the location, so the
      // store opens on first use and the built API starts with no deployment configuration.
      provide: UserImportExecute,
      useFactory: (
        database: DatabaseService,
        jobStart: JobStart,
        configuration: ConfigurationService,
      ) =>
        new UserImportExecute(
          database,
          jobStart,
          importFiles(
            configuration.deployment?.artifacts.location ?? '',
            (location) => createJobFileStore({ location }),
          ),
        ),
      inject: [DatabaseService, JobStart, ConfigurationService],
    },
    {
      provide: UserPasswordResets,
      // The factory opens no key and no connection. The first reset reads the key.
      useFactory: (
        database: DatabaseService,
        configuration: ConfigurationService,
      ) => new UserPasswordResets(database, configuration),
      inject: [DatabaseService, ConfigurationService],
    },
    {
      provide: UserPreviewFiles,
      // The factory only holds the location. The store creates folders on the first read or
      // write, so the built API starts with no deployment configuration (slice 8a guard).
      useFactory: (configuration: ConfigurationService) =>
        new UserPreviewFiles(
          configuration.deployment?.artifacts.location ?? '',
        ),
      inject: [ConfigurationService],
    },
  ],
  // Card K9 builds the users feed on this service.
  exports: [UsersService],
})
export class UsersModule {}
