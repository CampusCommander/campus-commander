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
import { MatButtonModule } from '@angular/material/button';
import { MatDividerModule } from '@angular/material/divider';
import { MatMenuModule } from '@angular/material/menu';
import { MatTabsModule } from '@angular/material/tabs';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import type { Subscription } from 'rxjs';
import type {
  Action,
  AssetAction,
  UserAttributeEdit,
  UserAttributePreview,
  UserAttributeTarget,
  UserFleetStatus,
  UserPredicate,
  UserRow,
  UserSelectionKey,
} from '@campus/application-contracts';
import {
  expandUserDrillThrough,
  userDrillThroughSchema,
  userFleetStatusSchema,
} from '@campus/application-contracts';
import {
  DRILL_THROUGH_INVALID_TEXT,
  REFRESH_DOMAIN_SUPPORT,
  refreshSelectedSupportText,
} from '../entity-kit/entity-messages';
import type { GridState } from 'ag-grid-community';
import { AuthStore } from '../auth.store';
import { covered } from '../access-scope/asset-coverage';
import { ScopeCaption } from '../access-scope/scope-caption';
import {
  BULK_ACTIONS_LABEL,
  BULK_SET_ATTRIBUTES_LABEL,
} from './user-attribute-bulk-messages';
import {
  UserAttributeBulkDialog,
  bulkSelectionScope,
} from './user-attribute-bulk-dialog';
import { UserAccountBulkDialog } from './user-account-bulk-dialog';
import { UserExportDialog } from './user-export-dialog';
import type { UpdateDeviceNote } from '../devices/device-update-messages';
import { ConnectionStore } from '../google-connection/connection.store';
import {
  USER_IMPORT_CONNECT_TEXT,
  USER_IMPORT_NEEDS_WRITE,
  USER_IMPORT_OFFLINE_TEXT,
} from './user-import-messages';
import { UserExportStore } from './user-export.store';
import {
  USER_EXPORT_ENTRY_LABEL,
  USER_REPORT_ENTRY_LABEL,
  userExportEntryNote,
} from './user-export-messages';
import { UserAccountConfirmationStore } from './user-account-confirmation.store';
import {
  ACCOUNT_ACTIONS,
  ACCOUNT_MENU,
  type AccountBulkAction,
} from './user-account-messages';
import {
  UserAttributeConfirmationStore,
  type PendingAttributeConfirmation,
} from './user-attribute-confirmation';
import {
  USER_JOB_FOLLOW_READS,
  UserAttributeEditFlow,
  attributeJobOutcome,
} from './user-attribute-edit-flow';
import { UserAttributeGridDraft, draftKey } from './user-attribute-grid-draft';
import {
  ATTRIBUTE_CREATING_JOB_TEXT,
  ATTRIBUTE_PERMISSION_CHANGED_TEXT,
  ATTRIBUTE_UNSETTLED_TEXT,
} from './user-attribute-edit-messages';
import { USER_GRID_ID } from './user-descriptor';
import { CUSTOM_ATTRIBUTES_LABEL } from './user-attribute-messages';
import { UserAttributeCategories } from './user-attribute-categories';
import { UserFilter } from './user-filter';
import {
  chipLabel,
  needsGoogleConnection,
  syncFailureText,
} from './user-fields';
import { entityFreshnessBanner } from '../entity-kit/entity-freshness';
import { spentParameter } from '../entity-kit/spent-parameter';
import { UserGrid } from './user-grid';
import type { UserView } from './user-descriptor';
import { predicateFieldKey } from './user-filter-model';
import { userDescriptor } from './user-descriptor';
import { UsersStore } from './users.store';

@Component({
  selector: 'app-users',
  imports: [
    MatButtonModule,
    MatDividerModule,
    MatMenuModule,
    MatTabsModule,
    RouterLink,
    ScopeCaption,
    UserAccountBulkDialog,
    UserAttributeBulkDialog,
    UserAttributeCategories,
    UserExportDialog,
    UserFilter,
    UserGrid,
  ],
  templateUrl: './users.html',
  styleUrl: './users.css',
})
export class UsersPage implements OnInit, OnDestroy {
  protected readonly store = inject(UsersStore);
  private readonly auth = inject(AuthStore);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly injector = inject(Injector);
  /** The grid draft holds the pending attribute cells (design K26). */
  protected readonly draft = inject(UserAttributeGridDraft);
  private readonly editFlow = inject(UserAttributeEditFlow);
  /** The confirmation that outlives the editor or the page (design K25, R1-B). */
  private readonly confirmations = inject(UserAttributeConfirmationStore);

