import {
  Injectable,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { JOB_RELAY_MS, JobService } from './job-service';

/**
 * The timer of the one job service instance (design sections 3.6 and 6.5). The relay delivers every
 * publication row, and the settlement ends each lost password reset (S4 design section 3.5). It
 * holds no orchestration.
 */
@Injectable()
export class JobServiceProcess
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  readonly jobs: JobService;
  private relayer?: ReturnType<typeof setTimeout>;

  constructor(jobs: JobService) {
    this.jobs = jobs;
  }

  onApplicationBootstrap(): void {
    this.relayer = setInterval(() => {
      // The two calls run side by side, so a slow or failed one never stops the other. A failed run
      // keeps its rows for the next tick.
      void this.jobs.relay().catch(() => undefined);
      void this.jobs.settleLostPasswordResets().catch(() => undefined);
    }, JOB_RELAY_MS);
    this.relayer.unref?.();
  }

  onApplicationShutdown(): void {
    clearInterval(this.relayer);
    this.relayer = undefined;
  }
}
