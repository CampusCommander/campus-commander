import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  OnDestroy,
  OnInit,
  signal,
  untracked,
} from '@angular/core';
import { formatDate, NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatTabsModule } from '@angular/material/tabs';
import type { Subscription } from 'rxjs';
import { z } from 'zod';
import {
  jobScheduleResponseSchema,
  jobSettingsReceiptSchema,
  jobSettingsWriteSchema,
  type JobSchedule,
  type JobScheduleBody,
  type JobSettings,
  type JobSettingsReceipt,
  type JobSettingsState,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { ScheduleEditSheet } from '../jobs/schedule-edit-sheet';
import { SchedulesStore } from '../jobs/schedules.store';
import {
  scheduleUnconfirmedMessage,
  scheduleWriteMessage,
} from '../jobs/schedule-fields';
import {
  syncScheduleGridRow,
  syncSchedulesFooter,
  syncSchedulesVisible,
} from './sync-schedules';
import { errorCountText } from '../users/user-category-messages';
import {
  JOB_SETTINGS_CARDS,
  JOB_SETTINGS_FIELDS,
  appliedStored,
  changedText,
  fieldOf,
  hintText,
  inputText,
  pageValue,
  rangeErrorText,
  savedNumber,
  savedStored,
  valueText,
  type JobSettingField,
} from './job-settings.fields';
import { JobSettingsStore } from './job-settings.store';

type PendingSave = z.infer<typeof jobSettingsWriteSchema>;
type SettingKey = keyof JobSettings;
type Drafts = Record<SettingKey, string>;
type SettingsTab = 'limits' | 'sync';

interface ConfirmedChange {
  readonly key: SettingKey;
  readonly text: string;
  readonly timing: string;
}

/**
 * The stored pending save. The changed keys and the installer value survive a reload, so a
 * matching receipt still shows `Save confirmed` after the read already holds the write (R2).
 */
interface PendingRecord {
  readonly request: PendingSave;
  readonly changed: readonly SettingKey[];
  readonly installerBatchConcurrency: number;
}

const settingKeySchema = z.enum([
  'batchConcurrency',
  'jobBatchSize',
  'googleBatchLimit',
  'quotaTimeLimitSeconds',
  'quotaMaxWaitSeconds',
]);

const pendingRecordSchema = z.strictObject({
  request: jobSettingsWriteSchema,
  changed: z.array(settingKeySchema).min(1),
  installerBatchConcurrency: z.number().int().min(1).max(64),
});

const EMPTY_DRAFTS: Drafts = {
  batchConcurrency: '',
  jobBatchSize: '',
  googleBatchLimit: '',
  quotaTimeLimitSeconds: '',
  quotaMaxWaitSeconds: '',
};

@Component({
  selector: 'app-job-settings',
  imports: [
    FormsModule,
    NgTemplateOutlet,
    RouterLink,
    MatButtonModule,
    MatFormFieldModule,
    MatIconModule,
    MatInputModule,
    MatTabsModule,
    ScheduleEditSheet,
  ],
  providers: [SchedulesStore],
  templateUrl: './job-settings.html',
  styleUrls: ['../jobs/jobs.css', './job-settings.css'],
})
export class JobSettingsPage implements OnDestroy, OnInit {
  protected readonly auth = inject(AuthStore);
  protected readonly store = inject(JobSettingsStore);
  /** The Sync schedules tab reads the seeded `system` schedules through its own list store. */
  protected readonly sync = inject(SchedulesStore);
  protected readonly tab = signal<SettingsTab>('limits');
  protected readonly syncVisible = computed(() =>
    syncSchedulesVisible(this.auth),
  );
  protected readonly showSync = computed(
    () => this.syncVisible() && this.tab() === 'sync',
  );
  protected readonly syncRows = computed(() =>
    (this.sync.page()?.schedules ?? []).map((schedule) =>
      syncScheduleGridRow(schedule, this.clock),
    ),
  );
  protected readonly syncFooter = computed(() => {
    const page = this.sync.page();
    if (page) return syncSchedulesFooter(page.matching);
    if (this.sync.loading()) return 'Loading schedules';
    // An unavailable list has no observed count; never report it as zero (R2).
    return 'Sync schedules unavailable';
  });
  protected readonly editOpen = signal(false);
  protected readonly editing = signal<JobSchedule | null>(null);
  protected readonly editError = signal('');
  protected readonly editNow = signal(new Date());
  protected readonly editSaving = signal(false);
  protected readonly cards = JOB_SETTINGS_CARDS.map((card) => ({
    ...card,
    fields: JOB_SETTINGS_FIELDS.filter((field) => field.card === card.id),
  }));
  protected readonly drafts = signal<Drafts>(EMPTY_DRAFTS);
  /** The keys the person edited. A newer read never turns an untouched field into an edit. */
  protected readonly edited = signal<ReadonlySet<SettingKey>>(new Set());
  protected readonly installerMode = signal(false);
  protected readonly baseRevision = signal<number | null>(null);
  protected readonly busy = signal(false);
  protected readonly saving = signal(false);
  protected readonly pending = signal<PendingRecord | null>(null);
  protected readonly receipt = signal<JobSettingsReceipt | null>(null);
  protected readonly confirmed = signal<readonly ConfirmedChange[]>([]);
  protected readonly conflict = signal(false);
  protected readonly error = signal('');
  protected readonly notice = signal('');
  protected readonly storageError = signal('');

  protected readonly canWrite = computed(() => {
    const state = this.store.state();
    return (
      !!state &&
      this.store.readable() &&
      this.auth.can('job-settings:manage', {
        kind: 'district',
        customerId: state.customerId,
      })
    );
  });
  /** The read-only page of frame 05: a read grant without the manage grant. */
  protected readonly readOnly = computed(
    () => !!this.store.state() && !this.auth.interrupted() && !this.canWrite(),
  );
  /** The pending section replaces the action row until a save request starts again. */
  protected readonly pendingVisible = computed(
    () => !!this.pending() && !this.saving(),
  );
  /**
   * The draft waits for a request answer or for a pending save to settle (R1). The inputs and
   * the installer action take no change while a request runs or a pending save exists.
   */
  protected readonly frozen = computed(
    () => this.busy() || this.saving() || !!this.pending(),
  );
  protected readonly changed = computed(() =>
    JOB_SETTINGS_FIELDS.filter((field) => this.changedOf(field.key)).map(
      (field) => field.key,
    ),
  );
  protected readonly errorCount = computed(
    () =>
      JOB_SETTINGS_FIELDS.filter((field) => !!this.errorOf(field.key)).length,
  );
  protected readonly statusText = computed(() => {
    const state = this.store.state();
    if (!state) return '';
    const change = state.lastChange;
    if (!change)
      return 'No saved changes. The installer value and the defaults apply.';
    return `Last changed by ${change.actorDisplayName} · ${formatDate(change.savedAt, 'medium', 'en-US')}`;
  });
  protected readonly stateText = computed(() => {
    if (this.saving()) return 'Saving job settings.';
    const errors = this.errorCount();
    if (errors) return errorCountText(errors);
    const changes = this.changed().length;
    if (!changes) return '';
    return `${changes} unsaved ${changes === 1 ? 'change' : 'changes'}`;
  });
  protected readonly saveDisabled = computed(
    () =>
      !this.canWrite() ||
      this.busy() ||
      !this.changed().length ||
      this.errorCount() > 0 ||
      this.store.stale() ||
      this.store.loading() ||
      this.conflict() ||
      !!this.pending(),
  );
  protected readonly discardDisabled = computed(
    () =>
      this.busy() ||
      !this.changed().length ||
      this.store.stale() ||
      this.store.loading(),
  );
  protected readonly refreshDisabled = computed(
    () => this.store.loading() || this.busy() || !this.store.readable(),
  );

  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly clock = new Date();
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly principal = this.auth.session()?.identity.id ?? '';
  private readonly storageKey = `cc.job-settings.pending.${this.principal}`;
  private operation = 0;
  private destroyed = false;
  private sessionKey = '';
  private querySubscription: Subscription | null = null;
  private syncOpen = false;
  private editSession = 0;

  constructor() {
    try {
      const raw = sessionStorage.getItem(this.storageKey);
      if (raw) {
        const record = pendingRecordSchema.parse(JSON.parse(raw));
        this.pending.set(record);
        this.applyPending(record);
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
      const previous = this.sessionKey;
      this.sessionKey = key;
      untracked(() => {
        this.operation += 1;
        this.busy.set(false);
        this.saving.set(false);
        if (previous && this.pending())
          this.error.set(
            'We have not received a save confirmation. Check the save status before editing.',
          );
      });
    });
    effect(() => {
      const state = this.store.state();
      untracked(() => {
        if (state) this.syncState(state);
      });
    });
    effect(() => {
      if (!this.syncVisible()) untracked(() => this.openTab('limits'));
    });
    // A list read that removes the row or its manage permission closes the sheet with the built
    // refusal above the grid.
    effect(() => {
      if (!this.editOpen()) return;
      const editing = this.editing();
      const rows = this.syncRows();
      const page = this.sync.page();
      if (!editing || !page) return;
      const row = rows.find(
        (item) => item.schedule.scheduleId === editing.scheduleId,
      );
      if (row?.schedule.canManage) return;
      untracked(() => {
        this.editSession++;
        this.editOpen.set(false);
        if (row && !this.editError())
          this.editError.set('You can no longer change this schedule.');
        this.focusEditButton(editing.displayId);
      });
    });
  }

  ngOnInit() {
    this.sync.systemOnly.set(true);
    this.querySubscription = this.route.queryParamMap.subscribe((params) => {
      this.openTab(
        params.get('view') === 'sync' && this.syncVisible() ? 'sync' : 'limits',
      );
    });
    void this.store.refresh();
  }

  ngOnDestroy() {
    this.destroyed = true;
    this.operation += 1;
    this.editSession += 1;
    this.querySubscription?.unsubscribe();
    this.sync.leave();
  }

  protected hintOf(field: JobSettingField): string {
    return hintText(field, this.store.state()?.installerBatchConcurrency ?? 1);
  }

  protected errorOf(key: SettingKey): string {
    const state = this.store.state();
    if (!state || !this.store.readable() || this.auth.interrupted()) return '';
    const field = fieldOf(key);
    if (key === 'batchConcurrency' && this.installerMode()) return '';
    // A saved value keeps its meaning until the person edits the field (design gap 3, R7).
    if (!this.edited().has(key)) return '';
    const text = this.drafts()[key];
    if (!/^\d+$/.test(text)) return rangeErrorText(field);
    const value = Number(text);
    return value >= field.min && value <= field.max
      ? ''
      : rangeErrorText(field);
  }

  protected changedOf(key: SettingKey): boolean {
    const state = this.store.state();
    if (!state || !this.edited().has(key)) return false;
    const stored = savedStored(state, key);
    if (key === 'batchConcurrency') {
      const installer = stored === null;
      if (this.installerMode() !== installer) return true;
      if (installer) return false;
      return Number(this.drafts()[key]) !== stored;
    }
    // The draft holds the page unit, so compare it with the saved value in the same unit.
    return (
      Number(this.drafts()[key]) !==
      pageValue(stored ?? state.effective[key], fieldOf(key))
    );
  }

  protected endHintOf(key: SettingKey): string {
    const state = this.store.state();
    if (!state || !this.changedOf(key) || this.errorOf(key)) return '';
    const field = fieldOf(key);
    return changedText(field, pageValue(appliedStored(state, key), field));
  }

  protected valueOf(key: SettingKey): string {
    const state = this.store.state();
    if (!state) return '';
    const field = fieldOf(key);
    return `${valueText(pageValue(appliedStored(state, key), field))} ${field.unit}`;
  }

  protected edit(key: SettingKey, value: string) {
    if (this.frozen()) return;
    this.drafts.update((drafts) => ({ ...drafts, [key]: value }));
    if (key === 'batchConcurrency') this.installerMode.set(false);
    this.edited.update((edited) => new Set(edited).add(key));
    this.receipt.set(null);
    this.confirmed.set([]);
  }

  protected useInstaller() {
    const state = this.store.state();
    if (!state || this.frozen() || this.installerMode() || !this.canWrite())
      return;
    this.installerMode.set(true);
    this.drafts.update((drafts) => ({
      ...drafts,
      batchConcurrency: inputText(state.installerBatchConcurrency),
    }));
    this.edited.update((edited) => new Set(edited).add('batchConcurrency'));
    this.receipt.set(null);
    this.confirmed.set([]);
    this.focusResult(this.operation, 'input#batchConcurrency');
  }

  protected discard() {
    const state = this.store.state();
    if (!state || this.busy() || this.store.stale() || this.store.loading())
      return;
    this.loadDrafts(state);
    this.conflict.set(false);
    this.receipt.set(null);
    this.confirmed.set([]);
    this.error.set('');
    this.notice.set('');
    this.focusResult(this.operation, 'input#batchConcurrency');
  }

  protected keepEdits() {
    const state = this.store.state();
    if (!state || this.store.stale() || this.store.loading()) return;
    this.baseRevision.set(state.revision);
    this.conflict.set(false);
    this.error.set('');
    this.focusResult(this.operation, 'input#batchConcurrency');
  }

  protected refresh() {
    if (this.refreshDisabled()) return;
    void this.store.refresh();
  }

  /** The text of a field that holds its saved value. */
  private savedText(state: JobSettingsState, key: SettingKey): string {
    if (key === 'batchConcurrency')
      return inputText(
        state.settings?.batchConcurrency ?? state.installerBatchConcurrency,
      );
    return inputText(pageValue(savedNumber(state, key), fieldOf(key)));
  }

  private loadDrafts(state: JobSettingsState) {
    this.installerMode.set((state.settings?.batchConcurrency ?? null) === null);
    this.drafts.set({
      batchConcurrency: this.savedText(state, 'batchConcurrency'),
      jobBatchSize: this.savedText(state, 'jobBatchSize'),
      googleBatchLimit: this.savedText(state, 'googleBatchLimit'),
      quotaTimeLimitSeconds: this.savedText(state, 'quotaTimeLimitSeconds'),
      quotaMaxWaitSeconds: this.savedText(state, 'quotaMaxWaitSeconds'),
    });
    this.baseRevision.set(state.revision);
    this.edited.set(new Set());
  }

  /**
   * A newer read lands over the form (R5). Edited fields keep their draft. Untouched fields take
   * the new saved values, so the next save never repeats an old value over a concurrent change.
   */
  private rebase(state: JobSettingsState) {
    const edited = this.edited();
    const drafts = { ...this.drafts() };
    for (const field of JOB_SETTINGS_FIELDS)
      if (!edited.has(field.key))
        drafts[field.key] = this.savedText(state, field.key);
    if (!edited.has('batchConcurrency'))
      this.installerMode.set(
        (state.settings?.batchConcurrency ?? null) === null,
      );
    this.drafts.set(drafts);
    this.baseRevision.set(state.revision);
  }

  private syncState(state: JobSettingsState) {
    if (this.pending()) {
      // The pending request is frozen. An installer-mode draft names the loaded installer value.
      if (this.installerMode())
        this.drafts.update((drafts) => ({
          ...drafts,
          batchConcurrency: inputText(state.installerBatchConcurrency),
        }));
      return;
    }
    if (this.edited().size) this.rebase(state);
    else this.loadDrafts(state);
  }

  private applyPending(record: PendingRecord) {
    const input = record.request;
    this.installerMode.set(input.settings.batchConcurrency === null);
    this.drafts.set({
      batchConcurrency: inputText(
        input.settings.batchConcurrency ??
          this.store.state()?.installerBatchConcurrency ??
          record.installerBatchConcurrency,
      ),
      jobBatchSize: inputText(input.settings.jobBatchSize),
      googleBatchLimit: inputText(input.settings.googleBatchLimit),
      quotaTimeLimitSeconds: inputText(
        input.settings.quotaTimeLimitSeconds / 60,
      ),
      quotaMaxWaitSeconds: inputText(input.settings.quotaMaxWaitSeconds),
    });
    this.baseRevision.set(input.expectedRevision);
    this.edited.set(new Set(record.changed));
  }

  /** The value that a save body sends for one field. An untouched field keeps the saved value. */
  private storedFor(state: JobSettingsState, key: SettingKey): number | null {
    if (!this.changedOf(key)) return savedStored(state, key);
    if (key === 'batchConcurrency')
      return this.installerMode() ? null : Number(this.drafts()[key]);
    return Number(this.drafts()[key]) * fieldOf(key).scale;
  }

  private persistPending(value: PendingRecord | null) {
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

  private focusResult(operation: number, selector: string) {
    afterNextRender(
      () => {
        if (this.destroyed || operation !== this.operation) return;
        this.element.nativeElement
          .querySelector<HTMLElement>(selector)
          ?.focus();
      },
      { injector: this.injector },
    );
  }

  protected async save() {
    const state = this.store.state();
    if (
      !state ||
      !this.canWrite() ||
      this.busy() ||
      this.store.stale() ||
      this.store.loading() ||
      this.conflict()
    )
      return;
    const retry = !!this.pending();
    let record = this.pending();
    if (record && record.request.customerId !== state.customerId) {
      this.error.set(
        'The pending save belongs to another customer. Contact the installation operator.',
      );
      return;
    }
    if (!record) {
      if (!this.changed().length || this.errorCount()) return;
      const parsed = jobSettingsWriteSchema.safeParse({
        requestId: crypto.randomUUID(),
        customerId: state.customerId,
        expectedRevision: this.baseRevision() ?? state.revision,
        settings: {
          batchConcurrency: this.storedFor(state, 'batchConcurrency'),
          jobBatchSize: this.storedFor(state, 'jobBatchSize'),
          googleBatchLimit: this.storedFor(state, 'googleBatchLimit'),
          quotaTimeLimitSeconds: this.storedFor(state, 'quotaTimeLimitSeconds'),
          quotaMaxWaitSeconds: this.storedFor(state, 'quotaMaxWaitSeconds'),
        },
      });
      if (!parsed.success) {
        this.error.set('The settings are invalid. Check each value and retry.');
        return;
      }
      record = {
        request: parsed.data,
        changed: this.changed(),
        installerBatchConcurrency: state.installerBatchConcurrency,
      };
      this.persistPending(record);
    }
    const operation = ++this.operation;
    const csrf = this.auth.session()?.csrfToken;
    this.busy.set(true);
    this.saving.set(true);
    this.error.set('');
    this.notice.set('');
    this.receipt.set(null);
    try {
      const response = await this.auth.request(
        '/api/job-settings',
        record.request,
      );
      const body: unknown = await response.json();
      if (!this.current(operation, csrf)) return;
      if (response.ok) await this.acceptReceipt(body, record);
      else if (response.status === 409) {
        this.persistPending(null);
        this.conflict.set(true);
        this.error.set(
          'The saved settings changed or this request conflicts with an earlier save. Refresh and review the latest settings.',
        );
        await this.store.refresh();
      } else if (
        !retry &&
        (response.status === 403 || response.status === 400)
      ) {
        this.persistPending(null);
        this.error.set(
          response.status === 403
            ? 'You do not have permission to save these settings. Your edits are still in the form.'
            : 'The settings are invalid. Check each value and retry.',
        );
      } else throw new Error();
    } catch {
      if (this.current(operation, csrf))
        this.error.set(
          'We have not received a save confirmation. Check the save status before editing.',
        );
    } finally {
      if (operation === this.operation) {
        this.busy.set(false);
        this.saving.set(false);
        this.focusResult(operation, this.resultSelector());
      }
    }
  }

  protected async checkReceipt() {
    const record = this.pending();
    if (
      !record ||
      this.busy() ||
      !this.store.readable() ||
      this.auth.interrupted()
    )
      return;
    const operation = ++this.operation;
    const csrf = this.auth.session()?.csrfToken;
    this.busy.set(true);
    this.error.set('');
    this.notice.set('Checking the save receipt.');
    try {
      const response = await this.auth.request(
        `/api/job-settings/receipts/${record.request.requestId}`,
      );
      const body: unknown = await response.json();
      if (!this.current(operation, csrf)) return;
      if (response.ok) await this.acceptReceipt(body, record);
      else if (response.status === 404)
        this.notice.set(
          'The save is not confirmed yet. Select Retry save to try again.',
        );
      else throw new Error();
    } catch {
      if (this.current(operation, csrf)) {
        this.notice.set('');
        this.error.set(
          'The save status is unavailable. Check your connection and account access, then try again.',
        );
      }
    } finally {
      if (operation === this.operation) {
        this.busy.set(false);
        this.focusResult(operation, this.resultSelector());
      }
    }
  }

  private resultSelector(): string {
    if (this.receipt()) return '#receipt-title';
    if (this.pendingVisible()) return '#pending-title';
    if (this.conflict()) return '#conflict-title';
    return '#settings-status';
  }

  /** The receipt must match this save. The stored change list survives a reload (R2, R3). */
  private async acceptReceipt(body: unknown, record: PendingRecord) {
    const receipt = jobSettingsReceiptSchema.parse(body);
    const input = record.request;
    if (
      receipt.requestId !== input.requestId ||
      receipt.customerId !== input.customerId ||
      receipt.revision !== input.expectedRevision + 1 ||
      JOB_SETTINGS_FIELDS.some(
        (field) => receipt.settings[field.key] !== input.settings[field.key],
      )
    )
      throw new Error();
    const installer =
      this.store.state()?.installerBatchConcurrency ??
      record.installerBatchConcurrency;
    this.receipt.set(receipt);
    this.baseRevision.set(receipt.revision);
    this.confirmed.set(
      record.changed.map((key) => {
        const field = fieldOf(key);
        return {
          key,
          text: `${field.label}: ${valueText(
            pageValue(receipt.settings[key] ?? installer, field),
          )} ${field.unit}.`,
          timing: field.after,
        };
      }),
    );
    this.conflict.set(false);
    this.notice.set('');
    this.error.set('');
    this.edited.set(new Set());
    this.persistPending(null);
    await this.store.refresh();
  }

  protected selectTab(next: SettingsTab) {
    if (this.tab() === next) return;
    this.openTab(next);
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: next === 'sync' ? { view: 'sync' } : { view: null },
      queryParamsHandling: 'merge',
    });
  }

  private openTab(next: SettingsTab) {
    if (this.tab() === next && (next === 'limits' || this.syncOpen)) return;
    this.tab.set(next);
    this.editSession++;
    this.editOpen.set(false);
    this.editError.set('');
    if (next === 'sync') {
      this.syncOpen = true;
      void this.sync.init();
    } else if (this.syncOpen) {
      this.syncOpen = false;
      this.sync.leave();
    }
  }

  protected syncRefresh() {
    void this.sync.refresh();
  }

  protected openEdit(schedule: JobSchedule) {
    if (!schedule.canManage || this.editSaving()) return;
    this.editError.set('');
    this.editNow.set(new Date());
    this.editing.set(schedule);
    this.editSession++;
    this.editOpen.set(true);
  }

  protected closeEdit() {
    if (this.editSaving()) return;
    this.finishEdit();
  }

  private finishEdit() {
    const schedule = this.editing();
    this.editSession++;
    this.editOpen.set(false);
    this.editError.set('');
    if (schedule) this.focusEditButton(schedule.displayId);
  }

  /** Edit schedule changes timing only; a confirmed save rereads the two rows (Scope 5). */
  protected saveEdit(body: JobScheduleBody) {
    const schedule = this.editing();
    if (!schedule || this.editSaving()) return;
    this.editError.set('');
    const session = this.editSession;
    const principal = this.principal;
    const current = () =>
      !this.destroyed &&
      session === this.editSession &&
      !this.auth.interrupted() &&
      this.auth.session()?.identity.id === principal;
    this.editSaving.set(true);
    void (async () => {
      try {
        const response = await this.auth.request(
          `/api/jobs/${encodeURIComponent(schedule.job.displayId)}/schedule/change`,
          body,
        );
        if (!current()) return;
        if (response.ok) {
          const parsed = jobScheduleResponseSchema.safeParse(
            await response.json().catch(() => null),
          );
          if (!current()) return;
          const next = parsed.success ? parsed.data.schedule : null;
          if (
            !next ||
            next.scheduleId !== schedule.scheduleId ||
            next.displayId !== schedule.displayId ||
            next.job.displayId !== schedule.job.displayId
          ) {
            this.editError.set(scheduleUnconfirmedMessage('change'));
            return;
          }
          this.finishEdit();
          void this.sync.refresh();
          return;
        }
        const refusal = refusalReason(await response.json().catch(() => null));
        if (!current()) return;
        this.editError.set(
          scheduleWriteMessage(response.status, refusal, 'change'),
        );
        if (response.status === 403 || response.status === 404)
          await this.sync.refresh();
      } catch {
        if (current())
          this.editError.set(
            'Cannot reach Campus Commander. The schedule did not save.',
          );
      } finally {
        this.editSaving.set(false);
      }
    })();
  }

  private focusEditButton(displayId: string) {
    afterNextRender(
      () => {
        if (this.destroyed) return;
        const element = this.element.nativeElement;
        const target =
          element.querySelector<HTMLElement>(`#edit-schedule-${displayId}`) ??
          element.querySelector<HTMLElement>('#sync-edit-error') ??
          element.querySelector<HTMLElement>('#sync-schedules-tab') ??
          element.querySelector<HTMLElement>('#job-limits-tab');
        target?.focus();
      },
      { injector: this.injector },
    );
  }
}

function refusalReason(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const reason = (value as { reason?: unknown }).reason;
  return typeof reason === 'string' ? reason : null;
}
