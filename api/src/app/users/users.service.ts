import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  userAttributeCategoriesSchema,
  userCustomSchemasSchema,
  userFleetStatusSchema,
  userFreshnessSchema,
  userOrgUnitsSchema,
  userPageSchema,
  userSelectionSpecSchema,
  userSyncStateSchema,
  type SessionResponse,
  type UserAttributeCategories,
  type UserAttributeCategoryJobReceipt,
  type UserAttributeCategoryPlan,
  type UserAttributeCategoryPlanConfirmRequest,
  type UserAttributeCategoryPlanRequest,
  type UserAttributeDisposition,
  type UserAttributeEditPreviewRequestShape,
  type UserAttributeJobReceipt,
  type UserAttributePreview,
  type UserAttributePreviewConfirmRequest,
  type UserAttributePreviewRequestShape,
  type UserAttributeTargetsPage,
  type UserDetail,
  type UserFleetStatus,
  type UserFreshness,
  type UserOrgUnit,
  type UserPage,
  type UserPredicate,
  type UserQuery,
  type UserRow,
  type UserSelectionKey,
  type UserSelectionOp,
  type UserSelectionSpec,
  type UserSyncState,
} from '@campus/application-contracts';
import { GoogleUserReader } from '@campus/google-connection';
import { AuthService } from '../auth/auth.service';
import { GoogleConnectionService } from '../auth/google-connection.service';
import { CacheService } from '../cache/cache.service';
import { DatabaseService } from '../database/database.service';
import { logSwallowedError } from '../error-log';
import { OrchestrationService } from '../orchestration/orchestration.service';
import { UserAttributeCategoriesRoute } from './user-attribute-categories';
import {
  UserAttributePreviews,
  USER_ATTRIBUTE_PREVIEW_USERS_LIMIT,
  previewTargetBatches,
  userAttributePreviewBaseSchema,
  type UserAttributePreviewBase,
} from './user-attribute-previews';
import {
  UserCategoryPlans,
  userCategoryPlanBaseSchema,
  type UserCategoryPlanBase,
} from './user-category-plans';
import {
  selectionTargetsSql,
  userDescriptor,
  userFleetStatusSql,
} from './user-query';
import { FULL_ACCESS, scopeSync } from '../entity-kit/entity-scope';
import type { ReadScope } from '../entity-kit/entity-scope';
import { entityRead } from '../entity-kit/entity-read';
import { entityScopedIdsSql } from '../entity-kit/entity-stream';
import {
  EntityBrowse,
  EntityNotFoundError,
  inventory,
} from '../entity-kit/entity-browse';
import { EntityPager } from '../entity-kit/entity-pager';
import { EntityDomainRefresh } from '../entity-kit/entity-domain-refresh';
import { EntityRefresh } from '../entity-kit/entity-refresh';
import { JobStart } from '../jobs/job-start';
import {
  EntitySelectionRefresh,
  type SelectionRefreshAnswer,
} from '../entity-kit/entity-selection-refresh';
import {
  emptySelection,
  readSelection,
  selectionSpec,
  type EntitySelectionState,
  type ParsedEntitySelection,
} from '../entity-kit/entity-selection';
import { userFleetOrgUnits } from './user-fleet-status';

const conflicts = [
  'user-sync-running',
  'connection-changed',
  'credential-changed',
  'user-sync-changed',
  'entity-sync-changed',
];

function translate(error: unknown): never {
  if (error instanceof HttpException) throw error;
  const parsed = z
    .object({ code: z.string(), detail: z.string().optional() })
    .safeParse(error);
  if (parsed.success && parsed.data.code === '42501')
    throw new ForbiddenException({ reason: 'forbidden' });
  if (
    parsed.success &&
    parsed.data.code === 'P0001' &&
    conflicts.includes(parsed.data.detail ?? '')
  )
    throw new ConflictException({ reason: parsed.data.detail });
  throw new ServiceUnavailableException({ reason: 'user-store-unavailable' });
}

