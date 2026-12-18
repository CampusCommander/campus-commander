import { Module } from '@nestjs/common';
import { CacheService } from '../cache/cache.service';
import { CacheModule } from '../cache/cache.module';
import { DatabaseService } from '../database/database.service';
import { DatabaseModule } from '../database/database.module';
import { JobService } from './job-service';

/** The one job service instance of the API process (design section 6.5). JobsModule hosts its timer. */
@Module({
  imports: [CacheModule, DatabaseModule],
  providers: [
    {
      provide: JobService,
      useFactory: (database: DatabaseService, cache: CacheService) =>
        new JobService({ database, cache }),
      inject: [DatabaseService, CacheService],
    },
  ],
  exports: [JobService],
})
export class JobServiceModule {}
