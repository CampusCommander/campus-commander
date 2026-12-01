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
import { formatDate } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { z } from 'zod';
import {
  jobSettingsReceiptSchema,
  jobSettingsWriteSchema,
  type JobSettings,
  type JobSettingsReceipt,
  type JobSettingsState,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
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
type Drafts = Record<keyof JobSettings, string>;
type StoredKey = Exclude<keyof JobSettings, 'batchConcurrency'>;

interface ConfirmedChange {
  readonly key: keyof JobSettings;
  readonly text: string;
  readonly timing: string;
}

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
    RouterLink,
    MatButtonModule,
    MatFormFieldModule,
    MatIconModule,
    MatInputModule,
  ],
  templateUrl: './job-settings.html',
  styleUrl: './job-settings.css',
})
export class JobSettingsPage implements OnDestroy, OnInit {
  protected readonly auth = inject(AuthStore);
  protected readonly store = inject(JobSettingsStore);
  protected readonly cards = JOB_SETTINGS_CARDS.map((card) => ({
    ...card,
    fields: JOB_SETTINGS_FIELDS.filter((field) => field.card === card.id),
  }));
  protected readonly drafts = signal<Drafts>(EMPTY_DRAFTS);
  protected readonly installerMode = signal(false);
  protected readonly baseRevision = signal<number | null>(null);
  protected readonly dirty = signal(false);
  protected readonly busy = signal(false);
  protected readonly saving = signal(false);
  protected readonly pending = signal<PendingSave | null>(null);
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

  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly principal = this.auth.session()?.identity.id ?? '';
  private readonly storageKey = `cc.job-settings.pending.${this.principal}`;
  private operation = 0;
  private destroyed = false;
  private sessionKey = '';

