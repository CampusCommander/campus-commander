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

/** One confirm of one user. The preview names no user, so the record carries its user ID. */
export type AccountUserConfirmation = AccountConfirmation & {
  readonly userId: string;
};

const storedSchema = z.strictObject({
  preview: userAccountPreviewSchema,
  typedPhrase: z.string().max(64).nullable(),
  /** The job, or null while no clear answer named it. */
  displayId: z.string().min(1).max(64).nullable(),
});

const storedUserSchema = storedSchema.extend({
  userId: z.string().min(1).max(1024),
});

/**
 * The last confirmation of the account actions. It keeps one record for the selection and one for
 * each user, and survives the dialog and a page reload, so no change is sent twice while its
 * confirm has no clear answer (UI-07). A running job blocks no other action (G17). Each write
 * carries the person who sent the confirm, so a late answer never reaches another person of this
 * tab. The bulk dialog opens only the record of the selection. The details page opens only the
 * record of its user.
 */
@Injectable({ providedIn: 'root' })
export class UserAccountConfirmationStore {
  private readonly auth = inject(AuthStore);
  private readonly flow = inject(UserAccountFlow);

  /** The selection confirmations of this page by person. */
  private readonly held = signal<
    Readonly<Record<string, AccountConfirmation | null>>
  >({});
  /** The user confirmations of this page by person and user ID. */
  private readonly heldUsers = signal<
    Readonly<Record<string, AccountUserConfirmation | null>>
  >({});
  /** The person of this tab. An ended session keeps its person until somebody signs in again. */
  readonly person = computed(
    () =>
      this.auth.session()?.identity.id ?? this.auth.interruptedPrincipalId(),
  );

  /** The selection confirmation of the person of this tab, or null. */
  readonly pending = computed<AccountConfirmation | null>(() => {
    const person = this.person();
    if (!person) return null;
    const held = this.held()[person];
    return held === undefined ? storedSelection(person) : held;
  });

  /** The confirmation of one user for the person of this tab, or null. */
  pendingFor(userId: string): AccountUserConfirmation | null {
    const person = this.person();
    if (!person) return null;
    const slot = userSlot(person, userId);
    const held = this.heldUsers()[slot];
    return held === undefined ? storedUser(person, userId) : held;
  }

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
   * clear answer stays, and then this sends nothing. A null user ID is the selection.
   */
  async confirm(
    preview: AccountPreview,
    typedPhrase: string | null,
    userId: string | null = null,
  ): Promise<void> {
    const source = userId === null ? 'selection' : 'one-user';
    if (preview.source !== source) return;
    if (userId !== null && !userId.trim()) return;
    const kept = userId === null ? this.pending() : this.pendingFor(userId);
    if (kept && kept.phase !== 'accepted') return;
    await this.send({ preview, typedPhrase }, true, userId);
  }

  /** Repeat a confirm without a clear answer: the same preview ID, digest, and word. */
  async retry(userId: string | null = null): Promise<void> {
    const kept = userId === null ? this.pending() : this.pendingFor(userId);
    if (kept?.phase !== 'unclear') return;
    await this.send(kept, false, userId);
  }

  /** The job ended, so its record leaves. The record of a later confirm stays. */
  settle(displayId: string, userId: string | null = null): void {
    const kept = userId === null ? this.pending() : this.pendingFor(userId);
    if (kept?.phase === 'accepted' && kept.displayId === displayId)
      this.write(this.person(), userId, null);
  }

  /** A dialog shows the refusal, so the next action prepares a new preview. */
  dismissRefusal(userId: string | null = null): void {
    const kept = userId === null ? this.pending() : this.pendingFor(userId);
    if (kept?.phase === 'refused') this.write(this.person(), userId, null);
  }

