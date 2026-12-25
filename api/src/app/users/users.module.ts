import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CacheModule } from '../cache/cache.module';
import { ConfigurationModule } from '../configuration/configuration.module';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseModule } from '../database/database.module';
import { DatabaseService } from '../database/database.service';
import { JobStartModule } from '../jobs/job-start.module';
import { OrchestrationModule } from '../orchestration/orchestration.module';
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
  controllers: [UsersController, UserPasswordResetsController],
  providers: [
    UsersService,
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
