import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { z } from 'zod';
import {
  customerTimeZoneReceiptSchema,
  customerTimeZoneWriteSchema,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { TimeZoneStore } from './time-zone.store';

type PendingZoneSave = z.infer<typeof customerTimeZoneWriteSchema>;

/** The outcome that the Customer settings page needs for its status region and focus. */
export type TimeZoneSaveOutcome = 'saved' | 'ignored';

/**
 * The Default time zone save of Customer settings. The pending record follows
 * `customer-settings.ts:77-95` and `:209-227`: one request ID, expected revision, and requested
 * zone per principal in sessionStorage. A lost answer keeps the record, and Retry save resends it
 * unchanged. A confirmed receipt clears the record, applies the confirmed setting to
 * TimeZoneStore, and makes TimeZoneStore reread the setting.
 */
@Injectable()
export class TimeZoneSaveStore {
  private readonly auth = inject(AuthStore);
  private readonly timeZones = inject(TimeZoneStore);
  private readonly destroyRef = inject(DestroyRef);
  private readonly principal = this.auth.session()?.identity.id ?? '';
  readonly busy = signal(false);
  readonly pending = signal<PendingZoneSave | null>(null);
  readonly error = signal('');
  readonly storageError = signal('');
  /** The saved revision that answered 409. Save stays blocked until a read answers another one. */
  readonly conflictRevision = signal<number | null>(null);
  private readonly storageKey = `cc.customer-time-zone.pending.${this.principal}`;
  private operation = 0;
  private destroyed = false;

  constructor() {
    try {
      const raw = sessionStorage.getItem(this.storageKey);
      if (raw) {
        this.pending.set(customerTimeZoneWriteSchema.parse(JSON.parse(raw)));
      }
    } catch {
      this.storageError.set(
        'This tab cannot restore its pending save. Refresh saved settings before editing.',
      );
    }
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      this.operation += 1;
    });
  }

  /** A read with a newer revision answers the stale conflict, so the next choice may save. */
  acknowledgeState(revision: number): void {
    if (
      this.conflictRevision() !== null &&
      this.conflictRevision() !== revision
    ) {
      this.conflictRevision.set(null);
      this.error.set('');
    }
  }

  private persistPending(value: PendingZoneSave | null): void {
    this.pending.set(value);
    try {
      if (value) sessionStorage.setItem(this.storageKey, JSON.stringify(value));
      else sessionStorage.removeItem(this.storageKey);
      this.storageError.set('');
    } catch {
      this.storageError.set(
        'Tab storage is unavailable. Keep this page open until the save result is confirmed.',
      );
    }
  }

  private current(operation: number, csrf: string | undefined): boolean {
    return (
      !this.destroyed &&
      operation === this.operation &&
      !this.auth.interrupted() &&
      this.auth.session()?.identity.id === this.principal &&
      csrf === this.auth.session()?.csrfToken
    );
  }

  /**
   * Sends the stored pending request, or a new one for `choice` at the current saved revision.
   * `saved` is the only outcome that changes the page status region.
   */
  async save(choice: string): Promise<TimeZoneSaveOutcome> {
    const state = this.timeZones.state();
    if (!state || this.busy() || this.destroyed) return 'ignored';
    const retry = !!this.pending();
    let input = this.pending();
    if (input && input.customerId !== state.customerId) {
      this.error.set(
        'The pending save belongs to another customer. Contact the installation operator.',
      );
      return 'ignored';
    }
    if (!input) {
      const parsed = customerTimeZoneWriteSchema.safeParse({
        requestId: crypto.randomUUID(),
        customerId: state.customerId,
        expectedRevision: state.revision,
        timeZone: choice,
      });
      if (!parsed.success) {
        this.error.set('Choose a time zone from the list.');
        return 'ignored';
      }
      input = parsed.data;
      this.persistPending(input);
    }
    const operation = ++this.operation;
    const csrf = this.auth.session()?.csrfToken;
    this.busy.set(true);
    this.error.set('');
    try {
      const response = await this.auth.request(
        '/api/customer/time-zone',
        input,
      );
      const body: unknown = await response.json().catch(() => null);
      if (!this.current(operation, csrf)) return 'ignored';
      if (response.ok) {
        await this.acceptReceipt(body, input);
        return 'saved';
      }
      if (response.status === 409) {
        this.persistPending(null);
        this.conflictRevision.set(input.expectedRevision);
        this.error.set(
          'The default time zone changed. Refresh saved settings, then choose again.',
        );
        return 'ignored';
      }
      if (response.status === 403) {
        this.persistPending(null);
        this.conflictRevision.set(null);
        this.error.set(
          'Only platform administrators can change the default time zone.',
        );
        return 'ignored';
      }
      if (!retry && response.status === 400) {
        this.persistPending(null);
        this.error.set(
          'The default time zone is not valid. Choose a time zone from the list and retry.',
        );
        return 'ignored';
      }
      throw new Error();
    } catch {
      if (this.current(operation, csrf)) {
        if (!this.pending()) this.persistPending(input);
        this.error.set(
          'We have not received a save confirmation. Select Retry save to send the same request again.',
        );
      }
      return 'ignored';
    } finally {
      if (operation === this.operation) this.busy.set(false);
    }
  }

  private async acceptReceipt(
    body: unknown,
    input: PendingZoneSave,
  ): Promise<void> {
    const parsed = customerTimeZoneReceiptSchema.safeParse(body);
    if (
      !parsed.success ||
      parsed.data.requestId !== input.requestId ||
      parsed.data.customerId !== input.customerId ||
      parsed.data.revision !== input.expectedRevision + 1 ||
      parsed.data.timeZone !== input.timeZone
    )
      throw new Error();
    this.persistPending(null);
    this.conflictRevision.set(null);
    this.storageError.set('');
    this.timeZones.applyReceipt(parsed.data);
    await this.timeZones.refresh();
  }
}
