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
import type { AssetAction } from '@campus/application-contracts';
import {
  AccessStore,
  type AccessPermissionCatalog,
  type AccessRoleRecord,
  type AccessWriteFailure,
} from './access.store';
import { AccessHelp } from './access-help';
import {
  ACCESS_UNAVAILABLE_TEXT,
  CANCEL_LABEL,
  CLOSE_LABEL,
  CREATE_ROLE_TITLE,
  DELETE_ROLE_LABEL,
  EDIT_ROLE_TITLE,
  INCLUDE_LABEL,
  PERMISSIONS_LABEL,
  REFUSAL_TEXTS,
  ROLE_LIMIT_TEXT,
  ROLES_HELP,
  ROLES_HELP_LABEL,
  ROLE_NAME_LABEL,
  SAVE_ROLE_LABEL,
  SPLIT_ACTIONS,
  WHOLE_DOMAIN_LABEL,
  roleUseLine,
} from './access-messages';

/** One permission row of a panel. */
interface PermissionRow {
  readonly action: AssetAction;
  readonly label: string;
  readonly checked: boolean;
  readonly locked: boolean;
  readonly wholeDomain: boolean;
  readonly why: string;
}

/** One area panel of the editor. */
interface PermissionPanel {
  readonly key: string;
  readonly label: string;
  readonly checked: number;
  readonly total: number;
  readonly rows: readonly PermissionRow[];
}

const AREA_LABELS: Readonly<Record<string, string>> = {
  devices: 'Devices',
  users: 'Google users',
  jobs: 'Jobs',
};

/**
 * The role editor of state 02 (S1-F1 Scope item 4). The wide dialog holds the name field and
 * one panel per catalog area. A Read that a checked permission includes shows checked,
 * disabled, and `Included` (B3). The save holds every effective permission in catalog order.
 */
