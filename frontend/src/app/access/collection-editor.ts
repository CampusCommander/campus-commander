import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { CdkTrapFocus } from '@angular/cdk/a11y';
import { MatButtonModule } from '@angular/material/button';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import {
  AccessStore,
  type AccessCollectionDetail,
  type AccessWriteFailure,
} from './access.store';
import { AccessHelp } from './access-help';
import { CollectionTree, type CollectionEntryDraft } from './collection-tree';
import {
  ACCESS_UNAVAILABLE_TEXT,
  CANCEL_LABEL,
  CLOSE_LABEL,
  COLLECTIONS_HELP,
  COLLECTIONS_HELP_LABEL,
  COLLECTION_LIMIT_TEXT,
  COLLECTION_NAME_LABEL,
  COLLECTION_REFUSAL_TEXTS,
  COLUMN_INCLUDE_DESCENDANTS,
  COLUMN_ORG_UNIT,
  COLUMN_REMOVE,
  CREATE_COLLECTION_LABEL,
  DELETE_COLLECTION_LABEL,
  EDIT_COLLECTION_TITLE,
  IN_THIS_COLLECTION_LABEL,
  MISSING_ORG_UNIT_TEXT,
  SAVE_COLLECTION_LABEL,
  collectionEntryCount,
  collectionUseLine,
} from './access-messages';

/** One row of the entries table. */
interface EntryRow extends CollectionEntryDraft {
  readonly path: string;
  readonly missing: boolean;
}

/** The revision and values that opened the editor. A later read never replaces them (U7). */
interface OpenedCollection {
  readonly collectionId: string;
  readonly name: string;
  readonly entries: readonly CollectionEntryDraft[];
  readonly revision: number;
}

/**
 * The collection editor of states 04 and 09, with the refresh head of states 13 to 15
 * (S1-F2 Scope items 4 to 7). The wide dialog holds the name field, the OrgUnit tree, and the
 * entries table. A save sends the opened revision and every entry in table order.
 */
