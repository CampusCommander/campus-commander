import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ConfigurationModule } from '../configuration/configuration.module';
import { DatabaseModule } from '../database/database.module';
import { DatabaseService } from '../database/database.service';
import { AuditRecordsController } from './audit-records.controller';
import { AuditRecordsService } from './audit-records';

@Module({
  // Card 14 adds the report controller and its service to this module.
  imports: [AuthModule, ConfigurationModule, DatabaseModule],
  controllers: [AuditRecordsController],
  providers: [
    {
      provide: AuditRecordsService,
      useFactory: (database: DatabaseService) =>
        new AuditRecordsService(database),
      inject: [DatabaseService],
    },
  ],
})
export class AuditModule {}
