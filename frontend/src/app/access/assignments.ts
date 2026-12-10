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
import { AccessStore, type AccessAssignmentRow } from './access.store';
import { AccessHelp } from './access-help';
import {
  ACCESS_UNAVAILABLE_TEXT,
  ASSIGNMENTS_ERROR_TITLE,
  ASSIGNMENTS_HELP,
  ASSIGNMENTS_HELP_LABEL,
  ASSIGNMENTS_LOADING_TEXT,
  ASSIGNMENTS_TITLE,
  ASSIGNMENT_LIMIT_TEXT,
  COLUMN_ORG_UNIT_COLLECTION,
  COLUMN_PLATFORM_USER,
  COLUMN_ROLE,
  CREATE_ASSIGNMENT_LABEL,
  REFUSAL_TEXTS,
  SETTINGS_SUBTITLE,
  TABLE_ASSIGNMENTS,
  TRY_AGAIN_LABEL,
  removeAssignmentLabel,
} from './access-messages';
import {
  AccessAssignmentEditor,
  type AccessCollectionOption,
  type AccessPrincipalOption,
  type AccessRoleOption,
} from './assignment-editor';

/**
 * The Access assignments page of S1-F1 (state 05). It lists the assignment rows and the
 * read-only Platform Admin rows, pages the list on scroll, and opens the 480 px editor.
 */
