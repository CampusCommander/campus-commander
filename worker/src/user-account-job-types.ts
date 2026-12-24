import {
  userAccountJobItemSchema,
  userAccountPreviewActionSchema,
  type UserAccountPreviewAction,
  type UserAccountValue,
} from '@campus/application-contracts';
import {
  GoogleConnectionError,
  type GoogleUserWriter,
  type UserAccountAnswer,
  type UserAccountRead,
  type UserAccountWriteBody,
} from '@campus/google-connection';
import { z } from 'zod';
import { partFailureCode } from './device-update';
import type { JobItem, JobItemScope, JobTypeDefinition } from './job-types';
import {
  changedUsers,
  entityIdOf,
  userWriteFailure,
  userWriteSteps,
  type UserWriteDependencies,
  type UserWriteOperation,
  type UserWriteRefusal,
  type UserWriteUser,
} from './user-write-steps';

/**
 * The account job type of the Users S4 design (sections 1, 6, 8, 9, and 13). The type
 * `userAccountAction` holds five stored actions and runs the steps of the value job:
 * `updateApiData`, `verifyApiData`, and `updateEntityCache`.
 *
 * Each request holds one fixed field for one user. A request that left without an answer never
 * goes out again. The read-back decides that user. The type refuses the connection account right
 * before each send, because one wrong request there ends the connection to Google.
 */

/** The type key of the account job (S4 design section 1). */
export const USER_ACCOUNT_ACTION_TYPE = 'userAccountAction';

/**
 * The job options that the confirmation writes. `reset-password` is no action of this type, so the
 * schema refuses it.
 */
const accountOptionsSchema = z.strictObject({
  source: z.enum(['selection', 'one-user']),
  action: userAccountPreviewActionSchema,
  roundSize: z.number().int().min(1).max(250),
});
type AccountJobOptions = z.infer<typeof accountOptionsSchema>;

/** The request of one user. */
interface AccountUser extends UserWriteUser {
  /** The one field to write, or null for Sign out, which has no request before S4-G1. */
  readonly body: UserAccountWriteBody | null;
}

/** The Google calls and the cache of the account family. Tests pass doubles. */
export interface UserAccountJobDependencies
  extends Omit<
    UserWriteDependencies<
      AccountUser,
      AccountJobOptions,
      UserAccountAnswer,
      UserAccountRead
    >,
    'writer' | 'reader'
  > {
  readonly writer: Pick<GoogleUserWriter, 'writeAccounts'>;
  readonly reader: Pick<GoogleUserWriter, 'accountReads'>;
}

/**
 * The three actions that change a cached column (S4 design section 9). Each one reads the three
 * columns back, and a read-back that differs proves that Google did not keep the change.
 */
const cachedActions: ReadonlySet<UserAccountPreviewAction> = new Set([
  'suspend',
  'reactivate',
  'move-org-unit',
]);
const cachedFields = ['suspended', 'suspensionReason', 'orgUnitPath'] as const;

/** The fields that the action reads back and records. */
function observedFields(
  action: UserAccountPreviewAction,
): readonly (keyof UserAccountRead)[] {
  return cachedActions.has(action)
    ? cachedFields
    : ['changePasswordAtNextLogin'];
}

/**
 * The one field that the action writes. The item schema holds the type of each value, and Suspend
 * and Reactivate each admit one value.
 */
function bodyOf(
  action: UserAccountPreviewAction,
  after: UserAccountValue,
): UserAccountWriteBody | null {
  if (action === 'suspend' && after === true) return { suspended: true };
  if (action === 'reactivate' && after === false) return { suspended: false };
  if (action === 'move-org-unit' && typeof after === 'string')
    return { orgUnitPath: after };
  if (action === 'require-password-change')
    return { changePasswordAtNextLogin: true };
  if (action === 'sign-out') return null;
  throw new Error('The account job item value does not fit its action.');
}

/** Parse one job item. An item of another action or another shape throws before a request. */
function accountUserOf(
  item: JobItem,
  ordinal: number,
  options: AccountJobOptions,
): AccountUser {
  const [[userId, entry]] = Object.entries(
    userAccountJobItemSchema.parse(item),
  );
  if (entry.action !== options.action)
    throw new Error('The account job item names another action.');
  return {
    ordinal,
    userId,
    primaryEmail: entry.primaryEmail,
    body: bodyOf(entry.action, entry.after),
  };
}

/**
 * The item actions of `userAccountAction` (S4 design section 8). The destination of a move is the
 * path that the request holds, so the scope screen tests exactly the path that Google receives.
 */
function accountItemActions(
  item: JobItem,
  raw: Readonly<Record<string, unknown>>,
): JobItemScope {
  const options = accountOptionsSchema.parse(raw);
  const { body } = accountUserOf(item, 0, options);
  return {
    entity: 'user',
    actions:
      options.source === 'selection'
        ? ['users:write', 'users:bulk-actions']
        : ['users:write'],
    ...(body !== null && 'orgUnitPath' in body
      ? { destination: body.orgUnitPath }
      : {}),
  };
}

/** True when Google holds the one written field with its new value. */
function holds(body: UserAccountWriteBody, observed: UserAccountRead): boolean {
  const [[field, value]] = Object.entries(body);
  return observed[field as keyof UserAccountRead] === value;
}

