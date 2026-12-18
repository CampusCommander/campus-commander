import {
  Injectable,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  customerTimeZoneResponseSchema,
  type CustomerTimeZoneState,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';

/**
 * The customer default time zone of design 12 Q5 and slice 12a scope item 3.
 *
 * One read of `GET api/customer/time-zone` runs per session. The store resets on a sign-in of
 * another person, so a late answer of the earlier person never sets the next person's default.
 * A failed read leaves the default null, and the form then starts from the browser zone.
 */
@Injectable({ providedIn: 'root' })
export class TimeZoneStore {
  private readonly auth = inject(AuthStore);
  /** Tests replace the browser zone. */
  browserZone: () => string = () =>
    Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

  /** The answer of the one read: the effective default, or null. */
  readonly state = signal<CustomerTimeZoneState | null>(null);
  /** The one read has settled, one way or another. */
  readonly loaded = signal(false);
  readonly loading = signal(false);
  /** The read failed or answered a shape that the client cannot read. */
  readonly failed = signal(false);
  /** The saved or built-in organization default, or null when no read answered it. */
  readonly defaultZone = computed(() => this.state()?.timeZone ?? null);
  /** True while the install holds no saved row and answers America/New_York. */
  readonly isDefault = computed(() => this.state()?.isDefault ?? false);

  private epoch = 0;
  private identity: string | null = null;
  private attempted = false;
  private pending: Promise<void> | null = null;

  constructor() {
    effect(() => {
      const identity = this.auth.session()?.identity.id ?? null;
      untracked(() => {
        if (identity === null) return;
        if (this.identity !== null && identity !== this.identity) this.reset();
        this.identity = identity;
      });
    });
  }

  /** One read per session. A second call waits for or returns the first read. */
  ensureLoaded(): Promise<void> {
    if (this.pending) return this.pending;
    if (this.attempted) return Promise.resolve();
    const identity = this.auth.session()?.identity.id ?? null;
    if (identity === null) return Promise.resolve();
    this.attempted = true;
    const epoch = this.epoch;
    this.loading.set(true);
    this.failed.set(false);
    this.pending = (async () => {
      try {
        const response = await this.auth.request('/api/customer/time-zone');
        if (epoch !== this.epoch) return;
        if (!response.ok) {
          this.failed.set(true);
          return;
        }
        const parsed = customerTimeZoneResponseSchema.safeParse(
          await response.json().catch(() => null),
        );
        if (epoch !== this.epoch) return;
        if (!parsed.success) {
          this.failed.set(true);
          return;
        }
        this.state.set(parsed.data.timeZone);
      } catch {
        if (epoch === this.epoch) this.failed.set(true);
      } finally {
        if (epoch === this.epoch) {
          this.loading.set(false);
          this.loaded.set(true);
          this.pending = null;
        }
      }
    })();
    return this.pending;
  }

  private reset(): void {
    this.epoch += 1;
    this.attempted = false;
    this.pending = null;
    this.state.set(null);
    this.loaded.set(false);
    this.loading.set(false);
    this.failed.set(false);
  }
}
