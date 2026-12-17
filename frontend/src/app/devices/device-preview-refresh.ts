import { Injectable, inject } from '@angular/core';
import { jobDetailSchema, jobEventSchema } from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import type { JobEventSource } from '../jobs/job-stream';
import { LiveFeeds, type LiveFeedSubscription } from '../jobs/live-feeds';
import { isTerminalJobStatus } from '../users/user-attribute-edit-flow';
/** Follows the refresh job of a stale preview through the shared `/api/events` feed. */
@Injectable({ providedIn: 'root' })
export class DevicePreviewRefresh {
  private readonly feeds = inject(LiveFeeds);
  private readonly auth = inject(AuthStore);
  eventSource: ((url: string) => JobEventSource) | null =
    typeof EventSource === 'undefined' ? null : (url) => new EventSource(url);
  private subscription: LiveFeedSubscription | null = null;
  private generation = 0;
  follow(jobId: string, onSettled: () => void): void {
    this.stop();
    const open = this.eventSource;
    if (!open) return;
    const generation = this.generation;
    let settled = false;
    this.subscription = this.feeds.subscribe('/api/events', {
      open: () => open('/api/events'),
      events: ['job-changed'],
      opened: () => undefined,
      changed: (data) => {
        void this.handle(generation, jobId, data, () => {
          if (settled) return;
          settled = true;
          this.stop();
          onSettled();
        });
      },
    });
  }
  stop(): void {
    this.generation += 1;
    this.subscription?.close();
    this.subscription = null;
  }
  private async handle(
    generation: number,
    jobId: string,
    data: string,
    settled: () => void,
  ): Promise<void> {
    if (generation !== this.generation) return;
    let event;
    try {
      event = jobEventSchema.safeParse(JSON.parse(data));
    } catch {
      return;
    }
    if (!event.success || event.data.jobId !== jobId) return;
    let status: string | null = null;
    try {
      const response = await this.auth.request(
        `/api/jobs/${encodeURIComponent(event.data.displayId)}`,
      );
      const body: unknown = await response.json().catch(() => null);
      const job = response.ok ? jobDetailSchema.safeParse(body) : null;
      status = job?.success ? job.data.status : null;
    } catch {
      status = null;
    }
    if (generation !== this.generation) return;
    if (status === null || !isTerminalJobStatus(status)) return;
    settled();
  }
}
