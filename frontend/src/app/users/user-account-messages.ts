import {
  USER_ACCOUNT_CONFIRM_PHRASES,
  userAccountFailureText,
  type JobAccountRow,
  type JobAccountRowsPage,
  type UserAccountExclusionReason,
  type UserAccountPreview,
  type UserAccountPreviewAction,
  type UserAccountRefusal,
  type UserAccountTarget,
  type UserAccountTargetView,
  type UserAccountValue,
} from '@campus/application-contracts';
import { countLabel } from '../count-label';
import { RESET_PASSWORD_ENTRY_REFUSAL_TEXT } from './user-password-reset-messages';
import {
  nothingSelectedText,
  selectionExpiredText,
} from '../entity-kit/entity-messages';
import {
  OUTCOME_LABELS,
  outcomeTone,
  type OutcomeTone,
} from '../jobs/job-detail-fields';
import { accountResultRow } from '../jobs/job-result-fields';
import { bulkPagerText } from './user-attribute-bulk-messages';
import {
  ATTRIBUTE_CONFIRM_UNCERTAIN_HINT,
  ATTRIBUTE_EXCLUDED_LINE,
  ATTRIBUTE_REVIEW_TEXT,
  ATTRIBUTE_SCOPE_CHANGED_TEXT,
  ATTRIBUTE_UNSETTLED_TEXT,
  attributeExcludedCountText,
} from './user-attribute-edit-messages';
import { countText } from './user-attribute-messages';
import { userDescriptor } from './user-descriptor';
import { ADMIN_ROLE_LABELS, STATUS_LABELS } from './user-fields';

/** The account actions of the Bulk Actions menu, in the order of state 01. */
export type AccountBulkAction = UserAccountPreviewAction;

/** The line above the tabs of one review. A move names its destination. */
export type AccountActionLine =
  | string
  | ((destination: string) => string)
  | null;

/** The texts of one action (S4 notes, states 01, 03 to 05, 08, and 09). */
export interface AccountActionText {
  /** The Bulk Actions entry. */
  readonly label: string;
  readonly title: string;
  /** The value columns of the review, or null for an action without a value. */
  readonly columns: {
    readonly current: string;
    readonly next: string;
    /** The current and the new value of one user. */
    readonly values: (target: UserAccountTarget) => readonly [string, string];
  } | null;
  /** The line above the tabs, and its second part in the secondary color. */
  readonly line: AccountActionLine;
  readonly aside: string | null;
  /** The button that sends the confirm: "Suspend 20 users". */
  readonly submit: (proposed: number) => string;
  /** The confirm step with its typed word, or null for an action that confirms in the review. */
  readonly confirm: {
    readonly phrase: string;
    readonly text: readonly string[];
    readonly destructive: boolean;
  } | null;
}

const users = (count: number) => countLabel(count, 'user', 'users');
const statusText = (suspended: UserAccountValue) =>
  STATUS_LABELS[suspended ? 'suspended' : 'active'];
const STATUS_COLUMNS: AccountActionText['columns'] = {
  current: 'Current status',
  next: 'New status',
  values: ({ currentValue, newValue }) => [
    statusText(currentValue),
    statusText(newValue),
  ],
};

export const ACCOUNT_ACTIONS: Readonly<
  Record<AccountBulkAction, AccountActionText>