  protected readonly editingIndex = signal<number | null>(null);
  /** The read actions that show the access caption under the subtitle (M1 A). */
  protected readonly captionActions = ['users:read'] as const;
  /** The selected tab: the Users grid, or the Custom attributes categories (U2). */
  protected readonly tab = signal<'users' | 'attributes'>('users');
  protected readonly CUSTOM_ATTRIBUTES_LABEL = CUSTOM_ATTRIBUTES_LABEL;
  private readonly chips = viewChildren<ElementRef<HTMLButtonElement>>('chip');
  protected readonly refreshMenuOpen = signal(false);
  protected readonly editing = computed(() => {
    const index = this.editingIndex();
    return index === null ? null : (this.store.predicates()[index] ?? null);
  });
  protected readonly sync = computed(() => this.store.sync());
  protected readonly published = computed(() => !!this.sync()?.observedAt);
  protected readonly noMatches = computed(
    () =>
      (this.store.emptyFilter() ||
        (this.store.page()?.matching === 0 &&
          this.store.predicates().length > 0)) &&
      // Show All Selected keeps the grid, so its footer can return to all users.
      !this.store.view().selection,
  );
  protected readonly emptyDirectory = computed(
    () =>
      this.store.page()?.total === 0 &&
      this.store.predicates().length === 0 &&
      !this.store.emptyFilter(),
  );
  /** A chip clears. A column filter that matches no row clears too (R6). */
  protected readonly hasFilters = computed(
    () => this.store.predicates().length > 0 || this.store.emptyFilter(),
  );
  protected readonly failureText = computed(() =>
    syncFailureText(this.sync()?.failure ?? null),
  );
  /** The Google connection page carries the fix for a missing scope or credential. */
  protected readonly connectionNeeded = computed(() =>
    needsGoogleConnection(this.sync()?.failure ?? null),
  );
  /** The stale banner follows the stale rows of the result set, not the age of the last full sync (D11). */
  protected readonly banner = computed(() => {
    const freshness = this.store.freshness();
    const sync = this.sync();
    const failed = sync?.status === 'failed';
    return entityFreshnessBanner(userDescriptor, {
      stale: freshness?.stale ?? 0,
      matching: this.store.page()?.matching ?? 0,
      refreshing: !!freshness?.refreshing || this.store.refreshing(),
      jobFailure: syncFailureText(this.store.jobFailure()),
      syncFailure: failed ? this.failureText() : '',
      syncFailed: failed,
    });
  });
  protected readonly label = (predicate: UserPredicate) =>
    chipLabel(predicate, this.store.attributes());
  protected readonly load = (offset: number, limit: number, view: UserView) => {
    // The first block marks the grid as started. A later landing then replaces chips in place.
    this.gridStarted = true;
    this.store.setView(view);
    return this.store.rows(offset, limit);
  };
  protected readonly saveState = (state: GridState, selectedView: boolean) => {
    this.store.gridState.set(state);
    this.store.selectedView.set(selectedView);
  };
  protected readonly selection = {
    provider: this.store.selection,
    tabId: this.store.selectionTab,
  };
  protected readonly selectedCount = this.store.selectedCount;
  /** Each entry of Bulk Actions needs both the selection and the user write (B section 11). */
  protected readonly canBulkAct = computed(
    () =>
      this.coveredHere('users:write') && this.coveredHere('users:bulk-actions'),
  );
  /** Bulk Actions shows with Read and Bulk Actions for the connected customer (S5-F2). */
  protected readonly canBulkMenu = computed(
    () =>
      this.coveredHere('users:read') && this.coveredHere('users:bulk-actions'),
  );
  /** The user Export and Reports dialog of this tab. */
  private readonly userExport = inject(UserExportStore);
  private readonly connections = inject(ConnectionStore);
  /** Import stands in the Bulk Actions menu after Reports (S5-F3, state 01). */
  protected readonly canImportMenu = computed(
    () =>
      this.coveredHere('users:read') && this.coveredHere('users:bulk-actions'),
  );
  /** The disabled reason of Import: User Write, offline, then the Google connection. */
  protected readonly importNote = computed<UpdateDeviceNote | null>(() => {
    if (!this.canImportMenu()) return null;
    if (!this.coveredHere('users:write'))
      return { text: USER_IMPORT_NEEDS_WRITE, actions: [], error: false };
    if (this.store.offline())
      return { text: USER_IMPORT_OFFLINE_TEXT, actions: [], error: false };
    if (!this.sync()?.customerId || !this.connections.connection())
      return { text: USER_IMPORT_CONNECT_TEXT, actions: [], error: false };
    return null;
  });
  protected readonly importDisabled = computed(
    () => !this.canImportMenu() || this.importNote() !== null,
  );
  /** The ?job= value that opened the dialog, so a repeat does not reopen it. */
  private openedJob: string | null = null;
  /** Drops ?job= after a valid export landing closes (S5-F2). */
  private readonly dropJob = spentParameter('job');
  /** The disabled reasons of Export and Reports, in the built order (R6). */
  protected readonly exportNotes = computed(() => {
    const shared = {
      offline: this.store.offline(),
      canRead: this.coveredHere('users:read'),
      canBulk: this.coveredHere('users:bulk-actions'),
      canExport: this.coveredHere('users:export'),
      selectionCount: this.selectedCount(),
    };
    return {
      export: userExportEntryNote({ ...shared, entry: 'export' }),
      report: userExportEntryNote({ ...shared, entry: 'report' }),
    };
  });
  protected readonly exportDisabled = computed(() => ({
    export: this.exportNotes().export !== null,
    report: this.exportNotes().report !== null,
  }));
  protected readonly bulkOpen = signal(false);
  protected readonly bulkMenuOpen = signal(false);
  /** The account entries of Bulk Actions, after Set attributes (S4 state 01). */
  protected readonly accountMenu = ACCOUNT_MENU.map((action) => ({
    action,
    label: ACCOUNT_ACTIONS[action].label,
  }));
  protected readonly USER_EXPORT_ENTRY_LABEL = USER_EXPORT_ENTRY_LABEL;
  protected readonly USER_REPORT_ENTRY_LABEL = USER_REPORT_ENTRY_LABEL;
  /** The account action whose dialog is open. */
  protected readonly accountAction = signal<AccountBulkAction | null>(null);
  /** The account confirmation that outlives its dialog. */
  private readonly accountConfirmations = inject(UserAccountConfirmationStore);
  protected readonly bulkCategories = computed(
    () => this.store.categories()?.categories ?? [],
  );
  protected readonly bulkSelection = computed<UserSelectionKey>(() => ({
    gridId: USER_GRID_ID,
    tabId: this.store.selectionTab,
  }));
  protected readonly BULK_ACTIONS_LABEL = BULK_ACTIONS_LABEL;
  protected readonly BULK_SET_ATTRIBUTES_LABEL = BULK_SET_ATTRIBUTES_LABEL;
  private readonly bulkButton = viewChild<
    unknown,
    ElementRef<HTMLButtonElement>
  >('bulkButton', { read: ElementRef });
  private readonly heading =
    viewChild.required<ElementRef<HTMLElement>>('heading');
  /** Refresh Domain needs the Google connection check (design section 5). */
  protected readonly canDiagnose = computed(() =>
    this.authorized('connection:diagnose'),
  );
  protected readonly refreshSelectedSupport =
    refreshSelectedSupportText(userDescriptor);
  protected readonly refreshDomainSupport = REFRESH_DOMAIN_SUPPORT;

