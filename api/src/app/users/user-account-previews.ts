import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  deviceUpdateDestinationRefusalSchema,
  userAccountActionsSchema,
  userAccountGoogleRoleSchema,
  userAccountJobReceiptSchema,
  userAccountPreviewSchema,
  userAccountTargetSchema,
  userAccountTargetsPageSchema,
  type SessionResponse,
  type UserAccountActionEntry,
  type UserAccountActions,
  type UserAccountExclusionReason,
  type UserAccountJobItem,
  type UserAccountJobReceipt,
  type UserAccountPreview,
  type UserAccountPreviewAction,
  type UserAccountPreviewConfirmRequest,
  type UserAccountPreviewRequest,
  type UserAccountTarget,
  type UserAccountTargetsPage,
  type UserAccountTargetView,
  type UserAccountValue,
  type UserPredicate,
  type UserSelectionKey,
} from '@campus/application-contracts';
import type { AuthService } from '../auth/auth.service';
import type { DatabaseService } from '../database/database.service';
import { scopeSessionOf } from '../devices/device-updates';
import { entityRead } from '../entity-kit/entity-read';
import {
  coverageTestClause,
  scopeClause,
  type ReadScope,
} from '../entity-kit/entity-scope';
import {
  hasSelection,
  type EntitySelectionState,
  type ParsedEntitySelection,
} from '../entity-kit/entity-selection';
import {
  adder,
  entityScopeTestSql,
  selectionRowsClause,
} from '../entity-kit/entity-sql';
import type { JobStart, JobStartInput } from '../jobs/job-start';
import { jobTargetPaths } from '../jobs/job-target-paths';
import { userCategoryJobId } from './user-category-plans';
import type { UserPreviewFiles } from './user-preview-files';
import { userDescriptor } from './user-query';

/**
 * The account actions of Users S4 (design sections 2, 6, and 8): the preview, its two reads, the
 * confirm, and the action list of one user.
 *
 * One user and a selection share one code path. A selection also needs `users:bulk-actions`. A user
 * without a row of `cc.user_protection` counts as unseen, because a missing row never means "not
 * protected" (migration 087).
 */

/** The actions that a preview accepts. S4-G1 adds Sign out. */
export const USER_ACCOUNT_OPEN_ACTIONS: ReadonlySet<UserAccountPreviewAction> =
  new Set([
    'suspend',
    'reactivate',
    'move-org-unit',
    'require-password-change',
  ]);
const JOB_TYPE = 'userAccountAction';
/** The kind of a summary file. Category plans and value previews share the file store. */
const PREVIEW_KIND = 'user-account-preview';
const PREVIEW_MILLISECONDS = 15 * 60_000;
const USERS_LIMIT = 100_000;
/** The user count of one target file and of one `cc.user_protection` call. */
const CHUNK_USERS = 1000;
const TARGET_FILE_MAX_BYTES = 128 * 1024 * 1024;

type AccountSource = UserAccountPreview['source'];

/** The services that `UsersService` gives to the account actions. */
export interface UserAccountPort {
  readonly auth: Pick<AuthService, 'authorizeCoverage'>;
  readonly database: Pick<DatabaseService, 'transaction'>;
  readonly jobStart: Pick<JobStart, 'create' | 'launch'>;
  /** The stored selection of one grid tab. */
  selection(
    session: SessionResponse,
    key: UserSelectionKey,
  ): Promise<ParsedEntitySelection<UserPredicate>>;
  /** The preview file store, built on first use. */
  files(): UserPreviewFiles;
}

/** The connected customer under the write gate. */
export interface UserAccountConnection {
  readonly customerId: string;
  readonly generation: number;
}

const count = z.number().int().nonnegative();
const summarySchema = z.strictObject({
  kind: z.literal(PREVIEW_KIND),
  createdBy: z.uuid(),
  permissionVersion: z.number().int().positive(),
  scopeRevision: z.number().int().positive(),
  customerId: z.string().min(1),
  generation: z.number().int().positive(),
  preview: userAccountPreviewSchema,
  /** The row counts of each target file, in file order. */
  files: z.array(z.strictObject({ proposed: count, excluded: count })),
});
type AccountSummary = z.infer<typeof summarySchema>;

