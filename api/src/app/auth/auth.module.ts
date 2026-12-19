import { GoogleConnectionController } from './google-connection.controller';
import { GoogleConnectionListener } from './google-connection.listener';
import { GoogleConnectionService } from './google-connection.service';
import { SchoolReferencesController } from './school-references.controller';
import { SchoolsController } from './schools.controller';
import { SchoolsService } from './schools.service';
import { CustomerSettingsController } from './customer-settings.controller';
import { CustomerSettingsService } from './customer-settings.service';
import { CustomerTimeZoneController } from './customer-time-zone.controller';
import { CustomerTimeZoneService } from './customer-time-zone.service';
import { Module } from '@nestjs/common';
import { ConfigurationModule } from '../configuration/configuration.module';
import { DatabaseModule } from '../database/database.module';
import { CacheModule } from '../cache/cache.module';
import { AuthService } from './auth.service';
import { AuthGuard } from './auth.guard';
import { AuthController } from './auth.controller';
import { EnrollmentService } from './enrollment.service';
import { InvitationService } from './invitation.service';
import { InvitationController } from './invitation.controller';
import { PlatformAccessController } from './platform-access.controller';
import { PlatformAccessService } from './platform-access.service';

@Module({
  imports: [ConfigurationModule, DatabaseModule, CacheModule],
  controllers: [
    SchoolReferencesController,
    SchoolsController,
    CustomerSettingsController,
    CustomerTimeZoneController,
    GoogleConnectionController,
    AuthController,
    InvitationController,
    PlatformAccessController,
  ],
  providers: [
    SchoolsService,
    CustomerSettingsService,
    CustomerTimeZoneService,
    GoogleConnectionListener,
    GoogleConnectionService,
    AuthService,
    AuthGuard,
    EnrollmentService,
    InvitationService,
    PlatformAccessService,
  ],
  exports: [
    AuthService,
    AuthGuard,
    EnrollmentService,
    GoogleConnectionListener,
    GoogleConnectionService,
    CustomerTimeZoneService,
  ],
})
export class AuthModule {}
