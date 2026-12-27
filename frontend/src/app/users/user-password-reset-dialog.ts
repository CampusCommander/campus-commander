import { CdkTrapFocus } from '@angular/cdk/a11y';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  Injector,
  OnDestroy,
  OnInit,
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
import { MatButtonModule } from '@angular/material/button';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatRadioModule } from '@angular/material/radio';
import { FormsModule } from '@angular/forms';
import {
  userPasswordResetSchema,
  type UserDetail,
  type UserPasswordReset,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { userName } from './user-fields';
import {
  ACCOUNT_HELP_LABEL,
  ACCOUNT_HELP_LINES,
  ACCOUNT_HELP_TITLE,
} from './user-account-messages';
import {
  RESET_PASSWORD_AGAIN_LABEL,
  RESET_PASSWORD_AUTO_LABEL,
  RESET_PASSWORD_CANCEL_LABEL,
  RESET_PASSWORD_CHARACTER_ERROR,
  RESET_PASSWORD_CLOSE_LABEL,
  RESET_PASSWORD_COPIED_TEXT,
  RESET_PASSWORD_COPY_FAILED_TEXT,
  RESET_PASSWORD_COPY_LABEL,
  RESET_PASSWORD_COPY_WARNING,
  RESET_PASSWORD_DONE_LABEL,
  RESET_PASSWORD_DONE_LINE,
  RESET_PASSWORD_FAILED_LEAD,
  RESET_PASSWORD_FIELD_LABEL,
  RESET_PASSWORD_GROUP_LABEL,
  RESET_PASSWORD_INTRO,
  RESET_PASSWORD_LENGTH_ERROR,
  RESET_PASSWORD_NEXT_SIGN_IN_LABEL,
  RESET_PASSWORD_NEXT_SIGN_IN_NOTE,
  RESET_PASSWORD_REFUSAL_TEXT,
  RESET_PASSWORD_REQUEST_TEXT,
  RESET_PASSWORD_SAVING_TEXT,
  RESET_PASSWORD_SUBMIT_LABEL,
  RESET_PASSWORD_TITLE,
  RESET_PASSWORD_TYPED_LABEL,
  RESET_PASSWORD_UNKNOWN_LEAD,
  RESET_PASSWORD_VALUE_LABEL,
  createResetPassword,
  passwordResetFailedText,
  passwordResetProblem,
  passwordResetUnknownText,
  resetPasswordRefusal,
} from './user-password-reset-messages';

/** The steps of the reset dialog of one user (S4-F4, states 12 to 15 and 19). */
type ResetStep = 'first' | 'progress' | 'done' | 'unknown' | 'failed';

/** The choice of the first step. */
type ResetOption = 'auto' | 'typed';

/** One request of this dialog instance, with the identities that guard its answers. */
interface ResetAttempt {
  readonly id: number;
  readonly requestId: string;
  readonly userId: string;
  readonly person: string;
  readonly dialog: number;
  readonly changeAtNextSignIn: boolean;
  readonly option: ResetOption;
}

interface RawAnswer {
  readonly status: number;
  readonly body: unknown;
}

interface FailedView {
  readonly body: string;
  readonly closeOnly: boolean;
}

const RESET_POLL_INTERVAL_MS = 2_000;
const RESET_POLL_LIMIT_MS = 45_000;

let nextDialogInstance = 0;

/**
 * The password reset dialog of one user (Users S4-F4).
 *
 * One private field of the open dialog holds the password. It clears on every close, on a route
 * change, on a lost session, on a person change, and on destroy. An answer counts only for the
 * open attempt of this dialog instance, this target user, and this signed-in person. The strict
 * answer holds no request ID; the dialog keeps the request ID itself.
 */
@Component({
  selector: 'app-user-password-reset-dialog',
  imports: [
    CdkTrapFocus,
    FormsModule,
    MatButtonModule,
    MatCheckboxModule,
    MatFormFieldModule,
    MatInputModule,
    MatProgressBarModule,
    MatRadioModule,
  ],
  templateUrl: './user-password-reset-dialog.html',
  styleUrls: [
    // The help pane comes first, so the dialog shell decides the host display.
    './user-attribute-help.css',
    '../devices/device-dialog.css',
    '../devices/device-export-import-dialog.css',
    '../devices/device-import-dialog.css',
    '../devices/device-results-dialog.css',
    './user-attribute-bulk-dialog.css',
    './user-account-bulk-dialog.css',
    './user-account-user-dialog.css',
    '../devices/option-cards.css',
    './user-password-reset-dialog.css',
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UserPasswordResetDialog implements OnInit, OnDestroy {
  /** The target user of the details page. */
  readonly userId = input.required<string>();
  /** The user record of the details page. */
  readonly user = input.required<UserDetail>();
  readonly closed = output<void>();

  private readonly auth = inject(AuthStore);
  private readonly injector = inject(Injector);
  private readonly dialogInstance = ++nextDialogInstance;

  private readonly dialogRoot =
    viewChild<ElementRef<HTMLElement>>('dialogRoot');
  private readonly dialogTitle =
    viewChild.required<ElementRef<HTMLElement>>('dialogTitle');
  private readonly stepHeading =
    viewChild<ElementRef<HTMLElement>>('stepHeading');
  private readonly passwordInput =
    viewChild<ElementRef<HTMLInputElement>>('passwordInput');

  protected readonly step = signal<ResetStep>('first');
  protected readonly option = signal<ResetOption>('auto');
  protected readonly changeAtNextSignIn = signal(true);
  protected readonly touched = signal(false);
  protected readonly helpOpen = signal(false);
  protected readonly unknownBody = signal('');
  protected readonly failed = signal<FailedView | null>(null);
  protected readonly copyState = signal<'copied' | 'refused' | null>(null);

  /** The one field that holds the password while this dialog is open. */
  private readonly secret = signal('');

  private attemptSeq = 0;
  private activeAttempt: ResetAttempt | null = null;
  private owner: string | null = null;
  private targetKey: string | null = null;
  private mounted = false;
  private closing = false;
  private destroyed = false;
  private waitTimer: ReturnType<typeof setTimeout> | null = null;
  private waitExpired: (() => void) | null = null;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;

  /** The signed-in person. A change ends this dialog before it draws new data. */
  private readonly person = computed(
    () =>
      this.auth.session()?.identity.id ??
      this.auth.interruptedPrincipalId() ??
      null,
  );

  protected readonly userSubtitle = computed(
    () => `${userName(this.user())} · ${this.user().primaryEmail}`,
  );

  protected readonly passwordProblem = computed(() =>
    passwordResetProblem(this.secret()),
  );

  protected readonly errorText = computed(() => {
    if (this.option() !== 'typed' || !this.touched()) return null;
    const problem = this.passwordProblem();
    if (problem === 'length') return RESET_PASSWORD_LENGTH_ERROR;
    if (problem === 'characters') return RESET_PASSWORD_CHARACTER_ERROR;
    return null;
  });

  protected readonly showError = computed(() => this.errorText() !== null);

  protected readonly canSubmit = computed(
    () =>
      this.step() === 'first' &&
      this.activeAttempt === null &&
      (this.option() === 'auto' || this.passwordProblem() === null),
  );

  protected readonly copiedFailed = computed(
    () => this.copyState() === 'refused',
  );

  protected readonly stateText = computed(() => {
    const state = this.copyState();
    if (state === 'copied') return RESET_PASSWORD_COPIED_TEXT;
    if (state === 'refused') return RESET_PASSWORD_COPY_FAILED_TEXT;
    return '';
  });

  protected readonly passwordMatcher = {
    isErrorState: () => this.showError(),
  };

  constructor() {
    effect(() => {
      const interrupted = this.auth.interrupted();
      const person = this.person();
      const target = `${this.userId()}\n${this.user().userId}`;
      untracked(() => {
        if (!this.mounted) return;
        if (interrupted || person !== this.owner || target !== this.targetKey)
          this.end();
      });
    });
  }

  ngOnInit(): void {
    this.owner = this.person();
    this.targetKey = `${this.userId()}\n${this.user().userId}`;
    this.mounted = true;
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.closing = true;
    this.clearSecret();
    this.activeAttempt = null;
    this.attemptSeq++;
    this.cancelTimers();
  }

  protected passwordValue(): string {
    return this.secret();
  }

  protected setPassword(value: string): void {
    if (this.step() !== 'first' || this.option() !== 'typed') return;
    this.secret.set(value);
  }

  protected markTouched(): void {
    if (this.option() === 'typed') this.touched.set(true);
  }

  protected chooseOption(value: ResetOption): void {
    if (this.step() !== 'first' || this.activeAttempt !== null) return;
    if (value === this.option()) return;
    this.option.set(value);
    this.touched.set(false);
    if (value === 'auto') this.clearSecret();
  }

  protected submit(click?: MouseEvent): void {
    if ((click?.detail ?? 0) > 1) {
      this.keepFocusInside();
      return;
    }
    if (this.step() !== 'first' || this.activeAttempt !== null) {
      this.keepFocusInside();
      return;
    }
    if (this.option() === 'typed' && this.passwordProblem() !== null) {
      this.keepFocusInside();
      return;
    }
    const person = this.person();
    if (!person || !this.auth.session()) {
      this.end();
      return;
    }
    if (this.option() === 'auto') {
      this.secret.set(createResetPassword());
    }
    if (passwordResetProblem(this.secret()) !== null) return;
    const attempt: ResetAttempt = {
      id: ++this.attemptSeq,
      requestId: crypto.randomUUID(),
      userId: this.userId(),
      person,
      dialog: this.dialogInstance,
      changeAtNextSignIn: this.changeAtNextSignIn(),
      option: this.option(),
    };
    this.activeAttempt = attempt;
    this.copyState.set(null);
    this.failed.set(null);
    this.unknownBody.set('');
    this.dialogTitle()?.nativeElement.focus();
    this.show('progress');
    this.armDeadline(attempt);
    void this.runAttempt(attempt);
  }

  protected resetAgain(click?: MouseEvent): void {
    if ((click?.detail ?? 0) > 1) {
      this.keepFocusInside();
      return;
    }
    if (this.step() !== 'unknown' && this.step() !== 'failed') {
      this.keepFocusInside();
      return;
    }
    if (this.option() === 'auto') this.clearSecret();
    this.copyState.set(null);
    this.failed.set(null);
    this.unknownBody.set('');
    this.touched.set(false);
    this.show('first');
  }

  protected async copyPassword(click?: MouseEvent): Promise<void> {
    if ((click?.detail ?? 0) > 1) {
      this.keepFocusInside();
      return;
    }
    if (this.step() !== 'done' || this.closing) {
      this.keepFocusInside();
      return;
    }
    const value = this.secret();
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      if (this.step() !== 'done' || this.closing) return;
      this.copyState.set('copied');
    } catch {
      if (this.step() !== 'done' || this.closing) return;
      this.copyState.set('refused');
    }
  }

  protected scrimMouseDown(event: MouseEvent): void {
    // The scrim is outside the focus trap. A pointer press must not move focus to the page.
    event.preventDefault();
    this.keepFocusInside();
  }

  protected scrimClick(event: MouseEvent): void {
    if (
      (event.detail ?? 0) > 1 ||
      this.step() === 'progress' ||
      this.step() === 'done'
    ) {
      this.keepFocusInside();
      return;
    }
    this.close(event);
  }

  /** Escape closes from anywhere in the page while the dialog is open, including while a
   * request runs (UI-09). */
  @HostListener('document:keydown.escape')
  protected onDocumentEscape(): void {
    this.close();
  }

  /** A modal dialog never hands focus to the page behind it while it is open. */
  @HostListener('document:focusin', ['$event'])
  protected onDocumentFocusIn(event: FocusEvent): void {
    if (this.closing || this.destroyed || !this.mounted) return;
    const root = this.dialogRoot()?.nativeElement;
    const target = event.target;
    if (root && target instanceof Node && root.contains(target)) return;
    this.focusInside();
  }

  protected close(click?: MouseEvent): void {
    if ((click?.detail ?? 0) > 1) {
      this.keepFocusInside();
      return;
    }
    this.end();
  }

  private keepFocusInside(): void {
    const root = this.dialogRoot()?.nativeElement;
    const active = document.activeElement;
    if (root && active instanceof Node && root.contains(active)) return;
    this.focusInside();
  }

  private focusInside(): void {
    if (this.closing || this.destroyed) return;
    const target =
      this.stepHeading()?.nativeElement ?? this.dialogTitle()?.nativeElement;
    if (target && document.activeElement !== target) target.focus();
  }

  private end(): void {
    if (this.closing) return;
    this.closing = true;
    this.clearSecret();
    this.activeAttempt = null;
    this.attemptSeq++;
    this.cancelTimers();
    this.closed.emit();
  }

  private clearSecret(): void {
    this.secret.set('');
    const input = this.passwordInput()?.nativeElement;
    if (input) input.value = '';
  }

  private isCurrent(attempt: ResetAttempt): boolean {
    return (
      !this.closing &&
      !this.destroyed &&
      this.mounted &&
      this.activeAttempt === attempt &&
      attempt.id === this.attemptSeq &&
      attempt.dialog === this.dialogInstance &&
      attempt.userId === this.userId() &&
      attempt.userId === this.user().userId &&
      attempt.person === this.person() &&
      this.auth.session() !== null &&
      !this.auth.interrupted()
    );
  }

  private async runAttempt(attempt: ResetAttempt): Promise<void> {
    // The status reads run beside the POST. A POST that never answers must not hide a
    // result that is already available, and the 45 second deadline covers both.
    void this.poll(attempt);
    const answer = await this.post(attempt);
    if (!this.isCurrent(attempt)) return;
    if (answer.status === 200) {
      const outcome = this.readOutcome(answer.body);
      if (outcome !== null && outcome.outcome !== 'running') {
        this.applyOutcome(attempt, outcome);
      }
      return;
    }
    if (answer.status === 401) {
      this.end();
      return;
    }
    if (answer.status >= 400 && answer.status < 500) {
      this.applyFailure(attempt, answer);
    }
  }

  private async post(attempt: ResetAttempt): Promise<RawAnswer> {
    const body: Record<string, unknown> = {
      requestId: attempt.requestId,
      userId: attempt.userId,
      changeAtNextSignIn: attempt.changeAtNextSignIn,
    };
    body['password'] = this.secret();
    try {
      const response = await this.auth.request(
        '/api/users/password-resets',
        body,
      );
      return { status: response.status, body: await this.readBody(response) };
    } catch {
      return { status: 0, body: null };
    }
  }

  private async read(attempt: ResetAttempt): Promise<RawAnswer> {
    try {
      const response = await this.auth.request(
        `/api/users/password-resets/${encodeURIComponent(attempt.requestId)}`,
      );
      return { status: response.status, body: await this.readBody(response) };
    } catch {
      return { status: 0, body: null };
    }
  }

  private async readBody(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      return null;
    }
  }

  private readOutcome(body: unknown): UserPasswordReset | null {
    const parsed = userPasswordResetSchema.safeParse(body);
    return parsed.success ? parsed.data : null;
  }

  private async poll(attempt: ResetAttempt): Promise<void> {
    let repeated = false;
    while (this.isCurrent(attempt)) {
      const waited = await this.pause(attempt, RESET_POLL_INTERVAL_MS);
      if (!waited || !this.isCurrent(attempt)) return;
      const answer = await this.read(attempt);
      if (!this.isCurrent(attempt)) return;
      if (answer.status === 401) {
        this.end();
        return;
      }
      if (answer.status === 200) {
        const outcome = this.readOutcome(answer.body);
        if (outcome !== null && outcome.outcome !== 'running') {
          this.applyOutcome(attempt, outcome);
          return;
        }
        continue;
      }
      if (
        answer.status === 404 &&
        this.reasonOf(answer.body) === 'password-reset-not-found' &&
        !repeated
      ) {
        repeated = true;
        const again = await this.post(attempt);
        if (!this.isCurrent(attempt)) return;
        if (again.status === 401) {
          this.end();
          return;
        }
        if (again.status === 200) {
          const outcome = this.readOutcome(again.body);
          if (outcome !== null && outcome.outcome !== 'running') {
            this.applyOutcome(attempt, outcome);
            return;
          }
        }
      }
    }
  }

  private reasonOf(body: unknown): string | null {
    if (typeof body !== 'object' || body === null || !('reason' in body)) {
      return null;
    }
    const reason = (body as { reason?: unknown }).reason;
    return typeof reason === 'string' ? reason : null;
  }

  private applyOutcome(
    attempt: ResetAttempt,
    outcome: UserPasswordReset,
  ): void {
    if (!this.isCurrent(attempt)) return;
    this.activeAttempt = null;
    this.cancelTimers();
    if (outcome.outcome === 'done') {
      this.copyState.set(null);
      this.show('done');
      return;
    }
    if (outcome.outcome === 'unknown') {
      this.dropCreatedSecret(attempt, false);
      this.unknownBody.set(passwordResetUnknownText(outcome.reason, false));
      this.show('unknown');
      return;
    }
    if (outcome.outcome === 'failed') {
      const refusal = outcome.refusal;
      this.dropCreatedSecret(attempt, refusal !== null);
      this.failed.set({
        body:
          refusal !== null
            ? RESET_PASSWORD_REFUSAL_TEXT[refusal]
            : passwordResetFailedText(outcome.reason),
        closeOnly: refusal !== null,
      });
      this.show('failed');
    }
  }

  private applyFailure(attempt: ResetAttempt, answer: RawAnswer): void {
    if (!this.isCurrent(attempt)) return;
    this.activeAttempt = null;
    this.cancelTimers();
    let view: FailedView;
    if (answer.status === 409) {
      const reason = this.reasonOf(answer.body);
      if (reason === 'account-protected') {
        const refusal = resetPasswordRefusal(this.refusalOf(answer.body));
        if (refusal !== null) {
          view = {
            body: RESET_PASSWORD_REFUSAL_TEXT[refusal],
            closeOnly: true,
          };
          this.finishFailure(attempt, view);
          return;
        }
        view = { body: RESET_PASSWORD_REQUEST_TEXT.generic, closeOnly: false };
      } else if (reason === 'reset-running') {
        view = {
          body: RESET_PASSWORD_REQUEST_TEXT.resetRunning,
          closeOnly: false,
        };
      } else if (reason === 'connection-changed') {
        view = {
          body: RESET_PASSWORD_REQUEST_TEXT.connectionChanged,
          closeOnly: false,
        };
      } else {
        view = { body: RESET_PASSWORD_REQUEST_TEXT.generic, closeOnly: false };
      }
    } else if (answer.status === 403) {
      view = { body: RESET_PASSWORD_REQUEST_TEXT.forbidden, closeOnly: true };
    } else if (answer.status === 404) {
      view = { body: RESET_PASSWORD_REQUEST_TEXT.notFound, closeOnly: true };
    } else {
      view = { body: RESET_PASSWORD_REQUEST_TEXT.generic, closeOnly: false };
    }
    this.finishFailure(attempt, view);
  }

  private finishFailure(attempt: ResetAttempt, view: FailedView): void {
    this.dropCreatedSecret(attempt, view.closeOnly);
    this.failed.set(view);
    this.show('failed');
  }

  private refusalOf(body: unknown): unknown {
    if (typeof body !== 'object' || body === null || !('refusal' in body)) {
      return null;
    }
    return (body as { refusal?: unknown }).refusal;
  }

  private dropCreatedSecret(attempt: ResetAttempt, force: boolean): void {
    if (attempt.option === 'auto' || force) this.clearSecret();
  }

  private armDeadline(attempt: ResetAttempt): void {
    this.deadlineTimer = setTimeout(() => {
      this.deadlineTimer = null;
      if (!this.isCurrent(attempt)) return;
      this.activeAttempt = null;
      this.cancelTimers();
      this.dropCreatedSecret(attempt, false);
      this.unknownBody.set(passwordResetUnknownText(null, true));
      this.show('unknown');
    }, RESET_POLL_LIMIT_MS);
  }

  private pause(attempt: ResetAttempt, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (!this.isCurrent(attempt)) {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => {
        this.waitTimer = null;
        this.waitExpired = null;
        resolve(true);
      }, ms);
      this.waitTimer = timer;
      this.waitExpired = () => {
        clearTimeout(timer);
        this.waitTimer = null;
        this.waitExpired = null;
        resolve(false);
      };
    });
  }

  private cancelTimers(): void {
    if (this.deadlineTimer !== null) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
    if (this.waitTimer !== null) {
      clearTimeout(this.waitTimer);
      this.waitTimer = null;
    }
    const wake = this.waitExpired;
    this.waitExpired = null;
    wake?.();
  }

  private show(step: ResetStep): void {
    this.step.set(step);
    this.focusAfterRender(() => this.stepHeading() ?? this.dialogTitle());
  }

  private focusAfterRender(
    target: () => ElementRef<HTMLElement> | undefined,
  ): void {
    afterNextRender(
      () => {
        if (!this.closing && !this.destroyed) {
          target()?.nativeElement.focus();
        }
      },
      { injector: this.injector },
    );
  }

  protected readonly ACCOUNT_HELP_LABEL = ACCOUNT_HELP_LABEL;
  protected readonly ACCOUNT_HELP_LINES = ACCOUNT_HELP_LINES;
  protected readonly ACCOUNT_HELP_TITLE = ACCOUNT_HELP_TITLE;
  protected readonly RESET_PASSWORD_AGAIN_LABEL = RESET_PASSWORD_AGAIN_LABEL;
  protected readonly RESET_PASSWORD_AUTO_LABEL = RESET_PASSWORD_AUTO_LABEL;
  protected readonly RESET_PASSWORD_CANCEL_LABEL = RESET_PASSWORD_CANCEL_LABEL;
  protected readonly RESET_PASSWORD_CLOSE_LABEL = RESET_PASSWORD_CLOSE_LABEL;
  protected readonly RESET_PASSWORD_COPY_LABEL = RESET_PASSWORD_COPY_LABEL;
  protected readonly RESET_PASSWORD_COPY_WARNING = RESET_PASSWORD_COPY_WARNING;
  protected readonly RESET_PASSWORD_DONE_LABEL = RESET_PASSWORD_DONE_LABEL;
  protected readonly RESET_PASSWORD_DONE_LINE = RESET_PASSWORD_DONE_LINE;
  protected readonly RESET_PASSWORD_FAILED_LEAD = RESET_PASSWORD_FAILED_LEAD;
  protected readonly RESET_PASSWORD_FIELD_LABEL = RESET_PASSWORD_FIELD_LABEL;
  protected readonly RESET_PASSWORD_GROUP_LABEL = RESET_PASSWORD_GROUP_LABEL;
  protected readonly RESET_PASSWORD_INTRO = RESET_PASSWORD_INTRO;
  protected readonly RESET_PASSWORD_NEXT_SIGN_IN_LABEL =
    RESET_PASSWORD_NEXT_SIGN_IN_LABEL;
  protected readonly RESET_PASSWORD_NEXT_SIGN_IN_NOTE =
    RESET_PASSWORD_NEXT_SIGN_IN_NOTE;
  protected readonly RESET_PASSWORD_SAVING_TEXT = RESET_PASSWORD_SAVING_TEXT;
  protected readonly RESET_PASSWORD_SUBMIT_LABEL = RESET_PASSWORD_SUBMIT_LABEL;
  protected readonly RESET_PASSWORD_TITLE = RESET_PASSWORD_TITLE;
  protected readonly RESET_PASSWORD_TYPED_LABEL = RESET_PASSWORD_TYPED_LABEL;
  protected readonly RESET_PASSWORD_UNKNOWN_LEAD = RESET_PASSWORD_UNKNOWN_LEAD;
  protected readonly RESET_PASSWORD_VALUE_LABEL = RESET_PASSWORD_VALUE_LABEL;
}