const cachedUserSchema = z.object({
  user_id: z.string(),
  full_name: z.string().nullable(),
  primary_email: z.string(),
  org_unit_path: z.string(),
  suspended: z.boolean(),
  writable: z.boolean(),
});
type CachedUser = z.infer<typeof cachedUserSchema>;

const protectionSchema = z.object({
  user_id: z.string(),
  connection_account: z.boolean(),
  google_role: userAccountGoogleRoleSchema.nullable(),
  campus_commander_account: z.boolean(),
});
type Protection = z.infer<typeof protectionSchema>;

const actionUserSchema = z.object({
  suspended: z.boolean(),
  writable: z.boolean(),
  resettable: z.boolean(),
  full_administrator: z.boolean(),
});

const outcomeSchema = z.looseObject({ outcome: z.string() });

const unavailable = () =>
  new ServiceUnavailableException({ reason: 'user-preview-unavailable' });
const previewNotFound = () =>
  new NotFoundException({ reason: 'preview-not-found' });
const userNotFound = () =>
  new NotFoundException({ reason: userDescriptor.notFound });
const nothingSelected = () =>
  new UnprocessableEntityException({ reason: 'nothing-selected' });
const destinationRefusal = (orgUnitPath: string | null) =>
  new BadRequestException(
    deviceUpdateDestinationRefusalSchema.parse({
      reason: 'destination-outside-scope',
      orgUnitPath,
    }),
  );

const actorOf = ({ identity }: SessionResponse): [string, number] => [
  identity.id,
  identity.permissionVersion,
];
const targetsFile = (file: number) => `targets${file}.json`;
const isProposed = (row: UserAccountTarget) => row.reason === null;

/** Keep each HTTP answer. SQLSTATE 42501 answers 403, and every other fault answers 503. */
async function answered<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof HttpException) throw error;
    if ((error as { code?: unknown } | null)?.code === '42501')
      throw new ForbiddenException({ reason: 'forbidden' });
    throw unavailable();
  }
}

/** The connection under `cc.user_attribute_writer`. Null means no connection. */
async function writerConnection(
  client: PoolClient,
  session: SessionResponse,
): Promise<UserAccountConnection | null> {
  const row = (
    await client.query(
      'SELECT w.customer_id,w.generation FROM cc.user_attribute_writer($1,$2) w',
      actorOf(session),
    )
  ).rows[0];
  return typeof row?.['customer_id'] === 'string'
    ? {
        customerId: row['customer_id'],
        generation: Number(row['generation']),
      }
    : null;
}

/** The scope decides before the existence, so an outside path never tells whether it exists. */
async function checkDestination(
  client: PoolClient,
  session: SessionResponse,
  customerId: string,
  destination: string,
): Promise<void> {
  const values: unknown[] = [customerId, destination];
  const inside = coverageTestClause(
    { scopeColumn: 'd.org_unit_path' },
    scopeSessionOf(session),
    'users:write',
    values,
  );
  const row = (
    await client.query(
      `SELECT (${inside}) AS inside,EXISTS(SELECT 1 FROM cc.org_units o
          WHERE o.customer_id=$1 AND o.org_unit_path=d.org_unit_path AND o.removed_at IS NULL) AS live
        FROM (VALUES($2::text)) d(org_unit_path)`,
      values,
    )
  ).rows[0];
  if (row?.['inside'] !== true) throw destinationRefusal(destination);
  if (row['live'] !== true)
    throw new ConflictException({ reason: 'destination-not-found' });
}

/** The live users of the selection in the read scope, with the write test of each path. */
async function readUsers(
  client: PoolClient,
  session: SessionResponse,
  scope: ReadScope,
  customerId: string,
  state: EntitySelectionState<UserPredicate>,
  source: AccountSource,
): Promise<CachedUser[]> {
  const values: unknown[] = [customerId];
  const chosen = selectionRowsClause(userDescriptor, state, adder(values));
  const scoped = scopeClause(userDescriptor, scope, values);
  const writable = entityScopeTestSql(
    userDescriptor,
    scopeSessionOf(session),
    source === 'selection'
      ? ['users:write', 'users:bulk-actions']
      : ['users:write'],
    values,
  );
  values.push(USERS_LIMIT + 1);
  const { rows } = await client.query(
    `SELECT u.user_id,u.full_name,u.primary_email,u.org_unit_path,u.suspended,(${writable}) AS writable
      FROM cc.users u
      WHERE u.customer_id=$1 AND u.removed_at IS NULL${scoped ? ` AND ${scoped}` : ''} AND ${chosen}
      ORDER BY u.user_id LIMIT $${values.length}`,
    values,
  );
  return z.array(cachedUserSchema).parse(rows);
}