  /**
   * A cell is editable only with users:write while the page is online (B section 12). The
   * draft stays visible otherwise, so a restored change is never lost.
   */
  protected readonly editable = computed(
    () => this.coveredHere('users:write') && !this.store.offline(),
  );

  /** Show pending changes draws the draft's users instead of the current query (DRAFT-02). */
  protected readonly pendingView = signal(false);
  /** The pending view's read failed or found no row (UI-08). */
  protected readonly pendingState = signal<
    'ready' | 'loading' | 'failed' | 'empty'
  >('ready');
  /** Increments when the person asks for the pending read again. */
  protected readonly pendingRevision = signal(0);
  protected readonly pendingIds = computed<readonly string[] | null>(() =>
    this.pendingView() ? this.draft.pendingUserIds() : null,
  );
  /**
   * One read answers the pending view: at most 500 users (design K26). The grid pages and
   * sorts the answer in the browser, so a new page sends no request.
   */
  protected readonly loadPending = async (): Promise<UserRow[] | null> => {
    this.pendingState.set('loading');
    const rows = await this.store.readRowsByIds(this.draft.pendingUserIds());
    if (rows === null) {
      this.pendingState.set('failed');
      return null;
    }
    this.pendingState.set(rows.length ? 'ready' : 'empty');
    return rows;
  };

  /** Save changes: prepare the preview, then confirm it in one step or in the dialog. */
  protected readonly saving = computed(() =>
    this.savers().includes(this.accountConfirmations.person()),
  );
  /** The persons whose save waits for an answer. It blocks the save of nobody else. */
  private readonly savers = signal<readonly (string | null)[]>([]);
  protected readonly reviewOpen = signal(false);
  protected readonly prepared = signal<UserAttributePreview | null>(null);
  private readonly grid = viewChild(UserGrid);
  private readonly saveButton = viewChild<
    unknown,
    ElementRef<HTMLButtonElement>
  >('saveChangesButton', { read: ElementRef });
  /**
   * One confirmation key for every save of this tab. The receipt then survives the
   * dialog, the page, and a new Save (design K25, R1-B).
   */
  protected readonly gridScope = `grid:${this.store.selectionTab}`;
  /** The retained confirmation of the grid's own save, or null. */
  protected readonly gridConfirmation = computed(() =>
    this.confirmations.pending(this.gridScope),
  );
  /** The page ended. A late job answer must not touch the draft (R1-C). */
  private destroyed = false;
  /** The ?filters= value that this page expanded, so a repeat does not replace the chips again. */
  private landedFilters: string | null = null;
  /** Drops ?filters= after its landing (design section 8.4). */
  private readonly dropFilters = spentParameter('filters');
  /** The landing that may still change the chips. A newer link, a removal, or a leave ends it. */
  private landingToken = 0;
  /** The grid asked for its first block, so a later landing replaces chips in place. */
  private gridStarted = false;
  /** A Fleet Status link that did not parse or could not land kept the chips (section 8.4). */
  protected readonly landingError = signal(false);
  /** A pending subtree landing holds the grid's first query until its chips are ready. */
  protected readonly landingPending = signal(false);
  /** The line that a failed Fleet Status landing shows. */
  protected readonly invalidLinkText = DRILL_THROUGH_INVALID_TEXT;
  private querySub: Subscription | undefined;
  /** The jobs that this page already observes, so one job has one reader. */
  private readonly observing = new Set<string>();
  /** The accepted job that this page already settled into the draft. */
  private acceptedJob: string | null = null;
  /** The confirmation phase that this page already applied. */
  private handledConfirmation = '';
  /** The person whose draft and save this page shows. */
  private shownTo = this.accountConfirmations.person();
  /** The bar line: a refusal, a rule, or the state of the owned job. */
  protected readonly draftLine = computed(() => {
    const line = this.draft.line();
    if (line.tone) return line;
    const pending = this.gridConfirmation();
    if (pending?.phase === 'confirming')
      return { text: ATTRIBUTE_CREATING_JOB_TEXT, tone: '' as const };
    if (pending?.phase === 'uncertain')
      return { text: pending.message, tone: 'warning' as const };
    if (pending?.phase === 'accepted')
      return { text: ATTRIBUTE_UNSETTLED_TEXT, tone: '' as const };
    return line;
  });

