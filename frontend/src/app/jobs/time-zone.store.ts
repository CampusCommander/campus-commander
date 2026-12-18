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
  type CustomerTimeZoneReceipt,
  type CustomerTimeZoneState,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';

/** One read of `GET api/customer/time-zone` runs per session and resets on another person. */
@Injectable({ providedIn: 'root' })
export class TimeZoneStore {
  private readonly auth = inject(AuthStore);
  browserZone: () => string = () =>
    Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  readonly state = signal<CustomerTimeZoneState | null>(null);
  readonly loaded = signal(false);
  readonly loading = signal(false);
  readonly failed = signal(false);
  readonly defaultZone = computed(() => this.state()?.timeZone ?? null);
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

  ensureLoaded(): Promise<void> {
    if (this.attempted) return this.pending ?? Promise.resolve();
    return this.load();
  }

  /**
   * Applies a confirmed save receipt before the post-save reread. An older read in flight
   * captured the prior setting, so it is dropped instead of superseding the receipt or
   * satisfying the reread.
   */
  applyReceipt(receipt: CustomerTimeZoneReceipt): void {
    this.epoch += 1;
    this.pending = null;
    this.attempted = true;
    this.loading.set(false);
    this.failed.set(false);
    this.state.set({
      customerId: receipt.customerId,
      timeZone: receipt.timeZone,
      isDefault: false,
      revision: receipt.revision,
      lastRequestId: receipt.requestId,
      savedAt: receipt.savedAt,
    });
    this.loaded.set(true);
  }

  /** Rereads the setting after a confirmed save or an explicit refresh of saved settings. */
  refresh(): Promise<void> {
    return this.load(true);
  }

  private load(force = false): Promise<void> {
    if (this.pending && !force) return this.pending;
    const identity = this.auth.session()?.identity.id ?? null;
    if (identity === null) return Promise.resolve();
    if (force) {
      this.epoch += 1;
      this.pending = null;
    }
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
