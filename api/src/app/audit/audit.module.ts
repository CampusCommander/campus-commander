import { Module } from '@nestjs/common';
import { createJobFileStore } from '@campus/job-files';
import { AuthModule } from '../auth/auth.module';
import { ConfigurationModule } from '../configuration/configuration.module';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseModule } from '../database/database.module';
import { DatabaseService } from '../database/database.service';
import { JobStart } from '../jobs/job-start';
import { JobStartModule } from '../jobs/job-start.module';
import { AuditReportsController } from './audit-reports.controller';
import { AuditReportsService, reportFiles } from './audit-reports';
import { AuditRecordsController } from './audit-records.controller';
import { AuditRecordsService } from './audit-records';

@Module({
  imports: [
    AuthModule,
    ConfigurationModule,
    DatabaseModule,
    JobStartModule,
  ],
  controllers: [AuditRecordsController, AuditReportsController],
  providers: [
    {
      provide: AuditRecordsService,
      useFactory: (database: DatabaseService) =>
        new AuditRecordsService(database),
      inject: [DatabaseService],
    },
    {
      provide: AuditReportsService,
      useFactory: (
        database: DatabaseService,
        launch: JobStart,
        configuration: ConfigurationService,
      ) =>
        new AuditReportsService({
          database,
          launch,
          location: configuration.deployment?.artifacts.location ?? '',
          store: (location) => createJobFileStore({ location }),
        }),
      inject: [DatabaseService, JobStart, ConfigurationService],
    },
  ],
})
export class AuditModule {}