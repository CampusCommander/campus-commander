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
  /** Owns the pending refresh request, apart from the count-read generation. */
  private refreshToken = 0;
  /** The identity, permission version, and readability that the current state belongs to. */
  private access = '';

  constructor() {
    effect(() => {
      const key = this.accessKey();
      untracked(() => this.switchAccess(key));
    });
  }

  /** The identity, permission version, and readability that the current state belongs to. */
  private accessKey(): string {
    const session = this.auth.session();
    return `${session?.identity.id ?? ''}:${
      session?.identity.permissionVersion ?? 0
    }:${this.readable()}`;
  }

  /**
   * Counts belong to one person and to one readable state. Another sign-in or a lost Device Read
   * starts clean, and a returned Device Read reads again.
   */
  private switchAccess(key: string): void {
    if (key === this.access) return;
    this.access = key;
    this.generation += 1;
    this.refreshToken += 1;
    this.answer.set(null);
    this.loaded.set(false);
    this.denied.set(!this.readable());
    this.error.set('');
    this.loading.set(false);
    this.starting.set(false);
    // A new person has no claim on the old connection.
    this.feed?.close();
    this.feed = null;
    if (!this.wanted || !this.readable()) return;
    // Read the counts of the new access state, then follow the stream again. The access key
    // fences a recovery that a newer access state, or a leave, replaced.
    void this.load().then(() => {
      if (!this.wanted || !this.readable()) return;
      if (this.access !== key) return;
      this.follow();
    });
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
    // A leave while the first read was held must not open a subscription or read off-page.
    if (!this.wanted || !this.readable()) return;
    this.follow();
  }

  /** The page left: close this store's subscription and drop a late answer. */
  leave(): void {
    this.wanted = false;
    this.generation += 1;
    this.refreshToken += 1;
    this.loading.set(false);
    this.starting.set(false);
    this.feed?.close();
    this.feed = null;
  }

  /** Reads the counts. A failed read keeps the last answer, so no count turns into zero. */
  async load(): Promise<void> {
    if (!this.wanted || !this.readable()) return;
    // The read belongs to this person and this readable state, so the access effect starts no
    // second read when it observes the same key.
    this.access = this.accessKey();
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
      this.clearProtected();
      this.denied.set(true);
      this.loaded.set(true);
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

  /** The counts and the sync belong to one readable answer. A refusal drops both. */
  private clearProtected(): void {
    // A count read that began before the refusal has no claim on the cleared page. Its generation
    // is older now, so a late response or a late body decodes nothing and cannot clear denial.
    this.generation += 1;
    this.loading.set(false);
    this.answer.set(null);
    this.error.set('');
  }

  /** Try again after a failed read. */
  retry(): void {
    void this.load();
  }

  /** Refresh Devices starts the built full sync. A 409 `device-sync-running` reads as running. */
  async refreshAll(): Promise<void> {
    if (!this.readable() || this.refreshPending()) return;
    const token = ++this.refreshToken;
    this.starting.set(true);
    try {
      const response = await this.call('/api/devices/sync', {});
      if (token !== this.refreshToken) return;
      if (!response) {
        this.error.set(refreshStartFailureText(null));
        return;
      }
      const body = await response.json().catch(() => null);
      if (token !== this.refreshToken) return;
      if (response.status === 409 && body?.reason === 'device-sync-running') {
        await this.load();
        return;
      }
      if (!response.ok) {
        // A 401 ends the session, and the shell reports it.
        if (response.status === 401) return;
        if (response.status === 403) {
          this.clearProtected();
          this.denied.set(true);
          this.loaded.set(true);
          return;
        }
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
      // A count reload during the POST advances the read generation, not the refresh token.
      if (token === this.refreshToken) this.starting.set(false);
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
        if (replaced && this.wanted) void this.load();
      },
      changed: (data) => {
        if (this.wanted) this.onEvent(data);
      },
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
