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
  jobExecutionsPageSchema,
  jobScheduleResponseSchema,
  jobTargetsPageSchema,
  type JobExecution,
  type JobSchedule,
  type JobScheduleBody,
  type JobTarget,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { JobReader, type JobRevisions } from './job-reader';
import { LiveFeeds, type LiveFeedSubscription } from './live-feeds';
import { type JobEventSource } from './job-stream';
import {
  isFullSyncSchedule,
  scheduleUnconfirmedMessage,
  scheduleWriteMessage,
  type ScheduleWriteKind,
} from './schedule-fields';

/** The result of one schedule write: confirmed, ignored, or refused/unconfirmed with copy. */
export type ScheduleWriteResult =
  | { status: 'confirmed' }
  | { status: 'ignored' }
  | { status: 'unconfirmed'; message: string }
  | { status: 'error'; message: string };

/** The Devices in each run card shows five rows a page (mockup 06). */
export const TARGETS_PAGE_SIZE = 5;
/** Runs from this schedule: the API caps one page at 100. */
export const RUNS_PAGE_SIZE = 100;

function refusalReason(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const reason = (value as { reason?: unknown }).reason;
  return typeof reason === 'string' ? reason : null;
}

/**
 * One schedule page. It reads the schedule by its display ID, the runs of its job, and
 * the bounded target devices. It follows the shared `job-changed` stream: every event
 * rereads the page.
 */
@Injectable({ providedIn: 'root' })
export class ScheduleDetailStore {
  private readonly auth = inject(AuthStore);
  private readonly feeds = inject(LiveFeeds);
  /** Opens the one live stream of the tab. Tests replace it. */
  eventSource: (url: string) => JobEventSource = (url) => new EventSource(url);

  readonly displayId = signal<string | null>(null);
  readonly schedule = signal<JobSchedule | null>(null);
  readonly loading = signal(true);
  readonly loaded = signal(false);
  readonly reading = signal(false);
  readonly refreshing = signal(false);
  readonly offline = signal(false);
  readonly stale = signal(false);
  readonly error = signal('');
  readonly missing = signal(false);
  /** The time of the latest accepted read or write; times on the page use it. */
  readonly observedAt = signal<Date>(new Date());

  readonly runs = signal<readonly JobExecution[]>([]);
  readonly runsMatching = signal(0);
  readonly runsLoading = signal(false);
  readonly runsError = signal('');

  readonly targets = signal<readonly JobTarget[]>([]);
  readonly targetsMatching = signal(0);
  readonly targetsLoading = signal(false);
  readonly targetsError = signal('');
  readonly targetShownIndex = signal(0);
  readonly targetRequestedIndex = signal(0);
  readonly targetsNextCursor = signal<string | null>(null);
  private readonly targetCursors = signal<readonly (string | null)[]>([null]);
  readonly targetsHasPrevious = computed(() => this.targetShownIndex() > 0);
  readonly targetsHasNext = computed(() => !!this.targetsNextCursor());

  /** A schedule write is in flight. */
  readonly busy = signal(false);

  private readonly reader = new JobReader(() => this.read());
  private subscription: LiveFeedSubscription | null = null;
  private mounted = false;
  private mountGeneration = 0;
  private streamWanted = false;
  private identity: string | null = null;
  private away = false;
  private epoch = 0;
  /** Increments when a confirmed write replaces the schedule, to fence older reads. */
  private writeVersion = 0;
  private writeToken: symbol | null = null;
  private targetsJobId: string | null = null;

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

  /** Schedule page mounted: open the stream and read the schedule and its tables. */
  async init(displayId: string): Promise<void> {
    this.mounted = true;
    this.mountGeneration++;
    if (this.displayId() !== displayId) this.reset(displayId, false);
    this.streamWanted = true;
    this.follow();
    if (!this.loaded()) this.loading.set(true);
    await this.reader.request();
  }

