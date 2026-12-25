import type { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';
import type {
  JobFailure,
  UserPasswordResetRequest,
} from '@campus/application-contracts';
import {
  BatchServiceError,
  GoogleBatchService,
  type BatchFailure,
  type BatchHttpClient,
  type BatchOptions,
} from './batch';
import type { DelegatedCredential } from './credential';
import { GoogleConnectionError, failure, scopedClient } from './provider';
import {
  batchEndpoint,
  batchFailure,
  batchResponseLimit,
  directoryPath,
  scopeFor,
} from './users';

/**
 * The Google calls of one password reset (Users S4 design sections 3 and 4). The password is an
 * argument of `sendPasswordReset` and a part of its one request. No field, event, error, or answer
 * of this module holds it.
 */

/** One request of a reset holds one part, so one fixed ID names it. */
const PART_ID = 'reset';

/**
 * No part of a reset repeats. A second `PATCH` can overwrite a later password, and the batch client
 * repeats a part after a fault, after a quota answer, and for a page token in an answer.
 */
const ONE_REQUEST: Partial<BatchOptions> = Object.freeze({
  maxTransientRetries: 0,
  maxQuotaRetries: 0,
  maxPages: 1,
});

const userPath = (userId: string) =>
  `${directoryPath}/users/${encodeURIComponent(userId)}`;

const liveFields =
  'id,primaryEmail,aliases,nonEditableAliases,orgUnitPath,isAdmin,isDelegatedAdmin';
const aliasList = z.array(z.string().max(254)).max(1000).default([]);
/**
 * The live user that decides a reset. Google answers the path, the email, and both flags of every
 * user, so a missing one is an incomplete read. A missing alias list means no alias.
 */
const liveUserResource = z.object({
  id: z.string().min(1).max(128),
  primaryEmail: z.email().max(254),
  aliases: aliasList,
  nonEditableAliases: aliasList,
  orgUnitPath: z.string().min(1).max(4096).startsWith('/'),
  isAdmin: z.boolean(),
  isDelegatedAdmin: z.boolean(),
});
export type PasswordResetUser = Omit<z.infer<typeof liveUserResource>, 'id'>;

const writtenUser = z.object({ id: z.string() });

/** The one change that a reset sends. */
export type PasswordResetChange = Pick<
  UserPasswordResetRequest,
  'userId' | 'password' | 'changeAtNextSignIn'
>;

/** The outcome of one send, with a reason for each outcome except `done`. */
export type PasswordResetAnswer =
  | { readonly outcome: 'done'; readonly reason: null }
  | { readonly outcome: 'failed' | 'unknown'; readonly reason: JobFailure };

/** The code of a thrown error, and nothing else of it. A transport error holds the whole request. */
function codeAlone(error: unknown): GoogleConnectionError {
  if (error instanceof BatchServiceError)
    return new GoogleConnectionError(
      error.code === 'malformed-response'
        ? 'invalid-response'
        : 'request-failed',
    );
  return failure(error);
}

/**
 * True when Google clearly refused the part, so the old password stays. The batch client classes a
 * rare server fault, such as 501 or 520, as `rejected`. Google can apply a change before such a
 * fault, so it proves no refusal.
 */
const refusedByGoogle = (failed: BatchFailure): boolean =>
  ['rejected', 'auth', 'quota', 'not-found'].includes(failed.kind) &&
  failed.status < 500;

/**
 * One client with one token of `user-changes`, for the read and the send of a reset. The client
 * binds the signal to each later request, and it never requests a second token.
 */
export function passwordResetClient(
  credential: DelegatedCredential,
  signal: AbortSignal,
): Promise<OAuth2Client> {
  return scopedClient(
    credential,
    scopeFor('user-changes'),
    signal,
    batchResponseLimit,
  );
}

/**
 * Read the live values of one user as one `users.get` part, or null when Google holds no such user.
 * Every other fault and every incomplete answer throws a `GoogleConnectionError`.
 */
export async function readPasswordResetUser(
  client: BatchHttpClient,
  userId: string,
  signal: AbortSignal,
  batch = new GoogleBatchService(),
): Promise<PasswordResetUser | null> {
  const result = await batch
    .execute<PasswordResetUser>({
      batchUrl: batchEndpoint,
      requests: [
        {
          id: PART_ID,
          method: 'GET',
          path: userPath(userId),
          query: { fields: liveFields },
        },
      ],
      parse: (body) => {
        const { id, ...live } = liveUserResource.parse(body);
        if (id !== userId) throw new GoogleConnectionError('invalid-response');
        return live;
      },
      getClient: async () => client,
      signal,
      options: ONE_REQUEST,
    })
    .catch((error: unknown) => {
      throw codeAlone(error);
    });
  const live = result.succeeded.get(PART_ID)?.[0];
  if (live !== undefined) return live;
  const failed = result.failed.get(PART_ID);
  if (failed === undefined) throw new GoogleConnectionError('invalid-response');
  if (failed.kind === 'not-found') return null;
  throw batchFailure(failed);
}

/**
 * Send the new password of one user as one `users.patch` part, once.
 *
 * `mayLeave` is the last test before the request leaves. Until that test passes, each fault is
 * `failed`, because nothing left. After it, only a clear refusal of Google is `failed`. A missing or
 * unreadable answer is `unknown`, and nothing turns it into `done`.
 *
 * The function never throws. The answer body of Google can repeat the password, so only the outcome
 * and a code leave this function. It registers `onSend` alone, because each other event of the batch
 * client holds the request.
 */
export async function sendPasswordReset(
  client: BatchHttpClient,
  { userId, password, changeAtNextSignIn }: PasswordResetChange,
  signal: AbortSignal,
  mayLeave: () => boolean,
  batch = new GoogleBatchService(),
): Promise<PasswordResetAnswer> {
  let left = false;
  let stopped = false;
  let refused = false;
  let reason: JobFailure;
  try {
    const result = await batch.execute<true>({
      batchUrl: batchEndpoint,
      requests: [
        {
          id: PART_ID,
          method: 'PATCH',
          path: userPath(userId),
          body: { password, changePasswordAtNextLogin: changeAtNextSignIn },
        },
      ],
      parse: (body) => {
        if (writtenUser.parse(body).id !== userId)
          throw new GoogleConnectionError('invalid-response');
        return true;
      },
      getClient: async () => client,
      signal,
      options: ONE_REQUEST,
      onSend: () => {
        stopped = !mayLeave();
        if (stopped) throw new GoogleConnectionError('request-failed');
        left = true;
      },
    });
    if (result.succeeded.has(PART_ID)) return { outcome: 'done', reason: null };
    const failed = result.failed.get(PART_ID);
    if (failed === undefined) reason = 'invalid-response';
    else {
      refused = refusedByGoogle(failed);
      reason =
        failed.kind === 'not-found' ? 'not-found' : batchFailure(failed).code;
    }
  } catch (error) {
    reason = codeAlone(error).code;
  }
  if (left) return { outcome: refused ? 'failed' : 'unknown', reason };
  // The reset itself stopped the send, so no fault of Google or of the network is the reason.
  if (stopped || signal.aborted) reason = 'interrupted';
  return { outcome: 'failed', reason };
}
