import {
  Component,
  DestroyRef,
  ElementRef,
  HostListener,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { CdkTrapFocus } from '@angular/cdk/a11y';
import { CdkTextareaAutosize } from '@angular/cdk/text-field';
import { ErrorStateMatcher } from '@angular/material/core';
import { MatButtonModule } from '@angular/material/button';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatSelect, MatSelectModule } from '@angular/material/select';
import { MatTooltip, MatTooltipModule } from '@angular/material/tooltip';
import {
  DEVICE_UPDATE_FIELD_LABELS,
  jobDetailSchema,
  type DeviceDetail,
  type DeviceUpdateEdit,
  type DeviceUpdateField,
  type DeviceUpdateJobReceipt,
  type DeviceUpdateMode,
  type DeviceUpdatePreview,
  type DeviceUpdateSelectionChange,
  type DeviceUpdateTarget,
  type JobDetail,
  type JobScheduleBody,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { formatTimestamp } from '../jobs/job-fields';
import {
  RECEIPT_HEADING,
  RECEIPT_NEXT_STEP,
  SCHEDULE_RECEIPT_HEADING,
  receiptCountLine,
  receiptSubtitle,
  scheduleReceiptLine,
} from '../jobs/job-receipt-messages';
import type { ScheduleFormState } from '../jobs/schedule-text';
import { WhenToRun, type WhenChoice } from '../jobs/when-to-run';
import { DevicesStore } from './devices.store';
import { DEVICE_GRID_ID } from './device-descriptor';
import {
  DEVICE_SINGLE_UPDATE_DRAFT_FIELDS,
  DEVICE_UPDATE_DRAFT_FIELDS,
  DeviceSingleUpdateDraftStore,
  DeviceUpdateDraftStore,
  type DeviceUpdateDraftMode,
} from './device-update-draft.store';
import {
  DeviceUpdateConfirmationStore,
  type SubmittedConfirmation,
} from './device-update-confirmation.store';
import { DevicePreviewRefresh } from './device-preview-refresh';
import {
  STALE_MARKER_SHOW_DELAY_MS,
  STALE_MARKER_TEXT,
  alignStaleShimmerPhase,
  bindStaleCellTooltip,
} from '../entity-kit/stale-marker';
import {
  FROZEN_TARGETS_SENTENCE,
  acknowledgementLabel,
  approvedValueText,
  changeSentences,
  confirmationHeading,
  confirmationMayExist,
  confirmationMetaLine,
  confirmTitle,
  duplicateTagEvidence,
  duplicateTagLine,
  duplicateTagNotes,
  destinationOutsideScopeText,
  expiryLine,
  flowExpiry,
  gridReviewNote,
  observedValueText,
  previewCountLine,
  previewMetaLine,
  previewTitle,
  problemSummary,
  singleDeviceReviewNote,
  staleWarning,
  targetNote,
  targetGroups,
  targetSentences,
  unchangedSentence,
  type FlowActionId,
  type FlowProblem,
  type FlowProblemKind,
  type DuplicateTagEvidence,
  type TargetGroup,
} from './device-update-flow';
import { DeviceUpdateFlow } from './device-update-flow';
import {
  changedFieldsText,
  deviceCountText,
  deviceUpdateClearNote,
  deviceUpdateValueCounter,
  deviceUpdateValueError,
  deviceUpdateValueHint,
  updateDeviceOrgUnitNote,
} from './device-update-messages';
import { DeviceUpdateProblem } from './device-update-problem';
import { DeviceGridDraftStore } from './device-grid-draft.store';
import { DeviceOrgUnitTreeStore } from './device-org-unit-tree.store';
import { DeviceOrgUnitPicker } from './device-org-unit-picker';
import { DevicePathText } from './device-path-text';

export type SheetStep = 'prepare' | 'edit' | 'review' | 'confirm' | 'done';

/**
 * The draft that the sheet prepares: the browsing selection, the grid draft, or one device
 * from device details (addendum section 8).
 */
export type SheetSource = 'selection' | 'grid' | 'device';

/**
 * The field API that both sheet drafts offer. The selection draft holds the four fields of
 * the bulk sheet, and the single-device draft holds the five fields of the record.
 */
interface DeviceUpdateFieldDraft {
  modeOf(field: DeviceUpdateField): DeviceUpdateDraftMode;
  valueOf(field: DeviceUpdateField): string;
  setMode(field: DeviceUpdateField, mode: DeviceUpdateDraftMode): void;
  setValue(field: DeviceUpdateField, value: string): void;
  orgUnitId(): string | null;
  setOrgUnit(unit: { orgUnitId: string | null; path: string }): void;
  readonly changed: () => boolean;
  readonly changedCount: () => number;
  readonly storageError: () => string;
  reset(): void;
}

/** The note of behavior item 12. The owner reviews this drafted string. */
export const SELECTION_CHANGED_NOTE =
  'The selection changed after this preview. Edit draft to preview the new selection.';

/**
 * Why a retained Move cannot be prepared while the tree read is not granted (UI-07).
 * The owner reviews this drafted string.
 */
export const ORG_UNIT_MOVE_BLOCKED_NOTE =
  'The draft keeps this destination. Campus Commander cannot prepare this move until the organization unit read is granted.';

const STEP_LABELS: readonly { id: SheetStep; label: string }[] = [
  { id: 'edit', label: 'Edit' },
  { id: 'review', label: 'Review' },
  { id: 'confirm', label: 'Confirm' },
];

interface DisplayStep {
  id: SheetStep;
  label: string;
  number: number;
  state: 'done' | 'active' | 'later';
}

/** Material asks this matcher for the error state of a value field. */
class ValueErrorMatcher implements ErrorStateMatcher {
  constructor(private readonly invalid: () => boolean) {}
  isErrorState(): boolean {
    return this.invalid();
  }
}

/**
 * The bulk action sheet of Update device (owner mockup of 2026-10-20). It holds the
 * draft, the frozen preview, the confirmation, and the receipt in one panel over the
 * grid. Above 600 px it is a standard side sheet without a scrim or focus trap.
 */
@Component({
  selector: 'app-device-update-sheet',
  imports: [
    FormsModule,
    CdkTrapFocus,
    CdkTextareaAutosize,
    MatButtonModule,
    MatCheckboxModule,
    MatFormFieldModule,
    MatIconModule,
    MatInputModule,
    MatSelectModule,
    MatTooltipModule,
    DeviceOrgUnitPicker,
    DevicePathText,
    DeviceUpdateProblem,
    WhenToRun,
  ],
  templateUrl: './device-update-sheet.html',
  styleUrl: './bulk-action-sheet.css',
})
export class DeviceUpdateSheet {
  /** The Devices page opens and closes the sheet. */
  readonly open = input.required<boolean>();
  /** The draft that Save changes prepared: the browsing selection, the grid, or one device. */
  readonly source = input<SheetSource>('selection');
  /** The one device that the device source edits. Device details supplies its values. */
  readonly device = input<DeviceDetail | null>(null);
  /** The page returns focus to the Bulk Actions button. */
  readonly closed = output<void>();
  /** The grid source asks the page to show the devices with pending changes. */
  readonly pendingViewRequested = output<void>();
  /** A receipt asks device details to read the device again (Figma 116:299). */
  readonly deviceReload = output<void>();

  protected readonly store = inject(DevicesStore);
  protected readonly draft = inject(DeviceUpdateDraftStore);
  /** The one-device draft that device details edits (addendum section 8). */
  protected readonly singleDraft = inject(DeviceSingleUpdateDraftStore);
  /** The grid draft that the grid source prepares, marks, and settles (DRAFT-02). */
  protected readonly gridDraft = inject(DeviceGridDraftStore);
  private readonly flow = inject(DeviceUpdateFlow);
  private readonly confirmations = inject(DeviceUpdateConfirmationStore);
  private readonly refreshes = inject(DevicePreviewRefresh);
  private readonly auth = inject(AuthStore);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly sheetTitle =
    viewChild<ElementRef<HTMLHeadingElement>>('sheetTitle');
  private readonly width = signal(globalThis.innerWidth ?? 1024);
  private readonly resize = () => this.width.set(globalThis.innerWidth);
  /** The recessed action step. A closed sheet keeps its draft outside this state. */
  protected readonly step = signal<SheetStep>('edit');
  protected readonly status = signal<'loading' | 'ready' | 'problem'>('ready');
  protected readonly problem = signal<FlowProblem | null>(null);
  protected readonly problemDetail = signal('');
  protected readonly preview = signal<DeviceUpdatePreview | null>(null);
  protected readonly targets = signal<DeviceUpdateTarget[]>([]);
  protected readonly receipt = signal<DeviceUpdateJobReceipt | null>(null);
  protected readonly job = signal<JobDetail | null>(null);
  protected readonly acknowledged = signal(false);
  protected readonly creating = signal(false);
  protected readonly preparing = signal(false);
  protected readonly submitted = signal<SubmittedConfirmation | null>(null);
  /**
   * The immutable edit list that the active preview froze. Confirm, a replay, and a
   * recovered receipt settle exactly this list, so a later grid edit keeps its own draft
   * and an accepted cell describes the request that the job owns (B8).
   */
  private readonly frozenEdits = signal<DeviceUpdateEdit[]>([]);
  private previewInput:
    | { kind: 'selection'; changes: DeviceUpdateSelectionChange[] }
    | { kind: 'edits'; edits: DeviceUpdateEdit[] }
    | null = null;
  private followedPreviewId: string | null = null;
  private replacementPreviewId: string | null = null;
  /** The Edit step reads the stored selection at open. */
  protected readonly loadingSelection = signal(true);
  protected readonly selectionExpired = signal(false);
  protected readonly selectionError = signal('');
  protected readonly editOffline = signal(false);
  protected readonly saving = signal(false);
  protected readonly saveError = signal('');
  protected readonly attempted = signal(false);
  /** The organization unit tree, its read state, and the picker (F3). */
  protected readonly orgUnitTree = inject(DeviceOrgUnitTreeStore);
  protected readonly pickerOpen = signal(false);
  protected readonly scopeCopied = signal('');
  private readonly orgUnitSelect = viewChild<MatSelect>('orgUnitSelect');
  /**
   * The Destination button. The template reference names a native button, so the query
   * reads its ElementRef explicitly; the default read returns the element without a
   * `nativeElement`, and the focus call then fails (UI-09).
   */
  private readonly destinationPicker = viewChild<
    ElementRef<HTMLButtonElement>,
    ElementRef<HTMLButtonElement>
  >('destinationPicker', { read: ElementRef });
  /** The Destination field host and tooltip of the stale marker (STALE-01). */
  private readonly destinationField = viewChild<
    ElementRef<HTMLElement>,
    ElementRef<HTMLElement>
  >('destinationField', { read: ElementRef });
  private readonly destinationTooltip =
    viewChild<MatTooltip>('destinationTooltip');
  /** The control that opened the picker, so focus returns there (UI-09). */
  private pickerOrigin: 'select' | 'destination' = 'select';
  private readonly loadedCount = signal<number | null>(null);
  /** The selection that the frozen preview was prepared from. */
  private readonly frozenSelection = signal<string | null>(null);
  /** Late answers for an earlier open or preview are dropped. */
  private generation = 0;
  /** A destroyed component drops every pending replacement and stops its follower. */
  private destroyed = false;

  protected readonly modal = computed(() => this.width() < 600);
  protected readonly SELECTION_CHANGED_NOTE = SELECTION_CHANGED_NOTE;
  protected readonly ORG_UNIT_MOVE_BLOCKED_NOTE = ORG_UNIT_MOVE_BLOCKED_NOTE;
  protected readonly frozen = FROZEN_TARGETS_SENTENCE;
  protected readonly staleNote = staleWarning;
  protected readonly orgUnitStale = computed(() => this.orgUnitTree.stale());
  protected readonly staleText = STALE_MARKER_TEXT;
  protected readonly staleShowDelay = STALE_MARKER_SHOW_DELAY_MS;
  protected readonly receiptHeading = computed(() =>
    this.receipt()?.schedule ? SCHEDULE_RECEIPT_HEADING : RECEIPT_HEADING,
  );
  protected readonly nextStep = RECEIPT_NEXT_STEP;
  protected readonly observed = observedValueText;
  protected readonly approved = approvedValueText;
  protected readonly note = targetNote;
  /** The text fields of the active draft, in the record order. */
  protected readonly fields = computed(() =>
    this.source() === 'device'
      ? DEVICE_SINGLE_UPDATE_DRAFT_FIELDS
      : DEVICE_UPDATE_DRAFT_FIELDS,
  );
  /** The draft that the active source edits. */
  private readonly fieldDraft = computed<DeviceUpdateFieldDraft>(() =>
    this.source() === 'device' ? this.singleDraft : this.draft,
  );
  /** Device details opened the sheet for one device (addendum section 8). */
  protected readonly deviceSource = computed(() => this.source() === 'device');
  /** The frozen targets as one row group per device and one row per changed field. */
  protected readonly groups = computed<TargetGroup[]>(() =>
    targetGroups(this.targets()),
  );
  /**
   * The Confirm step lists one change per field for a selection, and one row per device and
   * field for an edit list (mockup state 11).
   */
  protected readonly sentences = computed(() => {
    const preview = this.preview();
    if (!preview) return [];
    // The counts come from the frozen rows: one device can keep one field's value.
    return preview.changes === null
      ? targetSentences(this.targets())
      : changeSentences(preview, this.targets());
  });
  protected readonly unchanged = computed(() => {
    const preview = this.preview();
    return preview ? unchangedSentence(preview, this.targets()) : '';
  });
  /** A duplicate Asset tag warns and never blocks the save (addendum section 6). */
  protected readonly duplicates = computed(() =>
    duplicateTagNotes(this.targets()),
  );
  /** The duplicate evidence that a submission retains for its receipt (B3). */
  private readonly retainedDuplicates = signal<DuplicateTagEvidence[]>([]);
  /** The duplicate lines of the receipt, including a recovered or replayed one. */
  protected readonly receiptDuplicates = computed(() => {
    const lines = this.duplicates();
    if (lines.length) return lines;
    return this.retainedDuplicates().map(duplicateTagLine);
  });
  /** Why Continue is blocked on an edit-list save, or an empty string. */
  protected readonly reviewNote = computed(() => {
    const preview = this.preview();
    if (!preview) return '';
    if (this.source() === 'grid') return gridReviewNote(preview);
    if (this.source() === 'device') return singleDeviceReviewNote(preview);
    return '';
  });
  /**
   * The answer that Google already holds. No job exists, so Review names the outcome instead
   * of a count of zero (B2). A grid row leaves its draft; a single-device field waits for a
   * new value.
   */
  protected readonly unchangedNote = computed(() => {
    const preview = this.preview();
    if (!preview || preview.eligible > 0) return '';
    if (preview.unchanged < 1) return '';
    if (this.source() === 'device')
      return 'Google already holds the value. Edit the draft to choose another value.';
    if (this.source() !== 'grid') return '';
    // A row that stages against a pending accepted value keeps its later change (B7).
    return this.gridDraft.keptUnchanged() > 0
      ? 'Google still holds the value. The change stays in the draft until the earlier update finishes.'
      : 'Google already holds the value. The change left the draft.';
  });
  /**
   * The mode of one frozen target row. Each row reads the change of its own device and field,
   * so a Clear row shows the removed value. An edit list carries no changes, so its frozen
   * edit list supplies the mode.
   */
  protected modeOf(target: DeviceUpdateTarget): DeviceUpdateMode {
    const change = this.preview()?.changes?.find(
      (entry) => entry.field === target.field,
    );
    if (change) return change.mode;
    const edit = this.frozenEdits().find(
      (entry) =>
        entry.deviceId === target.deviceId && entry.field === target.field,
    );
    return edit?.mode ?? 'replace';
  }

  /** The tree as the picker reads it. It is empty until a granted read. */
  protected readonly orgUnitUnits = computed(
    () => this.orgUnitTree.units() ?? [],
  );
  /** Without a granted read the Organization unit field stays disabled (record line 51). */
  protected readonly orgUnitDisabled = computed(
    () => this.orgUnitTree.state() !== 'granted',
  );
  protected readonly orgUnitLoading = computed(() =>
    this.orgUnitTree.loading(),
  );
  /** The note under the field, in the Devices write-access shape (design choice 14). */
  protected readonly orgUnitNote = computed(() =>
    updateDeviceOrgUnitNote(
      this.orgUnitTree.tree(),
      this.orgUnitTree.message(),
    ),
  );
  /**
   * A Move that the draft retained while the tree read is not granted. The disabled field
   * cannot submit that destination, and no new preview may carry it (UI-07). The draft
   * keeps the path, so a Recheck that grants the read uses it again.
   */
  protected readonly orgUnitMoveBlocked = computed(
    () =>
      this.draftMode('orgUnitPath') === 'move' &&
      this.draftValue('orgUnitPath').length > 0 &&
      this.orgUnitDisabled(),
  );

  /**
   * Choosing Move opens the picker at once (design choice 10). Another mode keeps the
   * control in its field, so the value never changes without a choice.
   */
  protected chooseOrgUnitMode(mode: DeviceUpdateDraftMode): void {
    this.fieldDraft().setMode('orgUnitPath', mode);
    if (mode === 'move') this.openPicker('select');
  }

  protected openPicker(origin: 'select' | 'destination'): void {
    if (this.orgUnitDisabled()) return;
    this.pickerOrigin = origin;
    this.scopeCopied.set('');
    this.pickerOpen.set(true);
  }

  /** Choose sets the destination and closes the dialog. */
  protected chooseOrgUnit(unit: {
    id: string;
    path: string;
    writable?: boolean;
  }): void {
    if (unit.writable === false) return;
    this.fieldDraft().setOrgUnit({ orgUnitId: unit.id, path: unit.path });
    this.closePicker();
  }

  /** Cancel on the first pick returns the field to Leave unchanged (design choice 10). */
  protected cancelPicker(): void {
    if (!this.draftValue('orgUnitPath'))
      this.fieldDraft().setMode('orgUnitPath', 'unchanged');
    this.closePicker();
  }

  private closePicker(): void {
    this.pickerOpen.set(false);
    const origin = this.pickerOrigin;
    afterNextRender(
      () => {
        if (origin === 'destination')
          this.destinationPicker()?.nativeElement.focus();
        else this.orgUnitSelect()?.focus();
      },
      { injector: this.injector },
    );
  }

  /** Remove a retained Move that the disabled field cannot remove itself (UI-07, UI-09). */
  protected discardOrgUnitMove(): void {
    this.fieldDraft().setMode('orgUnitPath', 'unchanged');
  }

  /** Copy the read scope that the denied note names (design choice 14). */
  protected async copyOrgUnitScope(): Promise<void> {
    const scope = this.orgUnitTree.scope();
    if (!scope) return;
    try {
      await navigator.clipboard.writeText(scope);
      this.scopeCopied.set('Copied the Google organization unit scope.');
    } catch {
      this.scopeCopied.set(
        'Clipboard access is unavailable. Select and copy the scope text.',
      );
    }
  }

  protected recheckOrgUnit(): void {
    this.scopeCopied.set('');
    void this.orgUnitTree.load();
  }

  protected readonly count = computed<number | null>(() => {
    // Device details opens the sheet for exactly one device (addendum section 8).
    if (this.deviceSource()) return this.device() ? 1 : null;
    return this.store.selection.spec()?.selectedCount ?? this.loadedCount();
  });
  /** A selection that expired while the sheet stayed open is an expired selection. */
  protected readonly expired = computed(
    () =>
      this.source() === 'selection' &&
      (this.selectionExpired() || !!this.store.selection.spec()?.expiredAt),
  );
  /** The mode of one field in the active draft. */
  protected draftMode(field: DeviceUpdateField): DeviceUpdateDraftMode {
    return this.fieldDraft().modeOf(field);
  }
  /** The value of one field in the active draft. */
  protected draftValue(field: DeviceUpdateField): string {
    return this.fieldDraft().valueOf(field);
  }
  /** The storage warning of the active draft, or an empty string. */
  protected storageError(): string {
    return this.fieldDraft().storageError();
  }
  /** The chosen Organization unit id of the active draft, for the picker. */
  protected orgUnitId(): string | null {
    return this.fieldDraft().orgUnitId();
  }
  /** Reset stays available while the active draft holds a change. */
  protected canReset(): boolean {
    return this.fieldDraft().changed();
  }
  protected hintOf(field: DeviceUpdateField): string {
    return deviceUpdateValueHint(field);
  }
  protected fieldLabel(field: DeviceUpdateTarget['field']): string {
    return DEVICE_UPDATE_FIELD_LABELS[field];
  }
  /** The help and error ids of one value field, for `aria-describedby`. */
  protected describedBy(field: DeviceUpdateField): string {
    return this.showValueError(field)
      ? `${field}-help ${field}-error`
      : `${field}-help`;
  }
  protected counterOf(field: DeviceUpdateField): string {
    return deviceUpdateValueCounter(field, this.draftValue(field));
  }
  /** The value that the person saw for one field of the single-device draft. */
  private singleBaseline(field: DeviceUpdateField): string | null {
    return this.singleDraft.baselineOf(field);
  }
  /** The validation message of one field, or null when the field passes. */
  protected valueError(field: DeviceUpdateField): string | null {
    if (this.draftMode(field) !== 'replace') return null;
    // The edit list refuses a request equal to the baseline of the open device.
    return this.deviceSource()
      ? deviceUpdateValueError(
          field,
          this.draftValue(field),
          this.singleBaseline(field),
        )
      : deviceUpdateValueError(field, this.draftValue(field));
  }
  /**
   * The note beside a Clear that changes nothing. The draft omits that Clear, so the note
   * explains why the field contributes no change (UI-05, B4).
   */
  protected clearNote(field: DeviceUpdateField): string | null {
    if (!this.deviceSource() || !this.singleDraft.clearsNothing(field))
      return null;
    return deviceUpdateClearNote(field, this.singleBaseline(field));
  }
  /** An empty value shows its error once the operator leaves the field or tries to save. */
  protected showValueError(field: DeviceUpdateField): boolean {
    const error = this.valueError(field);
    return (
      !!error &&
      (this.draftValue(field).length > 0 ||
        this.attempted() ||
        this.blurred().has(field))
    );
  }
  /** The fields that lost focus, so an empty value explains why Save stays disabled. */
  private readonly blurred = signal<ReadonlySet<string>>(new Set());
  protected markBlurred(field: DeviceUpdateField): void {
    if (this.blurred().has(field)) return;
    this.blurred.update((fields) => new Set(fields).add(field));
  }
  /** One matcher per field, so Material reuses it and the error outline follows the rule. */
  private readonly valueMatchers = new Map<string, ValueErrorMatcher>();
  protected valueErrorMatcher(field: DeviceUpdateField): ValueErrorMatcher {
    const existing = this.valueMatchers.get(field);
    if (existing) return existing;
    const matcher = new ValueErrorMatcher(() => this.showValueError(field));
    this.valueMatchers.set(field, matcher);
    return matcher;
  }
  /**
   * A Move to the unit that the device already sits in changes nothing, and the edit list
   * refuses it. The field keeps the choice until the person chooses another unit.
   */
  protected readonly orgUnitUnchanged = computed(
    () =>
      this.deviceSource() &&
      this.draftMode('orgUnitPath') === 'move' &&
      this.draftValue('orgUnitPath').length > 0 &&
      this.singleDraft.baselineOf('orgUnitPath') !== null &&
      this.draftValue('orgUnitPath').toLowerCase() ===
        (this.singleDraft.baselineOf('orgUnitPath') ?? '').toLowerCase(),
  );
  /** At least one changed field holds a value that the contract refuses. */
  protected readonly invalid = computed(
    () =>
      this.fields().some((field) => this.valueError(field.id) !== null) ||
      this.orgUnitUnchanged(),
  );
  protected readonly summary = computed(
    () =>
      `${deviceCountText(this.count() ?? 0)} · ${changedFieldsText(
        this.fieldDraft().changedCount(),
      )} · Not submitted`,
  );
  protected readonly editReady = computed(() => {
    if (this.deviceSource()) return this.device() !== null;
    return (
      !this.loadingSelection() &&
      !this.expired() &&
      !this.selectionError() &&
      (this.count() ?? 0) > 0
    );
  });
  /** Save and preview needs a change, no invalid value, and no blocked Move (design note 7). */
  protected readonly canSave = computed(
    () =>
      this.editReady() &&
      !this.editOffline() &&
      !this.saving() &&
      !this.orgUnitMoveBlocked() &&
      !this.orgUnitUnchanged() &&
      this.fieldDraft().changed() &&
      !this.invalid(),
  );
  protected readonly countLine = computed(() => {
    const preview = this.preview();
    return preview ? previewCountLine(preview, this.targets()) : '';
  });
  protected readonly metaLine = computed(() => {
    const preview = this.preview();
    return preview ? previewMetaLine(preview) : '';
  });
  protected readonly canContinue = computed(() => {
    const preview = this.preview();
    if (!preview || preview.eligible === 0) return false;
    // The bulk selection Review keeps its own rule. An edit-list save blocks on a conflict or
    // an excluded device (addendum sections 5 and 8).
    if (this.source() === 'selection') return true;
    return preview.conflicts === 0 && preview.excluded === 0;
  });
  protected readonly heading = computed(() => {
    const preview = this.preview();
    return preview ? confirmationHeading(preview, this.targets()) : '';
  });
  protected readonly confirmMeta = computed(() => {
    const preview = this.preview();
    return preview ? confirmationMetaLine(preview) : '';
  });
  protected readonly expiry = computed(() => {
    const preview = this.preview();
    return preview ? expiryLine(preview.expiresAt) : '';
  });
  protected readonly label = computed(() => {
    const preview = this.preview();
    return preview ? acknowledgementLabel(preview) : '';
  });
  protected readonly canCreate = computed(
    () =>
      this.acknowledged() &&
      !this.creating() &&
      (this.preview()?.eligible ?? 0) > 0 &&
      (!this.showSchedule() || this.scheduleBody() !== null),
  );
  protected readonly when = signal<WhenChoice>('now');
  protected readonly scheduleState = signal<ScheduleFormState | null>(null);
  protected readonly scheduleBody = signal<JobScheduleBody | null>(null);
  protected readonly showSchedule = computed(() => this.when() === 'schedule');
  protected readonly primaryLabel = computed(() =>
    this.showSchedule() ? 'Create schedule' : 'Create update job',
  );
  protected readonly createBusyLabel = computed(() =>
    this.showSchedule() ? 'Creating the schedule…' : 'Creating update job…',
  );
  protected readonly scheduleRunNote = computed(() => {
    const count = this.preview()?.eligible ?? 0;
    return `Each run checks these ${count.toLocaleString('en-US')} ${
      count === 1 ? 'device' : 'devices'
    } and your permissions again before it starts.`;
  });
  /** The current selection, independent of the frozen preview. */
  private readonly selectionSignature = computed(() => {
    const spec = this.store.selection.spec();
    if (!spec) return null;
    return JSON.stringify({
      terms: spec.terms,
      groups: spec.groups,
      added: spec.added,
      excluded: spec.excluded,
      selectedCount: spec.selectedCount,
      expiredAt: spec.expiredAt,
      // The counts cannot tell one row from another. The revision counts every
      // applied selection change, so a same-count row replacement still warns.
      revision: this.store.selection.revision(),
    });
  });
  protected readonly selectionChanged = computed(
    () =>
      // An edit list carries its own scope, so the browsing selection cannot invalidate it.
      this.source() === 'selection' &&
      this.preview() !== null &&
      this.frozenSelection() !== this.selectionSignature(),
  );
  protected readonly busy = computed(() => this.preparing() || this.creating());
  protected readonly busyLabel = computed(() =>
    this.submitted() ? 'Retrying confirmation…' : 'Preparing preview…',
  );
  protected readonly receiptLine = computed(() => {
    const schedule = this.receipt()?.schedule;
    if (schedule) return scheduleReceiptLine(schedule);
    const job = this.job();
    // The receipt names the frozen preview's field changes; a replayed receipt has none.
    return job
      ? receiptCountLine(job, this.preview()?.fieldChanges ?? null)
      : '';
  });
  protected readonly jobDisplayId = computed(
    () => this.job()?.displayId ?? this.receipt()?.displayId ?? null,
  );
  protected readonly steps = computed<DisplayStep[]>(() => {
    const current =
      this.step() === 'done' ? STEP_LABELS.length : this.currentIndex();
    return STEP_LABELS.map((item, index) => ({
      ...item,
      number: index + 1,
      state: index < current ? 'done' : index === current ? 'active' : 'later',
    }));
  });
  /**
   * The grid save shows no stepper at its receipt, because the person saw no step (mockup
   * choice 14), and none while it prepares the preview.
   */
  protected readonly showStepper = computed(
    () =>
      !(
        this.source() === 'grid' &&
        (this.step() === 'prepare' || this.step() === 'done')
      ),
  );
  protected readonly title = computed(() => {
    const problem = this.problem();
    if (problem) return problem.title;
    switch (this.step()) {
      case 'prepare':
        return 'Save changes';
      case 'edit': {
        if (this.expired()) return 'Selection expired';
        const count = this.count();
        return count === null
          ? 'Update devices'
          : `Update ${deviceCountText(count)}`;
      }
      case 'review': {
        const preview = this.preview();
        return preview ? previewTitle(preview) : 'Review the preview';
      }
      case 'confirm': {
        const preview = this.preview();
        return preview ? confirmTitle(preview) : 'Confirm the update';
      }
      case 'done':
        return 'Update job created';
    }
  });
  protected readonly subtitle = computed(() => {
    const problem = this.problem();
    if (problem) return problem.subtitle;
    switch (this.step()) {
      case 'prepare':
        return 'Preparing the preview';
      case 'edit':
        return this.expired()
          ? 'No job created'
          : 'Draft changes · Not submitted';
      case 'review': {
        const preview = this.preview();
        return preview
          ? `Frozen preview · Prepared ${formatTimestamp(preview.preparedAt)}`
          : 'Frozen preview';
      }
      case 'confirm':
        return 'Review the approved scope';
      case 'done': {
        const job = this.job();
        return job ? receiptSubtitle(job) : 'Job receipt';
      }
    }
  });
  private readonly key = {
    gridId: DEVICE_GRID_ID,
    tabId: this.store.selectionTab,
  };

  constructor() {
    globalThis.addEventListener?.('resize', this.resize);
    this.destroyRef.onDestroy(() => {
      globalThis.removeEventListener?.('resize', this.resize);
      this.destroyed = true;
      this.generation++;
      this.previewInput = null;
      this.followedPreviewId = null;
      this.replacementPreviewId = null;
      this.refreshes.stop();
    });
    effect(() => {
      if (!this.open()) return;
      untracked(() => this.start());
    });
    effect(() => {
      const field = this.destinationField()?.nativeElement;
      const tooltip = this.destinationTooltip();
      if (!field || !tooltip) return;
      bindStaleCellTooltip({
        cell: field,
        tooltip,
        destroyRef: this.destroyRef,
      });
    });
    effect(() => {
      const stale = this.orgUnitStale();
      const field = this.destinationField()?.nativeElement;
      if (!stale || !field) return;
      alignStaleShimmerPhase(field);
    });
  }

  /** Open at Edit with the kept draft, then read the current selection. */
  private start(): void {
    this.generation++;
    this.resetState();
    afterNextRender(() => this.focusSheetTitle(), { injector: this.injector });
    // Save changes prepares one edit list and opens the sheet at its preview (IF3).
    if (this.source() === 'grid') {
      void this.prepareGrid(this.generation);
      return;
    }
    if (this.source() === 'device') {
      this.startDevice();
      return;
    }
    this.step.set('edit');
    // The field reads its own scope, so a missing grant disables it before a choice.
    void this.orgUnitTree.load();
    void this.loadSelection();
  }

  // The reduced-motion rule transitions all properties, so the title inherits
  // the sheet visibility one frame late. Drop that transition before focus.
  private focusSheetTitle(): void {
    const title = this.sheetTitle()?.nativeElement;
    if (!title) return;
    let node: HTMLElement | null = title;
    while (node && !node.classList.contains('bulk-sheet')) {
      node.style.transitionProperty = 'none';
      node = node.parentElement;
    }
    title.focus();
  }

  /**
   * Open the one-device draft for the device that device details shows (addendum section 8).
   * Every field starts at Leave unchanged, and the baselines are the values on that page. A
   * draft for another device starts empty.
   */
  private startDevice(): void {
    this.step.set('edit');
    this.loadingSelection.set(false);
    const device = this.device();
    if (!device) return;
    this.singleDraft.open(device);
    // The Organization unit picker reads its own scope, as the bulk sheet does.
    void this.orgUnitTree.load();
  }

  private resetState(): void {
    this.refreshes.stop();
    this.previewInput = null;
    this.followedPreviewId = null;
    this.replacementPreviewId = null;
    this.step.set('edit');
    this.status.set('ready');
    this.problem.set(null);
    this.problemDetail.set('');
    this.preview.set(null);
    this.when.set('now');
    this.scheduleState.set(null);
    this.scheduleBody.set(null);
    this.targets.set([]);
    this.retainedDuplicates.set([]);
    this.frozenSelection.set(null);
    this.receipt.set(null);
    this.job.set(null);
    this.acknowledged.set(false);
    this.creating.set(false);
    this.preparing.set(false);
    this.submitted.set(null);
    this.frozenEdits.set([]);
    this.selectionExpired.set(false);
    this.selectionError.set('');
    this.editOffline.set(false);
    this.saving.set(false);
    this.saveError.set('');
    this.attempted.set(false);
    this.loadedCount.set(null);
    this.pickerOpen.set(false);
    this.scopeCopied.set('');
  }

  /**
   * Prepare the edit list of the grid draft (addendum sections 3 and 5). One pending change
   * confirms at once and opens the receipt. Every other answer opens Review, which keeps
   * Continue disabled while the preview holds a conflict or an excluded device.
   */
  private async prepareGrid(generation: number): Promise<void> {
    const edits = this.gridDraft.edits();
    if (!edits.length) {
      this.close();
      return;
    }
    this.beginPreview();
    this.step.set('prepare');
    this.status.set('loading');
    this.problem.set(null);
    this.problemDetail.set('');
    this.preparing.set(true);
    const preparation = await this.confirmations.prepareEdits(edits);
    if (generation !== this.generation) return;
    this.preparing.set(false);
    switch (preparation.kind) {
      case 'receipt':
        // A lost answer recovered its job. Settle the rows the record kept.
        this.openReceipt(preparation.receipt, preparation.submitted ?? null);
        return;
      case 'preview': {
        const preview = preparation.preview;
        // Freeze the edit list that this preview answered. A grid edit during Review must
        // not replace the requests that the job will own (B8).
        this.frozenEdits.set([...edits]);
        this.preview.set(preview);
        this.frozenSelection.set(null);
        if (this.oneChangeSave(edits, preview)) {
          await this.confirmOneChange(preview, this.frozenEdits(), generation);
          return;
        }
        // A one-cell answer that Google already holds creates no job, and its row leaves
        // the draft before the Review shows the outcome (B2).
        if (
          edits.length === 1 &&
          preview.eligible === 0 &&
          preview.unchanged === 1
        )
          this.gridDraft.dropSubmitted(edits);
        await this.showPreview(preview, null, generation, this.frozenEdits());
        return;
      }
      case 'uncertain':
        this.submitted.set(preparation.submitted);
        this.step.set('confirm');
        this.showProblem('confirm-uncertain');
        return;
      case 'unresolved':
        // The early answer cannot prove that the first request created no job. Keep the
        // retained identity and show the receipt recovery, not a new preview.
        this.submitted.set(preparation.submitted);
        this.step.set('confirm');
        this.showProblem('confirm-receipt-unavailable');
        return;
      case 'problem':
        this.step.set('prepare');
        this.showProblem(
          preparation.answer,
          preparation.expiresAt,
          null,
          preparation.orgUnitPath ?? null,
        );
        return;
    }
  }

  /**
   * One eligible device, one field change, and a fresh answer: the press of Save changes is
   * the acknowledgment, so no Review or Confirm screen opens (owner direction, 2026-10-23).
   */
  private oneChangeSave(
    edits: readonly DeviceUpdateEdit[],
    preview: DeviceUpdatePreview,
  ): boolean {
    return (
      edits.length === 1 &&
      preview.eligible === 1 &&
      preview.fieldChanges === 1 &&
      !preview.stale
    );
  }

  /** Send the one confirmation of a one-change save and open its receipt. */
  private async confirmOneChange(
    preview: DeviceUpdatePreview,
    edits: readonly DeviceUpdateEdit[],
    generation: number,
  ): Promise<void> {
    this.step.set('prepare');
    this.status.set('loading');
    // A duplicate Asset tag never blocks a one-cell save, and its receipt must name the
    // other serial number (addendum section 6, B3). The digest stays the answer's.
    const targets = await this.flow.readTargets(preview.previewId);
    if (generation !== this.generation) return;
    if (targets.ok) {
      this.targets.set(targets.value);
      this.retainedDuplicates.set(duplicateTagEvidence(targets.value));
    }
    this.submitted.set({
      previewId: preview.previewId,
      manifestDigest: preview.manifestDigest,
      source: 'grid',
      entries: [...edits],
      ...(this.retainedDuplicates().length
        ? { duplicates: this.retainedDuplicates() }
        : {}),
    });
    await this.submit(this.submitted()!, false);
    if (generation !== this.generation) return;
  }

  /** Read the stored selection. It reports the count and an expired selection. */
  async loadSelection(): Promise<void> {
    const generation = this.generation;
    this.loadingSelection.set(true);
    this.selectionError.set('');
    this.editOffline.set(false);
    this.selectionExpired.set(false);
    try {
      await this.store.selection.getSpec(this.key);
      if (generation !== this.generation) return;
      const spec = this.store.selection.spec();
      this.loadedCount.set(spec?.selectedCount ?? 0);
      if (spec?.expiredAt) this.selectionExpired.set(true);
    } catch {
      if (generation !== this.generation) return;
      if (this.store.offline()) this.editOffline.set(true);
      else
        this.selectionError.set(
          'Campus Commander could not read the device selection.',
        );
    } finally {
      if (generation === this.generation) this.loadingSelection.set(false);
    }
  }

  protected close(): void {
    if (!this.open()) return;
    // A closed sheet abandons every answer of this opening.
    this.generation++;
    this.refreshes.stop();
    this.pickerOpen.set(false);
    this.closed.emit();
  }

  /** A click on the scrim dismisses the modal sheet only. */
  protected dismiss(): void {
    if (this.modal()) this.close();
  }

  /** An open select or menu owns Escape; the sheet closes on the next Escape. */
  @HostListener('document:keydown', ['$event'])
  protected onDocumentKeydown(event: KeyboardEvent): void {
    if (!this.open() || event.defaultPrevented) return;
    // The picker dialog owns Escape while it is open (design section 6).
    if (this.pickerOpen()) return;
    if (event.key !== 'Escape') return;
    event.preventDefault();
    this.close();
  }

  protected setMode(
    field: DeviceUpdateField,
    mode: DeviceUpdateDraftMode,
  ): void {
    this.fieldDraft().setMode(field, mode);
  }

  protected setValue(field: DeviceUpdateField, value: string): void {
    this.fieldDraft().setValue(field, value);
  }

  protected reset(): void {
    this.attempted.set(false);
    this.saveError.set('');
    this.scopeCopied.set('');
    this.fieldDraft().reset();
  }

  /**
   * The receipt's "Back to device" reloads device details and returns the focus path to its
   * source (Figma 116:299). The accepted fields already settled when their answer arrived,
   * and a later draft keeps its value.
   */
  protected backToDevice(): void {
    this.deviceReload.emit();
    this.close();
  }

  /** Show the selected devices in the grid beside the sheet. The draft stays. */
  protected reviewPending(): void {
    // A grid save shows the devices that hold a change, so the person can resolve a mark.
    if (this.source() === 'grid') {
      this.pendingViewRequested.emit();
      this.close();
      return;
    }
    this.store.selectedView.set(true);
  }

  /** Leave the problem card and keep the frozen preview. */
  protected goEdit(): void {
    this.problem.set(null);
    this.problemDetail.set('');
    this.status.set('ready');
    this.step.set('edit');
  }

  /** Back to preview re-reads the frozen scope before it shows the review. */
  protected async goReview(): Promise<void> {
    const preview = this.preview();
    if (!preview) return;
    const generation = ++this.generation;
    this.problem.set(null);
    this.problemDetail.set('');
    this.step.set('review');
    await this.readFrozen(preview.previewId, generation);
  }

  /**
   * A step entry re-reads the frozen preview and its targets before it offers a
   * control, so expiry, permission, and offline answers keep their entry state.
   */
  protected async goConfirm(): Promise<void> {
    const preview = this.preview();
    if (!preview || !this.canContinue()) return;
    const generation = ++this.generation;
    this.acknowledged.set(false);
    this.problem.set(null);
    this.problemDetail.set('');
    this.step.set('confirm');
    // A retained confirmation may still hold the receipt of an existing job. A
    // preview read would answer 410 after expiry and hide it.
    const retained = this.confirmations.retained(preview.previewId);
    if (retained) {
      this.submitted.set(retained);
      this.showProblem('confirm-uncertain');
      return;
    }
    this.submitted.set(null);
    await this.readFrozen(preview.previewId, generation);
  }

  protected setAcknowledged(checked: boolean): void {
    this.acknowledged.set(checked);
  }

  /** Save and preview prepares a frozen preview on the server. */
  protected async prepare(): Promise<void> {
    this.attempted.set(true);
    // A disabled Organization unit field must not submit its retained Move (UI-07).
    if (!this.canSave()) return;
    if (this.source() === 'device') {
      await this.prepareSingle();
      return;
    }
    this.beginPreview();
    this.saving.set(true);
    this.saveError.set('');
    const generation = ++this.generation;
    const selection = this.selectionSignature();
    const changes = this.draft.changes();
    const preparation = await this.confirmations.preparePreview(changes);
    if (generation !== this.generation) return;
    this.saving.set(false);
    if (preparation.kind === 'receipt') {
      this.openReceipt(preparation.receipt, preparation.submitted ?? null);
      return;
    }
    if (preparation.kind === 'preview') {
      await this.showPreview(
        preparation.preview,
        selection,
        generation,
        [],
        changes,
      );
      return;
    }
    if (preparation.kind === 'uncertain') {
      this.frozenSelection.set(selection);
      this.submitted.set(preparation.submitted);
      this.step.set('confirm');
      this.showProblem('confirm-uncertain');
      return;
    }
    if (preparation.kind === 'unresolved') {
      // The early answer cannot prove that the first request created no job. Keep
      // the retained identity and show the receipt recovery, not a new preview.
      this.submitted.set(preparation.submitted);
      this.step.set('confirm');
      this.showProblem('confirm-receipt-unavailable');
      return;
    }
    this.showPrepareProblem(
      preparation.answer,
      preparation.orgUnitPath ?? null,
    );
  }

  /**
   * Prepare the edit list of the one-device draft (addendum section 8). The sheet keeps its
   * Edit, Review, and Confirm steps, even for one change (record ruling 4).
   */
  private async prepareSingle(): Promise<void> {
    const edits = this.singleDraft.edits();
    if (!edits.length) return;
    this.beginPreview();
    this.saving.set(true);
    this.saveError.set('');
    const generation = ++this.generation;
    const preparation = await this.confirmations.prepareEdits(edits);
    if (generation !== this.generation) return;
    this.saving.set(false);
    switch (preparation.kind) {
      case 'receipt':
        this.openReceipt(preparation.receipt, preparation.submitted ?? null);
        return;
      case 'preview':
        // Freeze the list that this preview answered, as a grid save does.
        this.frozenEdits.set([...edits]);
        await this.showPreview(
          preparation.preview,
          null,
          generation,
          this.frozenEdits(),
        );
        return;
      case 'uncertain':
        this.submitted.set(preparation.submitted);
        this.step.set('confirm');
        this.showProblem('confirm-uncertain');
        return;
      case 'unresolved':
        // The early answer cannot prove that the first request created no job.
        this.submitted.set(preparation.submitted);
        this.step.set('confirm');
        this.showProblem('confirm-receipt-unavailable');
        return;
      case 'problem':
        this.showPrepareProblem(
          preparation.answer,
          preparation.orgUnitPath ?? null,
        );
        return;
    }
  }

  /**
   * A destination outside the person's access keeps the draft on Edit. The save error names
   * the destination, and the picker reads the tree again so the new limits show at once
   * (S2-F1, text 3).
   */
  private showDestinationOutsideScope(orgUnitPath: string | null): void {
    this.problem.set(null);
    this.problemDetail.set('');
    this.status.set('ready');
    this.step.set('edit');
    const destination = this.draftValue('orgUnitPath') || orgUnitPath;
    this.saveError.set(destinationOutsideScopeText(destination || null));
    void this.orgUnitTree.load();
  }

  /** Keep the draft page's own inline answers for a failed preview request. */
  private showPrepareProblem(
    answer: FlowProblemKind,
    orgUnitPath: string | null = null,
  ): void {
    if (answer === 'destination-outside-scope') {
      this.showDestinationOutsideScope(orgUnitPath);
      return;
    }
    if (answer === 'selection-expired') {
      this.selectionExpired.set(true);
      return;
    }
    if (answer === 'connection-required') {
      this.saveError.set(
        'Connect Google Workspace before you prepare an update preview.',
      );
      return;
    }
    if (answer === 'nothing-selected') {
      this.saveError.set(
        'No devices are selected. Return to Devices and select the devices again.',
      );
      return;
    }
    if (answer === 'selection-too-large') {
      this.saveError.set(
        'The selection holds more than 100,000 devices. Narrow the filters and select again.',
      );
      return;
    }
    if (answer === 'forbidden') {
      this.saveError.set('Your access changed. Update device is unavailable.');
      return;
    }
    if (answer === 'offline') {
      this.editOffline.set(true);
      this.saveError.set(
        'Cannot reach Campus Commander. Your draft stays in this tab.',
      );
      return;
    }
    this.saveError.set(problemSummary(answer));
  }
  private beginPreview(): void {
    this.refreshes.stop();
    this.followedPreviewId = null;
    this.replacementPreviewId = null;
  }
  /** Read the frozen targets and show the Review step. */
  private async showPreview(
    preview: DeviceUpdatePreview,
    selection: string | null,
    generation: number,
    submittedEdits: readonly DeviceUpdateEdit[] = [],
    changes: readonly DeviceUpdateSelectionChange[] | null = null,
  ): Promise<void> {
    this.previewInput =
      changes !== null
        ? { kind: 'selection', changes: [...changes] }
        : { kind: 'edits', edits: [...submittedEdits] };
    this.preview.set(preview);
    this.frozenSelection.set(selection);
    this.targets.set([]);
    this.problem.set(null);
    this.problemDetail.set('');
    this.step.set('review');
    this.status.set('loading');
    await this.readTargets(preview, generation, submittedEdits);
  }

  private async readTargets(
    preview: DeviceUpdatePreview,
    generation: number,
    submittedEdits: readonly DeviceUpdateEdit[] = [],
  ): Promise<void> {
    this.status.set('loading');
    this.problem.set(null);
    const targets = await this.flow.readTargets(preview.previewId);
    if (generation !== this.generation) return;
    if (!targets.ok) {
      this.showProblem(targets.answer, targets.expiresAt, preview.displayId);
      return;
    }
    // The summary counts every frozen target. A device outside the read access leaves no
    // target row, so an empty list is valid when selected equals excluded (rule M2).
    if (preview.selected > preview.excluded && targets.value.length === 0) {
      this.showProblem('preview-unavailable', null, preview.displayId);
      return;
    }
    this.targets.set(targets.value);
    // The grid marks the frozen answer: a conflict cell shows the current Google value, an
    // excluded cell shows its reason, and an unchanged row leaves the draft (section 5).
    if (this.source() === 'grid')
      this.gridDraft.applyPreview(targets.value, submittedEdits);
    this.status.set('ready');
    this.watchPreview(preview);
  }
  private watchPreview(preview: DeviceUpdatePreview): void {
    if (
      preview.previewId === this.replacementPreviewId ||
      !preview.refreshJobId
    ) {
      this.refreshes.stop();
      this.followedPreviewId = null;
      return;
    }
    if (this.followedPreviewId === preview.previewId) return;
    this.followedPreviewId = preview.previewId;
    this.refreshes.follow(preview.refreshJobId, () => {
      void this.replacePreview(preview);
    });
  }
  private async replacePreview(shown: DeviceUpdatePreview): Promise<void> {
    if (!this.canReplace(shown)) return;
    const generation = this.generation;
    const input = this.previewInput;
    if (!input) return;
    const preparation =
      input.kind === 'selection'
        ? await this.confirmations.preparePreview(input.changes)
        : await this.confirmations.prepareEdits(input.edits);
    if (generation !== this.generation || !this.canReplace(shown)) return;
    if (preparation.kind !== 'preview') return;
    const preview = preparation.preview;
    const targets = await this.flow.readTargets(preview.previewId);
    if (generation !== this.generation || !this.canReplace(shown)) return;
    if (!targets.ok) return;
    if (preview.selected > preview.excluded && targets.value.length === 0)
      return;
    this.replacementPreviewId = preview.previewId;
    this.preview.set(preview);
    this.targets.set(targets.value);
    if (this.source() === 'grid')
      this.gridDraft.applyPreview(targets.value, this.frozenEdits());
    this.problem.set(null);
    this.problemDetail.set('');
    this.status.set('ready');
    this.refreshes.stop();
    this.followedPreviewId = null;
  }

  /** True while the sheet still shows this preview, before confirmation starts. */
  private canReplace(shown: DeviceUpdatePreview): boolean {
    return (
      !this.destroyed &&
      this.open() &&
      this.step() === 'review' &&
      !this.submitted() &&
      this.preview()?.previewId === shown.previewId &&
      !this.selectionChanged()
    );
  }

  /** POST the digest and the acknowledgment. A duplicate answer opens the receipt. */
  protected async create(): Promise<void> {
    const preview = this.preview();
    if (!preview || !this.canCreate()) return;
    // The receipt names the other serial number of a duplicate Asset tag (B3).
    const duplicates = duplicateTagEvidence(this.targets());
    this.retainedDuplicates.set(duplicates);
    // Confirm sends and settles exactly the edit list that the preview answered. A cell
    // edited while Review stays open keeps its own later draft (B8).
    const entries = this.frozenEdits();
    // An edit-list save carries its entries, so a late accepted answer can settle the rows
    // or fields that the job covers, even after the sheet closed (B3).
    const carriesEntries =
      this.source() === 'grid' || this.source() === 'device';
    const schedule = this.showSchedule() ? this.scheduleBody() : null;
    if (this.showSchedule() && !schedule) return;
    await this.submit(
      {
        previewId: preview.previewId,
        manifestDigest: preview.manifestDigest,
        source: this.source(),
        ...(carriesEntries && entries.length ? { entries } : {}),
        ...(duplicates.length ? { duplicates } : {}),
        ...(schedule === null ? {} : { schedule }),
      },
      false,
    );
  }

  /**
   * Send the confirmation, or replay the retained one. An uncertain answer keeps the
   * submitted identity and digest so a retry sends the identical request.
   */
  private async submit(
    submitted: SubmittedConfirmation,
    replay: boolean,
  ): Promise<void> {
    const generation = this.generation;
    // The frozen targets belong to this submission, so a late answer settles its own rows.
    const targets = this.targets();
    // Bind the confirmation to the person who sends it. A late answer after a principal
    // change must not install these values for the next person (B5).
    const principal = this.auth.session()?.identity.id ?? null;
    const record: SubmittedConfirmation =
      submitted.submittedBy === undefined && principal !== null
        ? { ...submitted, submittedBy: principal }
        : submitted;
    this.submitted.set(record);
    this.confirmations.retain(record);
    this.refreshes.stop();
    this.creating.set(true);
    const result = await this.flow.confirm(
      record.previewId,
      record.manifestDigest,
      record.schedule,
    );
    if (result.ok) {
      // The previous person's record stays under that person's prefix (B5).
      if (!this.owns(record)) {
        if (generation === this.generation) this.close();
        return;
      }
      // The answer settles the retained record even after the sheet closed.
      this.confirmations.release(record.previewId);
      // A closed sheet still settles its submitted draft: the job exists (B6). Both
      // drafts are root stores, so settlement does not depend on the sheet opening.
      if (generation !== this.generation) {
        this.settleAccepted(record, result.value.displayId, targets);
        return;
      }
      this.creating.set(false);
      this.openReceipt(result.value, record);
      return;
    }
    if (result.answer === 'confirm-uncertain') {
      // Keep the record for a replay, but never change a later opening.
      if (generation !== this.generation) return;
      this.creating.set(false);
      this.showProblem('confirm-uncertain');
      return;
    }
    if (replay && confirmationMayExist(result.answer)) {
      if (generation !== this.generation) return;
      this.creating.set(false);
      this.showProblem('confirm-receipt-unavailable');
      return;
    }
    // A named answer settles the record even after the sheet closed.
    this.confirmations.release(submitted.previewId);
    if (generation !== this.generation) return;
    this.creating.set(false);
    this.submitted.set(null);
    this.showProblem(
      result.answer,
      result.expiresAt,
      this.preview()?.displayId,
    );
  }

  /** Show the receipt and read the job that the confirmation created. */
  private openReceipt(
    receipt: DeviceUpdateJobReceipt,
    submitted: SubmittedConfirmation | null,
  ): void {
    // A receipt of another person's confirmation never opens for this person (B5).
    if (submitted && !this.owns(submitted)) return;
    this.generation++;
    this.receipt.set(receipt);
    this.job.set(null);
    this.creating.set(false);
    this.acknowledged.set(false);
    this.problem.set(null);
    this.problemDetail.set('');
    this.step.set('done');
    // A recovered receipt keeps the duplicate evidence that the submission recorded (B3).
    this.retainedDuplicates.set(submitted?.duplicates ?? []);
    // A recovered receipt settles the draft that its own submission covers. A grid or
    // selection receipt never clears the single-device draft (B2), and a single-device
    // receipt never clears the grid draft (B3).
    this.settleAccepted(submitted, receipt.displayId);
    void this.loadJob(receipt.displayId);
  }

  /**
   * Settle the draft that sent the confirmation. The submitted record carries its source,
   * so a receipt that another source recovered never touches this draft (B2, B3).
   */
  private settleAccepted(
    submitted: SubmittedConfirmation | null,
    displayId: string,
    targets: readonly DeviceUpdateTarget[] = this.targets(),
  ): void {
    if (submitted && !this.owns(submitted)) return;
    if (submitted?.source === 'device') {
      this.singleDraft.settle(submitted.entries ?? []);
      return;
    }
    this.settleGrid(submitted, displayId, targets);
  }

  /**
   * Settle the confirmed rows (DRAFT-02): the eligible rows become accepted cells, unchanged
   * rows leave the draft, and a conflict or excluded row keeps its mark. A recovered receipt
   * carries the submitted rows, so it settles them without a frozen preview. A closed sheet
   * passes the targets of its own submission (B6).
   */
  private settleGrid(
    submitted: SubmittedConfirmation | null,
    displayId: string,
    targets: readonly DeviceUpdateTarget[] = this.targets(),
  ): void {
    // A late answer for another person's confirmation settles nothing here (B5).
    if (submitted && !this.owns(submitted)) return;
    const edits = (submitted?.entries ?? []) as DeviceUpdateEdit[];
    if (!edits.length) return;
    this.gridDraft.accept(edits, targets, displayId);
  }

  /** True when this person sent the confirmation, or the record carries no principal. */
  private owns(submitted: SubmittedConfirmation): boolean {
    const owner = submitted.submittedBy ?? null;
    const current = this.auth.session()?.identity.id ?? null;
    return owner === null || current === owner;
  }

  /** Read the durable job. A reload and the first view follow the same read. */
  async loadJob(
    displayId: string,
    generation = this.generation,
  ): Promise<void> {
    this.status.set('loading');
    this.job.set(null);
    this.problem.set(null);
    this.problemDetail.set('');
    try {
      const response = await this.auth.request(
        `/api/jobs/${encodeURIComponent(displayId)}`,
      );
      const body: unknown = await response.json().catch(() => null);
      if (generation !== this.generation) return;
      if (response.ok) {
        const job = jobDetailSchema.safeParse(body);
        if (job.success) {
          this.job.set(job.data);
          this.status.set('ready');
          // A terminal job settles its accepted cells; a running one keeps them (B4).
          if (this.source() === 'grid')
            void this.gridDraft.reconcileAccepted(job.data);
          return;
        }
        this.showProblem('job-unavailable');
        return;
      }
      this.showProblem(jobAnswer(response.status, body), flowExpiry(body));
    } catch {
      if (generation !== this.generation) return;
      this.showProblem('offline');
      this.problemDetail.set(
        'Cannot reach Campus Commander. Your draft stays in this tab.',
      );
    }
  }

  protected viewJob(): void {
    const schedule = this.receipt()?.schedule;
    if (schedule) {
      void this.router.navigate(['/jobs/schedules', schedule.displayId]);
      return;
    }
    const displayId = this.jobDisplayId();
    if (!displayId) return;
    void this.router.navigate(['/jobs', displayId]);
  }

  /** Run one recovery action of the problem card. */
  protected act(id: FlowActionId): void {
    switch (id) {
      case 'return-to-draft':
        this.goEdit();
        break;
      case 'prepare-new-preview':
        void this.prepareNewPreview();
        break;
      case 'back-to-devices':
        this.close();
        break;
      case 'back-to-jobs':
        void this.router.navigate(['/jobs']);
        break;
      case 'open-google-connection':
        void this.router.navigate(['/google-connection']);
        break;
      case 'retry':
        void this.retry();
        break;
    }
  }

  /** Retry the failed read or replay of the active step. */
  private async retry(): Promise<void> {
    if (this.step() === 'prepare') {
      await this.prepareGrid(++this.generation);
      return;
    }
    if (this.step() === 'done') {
      const displayId = this.jobDisplayId();
      if (displayId) void this.loadJob(displayId);
      return;
    }
    if (this.step() === 'confirm' && this.submitted()) {
      const submitted = this.submitted();
      if (submitted) await this.submit(submitted, true);
      return;
    }
    if (this.step() === 'confirm') {
      await this.reloadConfirm();
      return;
    }
    // Review: read the frozen preview again.
    const preview = this.preview();
    if (preview) {
      const generation = ++this.generation;
      await this.readFrozen(preview.previewId, generation);
    }
  }

  /** Read the frozen summary and every target for the active step. */
  private async readFrozen(
    previewId: string,
    generation: number,
  ): Promise<void> {
    this.status.set('loading');
    this.problem.set(null);
    const summary = await this.flow.readPreview(previewId);
    if (generation !== this.generation) return;
    if (!summary.ok) {
      this.showProblem(summary.answer, summary.expiresAt);
      return;
    }
    const targets = await this.flow.readTargets(previewId);
    if (generation !== this.generation) return;
    if (!targets.ok) {
      this.showProblem(
        targets.answer,
        targets.expiresAt,
        summary.value.displayId,
      );
      return;
    }
    this.preview.set(summary.value);
    this.targets.set(targets.value);
    if (this.step() === 'review') this.watchPreview(summary.value);
    // An edit-list answer that Google already holds keeps its Review; it has no job. A grid
    // row already left the draft (B2). A single-device field waits for a new value.
    const unchangedOnly =
      this.source() !== 'selection' && summary.value.unchanged > 0;
    if (summary.value.eligible === 0 && !unchangedOnly) {
      this.showProblem('nothing-to-update', null, summary.value.displayId);
      return;
    }
    this.status.set('ready');
  }

  /** Re-read the preview and targets of the Confirm step. */
  private async reloadConfirm(): Promise<void> {
    const previewId = this.preview()?.previewId;
    if (!previewId) return;
    const generation = ++this.generation;
    this.acknowledged.set(false);
    await this.readFrozen(previewId, generation);
  }

  /** Prepare a new preview from the durable draft and open Review. */
  private async prepareNewPreview(): Promise<void> {
    if (this.preparing()) return;
    // A grid save prepares an edit list again from the cells that keep a change.
    if (this.source() === 'grid') {
      void this.prepareGrid(++this.generation);
      return;
    }
    // A disabled Organization unit field must not submit its retained Move (UI-07). The
    // draft returns to Edit, where the field note and the discard action offer recovery.
    if (this.orgUnitMoveBlocked()) {
      this.goEdit();
      return;
    }
    this.beginPreview();
    if (this.source() === 'device') {
      this.preparing.set(true);
      this.problemDetail.set('');
      const deviceGeneration = ++this.generation;
      const edits = this.singleDraft.edits();
      const preparation = await this.confirmations.prepareEdits(edits);
      if (deviceGeneration !== this.generation) return;
      this.preparing.set(false);
      switch (preparation.kind) {
        case 'receipt':
          this.openReceipt(preparation.receipt, preparation.submitted ?? null);
          return;
        case 'preview':
          this.frozenEdits.set([...edits]);
          await this.showPreview(
            preparation.preview,
            null,
            deviceGeneration,
            this.frozenEdits(),
          );
          return;
        case 'uncertain':
          this.submitted.set(preparation.submitted);
          this.step.set('confirm');
          this.showProblem('confirm-uncertain');
          return;
        case 'unresolved':
          this.submitted.set(preparation.submitted);
          this.step.set('confirm');
          this.showProblem('confirm-receipt-unavailable');
          return;
        case 'problem':
          if (preparation.answer === 'destination-outside-scope') {
            // The destination remains in the draft; Edit names it and keeps the draft.
            this.showDestinationOutsideScope(preparation.orgUnitPath ?? null);
            return;
          }
          this.showProblem(
            preparation.answer,
            preparation.expiresAt,
            this.preview()?.displayId,
            preparation.orgUnitPath ?? null,
          );
          if (preparation.answer === 'offline')
            this.problemDetail.set(
              'Cannot reach Campus Commander. Your draft stays in this tab.',
            );
          return;
      }
    }
    this.preparing.set(true);
    this.problemDetail.set('');
    const generation = ++this.generation;
    const selection = this.selectionSignature();
    const changes = this.draft.changes();
    const preparation = await this.confirmations.preparePreview(changes);
    if (generation !== this.generation) return;
    this.preparing.set(false);
    switch (preparation.kind) {
      case 'receipt':
        this.openReceipt(preparation.receipt, preparation.submitted ?? null);
        return;
      case 'preview':
        await this.showPreview(
          preparation.preview,
          selection,
          generation,
          [],
          changes,
        );
        return;
      case 'uncertain':
        this.frozenSelection.set(selection);
        this.submitted.set(preparation.submitted);
        this.step.set('confirm');
        this.showProblem('confirm-uncertain');
        return;
      case 'unresolved':
        // The early answer cannot prove that the first request created no job. Keep
        // the retained identity and show the receipt recovery, not a new preview.
        this.submitted.set(preparation.submitted);
        this.step.set('confirm');
        this.showProblem('confirm-receipt-unavailable');
        return;
      case 'problem':
        if (preparation.answer === 'destination-outside-scope') {
          // The destination remains in the draft; Edit names it and keeps the draft.
          this.showDestinationOutsideScope(preparation.orgUnitPath ?? null);
          return;
        }
        this.showProblem(
          preparation.answer,
          preparation.expiresAt,
          this.preview()?.displayId,
          preparation.orgUnitPath ?? null,
        );
        if (preparation.answer === 'offline')
          this.problemDetail.set(
            'Cannot reach Campus Commander. Your draft stays in this tab.',
          );
        return;
    }
  }

  private showProblem(
    kind: FlowProblemKind,
    expiresAt: string | null = null,
    displayId: string | null = null,
    orgUnitPath: string | null = null,
  ): void {
    this.problem.set(
      this.flow.problem(kind, { displayId, expiresAt, orgUnitPath }),
    );
    this.status.set('problem');
    // A destination answer follows an access change: read the picker tree again.
    if (kind === 'destination-outside-scope') void this.orgUnitTree.load();
  }

  private currentIndex(): number {
    return STEP_LABELS.findIndex((item) => item.id === this.step());
  }
}

/** The job read has its own 404 and 403 answers. */
function jobAnswer(status: number, body: unknown): FlowProblemKind {
  const reason = (body as { reason?: unknown } | null)?.reason;
  if (status === 410 && reason === 'preview-expired') return 'preview-expired';
  if (status === 404) return 'job-not-found';
  if (status === 403) return 'job-forbidden';
  return 'job-unavailable';
}