/** The protection rows by user ID. A fault here answers 503, whatever its code. */
async function readProtection(
  client: PoolClient,
  session: SessionResponse,
  userIds: readonly string[],
): Promise<Map<string, Protection>> {
  const protection = new Map<string, Protection>();
  try {
    for (let start = 0; start < userIds.length; start += CHUNK_USERS) {
      const chunk = userIds.slice(start, start + CHUNK_USERS);
      const { rows } = await client.query(
        `SELECT p.user_id,p.connection_account,p.google_role,p.campus_commander_account
          FROM cc.user_protection($1,$2,$3::jsonb) p`,
        [
          ...actorOf(session),
          JSON.stringify(chunk.map((userId) => ({ userId }))),
        ],
      );
      for (const row of z.array(protectionSchema).parse(rows))
        protection.set(row.user_id, row);
    }
  } catch {
    throw unavailable();
  }
  return protection;
}

/** The first matching reason of design section 2, or null for a proposed user. */
function reasonOf(
  action: UserAccountPreviewAction,
  destination: string | null,
  user: CachedUser,
  protection: Protection,
): UserAccountExclusionReason | null {
  if (!user.writable) return 'outside-write-scope';
  if (protection.connection_account) return 'connection-account';
  if (action === 'suspend' && user.suspended) return 'already-suspended';
  if (action === 'reactivate' && !user.suspended) return 'already-active';
  if (action === 'move-org-unit' && user.org_unit_path === destination)
    return 'already-in-org-unit';
  return null;
}

/** The value that the preview read and the value that the action writes. */
function valuesOf(
  action: UserAccountPreviewAction,
  destination: string | null,
  user: CachedUser,
): [UserAccountValue, UserAccountValue] {
  if (action === 'suspend') return [user.suspended, true];
  if (action === 'reactivate') return [user.suspended, false];
  if (action === 'move-org-unit') return [user.org_unit_path, destination];
  return [null, null];
}

/** One frozen row. The job writes no value for an excluded user, so its new value is null. */
function targetOf(
  action: UserAccountPreviewAction,
  destination: string | null,
  user: CachedUser,
  protection: Protection,
): UserAccountTarget {
  const reason = reasonOf(action, destination, user, protection);
  const [currentValue, newValue] = valuesOf(action, destination, user);
  return userAccountTargetSchema.parse({
    userId: user.user_id,
    userName: user.full_name,
    primaryEmail: user.primary_email,
    orgUnitPath: user.org_unit_path,
    googleRole: action === 'reactivate' ? null : protection.google_role,
    currentValue,
    newValue: reason === null ? newValue : null,
    reason,
  });
}

/** The digest that the confirm names. It covers the request and each complete row. */
export function accountPreviewDigest(
  {
    source,
    action,
    destination,
  }: Pick<UserAccountPreview, 'source' | 'action' | 'destination'>,
  rows: readonly UserAccountTarget[],
): string {
  const hash = createHash('sha256');
  hash.update(JSON.stringify({ source, action, destination }));
  for (const row of rows) hash.update(JSON.stringify(row));
  return hash.digest('hex');
}

/** The answer of each refusal of `cc.begin_user_account_confirm`. */
function confirmRefusal(
  reason: string,
  { expiresAt, destination }: UserAccountPreview,
): HttpException {
  switch (reason) {
    case 'not-found':
      return previewNotFound();
    case 'forbidden':
      return new ForbiddenException({ reason });
    case 'preview-expired':
      return new GoneException({ reason, expiresAt });
    case 'phrase-mismatch':
    case 'nothing-to-update':
      return new UnprocessableEntityException({ reason });
    case 'destination-outside-scope':
      return destinationRefusal(destination);
    case 'scope-changed':
    case 'preview-changed':
    case 'connection-changed':
    case 'destination-not-found':
      return new ConflictException({ reason });
    default:
      return unavailable();
  }
}

export class UserAccounts {
  private readonly port: UserAccountPort;

  constructor(port: UserAccountPort) {
    this.port = port;
  }