> = {
  suspend: {
    label: 'Suspend',
    title: 'Suspend users',
    columns: STATUS_COLUMNS,
    line: null,
    aside: null,
    submit: (proposed) => `Suspend ${users(proposed)}`,
    confirm: {
      phrase: USER_ACCOUNT_CONFIRM_PHRASES.suspend,
      text: [
        'Suspended users cannot sign in to Google, and new email does not reach them. Google does not delete their data.',
        'Reactivate restores access.',
      ],
      destructive: true,
    },
  },
  reactivate: {
    label: 'Reactivate',
    title: 'Reactivate users',
    columns: STATUS_COLUMNS,
    line: 'These users can sign in to Google again.',
    aside: null,
    submit: (proposed) => `Reactivate ${users(proposed)}`,
    confirm: null,
  },
  'move-org-unit': {
    label: 'Move to OU',
    title: 'Move to OU',
    columns: {
      current: 'Current organization unit',
      next: 'New organization unit',
      values: ({ orgUnitPath, newValue }) => [
        orgUnitPath,
        typeof newValue === 'string' ? newValue : '',
      ],
    },
    line: (destination) =>
      `These users get the Google settings of ${destination}.`,
    aside: null,
    submit: (proposed) => `Move ${users(proposed)}`,
    confirm: null,
  },
  'sign-out': {
    label: 'Sign out',
    title: 'Sign out users',
    columns: null,
    line: null,
    aside: null,
    submit: (proposed) => `Sign out ${users(proposed)}`,
    confirm: {
      phrase: USER_ACCOUNT_CONFIRM_PHRASES['sign-out'],
      text: [
        'Google signs these users out in every browser and on every device.',
        'Their password stays the same. They sign in again with it.',
      ],
      destructive: false,
    },
  },
  'require-password-change': {
    label: 'Require password change',
    title: 'Require password change',
    columns: {
      current: 'Password now',
      next: 'At next sign-in',
      values: () => ['Stays the same', 'New password required'],
    },
    line: 'The present password works until the next sign-in. Then Google asks for a new password.',
    aside:
      'Reset password is different. It replaces the password now, for one user.',
    submit: (proposed) => `Require password change for ${users(proposed)}`,
    confirm: null,
  },
};

/** The entries of the Bulk Actions menu, in the approved order. Move to OU goes before Sign out. */
export const ACCOUNT_MENU: readonly AccountBulkAction[] = [
  'suspend',
  'reactivate',
  'move-org-unit',
  'sign-out',
  'require-password-change',
];

export const ACCOUNT_FIND_UNIT_LABEL = 'Find an organization unit';
export const ACCOUNT_UNITS_LOADING_TEXT = 'Loading organization units…';

export const ACCOUNT_HELP_LABEL = 'Help for account actions';
export const ACCOUNT_HELP_TITLE = 'Account actions';
export const ACCOUNT_HELP_LINES: readonly string[] = [
  'Suspend blocks sign-in to Google. Google does not delete the data.',
  'Reactivate lets a suspended user sign in again.',
  'Move to OU changes the organization unit and the Google settings that come with it.',
  'Sign out ends every Google session. The password stays the same.',
  'Require password change keeps the present password until the next sign-in. Then Google asks for a new password.',
  'Reset password replaces the password now, for one user.',
];

export const ACCOUNT_CONTINUE_LABEL = 'Continue to confirmation';
export const ACCOUNT_TRY_AGAIN_LABEL = 'Try again';
export const ACCOUNT_NOTHING_PROPOSED_TEXT = 'No user needs this change.';
export const ACCOUNT_ACTIONS_LABEL = 'Actions';
export const ACCOUNT_ACTIONS_FAILED_TEXT = 'The account actions did not load.';
export const ACCOUNT_CONNECTION_REASON = 'Used for the Google connection';
export const ACCOUNT_GOOGLE_ADMIN_WARNING =
  'This user is a Google administrator.';
export const ACCOUNT_SAVE_FAILED_TEXT = 'The change did not save.';
export const ACCOUNT_RESULT_UNCONFIRMED_TEXT = 'The result is not confirmed.';

/** The texts of one action on the user details page (S4-F3). */
export interface AccountUserActionText {
  readonly title: string;
  /** The final button of the confirm, or the Move user button. */
  readonly submit: string;
  /** The confirm body paragraphs. Move to OU shows its change line instead. */
  readonly body: readonly string[];
  /** The success line of the dialog. Move to OU names the destination. */
  readonly success: (name: string, destination: string | null) => string;
  /** The saved line of the Account card. */
  readonly saved: string;
  readonly destructive: boolean;
  /** The support line of the menu entry, when it has one. */
  readonly support: string | null;
}

export const ACCOUNT_USER_ACTIONS: Readonly<
  Record<AccountBulkAction, AccountUserActionText>
