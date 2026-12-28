import {
  USER_PASSWORD_MAX_LENGTH,
  USER_PASSWORD_MIN_LENGTH,
  userAccountRefusalSchema,
  userPasswordResetFailureText,
  type UserAccountRefusal,
} from '@campus/application-contracts';

/**
 * Texts of the password reset of one user (Users S4-F4, states 12 to 15 and 19).
 *
 * They stand beside the texts of S4-F1 so the page and the dialog use one place.
 * The owner approves the drafted strings at sign-off.
 */
export const RESET_PASSWORD_ENTRY_LABEL = 'Reset password';
export const RESET_PASSWORD_ENTRY_SUPPORT = 'Replaces the password now';
export const RESET_PASSWORD_TITLE = 'Reset password';
export const RESET_PASSWORD_INTRO =
  'The new password replaces the present password now.';
export const RESET_PASSWORD_GROUP_LABEL = 'New password';
export const RESET_PASSWORD_AUTO_LABEL = 'Create a password automatically';
export const RESET_PASSWORD_TYPED_LABEL = 'Enter a password';
export const RESET_PASSWORD_FIELD_LABEL = 'Password';
export const RESET_PASSWORD_NEXT_SIGN_IN_LABEL =
  'Ask for a new password at next sign-in';
export const RESET_PASSWORD_CANCEL_LABEL = 'Cancel';
export const RESET_PASSWORD_SUBMIT_LABEL = 'Reset password';
export const RESET_PASSWORD_LENGTH_ERROR = `Enter ${USER_PASSWORD_MIN_LENGTH} to ${USER_PASSWORD_MAX_LENGTH} characters.`;
export const RESET_PASSWORD_CHARACTER_ERROR =
  'Use only English letters, digits, spaces, and common symbols.';
export const RESET_PASSWORD_SAVING_TEXT = 'Saving to Google…';
export const RESET_PASSWORD_CLOSE_LABEL = 'Close';
export const RESET_PASSWORD_DONE_LABEL = 'Done';
export const RESET_PASSWORD_COPIED_TEXT = 'Password copied.';
export const RESET_PASSWORD_COPY_FAILED_TEXT =
  'Clipboard access failed. Select and copy the password.';
export const RESET_PASSWORD_DONE_LINE = 'Google accepted the new password.';
export const RESET_PASSWORD_VALUE_LABEL = 'New password';
export const RESET_PASSWORD_COPY_LABEL = 'Copy password';
export const RESET_PASSWORD_COPY_WARNING =
  'Copy this password now. Campus Commander cannot show it again.';
export const RESET_PASSWORD_NEXT_SIGN_IN_NOTE =
  'Google asks for a new password at the next sign-in.';
export const RESET_PASSWORD_AGAIN_LABEL = 'Reset again';
export const RESET_PASSWORD_UNKNOWN_LEAD = 'The new password is not confirmed';
export const RESET_PASSWORD_UNKNOWN_BODY =
  'Campus Commander does not know if the present password still works. Reset the password again.';
export const RESET_PASSWORD_UNKNOWN_NETWORK = `Google did not answer. ${RESET_PASSWORD_UNKNOWN_BODY}`;
export const RESET_PASSWORD_UNKNOWN_OTHER = `Google did not confirm the new password. ${RESET_PASSWORD_UNKNOWN_BODY}`;
export const RESET_PASSWORD_UNKNOWN_TIMEOUT = `Campus Commander did not answer. ${RESET_PASSWORD_UNKNOWN_BODY}`;
export const RESET_PASSWORD_FAILED_LEAD = 'The password did not change';
export const RESET_PASSWORD_FAILED_FALLBACK =
  'Campus Commander did not accept the request. Reset the password again.';

/** Menu and Failed reasons for a protected user. */
export const RESET_PASSWORD_REFUSAL_TEXT: Readonly<
  Record<UserAccountRefusal, string>
