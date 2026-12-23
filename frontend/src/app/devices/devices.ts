import {
  Component,
  ElementRef,
  Injector,
  OnDestroy,
  OnInit,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';
import { Router, RouterLink, ActivatedRoute } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatDividerModule } from '@angular/material/divider';
import { MatMenuModule } from '@angular/material/menu';
import type { Subscription } from 'rxjs';
import type {
  Action,
  AssetAction,
  DeviceFleetStatus,
  DeviceReportFieldId,
  DevicePredicate,
  DeviceRow,
} from '@campus/application-contracts';
import {
  deviceDrillThroughSchema,
  expandDeviceDrillThrough,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { covered } from '../access-scope/asset-coverage';
import { ScopeCaption } from '../access-scope/scope-caption';
import { DevicesStore } from './devices.store';
import { FleetStatusStore } from '../fleet-status/fleet-status.store';
import { DeviceGrid } from './device-grid';
import { DeviceFilter } from './device-filter';
import { DeviceUpdateSheet } from './device-update-sheet';
import { DeviceActionSheet } from './device-action-sheet';
import { DeviceGridDraftStore, rowPatchFor } from './device-grid-draft.store';
import { DeviceGridRevertDialog } from './device-grid-revert-dialog';
import { DeviceExportImportDialog } from './device-export-import-dialog';
import { DeviceExportImportStore } from './device-export-import.store';
import { exportEntryNote } from './device-export-messages';
import {
  gridImportRefusalLine,
  gridOpenPlanLine,
  importFailureText,
} from './device-import-messages';
import { formatTimestamp } from '../jobs/job-fields';
import { expiryClock } from '../expiry-clock';
import { DEVICE_GRID_ID } from './device-descriptor';
import { DeviceOrgUnitTreeStore } from './device-org-unit-tree.store';
import { deviceActionNote } from './device-action-messages';
import { deviceDescriptor } from './device-descriptor';
import { entityFreshnessBanner } from '../entity-kit/entity-freshness';
import type { DeviceView } from './device-descriptor';
import type { GridState } from 'ag-grid-community';
import {
  chipLabel,
  syncFailureText,
  telemetryFailureText,
} from './device-fields';
import {
  DEVICE_ORG_UNIT_SCOPE,
  DEVICE_WRITE_SCOPE,
  updateDeviceNote,
  updateDeviceOrgUnitNote,
  type UpdateDeviceNote,
  type UpdateDeviceNoteAction,
} from './device-update-messages';
import {
  DRILL_THROUGH_INVALID_TEXT,
  REFRESH_DOMAIN_SUPPORT,
  refreshSelectedSupportText,
} from '../entity-kit/entity-messages';
import { DeviceWriteAccessStore } from './device-write-access.store';
import { GoogleHealthStore } from '../google-connection/health.store';

/** The panel's second line while the pending view is on (mockup state 04). */
export const PENDING_VIEW_LINE =
  'Showing only devices with pending changes. Show all devices returns to your filters.';

/** The three Bulk Actions entries of the owner mockup of 2026-10-21, and the three of
 * 2026-10-28 below their divider (states 01). */
export type BulkActionKey =
  | 'update'
  | 'command'
  | 'status'
  | 'export'
  | 'report'
  | 'import';

const BULK_ACTION_KEYS: readonly BulkActionKey[] = [
  'update',
  'command',
  'status',
  'export',
  'report',
  'import',
];

interface BulkActionNoteGroup {
  id: string;
  text: string;
  error: boolean;
  actions: readonly UpdateDeviceNoteAction[];
  keys: BulkActionKey[];
}

@Component({
  selector: 'app-devices',
  imports: [
    RouterLink,
    MatButtonModule,
    MatDividerModule,
    MatMenuModule,
    DeviceGrid,
    DeviceFilter,
    DeviceUpdateSheet,
    DeviceActionSheet,
    DeviceGridRevertDialog,
    DeviceExportImportDialog,
    ScopeCaption,
  ],
  templateUrl: './devices.html',
  styleUrl: './devices.css',
})
export class DevicesPage implements OnInit, OnDestroy {
  protected readonly store = inject(DevicesStore);
  protected readonly writeAccess = inject(DeviceWriteAccessStore);
  /** The grid draft of this tab and person (DRAFT-01, DRAFT-02). */
  protected readonly gridDraft = inject(DeviceGridDraftStore);
  /** The shared tree that the grid's Organization unit picker reads. */
  protected readonly orgUnitTree = inject(DeviceOrgUnitTreeStore);
  /** The one pre-filled delegation link that Diagnostics also shows. */
  protected readonly google = inject(GoogleHealthStore);
  /** The answer that a `within` landing expands (design section 8.4). */
  private readonly fleetStatus = inject(FleetStatusStore);
  /** The one count read of the pending landings. */
  private fleetStatusRead: Promise<void> | null = null;
  /** The temporary count lifetime that this page opened, and its generation. */
  private landingStoreToken = 0;
  private landingStoreOwned = false;
  private readonly auth = inject(AuthStore);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  /** The Export, Reports, and Import dialog. It lives for the browser tab (behavior 6). */
  protected readonly exportDialog = inject(DeviceExportImportStore);
  /** The clock that drops the grid note when its open plan expires (state 26, R9). */
  private readonly importPlanNow = expiryClock(() => {
    const plan = this.exportDialog.importPlan();
    return plan?.state === 'open' ? plan.expiresAt : null;
  });
  /** The grid ID that the export request names (design section 1). */
  protected readonly gridId = DEVICE_GRID_ID;
  /** The read actions that show the access caption under the subtitle (M1 A). */
  protected readonly captionActions = ['devices:read'] as const;
  /** The ?job= value that opened the dialog, so a repeat does not reopen it. */
  private openedJob: string | null = null;
  /** The ?filters= value that this page expanded, so a repeat does not replace the chips again. */
  private landedFilters: string | null = null;
  /** The landing that may still change the chips. A newer link, a removal, or a leave ends it. */
  private landingToken = 0;
  /** The page has left, so no pending landing may change state or navigate. */
  private destroyed = false;
  /** A Fleet Status link that did not parse kept the chips (design section 8.4). */
  protected readonly landingError = signal(false);
  /** The line that a failed Fleet Status landing shows. */
  protected readonly invalidLinkText = DRILL_THROUGH_INVALID_TEXT;
  private querySub: Subscription | undefined;
  private readonly injector = inject(Injector);
  private readonly chips = viewChildren<ElementRef<HTMLButtonElement>>('chip');
  private readonly bulkButton = viewChild<
    ElementRef<HTMLButtonElement>,
    ElementRef<HTMLButtonElement>
  >('bulkButton', { read: ElementRef });
  /** The grid owns the active editor that Save changes stops (addendum section 5). */
  private readonly grid = viewChild(DeviceGrid);
  protected readonly sync = this.store.sync;
  protected readonly editingIndex = signal<number | null>(null);
  protected readonly refreshMenuOpen = signal(false);
  protected readonly bulkMenuOpen = signal(false);
  protected readonly updateOpen = signal(false);
  /** The draft that the open sheet prepares: the browsing selection or the grid draft. */
  protected readonly sheetSource = signal<'selection' | 'grid'>('selection');
  protected readonly revertOpen = signal(false);
  /** The grid shows the draft's devices instead of the person's query (addendum 5). */
  protected readonly pendingView = signal(false);
  protected readonly commandOpen = signal(false);
  protected readonly statusOpen = signal(false);
  protected readonly copied = signal('');
  protected readonly editing = computed(() => {
    const index = this.editingIndex();
    return index === null ? null : (this.store.predicates()[index] ?? null);
  });
  protected readonly published = computed(() => !!this.sync()?.observedAt);
  protected readonly noMatches = computed(
    () =>
      // The pending view lists rows outside the person's filters, so they cannot empty it.
      !this.pendingView() &&
      this.store.page()?.matching === 0 &&
      this.store.predicates().length > 0 &&
      // Show All Selected keeps the grid, so its footer can return to all records.
      !this.store.view().selection,
  );
  protected readonly selection = {
    provider: this.store.selection,
    tabId: this.store.selectionTab,
    // Select All in the pending view names the rows on screen, not the whole inventory.
    pendingScope: (ids: readonly string[] | null) =>
      this.store.selection.pendingScope.set(ids),
  };
  protected readonly emptyInventory = computed(
    () =>
      this.store.page()?.total === 0 && this.store.predicates().length === 0,
  );
  protected readonly failureText = computed(() =>
    syncFailureText(this.sync()?.failure ?? null),
  );
  protected readonly telemetryText = computed(() =>
    telemetryFailureText(this.sync()?.telemetryFailure ?? null),
  );
  /** The stale banner follows the stale rows of the result set, not the age of the last full sync (D11). */
  protected readonly banner = computed(() => {
    const freshness = this.store.freshness();
    const sync = this.sync();
    const failed = sync?.status === 'failed';
    return entityFreshnessBanner(deviceDescriptor, {
      stale: freshness?.stale ?? 0,
      matching: this.store.page()?.matching ?? 0,
      refreshing: !!freshness?.refreshing || this.store.refreshing(),
      jobFailure: syncFailureText(this.store.jobFailure()),
      syncFailure: failed ? this.failureText() : '',
      syncFailed: failed,
    });
  });
  protected readonly label = chipLabel;
  protected readonly load = (
    offset: number,
    limit: number,
    view: DeviceView,
  ) => {
    this.store.setView(view);
    return this.store.rows(offset, limit);
  };
  protected readonly loadGroups = (view: DeviceView) => {
    this.store.setView(view);
    return this.store.groups(view);
  };
  /**
   * The draft's devices, or null while the grid shows the person's own query. The
   * pending view lists every changed device, inside or outside the current filter.
   */
  protected readonly pendingIds = computed<readonly string[] | null>(() => {
    if (!this.pendingView()) return null;
    return [
      ...new Set(this.gridDraft.entries().map((entry) => entry.deviceId)),
    ];
  });
  protected readonly loadPending = (ids: readonly string[]) =>
    this.store.pendingRows(ids);
  /** A failed pending read names the failure and offers Try again. */
  protected readonly pendingFailure = computed(
    () => this.pendingView() && this.store.pendingFailure(),
  );
  /** The changed devices that the read found. Show all devices returns to the query. */
  protected readonly pendingEmpty = computed(
    () =>
      this.pendingView() &&
      !this.store.pendingFailure() &&
      this.store.pendingMatching() === 0,
  );
  /** A retry asks the grid for the pending rows again. */
  protected readonly pendingRevision = signal(0);
  /**
   * The panel's second line. A reason for a blocked save wins over the view's own
   * explanation, because the person must resolve it first.
   */
  protected readonly draftLine = computed(() => {
    const line = this.gridDraft.line();
    if (line.text || !this.pendingView()) return line;
    return { text: PENDING_VIEW_LINE, tone: '' as const };
  });
  /** A grouped grid cannot scroll back to a row inside a closed group. */
  protected readonly grouped = computed(
    () => !!this.store.view().group?.by.length,
  );
  protected readonly saveState = (state: GridState, selectedView: boolean) => {
    this.store.gridState.set(state);
    this.store.selectedView.set(selectedView);
  };
  protected readonly canRead = computed(() => this.coveredHere('devices:read'));
  protected readonly canWrite = computed(() =>
    this.coveredHere('devices:write'),
  );
  protected readonly canCommand = computed(() =>
    this.coveredHere('devices:commands'),
  );
  protected readonly canStatus = computed(() =>
    this.coveredHere('devices:status'),
  );
  /** Wipe user data and Powerwash hold one permission (record ruling 1). */
  protected readonly canWipe = computed(() => this.coveredHere('devices:wipe'));
  protected readonly canDeprovision = computed(() =>
    this.coveredHere('devices:deprovision'),
  );
  protected readonly canBulk = computed(() =>
    this.coveredHere('devices:bulk-actions'),
  );
  /** Export and Reports hold `devices:export` (design section 5). */
  protected readonly canExportAction = computed(() =>
    this.coveredHere('devices:export'),
  );
  /**
   * The coverage that the Bulk Actions trigger and the Export and Reports entries read
   * (S1 design :135). A scoped person holds no grant, so coverage opens these three.
   */
  protected readonly readCovered = computed(() =>
    covered(this.auth, 'devices:read'),
  );
  protected readonly bulkCovered = computed(() =>
    covered(this.auth, 'devices:bulk-actions'),
  );
  protected readonly exportCovered = computed(() =>
    covered(this.auth, 'devices:export'),
  );
  /** Import's three actions hold coverage, so its disabled entry shows no false note. */
  protected readonly importCovered = computed(
    () =>
      !!this.sync()?.customerId &&
      this.readCovered() &&
      this.bulkCovered() &&
      covered(this.auth, 'devices:write'),
  );
  /** The three actions of Update device. Without them every grid cell stays read-only. */
  protected readonly gridEditable = computed(
    () => this.canRead() && this.canWrite() && this.canBulk(),
  );
  /** The route's note while the Organization unit read is not granted. */
  protected readonly orgUnitNote = computed(() =>
    this.gridEditable()
      ? updateDeviceOrgUnitNote(
          this.orgUnitTree.tree(),
          this.orgUnitTree.message(),
        )
      : null,
  );
  protected readonly canDiagnose = computed(() =>
    this.authorized('connection:diagnose'),
  );
  /** The selection that Refresh Selected reads. */
  protected readonly selectedCount = computed(
    () => this.store.selection.spec()?.selectedCount ?? 0,
  );
  protected readonly refreshSelectedSupport =
    refreshSelectedSupportText(deviceDescriptor);
  protected readonly refreshDomainSupport = REFRESH_DOMAIN_SUPPORT;
  /** The Google write-access state that every device write action reads. */
  private readonly accessState = computed(() => ({
    offline: this.store.offline(),
    canRead: this.canRead(),
    canBulk: this.canBulk(),
    selectionCount: this.store.selection.spec()?.selectedCount ?? 0,
    access: this.writeAccess.access(),
    // Before the first read starts, the note reports the pending check.
    accessLoading:
      this.writeAccess.loading() ||
      (!this.writeAccess.access() && !this.writeAccess.message()),
  }));
  /**
   * The permissions that the Bulk Actions entries read: `devices:write`,
   * `devices:commands`, `devices:wipe`, `devices:status`, `devices:deprovision`,
   * `devices:export`, and `devices:bulk-actions`. A person who holds none of them
   * sees no permission note above the grid (owner, 2026-12-01).
   */
  protected readonly holdsActionPermission = computed(
    () =>
      this.canWrite() ||
      this.canCommand() ||
      this.canWipe() ||
      this.canStatus() ||
      this.canDeprovision() ||
      this.canExportAction() ||
      this.canBulk(),
  );
  /** One note per Bulk Actions entry. Each names its own missing permission. */
  protected readonly actionNotes = computed<
    Record<BulkActionKey, UpdateDeviceNote | null>
  >(() => {
    const shared = this.accessState();
    return {
      update: updateDeviceNote({ ...shared, canWrite: this.canWrite() }),
      command: deviceActionNote({
        ...shared,
        family: 'command',
        // D2: Send command enables with any command permission.
        canAction: this.canCommand() || this.canWipe(),
      }),
      status: deviceActionNote({
        ...shared,
        family: 'status',
        // D2: Change status enables with devices:status or devices:deprovision.
        canAction: this.canStatus() || this.canDeprovision(),
      }),
      export: exportEntryNote({
        ...shared,
        entry: 'export',
        // Only coverage opens Export and Reports (S1 design :135, :183).
        canRead: this.readCovered(),
        canBulk: this.bulkCovered(),
        canEntry: this.exportCovered(),
      }),
      report: exportEntryNote({
        ...shared,
        entry: 'report',
        canRead: this.readCovered(),
        canBulk: this.bulkCovered(),
        canEntry: this.exportCovered(),
      }),
      import: (() => {
        // S2-F1: Import keeps its grant gate until S2-F2. A scoped person with coverage
        // of its three actions sees the entry disabled without a permission note (state 17).
        const note = exportEntryNote({
          ...shared,
          entry: 'import',
          canRead: this.authorized('devices:read'),
          canBulk: this.authorized('devices:bulk-actions'),
          canEntry: this.authorized('devices:write'),
        });
        if (note?.text && !shared.offline && this.importCovered())
          return { ...note, text: '' };
        return note;
      })(),
    };
  });
  /** One disabled state per Bulk Actions entry, with or without a note (N2 A). */
  protected readonly disabled = computed<Record<BulkActionKey, boolean>>(() => {
    const entries = this.actionNotes();
    return {
      update: !!entries.update,
      command: !!entries.command,
      status: !!entries.status,
      export: !!entries.export,
      report: !!entries.report,
      import: !!entries.import,
    };
  });
  /**
   * The notes of the disabled entries. Entries that share one reason share one
   * note, so a reader meets each reason once. An entry with no text is disabled
   * without a note (owner, 2026-11-30).
   */
  protected readonly notes = computed<BulkActionNoteGroup[]>(() => {
    // A person without one of those permissions sees no note (owner, 2026-12-01).
    if (!this.holdsActionPermission()) return [];
    const groups: BulkActionNoteGroup[] = [];
    const entries = this.actionNotes();
    for (const key of BULK_ACTION_KEYS) {
      const note = entries[key];
      if (!note?.text) continue;
      const found = groups.find((group) => group.text === note.text);
      if (found) {
        found.keys.push(key);
        continue;
      }
      groups.push({
        id: key === 'update' ? 'bulk-note' : `bulk-note-${key}`,
        text: note.text,
        error: note.error,
        actions: note.actions,
        keys: [key],
      });
    }
    return groups;
  });
  /** The note id of each entry, or no entry when the action is enabled. */
  protected readonly describedBy = computed<
    Partial<Record<BulkActionKey, string>>
  >(() => {
    const map: Partial<Record<BulkActionKey, string>> = {};
    for (const group of this.notes())
      for (const key of group.keys) map[key] = group.id;
    return map;
  });

  /**
   * The grid line of this tab's import (design section 9, behavior 7): an open plan that waits for
   * Execute, or the reason of the last refused validation. It reads the dialog's job detail, so no
   * second read is needed.
   */
  protected readonly importLine = computed(() => {
    const displayId = this.exportDialog.activeImport();
    if (!displayId) return '';
    // The accepted plan of this import owns the note, so a cancelled plan or a plan past
    // its expiry never reads as waiting for Execute (R9).
    const plan = this.exportDialog.importPlan();
    if (plan?.state === 'open') {
      if (Date.parse(plan.expiresAt) <= this.importPlanNow()) return '';
      return gridOpenPlanLine(displayId, formatTimestamp(plan.expiresAt));
    }
    const job = this.exportDialog.job();
    if (job?.displayId !== displayId) return '';
    if (job.status === 'failed' || job.status === 'needs-review') {
      return gridImportRefusalLine(importFailureText(job));
    }
    return '';
  });

  /** The actions authorize at the connected customer's district scope (design 2.1). */
  private authorized(action: Action): boolean {
    const customerId = this.sync()?.customerId;
    return (
      !!customerId && this.auth.can(action, { kind: 'district', customerId })
    );
  }

  /** One asset action reads its coverage for the connected customer (S2-F1). */
  private coveredHere(action: AssetAction): boolean {
    return !!this.sync()?.customerId && covered(this.auth, action);
  }

  constructor() {
    // Settlement reads authoritative rows and unchanged preview values. The grid cache
    // takes them before an overlay leaves (B4).
    this.gridDraft.applyRows = (rows) => this.store.gridRows.apply(rows);
    this.gridDraft.applyValues = (values) =>
      this.store.gridRows.patch(
        values.map((value) => ({
          deviceId: value.deviceId,
          values: rowPatchFor(value.field, value.value),
        })),
      );
    effect(() => {
      this.store.revision();
      untracked(() => void this.store.loadOrgUnits());
    });
    effect(() => {
      if (
        this.canWrite() ||
        this.canCommand() ||
        this.canStatus() ||
        this.canWipe() ||
        this.canDeprovision()
      )
        untracked(() => void this.writeAccess.load());
    });
    // The pending view needs a changed device. Reverting the last change returns to the query.
    effect(() => {
      if (this.gridDraft.counts().changes > 0) return;
      untracked(() => {
        if (!this.pendingView()) return;
        this.pendingView.set(false);
        // The view boundary clears the pending count, whatever row model loads next.
        this.store.clearPending();
      });
    });
  }

  ngOnInit(): void {
    void this.store.init();
    // The Activity row of an own export links here with ?job= (behavior 5). Closing the
    // dialog drops the parameter, so the same row must open it again (R3).
    // A Fleet Status count links here with ?filters= (design section 8.4).
    this.querySub = this.route.queryParamMap.subscribe((params) => {
      this.landDrillThrough(params.get('filters'));
      const job = params.get('job');
      if (!job) {
        this.openedJob = null;
        return;
      }
      if (job === this.openedJob) return;
      this.openedJob = job;
      this.exportDialog.openJob(job);
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.landingToken += 1;
    this.querySub?.unsubscribe();
    // A pending landing opened a temporary count lifetime. End it with this page, so a late
    // answer cannot release a newer Fleet Status page that entered the store meanwhile.
    this.endLandingStore(this.landingStoreToken);
    this.store.leave();
  }

  /** The identity and permission version that a pending landing belongs to. */
  private principal(): string {
    const session = this.auth.session();
    return session
      ? `${session.identity.id}:${session.identity.permissionVersion}`
      : '';
  }

  /** The landing may change state only while it is current, mounted, and owned by this person. */
  private ownsLanding(token: number, principal: string): boolean {
    return (
      !this.destroyed &&
      token === this.landingToken &&
      principal === this.principal()
    );
  }

  /**
   * A count link of Fleet Status lands here (design section 8.4). The filters parse, a subtree
   * expands through the count answer, and the chips become the result. The parameter then leaves
   * the URL, and `job` stays. A link that does not parse, or an answer that cannot honor the
   * subtree, keeps the chips and shows its line.
   */
  private landDrillThrough(value: string | null): void {
    if (value === null) {
      // Parameter removal ends a pending landing. Its answer must not replace later chips.
      this.landingToken += 1;
      this.landedFilters = null;
      this.landingError.set(false);
      return;
    }
    // The subscription repeats for the same parameter. One landing owns it.
    if (value === this.landedFilters) return;
    this.landedFilters = value;
    this.landingToken += 1;
    this.landingError.set(false);
    void this.applyDrillThrough(value, this.landingToken, this.principal());
  }

  /**
   * The answer of the pending subtree links. The root store holds the answer of a Fleet Status
   * visit. When it holds none, this page opens one temporary lifetime and reads once. This page
   * owns that lifetime, so it ends with this page and never with a late answer of an older one.
   */
  private async loadFleetStatusAnswer(): Promise<void> {
    if (this.fleetStatus.answer()) return;
    if (!this.landingStoreOwned) {
      this.landingStoreOwned = true;
      this.landingStoreToken += 1;
      // Concurrent landings share one read. The store does not read while no page wants it, so
      // its page entry point is the only public read that fills the answer.
      this.fleetStatusRead = this.fleetStatus.init().then(
        () => undefined,
        () => undefined,
      );
    }
    const token = this.landingStoreToken;
    try {
      await this.fleetStatusRead;
    } finally {
      this.endLandingStore(token);
    }
  }

  /** Ends the temporary count lifetime only while this page still owns it. */
  private endLandingStore(token: number): void {
    if (!this.landingStoreOwned || token !== this.landingStoreToken) return;
    this.landingStoreOwned = false;
    // The next landing opens a new lifetime, so its completion cannot answer for this one.
    this.landingStoreToken += 1;
    this.fleetStatus.leave();
    this.fleetStatusRead = null;
  }

  private async applyDrillThrough(
    value: string,
    token: number,
    principal: string,
  ): Promise<void> {
    let body: unknown;
    try {
      body = JSON.parse(value);
    } catch {
      if (this.ownsLanding(token, principal)) this.landingError.set(true);
      return;
    }
    const entries = deviceDrillThroughSchema.safeParse(body);
    if (!entries.success) {
      if (this.ownsLanding(token, principal)) this.landingError.set(true);
      return;
    }
    // Only a subtree link needs the count answer. Other links land without that read.
    const subtree = entries.data.some(
      (entry) => entry.field === 'orgUnitPath' && entry.operator === 'within',
    );
    let orgUnits: DeviceFleetStatus['orgUnits'] = null;
    if (subtree) {
      await this.loadFleetStatusAnswer();
      if (!this.ownsLanding(token, principal)) return;
      orgUnits = this.fleetStatus.answer()?.orgUnits ?? null;
      if (!orgUnits) {
        // No answer, or an answer without an OU tree, keeps the chips and the parameter.
        this.landingError.set(true);
        return;
      }
    }
    if (!this.ownsLanding(token, principal)) return;
    const predicates = expandDeviceDrillThrough(entries.data, orgUnits);
    if (!predicates) {
      this.landingError.set(true);
      return;
    }
    this.store.setPredicates(predicates);
    // The landing parameter is spent. A later chip edit stays.
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { filters: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  protected refresh(): void {
    void this.store.refreshAll();
  }

  protected refreshSelection(): void {
    void this.store.refreshSelection();
  }

  protected refreshDomain(): void {
    void this.store.refreshDomain();
  }

  protected reconnect(): void {
    void this.store.reconnect();
  }

  /** Update device opens the bulk action sheet over the grid (owner, 2026-10-20). */
  protected startUpdate(): void {
    // The Bulk Actions entry prepares the browsing selection, not the grid draft.
    this.sheetSource.set('selection');
    this.updateOpen.set(true);
  }

  /**
   * Save changes stages the active editor's input, stops that editor, and opens the sheet at
   * the edit-list preview (IF3, addendum section 5). The whole set is checked after staging,
   * so a valid live value joins the save and an invalid one blocks all of it (B1).
   */
  protected saveGridDraft(): void {
    if (!this.gridDraft.visible() || this.gridDraft.blocked()) return;
    // Stage the live input before the editor closes: a stopped editor clears its value.
    this.gridDraft.commitLive();
    this.grid()?.endEdit();
    // The staging callback may have added an invalid entry, so recheck the whole set.
    if (this.gridDraft.blocked() || this.gridDraft.refusal() !== '') return;
    if (!this.gridDraft.edits().length) return;
    this.sheetSource.set('grid');
    this.updateOpen.set(true);
  }

  /** The grid source asks for the devices with pending changes (mockup state 04). */
  protected showPendingDevices(): void {
    this.pendingView.set(true);
  }

  /** Send command opens the command sheet over the grid. */
  protected startCommand(): void {
    this.commandOpen.set(true);
  }

  /** Change status opens the status sheet over the grid. */
  protected startStatus(): void {
    this.statusOpen.set(true);
  }

  /** Export opens the configure step, or this tab's own export (behavior 6). */
  protected startExport(): void {
    if (this.actionNotes()['export']) return;
    this.exportDialog.openExport(this.selectedCount());
  }

  /** Reports opens the configure step with the visible grid columns (state 07). */
  protected startReport(): void {
    if (this.actionNotes()['report']) return;
    this.exportDialog.openReport(this.selectedCount(), this.reportColumns());
  }

  /**
   * Import opens its step. XF2 builds the import steps; this card opens the empty step, and
   * the hand-off says so.
   */
  protected startImport(): void {
    if (this.actionNotes()['import']) return;
    this.exportDialog.openImport();
  }

  /** The visible grid columns in grid order (design section 5). */
  private reportColumns(): readonly DeviceReportFieldId[] {
    return this.grid()?.reportColumns() ?? [];
  }

  /** Closing the export returns focus to the Bulk Actions button (UI-09). */
  protected exportClosed(): void {
    this.focusBulkActions();
    // The Activity link carries ?job=. Drop it, so the same row opens the dialog again.
    if (!this.route.snapshot.queryParamMap.has('job')) return;
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { job: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** Closing a sheet returns focus to the Bulk Actions button. */
  protected updateClosed(): void {
    this.updateOpen.set(false);
    this.focusBulkActions();
  }

  protected commandClosed(): void {
    this.commandOpen.set(false);
    this.focusBulkActions();
  }

  protected statusClosed(): void {
    this.statusOpen.set(false);
    this.focusBulkActions();
  }

  private focusBulkActions(): void {
    afterNextRender(() => this.bulkButton()?.nativeElement.focus(), {
      injector: this.injector,
    });
  }

  /** Copy the scope that the denied message names (design 4.3). */
  protected async copyScope(): Promise<void> {
    const scope = this.writeAccess.access()?.scope ?? DEVICE_WRITE_SCOPE;
    if (!scope) return;
    try {
      await navigator.clipboard.writeText(scope);
      this.copied.set('Copied the Google device changes scope.');
    } catch {
      this.copied.set(
        'Clipboard access is unavailable. Select and copy the scope text.',
      );
    }
  }

  protected recheck(): void {
    void this.writeAccess.check();
  }

  /** Copy the scope that the Organization unit note names. */
  protected copyOrgUnitScope(): void {
    if (!DEVICE_ORG_UNIT_SCOPE) return;
    void navigator.clipboard.writeText(DEVICE_ORG_UNIT_SCOPE).then(
      () => this.copied.set('Copied the Google organization unit read scope.'),
      () =>
        this.copied.set(
          'Clipboard access is unavailable. Select and copy the scope text.',
        ),
    );
  }

  protected recheckOrgUnits(): void {
    void this.orgUnitTree.load();
  }

  /** Revert all changes clears the grid draft after the one question names the count. */
  protected confirmRevertAll(): void {
    this.gridDraft.revertAll();
    this.pendingView.set(false);
    this.store.clearPending();
    this.revertOpen.set(false);
    this.focusBulkActions();
  }

  /** One toggle switches between the draft's devices and the person's own query. */
  protected togglePendingView(): void {
    this.pendingView.update((active) => !active);
    // Returning to the query is the view boundary: the pending count leaves the footer.
    if (!this.pendingView()) this.store.clearPending();
  }

  /** Try again reads the pending devices once more, without touching the draft. */
  protected retryPending(): void {
    this.pendingRevision.update((value) => value + 1);
  }

  /** One filter per field. A chip for a filtered field replaces that filter. */
  protected apply(predicate: DevicePredicate): void {
    const index = this.editingIndex();
    const current = this.store.predicates();
    const at =
      index !== null && index < current.length
        ? index
        : current.findIndex((item) => item.field === predicate.field);
    // The editor emits closed next. editorClosed() clears the index and restores focus.
    this.store.setPredicates(
      at === -1
        ? [...current, predicate]
        : current.map((item, position) => (position === at ? predicate : item)),
    );
  }

  protected remove(index: number): void {
    this.editingIndex.set(null);
    this.store.setPredicates(
      this.store.predicates().filter((_, position) => position !== index),
    );
  }

  protected clear(): void {
    this.editingIndex.set(null);
    this.store.setPredicates([]);
  }

  /** After a chip edit closes, focus returns to that chip (GRID-04). */
  protected editorClosed(): void {
    const index = this.editingIndex();
    this.editingIndex.set(null);
    if (index === null) return;
    afterNextRender(() => this.chips()[index]?.nativeElement.focus(), {
      injector: this.injector,
    });
  }

  protected open(event: {
    row: DeviceRow;
    index: number;
    route: string[] | null;
    count: number | null;
  }): void {
    // Next device follows the opened device's group. The pending view holds rows outside
    // the person's query, so its index names no row there and sets no position.
    if (!this.pendingView()) {
      const view = this.store.view();
      if (event.route)
        this.store.view.set({
          ...view,
          group: { by: view.group?.by ?? [], keys: event.route },
        });
      this.store.position.set({
        index: event.index,
        deviceId: event.row.deviceId,
        ...(event.count === null ? {} : { count: event.count }),
      });
    }
    void this.router.navigate(['/devices', event.row.deviceId]);
  }
}
