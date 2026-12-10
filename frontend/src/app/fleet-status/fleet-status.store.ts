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
  userFleetStatusSchema,
  userStreamEventSchema,
  userSyncStateSchema,
  type DeviceFleetStatus,
  type DeviceSyncState,
  type UserFleetStatus,
  type UserSyncState,
} from '@campus/application-contracts';
import { coverageOf, wholeDomain } from '../access-scope/asset-coverage';
import { AuthStore } from '../auth.store';
import { refreshStartFailureText } from '../entity-kit/entity-messages';
import { deviceDescriptor } from '../devices/device-descriptor';
import {
  devicesReadable,
  type DeviceEventSource,
} from '../devices/devices.store';
import { LiveFeeds, type LiveFeedSubscription } from '../jobs/live-feeds';
import { userDescriptor } from '../users/user-descriptor';
import { usersReadable } from '../users/users.store';

/** The route failure of the count read (Scope 6). */
export const FLEET_STATUS_LOAD_FAILURE = 'The device counts did not load.';

/** The route failure of the user count read (Scope 5). */
export const USER_FLEET_STATUS_LOAD_FAILURE = 'The user counts did not load.';

/**
 * The counts of the Fleet Status page. One read of `GET /api/devices/fleet-status` answers the
 * header and the three device sections, and one read of `GET /api/users/fleet-status` answers
 * the Users line and the two user sections. The built full sync routes start a refresh of their
 * own entity. A `full-sync` event of either entity and a replaced connection reload the answers
 * they name (E9).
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
  /**
   * The two coverage answers of the page (S1-Q1 A, S1-Q2 A, V2-2 A). `scoped` shows the access
   * caption and the `In your access` totals. `fullSync` shows a control that starts a full sync.
   */
  readonly scoped = computed(
    () => coverageOf(this.auth, 'devices:read') === 'scoped',
  );
  readonly fullSync = computed(() => wholeDomain(this.auth, 'devices:read'));

  /** The user answer of `GET /api/users/fleet-status` (Scope 2). */
  readonly userAnswer = signal<UserFleetStatus | null>(null);
  readonly userSync = computed<UserSyncState | null>(
    () => this.userAnswer()?.sync ?? null,
  );
  /** The first user read runs. */
  readonly userLoading = signal(false);
  /** A user answer or a 403 has settled the user half. */
  readonly userLoaded = signal(false);
  /** A 403 hides the user sections, and the device sections stay (section 10, item 3). */
  readonly userDenied = signal(false);
  readonly userError = signal('');
  /** The last user read could not reach the server. */
  readonly userOffline = signal(false);
  /** A Refresh Users request is pending. */
  readonly userStarting = signal(false);
  /** A user full sync runs. */
  readonly userRefreshing = computed(
    () => this.userSync()?.status === 'running',
  );
  readonly userRefreshPending = computed(
    () => this.userStarting() || this.userRefreshing(),
  );
  readonly userReadable = computed(() => usersReadable(this.auth));
  /** The user twin of `scoped`. */
  readonly userScoped = computed(
    () => coverageOf(this.auth, 'users:read') === 'scoped',
  );
  /** The user twin of `fullSync`. */
  readonly userFullSync = computed(() => wholeDomain(this.auth, 'users:read'));

  private feed: LiveFeedSubscription | null = null;
  /** The page is mounted. */
  private wanted = false;
  /** The page mounted the user half. */
  private userWanted = false;
  /** Invalidates an answer that a newer read, a leave, or another person replaced. */
  private generation = 0;
  /** Owns the pending refresh request, apart from the count-read generation. */
  private refreshToken = 0;
  /** The identity, permission version, and readability that the current state belongs to. */
  private access = '';
  /** The user twin of `generation`. */
  private userGeneration = 0;
  /** The user twin of `refreshToken`. */
  private userRefreshToken = 0;
  /** The user twin of `access`. */
  private userAccess = '';

  constructor() {
    effect(() => {
      const key = this.accessKey();
      untracked(() => this.switchAccess(key));
    });
    effect(() => {
      const key = this.userAccessKey();
      untracked(() => this.switchUserAccess(key));
    });
  }

  /** The identity, permission version, and readability that the current state belongs to. */
  private accessKey(): string {
    const session = this.auth.session();
    return `${session?.identity.id ?? ''}:${
      session?.identity.permissionVersion ?? 0
    }:${this.readable()}`;
  }

  /** The user twin of `accessKey`. */
  private userAccessKey(): string {
    const session = this.auth.session();
    return `${session?.identity.id ?? ''}:${
      session?.identity.permissionVersion ?? 0
    }:${this.userReadable()}`;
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
    if (!this.wanted) return;
    if (!this.readable()) {
      // The user half keeps the tab's connection while Device Read is absent (Scope 2).
      if (this.userWanted && this.userReadable()) this.follow();
      return;
    }
    // Read the counts of the new access state, then follow the stream again. The access key
    // fences a recovery that a newer access state, or a leave, replaced.
    void this.load().then(() => {
      if (!this.wanted || !this.readable()) return;
      if (this.access !== key) return;
      this.follow();
    });
  }

  /**
   * The user counts belong to one person and to one User Read state. Another sign-in or a lost
   * User Read starts the user half clean, and a returned User Read reads it again.
   */
  private switchUserAccess(key: string): void {
    if (key === this.userAccess) return;
    this.userAccess = key;
    this.userGeneration += 1;
    this.userRefreshToken += 1;
    this.userAnswer.set(null);
    this.userLoaded.set(false);
    this.userDenied.set(!this.userReadable());
    this.userError.set('');
    this.userLoading.set(false);
    this.userStarting.set(false);
    if (!this.userWanted || !this.userReadable()) return;
    // The shared connection outlives this read. `initUsers` or the device half opens it.
    void this.loadUsers();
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

  private async userCall(
    path: string,
    body?: unknown,
  ): Promise<Response | null> {
    try {
      const response = await this.auth.request(path, body);
      this.userOffline.set(false);
      return response;
    } catch {
      this.userOffline.set(true);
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

  /**
   * The page mounted the user half. The page calls this beside `init`, so the two routes read in
   * parallel. The device half keeps its own entry point and reads nothing on this call.
   */
  async initUsers(): Promise<void> {
    this.userWanted = true;
    if (!this.userReadable()) return;
    await this.loadUsers();
    // A leave while the first read was held must not open a subscription or read off-page.
    if (!this.userWanted || !this.userReadable()) return;
    this.follow();
  }

  /** The page left: close this store's subscription and drop a late answer. */
  leave(): void {
    this.wanted = false;
    this.userWanted = false;
    this.generation += 1;
    this.refreshToken += 1;
    this.userGeneration += 1;
    this.userRefreshToken += 1;
    this.loading.set(false);
    this.starting.set(false);
    this.userLoading.set(false);
    this.userStarting.set(false);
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

  /** Reads the user counts. A failed read keeps the last answer, so no count turns into zero. */
  async loadUsers(): Promise<void> {
    if (!this.userWanted || !this.userReadable()) return;
    // The read belongs to this person and this readable state, so the access effect starts no
    // second read when it observes the same key.
    this.userAccess = this.userAccessKey();
    const generation = ++this.userGeneration;
    this.userLoading.set(true);
    const response = await this.userCall('/api/users/fleet-status');
    if (generation !== this.userGeneration) return;
    this.userLoading.set(false);
    if (!response) {
      this.userError.set(USER_FLEET_STATUS_LOAD_FAILURE);
      return;
    }
    // A 401 ends the session, and the shell reports it. A 403 hides the user sections.
    if (response.status === 401) return;
    if (response.status === 403) {
      this.clearProtectedUsers();
      this.userDenied.set(true);
      this.userLoaded.set(true);
      return;
    }
    if (!response.ok) {
      this.userError.set(USER_FLEET_STATUS_LOAD_FAILURE);
      return;
    }
    let answer: UserFleetStatus;
    try {
      answer = userFleetStatusSchema.parse(await response.json());
    } catch {
      this.userError.set(USER_FLEET_STATUS_LOAD_FAILURE);
      return;
    }
    if (generation !== this.userGeneration) return;
    this.userAnswer.set(answer);
    this.userDenied.set(false);
    this.userLoaded.set(true);
    this.userError.set('');
  }

  /** The user counts and the user sync belong to one readable answer. A refusal drops both. */
  private clearProtectedUsers(): void {
    this.userGeneration += 1;
    this.userLoading.set(false);
    this.userAnswer.set(null);
    this.userError.set('');
  }

  /** Try again after a failed user read. */
  retryUsers(): void {
    void this.loadUsers();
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
        this.error.set(refreshStartFailureText(deviceDescriptor, null));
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
        this.error.set(refreshStartFailureText(deviceDescriptor, body?.reason));
        return;
      }
      const started = deviceSyncStateSchema.safeParse(body?.sync);
      if (!started.success) {
        this.error.set(refreshStartFailureText(deviceDescriptor, null));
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

  /** Refresh Users starts the built user full sync. A 409 `user-sync-running` reads as running. */
  async refreshUsers(): Promise<void> {
    if (!this.userReadable() || this.userRefreshPending()) return;
    const token = ++this.userRefreshToken;
    this.userStarting.set(true);
    try {
      const response = await this.userCall('/api/users/sync', {});
      if (token !== this.userRefreshToken) return;
      if (!response) {
        this.userError.set(refreshStartFailureText(userDescriptor, null));
        return;
      }
      const body = await response.json().catch(() => null);
      if (token !== this.userRefreshToken) return;
      if (response.status === 409 && body?.reason === 'user-sync-running') {
        await this.loadUsers();
        return;
      }
      if (!response.ok) {
        // A 401 ends the session, and the shell reports it.
        if (response.status === 401) return;
        if (response.status === 403) {
          this.clearProtectedUsers();
          this.userDenied.set(true);
          this.userLoaded.set(true);
          return;
        }
        this.userError.set(
          refreshStartFailureText(userDescriptor, body?.reason),
        );
        return;
      }
      const started = userSyncStateSchema.safeParse(body?.sync);
      if (!started.success) {
        this.userError.set(refreshStartFailureText(userDescriptor, null));
        return;
      }
      this.userError.set('');
      // The user counts stay while the sync runs. The user full sync event reloads them.
      this.userAnswer.update((answer: UserFleetStatus | null) =>
        answer ? { ...answer, sync: started.data } : answer,
      );
      if (!this.userAnswer()) await this.loadUsers();
    } finally {
      // A count reload during the POST advances the read generation, not the refresh token.
      if (token === this.userRefreshToken) this.userStarting.set(false);
    }
  }

  /** Subscribes to the tab's one connection, as the Devices store does. */
  private follow(): void {
    if (this.feed) return;
    this.feed = this.feeds.subscribe('/api/events', {
      open: () => this.eventSource('/api/events'),
      events: ['full-sync'],
      opened: (replaced) => {
        // A replaced connection missed events, so it reads the counts of both entities again.
        if (!replaced) return;
        if (this.wanted) void this.load();
        if (this.userWanted) void this.loadUsers();
      },
      changed: (data) => {
        if (this.wanted || this.userWanted) this.onEvent(data);
      },
    });
  }

  /**
   * A full sync changed the device counts, and a user full sync changed the user counts. Every
   * other event changes nothing (E9).
   */
  private onEvent(data: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    const device = deviceStreamEventSchema.safeParse(parsed);
    if (
      device.success &&
      device.data.type === 'full-sync' &&
      device.data.entityType === 'device'
    ) {
      void this.load();
      return;
    }
    const user = userStreamEventSchema.safeParse(parsed);
    if (
      user.success &&
      user.data.type === 'full-sync' &&
      user.data.entityType === 'user'
    )
      void this.loadUsers();
  }
}