@Component({
  selector: 'app-access-assignments',
  imports: [AccessAssignmentEditor, AccessHelp, MatButtonModule],
  templateUrl: './assignments.html',
  styleUrl: './access.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AccessAssignments implements OnInit {
  protected readonly store = inject(AccessStore);
  private readonly auth = inject(AuthStore);
  private readonly injector = inject(Injector);

  protected readonly ASSIGNMENTS_TITLE = ASSIGNMENTS_TITLE;
  protected readonly SETTINGS_SUBTITLE = SETTINGS_SUBTITLE;
  protected readonly ASSIGNMENTS_ERROR_TITLE = ASSIGNMENTS_ERROR_TITLE;
  protected readonly ASSIGNMENTS_LOADING_TEXT = ASSIGNMENTS_LOADING_TEXT;
  protected readonly ASSIGNMENTS_HELP_LABEL = ASSIGNMENTS_HELP_LABEL;
  protected readonly CREATE_ASSIGNMENT_LABEL = CREATE_ASSIGNMENT_LABEL;
  protected readonly TRY_AGAIN_LABEL = TRY_AGAIN_LABEL;
  protected readonly ACCESS_UNAVAILABLE_TEXT = ACCESS_UNAVAILABLE_TEXT;
  protected readonly COLUMN_PLATFORM_USER = COLUMN_PLATFORM_USER;
  protected readonly COLUMN_ROLE = COLUMN_ROLE;
  protected readonly COLUMN_ORG_UNIT_COLLECTION = COLUMN_ORG_UNIT_COLLECTION;
  protected readonly TABLE_ASSIGNMENTS = TABLE_ASSIGNMENTS;
  protected readonly ASSIGNMENTS_HELP = ASSIGNMENTS_HELP;

  protected readonly helpOpen = signal(false);
  protected readonly editorOpen = signal(false);
  /** The failed delete: its text and the row that held the clicked button. */
  protected readonly deleteFailure = signal<{
    readonly text: string;
    readonly assignmentId: string;
  } | null>(null);
  protected readonly busyDelete = signal<string | null>(null);
  private createButton: HTMLElement | null = null;

  protected readonly canManage = computed(() =>
    this.auth.can('platform-users:manage', { kind: 'platform' }),
  );
  protected readonly rows = computed(() => this.store.assignmentRows());
  protected readonly loading = computed(
    () => !this.store.assignmentsLoaded() && !this.store.assignmentsFailed(),
  );
  /** A failed list read replaces the table, even when an older page is held (Scope item 9). */
  protected readonly failed = computed(() => this.store.assignmentsFailed());

  /** The role select: every role except Platform Admin (U14). */
  protected readonly roleOptions = computed<readonly AccessRoleOption[]>(() => {
    const list = this.store.roles();
    if (!list) return [];
    return list.items
      .filter((role) => role.builtin !== 'platform-admin')
      .map((role) => ({
        roleId: role.roleId,
        name: role.name,
        builtin: role.builtin,
        needsCollection: role.builtin === null,
      }));
  });
  protected readonly principalOptions = computed<
    readonly AccessPrincipalOption[]
  >(() =>
    (this.store.platformUsers() ?? []).map((principal) => ({
      id: principal.id,
      displayName: principal.displayName,
    })),
  );
  protected readonly collectionOptions = computed<
    readonly AccessCollectionOption[]
  >(() => {
    const list = this.store.collections();
    return (list?.items ?? []).map((item) => ({
      collectionId: item.collectionId,
      name: item.name,
      paths: item.paths,
      deviceCount: item.deviceCount,
    }));
  });

  ngOnInit(): void {
    void this.store.loadAssignments(0);
  }

  protected removeAssignmentLabel(name: string): string {
    return removeAssignmentLabel(name);
  }

  /** A null collection shows the globe icon and All assets (U13). */
  protected isAllAssets(row: AccessAssignmentRow): boolean {
    return row.collection === null;
  }

  protected canDelete(row: AccessAssignmentRow): boolean {
    return this.canManage() && row.source === 'assignment';
  }

  /** The dialog sends the role, collection, and platform user reads once per open. */
  protected openEditor(event: Event): void {
    if (!this.canManage()) return;
    this.createButton = event.currentTarget as HTMLElement | null;
    this.deleteFailure.set(null);
    this.editorOpen.set(true);
    void this.store.loadRoles();
    void this.store.loadCollections();
    void this.store.loadPlatformUsers();
  }

  protected closeEditor(): void {
    this.editorOpen.set(false);
    this.returnFocus(this.createButton);
  }

  /** On 201 the dialog closes, the page reads the first page again, focus returns. */
  protected async saved(): Promise<void> {
    this.editorOpen.set(false);
    this.deleteFailure.set(null);
    await this.store.loadAssignments(0);
    this.returnFocus(this.createButton);
  }

  protected retry(): void {
    void this.store.loadAssignments(0);
  }

  /** One delete request; focus moves to the next removable row, else the create button. */
  protected async remove(row: AccessAssignmentRow): Promise<void> {
    if (!this.canManage() || row.source !== 'assignment') return;
    const assignmentId = row.assignmentId;
    if (!assignmentId || this.busyDelete()) return;
    this.deleteFailure.set(null);
    const index = this.removableRows().findIndex(
      (item) => item.assignmentId === assignmentId,
    );
    this.busyDelete.set(assignmentId);
    const result = await this.store.deleteAssignment(assignmentId);
    this.busyDelete.set(null);
    if (!result.ok) {
      this.deleteFailure.set({
        text: this.refusalText(result.reason, 'assignment'),
        assignmentId,
      });
      this.focusDelete(assignmentId);
      return;
    }
    await this.store.loadAssignments(0);
    this.focusNextDelete(index);
  }

  /** The rows that hold a delete button, in table order. */
  private removableRows(): AccessAssignmentRow[] {
    return this.rows().filter((row) => this.canDelete(row));
  }

  /** The scroll of the table region reads the next page once (U17). */
  protected onScroll(event: Event): void {
    const element = event.target as HTMLElement;
    const nearEnd =
      element.scrollTop + element.clientHeight >= element.scrollHeight - 32;
    if (nearEnd) void this.store.loadMoreAssignments();
  }

  private focusNextDelete(index: number): void {
    afterNextRender(
      () => {
        const buttons = Array.from(
          document.querySelectorAll<HTMLElement>('[data-assignment-delete]'),
        );
        const next =
          index >= 0 && index < buttons.length ? buttons[index] : null;
        // The toolbar button renders beside the table, so it is the last-row fallback
        // even when no editor has opened (Scope item 6).
        (next ?? document.getElementById('create-assignment-toolbar'))?.focus();
      },
      { injector: this.injector },
    );
  }

  /** A failed delete keeps focus on its row button. */
  private focusDelete(assignmentId: string): void {
    afterNextRender(
      () => {
        document
          .querySelector<HTMLElement>(
            `[data-assignment-delete][data-assignment-for="${assignmentId}"]`,
          )
          ?.focus();
      },
      { injector: this.injector },
    );
  }

  private returnFocus(target: HTMLElement | null): void {
    afterNextRender(
      () => {
        if (this.editorOpen()) return;
        const candidates = [
          target,
          document.getElementById('create-assignment-toolbar'),
          document.getElementById('assignments-retry'),
        ];
        candidates
          .find((item): item is HTMLElement => !!item?.isConnected)
          ?.focus();
      },
      { injector: this.injector },
    );
  }

  private refusalText(reason: string, kind: 'role' | 'assignment'): string {
    if (reason === 'forbidden') return REFUSAL_TEXTS.forbidden;
    if (reason === 'not-found')
      return kind === 'role'
        ? REFUSAL_TEXTS['not-found-role']
        : REFUSAL_TEXTS['not-found-assignment'];
    if (reason === 'limit-reached') return ASSIGNMENT_LIMIT_TEXT;
    return REFUSAL_TEXTS.unavailable;
  }
}
