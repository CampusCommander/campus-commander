import { Injectable, computed, inject, signal } from '@angular/core';
import { AuthStore } from '../auth.store';
import {
  isDestinationRefusal,
  type AccountRefusal,
} from './user-account-messages';

/**
 * A destination refusal that arrived after its dialog closed. The next Move to OU dialog of the
 * same person shows it once above the field at its destination step (S4-F2 section 6).
 */
export interface MoveDestinationRefusal {
  readonly refusal: AccountRefusal;
  /** The destination of the preview request. */
  readonly destination: string;
  /** The destination of a 400 destination-outside-scope answer. */
  readonly orgUnitPath?: string;
}

/** One preview attempt of a move. An older answer never replaces newer work. */
export interface MovePreviewAttempt {
  readonly owner: string;
  readonly token: number;
}

/**
 * The destination refusals that outlive their dialog. A preview request can answer after the
 * person closed its dialog, so the refusal waits for the next dialog of the same person. The
 * store holds these records in memory only, as the confirmation store does for a refused confirm.
 */
@Injectable({ providedIn: 'root' })
export class UserAccountDestinationStore {
  private readonly auth = inject(AuthStore);

  /** The refusal of each person. A newer preview clears the refusal of an older one. */
  private readonly held = signal<
    Readonly<Record<string, MoveDestinationRefusal | null>>
  >({});
  /** The newest preview attempt of each person. */
  private readonly attempts = new Map<string, number>();
  /** The person of this tab. An ended session keeps its person until somebody signs in again. */
  private readonly person = computed(
    () =>
      this.auth.session()?.identity.id ?? this.auth.interruptedPrincipalId(),
  );

  /** The destination refusal that waits for the person of this tab, or null. */
  readonly pending = computed<MoveDestinationRefusal | null>(() => {
    const person = this.person();
    return person ? (this.held()[person] ?? null) : null;
  });

  /**
   * Start a preview attempt of the person of this moment. A newer attempt replaces the refusal
   * that an older attempt kept. Null when nobody holds the tab.
   */
  beginPreview(): MovePreviewAttempt | null {
    const owner = this.person();
    if (!owner) return null;
    const token = (this.attempts.get(owner) ?? 0) + 1;
    this.attempts.set(owner, token);
    if (this.held()[owner])
      this.held.update((held) => ({ ...held, [owner]: null }));
    return { owner, token };
  }

  /** Keep one destination refusal for the owner of its attempt, unless newer work started. */
  keep(
    attempt: MovePreviewAttempt | null,
    refusal: AccountRefusal,
    destination: string,
    orgUnitPath: string | null = null,
  ): void {
    if (!attempt || !isDestinationRefusal(refusal)) return;
    if (this.attempts.get(attempt.owner) !== attempt.token) return;
    this.held.update((held) => ({
      ...held,
      [attempt.owner]: {
        refusal,
        destination,
        ...(orgUnitPath ? { orgUnitPath } : {}),
      },
    }));
  }

  /** Take the refusal of the person of this tab, so the next destination step shows it once. */
  take(): MoveDestinationRefusal | null {
    const person = this.person();
    const pending = person ? (this.held()[person] ?? null) : null;
    if (pending && person)
      this.held.update((held) => ({ ...held, [person]: null }));
    return pending;
  }
}
