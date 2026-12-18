import {
  Component,
  afterNextRender,
  ElementRef,
  Injector,
  computed,
  effect,
  inject,
  OnDestroy,
  OnInit,
  signal,
  untracked,
} from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { z } from 'zod';
import {
  customerSettingsSchema,
  customerSettingsWriteSchema,
  customerSettingsReceiptSchema,
  type CustomerState,
  type CustomerSettingsReceipt,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { TimeZoneField } from '../jobs/time-zone-field';
import { TimeZoneSaveStore } from '../jobs/time-zone-save.store';
import { TimeZoneStore } from '../jobs/time-zone.store';
import {
  zoneCityText,
  zoneDisplayName,
  zoneOffsetText,
} from '../jobs/schedule-text';
import { isPlatformAdministrator } from '../platform-administrator';
import { CustomerStore } from './customer.store';

type PendingSave = z.infer<typeof customerSettingsWriteSchema>;

@Component({
  selector: 'app-customer-settings',
  imports: [
    DatePipe,
    FormsModule,
    RouterLink,
    MatButtonModule,
    MatFormFieldModule,
    MatIconModule,
    MatInputModule,
    TimeZoneField,
  ],
  providers: [TimeZoneSaveStore],
  templateUrl: './customer-settings.html',
  styleUrl: './customer-settings.css',
})
export class CustomerSettingsPage implements OnDestroy, OnInit {
  protected readonly auth = inject(AuthStore);
  protected readonly store = inject(CustomerStore);
  protected readonly timeZones = inject(TimeZoneStore);
  protected readonly zoneSave = inject(TimeZoneSaveStore);
  protected readonly name = signal('');
  protected readonly baseRevision = signal<number | null>(null);
  protected readonly dirty = signal(false);
  protected readonly busy = signal(false);
  protected readonly pending = signal<PendingSave | null>(null);
  protected readonly receipt = signal<CustomerSettingsReceipt | null>(null);
  protected readonly conflict = signal(false);
  protected readonly error = signal('');
  protected readonly message = signal('');
  protected readonly storageError = signal('');
  protected readonly canWrite = computed(() => {
    const customer = this.store.customer();
    return (
      !!customer &&
      !this.auth.interrupted() &&
      this.auth.can('customer:write', {
        kind: 'district',
        customerId: customer.customerId,
      })
    );
  });
  /** Mirrors cc.full_platform_administrator; the server stays the authority on a write. */
  protected readonly platformAdministrator = computed(() => {
    const session = this.auth.session();
    return (
      !this.auth.interrupted() &&
      !!session &&
      isPlatformAdministrator(session.identity.grants)
    );
  });
  protected readonly zone = signal('');
  private readonly zoneEdited = signal(false);
  protected readonly savedZone = computed(() => this.timeZones.defaultZone());
  protected readonly savedZoneLabel = computed(() => {
    const zone = this.savedZone();
    return zone
      ? `${zoneDisplayName(zone, this.reference)} — ${zoneCityText(zone)}`
      : '';
  });
  protected readonly savedZoneOffset = computed(() => {
    const zone = this.savedZone();
    return zone ? zoneOffsetText(zone, this.reference) : '';
  });
  protected readonly zoneDirty = computed(() => {
    const saved = this.savedZone();
    return this.zoneEdited() && saved !== null && this.zone() !== saved;
  });
  protected readonly zoneConflict = computed(() => {
    const revision = this.zoneSave.conflictRevision();
    return revision !== null && revision === this.timeZones.state()?.revision;
  });
  protected readonly zoneSaveDisabled = computed(
    () =>
      !this.platformAdministrator() ||
      !this.timeZones.state() ||
      !this.zoneDirty() ||
      this.busy() ||
      this.zoneSave.busy() ||
      !!this.zoneSave.pending() ||
      this.store.stale() ||
      this.store.loading() ||
      this.timeZones.loading() ||
      this.timeZones.failed() ||
      this.zoneConflict() ||
      this.auth.interrupted(),
  );
  protected readonly zoneDiscardDisabled = computed(
    () =>
      !this.timeZones.state() ||
      this.busy() ||
      this.zoneSave.busy() ||
      !!this.zoneSave.pending() ||
      this.store.stale() ||
      this.store.loading() ||
      this.timeZones.failed() ||
      this.auth.interrupted(),
  );
  protected readonly zoneRetryDisabled = computed(
    () =>
      !this.platformAdministrator() ||
      this.zoneSave.busy() ||
      !this.timeZones.state() ||
      this.timeZones.loading() ||
      this.auth.interrupted(),
  );
  protected readonly valid = computed(
    () =>
      customerSettingsSchema.safeParse({ displayName: this.name() }).success,
  );
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly principal = this.auth.session()?.identity.id ?? '';
  private readonly storageKey = `cc.customer-settings.pending.${this.principal}`;
  private readonly reference = new Date();
  private operation = 0;
  private destroyed = false;
  private sessionKey = '';

  constructor() {
    try {
      const raw = sessionStorage.getItem(this.storageKey);
      if (raw) {
        const saved = customerSettingsWriteSchema.parse(JSON.parse(raw));
        this.pending.set(saved);
        this.name.set(saved.settings.displayName);
        this.baseRevision.set(saved.expectedRevision);
        this.dirty.set(true);
      }
    } catch {
      this.storageError.set(
        'This tab cannot restore its pending save. Refresh saved settings before editing.',
      );
    }
    effect(() => {
      const session = this.auth.session();
      const key =
        !this.auth.interrupted() && session
          ? `${session.identity.id}:${session.identity.permissionVersion}:${session.csrfToken}`
          : '';
      if (key === this.sessionKey) return;
      this.sessionKey = key;
      untracked(() => {
        this.operation += 1;
        this.busy.set(false);
        if (this.pending())
          this.message.set(
            'We have not received a save confirmation. Check the save status before editing.',
          );
      });
    });
    effect(() => {
      const customer = this.store.customer();
      untracked(() => {
        if (!customer || this.dirty() || this.pending()) return;
        this.load(customer);
      });
    });
    const pendingZone = this.zoneSave.pending();
    if (pendingZone) {
      this.zone.set(pendingZone.timeZone);
      this.zoneEdited.set(true);
    }
    effect(() => {
      const state = this.timeZones.state();
      untracked(() => {
        if (!state || this.zoneSave.pending() || this.zoneDirty()) return;
        this.zone.set(state.timeZone);
        this.zoneEdited.set(false);
      });
    });
    effect(() => {
      const state = this.timeZones.state();
      if (state && !this.timeZones.failed())
        untracked(() => this.zoneSave.acknowledgeState(state.revision));
    });
  }

  ngOnInit() {
    void this.store.refresh();
    void this.timeZones.ensureLoaded();
  }

  ngOnDestroy() {
    this.destroyed = true;
    this.operation += 1;
  }

  private focusResult(operation: number, target?: string) {
    afterNextRender(
      () => {
        if (this.destroyed || operation !== this.operation) return;
        const selector =
          target ??
          (this.receipt()
            ? '#receipt-title'
            : this.pending()
              ? '#pending-title'
              : this.conflict()
                ? '#conflict-title'
                : '#settings-status');
        this.element.nativeElement
          .querySelector<HTMLElement>(selector)
          ?.focus();
      },
      { injector: this.injector },
    );
  }

  protected async viewReceipt() {
    const customer = this.store.customer();
    if (
      !customer?.lastRequestId ||
      this.busy() ||
      this.auth.interrupted() ||
      !this.store.readable()
    )
      return;
    const operation = ++this.operation;
    const csrf = this.auth.session()?.csrfToken;
    this.busy.set(true);
    this.error.set('');
    this.message.set('Loading the last save.');
    try {
      const response = await this.auth.request(
        `/api/customer/receipts/${customer.lastRequestId}`,
      );
      const body: unknown = await response.json();
      if (!this.current(operation, csrf)) return;
      if (!response.ok) throw new Error();
      const receipt = customerSettingsReceiptSchema.parse(body);
      if (
        receipt.requestId !== customer.lastRequestId ||
        receipt.customerId !== customer.customerId
      )
        throw new Error();
      this.receipt.set(receipt);
      this.message.set('Last save loaded. Your edits are still in the form.');
    } catch {
      if (this.current(operation, csrf))
        this.error.set(
          'The last save details are unavailable. Check your connection and account access, then try again.',
        );
    } finally {
      if (operation === this.operation) {
        this.busy.set(false);
        this.focusResult(operation);
      }
    }
  }

  protected edit(value: string) {
    this.name.set(value);
    this.dirty.set(true);
    this.receipt.set(null);
  }

  private load(customer: CustomerState) {
    this.name.set(customer.settings.displayName);
    this.baseRevision.set(customer.revision);
    this.dirty.set(false);
  }

  protected useLatest(keepName: boolean) {
    const customer = this.store.customer();
    if (!customer || this.store.stale() || this.busy() || this.pending())
      return;
    if (keepName) this.baseRevision.set(customer.revision);
    else this.load(customer);
    this.conflict.set(false);
    this.focusResult(this.operation, 'input[name="displayName"]');
    this.error.set('');
    this.message.set(
      keepName
        ? 'Check your edited name, then save when you are ready.'
        : 'Loaded the saved customer name.',
    );
  }

  protected refresh() {
    if (!this.store.readable()) return;
    void this.store.refresh();
    void this.timeZones.refresh();
  }

  protected zoneLabel(zone: string): string {
    return `${zoneDisplayName(zone, this.reference)} — ${zoneCityText(zone)}`;
  }

  protected chooseZone(zone: string) {
    if (this.zoneSave.busy() || this.zoneSave.pending()) return;
    this.zone.set(zone);
    this.zoneEdited.set(true);
  }

  protected discardZone() {
    if (this.zoneDiscardDisabled()) return;
    const saved = this.savedZone();
    if (saved !== null) this.zone.set(saved);
    this.zoneEdited.set(false);
  }

  protected async saveZone() {
    const retrying = !!this.zoneSave.pending();
    if (retrying ? this.zoneRetryDisabled() : this.zoneSaveDisabled()) return;
    this.error.set('');
    this.message.set(
      retrying
        ? 'Retrying the default time zone save.'
        : 'Saving default time zone.',
    );
    const outcome = await this.zoneSave.save(this.zone());
    this.message.set(outcome === 'saved' ? 'Default time zone saved.' : '');
    afterNextRender(
      () => {
        if (this.destroyed) return;
        const selector =
          outcome === 'saved'
            ? '#settings-status'
            : this.zoneSave.pending()
              ? '#zone-pending-title'
              : this.zoneSave.error()
                ? '#zone-error'
                : this.zoneSave.storageError()
                  ? '#zone-storage-error'
                  : null;
        if (selector)
          this.element.nativeElement
            .querySelector<HTMLElement>(selector)
            ?.focus();
      },
      { injector: this.injector },
    );
  }

  private persistPending(value: PendingSave | null) {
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

  private current(operation: number, csrf: string | undefined) {
    return (
      !this.destroyed &&
      operation === this.operation &&
      !this.auth.interrupted() &&
      this.auth.session()?.identity.id === this.principal &&
      csrf === this.auth.session()?.csrfToken
    );
  }

  protected async save() {
    const customer = this.store.customer();
    if (
      !customer ||
      !this.canWrite() ||
      this.busy() ||
      this.store.stale() ||
      this.store.loading() ||
      this.conflict()
    )
      return;
    const retry = !!this.pending();
    let input = this.pending();
    if (input && input.customerId !== customer.customerId) {
      this.error.set(
        'The pending save belongs to another customer. Contact the installation operator.',
      );
      return;
    }
    if (!input) {
      const parsed = customerSettingsWriteSchema.safeParse({
        requestId: crypto.randomUUID(),
        customerId: customer.customerId,
        expectedRevision: this.baseRevision(),
        settings: { displayName: this.name() },
      });
      if (!parsed.success) {
        this.error.set(
          'Enter a customer name of 1–256 characters without control characters.',
        );
        return;
      }
      input = parsed.data;
      this.persistPending(input);
    }
    const operation = ++this.operation;
    const csrf = this.auth.session()?.csrfToken;
    this.busy.set(true);
    this.error.set('');
    this.receipt.set(null);
    this.message.set('Saving customer settings.');
    this.focusResult(operation);
    try {
      const response = await this.auth.request('/api/customer/settings', input);
      const body: unknown = await response.json();
      if (!this.current(operation, csrf)) return;
      if (response.ok) await this.acceptReceipt(body, input);
      else if (response.status === 409) {
        this.persistPending(null);
        this.conflict.set(true);
        this.message.set('');
        this.error.set(
          'The saved settings changed or this request conflicts with an earlier save. Refresh and review the latest name.',
        );
        await this.store.refresh();
      } else if (
        !retry &&
        (response.status === 400 || response.status === 403)
      ) {
        this.persistPending(null);
        this.message.set('');
        this.error.set(
          response.status === 403
            ? 'You do not have permission to save these settings. Your edited name is still in the form.'
            : 'The settings are invalid. Check the customer name and retry.',
        );
      } else throw new Error();
    } catch {
      if (this.current(operation, csrf)) {
        this.message.set('');
        this.error.set(
          'We have not received a save confirmation. Check the save status before editing.',
        );
      }
    } finally {
      if (operation === this.operation) {
        this.busy.set(false);
        this.focusResult(operation);
      }
    }
  }

  protected async checkReceipt() {
    const input = this.pending();
    if (
      !input ||
      this.busy() ||
      !this.store.readable() ||
      this.auth.interrupted()
    )
      return;
    const operation = ++this.operation;
    const csrf = this.auth.session()?.csrfToken;
    this.busy.set(true);
    this.error.set('');
    this.message.set('Checking the save receipt.');
    try {
      const response = await this.auth.request(
        `/api/customer/receipts/${input.requestId}`,
      );
      const body: unknown = await response.json();
      if (!this.current(operation, csrf)) return;
      if (response.ok) await this.acceptReceipt(body, input);
      else if (response.status === 404)
        this.message.set(
          'The save is not confirmed yet. Select Retry save to try again.',
        );
      else throw new Error();
    } catch {
      if (this.current(operation, csrf)) {
        this.message.set('');
        this.error.set(
          'The save status is unavailable. Check your connection and account access, then try again.',
        );
      }
    } finally {
      if (operation === this.operation) {
        this.busy.set(false);
        this.focusResult(operation);
      }
    }
  }

  private async acceptReceipt(body: unknown, input: PendingSave) {
    const receipt = customerSettingsReceiptSchema.parse(body);
    if (
      receipt.requestId !== input.requestId ||
      receipt.customerId !== input.customerId ||
      receipt.revision !== input.expectedRevision + 1 ||
      receipt.settings.displayName !== input.settings.displayName
    )
      throw new Error();
    this.receipt.set(receipt);
    this.name.set(receipt.settings.displayName);
    this.baseRevision.set(receipt.revision);
    this.dirty.set(false);
    this.conflict.set(false);
    this.persistPending(null);
    this.message.set('Customer settings saved.');
    await this.store.refresh();
  }
}
