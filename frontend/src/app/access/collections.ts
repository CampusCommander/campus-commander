import {
  ChangeDetectionStrategy,
  Component,
  Injector,
  OnInit,
  afterNextRender,
  computed,
  inject,
  signal,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { AuthStore } from '../auth.store';
import { AccessStore, type AccessCollectionListItem } from './access.store';
import { AccessHelp } from './access-help';
import {
  ACCESS_UNAVAILABLE_TEXT,
  COLLECTIONS_ERROR_TITLE,
  COLLECTIONS_HELP,
  COLLECTIONS_HELP_LABEL,
  COLLECTIONS_LOADING_TEXT,
  COLUMN_ACCESS_ASSIGNMENTS,
  COLUMN_ORG_UNIT_COLLECTION,
  COLUMN_ORG_UNITS,
  COLUMN_PATHS,
  CREATE_COLLECTION_LABEL,
  ORG_UNIT_COLLECTIONS_TITLE,
  SETTINGS_SUBTITLE,
  TABLE_COLLECTIONS,
  TRY_AGAIN_LABEL,
  openCollectionLabel,
} from './access-messages';
import { AccessCollectionEditor } from './collection-editor';

/**
 * The OrgUnit collections page of state 03 (S1-F2 Scope item 3). The table keeps the server
 * order, the paths join in answer order, and a custom collection opens the wide editor.
 */
@Component({
  selector: 'app-access-collections',
  imports: [AccessHelp, AccessCollectionEditor, MatButtonModule],
  templateUrl: './collections.html',
  styleUrl: './access.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AccessCollections implements OnInit {
  protected readonly store = inject(AccessStore);
  private readonly auth = inject(AuthStore);
  private readonly injector = inject(Injector);

  protected readonly ORG_UNIT_COLLECTIONS_TITLE = ORG_UNIT_COLLECTIONS_TITLE;
  protected readonly SETTINGS_SUBTITLE = SETTINGS_SUBTITLE;
  protected readonly COLLECTIONS_ERROR_TITLE = COLLECTIONS_ERROR_TITLE;
  protected readonly COLLECTIONS_LOADING_TEXT = COLLECTIONS_LOADING_TEXT;
  protected readonly COLLECTIONS_HELP_LABEL = COLLECTIONS_HELP_LABEL;
  protected readonly CREATE_COLLECTION_LABEL = CREATE_COLLECTION_LABEL;
  protected readonly TRY_AGAIN_LABEL = TRY_AGAIN_LABEL;
  protected readonly ACCESS_UNAVAILABLE_TEXT = ACCESS_UNAVAILABLE_TEXT;
  protected readonly COLUMN_ORG_UNIT_COLLECTION = COLUMN_ORG_UNIT_COLLECTION;
  protected readonly COLUMN_ORG_UNITS = COLUMN_ORG_UNITS;
  protected readonly COLUMN_PATHS = COLUMN_PATHS;
  protected readonly COLUMN_ACCESS_ASSIGNMENTS = COLUMN_ACCESS_ASSIGNMENTS;
  protected readonly TABLE_COLLECTIONS = TABLE_COLLECTIONS;
  protected readonly COLLECTIONS_HELP = COLLECTIONS_HELP;

  protected readonly helpOpen = signal(false);
  /** The open editor: a new collection, or one row of the table. */
  protected readonly editor = signal<{
    readonly mode: 'create' | 'edit';
    readonly row: AccessCollectionListItem | null;
  } | null>(null);
  private opener: HTMLElement | null = null;
  /** The collection that the open editor edits, so a save returns focus to its row (B1). */
  private editedCollectionId: string | null = null;

  protected readonly canManage = computed(() =>
    this.auth.can('platform-users:manage', { kind: 'platform' }),
  );
  protected readonly collections = computed(
    () => this.store.collections()?.items ?? [],
  );
  protected readonly loading = computed(
    () => !this.store.collections() && !this.store.collectionsFailed(),
  );
  /** A failed list read replaces the table, even when an older answer is held (Scope item 9). */
  protected readonly failed = computed(() => this.store.collectionsFailed());

  ngOnInit(): void {
    void this.store.loadCollections();
  }

  protected openCollectionLabel(name: string): string {
    return openCollectionLabel(name);
  }

  protected open(row: AccessCollectionListItem, event: Event): void {
    if (!this.canManage()) return;
    this.opener = event.currentTarget as HTMLElement | null;
    this.editedCollectionId = row.collectionId;
    // One editor lifetime: a held read of an earlier editor publishes nothing (R2).
    this.store.openCollectionEditor();
    this.editor.set({ mode: 'edit', row });
    void this.store.loadCollection(row.collectionId);
    void this.store.loadOrgUnits();
  }

  protected createCollection(event: Event): void {
    if (!this.canManage()) return;
    this.opener = event.currentTarget as HTMLElement | null;
    this.editedCollectionId = null;
    this.store.openCollectionEditor();
    this.editor.set({ mode: 'create', row: null });
    void this.store.loadOrgUnits();
  }

  protected closeEditor(): void {
    const opener = this.opener;
    this.opener = null;
    this.editedCollectionId = null;
    this.store.closeCollectionEditor();
    this.editor.set(null);
    this.returnFocus(opener);
  }

  /** A create, a save, or a delete reads the list again and shows no note (Scope item 3). */
  protected async changed(): Promise<void> {
    const opener = this.opener;
    const collectionId = this.editedCollectionId;
    this.opener = null;
    this.editedCollectionId = null;
    this.store.closeCollectionEditor();
    this.editor.set(null);
    await this.store.loadCollections();
    this.returnFocus(opener, collectionId);
  }

  protected retry(): void {
    void this.store.loadCollections();
  }

  private returnFocus(
    opener: HTMLElement | null,
    collectionId: string | null = null,
  ): void {
    afterNextRender(
      () => {
        if (this.editor() !== null) return;
        // A save or a delete rebuilds the table, so the opener element is gone. Re-find the
        // row of the same collection, then fall back to the page's primary control (B1).
        const relinked = collectionId
          ? document.querySelector<HTMLElement>(
              `[data-collection-id="${collectionId}"]`,
            )
          : null;
        const candidates = [
          opener,
          relinked,
          document.getElementById('create-collection-toolbar'),
          document.getElementById('collections-retry'),
        ];
        const target = candidates.find(
          (item): item is HTMLElement => !!item?.isConnected,
        );
        target?.focus();
      },
      { injector: this.injector },
    );
  }
}