  /** The connection of the picker. A person without `users:write` gets 403. */
  async connection(
    session: SessionResponse,
  ): Promise<UserAccountConnection | null> {
    return await answered(() =>
      this.port.database.transaction((client) =>
        writerConnection(client, session),
      ),
    );
  }

  /** Freeze one preview of a selection or of one user. */
  async preview(
    session: SessionResponse,
    request: UserAccountPreviewRequest,
    correlationId: string,
  ): Promise<UserAccountPreview> {
    const { action, destination } = request;
    const source = 'gridId' in request ? 'selection' : 'one-user';
    await this.authorize(session, source, correlationId);
    if (!USER_ACCOUNT_OPEN_ACTIONS.has(action))
      throw new ConflictException({ reason: 'job-type-unavailable' });
    return await answered(async () => {
      const read = await this.port.database.transaction(async (client) => {
        const connection = await writerConnection(client, session);
        // The write gate stays first. A person without `users:read` takes 42501 from this gate.
        const scope =
          connection &&
          (await entityRead<PoolClient, ReadScope | null>(
            userDescriptor,
            client,
            actorOf(session),
            async (_client, _customerId, _generation, held) => held,
            null,
          ));
        if (!connection || !scope)
          throw new ConflictException({ reason: 'connection-required' });
        const { customerId } = connection;
        if (destination !== null)
          await checkDestination(client, session, customerId, destination);
        const state =
          'gridId' in request
            ? await this.selected(session, {
                gridId: request.gridId,
                tabId: request.tabId,
              })
            : { terms: [], additions: [request.userId], exceptions: [] };
        const users = await readUsers(
          client,
          session,
          scope,
          customerId,
          state,
          source,
        );
        const known = new Set([
          ...state.exceptions,
          ...users.map((user) => user.user_id),
        ]);
        const unread = new Set(state.additions.filter((id) => !known.has(id)));
        const selected = users.length + unread.size;
        if (selected === 0) throw nothingSelected();
        if (selected > USERS_LIMIT)
          throw new UnprocessableEntityException({
            reason: 'selection-too-large',
            limit: USERS_LIMIT,
          });
        const protection = await readProtection(
          client,
          session,
          users.map((user) => user.user_id),
        );
        const rows = users.flatMap((user) => {
          const facts = protection.get(user.user_id);
          return facts ? [targetOf(action, destination, user, facts)] : [];
        });
        if (source === 'one-user' && rows.length === 0) throw userNotFound();
        const { now } = (
          await client.query(
            `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`,
          )
        ).rows[0];
        return { connection, selected, rows, now: String(now) };
      });
      return await this.freeze(session, { source, action, destination }, read);
    });
  }

  /** The summary of one preview, for its creator. */
  async byId(
    session: SessionResponse,
    previewId: string,
    correlationId: string,
  ): Promise<UserAccountPreview> {
    return await answered(
      async () =>
        (await this.readable(session, previewId, correlationId)).preview,
    );
  }

  /** One page of the frozen rows, for the creator. The cursor is the position of its first row. */
  async targets(
    session: SessionResponse,
    previewId: string,
    page: { view: UserAccountTargetView; start: number; limit: number },
    correlationId: string,
  ): Promise<UserAccountTargetsPage> {
    return await answered(async () => {
      const { files } = await this.readable(session, previewId, correlationId);
      const { view, start, limit } = page;
      const targets: UserAccountTarget[] = [];
      for (
        let file = Math.floor(start / CHUNK_USERS);
        file < files.length;
        file += 1
      ) {
        // The counts of the summary keep a file without a row of this view closed.
        if (view !== 'all' && files[file][view] === 0) continue;
        const rows = await this.fileRows(previewId, file);
        for (const [index, row] of rows.entries()) {
          const position = file * CHUNK_USERS + index;
          if (position < start) continue;
          if (view !== 'all' && isProposed(row) !== (view === 'proposed'))
            continue;
          if (targets.length === limit)
            return userAccountTargetsPageSchema.parse({
              targets,
              nextCursor: String(position),
            });
          targets.push(row);
        }
      }
      return userAccountTargetsPageSchema.parse({ targets, nextCursor: null });
    });
  }

