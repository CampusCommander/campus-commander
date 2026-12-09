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
import {
  AccessStore,
  type AccessCollectionSummary,
  type AccessWriteFailure,
} from './access.store';
import { AccessHelp } from './access-help';
import {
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
  collectionHintText,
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

/** One choice of the OrgUnit collection select. */
export interface AccessCollectionOption {
  readonly collectionId: string;
  readonly name: string;
  readonly summary: AccessCollectionSummary | null;
}

/**
 * The assignment editor of state 06 (S1-F1 Scope item 7). The 480 px dialog holds three
 * selects. The collection select shows for a custom role only, and its hint reads the paths
 * and device count of the chosen collection item.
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

  /** A custom role takes a collection; a built-in role sends null (U14). */
  protected readonly needsCollection = computed(
    () =>
      this.roles().find((role) => role.roleId === this.roleId())
        ?.needsCollection ?? false,
  );
  private readonly chosenCollection = computed(
    () =>
      this.collections().find(
        (collection) => collection.collectionId === this.collectionId(),
      ) ?? null,
  );
  protected readonly collectionHint = computed(() => {
    const summary = this.chosenCollection()?.summary;
    return summary
      ? collectionHintText(summary.paths, summary.deviceCount)
      : '';
  });
  protected readonly stateText = computed(() => this.actionError());
  protected readonly createDisabled = computed(
    () =>
      this.busy() ||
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