> = {
  suspend: {
    title: 'Suspend user',
    submit: 'Suspend user',
    body: [
      'This user cannot sign in to Google, and new email does not reach the user. Google does not delete the data.',
      'Reactivate restores access.',
    ],
    success: (name) => `${name} is suspended.`,
    saved: 'Status saved to Google',
    destructive: true,
    support: null,
  },
  reactivate: {
    title: 'Reactivate user',
    submit: 'Reactivate user',
    body: ['This user can sign in to Google again.'],
    success: (name) => `${name} is active.`,
    saved: 'Status saved to Google',
    destructive: false,
    support: null,
  },
  'move-org-unit': {
    title: 'Move to OU',
    submit: 'Move user',
    body: [],
    success: (name, destination) => `${name} is in ${destination}.`,
    saved: 'Organization unit saved to Google',
    destructive: false,
    support: null,
  },
  'sign-out': {
    title: 'Sign out user',
    submit: 'Sign out user',
    body: [
      'Google signs this user out in every browser and on every device.',
      'The password stays the same. The user signs in again with it.',
    ],
    success: (name) => `Google signed ${name} out.`,
    saved: 'Signed out of Google',
    destructive: false,
    support: null,
  },
  'require-password-change': {
    title: 'Require password change',
    submit: 'Require password change',
    body: [
      'The present password works until the next sign-in. Then Google asks for a new password.',
      'Reset password is different. It replaces the password now, for one user.',
    ],
    success: (name) =>
      `Google asks ${name} for a new password at the next sign-in.`,
    saved: 'Password change required',
    destructive: false,
    support: 'Keeps the password until the next sign-in',
  },
};

/** The change line of Move to OU for one user. */
export function accountMoveUserLine(path: string): string {
  return `This user gets the Google settings of ${path}.`;
}

/** The reason under a menu entry that the API refuses. */
export function accountEntryReason(refusal: UserAccountRefusal): string {
  return (
    RESET_PASSWORD_ENTRY_REFUSAL_TEXT[refusal] ??
    userAccountFailureText('account-protected') ??
    'This account is protected.'
  );
}

/** The saved line of the Account card for one outcome. */
export function accountSavedText(
  action: AccountBulkAction,
  outcome: 'succeeded' | 'failed' | 'unknown' | 'running',
): string {
  if (outcome === 'running') return ATTRIBUTE_UNSETTLED_TEXT;
  if (outcome === 'unknown') return ATTRIBUTE_REVIEW_TEXT;
  if (outcome === 'failed') return ACCOUNT_SAVE_FAILED_TEXT;
  return ACCOUNT_USER_ACTIONS[action].saved;
}

/** "1 selected user", or "25,000 selected users". `bulkSelectedUsersText` writes no separator. */
export function accountSelectedText(selected: number): string {
  return countLabel(selected, 'selected user', 'selected users');
}

/** The subtitle of the dialog: the count, and the destination of Move to OU. */
export function accountSubtitleText(
  selected: number,
  destination: string | null = null,
): string {
  const count = accountSelectedText(selected);
  return destination ? `${count} · ${destination}` : count;
}

/** The chosen line under the destination tree of Move to OU. */
export function accountSelectedPathText(path: string): string {
  return `Selected: ${path}`;
}

/** A destination outside the write access (400 destination-outside-scope). */
export function destinationOutsideText(path: string): string {
  return `You cannot move users to ${path}. Choose an organization unit in your access.`;
}

/** A destination that is no longer in Google (409 destination-not-found). */
export function destinationNotFoundText(path: string): string {
  return `${path} is no longer in Google. Choose another organization unit.`;
}

/** The warning line under the counts of the review. */
export function administratorsText(count: number): string {
  return count === 1
    ? '1 proposed user is a Google administrator. Review this user before you continue.'
    : `${countText(count)} proposed users are Google administrators. Review these users before you continue.`;
}