  constructor() {
    // The confirmation store owns the frozen preview and the accepted receipt. A reopened
    // page continues the same save instead of preparing another one (R1-B, R1-C).
    effect(() => {
      const entry = this.gridConfirmation();
      const person = this.accountConfirmations.person();
      untracked(() => {
        // A person who returns to this tab finds the own save again, as after a reload.
        if (person && person !== this.shownTo) this.handledConfirmation = '';
        this.shownTo = person ?? this.shownTo;
        if (entry) this.applyConfirmation(entry);
      });
    });
    // A job of Bulk Actions ends without its dialog after a Close or a reload. The page
    // follows that job, so the grid still shows the new values.
    effect(() => {
      const kept = this.accountConfirmations.pending();
      if (kept?.phase === 'accepted')
        untracked(() => this.followJob(kept.displayId));
    });
    effect(() => {
      const kept = this.confirmations.pending(
        bulkSelectionScope(this.bulkSelection()),
      );
      if (kept?.phase === 'accepted')
        untracked(() => this.followJob(kept.displayId));
    });
    // An empty draft has no pending view to show, so the grid returns to the query.
    effect(() => {
      if (!this.pendingView() || this.draft.counts().changes) return;
      untracked(() => this.pendingView.set(false));
    });
    // The report request follows the mounted grid's visible columns and their order.
    effect(() => {
      const grid = this.grid();
      this.userExport.setColumnsSource(
        grid ? () => grid.reportColumns() : null,
      );
    });
  }