  /** Schedule page left: stop scheduled reads and close the stream. */
  leave(): void {
    this.mounted = false;
    this.mountGeneration++;
    this.streamWanted = false;
    this.reader.stop();
    this.subscription?.close();
    this.subscription = null;
    this.writeToken = null;
    this.busy.set(false);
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

  nextTargets(): void {
    if (this.targetsLoading()) return;
    const cursor = this.targetsNextCursor();
    if (!cursor) return;
    const index = this.targetShownIndex() + 1;
    const stack = this.targetCursors().slice(0, index);
    stack.push(cursor);
    this.targetCursors.set(stack);
    this.targetRequestedIndex.set(index);
    void this.readTargetsNow(index);
  }

  previousTargets(): void {
    if (this.targetsLoading()) return;
    const index = this.targetShownIndex() - 1;
    if (index < 0) return;
    this.targetRequestedIndex.set(index);
    void this.readTargetsNow(index);
  }

  async reloadTargets(): Promise<void> {
    await this.readTargetsNow(this.targetRequestedIndex());
  }

  async reloadRuns(): Promise<void> {
    const schedule = this.schedule();
    if (!schedule) return;
    const epoch = this.epoch;
    const identity = this.auth.session()?.identity.id ?? null;
    const current = () =>
      epoch === this.epoch &&
      (this.auth.session()?.identity.id ?? null) === identity;
    await this.readRuns(schedule, current);
  }

  /** Pause or Resume. It sends no body beyond the empty object and needs no confirmation. */
  async toggle(pause: boolean): Promise<ScheduleWriteResult> {
    return this.write(pause ? 'pause' : 'resume', 'toggle', undefined);
  }

  /** Edit changes timing only: the body carries the 11a rule fields alone. */
  async change(body: JobScheduleBody): Promise<ScheduleWriteResult> {
    return this.write('change', 'change', body);
  }

  async remove(): Promise<ScheduleWriteResult> {
    return this.write('delete', 'delete', undefined);
  }

  private async write(
    action: 'pause' | 'resume' | 'change' | 'delete',
    kind: ScheduleWriteKind,
    body: JobScheduleBody | undefined,
  ): Promise<ScheduleWriteResult> {
    const schedule = this.schedule();
    if (!schedule || this.busy()) return { status: 'ignored' };
    const displayId = schedule.displayId;
    const scheduleId = schedule.scheduleId;
    const jobDisplayId = schedule.job.displayId;
    const epoch = this.epoch;
    const mount = this.mountGeneration;
    const identity = this.auth.session()?.identity.id ?? null;
    const current = () =>
      this.mounted &&
      this.mountGeneration === mount &&
      this.epoch === epoch &&
      this.displayId() === displayId &&
      (this.auth.session()?.identity.id ?? null) === identity;
    const token = Symbol(displayId);
    this.writeToken = token;
    this.busy.set(true);
    try {
      const response = await this.auth.request(
        `/api/jobs/${encodeURIComponent(jobDisplayId)}/schedule/${action}`,
        body ?? {},
      );
      if (!current()) return { status: 'ignored' };
      if (response.ok) {
        if (kind === 'delete') return { status: 'confirmed' };
        const parsed = jobScheduleResponseSchema.safeParse(
          await response.json().catch(() => null),
        );
        if (!current()) return { status: 'ignored' };
        const next = parsed.success ? parsed.data.schedule : null;
        if (
          !next ||
          next.scheduleId !== scheduleId ||
          next.displayId !== displayId ||
          next.job.displayId !== jobDisplayId
        ) {
          this.stale.set(true);
          return {
            status: 'unconfirmed',
            message: scheduleUnconfirmedMessage(kind),
          };
        }
        this.writeVersion += 1;
        this.schedule.set(next);
        this.stale.set(false);
        this.observedAt.set(new Date());
        return { status: 'confirmed' };
      }
      const reason = refusalReason(await response.json().catch(() => null));
      if (!current()) return { status: 'ignored' };
      if (response.status === 403 || response.status === 404) {
        // Focus and open editors follow this answer, so the reread must settle first.
        await this.reader.requestSettled();
      }
      return {
        status: 'error',
        message: scheduleWriteMessage(response.status, reason, kind),
      };
    } catch {
      if (!current()) return { status: 'ignored' };
      return {
        status: 'error',
        message:
          kind === 'change'
            ? 'Cannot reach Campus Commander. The schedule did not save.'
            : kind === 'delete'
              ? 'Cannot reach Campus Commander. The schedule was not deleted.'
              : 'Cannot reach Campus Commander. The schedule did not change.',
      };
    } finally {
      if (this.writeToken === token) {
        this.writeToken = null;
        this.busy.set(false);
      }
    }
  }

  private reset(
    displayId: string | null = this.displayId(),
    reread = true,
  ): void {
    this.epoch++;
    this.reader.clear();
    if (displayId !== null) this.displayId.set(displayId);
    this.schedule.set(null);
    this.runs.set([]);
    this.runsMatching.set(0);
    this.runsLoading.set(false);
    this.runsError.set('');
    this.targets.set([]);
    this.targetsMatching.set(0);
    this.targetsLoading.set(false);
    this.targetsError.set('');
    this.targetsNextCursor.set(null);
    this.targetShownIndex.set(0);
    this.targetRequestedIndex.set(0);
    this.targetCursors.set([null]);
    this.targetsJobId = null;
    this.loading.set(true);
    this.loaded.set(false);
    this.reading.set(false);
    this.refreshing.set(false);
    this.offline.set(false);
    this.stale.set(false);
    this.error.set('');
    this.missing.set(false);
    this.writeToken = null;
    this.busy.set(false);
    if (reread && this.streamWanted) {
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

  /** One read of the schedule, its runs, and its current target page. */
  private async read(): Promise<JobRevisions | null> {
    const displayId = this.displayId();
    if (!displayId) return [];
    const epoch = this.epoch;
    const identity = this.auth.session()?.identity.id ?? null;
    const readWrite = this.writeVersion;
    const current = () =>
      epoch === this.epoch &&
      (this.auth.session()?.identity.id ?? null) === identity;
    /** A read that started before a confirmed write must not replace its answer. */
    const readCurrent = () => current() && this.writeVersion === readWrite;
    this.reading.set(true);
    try {
      let response: Response;
      try {
        response = await this.auth.request(
          `/api/job-schedules/${encodeURIComponent(displayId)}`,
        );
      } catch {
        if (!readCurrent()) return [];
        this.failed(true);
        return null;
      }
      if (!readCurrent()) return [];
      if (response.status === 404) {
        this.missingState();
        return [];
      }
      if (!response.ok) {
        this.failed(false);
        return null;
      }
      const parsed = jobScheduleResponseSchema.safeParse(
        await response.json().catch(() => null),
      );
      if (!readCurrent()) return [];
      if (!parsed.success) {
        this.failed(false);
        return null;
      }
      if (parsed.data.schedule === null) {
        this.missingState();
        return [];
      }
      const schedule = parsed.data.schedule;
      const jobChanged = this.targetsJobId !== schedule.job.displayId;
      this.schedule.set(schedule);
      this.observedAt.set(new Date());
      this.loaded.set(true);
      this.loading.set(false);
      this.missing.set(false);
      this.offline.set(false);
      this.stale.set(false);
      this.error.set('');
      if (jobChanged) {
        this.targetsJobId = schedule.job.displayId;
        this.runs.set([]);
        this.runsMatching.set(0);
        this.runsError.set('');
        this.targets.set([]);
        this.targetsMatching.set(0);
        this.targetsNextCursor.set(null);
        this.targetsError.set('');
        this.targetShownIndex.set(0);
        this.targetRequestedIndex.set(0);
        this.targetCursors.set([null]);
      }
      const runs = await this.readRuns(schedule, current);
      if (!current()) return [];
      if (runs === 'lost') return [];
      if (isFullSyncSchedule(schedule.job)) {
        this.targets.set([]);
        this.targetsMatching.set(0);
        this.targetsNextCursor.set(null);
        this.targetsLoading.set(false);
        this.targetsError.set('');
      } else {
        const targets = await this.readTargets(
          schedule,
          current,
          jobChanged ? 0 : this.targetRequestedIndex(),
        );
        if (!current()) return [];
        if (targets === 'lost') return [];
      }
      if (!current()) return [];
      return [
        {
          jobId: schedule.scheduleId,
          revision: Date.parse(schedule.changedAt) || 1,
        },
      ];
    } finally {
      this.reading.set(false);
    }
  }

  private async readRuns(
    schedule: JobSchedule,
    current: () => boolean,
  ): Promise<'loaded' | 'failed' | 'lost'> {
    this.runsLoading.set(true);
    this.runsError.set('');
    try {
      const response = await this.auth.request(
        `/api/jobs/${encodeURIComponent(
          schedule.job.displayId,
        )}/executions?limit=${RUNS_PAGE_SIZE}`,
      );
      if (!current()) return 'failed';
      if (response.status === 404) {
        this.missingState();
        return 'lost';
      }
      if (!response.ok) {
        this.runsError.set('Runs are unavailable.');
        return 'failed';
      }
      const parsed = jobExecutionsPageSchema.safeParse(
        await response.json().catch(() => null),
      );
      if (!current()) return 'failed';
      if (!parsed.success) {
        this.runsError.set('Runs are unavailable.');
        return 'failed';
      }
      this.runs.set(parsed.data.executions);
      this.runsMatching.set(parsed.data.matching);
      return 'loaded';
    } catch {
      if (current()) this.runsError.set('Runs are unavailable.');
      return 'failed';
    } finally {
      if (current()) this.runsLoading.set(false);
    }
  }

  private async readTargetsNow(index: number): Promise<void> {
    const schedule = this.schedule();
    if (!schedule) return;
    const epoch = this.epoch;
    const identity = this.auth.session()?.identity.id ?? null;
    const current = () =>
      epoch === this.epoch &&
      (this.auth.session()?.identity.id ?? null) === identity;
    await this.readTargets(schedule, current, index);
  }

  private async readTargets(
    schedule: JobSchedule,
    current: () => boolean,
    index: number,
  ): Promise<'loaded' | 'failed' | 'lost'> {
    this.targetsLoading.set(true);
    this.targetsError.set('');
    const params = new URLSearchParams();
    params.set('limit', String(TARGETS_PAGE_SIZE));
    const cursor = this.targetCursors()[index] ?? null;
    if (cursor) params.set('cursor', cursor);
    try {
      const response = await this.auth.request(
        `/api/jobs/${encodeURIComponent(
          schedule.job.displayId,
        )}/targets?${params.toString()}`,
      );
      if (!current()) return 'failed';
      if (response.status === 404) {
        this.missingState();
        return 'lost';
      }
      if (!response.ok) {
        this.targetsError.set('Devices are unavailable.');
        return 'failed';
      }
      const parsed = jobTargetsPageSchema.safeParse(
        await response.json().catch(() => null),
      );
      if (!current()) return 'failed';
      if (!parsed.success) {
        this.targetsError.set('Devices are unavailable.');
        return 'failed';
      }
      this.targets.set(parsed.data.targets);
      this.targetsMatching.set(parsed.data.matching);
      this.targetsNextCursor.set(parsed.data.nextCursor);
      this.targetShownIndex.set(index);
      this.targetRequestedIndex.set(index);
      return 'loaded';
    } catch {
      if (current()) this.targetsError.set('Devices are unavailable.');
      return 'failed';
    } finally {
      if (current()) this.targetsLoading.set(false);
    }
  }

  private failed(offline: boolean): void {
    this.loading.set(false);
    this.offline.set(offline);
    if (!this.schedule()) {
      this.error.set('Schedule details are unavailable.');
      this.stale.set(false);
    } else {
      this.error.set('');
      this.stale.set(!offline);
    }
  }

  private missingState(): void {
    this.missing.set(true);
    this.loading.set(false);
    this.loaded.set(false);
    this.reading.set(false);
    this.refreshing.set(false);
    this.schedule.set(null);
    this.runs.set([]);
    this.runsMatching.set(0);
    this.runsLoading.set(false);
    this.runsError.set('');
    this.targets.set([]);
    this.targetsMatching.set(0);
    this.targetsLoading.set(false);
    this.targetsError.set('');
    this.targetsNextCursor.set(null);
    this.targetShownIndex.set(0);
    this.targetRequestedIndex.set(0);
    this.targetCursors.set([null]);
    this.targetsJobId = null;
    this.error.set('');
    this.stale.set(false);
    this.offline.set(false);
    this.writeToken = null;
    this.busy.set(false);
  }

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
