import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { CdkTrapFocus } from '@angular/cdk/a11y';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatSelectModule } from '@angular/material/select';
import { AccessStore, type AccessWriteFailure } from './access.store';
import { AccessHelp } from './access-help';
import {
  ACCESS_UNAVAILABLE_TEXT,
  ASSIGNMENT_LIMIT_TEXT,
  ASSIGNMENTS_HELP,
  ASSIGNMENTS_HELP_LABEL,
  CANCEL_LABEL,
  CLOSE_LABEL,
  CREATE_ASSIGNMENT_LABEL,
  PLATFORM_USER_LABEL,
  REFUSAL_TEXTS,
  ROLE_LABEL,
  ORG_UNIT_COLLECTION_LABEL,
  TRY_AGAIN_LABEL,
} from './access-messages';

/** One choice of the Platform user select. */
export interface AccessPrincipalOption {
  readonly id: string;
  readonly displayName: string;
}

/** One choice of the Role select. */
export interface AccessRoleOption {
  readonly roleId: string;
  readonly name: string;
  readonly builtin: string | null;
  readonly needsCollection: boolean;
}

/** One choice of the OrgUnit collection select. The hint reads its paths and device count. */
export interface AccessCollectionOption {
  readonly collectionId: string;
  readonly name: string;
  readonly paths: readonly string[];
  readonly deviceCount: number;
}

/**
 * The assignment editor of state 06 (S1-F1 Scope item 7). The 480 px dialog holds three
 * selects. The collection select shows for a custom role only.
 */
@Component({
  selector: 'app-access-assignment-editor',
  imports: [
    CdkTrapFocus,
    MatButtonModule,
    MatFormFieldModule,
    MatSelectModule,
    AccessHelp,
  ],
  templateUrl: './assignment-editor.html',
  styleUrls: [
    '../devices/device-dialog.css',
    './access-dialog.css',
    './assignment-editor.css',
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AccessAssignmentEditor {
  private readonly store = inject(AccessStore);
  private readonly destroyRef = inject(DestroyRef);

  readonly principals = input.required<readonly AccessPrincipalOption[]>();
  readonly roles = input.required<readonly AccessRoleOption[]>();
  readonly collections = input.required<readonly AccessCollectionOption[]>();
  readonly closed = output<void>();
  readonly saved = output<void>();

  protected readonly helpOpen = signal(false);
  protected readonly principalId = signal('');
  protected readonly roleId = signal('');
  protected readonly collectionId = signal<string | null>(null);
  protected readonly busy = signal(false);
  private readonly actionError = signal('');
  private alive = true;

  protected readonly CREATE_ASSIGNMENT_LABEL = CREATE_ASSIGNMENT_LABEL;
  protected readonly CANCEL_LABEL = CANCEL_LABEL;
  protected readonly CLOSE_LABEL = CLOSE_LABEL;
  protected readonly PLATFORM_USER_LABEL = PLATFORM_USER_LABEL;
  protected readonly ROLE_LABEL = ROLE_LABEL;
  protected readonly ORG_UNIT_COLLECTION_LABEL = ORG_UNIT_COLLECTION_LABEL;
  protected readonly ASSIGNMENTS_HELP_LABEL = ASSIGNMENTS_HELP_LABEL;
  protected readonly ASSIGNMENTS_HELP = ASSIGNMENTS_HELP;
  protected readonly ACCESS_UNAVAILABLE_TEXT = ACCESS_UNAVAILABLE_TEXT;
  protected readonly TRY_AGAIN_LABEL = TRY_AGAIN_LABEL;

  /** A failed select read leaves the editor without its choices (Scope item 9). */
  protected readonly prerequisitesFailed = computed(
    () =>
      this.store.rolesFailed() ||
      this.store.collectionsFailed() ||
      this.store.platformUsersFailed(),
  );

  /** A custom role takes a collection; a built-in role sends null (U14). */
  protected readonly needsCollection = computed(
    () =>
      this.roles().find((role) => role.roleId === this.roleId())
        ?.needsCollection ?? false,
  );
  protected readonly stateText = computed(() => this.actionError());
  /**
   * The hint under the collection select (U15h). It names the paths and the device count of
   * the chosen list item, and shows nothing while no collection is chosen.
   */
  protected readonly collectionHint = computed(() => {
    const chosen = this.collections().find(
      (collection) => collection.collectionId === this.collectionId(),
    );
    if (!chosen) return '';
    return `${chosen.paths.join(', ')} · ${chosen.deviceCount} devices`;
  });
  protected readonly createDisabled = computed(
    () =>
      this.busy() ||
      this.prerequisitesFailed() ||
      !this.principalId() ||
      !this.roleId() ||
      (this.needsCollection() && !this.collectionId()),
  );

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.alive = false;
    });
  }

  setPrincipal(value: string): void {
    this.principalId.set(value);
    this.actionError.set('');
  }

  setRole(value: string): void {
    this.roleId.set(value);
    this.actionError.set('');
    if (!this.needsCollection()) this.collectionId.set(null);
  }

  setCollection(value: string): void {
    this.collectionId.set(value);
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

  /** One create request with the visible choices (U10). */
  protected async create(): Promise<void> {
    if (this.createDisabled()) return;
    this.busy.set(true);
    this.actionError.set('');
    const result = await this.store.createAssignment({
      principalId: this.principalId(),
      roleId: this.roleId(),
      collectionId: this.needsCollection() ? this.collectionId() : null,
    });
    if (!this.alive) return;
    this.busy.set(false);
    if (!result.ok) {
      this.actionError.set(this.refusalText(result));
      return;
    }
    this.saved.emit();
  }

  /** Retry each failed select read, keeping the chosen values (Scope item 9). */
  protected retryPrerequisites(): void {
    if (this.store.rolesFailed()) void this.store.loadRoles();
    if (this.store.collectionsFailed()) void this.store.loadCollections();
    if (this.store.platformUsersFailed()) void this.store.loadPlatformUsers();
  }

  /** A refusal keeps the dialog open and every choice (Scope item 7). */
  private refusalText(failure: AccessWriteFailure): string {
    if (failure.reason === 'limit-reached') return ASSIGNMENT_LIMIT_TEXT;
    if (failure.reason === 'forbidden') return REFUSAL_TEXTS.forbidden;
    if (failure.reason === 'not-found')
      return REFUSAL_TEXTS['not-found-assignment'];
    if (failure.reason === 'assignment-exists')
      return REFUSAL_TEXTS['assignment-exists'];
    if (failure.reason === 'collection-required')
      return REFUSAL_TEXTS['collection-required'];
    return REFUSAL_TEXTS.unavailable;
  }
}