@Component({
  selector: 'app-access-role-editor',
  imports: [
    CdkTrapFocus,
    MatButtonModule,
    MatCheckboxModule,
    MatFormFieldModule,
    MatInputModule,
    AccessHelp,
  ],
  templateUrl: './role-editor.html',
  styleUrls: [
    '../devices/device-dialog.css',
    './access-dialog.css',
    './role-editor.css',
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AccessRoleEditor {
  private readonly store = inject(AccessStore);
  private readonly destroyRef = inject(DestroyRef);

  readonly mode = input.required<'create' | 'edit'>();
  readonly roleId = input<string | null>(null);
  /** The row name, for the subtitle before the role read answers. */
  readonly roleName = input('');
  readonly assignmentCount = input(0);
  readonly catalog = input<AccessPermissionCatalog | null>(null);
  readonly closed = output<void>();
  readonly saved = output<AccessRoleRecord>();
  readonly deleted = output<void>();

  protected readonly helpOpen = signal(false);
  protected readonly name = signal('');
  protected readonly selected = signal<ReadonlySet<AssetAction>>(new Set());
  protected readonly busy = signal(false);
  private readonly serverNameError = signal('');
  private readonly actionError = signal('');
  private readonly useCount = signal(0);
  /** The role whose detail filled the editor, so a late answer cannot reset typing. */
  private readonly initializedFor = signal<string | null>(null);
  private alive = true;

  protected readonly CREATE_ROLE_TITLE = CREATE_ROLE_TITLE;
  protected readonly EDIT_ROLE_TITLE = EDIT_ROLE_TITLE;
  protected readonly ROLE_NAME_LABEL = ROLE_NAME_LABEL;
  protected readonly PERMISSIONS_LABEL = PERMISSIONS_LABEL;
  protected readonly DELETE_ROLE_LABEL = DELETE_ROLE_LABEL;
  protected readonly SAVE_ROLE_LABEL = SAVE_ROLE_LABEL;
  protected readonly CANCEL_LABEL = CANCEL_LABEL;
  protected readonly CLOSE_LABEL = CLOSE_LABEL;
  protected readonly ROLES_HELP_LABEL = ROLES_HELP_LABEL;
  protected readonly ROLES_HELP = ROLES_HELP;
  protected readonly WHOLE_DOMAIN_LABEL = WHOLE_DOMAIN_LABEL;

  protected readonly detail = computed(() => {
    const detail = this.store.roleDetail();
    return detail && detail.roleId === this.roleId() ? detail : null;
  });
  protected readonly title = computed(() =>
    this.mode() === 'create' ? CREATE_ROLE_TITLE : EDIT_ROLE_TITLE,
  );
  protected readonly subtitle = computed(() =>
    this.mode() === 'create' ? '' : (this.detail()?.name ?? this.roleName()),
  );

  /** The catalog in order, with the label of each action. */
  private readonly order = computed<readonly AssetAction[]>(() =>
    (this.catalog()?.areas ?? []).flatMap((area) =>
      area.permissions.map((permission) => permission.action),
    ),
  );
  private readonly labelOf = computed<ReadonlyMap<string, string>>(() => {
    const labels = new Map<string, string>();
    for (const area of this.catalog()?.areas ?? [])
      for (const permission of area.permissions)
        labels.set(permission.action, permission.label);
    return labels;
  });
  private readonly includesOf = computed<
    ReadonlyMap<string, readonly AssetAction[]>
  >(() => {
    const includes = new Map<string, readonly AssetAction[]>();
    for (const area of this.catalog()?.areas ?? [])
      for (const permission of area.permissions)
        includes.set(permission.action, permission.includes);
    return includes;
  });
  /** The Reads that a checked permission includes (B3). */
  private readonly locked = computed<ReadonlySet<AssetAction>>(() => {
    const locked = new Set<AssetAction>();
    for (const action of this.selected()) {
      for (const included of this.includesOf().get(action) ?? [])
        locked.add(included);
    }
    return locked;
  });
  /** Every action that the save holds: the checked set plus the locked Reads. */
  private readonly effective = computed<ReadonlySet<AssetAction>>(() => {
    const effective = new Set<AssetAction>(this.selected());
    for (const action of this.locked()) effective.add(action);
    return effective;
  });
  /** The save body permissions, in catalog order (U7). */
  private readonly saveActions = computed<readonly AssetAction[]>(() =>
    this.order().filter((action) => this.effective().has(action)),
  );

  protected readonly panels = computed<readonly PermissionPanel[]>(() => {
    const catalog = this.catalog();
    if (!catalog) return [];
    return catalog.areas.map((area) => {
      const rows = area.permissions.map((permission) =>
        this.permissionRow(permission),
      );
      return {
        key: area.area,
        label: AREA_LABELS[area.area] ?? area.area,
        checked: rows.filter((row) => row.checked).length,
        total: rows.length,
        rows,
      };
    });
  });

  protected readonly nameError = computed(() => this.serverNameError());
  protected readonly stateText = computed(() => {
    const error = this.actionError();
    if (error) return error;
    if (!this.detail() && this.mode() === 'edit')
      return this.store.roleFailed() ? ACCESS_UNAVAILABLE_TEXT : '';
    return roleUseLine(this.useCount());
  });
  protected readonly stateError = computed(() => !!this.actionError());
  protected readonly saveDisabled = computed(
    () => this.busy() || !this.catalog() || !this.changed(),
  );
  protected readonly deleteDisabled = computed(
    () =>
      this.busy() ||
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
        this.useCount.set(0);
        return;
      }
      if (!detail || this.initializedFor() === detail.roleId) return;
      this.initializedFor.set(detail.roleId);
      this.name.set(detail.name);
      this.selected.set(new Set(detail.permissions));
      this.useCount.set(this.assignmentCount());
    });
  }

  protected setName(event: Event): void {
    this.name.set((event.target as HTMLInputElement).value);
    if (this.serverNameError()) this.serverNameError.set('');
  }

  /** A checkbox toggles one action, except a Read that a checked permission includes. */
  protected toggle(action: AssetAction, checked: boolean): void {
    if (this.locked().has(action)) return;
    const selected = new Set(this.selected());
    if (checked) selected.add(action);
    else selected.delete(action);
    this.selected.set(selected);
    this.actionError.set('');
  }

  protected dismiss(): void {
    if (this.busy()) return;
    this.closed.emit();
  }

  protected keydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    this.dismiss();
  }

  /** Save role sends one request with the opened revision (U7, U10). */
  protected async save(): Promise<void> {
    if (this.saveDisabled()) return;
    const detail = this.detail();
    const body = {
      name: this.name().trim(),
      permissions: [...this.saveActions()],
    };
    this.busy.set(true);
    this.actionError.set('');
    this.serverNameError.set('');
    const result =
      this.mode() === 'create'
        ? await this.store.createRole(body)
        : detail
          ? await this.store.saveRole(detail.roleId, {
              expectedRevision: detail.revision,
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

  /** Delete role sends one request with the opened revision (U9, U10). */
  protected async deleteRole(): Promise<void> {
    if (this.deleteDisabled()) return;
    const detail = this.detail();
    if (!detail) return;
    this.busy.set(true);
    this.actionError.set('');
    this.serverNameError.set('');
    const result = await this.store.deleteRole(detail.roleId, detail.revision);
    if (!this.alive) return;
    this.busy.set(false);
    if (!result.ok) {
      this.showRefusal(result);
      return;
    }
    this.deleted.emit();
  }

  /** Each refusal shows its text in its place, and the inputs stay (U11). */
  private showRefusal(failure: AccessWriteFailure): void {
    if (failure.reason === 'name-invalid' || failure.reason === 'name-taken') {
      this.serverNameError.set(REFUSAL_TEXTS[failure.reason]);
      return;
    }
    if (failure.reason === 'in-use') {
      this.useCount.set(failure.assignmentCount ?? this.useCount());
      this.actionError.set('');
      return;
    }
    if (failure.reason === 'limit-reached') {
      this.actionError.set(ROLE_LIMIT_TEXT);
      return;
    }
    if (failure.reason === 'forbidden') {
      this.actionError.set(REFUSAL_TEXTS.forbidden);
      return;
    }
    if (failure.reason === 'not-found') {
      this.actionError.set(REFUSAL_TEXTS['not-found-role']);
      return;
    }
    this.actionError.set(
      REFUSAL_TEXTS[failure.reason] ?? ACCESS_UNAVAILABLE_TEXT,
    );
  }

  private permissionRow(permission: {
    action: AssetAction;
    label: string;
    includes: readonly AssetAction[];
    wholeDomain: boolean;
  }): PermissionRow {
    const locked = this.locked().has(permission.action);
    const checked = this.effective().has(permission.action);
    const why: string[] = [];
    const split = SPLIT_ACTIONS[permission.action];
    if (split) why.push(split);
    if (locked) why.push(INCLUDE_LABEL);
    for (const included of permission.includes) {
      why.push(`Includes ${this.labelOf().get(included) ?? included}`);
    }
    return {
      action: permission.action,
      label: permission.label,
      checked,
      locked,
      wholeDomain: permission.wholeDomain,
      why: why.join(' · '),
    };
  }

  /** U8: Save role is enabled only after the name or a permission differs. */
  private changed(): boolean {
    const effective = this.effective();
    const detail = this.detail();
    if (this.mode() === 'create' || !detail)
      return this.name().trim().length > 0 || effective.size > 0;
    if (this.name().trim() !== detail.name) return true;
    const opened = new Set(detail.coverage);
    if (opened.size !== effective.size) return true;
    for (const action of effective) if (!opened.has(action)) return true;
    return false;
  }
}