/** The users that left the read access after the selection. The API names none of them. */
export function outsideText(count: number): string {
  return count === 1
    ? '1 selected user is outside your access and is left out of the job. The list does not show this user.'
    : `${countText(count)} selected users are outside your access and are left out of the job. The list does not show them.`;
}

/** The warning line of the confirm step. */
export function confirmAdministratorsText(count: number): string {
  return count === 1
    ? '1 of these users is a Google administrator.'
    : `${countText(count)} of these users are Google administrators.`;
}

/** The excluded line of the confirm step. */
export function stayOutText(count: number): string {
  return count === 1
    ? '1 excluded user stays out of the job.'
    : `${countText(count)} excluded users stay out of the job.`;
}

/** The pager line of one review view. The All list holds no user outside the access. */
export function reviewPagerText(
  view: UserAccountTargetView,
  preview: Pick<
    UserAccountPreview,
    'selected' | 'proposed' | 'excluded' | 'outside'
  >,
  start: number,
  shown: number,
): string {
  const { selected, proposed, excluded, outside } = preview;
  if (view === 'all')
    return bulkPagerText(start, shown, selected - outside, 'user', 'users');
  if (view === 'proposed')
    return bulkPagerText(
      start,
      shown,
      proposed,
      'proposed change',
      'proposed changes',
    );
  // The excluded count can exceed the rows, so the line names both.
  const range = shown ? `${start}–${start + shown - 1}` : '0';
  return `${range} ${shown === 1 ? 'row' : 'rows'} · ${attributeExcludedCountText(excluded)}`;
}

/** The reasons that these actions can answer. S4-F2 adds the text of the Move reason. */
const EXCLUSION_TEXT: Readonly<
  Partial<Record<UserAccountExclusionReason, string>>
> = {
  'outside-write-scope': ATTRIBUTE_EXCLUDED_LINE,
  'connection-account': 'Excluded · Used for the Google connection',
  'already-suspended': 'Excluded · Already suspended',
  'already-active': 'Excluded · Already active',
  'already-in-org-unit': 'Excluded · Already in this organization unit',
};

/** The reason of a row that stays out of a one-user job. */
export function accountExclusionText(
  reason: UserAccountExclusionReason | null,
): string | null {
  if (!reason) return null;
  return EXCLUSION_TEXT[reason] ?? userAccountFailureText(reason) ?? 'Excluded';
}

/** One rendered row of the review or of the results. */
export interface AccountTableRow {
  readonly userId: string;
  readonly user: string;
  readonly email: string;
  readonly current: string;
  /** The new value, or null for a user that the job does not change. */
  readonly next: string | null;
  /** The reason under the name of an excluded user. */
  readonly excluded: string | null;
  /** The Google role under the name of a proposed administrator. */
  readonly role: string | null;
  readonly outcome: {
    readonly label: string;
    readonly tone: OutcomeTone;
    readonly note: string | null;
  } | null;
}

/** One row of the review (states 03, 09, and 20). */
export function accountReviewRow(
  action: AccountBulkAction,
  target: UserAccountTarget,
): AccountTableRow {
  const { reason, googleRole } = target;
  const [current, next] = ACCOUNT_ACTIONS[action].columns?.values(target) ?? [
    '',
    '',
  ];
  return {
    userId: target.userId,
    user: target.userName ?? target.primaryEmail,
    email: target.primaryEmail,
    current,
    next: reason ? null : next,
    excluded: accountExclusionText(reason),
    role: !reason && googleRole ? ADMIN_ROLE_LABELS[googleRole] : null,
    outcome: null,
  };
}

/** One row of the results. The values and the reason follow the account table of the job page. */
export function accountOutcomeRow(row: JobAccountRow): AccountTableRow {
  const { user, current, next, label, tone, note } = accountResultRow(row);
  return {
    userId: row.userId,
    user,
    email: row.primaryEmail,
    current: current.join(''),
    next: next.join(''),
    excluded: null,
    role: null,
    outcome: { label, tone, note },
  };
}

/** One term of a counts line: "18 Succeeded". */
export interface AccountCountTerm {
  readonly label: string;
  readonly count: number;
  readonly tone: OutcomeTone | '';
}