  constructor() {
    try {
      const raw = sessionStorage.getItem(this.storageKey);
      if (raw) {
        const saved = jobSettingsWriteSchema.parse(JSON.parse(raw));
        this.pending.set(saved);
        this.applyPending(saved);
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
        if (!state || this.dirty() || this.pending()) return;
        this.loadDrafts(state);
      });
    });
  }

  ngOnInit() {
    void this.store.refresh();
  }

  ngOnDestroy() {
    this.destroyed = true;
    this.operation += 1;
  }

  protected hintOf(field: JobSettingField): string {
    return hintText(field, this.store.state()?.installerBatchConcurrency ?? 1);
  }

  protected errorOf(key: keyof JobSettings): string {
    const state = this.store.state();
    if (!state || !this.store.readable() || this.auth.interrupted()) return '';
    const field = fieldOf(key);
    if (key === 'batchConcurrency' && this.installerMode()) return '';
    const text = this.drafts()[key];
    if (text === inputText(pageValue(appliedStored(state, key), field)))
      return '';
    if (!/^\d+$/.test(text)) return rangeErrorText(field);
    const value = Number(text);
    return value >= field.min && value <= field.max
      ? ''
      : rangeErrorText(field);
  }

  protected changedOf(key: keyof JobSettings): boolean {
    const state = this.store.state();
    if (!state) return false;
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

  protected endHintOf(key: keyof JobSettings): string {
    const state = this.store.state();
    if (!state || !this.changedOf(key) || this.errorOf(key)) return '';
    const field = fieldOf(key);
    return changedText(
      field,
      pageValue(appliedStored(state, key), field),
    );
  }

  protected valueOf(key: keyof JobSettings): string {
    const state = this.store.state();
    if (!state) return '';
    const field = fieldOf(key);
    return `${valueText(pageValue(appliedStored(state, key), field))} ${field.unit}`;
  }

  protected edit(key: keyof JobSettings, value: string) {
    this.drafts.update((drafts) => ({ ...drafts, [key]: value }));
    if (key === 'batchConcurrency') this.installerMode.set(false);
    this.dirty.set(true);
    this.receipt.set(null);
    this.confirmed.set([]);
  }

  protected useInstaller() {
    const state = this.store.state();
    if (!state || this.installerMode() || !this.canWrite()) return;
    this.installerMode.set(true);
    this.drafts.update((drafts) => ({
      ...drafts,
      batchConcurrency: inputText(state.installerBatchConcurrency),
    }));
    this.dirty.set(true);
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

  private loadDrafts(state: JobSettingsState) {
    const saved = state.settings?.batchConcurrency ?? null;
    this.installerMode.set(saved === null);
    this.drafts.set({
      batchConcurrency: inputText(saved ?? state.installerBatchConcurrency),
      jobBatchSize: inputText(
        pageValue(savedNumber(state, 'jobBatchSize'), fieldOf('jobBatchSize')),
      ),
      googleBatchLimit: inputText(
        pageValue(
          savedNumber(state, 'googleBatchLimit'),
          fieldOf('googleBatchLimit'),
        ),
      ),
      quotaTimeLimitSeconds: inputText(
        pageValue(
          savedNumber(state, 'quotaTimeLimitSeconds'),
          fieldOf('quotaTimeLimitSeconds'),
        ),
      ),
      quotaMaxWaitSeconds: inputText(
        pageValue(
          savedNumber(state, 'quotaMaxWaitSeconds'),
          fieldOf('quotaMaxWaitSeconds'),
        ),
      ),
    });
    this.baseRevision.set(state.revision);
    this.dirty.set(false);
  }

  private applyPending(input: PendingSave) {
    this.installerMode.set(input.settings.batchConcurrency === null);
    this.drafts.set({
      batchConcurrency: inputText(input.settings.batchConcurrency ?? 1),
      jobBatchSize: inputText(input.settings.jobBatchSize),
      googleBatchLimit: inputText(input.settings.googleBatchLimit),
      quotaTimeLimitSeconds: inputText(
        input.settings.quotaTimeLimitSeconds / 60,
      ),
      quotaMaxWaitSeconds: inputText(input.settings.quotaMaxWaitSeconds),
    });
    this.baseRevision.set(input.expectedRevision);
    this.dirty.set(true);
  }

  private numberFor(state: JobSettingsState, key: StoredKey): number {
    if (!this.changedOf(key)) return savedNumber(state, key);
    return Number(this.drafts()[key]) * fieldOf(key).scale;
  }

  private persistPending(value: PendingSave | null) {
    this.pending.set(value);
    try {
      if (value)
        sessionStorage.setItem(this.storageKey, JSON.stringify(value));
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
    let input = this.pending();
    if (input && input.customerId !== state.customerId) {
      this.error.set(
        'The pending save belongs to another customer. Contact the installation operator.',
      );
      return;
    }
    const before = state;
    if (!input) {
      if (!this.changed().length || this.errorCount()) return;
      const parsed = jobSettingsWriteSchema.safeParse({
        requestId: crypto.randomUUID(),
        customerId: state.customerId,
        expectedRevision: this.baseRevision() ?? state.revision,
        settings: {
          batchConcurrency: this.installerMode()
            ? null
            : Number(this.drafts().batchConcurrency),
          jobBatchSize: this.numberFor(state, 'jobBatchSize'),
          googleBatchLimit: this.numberFor(state, 'googleBatchLimit'),
          quotaTimeLimitSeconds: this.numberFor(state, 'quotaTimeLimitSeconds'),
          quotaMaxWaitSeconds: this.numberFor(state, 'quotaMaxWaitSeconds'),
        },
      });
      if (!parsed.success) {
        this.error.set('The settings are invalid. Check each value and retry.');
        return;
      }
      input = parsed.data;
      this.persistPending(input);
    }
    const operation = ++this.operation;
    const csrf = this.auth.session()?.csrfToken;
    this.busy.set(true);
    this.saving.set(true);
    this.error.set('');
    this.notice.set('');
    this.receipt.set(null);
    try {
      const response = await this.auth.request('/api/job-settings', input);
      const body: unknown = await response.json();
      if (!this.current(operation, csrf)) return;
      if (response.ok) this.acceptReceipt(body, input, before);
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
    this.notice.set('Checking the save receipt.');
    try {
      const response = await this.auth.request(
        `/api/job-settings/receipts/${input.requestId}`,
      );
      const body: unknown = await response.json();
      if (!this.current(operation, csrf)) return;
      const state = this.store.state();
      if (response.ok) {
        if (state) this.acceptReceipt(body, input, state);
      } else if (response.status === 404)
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

  private async acceptReceipt(
    body: unknown,
    input: PendingSave,
    before: JobSettingsState,
  ) {
    const receipt = jobSettingsReceiptSchema.parse(body);
    if (
      receipt.requestId !== input.requestId ||
      receipt.customerId !== input.customerId ||
      receipt.revision !== input.expectedRevision + 1 ||
      JOB_SETTINGS_FIELDS.some(
        (field) => receipt.settings[field.key] !== input.settings[field.key],
      )
    )
      throw new Error();
    this.receipt.set(receipt);
    this.baseRevision.set(receipt.revision);
    this.confirmed.set(
      JOB_SETTINGS_FIELDS.filter(
        (field) =>
          receipt.settings[field.key] !== savedStored(before, field.key),
      ).map((field) => ({
        key: field.key,
        text: `${field.label}: ${valueText(
          pageValue(
            receipt.settings[field.key] ?? before.installerBatchConcurrency,
            field,
          ),
        )} ${field.unit}.`,
        timing: field.after,
      })),
    );
    this.conflict.set(false);
    this.notice.set('');
    this.error.set('');
    this.dirty.set(false);
    this.persistPending(null);
    await this.store.refresh();
  }
}