  private async send(
    {
      preview,
      typedPhrase,
    }: Pick<AccountConfirmation, 'preview' | 'typedPhrase'>,
    first: boolean,
    userId: string | null,
  ): Promise<void> {
    const person = this.person();
    if (!person) return;
    const base = { preview, typedPhrase };
    this.write(person, userId, { ...base, phase: 'sending' });
    const answer = await this.flow.confirm(preview, typedPhrase);
    if (answer.ok)
      this.write(person, userId, {
        ...base,
        phase: 'accepted',
        displayId: answer.displayId,
      });
    else if (answer.refusal && (first || answer.final))
      this.write(person, userId, {
        ...base,
        phase: 'refused',
        refusal: answer.refusal,
        ...(answer.orgUnitPath ? { orgUnitPath: answer.orgUnitPath } : {}),
      });
    // An earlier confirm may have created the job, so only a final refusal ends it.
    else this.write(person, userId, { ...base, phase: 'unclear' });
  }

  private write(
    person: string | null,
    userId: string | null,
    confirmation: AccountConfirmation | null,
  ): void {
    if (!person) return;
    if (userId === null) this.writeSelection(person, confirmation);
    else this.writeUser(person, userId, confirmation);
  }

  private writeSelection(
    person: string,
    confirmation: AccountConfirmation | null,
  ): void {
    this.held.update((held) => ({ ...held, [person]: confirmation }));
    const key = selectionKey(person);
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

  private writeUser(
    person: string,
    userId: string,
    confirmation: AccountConfirmation | null,
  ): void {
    const record: AccountUserConfirmation | null = confirmation && {
      ...confirmation,
      userId,
    };
    const slot = userSlot(person, userId);
    this.heldUsers.update((held) => ({ ...held, [slot]: record }));
    const key = userKey(person, userId);
    try {
      if (!record || record.phase === 'refused') sessionStorage.removeItem(key);
      else {
        const { preview, typedPhrase } = record;
        const displayId = record.phase === 'accepted' ? record.displayId : null;
        sessionStorage.setItem(
          key,
          JSON.stringify({ userId, preview, typedPhrase, displayId }),
        );
      }
    } catch {
      // A blocked storage area. This page still holds the confirmation.
    }
  }
}

const selectionKey = (person: string) =>
  `${ACCOUNT_CONFIRMATION_PREFIX}${person}`;

const userKey = (person: string, userId: string) =>
  `${ACCOUNT_CONFIRMATION_PREFIX}${person}.user.${encodeURIComponent(userId)}`;

const userSlot = (person: string, userId: string) => `${person}\u0000${userId}`;

/**
 * The selection confirmation that a reload left in this tab. No request of this page is in
 * flight, so a confirm that had no answer reads as unclear. A malformed record holds nothing to
 * repeat. A record of one user holds nothing for the selection.
 */
function storedSelection(person: string): AccountConfirmation | null {
  try {
    const raw = sessionStorage.getItem(selectionKey(person));
    const record = raw ? storedSchema.safeParse(JSON.parse(raw)) : null;
    if (
      !record?.success ||
      record.data.preview.source !== 'selection' ||
      !isAccountPreview(record.data.preview)
    )
      return null;
    const { preview, typedPhrase, displayId } = record.data;
    return displayId
      ? { preview, typedPhrase, phase: 'accepted', displayId }
      : { preview, typedPhrase, phase: 'unclear' };
  } catch {
    return null;
  }
}

/**
 * The confirmation of one user that a reload left in this tab. The record names the user ID, and
 * its preview carries the source `one-user`.
 */
function storedUser(
  person: string,
  userId: string,
): AccountUserConfirmation | null {
  try {
    const raw = sessionStorage.getItem(userKey(person, userId));
    const record = raw ? storedUserSchema.safeParse(JSON.parse(raw)) : null;
    if (
      !record?.success ||
      record.data.userId !== userId ||
      record.data.preview.source !== 'one-user' ||
      !isAccountPreview(record.data.preview)
    )
      return null;
    const { preview, typedPhrase, displayId } = record.data;
    return displayId
      ? { userId, preview, typedPhrase, phase: 'accepted', displayId }
      : { userId, preview, typedPhrase, phase: 'unclear' };
  } catch {
    return null;
  }
}