  ngOnInit(): void {
    void this.store.init();
    // A Fleet Status count links here with ?filters= (design section 8.4).
    // An own export Activity row links here with ?job= (S5-F2).
    this.querySub = this.route.queryParamMap.subscribe((params) => {
      this.landDrillThrough(params.get('filters'));
      this.landExportJob(params.get('job'));
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.landingToken += 1;
    this.querySub?.unsubscribe();
    // A job landing, the grid-start export dialog and its reads end with the page (S5-F2 F5).
    this.userExport.leaveView();
    this.userExport.setColumnsSource(null);
    // A preview that no confirmation owns dies with the page, so its list is released (R3-B).
    this.releasePrepared();
    this.store.leave();
  }

  /** The non-asset actions authorize at the connected customer's district scope (design 2.1). */
  private authorized(action: Exclude<Action, AssetAction>): boolean {
    const customerId = this.sync()?.customerId;
    return (
      !!customerId && this.auth.can(action, { kind: 'district', customerId })
    );
  }

  /** One asset action reads its coverage for the connected customer (S2-F2). */
  private coveredHere(action: AssetAction): boolean {
    return !!this.sync()?.customerId && covered(this.auth, action);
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
   * A pending subtree landing releases the held grid once it ends. A newer landing owns
   * the gate, so an answer of an older landing never releases it.
   */
  private settleLanding(token: number, gated: boolean): void {
    if (gated && token === this.landingToken) this.landingPending.set(false);
  }

  /**
   * A count link of Fleet Status lands here (design section 8.4). The filters parse, a subtree
   * expands through the count answer, and the chips become the result. The parameter then leaves
   * the URL. A link that does not parse, or an answer that cannot honor the subtree, keeps the
   * chips and shows its line.
   */
  private landDrillThrough(value: string | null): void {
    if (value === null) {
      // Parameter removal ends a pending landing. Its answer must not replace later chips.
      this.landingToken += 1;
      this.landingPending.set(false);
      this.landedFilters = null;
      this.landingError.set(false);
      return;
    }
    // The subscription repeats for the same parameter. One landing owns it.
    if (value === this.landedFilters) return;
    this.landedFilters = value;
    this.landingToken += 1;
    // A new landing decides the gate again: a subtree link sets it before its count read.
    this.landingPending.set(false);
    this.landingError.set(false);
    void this.applyDrillThrough(value, this.landingToken, this.principal());
  }

  /**
   * The answer of a pending subtree link. Only a `within` entry needs it, so the other links
   * land without that read. A failed read, a failed parse, or an answer without an OU tree
   * keeps the chips and the parameter.
   */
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
    const entries = userDrillThroughSchema.safeParse(body);
    if (!entries.success) {
      if (this.ownsLanding(token, principal)) this.landingError.set(true);
      return;
    }
    // Only a subtree link needs the count answer. Other links land without that read.
    const subtree = entries.data.some(
      (entry) => entry.field === 'orgUnitPath' && entry.operator === 'within',
    );
    // A fresh grid must not query the old chips while the subtree expands. A grid that
    // already loaded keeps its rows and refreshes once the new chips land.
    const gated = subtree && !this.gridStarted;
    if (gated && this.ownsLanding(token, principal))
      this.landingPending.set(true);
    let orgUnits: UserFleetStatus['orgUnits'] = null;
    if (subtree) {
      const answer = await this.readUserFleetStatus();
      this.settleLanding(token, gated);
      if (!this.ownsLanding(token, principal)) return;
      orgUnits = answer?.orgUnits ?? null;
      if (!orgUnits) {
        // No answer, or an answer without an OU tree, keeps the chips and the parameter.
        this.landingError.set(true);
        return;
      }
    }
    if (!this.ownsLanding(token, principal)) return;
    const predicates = expandUserDrillThrough(entries.data, orgUnits);
    if (!predicates) {
      this.landingError.set(true);
      return;
    }
    this.store.setPredicates(predicates);
    // The landing parameter is spent. A later chip edit stays.
    this.dropFilters(value);
  }

  /**
   * The count answer that a `within` landing expands. This page reads
   * `GET /api/users/fleet-status` once, as design section 8.4, step 2 allows.
   */
  private async readUserFleetStatus(): Promise<UserFleetStatus | null> {
    try {
      const response = await this.auth.request('/api/users/fleet-status');
      if (!response?.ok) return null;
      return userFleetStatusSchema.parse(await response.json());
    } catch {
      return null;
    }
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

  /** Read the status and the categories again after a failed read (R11). */
  protected retry(): void {
    void this.store.init();
  }

  /** One filter per field. A chip for a filtered field replaces that filter. */
  protected apply(predicate: UserPredicate): void {
    const index = this.editingIndex();
    const current = this.store.predicates();
    const at =
      index !== null && index < current.length
        ? index
        : current.findIndex(
            (item) => predicateFieldKey(item) === predicateFieldKey(predicate),
          );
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
    // A column filter that matches no row has no chip. The grid clears it too (R6).
    this.store.clearFilters();
  }

  /** After a chip edit closes, focus returns to that chip (GRID-04, UI-09). */
  protected editorClosed(): void {
    const index = this.editingIndex();
    this.editingIndex.set(null);
    if (index === null) return;
    afterNextRender(() => this.chips()[index]?.nativeElement.focus(), {
      injector: this.injector,
    });
  }

  /** The page ended, or another person took this tab over after this call. */
  private leaving(): () => boolean {
    const takenOver = this.accountConfirmations.takeover();
    return () => this.destroyed || takenOver();
  }

  /** Wait for one answer of a save. The person can start no second save meanwhile. */
  private async whileSaving<T>(request: Promise<T>): Promise<T> {
    const person = this.accountConfirmations.person();
    this.savers.update((savers) => [...savers, person]);
    const answer = await request;
    this.savers.update((savers) => savers.filter((saver) => saver !== person));
    return answer;
  }

  /** Save changes. One pending change confirms at once, as the details card does. */
  protected saveChanges(): void {
    // The session changes before the screen does. That click belongs to the earlier person.
    if (this.accountConfirmations.person() !== this.shownTo) return;
    if (!this.editable() || this.saving()) return;
    // The open editor's input is part of the draft, so Save changes keeps a typed value.
    this.grid()?.endEdit();
    this.draft.commitLive();
    // A save of this tab that has not settled yet owns the next answer. Resume it
    // instead of preparing a second preview (R1-B).
    const pending = this.gridConfirmation();
    if (pending) {
      this.recoverSave(pending);
      return;
    }
    if (this.draft.blocked() || this.draft.counts().changes === 0) return;
    void this.runSave();
  }

  /** Prepare one edit-list preview, then confirm it in one step or open the dialog. */
  private async runSave(): Promise<void> {
    const edits = this.draft.edits();
    if (!edits.length) return;
    const left = this.leaving();
    // This save replaces any prepared preview that no confirmation owns (R3-B).
    this.releasePrepared();
    this.draft.clearRefusal();
    const answer = await this.whileSaving(this.editFlow.prepare(edits, 'grid'));
    if (left()) return;
    if (!answer.ok) {
      this.draft.refuse(answer.message);
      return;
    }
    const preview = answer.value;
    // The frozen edit list travels with the preview, so recovery compares against this
    // list and the one-step decision counts what Save actually sent (R2-B, R2-E).
    // The preview and the frozen edits stay with this save through the row wait: another
    // person's save cannot replace them.
    // One pending change confirms at once when the preview reads one eligible row
    // (owner direction, 2026-10-23, design K26). A conflict, excluded, or unchanged
    // answer still reads its frozen row first (S2-F2).
    if (edits.length === 1 && isSinglePreview(preview)) {
      this.confirmations.retainEdits(preview.previewId, edits);
      await this.confirmPrepared(preview, edits);
      return;
    }
    // A failed target read keeps the draft and names the answer (R1-J). The grid never
    // claims a conflict that it did not read. The busy flag blocks a second Save.
    const targets = await this.whileSaving(
      this.editFlow.readTargets(preview.previewId, 'grid'),
    );
    if (left()) return;
    if (!targets.ok) {
      // The dead preview is released, and the draft bar shows text 2 (S2-F2).
      if (targets.reason === 'scope-changed')
        this.confirmations.resolve(preview.previewId);
      this.draft.refuse(targets.message);
      // The preview is abandoned before a confirmation owns it (R3-B).
      this.releasePrepared(preview);
      return;
    }
    // The frozen rows mark a conflict cell and drop an unchanged row (B section 8.4).
    const unchanged = this.draft.applyPreview(targets.value, edits);
    // An unchanged row holds the preview's current value, so read the on-screen row.
    if (unchanged.length) void this.store.refreshHeldRows(unchanged);
    // Only the edits whose frozen row is eligible confirm and settle (S2-F2).
    const eligibleEdits = this.eligibleEditsOf(edits, targets.value, preview);
    // A single edit whose preview holds no excluded user follows its row answer: a
    // conflict blocks Save and an unchanged row leaves the draft. No dialog will consume
    // the preview, so its frozen list has no owner (R3-B).
    if (edits.length === 1 && preview.excluded === 0) {
      this.releasePrepared(preview);
      return;
    }
    // Two or more changes, or one excluded change, open the Set attributes dialog at
    // Review (design K26, S2-F2). The dialog shows a conflict or excluded row, and the
    // grid's Save stays disabled afterwards (R1-C).
    if (preview.eligible > 0 || preview.conflicts > 0 || preview.excluded > 0) {
      this.confirmations.retainEdits(preview.previewId, eligibleEdits);
      // The review opens with the preview and the frozen edits of this save only.
      this.prepared.set(preview);
      this.reviewOpen.set(true);
    } else {
      // An unchanged-only preview opens no dialog, so its list has no owner (R3-B).
      this.releasePrepared(preview);
    }
  }

  /**
   * The submitted edits whose frozen row is eligible, and so can confirm and settle. An
   * edit with no target row is outside the read access, deleted, or unknown: the preview
   * counts it in `excluded` and holds no row for it (rule M2), so it stays in the draft.
   */
  private eligibleEditsOf(
    edits: readonly UserAttributeEdit[],
    targets: readonly UserAttributeTarget[],
    preview: UserAttributePreview,
  ): UserAttributeEdit[] {
    if (preview.eligible === 0) return [];
    const eligible = new Set(
      targets
        .filter((target) => target.disposition === 'eligible')
        .map((target) => draftKey(target)),
    );
    return edits.filter((edit) => eligible.has(draftKey(edit)));
  }

  /** Confirm one prepared preview and hand its receipt to the page. */
  private async confirmPrepared(
    preview: UserAttributePreview,
    edits: readonly UserAttributeEdit[],
    names: readonly string[] = this.attributeNamesOf(edits),
  ): Promise<void> {
    if (this.saving()) return;
    const left = this.leaving();
    this.draft.clearRefusal();
    // An earlier send may still own an unknown acceptance. A later definite refusal must
    // not release that identity, or the person could prepare a second job (R2-D).
    const unresolved = this.confirmations.isPending(preview.previewId);
    // Record the frozen identity before the first send (R1-B). The returned owner binds
    // the late answer to the person who submitted it.
    const submittedBy = this.confirmations.begin(
      this.gridScope,
      preview,
      names,
    );
    const answer = await this.whileSaving(
      this.editFlow.confirm(preview.previewId, preview.manifestDigest, 'grid'),
    );
    if (!answer.ok) {
      // Record the answer in the retained owner before any component-local guard. A page
      // that navigated away cannot strand the save at `confirming` (R2-A).
      if (answer.uncertain || unresolved) {
        // The answer may have created the job. Keep the preview and its digest, so the
        // next Save replays this confirmation instead of preparing another (R1-B, R2-D).
        // A repeated confirm that answers scope-changed shows the built sentence (S2-F2).
        const message =
          answer.reason === 'scope-changed'
            ? ATTRIBUTE_PERMISSION_CHANGED_TEXT
            : answer.message;
        this.confirmations.uncertain(
          submittedBy,
          this.gridScope,
          preview,
          names,
          message,
        );
        if (left()) return;
        this.draft.refuse(message);
        return;
      }
      const released = this.confirmations.refuse(
        submittedBy,
        this.gridScope,
        preview,
        names,
        answer.message,
      );
      if (left()) return;
      if (released) this.confirmations.resolve(preview.previewId);
      // A first confirm that answers scope-changed releases its dead preview and shows
      // text 2 in the draft bar (S2-F2).
      if (answer.reason === 'scope-changed') this.releasePrepared(preview);
      this.draft.refuse(answer.message);
      return;
    }
    this.confirmations.accept(
      submittedBy,
      this.gridScope,
      preview,
      names,
      answer.value.displayId,
    );
    if (left()) return;
    this.acceptSubmitted(answer.value.displayId, edits);
  }

  /** Bring the page in line with a confirmation that outlived its editor (R1-B). */
  private applyConfirmation(entry: PendingAttributeConfirmation): void {
    // The draft left its entries at acceptance. A reopened page applies that same
    // acceptance from the frozen list, then observes the owned job (R2-A, R2-B). A person
    // who returns needs that observation again, also for a phase that this page applied.
    if (entry.phase === 'accepted' && entry.displayId)
      this.acceptSubmitted(entry.displayId, entry.edits);
    const key = `${entry.preview.previewId}:${entry.phase}:${entry.displayId ?? ''}`;
    if (key === this.handledConfirmation) return;
    this.handledConfirmation = key;
    if (entry.phase === 'refused') {
      this.draft.refuse(entry.message);
      this.confirmations.resolve(entry.preview.previewId);
      return;
    }
    if (entry.phase === 'confirming') return;
    // An uncertain answer may have created the job. Keep the preview and its digest;
    // the person's next Save replays it, and the bar names the answer (R1-B).
    if (entry.phase === 'uncertain' || entry.edits.length > 1)
      this.prepared.set(entry.preview);
    if (entry.edits.length > 1) this.reviewOpen.set(true);
  }

  /** Retry or resume the save that this tab already sent. */
  private recoverSave(entry: PendingAttributeConfirmation): void {
    if (entry.phase === 'refused') {
      this.confirmations.resolve(entry.preview.previewId);
      void this.runSave();
      return;
    }
    // A confirmation that is still in flight has its own answer owner. After a reload no
    // request of this page is in flight, so the next Save replays its frozen preview (K26).
    if (entry.phase === 'confirming') {
      if (!this.confirmations.restored(entry.userId)) return;
      this.prepared.set(entry.preview);
      if (entry.edits.length <= 1)
        void this.confirmPrepared(
          entry.preview,
          entry.edits,
          entry.attributeNames,
        );
      else this.reviewOpen.set(true);
      return;
    }
    if (entry.phase === 'uncertain') {
      this.prepared.set(entry.preview);
      // The frozen list decides the one-step path, not a later draft count (R2-E).
      if (entry.edits.length <= 1)
        void this.confirmPrepared(
          entry.preview,
          entry.edits,
          entry.attributeNames,
        );
      else this.reviewOpen.set(true);
      return;
    }
    if (entry.displayId) this.acceptSubmitted(entry.displayId, entry.edits);
  }

  /**
   * The dialog's grid save answered 409 scope-changed without a kept confirmation. The
   * dialog closed; the draft stays and its bar shows text 2 (S2-F2).
   */
  protected reviewScopeChanged(message: string): void {
    this.draft.refuse(message);
    const preview = this.prepared();
    if (preview) this.confirmations.resolve(preview.previewId);
  }

  /**
   * The dialog started the job. The entries leave the draft, and the cells keep the saved
   * values until their owning job and their rows answer (design K26).
   */
  protected reviewAccepted(displayId: string): void {
    if (this.reviewOpen()) {
      const entry = this.gridConfirmation();
      if (entry?.displayId === displayId) {
        this.acceptSubmitted(displayId, entry.edits);
      }
      return;
    }
    // A save from the toolbar's Set attributes setup. The grid shows the written rows
    // after the dialog closes, through one read of the held rows (R1-C).
    this.followJob(displayId);
  }

  /** A job of Bulk Actions reads the rows on screen again when it ends. The selection stays. */
  protected followJob(displayId: string | null): void {
    void this.observeReceipt(displayId, [], 'selection');
  }

  private acceptSubmitted(
    displayId: string,
    edits: readonly UserAttributeEdit[],
  ): void {
    // Applying an acceptance is once per receipt, and observation is restartable. A reader
    // that exhausted its polling window leaves the accepted receipt in place, so the next
    // Save resumes the same job instead of preparing another one (R3-A). A later draft
    // stays because acceptance drops only the frozen values (R2-B).
    if (this.acceptedJob !== displayId) {
      this.acceptedJob = displayId;
      this.draft.accept(edits, displayId);
    }
    void this.observeReceipt(displayId, edits, 'draft');
  }

  /**
   * Follow one accepted receipt to its terminal answer. A completed job keeps the
   * submitted value until an authoritative row lands, and a failed or unknown job returns
   * the cell to its row at once. The final read covers a feed publication that the grid
   * missed, and it never reloads the grid (R1-C). The page follows the job for the person who
   * confirmed it, and for no other person of this tab.
   */
  private async observeReceipt(
    displayId: string | null,
    edits: readonly UserAttributeEdit[],
    source: 'draft' | 'selection',
  ): Promise<void> {
    if (!displayId || this.observing.has(displayId)) return;
    const left = this.leaving();
    this.observing.add(displayId);
    const answer = await this.editFlow.waitForJob(
      displayId,
      USER_JOB_FOLLOW_READS,
      1000,
      left,
      'grid',
    );
    this.observing.delete(displayId);
    if (left()) return;
    // A job that still runs keeps its receipt. The next Save or the next page resumes it.
    if (!answer.ok) return;
    this.confirmations.resolveReceipt(displayId);
    this.accountConfirmations.settle(displayId);
    if (source === 'selection') {
      await this.store.refreshHeldRowsOnScreen();
      return;
    }
    this.draft.settleJob(displayId, attributeJobOutcome(answer.value.status));
    if (edits.length) await this.store.refreshHeldRows(this.userIdsOf(edits));
    else await this.store.refreshHeldRowsOnScreen();
  }

  /** The rule labels of one save, for the retained confirmation. */
  private attributeNamesOf(edits: readonly UserAttributeEdit[]): string[] {
    const labels = new Map(
      this.draft
        .entries()
        .map((entry) => [entry.attribute, entry.label] as const),
    );
    return [
      ...new Set(
        edits.map((edit) => labels.get(edit.attribute) ?? edit.attribute),
      ),
    ];
  }

  private userIdsOf(edits: readonly UserAttributeEdit[]): string[] {
    return [...new Set(edits.map((edit) => edit.userId))];
  }

  /**
   * Release the frozen edit list of a prepared preview that no confirmation owns (R3-B).
   * A save that is confirming, uncertain, or accepted keeps its list inside its entry, so
   * this never truncates a recovery.
   */
  private releasePrepared(
    preview: UserAttributePreview | null = this.prepared(),
  ): void {
    if (!preview) return;
    if (this.confirmations.isPending(preview.previewId)) return;
    this.confirmations.discardEdits(preview.previewId);
    if (this.prepared()?.previewId === preview.previewId)
      this.prepared.set(null);
  }

  /** The dialog closed. Focus returns to Save changes (UI-09). */
  protected closeReview(): void {
    this.reviewOpen.set(false);
    // The review and Set attributes are one dialog, so its end closes both.
    this.bulkOpen.set(false);
    // A preview stays while its confirmation needs recovery. Only a refused or settled
    // answer releases the caller's prepared preview (R1-B). A preview that never reached a
    // confirmation is abandoned here, so its frozen list is released (R3-B).
    const pending = this.gridConfirmation();
    if (!pending || pending.phase === 'refused') this.releasePrepared();
    this.returnFocus(this.saveButton);
  }

  /**
   * Focus returns to the control that opened a dialog. After a save, or after a change of the
   * person or of the access, that control can be gone or disabled. The page heading then takes
   * the focus (UI-09).
   */
  private returnFocus(
    opener: () => ElementRef<HTMLButtonElement> | undefined,
  ): void {
    afterNextRender(
      () => {
        const button = opener()?.nativeElement;
        const target =
          button && !button.disabled ? button : this.heading().nativeElement;
        target.focus();
      },
      { injector: this.injector },
    );
  }

  /** Show pending changes draws the draft's users instead of the current query. */
  protected togglePendingView(): void {
    if (this.pendingView()) {
      this.pendingView.set(false);
      return;
    }
    if (!this.draft.counts().changes) return;
    this.grid()?.endEdit();
    this.pendingState.set('loading');
    this.pendingView.set(true);
  }

  /** Read the pending view again after a failed read (UI-08). */
  protected retryPending(): void {
    this.pendingRevision.update((value) => value + 1);
  }

  /** Revert all changes: every entry leaves the draft and the bar closes. */
  protected revertAll(): void {
    this.grid()?.endEdit();
    this.draft.revertAll();
    this.pendingView.set(false);
  }

  /** A ?job= link opens the export dialog for this person's user export (S5-F2). */
  private landExportJob(job: string | null): void {
    if (job === null) {
      if (this.openedJob !== null) {
        this.openedJob = null;
        // Back or a bare link ends a valid or a pending job landing (S5-F2 F5).
        this.userExport.abandonLanding();
      }
      return;
    }
    if (job === this.openedJob) return;
    this.openedJob = job;
    this.userExport.openLanding(job);
  }

  /** The disabled reason of one user export entry, or null when it has none. */
  protected exportNote(entry: 'export' | 'report'): string | null {
    return this.exportNotes()[entry]?.text || null;
  }

  protected exportNoteId(entry: 'export' | 'report'): string | null {
    return this.exportNote(entry) ? `bulk-${entry}-reason` : null;
  }

  /** The visible grid columns in grid order for a report request (S5-F2). */
  private reportColumns() {
    return this.grid()?.reportColumns() ?? [];
  }

  /** Export opens the user edit export, or returns to its retained job. */
  protected openExport(): void {
    if (
      this.exportDisabled().export ||
      this.store.offline() ||
      this.selectedCount() === 0
    )
      return;
    this.userExport.openExport(this.selectedCount(), this.reportColumns());
  }

  /** Import opens the user import setup. It needs no grid selection (S5-F3). */
  protected openImport(): void {
    if (this.importDisabled()) return;
    this.userExport.openImport();
  }

  /** Reports opens the report setup with the visible grid columns. */
  protected openReport(): void {
    if (
      this.exportDisabled().report ||
      this.store.offline() ||
      this.selectedCount() === 0
    )
      return;
    this.userExport.openReport(this.selectedCount(), this.reportColumns());
  }

  /** The export dialog closed. Focus returns to Bulk Actions or the heading. */
  protected exportClosed(): void {
    const job = this.openedJob;
    const valid = job !== null && this.userExport.validLanding() === job;
    this.userExport.clearLanding();
    if (valid) this.dropJob(job);
    this.openedJob = null;
    this.returnFocus(this.bulkButton);
  }

  /** Open the Set attributes dialog for the selection of this tab (state 08). */
  protected openSetAttributes(): void {
    if (!this.canBulkAct() || this.selectedCount() === 0) return;
    this.bulkOpen.set(true);
  }

  /** Open the dialog of one account action for the selection of this tab (S4 state 01). */
  protected openAccountAction(action: AccountBulkAction): void {
    if (!this.canBulkAct() || this.selectedCount() === 0) return;
    this.accountAction.set(action);
  }

  /** The dialog closed. Focus returns to the Bulk Actions control. */
  protected closeBulk(): void {
    this.bulkOpen.set(false);
    this.accountAction.set(null);
    this.returnFocus(this.bulkButton);
  }

  /** GRID-03: the details control records the row, then opens that user (A section 4). */
  protected openDetails(event: {
    row: UserRow;
    index: number;
    scrollTop: number | null;
  }): void {
    this.recordRow(event);
    void this.router.navigate(['/users', event.row.userId]);
  }

  /**
   * The row that opened the details stays the return anchor. Next user moves only the
   * cursor, so Back to users returns to this row, its page, and its scroll position
   * (A section 4, R3).
   */
  protected recordRow(event: {
    row: UserRow;
    index: number;
    scrollTop: number | null;
  }): void {
    const { index } = event;
    const { userId } = event.row;
    this.store.position.set({ index, userId, scrollTop: event.scrollTop });
    this.store.cursor.set({ index, userId });
  }
}

/** Whether one preview reads one eligible row, so one change confirms at once. */
function isSinglePreview(preview: UserAttributePreview): boolean {
  return (
    preview.attributeChanges === 1 &&
    preview.eligible === 1 &&
    preview.conflicts === 0 &&
    preview.unchanged === 0 &&
    preview.excluded === 0
  );
}