/** "25 Users = 20 Proposed + 5 Excluded". Excluded shows only above 0. */
export function reviewTerms(
  preview: Pick<UserAccountPreview, 'selected' | 'proposed' | 'excluded'>,
): AccountCountTerm[] {
  const { selected, proposed, excluded } = preview;
  const terms: AccountCountTerm[] = [
    { label: selected === 1 ? 'User' : 'Users', count: selected, tone: '' },
    { label: 'Proposed', count: proposed, tone: '' },
  ];
  if (excluded) terms.push({ label: 'Excluded', count: excluded, tone: '' });
  return terms;
}

/**
 * "20 changes = 18 Succeeded + 1 Failed + 1 Unknown", from the totals of the rows. The progress of
 * the job counts an Unknown and a Cancelled user in `failed` (S4 design section 10).
 */
export function resultTerms(
  totals: JobAccountRowsPage['totals'],
): AccountCountTerm[] {
  const always = ['succeeded', 'failed'] as const;
  const above0 = ['unknown', 'skipped', 'cancelled', 'pending'] as const;
  return [
    {
      label: totals.all === 1 ? 'change' : 'changes',
      count: totals.all,
      tone: '',
    },
    ...[...always, ...above0.filter((outcome) => totals[outcome] > 0)].map(
      (outcome) => ({
        label: OUTCOME_LABELS[outcome],
        count: totals[outcome],
        tone: outcomeTone(outcome),
      }),
    ),
  ];
}

const PREVIEW_UNAVAILABLE_TEXT =
  'Campus Commander could not prepare the preview. Try again.';

/** The answers that refuse a preview or a confirm, with the text of the error step. */
const REFUSAL_TEXT = {
  'selection-expired': selectionExpiredText(userDescriptor),
  'nothing-selected': nothingSelectedText(userDescriptor),
  'selection-too-large':
    'The selection holds more than 100,000 users. Select fewer users.',
  forbidden: 'You do not have permission to change these accounts.',
  'scope-changed': ATTRIBUTE_SCOPE_CHANGED_TEXT,
  'preview-expired': 'The preview expired. Prepare a new preview.',
  'preview-changed': 'The preview changed. Prepare a new preview.',
  'not-connected':
    'Google Workspace is not connected. Open the Google connection and try again.',
  'nothing-to-update': ACCOUNT_NOTHING_PROPOSED_TEXT,
  // The confirm step shows this refusal with the word. An action without a word never gets it.
  'phrase-mismatch': PREVIEW_UNAVAILABLE_TEXT,
  unavailable: PREVIEW_UNAVAILABLE_TEXT,
  // The destination refusals of Move to OU. Each one returns to the destination step.
  'destination-outside-scope': destinationOutsideText,
  'destination-not-found': destinationNotFoundText,
} as const;
export type AccountRefusal = keyof typeof REFUSAL_TEXT;

/** Whether one refusal belongs to the destination step of Move to OU. */
export function isDestinationRefusal(refusal: AccountRefusal): boolean {
  return (
    refusal === 'destination-outside-scope' ||
    refusal === 'destination-not-found'
  );
}

/** The refusals that another preview of the same selection answers again. */
const FINAL_REFUSALS: ReadonlySet<AccountRefusal> = new Set<AccountRefusal>([
  'selection-expired',
  'nothing-selected',
  'selection-too-large',
  'destination-outside-scope',
  'destination-not-found',
]);

/** The text of one refusal, and whether Try again can help. */
export function accountRefusal(
  refusal: AccountRefusal,
  destination = '',
): {
  text: string;
  again: boolean;
} {
  const text = REFUSAL_TEXT[refusal];
  return {
    text: typeof text === 'function' ? text(destination) : text,
    again: !FINAL_REFUSALS.has(refusal),
  };
}

/** A confirm without a clear answer. It does not prove that no job exists. */
export const ACCOUNT_UNCLEAR_TEXT = `Campus Commander did not confirm the job. The job may have started. ${ATTRIBUTE_CONFIRM_UNCERTAIN_HINT}`;