@Component({
  selector: 'app-access-collection-editor',
  imports: [
    CdkTrapFocus,
    MatButtonModule,
    MatCheckboxModule,
    MatFormFieldModule,
    MatInputModule,
    AccessHelp,
    CollectionTree,
  ],
  templateUrl: './collection-editor.html',
  styleUrls: [
    '../devices/device-dialog.css',
    './access-dialog.css',
    './collection-editor.css',
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AccessCollectionEditor {
  private readonly store = inject(AccessStore);
  private readonly destroyRef = inject(DestroyRef);

  readonly mode = input.required<'create' | 'edit'>();
  readonly collectionId = input<string | null>(null);
  /** The row name, for the subtitle before the collection read answers. */
  readonly collectionName = input('');
  readonly assignmentCount = input(0);
  readonly closed = output<void>();
  readonly saved = output<AccessCollectionDetail>();
  readonly deleted = output<void>();

  protected readonly helpOpen = signal(false);
  protected readonly name = signal('');
  protected readonly entries = signal<readonly CollectionEntryDraft[]>([]);
  protected readonly busy = signal(false);
  protected readonly refreshing = signal(false);
  private readonly refreshFailed = signal(false);
  private readonly serverNameError = signal('');
  private readonly actionError = signal('');
  private readonly useCount = signal(0);
  /** The collection whose detail filled the editor, so a late answer cannot reset typing. */
  private readonly initializedFor = signal<string | null>(null);
  /** The opened baseline and revision frozen at the first detail answer (U7). */
  private readonly opened = signal<OpenedCollection | null>(null);
  /** A later read of the same collection holds another revision, so this draft cannot save. */
  private readonly stale = signal(false);
  private alive = true;

  protected readonly CREATE_COLLECTION_LABEL = CREATE_COLLECTION_LABEL;
  protected readonly EDIT_COLLECTION_TITLE = EDIT_COLLECTION_TITLE;
  protected readonly COLLECTION_NAME_LABEL = COLLECTION_NAME_LABEL;
  protected readonly IN_THIS_COLLECTION_LABEL = IN_THIS_COLLECTION_LABEL;
  protected readonly COLUMN_ORG_UNIT = COLUMN_ORG_UNIT;
  protected readonly COLUMN_INCLUDE_DESCENDANTS = COLUMN_INCLUDE_DESCENDANTS;
  protected readonly COLUMN_REMOVE = COLUMN_REMOVE;
  protected readonly MISSING_ORG_UNIT_TEXT = MISSING_ORG_UNIT_TEXT;
  protected readonly DELETE_COLLECTION_LABEL = DELETE_COLLECTION_LABEL;
  protected readonly SAVE_COLLECTION_LABEL = SAVE_COLLECTION_LABEL;
  protected readonly CANCEL_LABEL = CANCEL_LABEL;
  protected readonly CLOSE_LABEL = CLOSE_LABEL;
  protected readonly COLLECTIONS_HELP_LABEL = COLLECTIONS_HELP_LABEL;
  protected readonly COLLECTIONS_HELP = COLLECTIONS_HELP;
  protected readonly ACCESS_UNAVAILABLE_TEXT = ACCESS_UNAVAILABLE_TEXT;

  protected readonly detail = computed(() => {
    const detail = this.store.collectionDetail();
    return detail && detail.collectionId === this.collectionId()
      ? detail
      : null;
  });
  protected readonly units = computed(() => this.store.orgUnits()?.units ?? []);
  private readonly hierarchy = computed(
    () => this.store.orgUnits()?.hierarchy ?? null,
  );
  protected readonly readTime = computed(
    () => this.hierarchy()?.refreshedAt ?? null,
  );
  /** The band of state 15, from a failed refresh or a stored `hierarchy.failure` (E8). */
  protected readonly failed = computed(() => {
    const hierarchy = this.hierarchy();
    return (
      this.refreshFailed() || (hierarchy !== null && hierarchy.failure !== null)
    );
  });
  protected readonly title = computed(() =>
    this.mode() === 'create' ? CREATE_COLLECTION_LABEL : EDIT_COLLECTION_TITLE,
  );
  protected readonly subtitle = computed(() =>
    this.mode() === 'create'
      ? ''
      : (this.detail()?.name ?? this.collectionName()),
  );

  /**
   * The entries table in detail order, with a new entry at the end (Scope item 6). An entry
   * whose unit is absent from the current `units` is missing (U12).
   */
  protected readonly entryRows = computed<readonly EntryRow[]>(() => {
    const units = new Map(
      this.units().map((unit) => [unit.orgUnitId, unit] as const),
    );
    const known = this.store.orgUnits() !== null;
    const detail = new Map(
      (this.detail()?.entries ?? []).map((entry) => [entry.orgUnitId, entry]),
    );
    return this.entries().map((entry) => {
      const unit = units.get(entry.orgUnitId);
      const stored = detail.get(entry.orgUnitId);
      const missing = known && !unit;
      const path = missing
        ? (stored?.lastKnownPath ?? stored?.orgUnitPath ?? entry.orgUnitId)
        : (unit?.orgUnitPath ??
          stored?.orgUnitPath ??
          stored?.lastKnownPath ??
          entry.orgUnitId);
      return { ...entry, path, missing };
    });
  });
  protected readonly entryCount = computed(() =>
    collectionEntryCount(this.entries().length),
  );

  protected readonly nameError = computed(() => this.serverNameError());
  /** The opened collection read failed before it filled the editor (Scope item 9). */
  protected readonly detailFailed = computed(
    () =>
      this.mode() === 'edit' && !this.detail() && this.store.collectionFailed(),
  );
  /**
   * An editor read failed: the collection detail or the Google OrgUnits read. The editor keeps
   * its inputs and shows the generic text; Save stays disabled (Scope item 4, R3). A refused
   * manual refresh is separate, because it keeps the last usable tree.
   */
  protected readonly readFailed = computed(
    () => this.detailFailed() || this.store.orgUnitsFailed(),
  );
  protected readonly stateText = computed(() => {
    const error = this.actionError();
    if (error) return error;
    if (this.readFailed()) return ACCESS_UNAVAILABLE_TEXT;
    if (this.mode() === 'create') return '';
    return collectionUseLine(this.useCount());
  });
  protected readonly stateError = computed(
    () => !!this.actionError() || this.readFailed(),
  );
  protected readonly saveDisabled = computed(
    () =>
      this.busy() ||
      this.stale() ||
      this.readFailed() ||
      !this.name().trim() ||
      !this.entries().length ||
      (this.mode() === 'edit' && !this.detail()) ||
      !this.changed(),
  );
  /** Delete stays disabled while an access assignment uses the collection (B19). */
  protected readonly deleteDisabled = computed(
    () =>
      this.busy() ||
      this.stale() ||
      this.mode() === 'create' ||
      !this.detail() ||
      this.useCount() > 0,
  );

  constructor() {
    this.useCount.set(this.assignmentCount());
    this.destroyRef.onDestroy(() => {
      this.alive = false;
    });
    effect(() => {
      const detail = this.detail();
      if (this.mode() === 'create') {
        if (this.initializedFor() === 'create') return;
        this.initializedFor.set('create');
        this.opened.set(null);
        this.useCount.set(0);
        return;
      }
      if (!detail) return;
      if (this.initializedFor() === detail.collectionId) {
        const opened = this.opened();
        // A later read that holds another revision invalidates this draft. The editor keeps
        // its inputs and never sends the replacement revision (U7).
        if (opened && detail.revision !== opened.revision) {
          this.stale.set(true);
          this.actionError.set(COLLECTION_REFUSAL_TEXTS['revision-changed']);
        }
        return;
      }
      this.initializedFor.set(detail.collectionId);
      const entries = detail.entries.map((entry) => ({
        orgUnitId: entry.orgUnitId,
        includeDescendants: entry.includeDescendants,
      }));
      this.opened.set({
        collectionId: detail.collectionId,
        name: detail.name,
        entries,
        revision: detail.revision,
      });
      this.name.set(detail.name);
      this.entries.set(entries);
      this.useCount.set(this.assignmentCount());
    });
  }

  protected setName(event: Event): void {
    this.name.set((event.target as HTMLInputElement).value);
    this.actionError.set('');
    if (this.serverNameError()) this.serverNameError.set('');
  }

  /** A tree check appends an entry with Include descendants off; a clear removes it (U6). */
  protected toggleUnit(event: { orgUnitId: string; checked: boolean }): void {
    const entries = [...this.entries()];
    const index = entries.findIndex(
      (entry) => entry.orgUnitId === event.orgUnitId,
    );
    if (event.checked) {
      if (index < 0)
        entries.push({
          orgUnitId: event.orgUnitId,
          includeDescendants: false,
        });
    } else if (index >= 0) {
      entries.splice(index, 1);
    }
    this.entries.set(entries);
    this.actionError.set('');
  }

  protected setInclude(orgUnitId: string, includeDescendants: boolean): void {
    this.entries.set(
      this.entries().map((entry) =>
        entry.orgUnitId === orgUnitId
          ? { ...entry, includeDescendants }
          : entry,
      ),
    );
    this.actionError.set('');
  }

  protected remove(orgUnitId: string): void {
    this.entries.set(
      this.entries().filter((entry) => entry.orgUnitId !== orgUnitId),
    );
    this.actionError.set('');
  }

  /** One refresh per click. The tree keeps its last read on a failure (U10, U13). */
  protected async refreshOrgUnits(): Promise<void> {
    if (this.refreshing()) return;
    this.refreshing.set(true);
    const result = await this.store.refreshOrgUnits();
    if (!this.alive) return;
    this.refreshing.set(false);
    // A fenced answer of an older session or a closed editor publishes nothing (U16).
    if (!result) return;
    // A denied or unavailable answer keeps the last read and shows the band (Scope item 7).
    this.refreshFailed.set(!result.ok || result.value.state !== 'granted');
  }

  /**
   * Close, Cancel, Escape, and the scrim close the editor while a write runs (Scope item 4,
   * R8). A late write answer never reaches the closed editor.
   */
  protected dismiss(): void {
    this.alive = false;
    this.closed.emit();
  }

  protected keydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    this.dismiss();
  }

  /** Save collection sends one request with the opened revision (U7, U10). */
  protected async save(): Promise<void> {
    if (this.saveDisabled()) return;
    const opened = this.opened();
    const entries = this.entries().map((entry) => ({
      orgUnitId: entry.orgUnitId,
      includeDescendants: entry.includeDescendants,
    }));
    const body = { name: this.name().trim(), entries };
    this.busy.set(true);
    this.actionError.set('');
    this.serverNameError.set('');
    const result =
      this.mode() === 'create'
        ? await this.store.createCollection(body)
        : opened
          ? await this.store.saveCollection(opened.collectionId, {
              expectedRevision: opened.revision,
              ...body,
            })
          : null;
    if (!this.alive) return;
    this.busy.set(false);
    if (!result) return;
    if (!result.ok) {
      this.showRefusal(result);
      return;
    }
    this.saved.emit(result.value);
  }

  /** Delete collection sends one request with the opened revision (U9, U10). */
  protected async deleteCollection(): Promise<void> {
    if (this.deleteDisabled()) return;
    const opened = this.opened();
    if (!opened) return;
    this.busy.set(true);
    this.actionError.set('');
    this.serverNameError.set('');
    const result = await this.store.deleteCollection(
      opened.collectionId,
      opened.revision,
    );
    if (!this.alive) return;
    this.busy.set(false);
    // A fenced answer of an older session publishes nothing (R1).
    if (!result) return;
    if (!result.ok) {
      this.showRefusal(result);
      return;
    }
    this.deleted.emit();
  }

  /** Each refusal shows its text in its place, and the inputs stay (U11). */
  private showRefusal(failure: AccessWriteFailure): void {
    if (failure.reason === 'name-invalid' || failure.reason === 'name-taken') {
      this.serverNameError.set(COLLECTION_REFUSAL_TEXTS[failure.reason]);
      return;
    }
    if (failure.reason === 'in-use') {
      this.useCount.set(failure.assignmentCount ?? this.useCount());
      this.actionError.set('');
      return;
    }
    if (failure.reason === 'limit-reached') {
      this.actionError.set(COLLECTION_LIMIT_TEXT);
      return;
    }
    if (failure.reason === 'forbidden') {
      this.actionError.set(COLLECTION_REFUSAL_TEXTS.forbidden);
      return;
    }
    if (failure.reason === 'not-found') {
      this.actionError.set(COLLECTION_REFUSAL_TEXTS['not-found']);
      return;
    }
    this.actionError.set(
      COLLECTION_REFUSAL_TEXTS[
        failure.reason as keyof typeof COLLECTION_REFUSAL_TEXTS
      ] ?? ACCESS_UNAVAILABLE_TEXT,
    );
  }

  /** U8: Save collection is enabled only after the name or an entry differs. */
  private changed(): boolean {
    const opened = this.opened();
    if (this.mode() === 'create' || !opened)
      return this.name().trim().length > 0 || this.entries().length > 0;
    if (this.name().trim() !== opened.name) return true;
    const entries = this.entries();
    if (entries.length !== opened.entries.length) return true;
    return entries.some(
      (entry, index) =>
        entry.orgUnitId !== opened.entries[index].orgUnitId ||
        entry.includeDescendants !== opened.entries[index].includeDescendants,
    );
  }
}
