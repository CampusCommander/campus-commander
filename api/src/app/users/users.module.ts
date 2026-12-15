import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CacheModule } from '../cache/cache.module';
import { ConfigurationModule } from '../configuration/configuration.module';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseModule } from '../database/database.module';
import { JobStartModule } from '../jobs/job-start.module';
import { OrchestrationModule } from '../orchestration/orchestration.module';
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
  controllers: [UsersController],
  providers: [
    UsersService,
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
