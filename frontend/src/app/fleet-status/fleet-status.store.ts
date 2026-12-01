import {
  Injectable,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  deviceFleetStatusSchema,
  deviceStreamEventSchema,
  deviceSyncStateSchema,
  type DeviceFleetStatus,
  type DeviceSyncState,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { refreshStartFailureText } from '../devices/device-refresh-messages';
import {
  devicesReadable,
  type DeviceEventSource,
} from '../devices/devices.store';
import { LiveFeeds, type LiveFeedSubscription } from '../jobs/live-feeds';

/** The route failure of the count read (Scope 6). */
export const FLEET_STATUS_LOAD_FAILURE = 'The device counts did not load.';

/**
 * The counts of the Fleet Status page. One read of `GET /api/devices/fleet-status` answers the
 * header and the three device sections; the built full sync route starts a refresh. A
 * `full-sync` event and a replaced connection reload the answer (E9).
 */
@Injectable({ providedIn: 'root' })
export class FleetStatusStore {
  private readonly auth = inject(AuthStore);
  private readonly feeds = inject(LiveFeeds);
  /** Opens the one live stream of the tab. Tests replace it. */
  eventSource: (url: string) => DeviceEventSource = (url) =>
    new EventSource(url);
  /** The browser time zone of the answer's cutoffs. Tests replace it. */
  timeZone: () => string = () =>
    Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

  readonly answer = signal<DeviceFleetStatus | null>(null);
  readonly sync = computed<DeviceSyncState | null>(
    () => this.answer()?.sync ?? null,
  );
  /** The first read runs. */
  readonly loading = signal(false);
  /** An answer or a 403 has settled the page. */
  readonly loaded = signal(false);
  /** A 403 hides the device sections (design section 11). */
  readonly denied = signal(false);
  readonly error = signal('');
  /** The last read could not reach the server. */
  readonly offline = signal(false);
  /** A refresh request is pending. */
  readonly starting = signal(false);
  /** A full sync runs. */
  readonly refreshing = computed(() => this.sync()?.status === 'running');
  readonly refreshPending = computed(
    () => this.starting() || this.refreshing(),
  );
  readonly readable = computed(() => devicesReadable(this.auth));

  private feed: LiveFeedSubscription | null = null;
  /** The page is mounted. */
  private wanted = false;
  /** Invalidates an answer that a newer read, a leave, or another person replaced. */
  private generation = 0;
  private identity: string | null = null;

  constructor() {
    effect(() => {
      const identity = this.auth.session()?.identity.id ?? null;
      untracked(() => this.switchPerson(identity));
    });
  }

  /** Counts belong to one person. Another sign-in starts clean and reads again. */
  private switchPerson(identity: string | null): void {
    if (identity === this.identity) return;
    this.identity = identity;
    this.generation += 1;
    this.answer.set(null);
    this.loaded.set(false);
    this.denied.set(false);
    this.error.set('');
    this.loading.set(false);
    this.starting.set(false);
    if (!this.wanted || !this.readable()) return;
    void this.load();
  }

  private async call(path: string, body?: unknown): Promise<Response | null> {
    try {
      const response = await this.auth.request(path, body);
      this.offline.set(false);
      return response;
    } catch {
      this.offline.set(true);
      return null;
    }
  }

  /** The page mounted: read the counts, then follow the device events it needs (E9). */
  async init(): Promise<void> {
    this.wanted = true;
    if (!this.readable()) return;
    await this.load();
    this.follow();
  }

  /** The page left: close this store's subscription and drop a late answer. */
  leave(): void {
    this.wanted = false;
    this.generation += 1;
    this.feed?.close();
    this.feed = null;
  }

  /** Reads the counts. A failed read keeps the last answer, so no count turns into zero. */
  async load(): Promise<void> {
    if (!this.readable()) return;
    // The read belongs to the person of this session, so the person effect starts no second read.
    this.identity = this.auth.session()?.identity.id ?? null;
    const generation = ++this.generation;
    this.loading.set(true);
    const response = await this.call(
      `/api/devices/fleet-status?timeZone=${encodeURIComponent(this.timeZone())}`,
    );
    if (generation !== this.generation) return;
    this.loading.set(false);
    if (!response) {
      this.error.set(FLEET_STATUS_LOAD_FAILURE);
      return;
    }
    // A 401 ends the session, and the shell reports it. A 403 hides the device sections.
    if (response.status === 401) return;
    if (response.status === 403) {
      this.answer.set(null);
      this.denied.set(true);
      this.loaded.set(true);
      this.error.set('');
      return;
    }
    if (!response.ok) {
      this.error.set(FLEET_STATUS_LOAD_FAILURE);
      return;
    }
    let answer: DeviceFleetStatus;
    try {
      answer = deviceFleetStatusSchema.parse(await response.json());
    } catch {
      this.error.set(FLEET_STATUS_LOAD_FAILURE);
      return;
    }
    if (generation !== this.generation) return;
    this.answer.set(answer);
    this.denied.set(false);
    this.loaded.set(true);
    this.error.set('');
  }

  /** Try again after a failed read. */
  retry(): void {
    void this.load();
  }

  /** Refresh Devices starts the built full sync. A 409 `device-sync-running` reads as running. */
  async refreshAll(): Promise<void> {
    if (!this.readable() || this.refreshPending()) return;
    this.starting.set(true);
    const generation = this.generation;
    try {
      const response = await this.call('/api/devices/sync', {});
      if (generation !== this.generation) return;
      if (!response) {
        this.error.set(refreshStartFailureText(null));
        return;
      }
      const body = await response.json().catch(() => null);
      if (generation !== this.generation) return;
      if (response.status === 409 && body?.reason === 'device-sync-running') {
        await this.load();
        return;
      }
      if (!response.ok) {
        // A 401 ends the session, and the shell reports it.
        if (response.status === 401) return;
        this.error.set(refreshStartFailureText(body?.reason));
        return;
      }
      const started = deviceSyncStateSchema.safeParse(body?.sync);
      if (!started.success) {
        this.error.set(refreshStartFailureText(null));
        return;
      }
      this.error.set('');
      // The counts stay while the sync runs. The full-sync event reloads them when it ends.
      this.answer.update((answer) =>
        answer ? { ...answer, sync: started.data } : answer,
      );
      if (!this.answer()) await this.load();
    } finally {
      if (generation === this.generation) this.starting.set(false);
    }
  }

  /** Subscribes to the tab's one connection, as the Devices store does. */
  private follow(): void {
    if (this.feed) return;
    this.feed = this.feeds.subscribe('/api/events', {
      open: () => this.eventSource('/api/events'),
      events: ['full-sync'],
      opened: (replaced) => {
        // A replaced connection missed events, so it reads the counts again.
        if (replaced) void this.load();
      },
      changed: (data) => this.onEvent(data),
    });
  }

  /** A full sync changed the counts. Every other event changes nothing (E9). */
  private onEvent(data: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    const event = deviceStreamEventSchema.safeParse(parsed);
    if (!event.success || event.data.type !== 'full-sync') return;
    void this.load();
  }
}
