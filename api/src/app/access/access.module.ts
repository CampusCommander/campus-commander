import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ConfigurationModule } from '../configuration/configuration.module';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseModule } from '../database/database.module';
import { DatabaseService } from '../database/database.service';
import { AccessController } from './access.controller';
import { AccessService } from './access.service';
import { OrgUnitRefresh } from './org-unit-refresh';
import { JobStart } from '../jobs/job-start';
import { JobStartModule } from '../jobs/job-start.module';
import { createOrgUnitRefreshPort } from './org-unit-refresh-port';

/**
 * The access routes of S1-B5. AuthModule provides the AuthService that AuthGuard resolves, and
 * ConfigurationModule provides the ConfigurationService of the guard and of the reads. The
 * refresh takes the database, the credential cipher of the device write store, and the Google
 * device reader behind one port.
 */
@Module({
  imports: [AuthModule, ConfigurationModule, DatabaseModule, JobStartModule],
  controllers: [AccessController],
  providers: [
    AccessService,
    {
      provide: OrgUnitRefresh,
      useFactory: (
        database: DatabaseService,
        configuration: ConfigurationService,
        jobStart: JobStart,
      ) =>
        new OrgUnitRefresh(
          createOrgUnitRefreshPort(database, configuration, jobStart),
        ),
      inject: [DatabaseService, ConfigurationService, JobStart],
    },
  ],
})
export class AccessModule {}