> = {
  'google-administrator': 'This user is a Google administrator.',
  'connection-account':
    'Campus Commander uses this account for the Google connection.',
  'campus-commander-account':
    'This user signs in to Campus Commander. Only a full platform administrator can reset this password.',
};

/** Reasons of a refused menu entry. The first two are approved; the last is drafted. */
export const RESET_PASSWORD_ENTRY_REFUSAL_TEXT: Readonly<
  Record<UserAccountRefusal, string>
> = {
  'google-administrator': 'Not available for Google administrators',
  'connection-account': 'Used for the Google connection',
  'campus-commander-account': 'Only for full platform administrators',
};

/** Texts of a first POST answer of 403, 404, or a 409 other than the refusals. */
export const RESET_PASSWORD_REQUEST_TEXT = {
  forbidden: 'You do not have permission to reset this password.',
  notFound: 'This user is not available.',
  resetRunning:
    'Another password reset for this user is not finished. Wait one minute, then reset the password again.',
  connectionChanged: 'The Google connection changed. Reset the password again.',
  generic:
    'Campus Commander did not accept the request. Reset the password again.',
} as const;

export type ResetPasswordProblem = 'length' | 'characters';

/** Printable ASCII with the space, as the reset contract accepts it. */
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/**
 * Returns the first problem with a typed password, or null when it is valid.
 * Length comes first, then the characters. The value is never trimmed or changed.
 */
export function passwordResetProblem(
  value: string,
): ResetPasswordProblem | null {
  if (
    value.length < USER_PASSWORD_MIN_LENGTH ||
    value.length > USER_PASSWORD_MAX_LENGTH
  ) {
    return 'length';
  }
  if (!PRINTABLE_ASCII.test(value)) return 'characters';
  return null;
}

/** Body of the Unknown state for the answer reason, or for the 45 second timeout. */
export function passwordResetUnknownText(
  reason: string | null,
  timedOut: boolean,
): string {
  if (timedOut) return RESET_PASSWORD_UNKNOWN_TIMEOUT;
  if (reason === 'network-failure') return RESET_PASSWORD_UNKNOWN_NETWORK;
  return RESET_PASSWORD_UNKNOWN_OTHER;
}

/** Body of the Failed state with no refusal, from the contract failure text. */
export function passwordResetFailedText(reason: string | null): string {
  const text =
    reason === null ? null : userPasswordResetFailureText('failed', reason);
  return text ?? RESET_PASSWORD_FAILED_FALLBACK;
}

/** The 57 letters and digits that leave out 0, O, 1, l, and I. */
export const RESET_PASSWORD_ALPHABET =
  'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export const RESET_PASSWORD_LENGTH = 16;

export type PasswordByteSource = (target: Uint8Array<ArrayBuffer>) => void;

/** Draws a fresh byte batch from the browser generator. */
const browserBytes: PasswordByteSource = (target) => {
  crypto.getRandomValues(target);
};

/**
 * Creates a 16-character password from the 57-letter alphabet.
 *
 * Each byte above the largest multiple of 57 (227) gives an uneven choice and
 * is discarded. The value exists only in the returned string.
 */
export function createResetPassword(
  randomBytes: PasswordByteSource = browserBytes,
): string {
  const alphabet = RESET_PASSWORD_ALPHABET;
  const limit = 256 - (256 % alphabet.length);
  const bytes = new Uint8Array(32);
  let generated = '';
  let rounds = 0;
  while (generated.length < RESET_PASSWORD_LENGTH) {
    if (++rounds > 4096) {
      throw new Error('The byte source returned no usable byte.');
    }
    randomBytes(bytes);
    for (const byte of bytes) {
      if (byte >= limit) continue;
      generated += alphabet[byte % alphabet.length];
      if (generated.length === RESET_PASSWORD_LENGTH) break;
    }
  }
  return generated;
}

/** Reads the refusal of a 409 account-protected answer, if it is valid. */
export function resetPasswordRefusal(
  value: unknown,
): UserAccountRefusal | null {
  const parsed = userAccountRefusalSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