/**
 * The connection account of each named user (S4 design section 6). The person is the run subject
 * of the execution, with the permission version of this moment. The first part answers no row for
 * another customer, and then no user has a row.
 */
const protectionStatement = `WITH person AS MATERIALIZED (
  SELECT p.id,p.permission_version FROM cc.job_executions e
    JOIN cc.jobs j ON j.job_id=e.job_id
    JOIN cc.application_principals p ON p.id=e.run_subject
    WHERE e.execution_id=$2 AND j.customer_id=$1)
SELECT u.user_id AS "userId",u.connection_account AS "connectionAccount"
  FROM person CROSS JOIN LATERAL
    cc.user_protection(person.id,person.permission_version,$3::jsonb) u`;

/** The account job type definition (S4 design section 1). */
export function userAccountJobTypes(
  dependencies: UserAccountJobDependencies,
): JobTypeDefinition[] {
  const operation: UserWriteOperation<
    AccountUser,
    AccountJobOptions,
    UserAccountAnswer,
    UserAccountRead
  > = {
    options: (raw) => accountOptionsSchema.parse(raw),
    request: accountUserOf,
    refuse: async (users, context) => {
      const answer = await dependencies.database.query(protectionStatement, [
        context.customerId,
        context.executionId,
        JSON.stringify(users.map(({ userId }) => ({ userId }))),
      ]);
      const free = new Set<unknown>();
      const connection = new Set<unknown>();
      for (const row of answer.rows)
        (row['connectionAccount'] === false ? free : connection).add(
          row['userId'],
        );
      const refused = new Map<string, UserWriteRefusal>();
      for (const { userId } of users)
        if (connection.has(userId))
          refused.set(userId, {
            outcome: 'failed',
            failure: 'account-protected',
          });
        // A missing row is a refusal, never "not protected" (migration 087).
        else if (!free.has(userId))
          refused.set(userId, {
            outcome: 'skipped',
            reason: 'permission-changed',
          });
      return refused;
    },
    // A 2xx answer that names no readable user is no refusal of Google.
    partFailure: (failed) =>
      failed.kind === 'invalid-response'
        ? 'invalid-response'
        : partFailureCode(failed),
    compare: (user, observed, { action }, verifiedBy) => {
      const result = {
        ordinal: user.ordinal,
        googleStatus: 200,
        googleReason: null,
        verifiedBy,
      };
      const ownAnswer =
        verifiedBy === 'read-back' ||
        ('userId' in observed && observed.userId === user.userId);
      if (ownAnswer && user.body !== null && holds(user.body, observed))
        return {
          ...result,
          outcome: 'succeeded',
          failure: null,
          reason: null,
          observed: Object.fromEntries(
            observedFields(action).map((field) => [field, observed[field]]),
          ),
        };
      // Only a read-back proves a difference. A user who already chose a new password no longer
      // carries the flag, so the read-back of that action proves none.
      const differs = verifiedBy === 'read-back';
      return {
        ...result,
        outcome: differs && cachedActions.has(action) ? 'failed' : 'unknown',
        failure: 'invalid-response',
        reason: differs ? 'value-differs' : null,
        observed: null,
      };
    },
    cacheWrite: async (success, context) => {
      const { action } = accountOptionsSchema.parse(context.options);
      if (!cachedActions.has(action)) return [];
      // `cc.apply_user_account_job_values` refuses an entry without one of its five fields.
      const entities = success.map((entry) => {
        const userId = entityIdOf(entry);
        const { observedAt, observed } = entry[userId];
        const { suspended, suspensionReason, orgUnitPath } = (observed ??
          {}) as UserAccountRead;
        return { userId, observedAt, suspended, suspensionReason, orgUnitPath };
      });
      const answer = await dependencies.database.query(
        'SELECT cc.apply_user_account_job_values($1,$2,$3,$4::jsonb) AS result',
        [
          context.customerId,
          context.executionId,
          context.batch,
          JSON.stringify(entities),
        ],
      );
      return changedUsers(answer, entities.length);
    },
  };
  return [
    {
      type: USER_ACCOUNT_ACTION_TYPE,
      entityIndex: {},
      dataKey: 'users',
      itemActions: accountItemActions,
      steps: ['updateApiData', 'verifyApiData', 'updateEntityCache'],
      resultStep: 'verifyApiData',
      recordedOutcomeStep: 'updateApiData',
      userWrite: true,
      handlers: {
        ...userWriteSteps(
          {
            ...dependencies,
            writer: {
              send: async (credential, users, signal, beforeSend, onResponse) =>
                await dependencies.writer.writeAccounts(
                  credential,
                  users.map(({ userId, body }) => {
                    // Sign out has no request before S4-G1. The throw comes before the token and
                    // the gate, so nothing leaves the worker.
                    if (body === null)
                      throw new GoogleConnectionError(
                        'delegation-not-authorized',
                      );
                    return { userId, body };
                  }),
                  signal,
                  beforeSend,
                  onResponse,
                ),
            },
            reader: {
              mask: ({ action }) => observedFields(action),
              read: (credential, userIds, mask, signal) =>
                dependencies.reader.accountReads(
                  credential,
                  userIds,
                  mask,
                  signal,
                ),
            },
          },
          operation,
        ),
      },
      executionFailure: userWriteFailure,
    },
  ];
}
