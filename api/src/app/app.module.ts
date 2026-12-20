import { DynamicModule, Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { BootstrapController } from './bootstrap.controller';
import { HealthController } from './health/health.controller';
import {
  createReadinessChecks,
  READINESS_CHECKS,
  ReadinessService,
} from './health/readiness';
import { STARTUP_RUNTIME, StartupRuntimeLifecycle } from './startup-runtime';
import type { StartupRuntime } from './startup-runtime.contract';
import { AuthModule } from './auth/auth.module';
import { AccessModule } from './access/access.module';
import { AuditModule } from './audit/audit.module';
import { ConfigurationModule } from './configuration/configuration.module';
import { DiagnosticsModule } from './diagnostics/diagnostics.module';
import { DevicesModule } from './devices/devices.module';
import { DriveModule } from './drive/drive.module';
import { EventsModule } from './events/events.module';
import { JobsModule } from './jobs/jobs.module';
import { UsersModule } from './users/users.module';

@Module({
  imports: [
    ConfigurationModule,
    AuthModule,
    AccessModule,
    AuditModule,
    DiagnosticsModule,
    DevicesModule,
    DriveModule,
    EventsModule,
    JobsModule,
    UsersModule,
  ],
  controllers: [AppController, BootstrapController, HealthController],
})
export class AppModule {
  static register(runtime: StartupRuntime | undefined): DynamicModule {
    return {
      module: AppModule,
      providers: [
        AppService,
        ReadinessService,
        StartupRuntimeLifecycle,
        { provide: STARTUP_RUNTIME, useValue: runtime },
        { provide: READINESS_CHECKS, useValue: createReadinessChecks(runtime) },
      ],
      exports: [READINESS_CHECKS, ReadinessService],
    };
  }
}