/** One stored timestamp, as the preview contract reads it. */
const previewMeasuredAt = (value: unknown): string | null =>
  value instanceof Date
    ? value.toISOString()
    : typeof value === 'string'
      ? value
      : null;

@Injectable()
export class UsersService {
  private readonly reader = new GoogleUserReader();
  private readonly refresh: EntityRefresh;
  private readonly selectionRefresh: EntitySelectionRefresh<
    UserPredicate,
    UserQuery['sort']
  >;
  private readonly categoriesRoute: UserAttributeCategoriesRoute;
  private readonly categoryPlans: UserCategoryPlans;
  private readonly previews: UserAttributePreviews;
  private readonly browse: EntityBrowse<
    UserPredicate,
    UserQuery['sort'],
    UserRow,
    UserDetail
  >;
  readonly pager: EntityPager<
    UserPredicate,
    UserQuery['sort'],
    UserRow,
    UserDetail
  >;
  readonly domainRefresh: EntityDomainRefresh<UserSyncState>;

  constructor(
    private readonly database: DatabaseService,
    private readonly orchestration: OrchestrationService,
    private readonly cache: CacheService,
    private readonly auth: AuthService,
    private readonly connection: GoogleConnectionService,
    jobStart: JobStart,
  ) {
    this.refresh = new EntityRefresh(
      userDescriptor,
      cache,
      jobStart,
      (sql, values) => this.result(sql, values),
    );
    this.selectionRefresh = new EntitySelectionRefresh(
      userDescriptor,
      database,
      cache,
      this.refresh,
    );
    this.pager = new EntityPager(userDescriptor, cache);
    this.browse = new EntityBrowse(userDescriptor, this.pager, cache);
    this.categoriesRoute = new UserAttributeCategoriesRoute({
      connection: (session) =>
        this.read(
          session,
          async (_client, customerId, generation) => ({
            customerId,
            generation,
          }),
          null,
        ),
      cached: (session) => this.categories(session),
      credential: (session, customerId, generation) =>
        this.connection.userReadCredential(session, customerId, generation),
      read: (credential, customerId, signal) =>
        this.reader.categories(credential, customerId, signal),
      store: (session, customerId, categories, readAt) =>
        this.storeCategories(session, customerId, categories, readAt),
    });
    this.domainRefresh = new EntityDomainRefresh<UserSyncState>(
      userDescriptor,
      {
        authorize: (session, customerId, correlationId) =>
          this.auth.authorize(
            session,
            'connection:diagnose',
            { kind: 'district', customerId },
            correlationId,
          ),
        requestSync: (session, current, correlationId) =>
          this.requestSync(session, current, correlationId),
        checkHealth: (
          session,
          customerId,
          generation,
          capabilities,
          correlationId,
        ) =>
          this.connection.checkHealth(
            session,
            { customerId, generation, capabilities },
            correlationId,
          ),
      },
    );
    this.categoryPlans = new UserCategoryPlans({
      base: (session) => this.categoryPlanBase(session),
      authorize: (session, customerId, correlationId) =>
        this.auth.authorize(
          session,
          'users:schema-manage',
          { kind: 'district', customerId },
          correlationId,
        ),
      create: (session, plan) =>
        this.result(
          `SELECT cc.create_user_category_plan($1::uuid,$2::integer,$3::text,$4::integer,
            $5::text,$6::text,$7::text,$8::text,$9::text,$10::jsonb,$11::jsonb,$12::text,
            $13::text,$14::integer) AS result`,
          [
            session.identity.id,
            session.identity.permissionVersion,
            plan.customerId,
            plan.generation,
            plan.kind,
            plan.schemaId,
            plan.baseEtag,
            plan.schemaName,
            plan.displayName,
            plan.body === null ? null : JSON.stringify(plan.body),
            JSON.stringify(plan.changes),
            plan.phrase,
            plan.digest,
            plan.expiresMinutes,
          ],
        ),
      read: (session, planId) =>
        this.result(
          'SELECT cc.read_user_category_plan($1::uuid,$2::integer,$3::uuid) AS result',
          [session.identity.id, session.identity.permissionVersion, planId],
        ),
      confirm: (session, planId, digest, phrase, correlationId) =>
        this.result(
          `SELECT cc.confirm_user_category_plan($1::uuid,$2::integer,$3::uuid,$4::text,
            $5::text,$6::uuid) AS result`,
          [
            session.identity.id,
            session.identity.permissionVersion,
            planId,
            digest,
            phrase,
            correlationId,
          ],
        ),
    });
    this.previews = new UserAttributePreviews({
      base: (session) => this.previewBase(session),
      authorize: (session, customerId, bulk, correlationId) =>
        this.authorizePreview(session, customerId, bulk, correlationId),
      selection: (session, key) => this.parsedSelection(session, key),
      selectionUsers: (session, state) =>
        this.previewSelectionUsers(session, state),
      usersByIds: (session, userIds) =>
        this.previewUsersByIds(session, userIds),
      credential: (session, customerId, generation) =>
        this.connection.userValueCredential(session, customerId, generation),
      userValues: (credential, _customerId, userId, customFieldMask, signal) =>
        this.reader.userValues(credential, userId, customFieldMask, signal),
      create: async (session, preview) => {
        const header = (await this.result(
          `SELECT cc.create_user_attribute_preview($1::uuid,$2::integer,$3::text,
            $4::integer,$5::text,$6::jsonb,$7::jsonb,$8::jsonb,$9::integer) AS result`,
          [
            session.identity.id,
            session.identity.permissionVersion,
            preview.customerId,
            preview.generation,
            preview.source,
            preview.selection === null
              ? null
              : JSON.stringify(preview.selection),
            JSON.stringify(preview.changes),
            JSON.stringify(preview.etags),
            preview.expiresMinutes,
          ],
        )) as Record<string, unknown> | null;
        // A refused create answers forbidden or connection-changed before any target is stored.
        if (!header || header['outcome'] !== 'created') return header;
        const previewId = String(header['previewId']);
        // One bounded batch at a time, so no single SQL argument holds the complete selection
        // (B section 10). A preview without its seal stays unconfirmable.
        for (const batch of previewTargetBatches(preview.targets)) {
          const stored = (await this.result(
            `SELECT cc.append_user_attribute_preview_targets($1::uuid,$2::integer,
              $3::uuid,$4::jsonb) AS result`,
            [
              session.identity.id,
              session.identity.permissionVersion,
              previewId,
              batch,
            ],
          )) as Record<string, unknown> | null;
          if (!stored || stored['outcome'] !== 'stored')
            throw new ServiceUnavailableException({
              reason: 'user-preview-unavailable',
            });
        }
        return this.result(
          `SELECT cc.complete_user_attribute_preview($1::uuid,$2::integer,$3::uuid,
            $4::text) AS result`,
          [
            session.identity.id,
            session.identity.permissionVersion,
            previewId,
            preview.digest,
          ],
        );
      },
      read: (session, previewId) =>
        this.result(
          'SELECT cc.read_user_attribute_preview($1::uuid,$2::integer,$3::uuid) AS result',
          [...this.actor(session), previewId],
        ),
      targets: (session, previewId, disposition, cursor, limit) =>
        this.result(
          `SELECT cc.read_user_attribute_preview_targets($1::uuid,$2::integer,
            $3::uuid,$4::text,$5::integer,$6::text,$7::text,$8::integer) AS result`,
          [
            ...this.actor(session),
            previewId,
            disposition,
            cursor?.ordinal ?? null,
            cursor?.schemaName ?? null,
            cursor?.fieldName ?? null,
            limit,
          ],
        ),
      confirm: (session, previewId, digest, correlationId) =>
        this.result(
          `SELECT cc.confirm_user_attribute_preview($1::uuid,$2::integer,$3::uuid,
            $4::text,$5::uuid) AS result`,
          [...this.actor(session), previewId, digest, correlationId],
        ),
    });
  }

