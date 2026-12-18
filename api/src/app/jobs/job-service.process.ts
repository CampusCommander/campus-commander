import {
  Injectable,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { JOB_RELAY_MS, JobService } from './job-service';

/**
 * The relay timer of the one job service instance (design sections 3.6 and 6.5). The relay
 * delivers every publication row on its own timer and holds no orchestration.
 */
@Injectable()
export class JobServiceProcess
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  readonly jobs: JobService;
  private relayer?: ReturnType<typeof setInterval>;

  constructor(jobs: JobService) {
    this.jobs = jobs;
  }

  onApplicationBootstrap(): void {
    this.relayer = setInterval(() => {
      // The relay never rejects: a failed run keeps its rows for the next tick.
      void this.jobs.relay().catch(() => undefined);
    }, JOB_RELAY_MS);
    this.relayer.unref?.();
  }

  onApplicationShutdown(): void {
    clearInterval(this.relayer);
    this.relayer = undefined;
  }
}
