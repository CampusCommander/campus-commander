import {
  Injectable,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  jobEventSchema,
  jobRequestersSchema,
  jobScheduleListSchema,
  type JobPerson,
  type JobScheduleList,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { JobReader, type JobRevisions } from './job-reader';
import { LiveFeeds, type LiveFeedSubscription } from './live-feeds';
import { type JobEventSource } from './job-stream';
import {
  sameScheduleFilters,
  scheduleFilterQuery,
  type ScheduleFilter,
} from './schedule-fields';

/** Rows per page. The API caps a page at 100. */
export const SCHEDULES_PAGE_SIZE = 50;

/** The Schedules tab message when the list cannot load. */
export const SCHEDULES_UNAVAILABLE = 'Schedule state is unavailable.';

/**
 * The Schedules tab state. It copies the read, paging, failure, and identity rules of
 * `JobsStore` (section 3.4) and reads `GET /api/job-schedules` through `JobReader`.
 */
@Injectable({ providedIn: 'root' })
export class SchedulesStore {
  private readonly auth = inject(AuthStore);
  private readonly feeds = inject(LiveFeeds);
  /** Opens the one live stream of the tab. Tests replace it. */
  eventSource: (url: string) => JobEventSource = (url) => new EventSource(url);

  readonly filters = signal<ScheduleFilter[]>([]);
  /** The Sync schedules tab of Job settings reads the seeded `system` schedules alone. */
  readonly systemOnly = signal(false);
  readonly page = signal<JobScheduleList | null>(null);
  readonly loading = signal(true);
  readonly loaded = signal(false);
  readonly reading = signal(false);
  readonly refreshing = signal(false);
  readonly offline = signal(false);
  readonly stale = signal(false);
  readonly error = signal('');
  /** The list answered 503 `connection-required`: the customer has no Google connection. */
  readonly connectionRequired = signal(false);
  readonly pageIndex = signal(0);
  /** The page whose rows are shown. It trails pageIndex until the next page arrives. */
  readonly shownIndex = signal(0);
  readonly navigating = signal(false);
  private readonly cursors = signal<readonly (string | null)[]>([null]);
  readonly hasPrevious = computed(() => this.shownIndex() > 0);
  readonly hasNext = computed(() => !!this.page()?.nextCursor);

  private readonly reader = new JobReader(() => this.read());
  /** The tab's shared jobs connection. The last store to leave closes it. */
  private subscription: LiveFeedSubscription | null = null;
  private streamWanted = false;
  /** Increments on a query change. A late answer for the old query is dropped. */
  private queryRevision = 0;
  /** Increments on sign-in by another person. Late answers for the old person are dropped. */
  private epoch = 0;
  private identity: string | null = null;
  /** The session ended. The same person can resume it. */
  private away = false;

  constructor() {
    effect(() => {
      const identity = this.auth.session()?.identity.id ?? null;
      untracked(() => {
        if (identity === null) {
          this.away = this.identity !== null;
          return;
        }
        const resumed = this.away && identity === this.identity;
        this.away = false;
        if (this.identity !== null && identity !== this.identity) this.reset();
        this.identity = identity;
        if (resumed) this.resume();
      });
    });
  }

  /** Schedules mounted: open the stream and read the current page. */
  async init(): Promise<void> {
    this.streamWanted = true;
    this.follow();
    if (!this.loaded()) this.loading.set(true);
    await this.reader.request();
  }

  /** Schedules left: stop scheduled reads and close the stream. The query and page stay. */
  leave(): void {
    this.streamWanted = false;
    this.reader.stop();
    this.subscription?.close();
    this.subscription = null;
  }

  async refresh(): Promise<void> {
    if (this.refreshing()) return;
    this.refreshing.set(true);
    try {
      await this.reader.request();
    } finally {
      this.refreshing.set(false);
    }
  }

  /** A filter change starts a new query at its first page. */
  setFilters(filters: ScheduleFilter[]): void {
    if (sameScheduleFilters(filters, this.filters())) return;
    this.filters.set(filters);
    this.queryRevision++;
    this.page.set(null);
    this.loaded.set(false);
    this.loading.set(true);
    this.error.set('');
    this.connectionRequired.set(false);
    this.stale.set(false);
    this.navigating.set(false);
    this.pageIndex.set(0);
    this.shownIndex.set(0);
    this.cursors.set([null]);
    void this.reader.request();
  }

  clearFilters(): void {
    this.setFilters([]);
  }

  next(): void {
    if (this.reading() || this.navigating()) return;
    const cursor = this.page()?.nextCursor;
    if (!cursor) return;
    const index = this.shownIndex() + 1;
    const stack = this.cursors().slice(0, index);
    stack.push(cursor);
    this.cursors.set(stack);
    this.go(index);
  }

  previous(): void {
    if (this.reading() || this.navigating()) return;
    const index = this.shownIndex() - 1;
    if (index < 0) return;
    this.go(index);
  }

  private go(index: number): void {
    this.pageIndex.set(index);
    this.navigating.set(true);
    this.queryRevision++;
    void this.reader.request();
  }

  /** The Created by autocomplete reuses the requesters endpoint. */
  async requesters(query: string): Promise<JobPerson[] | null> {
    try {
      const response = await this.auth.request(
        `/api/jobs/requesters?query=${encodeURIComponent(query)}&limit=20`,
      );
      if (!response.ok) return null;
      return jobRequestersSchema.parse(await response.json()).requesters;
    } catch {
      return null;
    }
  }

  private reset(): void {
    this.epoch++;
    this.queryRevision++;
    this.reader.clear();
    this.filters.set([]);
    this.page.set(null);
    this.loading.set(true);
    this.loaded.set(false);
    this.refreshing.set(false);
    this.offline.set(false);
    this.stale.set(false);
    this.error.set('');
    this.connectionRequired.set(false);
    this.navigating.set(false);
    this.pageIndex.set(0);
    this.shownIndex.set(0);
    this.cursors.set([null]);
    if (this.streamWanted) {
      this.subscription?.restart();
      void this.reader.request();
    }
  }

  private resume(): void {
    if (!this.streamWanted) return;
    if (!this.subscription) this.follow();
    else this.subscription.resume();
  }

  private follow(): void {
    if (this.subscription) return;
    this.subscription = this.feeds.subscribe('/api/events', {
      open: () => this.eventSource('/api/events'),
      events: ['job-changed'],
      opened: () => this.reader.opened(),
      changed: (data) => this.onEvent(data),
    });
  }

  /** One read of the current query. The server order is kept. */
  private async read(): Promise<JobRevisions | null> {
    const revision = this.queryRevision;
    const epoch = this.epoch;
    const index = this.pageIndex();
    const cursor = this.cursors()[index] ?? null;
    const query = scheduleFilterQuery(
      this.filters(),
      cursor,
      this.systemOnly(),
    );
    const path = query
      ? `/api/job-schedules?${query}&limit=${SCHEDULES_PAGE_SIZE}`
      : `/api/job-schedules?limit=${SCHEDULES_PAGE_SIZE}`;
    this.reading.set(true);
    try {
      const response = await this.auth.request(path);
      if (epoch !== this.epoch || revision !== this.queryRevision) return [];
      if (!response.ok) {
        if (response.status === 503) {
          const refusal: unknown = await response.json().catch(() => null);
          if (epoch !== this.epoch || revision !== this.queryRevision)
            return [];
          if (
            refusal !== null &&
            typeof refusal === 'object' &&
            (refusal as { reason?: unknown }).reason === 'connection-required'
          ) {
            this.connectionRequired.set(true);
            this.loading.set(false);
            this.offline.set(false);
            this.stale.set(!!this.page());
            this.error.set('');
            return null;
          }
        }
        this.failed(false);
        return null;
      }
      let list: JobScheduleList;
      try {
        list = jobScheduleListSchema.parse(await response.json());
      } catch {
        if (epoch !== this.epoch || revision !== this.queryRevision) return [];
        this.failed(false);
        return null;
      }
      if (epoch !== this.epoch || revision !== this.queryRevision) return [];
      this.page.set(list);
      this.loaded.set(true);
      this.loading.set(false);
      this.offline.set(false);
      this.stale.set(false);
      this.error.set('');
      this.connectionRequired.set(false);
      this.shownIndex.set(index);
      return list.schedules.map((schedule) => ({
        jobId: schedule.scheduleId,
        revision: Date.parse(schedule.changedAt) || 1,
      }));
    } catch {
      if (epoch !== this.epoch || revision !== this.queryRevision) return [];
      this.failed(true);
      return null;
    } finally {
      this.reading.set(false);
      if (revision === this.queryRevision) this.navigating.set(false);
    }
  }

  private failed(offline: boolean): void {
    this.loading.set(false);
    this.offline.set(offline);
    this.connectionRequired.set(false);
    if (!this.page()) {
      this.error.set(SCHEDULES_UNAVAILABLE);
      this.stale.set(false);
    } else {
      this.error.set('');
      this.stale.set(!offline);
    }
  }

  /**
   * A `job-changed` event carries the job UUID, and a schedule row carries its schedule
   * ID, so each event rereads the shown Schedules page.
   */
  private onEvent(data: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (jobEventSchema.safeParse(parsed).success) this.reader.invalidate();
  }
}