  /**
   * Confirm one preview: one `UAC-` job, or the receipt of the first confirm. A failed start keeps
   * the job. After `cc.abandon_job`, begin answers `ready` again for the same preview.
   */
  async confirm(
    session: SessionResponse,
    previewId: string,
    { digest, typedPhrase }: UserAccountPreviewConfirmRequest,
    correlationId: string,
  ): Promise<{ receipt: UserAccountJobReceipt; existing: boolean }> {
    return await answered(async () => {
      const summary = await this.owned(session, previewId);
      const { preview, customerId, generation } = summary;
      const { source, action, destination, expiresAt } = preview;
      await this.authorize(session, source, correlationId);
      // Begin holds the access lock, so each target file is read before the transaction.
      const users = await this.proposedRows(summary);
      const jobId = userCategoryJobId(preview.previewId);
      const [actor, version] = actorOf(session);
      const existingJob = (job: Record<string, unknown>) => ({
        receipt: userAccountJobReceiptSchema.parse({
          jobId: job['jobId'],
          displayId: job['displayId'],
        }),
        existing: true,
      });
      let created: {
        creation: Awaited<ReturnType<JobStart['create']>>;
        input: JobStartInput;
      };
      try {
        const result = await this.port.database.transaction(async (client) => {
          const connection = await writerConnection(client, session);
          if (connection?.customerId !== customerId) throw previewNotFound();
          const begin = outcomeSchema.parse(
            (
              await client.query(
                `SELECT cc.begin_user_account_confirm($1::uuid,$2::integer,$3::text,$4::integer,
                  $5::uuid,$6::jsonb,$7::boolean,$8::boolean,$9::text) AS result`,
                [
                  actor,
                  version,
                  customerId,
                  generation,
                  jobId,
                  JSON.stringify({
                    createdBy: summary.createdBy,
                    permissionVersion: summary.permissionVersion,
                    scopeRevision: summary.scopeRevision,
                    source,
                    action,
                    destination,
                    expiresAt,
                  }),
                  digest === preview.digest,
                  users.length > 0,
                  typedPhrase === null ? null : typedPhrase.trim(),
                ],
              )
            ).rows[0]?.['result'],
          );
          if (begin.outcome === 'existing') return existingJob(begin);
          if (begin.outcome !== 'ready')
            throw confirmRefusal(begin.outcome, preview);
          const input: JobStartInput = {
            session,
            jobId,
            customerId,
            type: JOB_TYPE,
            action,
            correlationId,
            ...(await this.jobData(client, summary, users)),
          };
          const creation = await this.port.jobStart.create(client, input);
          const finish = outcomeSchema.parse(
            (
              await client.query(
                `SELECT cc.finish_user_account_confirm($1::uuid,$2::integer,$3::text,$4::uuid,
                  $5::boolean) AS result`,
                [actor, version, customerId, jobId, source === 'selection'],
              )
            ).rows[0]?.['result'],
          );
          if (finish.outcome !== 'finished') throw unavailable();
          return { creation, input };
        });
        if ('receipt' in result) return result;
        created = result;
      } catch (error) {
        // `JobStart.create` holds the SQL error in the cause of its 503.
        const fault = error instanceof HttpException ? error.cause : error;
        if ((fault as { code?: unknown } | undefined)?.code !== '23505')
          throw error;
        const job = await this.port.database.transaction(
          async (client) =>
            (
              await client.query(
                `SELECT j.job_id AS "jobId",j.display_id AS "displayId" FROM cc.jobs j
                  WHERE j.job_id=$1 AND j.customer_id=$2 AND j.type=$3 AND j.deleted_at IS NULL`,
                [jobId, customerId, JOB_TYPE],
              )
            ).rows[0],
        );
        if (!job) throw unavailable();
        return existingJob(job);
      }
      const { creation, input } = created;
      await this.port.jobStart.launch(creation, input);
      return {
        receipt: userAccountJobReceiptSchema.parse({
          jobId: creation.jobId,
          displayId: creation.displayId,
        }),
        existing: false,
      };
    });
  }

