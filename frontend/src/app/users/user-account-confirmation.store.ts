import { Injectable, computed, inject, signal } from '@angular/core';
import { userAccountPreviewSchema } from '@campus/application-contracts';
import { z } from 'zod';
import { AuthStore } from '../auth.store';
import {
  UserAccountFlow,
  isAccountPreview,
  type AccountPreview,
} from './user-account-flow';
import type { AccountRefusal } from './user-account-messages';

/** The storage prefix of the one account confirmation of each person in this tab. */
export const ACCOUNT_CONFIRMATION_PREFIX = 'cc.user-account-confirmation.';

/**
 * One confirm and how far it came. `unclear` can hide a job, so the same preview, digest, and word
 * stay for the next request. `accepted` holds the job until it ends. `refused` holds the answer
 * for the next dialog, in memory only.
 */
export type AccountConfirmation = {
  readonly preview: AccountPreview;
  readonly typedPhrase: string | null;
} & (
  | { readonly phase: 'sending' }
  | { readonly phase: 'unclear' }
  | { readonly phase: 'accepted'; readonly displayId: string }
  | {
      readonly phase: 'refused';
      readonly refusal: AccountRefusal;
      /** The destination of a 400 destination-outside-scope answer. */
      readonly orgUnitPath?: string;
    }
);

const storedSchema = z.strictObject({
  preview: userAccountPreviewSchema,
  typedPhrase: z.string().max(64).nullable(),
  /** The job, or null while no clear answer named it. */
  displayId: z.string().min(1).max(64).nullable(),
});

/**
 * The last confirmation of the bulk account actions. It survives the dialog and a page reload, so
 * no change is sent twice while its confirm has no clear answer (UI-07). A running job blocks no
 * other action (G17). Each write carries the person who sent the confirm, so a late answer never
 * reaches another person of this tab.
 */
@Injectable({ providedIn: 'root' })
export class UserAccountConfirmationStore {
  private readonly auth = inject(AuthStore);
  private readonly flow = inject(UserAccountFlow);

  /** The confirmations of this page by person. A person without an entry has the stored one. */
  private readonly held = signal<
    Readonly<Record<string, AccountConfirmation | null>>
  >({});
  /** The person of this tab. An ended session keeps its person until somebody signs in again. */
  readonly person = computed(
    () =>
      this.auth.session()?.identity.id ?? this.auth.interruptedPrincipalId(),
  );

  /** The confirmation of the person of this tab, or null. */
  readonly pending = computed<AccountConfirmation | null>(() => {
    const person = this.person();
    if (!person) return null;
    const held = this.held()[person];
    return held === undefined ? stored(person) : held;
  });

  /**
   * A test for work that belongs to the person of this moment. It answers true after another person
   * took this tab over without a reload. A missing session names nobody else.
   */
  takeover(): () => boolean {
    const owner = this.person();
    return () => {
      const person = this.person();
      return person !== null && person !== owner;
    };
  }

  /**
   * Send the confirm of a new preview. It replaces the record of a running job. A confirm without a
   * clear answer stays, and then this sends nothing.
   */
  async confirm(
    preview: AccountPreview,
    typedPhrase: string | null,
  ): Promise<void> {
    const kept = this.pending();
    if (kept && kept.phase !== 'accepted') return;
    await this.send({ preview, typedPhrase }, true);
  }

  /** Repeat a confirm without a clear answer: the same preview ID, digest, and word. */
  async retry(): Promise<void> {
    const kept = this.pending();
    if (kept?.phase !== 'unclear') return;
    await this.send(kept, false);
  }

  /** The job ended, so its record leaves. The record of a later confirm stays. */
  settle(displayId: string): void {
    const kept = this.pending();
    if (kept?.phase === 'accepted' && kept.displayId === displayId)
      this.write(this.person(), null);
  }

  /** A dialog shows the refusal, so the next action prepares a new preview. */
  dismissRefusal(): void {
    if (this.pending()?.phase === 'refused') this.write(this.person(), null);
  }

  private async send(
    {
      preview,
      typedPhrase,
    }: Pick<AccountConfirmation, 'preview' | 'typedPhrase'>,
    first: boolean,
  ): Promise<void> {
    const person = this.person();
    if (!person) return;
    const base = { preview, typedPhrase };
    this.write(person, { ...base, phase: 'sending' });
    const answer = await this.flow.confirm(preview, typedPhrase);
    if (answer.ok)
      this.write(person, {
        ...base,
        phase: 'accepted',
        displayId: answer.displayId,
      });
    else if (answer.refusal && (first || answer.final))
      this.write(person, {
        ...base,
        phase: 'refused',
        refusal: answer.refusal,
        ...(answer.orgUnitPath ? { orgUnitPath: answer.orgUnitPath } : {}),
      });
    // An earlier confirm may have created the job, so only a final refusal ends it.
    else this.write(person, { ...base, phase: 'unclear' });
  }

  private write(
    person: string | null,
    confirmation: AccountConfirmation | null,
  ): void {
    if (!person) return;
    this.held.update((held) => ({ ...held, [person]: confirmation }));
    const key = `${ACCOUNT_CONFIRMATION_PREFIX}${person}`;
    try {
      if (!confirmation || confirmation.phase === 'refused')
        sessionStorage.removeItem(key);
      else {
        const { preview, typedPhrase } = confirmation;
        const displayId =
          confirmation.phase === 'accepted' ? confirmation.displayId : null;
        sessionStorage.setItem(
          key,
          JSON.stringify({ preview, typedPhrase, displayId }),
        );
      }
    } catch {
      // A blocked storage area. This page still holds the confirmation.
    }
  }
}

/**
 * The confirmation that a reload left in this tab. No request of this page is in flight, so a
 * confirm that had no answer reads as unclear. A malformed record holds nothing to repeat.
 */
function stored(person: string): AccountConfirmation | null {
  try {
    const raw = sessionStorage.getItem(
      `${ACCOUNT_CONFIRMATION_PREFIX}${person}`,
    );
    const record = raw ? storedSchema.safeParse(JSON.parse(raw)) : null;
    if (!record?.success || !isAccountPreview(record.data.preview)) return null;
    const { preview, typedPhrase, displayId } = record.data;
    return displayId
      ? { preview, typedPhrase, phase: 'accepted', displayId }
      : { preview, typedPhrase, phase: 'unclear' };
  } catch {
    return null;
  }
}
