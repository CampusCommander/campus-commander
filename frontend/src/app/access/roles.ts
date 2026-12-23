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
import type { AccessRunningJob } from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import {
  AccessStore,
  type AccessRoleListItem,
  type AccessRoleSave,
  type AccessRoleSummary,
} from './access.store';
import { AccessHelp } from './access-help';
import {
  COLUMN_ACCESS_ASSIGNMENTS,
  COLUMN_PERMISSIONS,
  COLUMN_ROLE,
  COLUMN_TYPE,
  CREATE_ROLE_LABEL,
  PLATFORM_ADMIN_COUNT,
  ROLES_EMPTY_BODY,
  ROLES_EMPTY_TITLE,
  ROLES_ERROR_TITLE,
  ROLES_HELP,
  ROLES_HELP_LABEL,
  ROLES_LOADING_TEXT,
  ROLES_TITLE,
  SETTINGS_SUBTITLE,
  TABLE_ROLES,
  TRY_AGAIN_LABEL,
  TYPE_BUILT_IN,
  TYPE_CUSTOM,
  ACCESS_UNAVAILABLE_TEXT,
  openRoleLabel,
  savedJobLine,
  savedNoteLine,
} from './access-messages';
import { AccessRoleEditor } from './role-editor';

type RoleRow = AccessRoleListItem;

/**
 * The Roles page of S1-F1 (states 01, 10, and 12). The table keeps the server order, a
 * built-in row is plain text with the lock icon, and a custom role opens the wide editor.
 */
@Component({
  selector: 'app-access-roles',
  imports: [AccessHelp, AccessRoleEditor, MatButtonModule],
  templateUrl: './roles.html',
  styleUrl: './access.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AccessRoles implements OnInit {
  protected readonly store = inject(AccessStore);
  private readonly auth = inject(AuthStore);
  private readonly injector = inject(Injector);

  protected readonly ROLES_TITLE = ROLES_TITLE;
  protected readonly SETTINGS_SUBTITLE = SETTINGS_SUBTITLE;
  protected readonly ROLES_EMPTY_TITLE = ROLES_EMPTY_TITLE;
  protected readonly ROLES_EMPTY_BODY = ROLES_EMPTY_BODY;
  protected readonly ROLES_ERROR_TITLE = ROLES_ERROR_TITLE;
  protected readonly ROLES_LOADING_TEXT = ROLES_LOADING_TEXT;
  protected readonly ROLES_HELP_LABEL = ROLES_HELP_LABEL;
  protected readonly CREATE_ROLE_LABEL = CREATE_ROLE_LABEL;
  protected readonly TRY_AGAIN_LABEL = TRY_AGAIN_LABEL;
  protected readonly ACCESS_UNAVAILABLE_TEXT = ACCESS_UNAVAILABLE_TEXT;
  protected readonly COLUMN_ROLE = COLUMN_ROLE;
  protected readonly COLUMN_TYPE = COLUMN_TYPE;
  protected readonly COLUMN_PERMISSIONS = COLUMN_PERMISSIONS;
  protected readonly COLUMN_ACCESS_ASSIGNMENTS = COLUMN_ACCESS_ASSIGNMENTS;
  protected readonly TABLE_ROLES = TABLE_ROLES;
  protected readonly TYPE_BUILT_IN = TYPE_BUILT_IN;
  protected readonly TYPE_CUSTOM = TYPE_CUSTOM;
  protected readonly ROLES_HELP = ROLES_HELP;

  protected readonly helpOpen = signal(false);
  /** The saved line of state 10 (Scope item 5). */
  protected readonly note = signal('');
  /** The running job entries that the note shows after the fresh roles read (design 3.13). */
  protected readonly runningJobs = signal<readonly AccessRunningJob[]>([]);
  /** The open editor: a new role, or one row of the table. */
  protected readonly editor = signal<{
    readonly mode: 'create' | 'edit';
    readonly summary: AccessRoleSummary | null;
  } | null>(null);
  private opener: HTMLElement | null = null;

  protected readonly canManage = computed(() =>
    this.auth.can('platform-users:manage', { kind: 'platform' }),
  );
  protected readonly roles = computed(() => this.store.roles()?.items ?? []);
  protected readonly loading = computed(
    () => !this.store.roles() && !this.store.rolesFailed(),
  );
  /** A failed list read replaces the table, even when an older answer is held (Scope item 9). */
  protected readonly failed = computed(() => this.store.rolesFailed());
  /** Every row is built-in, so the state 12 card replaces the toolbar Create role. */
  protected readonly empty = computed(
    () => !this.roles().some((role) => role.builtin === null),
  );

  ngOnInit(): void {
    void this.store.loadPermissions();
    void this.store.loadRoles();
  }

  /** The permission count of one row: Platform Admin counts `All` (record :65). */
  protected permissionCount(role: RoleRow): string {
    if (role.builtin === 'platform-admin') return PLATFORM_ADMIN_COUNT;
    return String(role.permissionCount);
  }

  protected openRoleLabel(name: string): string {
    return openRoleLabel(name);
  }

  protected open(role: RoleRow, event: Event): void {
    if (!this.canManage()) return;
    this.opener = event.currentTarget as HTMLElement | null;
    this.editor.set({
      mode: 'edit',
      summary: {
        roleId: role.roleId,
        name: role.name,
        revision: role.revision,
        assignmentCount: role.assignmentCount,
      },
    });
    void this.store.loadRole(role.roleId);
  }

  protected createRole(event: Event): void {
    if (!this.canManage()) return;
    this.opener = event.currentTarget as HTMLElement | null;
    this.editor.set({ mode: 'create', summary: null });
  }

  protected closeEditor(): void {
    const opener = this.opener;
    this.opener = null;
    this.editor.set(null);
    this.returnFocus(opener);
  }

  /** A save or a create reads the roles again and shows the note with its job lines (design 3.13). */
  protected async saved(result: AccessRoleSave): Promise<void> {
    const opener = this.opener;
    this.opener = null;
    this.editor.set(null);
    this.note.set('');
    this.runningJobs.set([]);
    await this.store.loadRoles();
    const row = this.roles().find((item) => item.roleId === result.role.roleId);
    // The count comes from the fresh successful read, never from an older answer.
    if (!this.store.rolesFailed() && row) {
      this.note.set(savedNoteLine(result.role.name, row.assignmentCount));
      this.runningJobs.set(result.runningJobs);
    }
    this.returnFocus(opener);
  }

  /** A delete shows no note, and the row leaves the table (Scope item 5). */
  protected async deleted(): Promise<void> {
    const opener = this.opener;
    this.opener = null;
    this.editor.set(null);
    this.note.set('');
    this.runningJobs.set([]);
    await this.store.loadRoles();
    this.returnFocus(opener);
  }

  protected jobLine(job: AccessRunningJob): string {
    return savedJobLine(job);
  }

  protected retry(): void {
    // Retry the prerequisite that failed, not only the list.
    if (this.store.permissionsFailed() || !this.store.permissions())
      void this.store.loadPermissions();
    void this.store.loadRoles();
  }

  private returnFocus(opener: HTMLElement | null): void {
    afterNextRender(
      () => {
        if (this.editor() !== null) return;
        const candidates = [
          opener,
          document.getElementById('create-role-toolbar'),
          document.getElementById('create-role-empty'),
          document.getElementById('roles-retry'),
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