  /**
   * Each account action that the person holds for one user, with its refusal. A removed, unknown,
   * outside, or unseen user gives one 404.
   */
  async actions(
    session: SessionResponse,
    userId: string,
    correlationId: string,
  ): Promise<UserAccountActions> {
    await this.port.auth.authorizeCoverage(
      session,
      'users:read',
      correlationId,
    );
    return await answered(() =>
      this.port.database.transaction(async (client) => {
        const row = await entityRead<
          PoolClient,
          Record<string, unknown> | undefined
        >(
          userDescriptor,
          client,
          actorOf(session),
          async (_client, customerId, _generation, scope) => {
            const values: unknown[] = [customerId, userId, session.identity.id];
            const scoped = scopeClause(userDescriptor, scope, values);
            const [writable, resettable] = (
              ['users:write', 'users:reset-password'] as const
            ).map((action) =>
              entityScopeTestSql(
                userDescriptor,
                scopeSessionOf(session),
                [action],
                values,
              ),
            );
            const { rows } = await client.query(
              `SELECT u.suspended,(${writable}) AS writable,(${resettable}) AS resettable,
                  cc.full_platform_administrator($3) AS full_administrator
                FROM cc.users u
                WHERE u.customer_id=$1 AND u.user_id=$2 AND u.removed_at IS NULL${scoped ? ` AND ${scoped}` : ''}`,
              values,
            );
            return rows[0];
          },
          undefined,
        );
        const protection =
          row === undefined
            ? undefined
            : (await readProtection(client, session, [userId])).get(userId);
        if (!protection) throw userNotFound();
        const user = actionUserSchema.parse(row);
        const connection = protection.connection_account
          ? 'connection-account'
          : null;
        const actions: UserAccountActionEntry[] = [];
        if (user.writable)
          for (const action of [
            user.suspended ? 'reactivate' : 'suspend',
            'move-org-unit',
            'sign-out',
            'require-password-change',
          ] as const)
            actions.push({ action, refusal: connection });
        if (user.resettable)
          actions.push({
            action: 'reset-password',
            refusal:
              connection ??
              (protection.google_role !== null
                ? 'google-administrator'
                : protection.campus_commander_account &&
                    !user.full_administrator
                  ? 'campus-commander-account'
                  : null),
          });
        return userAccountActionsSchema.parse({ actions });
      }),
    );
  }

  private async authorize(
    session: SessionResponse,
    source: AccountSource,
    correlationId: string,
  ): Promise<void> {
    const { auth } = this.port;
    await auth.authorizeCoverage(session, 'users:write', correlationId);
    if (source === 'selection')
      await auth.authorizeCoverage(
        session,
        'users:bulk-actions',
        correlationId,
      );
  }

  /** The stored selection. An expired one reads as empty, so its expiry decides first. */
  private async selected(
    session: SessionResponse,
    key: UserSelectionKey,
  ): Promise<EntitySelectionState<UserPredicate>> {
    const { state, expiredAt } = await this.port.selection(session, key);
    if (expiredAt !== null)
      throw new ConflictException({ reason: 'selection-expired', expiredAt });
    if (!hasSelection(userDescriptor, state)) throw nothingSelected();
    return state;
  }

  /** Write the target files and then the summary, so no reader finds a summary without its rows. */
  private async freeze(
    session: SessionResponse,
    request: Pick<UserAccountPreview, 'source' | 'action' | 'destination'>,
    read: {
      connection: UserAccountConnection;
      selected: number;
      rows: UserAccountTarget[];
      now: string;
    },
  ): Promise<UserAccountPreview> {
    const { connection, selected, rows, now } = read;
    const previewId = randomUUID();
    const chunks: UserAccountTarget[][] = [];
    for (let start = 0; start < rows.length; start += CHUNK_USERS)
      chunks.push(rows.slice(start, start + CHUNK_USERS));
    const proposed = rows.filter(isProposed);
    const summary = summarySchema.parse({
      kind: PREVIEW_KIND,
      createdBy: session.identity.id,
      permissionVersion: session.identity.permissionVersion,
      scopeRevision: session.identity.scopeRevision,
      ...connection,
      preview: {
        ...request,
        previewId,
        preparedAt: now,
        expiresAt: new Date(
          Date.parse(now) + PREVIEW_MILLISECONDS,
        ).toISOString(),
        digest: accountPreviewDigest(request, rows),
        selected,
        proposed: proposed.length,
        excluded: selected - proposed.length,
        outside: selected - rows.length,
        googleAdministrators: proposed.filter((row) => row.googleRole !== null)
          .length,
      },
      files: chunks.map((chunk) => {
        const held = chunk.filter(isProposed).length;
        return { proposed: held, excluded: chunk.length - held };
      }),
    });
    const files = this.port.files();
    for (const [file, chunk] of chunks.entries())
      await files.writeJson(
        previewId,
        targetsFile(file),
        chunk,
        TARGET_FILE_MAX_BYTES,
      );
    await files.writeSummary(previewId, summary);
    return summary.preview;
  }