  private actor(session: SessionResponse): [string, number] {
    return [session.identity.id, session.identity.permissionVersion];
  }

  private async result(sql: string, values: unknown[]) {
    try {
      return (await this.database.connection.query(sql, values)).rows[0]?.[
        'result'
      ];
    } catch (error) {
      translate(error);
    }
  }

  /** Require `users:write` and, for a selection preview, `users:bulk-actions` (B section 11). */
  private async authorizePreview(
    session: SessionResponse,
    customerId: string,
    bulk: boolean,
    correlationId: string,
  ): Promise<void> {
    await this.auth.authorize(
      session,
      'users:write',
      { kind: 'district', customerId },
      correlationId,
    );
    if (bulk)
      await this.auth.authorize(
        session,
        'users:bulk-actions',
        { kind: 'district', customerId },
        correlationId,
      );
  }

  /** The cached set under the write gate, with the customer and generation of a preview. */
  private async previewBase(
    session: SessionResponse,
  ): Promise<UserAttributePreviewBase | null> {
    return userAttributePreviewBaseSchema
      .nullable()
      .parse(
        await this.result(
          'SELECT cc.read_user_attribute_preview_base($1,$2) AS result',
          this.actor(session),
        ),
      );
  }

  /** Run one read under the write gate. The gate names the customer of the read. */
  private async writeGate<T>(
    session: SessionResponse,
    run: (
      client: PoolClient,
      customerId: string,
      generation: number,
    ) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.database.transaction(async (client) => {
        const writer = (
          await client.query(
            'SELECT w.customer_id,w.generation FROM cc.user_attribute_writer($1,$2) w',
            this.actor(session),
          )
        ).rows[0];
        const customerId = writer?.['customer_id'];
        if (typeof customerId !== 'string')
          throw new ConflictException({ reason: 'connection-required' });
        return run(client, customerId, Number(writer['generation']));
      });
    } catch (error) {
      translate(error);
    }
  }

  /** The selected users with the cached values that a selection preview freezes. */
  private async previewSelectionUsers(
    session: SessionResponse,
    state: EntitySelectionState<UserPredicate>,
  ): Promise<{
    customerId: string;
    generation: number;
    users: {
      userId: string;
      primaryEmail: string;
      customSchemas: z.infer<typeof userCustomSchemasSchema>;
      observedAt: string | null;
    }[];
  }> {
    return this.writeGate(session, async (client, customerId, generation) => {
      // One extra row tells the route that the selection exceeds the 100,000-user bound (E17).
      const sql = selectionTargetsSql(
        FULL_ACCESS,
        customerId,
        state,
        USER_ATTRIBUTE_PREVIEW_USERS_LIMIT + 1,
      );
      const rows = (await client.query(sql.text, sql.values)).rows;
      return {
        customerId,
        generation,
        users: rows.map((row) => ({
          userId: String(row['user_id']),
          primaryEmail: String(row['primary_email']),
          customSchemas: userCustomSchemasSchema.parse(
            row['custom_schemas'] ?? {},
          ),
          observedAt: previewMeasuredAt(row['last_entity_sync']),
        })),
      };
    });
  }

  /** The cached email of each named user, under the write gate. Unknown IDs are left out. */
  private async previewUsersByIds(
    session: SessionResponse,
    userIds: readonly string[],
  ): Promise<{ userId: string; primaryEmail: string }[]> {
    return this.writeGate(session, async (client, customerId) => {
      const rows = (
        await client.query(
          `SELECT user_id,primary_email FROM cc.users
            WHERE customer_id=$1 AND user_id=ANY($2::text[]) ORDER BY user_id`,
          [customerId, userIds],
        )
      ).rows;
      return rows.map((row) => ({
        userId: String(row['user_id']),
        primaryEmail: String(row['primary_email']),
      }));
    });
  }

  async sync(session: SessionResponse): Promise<UserSyncState | null> {
    return userSyncStateSchema
      .nullable()
      .parse(
        await this.result('SELECT cc.read_user_sync($1,$2) AS result', [
          ...this.actor(session),
        ]),
      );
  }

  /**
   * The read scope of the session (S1 design 3.3, EC11). It runs one gated read and answers its
   * scope. A gated read without a row answers null.
   */
  async readScope(session: SessionResponse): Promise<ReadScope | null> {
    return this.read(
      session,
      async (_client, _customerId, _generation, scope) => scope,
      null,
    );
  }

  /**
   * The sync state under the read scope of the session (S1 design 3.6, item 8). A null sync
   * answers without a statement. A scoped scope counts the in-scope live rows in the same
   * transaction, so `userCount` follows the scope (E13).
   */
  async scopedSync(
    session: SessionResponse,
    sync: UserSyncState | null,
  ): Promise<UserSyncState | null> {
    if (!sync) return sync;
    return this.read(
      session,
      async (client, customerId, _generation, scope) =>
        scopeSync(scope, sync, async (state) =>
          userSyncStateSchema.parse({
            ...state,
            userCount: await this.inScopeCount(client, customerId, scope),
          }),
        ),
      null,
    );
  }

  /**
   * The IDs of one batch that lie inside the scope (S1 design 3.2 and 3.4, EC9). It runs the
   * scoped ID builder once on the pool and answers the returned IDs. The scope path table of each
   * action is the authority of the read, so it runs no gate. A store error reads through
   * `translate` as every other read does.
   */
  async scopedIds(
    scope: ReadScope,
    customerId: string,
    ids: readonly string[],
  ): Promise<readonly string[]> {
    const statement = entityScopedIdsSql(
      userDescriptor,
      scope,
      customerId,
      ids,
    );
    try {
      const answer = await this.database.connection.query(
        statement.text,
        statement.values,
      );
      // The builder selects one ID column, so the row holds the ID alone.
      return answer.rows.map((row) => String(Object.values(row)[0]));
    } catch (error) {
      translate(error);
    }
  }

  /** The live in-scope rows of the entity, read through the page total builder. */
  private async inScopeCount(
    client: PoolClient,
    customerId: string,
    scope: ReadScope,
  ): Promise<number> {
    const totals = await inventory(userDescriptor, scope, client, customerId);
    return Number(totals.total ?? 0);
  }

  /**
   * Refresh Users: start one full user sync. The answer is the visible projection of the request
   * function, so a failure of another person stays hidden, as the device route answers it (S1
   * design 3.9).
   */
  async requestSync(
    session: SessionResponse,
    current: UserSyncState,
    correlationId: string,
  ): Promise<UserSyncState> {
    const syncId = randomUUID();
    const started = userSyncStateSchema.parse(
      await this.result(
        'SELECT cc.request_user_sync($1,$2,$3,$4,$5,$6) AS result',
        [
          ...this.actor(session),
          current.customerId,
          current.generation,
          syncId,
          correlationId,
        ],
      ),
    );
    try {
      await this.orchestration.startUserSync({
        customerId: current.customerId,
        syncId,
        correlationId,
      });
    } catch {
      // A refused abandon keeps the 503 of the start failure. The unclaimed sync expires after
      // two minutes, as at the base (S1 design 3.9, scope item 6).
      try {
        await this.result(
          'SELECT cc.abandon_user_sync($1,$2,$3,$4,$5) AS result',
          [
            ...this.actor(session),
            current.customerId,
            syncId,
            'orchestration-unavailable',
          ],
        );
      } catch (error) {
        logSwallowedError('UsersService', error, correlationId);
      }
      throw new ServiceUnavailableException({
        reason: 'orchestration-unavailable',
      });
    }
    return started;
  }

  /** Re-read the selected users from Google. Removed users stay out of the job. */
  async refreshSelection(
    session: SessionResponse,
    customerId: string,
    key: UserSelectionKey,
    correlationId: string,
  ): Promise<SelectionRefreshAnswer> {
    // The selection refresh takes the scope of one gated read (S1 design 3.3, EC11).
    const scope = await this.readScope(session);
    if (!scope) throw new ConflictException({ reason: 'connection-required' });
    return this.selectionRefresh.request(
      scope,
      session,
      customerId,
      key,
      correlationId,
    );
  }

  /** Check authority and read in one transaction. The check takes no locks. */
  private async read<T>(
    session: SessionResponse,
    run: (
      client: PoolClient,
      customerId: string,
      connectionGeneration: number,
      scope: ReadScope,
    ) => Promise<T>,
    empty: T,
  ): Promise<T> {
    try {
      return await this.database.transaction(async (client) =>
        entityRead(userDescriptor, client, this.actor(session), run, empty),
      );
    } catch (error) {
      translate(error);
    }
  }

  async page(
    session: SessionResponse,
    query: UserQuery,
    correlationId: string,
  ): Promise<UserPage> {
    const read = await this.read(
      session,
      async (client, customerId, connectionGeneration, scope) =>
        this.browse.page(scope, {
          client,
          customerId,
          connectionGeneration,
          actor: this.actor(session),
          query,
          selection: () =>
            query.selection
              ? this.storedSelection(session, query.selection)
              : Promise.resolve(null),
        }),
      null,
    );
    if (!read)
      return {
        rows: [],
        matching: 0,
        total: 0,
        observedAt: null,
        refreshJobId: null,
      };
    // The flow starts after the read transaction closes, so the page never waits on Kestra inside Postgres.
    const refreshJobId = await this.refresh.dispatch(
      session,
      read.customerId,
      read.stale,
      correlationId,
    );
    return userPageSchema.parse({
      rows: read.rows,
      matching: read.matching,
      total: read.total,
      observedAt: read.observedAt,
      refreshJobId,
    });
  }

  async orgUnits(session: SessionResponse): Promise<UserOrgUnit[]> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) =>
        userOrgUnitsSchema.parse(
          await this.browse.orgUnits(scope, client, customerId),
        ),
      [],
    );
  }

  /**
   * The user counts of design section 7.2. The gate and the one statement run in one transaction.
   * A null sync answers the read time and null for every other key.
   */
  async fleetStatus(
    session: SessionResponse,
    sync: UserSyncState | null,
    readAt: Date,
  ): Promise<UserFleetStatus> {
    const unanswered = (state: UserSyncState | null): UserFleetStatus =>
      userFleetStatusSchema.parse({
        sync: state,
        readAt: readAt.toISOString(),
        users: null,
        orgUnits: null,
      });
    // No Google connection answers no counts (design section 11).
    if (!sync) return unanswered(null);
    const answer = await this.read(
      session,
      async (client, customerId, _generation, scope) => {
        // The sync state follows the scope, and the count reads the same transaction (item 8).
        const counted = await scopeSync(scope, sync, async (state) =>
          userSyncStateSchema.parse({
            ...state,
            userCount: await this.inScopeCount(client, customerId, scope),
          }),
        );
        const sql = userFleetStatusSql(scope, customerId);
        const groups = (await client.query(sql.text, sql.values)).rows;
        const sum = (column: string) =>
          groups.reduce((total, row) => total + Number(row[column] ?? 0), 0);
        return userFleetStatusSchema.parse({
          sync: counted,
          readAt: readAt.toISOString(),
          users: {
            total: sum('users'),
            active: sum('active_users'),
            suspended: sum('suspended_users'),
            archived: sum('archived_users'),
            admins: sum('admin_users'),
            adminsWithoutTwoStep: sum('admins_without_two_step'),
          },
          orgUnits: userFleetOrgUnits(
            groups.map((row) => ({
              path: String(row['org_unit_path']),
              ownUsers: Number(row['users'] ?? 0),
            })),
          ),
        });
      },
      null,
    );
    // A connection that closes between the gate and the statement answers the null state.
    return answer ?? unanswered(null);
  }

  async user(session: SessionResponse, userId: string): Promise<UserDetail> {
    const found = await this.read<UserDetail | null>(
      session,
      async (client, customerId, _generation, scope) => {
        try {
          return await this.browse.detail(scope, client, customerId, userId);
        } catch (error) {
          // The base read committed when no row came back: catch only the kit not-found,
          // and let a genuine SQL error keep the rollback path.
          if (error instanceof EntityNotFoundError) return null;
          throw error;
        }
      },
      null,
    );
    // A closed gate answers no row, so this read answers the same built reason as the kit.
    if (!found)
      throw new NotFoundException({ reason: userDescriptor.notFound });
    return found;
  }

  /** Rows for user IDs, Redis first and Postgres for misses (D7). Unknown IDs are left out. */
  async rowsById(
    session: SessionResponse,
    userIds: readonly string[],
  ): Promise<UserRow[]> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) =>
        this.browse.rowsById(scope, client, customerId, userIds),
      [],
    );
  }

  /** Stale users in a result set, and whether a refresh job runs (D11). */
  async freshness(
    session: SessionResponse,
    query: UserQuery,
  ): Promise<UserFreshness> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) =>
        userFreshnessSchema.parse(
          await this.browse.freshness(scope, {
            client,
            customerId,
            query,
            selection: () =>
              query.selection
                ? this.storedSelection(session, query.selection)
                : Promise.resolve(null),
          }),
        ),
      { stale: 0, refreshing: false },
    );
  }

  private async parsedSelection(
    session: SessionResponse,
    key: UserSelectionKey,
  ): Promise<ParsedEntitySelection<UserPredicate>> {
    return readSelection(userDescriptor, this.cache, session.identity.id, key);
  }

  private async storedSelection(
    session: SessionResponse,
    key: UserSelectionKey,
  ): Promise<EntitySelectionState<UserPredicate>> {
    return (await this.parsedSelection(session, key)).state;
  }

  async selection(
    session: SessionResponse,
    key: UserSelectionKey,
  ): Promise<UserSelectionSpec> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) =>
        userSelectionSpecSchema.parse(
          await this.browse.selection(scope, {
            client,
            customerId,
            selection: await this.parsedSelection(session, key),
          }),
        ),
      userSelectionSpecSchema.parse(
        selectionSpec(userDescriptor, emptySelection(userDescriptor), 0, null),
      ),
    );
  }

  async changeSelection(
    session: SessionResponse,
    key: UserSelectionKey,
    ops: UserSelectionOp[],
  ): Promise<UserSelectionSpec> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) =>
        userSelectionSpecSchema.parse(
          await this.browse.changeSelection(scope, {
            client,
            customerId,
            identityId: session.identity.id,
            key,
            ops,
          }),
        ),
      userSelectionSpecSchema.parse(
        selectionSpec(userDescriptor, emptySelection(userDescriptor), 0),
      ),
    );
  }

  /** Rows resolve by user ID. */
  async resolveSelection(
    session: SessionResponse,
    key: UserSelectionKey,
    rowIds: string[],
  ): Promise<Record<string, boolean>> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) =>
        this.browse.resolveSelection(scope, {
          client,
          customerId,
          identityId: session.identity.id,
          key,
          rowIds,
        }),
      {},
    );
  }

  /** The cached category read of B section 10 row 1. Null means no connection. */
  async categories(
    session: SessionResponse,
  ): Promise<UserAttributeCategories | null> {
    return userAttributeCategoriesSchema
      .nullable()
      .parse(
        await this.result(
          'SELECT cc.read_user_attribute_categories($1,$2) AS result',
          this.actor(session),
        ),
      );
  }

  private async storeCategories(
    session: SessionResponse,
    customerId: string,
    categories: unknown,
    readAt: string,
  ): Promise<UserAttributeCategories> {
    return userAttributeCategoriesSchema.parse(
      await this.result(
        'SELECT cc.replace_user_attribute_categories($1,$2,$3,$4,$5) AS result',
        [
          ...this.actor(session),
          customerId,
          JSON.stringify(categories),
          readAt,
        ],
      ),
    );
  }

  /** The tab read of the Custom attributes tab, by the cache rules of B section 9. */
  async attributeCategories(
    session: SessionResponse,
  ): Promise<UserAttributeCategories> {
    return this.categoriesRoute.read(session);
  }

  /** The cached set under the schema-manage gate, with the customer and generation of a plan. */
  private async categoryPlanBase(
    session: SessionResponse,
  ): Promise<UserCategoryPlanBase | null> {
    return userCategoryPlanBaseSchema
      .nullable()
      .parse(
        await this.result(
          'SELECT cc.read_user_category_plan_base($1,$2) AS result',
          this.actor(session),
        ),
      );
  }

  /** Read schemas.list now and replace the cached set (B section 9). */
  async refreshAttributeCategories(
    session: SessionResponse,
  ): Promise<UserAttributeCategories> {
    return this.categoriesRoute.refresh(session);
  }

  /** The plan route of B section 10. It accepts `numericIndexingSpec` in every draft field. */
  async createUserCategoryPlan(
    session: SessionResponse,
    request: UserAttributeCategoryPlanRequest,
    correlationId: string,
  ): Promise<UserAttributeCategoryPlan> {
    return this.categoryPlans.plan(session, request, correlationId);
  }

  /** One category plan, to its creator only. */
  async userCategoryPlan(
    session: SessionResponse,
    planId: string,
    correlationId: string,
  ): Promise<UserAttributeCategoryPlan> {
    return this.categoryPlans.byId(session, planId, correlationId);
  }

  /** Confirm one plan: one `user-schema-change` job or the receipt of the first confirm. */
  async confirmUserCategoryPlan(
    session: SessionResponse,
    planId: string,
    input: UserAttributeCategoryPlanConfirmRequest,
    correlationId: string,
  ): Promise<{
    receipt: UserAttributeCategoryJobReceipt;
    existing: boolean;
  }> {
    return this.categoryPlans.confirm(session, planId, input, correlationId);
  }

  /** Freeze one value preview from a selection key with changes or from an edit list. */
  async createUserAttributePreview(
    session: SessionResponse,
    request:
      | UserAttributePreviewRequestShape
      | UserAttributeEditPreviewRequestShape,
    correlationId: string,
  ): Promise<UserAttributePreview> {
    return this.previews.preview(session, request, correlationId);
  }

  /** One value preview, to its creator only. */
  async userAttributePreview(
    session: SessionResponse,
    previewId: string,
    correlationId: string,
  ): Promise<UserAttributePreview> {
    return this.previews.byId(session, previewId, correlationId);
  }

  /** One page of the frozen rows of a value preview, to its creator only. */
  async userAttributePreviewTargets(
    session: SessionResponse,
    previewId: string,
    disposition: UserAttributeDisposition | null,
    cursor: { ordinal: number; schemaName: string; fieldName: string } | null,
    limit: number,
    correlationId: string,
  ): Promise<UserAttributeTargetsPage> {
    return this.previews.targets(
      session,
      previewId,
      disposition,
      cursor,
      limit,
      correlationId,
    );
  }

  /** Confirm one value preview: one `user-attribute-update` job or the first receipt. */
  async confirmUserAttributePreview(
    session: SessionResponse,
    previewId: string,
    input: UserAttributePreviewConfirmRequest,
    correlationId: string,
  ): Promise<{ receipt: UserAttributeJobReceipt; existing: boolean }> {
    return this.previews.confirm(session, previewId, input, correlationId);
  }
}