  /** The summary of an account preview, for its creator. Every other file gives one 404. */
  private async owned(
    session: SessionResponse,
    previewId: string,
  ): Promise<AccountSummary> {
    const stored = await this.port.files().readSummary(previewId);
    if (stored?.['kind'] !== PREVIEW_KIND) throw previewNotFound();
    const summary = summarySchema.parse(stored);
    if (summary.createdBy !== session.identity.id) throw previewNotFound();
    return summary;
  }

  /** The summary behind both reads. Every check runs before a target file opens. */
  private async readable(
    session: SessionResponse,
    previewId: string,
    correlationId: string,
  ): Promise<AccountSummary> {
    await this.authorize(session, 'one-user', correlationId);
    const summary = await this.owned(session, previewId);
    const { customerId, preview } = summary;
    await this.port.database.transaction(async (client) => {
      const connection = await writerConnection(client, session);
      if (connection?.customerId !== customerId) throw previewNotFound();
      if (summary.scopeRevision !== session.identity.scopeRevision)
        throw new ConflictException({ reason: 'scope-changed' });
      const row = (
        await client.query(
          `SELECT clock_timestamp()<$1::timestamptz OR EXISTS(SELECT 1 FROM cc.jobs j
              WHERE j.job_id=$2 AND j.customer_id=$3 AND j.type=$4 AND j.deleted_at IS NULL) AS open`,
          [
            preview.expiresAt,
            userCategoryJobId(preview.previewId),
            customerId,
            JOB_TYPE,
          ],
        )
      ).rows[0];
      if (row?.['open'] !== true)
        throw confirmRefusal('preview-expired', preview);
    });
    return summary;
  }

  private async fileRows(
    previewId: string,
    file: number,
  ): Promise<UserAccountTarget[]> {
    return z
      .array(userAccountTargetSchema)
      .parse(
        await this.port
          .files()
          .readJson(previewId, targetsFile(file), TARGET_FILE_MAX_BYTES),
      );
  }

  /** The proposed rows of a preview. Rows that differ from its digest answer 503. */
  private async proposedRows({
    preview,
    files,
  }: AccountSummary): Promise<UserAccountTarget[]> {
    const rows: UserAccountTarget[] = [];
    for (const file of files.keys())
      rows.push(...(await this.fileRows(preview.previewId, file)));
    if (accountPreviewDigest(preview, rows) !== preview.digest)
      throw unavailable();
    return rows.filter(isProposed);
  }

  /** The job file values of S4-W2, with the path and the name of each user at the confirm. */
  private async jobData(
    client: PoolClient,
    { customerId, preview: { source, action, destination } }: AccountSummary,
    users: readonly UserAccountTarget[],
  ): Promise<
    Pick<
      JobStartInput,
      'options' | 'data' | 'targetCount' | 'targetOrgUnitPaths'
    >
  > {
    const settings = (
      await client.query('SELECT cc.job_settings($1) AS result', [customerId])
    ).rows[0]?.['result'];
    const roundSize = z
      .number()
      .int()
      .min(1)
      .max(250)
      .parse(settings?.googleBatchLimit);
    const userIds = users.map((user) => user.userId);
    const { rows } = await client.query(
      `SELECT u.user_id,u.full_name,u.org_unit_path FROM cc.users u
        WHERE u.customer_id=$1 AND u.user_id=ANY($2::text[])`,
      [customerId, userIds],
    );
    const recorded = Object.fromEntries(
      rows.map((row) => [
        String(row['user_id']),
        { orgUnitPath: row['org_unit_path'], name: row['full_name'] },
      ]),
    );
    return {
      options: { source, action, roundSize },
      data: {
        users: users.map(
          (user): UserAccountJobItem => ({
            [user.userId]: {
              primaryEmail: user.primaryEmail,
              action,
              before: user.currentValue,
              after: user.newValue,
            },
          }),
        ),
        recorded,
      },
      targetCount: users.length,
      targetOrgUnitPaths: jobTargetPaths(
        userIds,
        recorded,
        destination === null
          ? {}
          : Object.fromEntries(userIds.map((userId) => [userId, destination])),
      ),
    };
  }
}
