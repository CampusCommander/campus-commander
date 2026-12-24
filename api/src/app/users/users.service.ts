import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  USER_ATTRIBUTE_CATEGORY_LIMIT,
  USER_ATTRIBUTE_FIELD_LIMIT,
  userAttributeCategoriesSchema,
  userCustomSchemasSchema,
  userFleetStatusSchema,
  userFreshnessSchema,
  userOrgUnitsSchema,
  userPageSchema,
  userSelectionSpecSchema,
  userSyncStateSchema,
  type Action,
  type SessionResponse,
  type UserAttributeCategories,
  type UserAttributeCategory,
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
import { AuthService } from '../auth/auth.service';
import { GoogleConnectionService } from '../auth/google-connection.service';
import { CacheService } from '../cache/cache.service';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseService } from '../database/database.service';
import { createJobFileStore, type JobFileStore } from '@campus/job-files';
import {
  DeviceOrgUnitTreeRoute,
  readOrgUnitTreeScope,
} from '../devices/device-org-unit-tree';
import { UserAccounts } from './user-account-previews';
import { UserAttributeCategoriesRoute } from './user-attribute-categories';
import {
  UserAttributePreviews,
  USER_ATTRIBUTE_PREVIEW_USERS_LIMIT,
  USER_ATTRIBUTE_TARGETS_LIMIT,
  type PreviewTargetDraft,
  type UserAttributePreviewBase,
  type UserAttributePreviewStore,
  userAttributePreviewBaseSchema,
} from './user-attribute-previews';
import {
  UserCategoryPlans,
  projectCategoryPlan,
  userCategoryJobId,
  userCategoryPlanBaseSchema,
  userCategoryPlanSummarySchema,
  type UserCategoryPlanBase,
  type UserCategoryPlanStore,
  type UserCategoryPlanSummary,
} from './user-category-plans';
import { UserPreviewFiles } from './user-preview-files';
import {
  selectionTargetsSql,
  userDescriptor,
  userFleetStatusSql,
} from './user-query';
import {
  scopeClause,
  scopeCoversDomain,
  scopeSync,
} from '../entity-kit/entity-scope';
import type { ReadScope, ScopeSession } from '../entity-kit/entity-scope';
import {
  entityScopeTestSql,
  type SqlStatement,
} from '../entity-kit/entity-sql';
import { entityRead } from '../entity-kit/entity-read';
import { entityScopedIdsSql } from '../entity-kit/entity-stream';
import {
  EntityBrowse,
  EntityNotFoundError,
  inventory,
} from '../entity-kit/entity-browse';
import { EntityHeld } from '../entity-kit/entity-held';
import { EntityPager } from '../entity-kit/entity-pager';
import { EntityDomainRefresh } from '../entity-kit/entity-domain-refresh';
import { EntityRefresh } from '../entity-kit/entity-refresh';
import { JobStart } from '../jobs/job-start';
import { jobTargetPaths } from '../jobs/job-target-paths';
import { DirectorySync, readOrgUnitCache } from '../jobs/directory-sync';
import { OrchestrationService } from '../orchestration/orchestration.service';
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

/** The disposition counts of one target file or of one preview summary (card 8b B6). */
const USER_VALUE_TARGET_FILE_MAX_BYTES = 128 * 1024 * 1024;
const userValueTargetFileName = (ordinal: number) => `targets${ordinal}.json`;

const dispositionCountsSchema = z.object({
  eligible: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  conflict: z.number().int().nonnegative(),
  excluded: z.number().int().nonnegative(),
});

/** One changed attribute of a frozen preview, as the summary stores it for the worker options. */
const previewFieldSchema = z.object({
  schemaName: z.string().min(1).max(200),
  fieldName: z.string().min(1).max(200),
  fieldType: z.string().min(1).max(64).nullable(),
  multiValued: z.boolean(),
});

/** One frozen target file of a value preview and the disposition counts that it holds. */
const previewTargetFileSchema = z.object({
  ordinal: z.number().int().nonnegative(),
  count: z.number().int().positive(),
  rows: z.number().int().nonnegative(),
  dispositions: z.object({
    targets: dispositionCountsSchema,
    rows: dispositionCountsSchema,
  }),
});

/** One frozen row as a target file stores it (card 8b B6, the base row shape of B section 10). */
const storedPreviewRowSchema = z.object({
  schemaName: z.string().min(1).max(200),
  fieldName: z.string().min(1).max(200),
  currentValue: z.unknown().optional(),
  newValue: z.unknown().optional(),
  disposition: z.enum(['eligible', 'unchanged', 'conflict', 'excluded']),
});

/** One frozen target as a target file stores it. */
const storedPreviewTargetSchema = z.object({
  ordinal: z.number().int().nonnegative(),
  userId: z.string().min(1).max(128),
  primaryEmail: z.string(),
  userName: z.string().nullable().optional(),
  observedAt: z.string().nullable(),
  disposition: z.enum(['eligible', 'unchanged', 'conflict', 'excluded']),
  rows: z.array(storedPreviewRowSchema).min(1),
});

/** The summary file of a value preview. It is the only copy of the preview (Ruling 3, B6). */
const valuePreviewSummarySchema = z.object({
  previewId: z.uuid(),
  customerId: z.string().min(1).max(128),
  createdBy: z.uuid(),
  permissionVersion: z.number().int().positive(),
  scopeRevision: z.number().int().positive(),
  generation: z.number().int().positive(),
  source: z.enum(['selection', 'edit-list']),
  changes: z.array(z.unknown()).nullable(),
  attributeChanges: z.number().int().nonnegative(),
  selected: z.number().int().nonnegative(),
  eligible: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  conflicts: z.number().int().nonnegative(),
  excluded: z.number().int().nonnegative(),
  changeCount: z.number().int().nonnegative(),
  oldestObservedAt: z.string().nullable(),
  preparedAt: z.string(),
  expiresAt: z.string(),
  manifestDigest: z.string(),
  fields: z.array(previewFieldSchema).min(1),
  etags: z.array(
    z.object({
      schemaName: z.string().min(1).max(200),
      etag: z.string().min(1).max(200),
    }),
  ),
  targetFiles: z.array(previewTargetFileSchema),
});

type ValuePreviewSummary = z.infer<typeof valuePreviewSummarySchema>;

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
  /** The account actions: the previews, their confirm, and the action list of one user. */
  readonly accounts: UserAccounts;
  /** The destination picker of Move to OU. It needs no device permission. */
  readonly accountOrgUnits: DeviceOrgUnitTreeRoute;
  private held?: EntityHeld;
  private heldStore?: Promise<JobFileStore>;

  constructor(
    private readonly database: DatabaseService,
    // The old full sync flow starts are gone (slice 7b). The dependency keeps its position so a
    // caller that passes the original arguments still builds the service.
    _orchestration: OrchestrationService,
    private readonly cache: CacheService,
    private readonly auth: AuthService,
    private readonly connection: GoogleConnectionService,
    private readonly jobStart: JobStart,
    private readonly previewFiles?: UserPreviewFiles,
    private readonly configuration?: ConfigurationService,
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
    const directory = new DirectorySync({
      database,
      cache,
      jobStart,
      type: 'userSchemaSync',
    });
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
      startStale: async (session, customerId, correlationId) => {
        await directory.startStale(session, customerId, correlationId);
      },
      refresh: (session, customerId, correlationId, deadlineMilliseconds) =>
        directory.refresh(
          session,
          customerId,
          correlationId,
          deadlineMilliseconds,
        ),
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
      authorize: async (session, _customerId, correlationId) => {
        await this.auth.authorizeCoverage(
          session,
          'users:schema-manage',
          correlationId,
        );
      },
      create: (session, plan) => this.writeCategoryPlan(session, plan),
      read: (session, planId) => this.readCategoryPlan(session, planId),
      confirm: (session, planId, digest, phrase, correlationId) =>
        this.confirmCategoryPlan(
          session,
          planId,
          digest,
          phrase,
          correlationId,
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
      editValues: (session, userIds, customFieldMask) =>
        this.previewEditValues(session, userIds, customFieldMask),
      create: (session, preview) => this.writeValuePreview(session, preview),
      read: (session, previewId, compareScope) =>
        this.readValuePreview(session, previewId, compareScope),
      targets: (session, previewId, disposition, cursor, limit) =>
        this.readValuePreviewTargets(
          session,
          previewId,
          disposition,
          cursor,
          limit,
        ),
      confirm: (session, previewId, digest, correlationId) =>
        this.confirmValuePreview(session, previewId, digest, correlationId),
    });
    this.accounts = new UserAccounts({
      auth,
      database,
      jobStart,
      selection: (session, key) => this.parsedSelection(session, key),
      files: () => this.previewFileStore(),
    });
    const orgUnits = new DirectorySync({ database, cache, jobStart });
    this.accountOrgUnits = new DeviceOrgUnitTreeRoute({
      connection: (session) => this.accounts.connection(session),
      authorize: async (session, _customerId, correlationId) => {
        await auth.authorizeCoverage(session, 'users:write', correlationId);
      },
      tree: (customerId) =>
        readOrgUnitCache({ connection: database.connection }, customerId),
      refresh: (session, customerId, correlationId, deadlineMilliseconds) =>
        orgUnits.refresh(
          session,
          customerId,
          correlationId,
          deadlineMilliseconds,
        ),
      startStale: (session, customerId, correlationId) =>
        orgUnits.startStale(session, customerId, correlationId),
      scope: (session, paths) =>
        readOrgUnitTreeScope(database.connection, session, paths, {
          read: 'users:read',
          write: 'users:write',
        }),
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

  /** Require coverage of `users:write` and, for a selection preview, `users:bulk-actions`. */
  private async authorizePreview(
    session: SessionResponse,
    _customerId: string,
    bulk: boolean,
    correlationId: string,
  ): Promise<void> {
    await this.auth.authorizeCoverage(session, 'users:write', correlationId);
    if (bulk)
      await this.auth.authorizeCoverage(
        session,
        'users:bulk-actions',
        correlationId,
      );
  }

  /** The session shape of the scope test in `entityScopeTestSql`. */
  private sessionScope(session: SessionResponse): ScopeSession {
    return {
      principalId: session.identity.id,
      revision: session.identity.scopeRevision,
      assetCoverage: session.identity.assetCoverage,
    };
  }

  /** The cached set under the write gate, with the customer and generation of a preview. */
  private async previewBase(
    session: SessionResponse,
  ): Promise<UserAttributePreviewBase | null> {
    return userAttributePreviewBaseSchema
      .nullable()
      .parse(
        await this.result(
          'SELECT cc.read_user_value_preview_base($1,$2) AS result',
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
      scope: ReadScope,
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
        // The write gate stays first. The read scope of entityRead follows it, so a person
        // without coverage of `users:read` gets 403 before any row reads.
        let entered = false;
        const read = await entityRead(
          userDescriptor,
          client,
          this.actor(session),
          async (readClient, readCustomerId, readGeneration, scope) => {
            entered = true;
            return run(readClient, readCustomerId, readGeneration, scope);
          },
          null,
        );
        if (!entered)
          throw new ConflictException({ reason: 'connection-required' });
        return read as T;
      });
    } catch (error) {
      translate(error);
    }
  }

  /**
   * The edit reads of one preview: the read scope of entityRead and the write test of each row.
   * An action without a coverage entry fails the write test in the SQL clause itself.
   */
  private editReadSql(
    session: SessionResponse,
    customerId: string,
    scope: ReadScope,
    userIds: readonly string[],
    columns: string,
    writeActions: readonly Action[],
  ): { statement: SqlStatement; wholeDomain: boolean } {
    const values: unknown[] = [customerId, userIds];
    const scoped = scopeClause(userDescriptor, scope, values);
    const writeTest = entityScopeTestSql(
      userDescriptor,
      this.sessionScope(session),
      writeActions,
      values,
    );
    const wholeDomain = scopeCoversDomain(scope);
    // A scoped person counts every explicit ID that the read does not return, so a deleted
    // user leaves the read like an unknown or an outside user. A whole-domain person keeps
    // the today answer, including a removed row.
    const live = wholeDomain ? '' : ' AND u.removed_at IS NULL';
    return {
      wholeDomain,
      statement: {
        text: `SELECT ${columns},NOT (${writeTest}) AS outside_write_scope
          FROM cc.users u
          WHERE u.customer_id=$1 AND u.user_id=ANY($2::text[])${scoped ? ` AND ${scoped}` : ''}${live}
          ORDER BY u.user_id`,
        values,
      },
    };
  }

  /** The explicit IDs of a selection that the scoped read does not return (the M2 count). */
  private outsideSelectionCount(
    scope: ReadScope,
    returned: ReadonlySet<string>,
    state: EntitySelectionState<UserPredicate>,
  ): number {
    if (scopeCoversDomain(scope)) return 0;
    const exceptions = new Set(state.exceptions);
    let count = 0;
    for (const id of state.additions)
      if (!exceptions.has(id) && !returned.has(id)) count += 1;
    return count;
  }

  /** The selected users with the cached values that a selection preview freezes. */
  private async previewSelectionUsers(
    session: SessionResponse,
    state: EntitySelectionState<UserPredicate>,
  ): Promise<{
    customerId: string;
    generation: number;
    outsideCount: number;
    users: {
      userId: string;
      primaryEmail: string;
      customSchemas: z.infer<typeof userCustomSchemasSchema>;
      observedAt: string | null;
      outsideWriteScope: boolean;
    }[];
  }> {
    return this.writeGate(
      session,
      async (client, customerId, generation, scope) => {
        // One extra row tells the route that the selection exceeds the 100,000-user bound (E17).
        const sql = selectionTargetsSql(
          scope,
          customerId,
          state,
          USER_ATTRIBUTE_PREVIEW_USERS_LIMIT + 1,
          this.sessionScope(session),
        );
        const rows = (await client.query(sql.text, sql.values)).rows;
        const names = new Map<string, string | null>();
        const ids = rows.map((row) => String(row['user_id']));
        if (ids.length > 0) {
          const nameRows = (
            await client.query(
              `SELECT user_id,full_name FROM cc.users
              WHERE customer_id=$1 AND user_id=ANY($2::text[])`,
              [customerId, ids],
            )
          ).rows;
          for (const row of nameRows)
            names.set(
              String(row['user_id']),
              row['full_name'] == null ? null : String(row['full_name']),
            );
        }
        return {
          customerId,
          generation,
          outsideCount: this.outsideSelectionCount(scope, new Set(ids), state),
          users: rows.map((row) => {
            const userId = String(row['user_id']);
            return {
              userId,
              primaryEmail: String(row['primary_email']),
              userName: names.get(userId) ?? null,
              customSchemas: userCustomSchemasSchema.parse(
                row['custom_schemas'] ?? {},
              ),
              observedAt: previewMeasuredAt(row['last_entity_sync']),
              outsideWriteScope: row['outside_write_scope'] === true,
            };
          }),
        };
      },
    );
  }

  /** The cached email and name of each named user, under the write gate and read scope. */
  private async previewUsersByIds(
    session: SessionResponse,
    userIds: readonly string[],
  ): Promise<{
    wholeDomain: boolean;
    users: {
      userId: string;
      primaryEmail: string;
      userName: string | null;
      outsideWriteScope: boolean;
    }[];
  }> {
    return this.writeGate(
      session,
      async (client, customerId, _generation, scope) => {
        const { statement, wholeDomain } = this.editReadSql(
          session,
          customerId,
          scope,
          userIds,
          'u.user_id,u.primary_email,u.full_name',
          ['users:write'],
        );
        const rows = (await client.query(statement.text, statement.values))
          .rows;
        return {
          wholeDomain,
          users: rows.map((row) => ({
            userId: String(row['user_id']),
            primaryEmail: String(row['primary_email']),
            userName:
              row['full_name'] == null ? null : String(row['full_name']),
            outsideWriteScope: row['outside_write_scope'] === true,
          })),
        };
      },
    );
  }

  /**
   * The edit-preview seam of owner question 1 (Ruling 6, design 7.3). It reads the stored
   * custom schemas of `cc.users` under the write gate and the read scope, and makes no Google
   * call. A scoped person reads live users only. Rows that the read does not return leave the
   * map, so the caller counts them without naming them.
   */
  private async previewEditValues(
    session: SessionResponse,
    userIds: readonly string[],
    customFieldMask: readonly string[],
  ): Promise<{
    wholeDomain: boolean;
    values: Map<
      string,
      {
        customSchemas: z.infer<typeof userCustomSchemasSchema>;
        outsideWriteScope: boolean;
      }
    >;
  }> {
    return this.writeGate(
      session,
      async (client, customerId, _generation, scope) => {
        const { statement, wholeDomain } = this.editReadSql(
          session,
          customerId,
          scope,
          userIds,
          'u.user_id,u.custom_schemas',
          ['users:write'],
        );
        const rows = (await client.query(statement.text, statement.values))
          .rows;
        const mask = new Set(customFieldMask);
        const values = new Map<
          string,
          {
            customSchemas: z.infer<typeof userCustomSchemasSchema>;
            outsideWriteScope: boolean;
          }
        >();
        for (const row of rows) {
          const parsed = userCustomSchemasSchema.parse(
            row['custom_schemas'] ?? {},
          );
          const masked: Record<string, Record<string, unknown>> = {};
          for (const [schemaName, schema] of Object.entries(parsed))
            if (mask.has(schemaName))
              masked[schemaName] = schema as Record<string, unknown>;
          values.set(String(row['user_id']), {
            customSchemas: userCustomSchemasSchema.parse(masked),
            outsideWriteScope: row['outside_write_scope'] === true,
          });
        }
        return { wholeDomain, values };
      },
    );
  }

  /** The preview file store, built lazily by the API module (Ruling 3, B6). */
  private previewFileStore(): UserPreviewFiles {
    if (!this.previewFiles)
      throw new ServiceUnavailableException({
        reason: 'user-preview-unavailable',
      });
    return this.previewFiles;
  }

  /** One result object of a preview transaction statement. */
  private previewStatementResult(value: unknown): Record<string, unknown> {
    const parsed = z.record(z.string(), z.unknown()).safeParse(value);
    if (!parsed.success)
      throw new ServiceUnavailableException({
        reason: 'user-preview-unavailable',
      });
    return parsed.data;
  }

  /** The database clock of one value preview summary (Ruling 3). */
  private async previewClock(): Promise<string> {
    const now = await this.result(
      `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS result`,
      [],
    );
    if (typeof now !== 'string' || Number.isNaN(Date.parse(now)))
      throw new ServiceUnavailableException({
        reason: 'user-preview-unavailable',
      });
    return now;
  }

  /** The client projection of a value preview summary (the base contract of B section 10). */
  private previewProjection(
    summary: ValuePreviewSummary,
  ): Record<string, unknown> {
    return {
      previewId: summary.previewId,
      source: summary.source,
      changes: summary.source === 'selection' ? summary.changes : null,
      attributeChanges: summary.attributeChanges,
      selected: summary.selected,
      eligible: summary.eligible,
      unchanged: summary.unchanged,
      conflicts: summary.conflicts,
      excluded: summary.excluded,
      oldestObservedAt: summary.oldestObservedAt,
      preparedAt: summary.preparedAt,
      expiresAt: summary.expiresAt,
      manifestDigest: summary.manifestDigest,
    };
  }

  /** Read and validate one value preview summary file. Null means the file does not exist. */
  private async loadValuePreviewSummary(
    previewId: string,
  ): Promise<ValuePreviewSummary | null> {
    let raw: Record<string, unknown> | null;
    try {
      raw = await this.previewFileStore().readSummary(previewId);
    } catch {
      throw new ServiceUnavailableException({
        reason: 'user-preview-unavailable',
      });
    }
    if (raw === null) return null;
    const parsed = valuePreviewSummarySchema.safeParse(raw);
    if (!parsed.success || parsed.data.previewId !== previewId)
      throw new ServiceUnavailableException({
        reason: 'user-preview-unavailable',
      });
    return parsed.data;
  }

  /** Whether the value preview already holds its derived job row (Ruling 7). */
  private async valuePreviewHasJob(
    summary: ValuePreviewSummary,
  ): Promise<boolean> {
    const existing = await this.result(
      'SELECT 1 AS result FROM cc.jobs WHERE job_id=$1 AND customer_id=$2 AND type=$3 AND deleted_at IS NULL',
      [
        userCategoryJobId(summary.previewId),
        summary.customerId,
        'userAttributeUpdate',
      ],
    );
    return existing !== undefined;
  }

  /** Whether an unconfirmed value preview reached its expiry on the database clock. */
  private async valuePreviewExpired(
    summary: ValuePreviewSummary,
  ): Promise<boolean> {
    const expired = await this.result(
      'SELECT (clock_timestamp()>=($1::text)::timestamptz) AS result',
      [summary.expiresAt],
    );
    if (expired !== true) return false;
    return !(await this.valuePreviewHasJob(summary));
  }

  /** The receipt of one value job, from its summary file (B6, B section 7.2). */
  private valueReceipt(
    summary: ValuePreviewSummary,
    jobId: string,
    displayId: string,
  ): UserAttributeJobReceipt {
    return {
      jobId,
      displayId,
      status: 'accepted',
      userCount: summary.eligible,
      changeCount: summary.changeCount,
    };
  }

  /** The existing value job of a preview, for a concurrent confirm or a replay. */
  private async existingValueJob(
    jobId: string,
    customerId: string,
  ): Promise<{ jobId: string; displayId: string } | null> {
    const value = await this.result(
      `SELECT jsonb_build_object('jobId',j.job_id,'displayId',j.display_id) AS result
        FROM cc.jobs j WHERE j.job_id=$1 AND j.customer_id=$2 AND j.type=$3 AND j.deleted_at IS NULL`,
      [jobId, customerId, 'userAttributeUpdate'],
    );
    const parsed = z
      .object({ jobId: z.string(), displayId: z.string() })
      .safeParse(value);
    return parsed.success ? parsed.data : null;
  }

  /** One target as its file stores it, with rows in attribute order (B section 10). */
  private storedTargetForFile(target: PreviewTargetDraft) {
    return {
      ordinal: target.ordinal,
      userId: target.userId,
      primaryEmail: target.primaryEmail,
      ...(target.userName !== undefined ? { userName: target.userName } : {}),
      observedAt: target.observedAt,
      disposition: target.disposition,
      rows: [...target.rows]
        .sort((left, right) =>
          `${left.schemaName}\u0000${left.fieldName}` <
          `${right.schemaName}\u0000${right.fieldName}`
            ? -1
            : `${left.schemaName}\u0000${left.fieldName}` >
                `${right.schemaName}\u0000${right.fieldName}`
              ? 1
              : 0,
        )
        .map((row) => ({
          schemaName: row.schemaName,
          fieldName: row.fieldName,
          currentValue: row.currentValue ?? null,
          newValue: row.newValue ?? null,
          disposition: row.disposition,
        })),
    };
  }

  /**
   * Write the summary and target files of one value preview (Ruling 3, B6). PostgreSQL stores no
   * preview row. The target files link into place before the summary, so a reader never sees a
   * summary without its targets.
   */
  private async writeValuePreview(
    session: SessionResponse,
    preview: UserAttributePreviewStore,
  ): Promise<unknown> {
    const fresh = await this.previewBase(session);
    if (!fresh) return { outcome: 'connection-changed' };
    if (
      fresh.customerId !== preview.customerId ||
      fresh.generation !== preview.generation
    )
      return { outcome: 'connection-changed' };
    const preparedAt = await this.previewClock();
    const expiresAt = new Date(
      Date.parse(preparedAt) + preview.expiresMinutes * 60_000,
    ).toISOString();
    const targets = preview.targets;
    const counts = { eligible: 0, unchanged: 0, conflict: 0, excluded: 0 };
    const rowCounts = { eligible: 0, unchanged: 0, conflict: 0, excluded: 0 };
    const changes = new Set<string>();
    let oldestObservedAt: string | null = null;
    let oldestTime: number | null = null;
    for (const target of targets) {
      counts[target.disposition] += 1;
      for (const row of target.rows) {
        rowCounts[row.disposition] += 1;
        if (row.disposition === 'eligible')
          changes.add(`${row.schemaName}\u0000${row.fieldName}`);
      }
      if (target.disposition === 'eligible' && target.observedAt !== null) {
        const at = Date.parse(target.observedAt);
        if (Number.isFinite(at) && (oldestTime === null || at < oldestTime)) {
          oldestTime = at;
          oldestObservedAt = target.observedAt;
        }
      }
    }
    const attributeChanges = rowCounts.eligible;
    const targetFiles: ValuePreviewSummary['targetFiles'] = [];
    const previewId = randomUUID();
    const storedFiles: { ordinal: number; targets: unknown[] }[] = [];
    for (
      let index = 0;
      index < targets.length;
      index += USER_ATTRIBUTE_TARGETS_LIMIT
    ) {
      const chunk = targets.slice(index, index + USER_ATTRIBUTE_TARGETS_LIMIT);
      const fileCounts = {
        eligible: 0,
        unchanged: 0,
        conflict: 0,
        excluded: 0,
      };
      const fileRowCounts = {
        eligible: 0,
        unchanged: 0,
        conflict: 0,
        excluded: 0,
      };
      let rows = 0;
      for (const target of chunk) {
        fileCounts[target.disposition] += 1;
        rows += target.rows.length;
        for (const row of target.rows) fileRowCounts[row.disposition] += 1;
      }
      const ordinal = targetFiles.length;
      targetFiles.push({
        ordinal,
        count: chunk.length,
        rows,
        dispositions: { targets: fileCounts, rows: fileRowCounts },
      });
      storedFiles.push({
        ordinal,
        targets: chunk.map((target) => this.storedTargetForFile(target)),
      });
    }
    const summary = valuePreviewSummarySchema.parse({
      previewId,
      customerId: preview.customerId,
      createdBy: session.identity.id,
      permissionVersion: session.identity.permissionVersion,
      scopeRevision: session.identity.scopeRevision,
      generation: preview.generation,
      source: preview.source,
      changes: preview.source === 'selection' ? preview.changes : null,
      attributeChanges,
      selected: targets.length + preview.outsideCount,
      eligible: counts.eligible,
      unchanged: counts.unchanged,
      conflicts: counts.conflict,
      excluded: counts.excluded + preview.outsideCount,
      changeCount: changes.size,
      oldestObservedAt,
      preparedAt,
      expiresAt,
      manifestDigest: preview.digest,
      fields: preview.fields,
      etags: preview.etags,
      targetFiles,
    });
    try {
      for (const file of storedFiles)
        await this.previewFileStore().writeJson(
          previewId,
          userValueTargetFileName(file.ordinal),
          file.targets,
          USER_VALUE_TARGET_FILE_MAX_BYTES,
        );
      await this.previewFileStore().writeSummary(previewId, summary);
    } catch {
      throw new ServiceUnavailableException({
        reason: 'user-preview-unavailable',
      });
    }
    return { outcome: 'created', preview: this.previewProjection(summary) };
  }

  /** The preview route read: creator only, scope revision, unconfirmed expiry (B section 10). */
  private async readValuePreview(
    session: SessionResponse,
    previewId: string,
    compareScope: boolean,
  ): Promise<unknown> {
    const base = await this.previewBase(session);
    if (!base) return { outcome: 'not-found' };
    const summary = await this.loadValuePreviewSummary(previewId);
    if (
      !summary ||
      summary.createdBy !== session.identity.id ||
      summary.customerId !== base.customerId
    )
      return { outcome: 'not-found' };
    // SC20: the scope revision compares after the gate and the owner check, and before the expiry.
    // The confirm route skips this compare, because the SQL function owns that answer.
    if (
      compareScope &&
      summary.scopeRevision !== session.identity.scopeRevision
    )
      return { outcome: 'scope-changed' };
    if (await this.valuePreviewExpired(summary))
      return { outcome: 'preview-expired', expiresAt: summary.expiresAt };
    return {
      outcome: 'preview',
      customerId: summary.customerId,
      preview: this.previewProjection(summary),
    };
  }

  /** The row order of the base page function: ordinal, schema name, field name. */
  private static compareStoredRow(
    left: { ordinal: number; schemaName: string; fieldName: string },
    right: { ordinal: number; schemaName: string; fieldName: string },
  ): number {
    if (left.ordinal !== right.ordinal) return left.ordinal - right.ordinal;
    if (left.schemaName !== right.schemaName)
      return left.schemaName < right.schemaName ? -1 : 1;
    if (left.fieldName !== right.fieldName)
      return left.fieldName < right.fieldName ? -1 : 1;
    return 0;
  }

  /**
   * One page of frozen rows, from the target files that the page needs (B6, guard G6). It keeps
   * the cursor, filter, and limit rules of the base targets page of B section 10.
   */
  private async readValuePreviewTargets(
    session: SessionResponse,
    previewId: string,
    disposition: UserAttributeDisposition | null,
    cursor: { ordinal: number; schemaName: string; fieldName: string } | null,
    limit: number,
  ): Promise<unknown> {
    const base = await this.previewBase(session);
    if (!base) return { outcome: 'not-found' };
    const summary = await this.loadValuePreviewSummary(previewId);
    if (
      !summary ||
      summary.createdBy !== session.identity.id ||
      summary.customerId !== base.customerId
    )
      return { outcome: 'not-found' };
    // SC20: the scope revision compares after the gate and the owner check, and before the expiry
    // and before any target file is read.
    if (summary.scopeRevision !== session.identity.scopeRevision)
      return { outcome: 'scope-changed' };
    if (await this.valuePreviewExpired(summary))
      return { outcome: 'preview-expired', expiresAt: summary.expiresAt };
    const matched: Record<string, unknown>[] = [];
    let hasMore = false;
    const startFile = cursor
      ? Math.floor(cursor.ordinal / USER_ATTRIBUTE_TARGETS_LIMIT)
      : 0;
    for (
      let index = startFile;
      index < summary.targetFiles.length;
      index += 1
    ) {
      const file = summary.targetFiles[index];
      const count =
        disposition === null ? file.rows : file.dispositions.rows[disposition];
      if (count === 0) continue;
      let raw: unknown;
      try {
        raw = await this.previewFileStore().readJson(
          previewId,
          userValueTargetFileName(file.ordinal),
          USER_VALUE_TARGET_FILE_MAX_BYTES,
        );
      } catch {
        throw new ServiceUnavailableException({
          reason: 'user-preview-unavailable',
        });
      }
      if (!Array.isArray(raw))
        throw new ServiceUnavailableException({
          reason: 'user-preview-unavailable',
        });
      let targets: z.infer<typeof storedPreviewTargetSchema>[];
      try {
        targets = raw
          .map((target) => storedPreviewTargetSchema.parse(target))
          .sort((left, right) => left.ordinal - right.ordinal);
      } catch {
        throw new ServiceUnavailableException({
          reason: 'user-preview-unavailable',
        });
      }
      for (const target of targets) {
        const rows = [...target.rows]
          .sort((left, right) =>
            `${left.schemaName}\u0000${left.fieldName}` <
            `${right.schemaName}\u0000${right.fieldName}`
              ? -1
              : `${left.schemaName}\u0000${left.fieldName}` >
                  `${right.schemaName}\u0000${right.fieldName}`
                ? 1
                : 0,
          )
          .filter(
            (row) => disposition === null || row.disposition === disposition,
          );
        for (const row of rows) {
          if (
            cursor !== null &&
            UsersService.compareStoredRow(
              {
                ordinal: target.ordinal,
                schemaName: row.schemaName,
                fieldName: row.fieldName,
              },
              cursor,
            ) <= 0
          )
            continue;
          if (matched.length < limit) {
            matched.push({
              ordinal: target.ordinal,
              schemaName: row.schemaName,
              fieldName: row.fieldName,
              currentValue: row.currentValue ?? null,
              newValue: row.newValue ?? null,
              disposition: row.disposition,
              userId: target.userId,
              userName: target.userName ?? null,
              primaryEmail: target.primaryEmail,
              observedAt: target.observedAt,
            });
          } else {
            hasMore = true;
            break;
          }
        }
        if (hasMore) break;
      }
      if (hasMore) break;
      if (matched.length === limit) {
        hasMore = summary.targetFiles
          .slice(index + 1)
          .some((later) =>
            disposition === null
              ? later.rows > 0
              : later.dispositions.rows[disposition] > 0,
          );
        break;
      }
    }
    let nextCursor: string | null = null;
    if (hasMore && matched.length > 0) {
      const last = matched[matched.length - 1];
      nextCursor = `${String(last['ordinal'])}:${String(last['schemaName'])}.${String(last['fieldName'])}`;
    }
    return {
      outcome: 'page',
      customerId: summary.customerId,
      targets: matched,
      nextCursor,
    };
  }

  /** The eligible users of one value job, from the summary and target files (B6). */
  private async valueJobData(summary: ValuePreviewSummary): Promise<unknown[]> {
    const items: {
      [userId: string]: {
        primaryEmail: string;
        rows: {
          schemaName: string;
          fieldName: string;
          before: unknown;
          requested: unknown;
        }[];
      };
    }[] = [];
    let rowsTotal = 0;
    for (const file of summary.targetFiles) {
      if (file.dispositions.targets.eligible === 0) continue;
      let raw: unknown;
      try {
        raw = await this.previewFileStore().readJson(
          summary.previewId,
          userValueTargetFileName(file.ordinal),
          USER_VALUE_TARGET_FILE_MAX_BYTES,
        );
      } catch {
        throw new ServiceUnavailableException({
          reason: 'user-preview-unavailable',
        });
      }
      if (!Array.isArray(raw))
        throw new ServiceUnavailableException({
          reason: 'user-preview-unavailable',
        });
      let targets: z.infer<typeof storedPreviewTargetSchema>[];
      try {
        targets = raw
          .map((target) => storedPreviewTargetSchema.parse(target))
          .sort((left, right) => left.ordinal - right.ordinal);
      } catch {
        throw new ServiceUnavailableException({
          reason: 'user-preview-unavailable',
        });
      }
      for (const target of targets) {
        if (target.disposition !== 'eligible') continue;
        const rows = [...target.rows]
          .filter((row) => row.disposition === 'eligible')
          .sort((left, right) =>
            `${left.schemaName}\u0000${left.fieldName}` <
            `${right.schemaName}\u0000${right.fieldName}`
              ? -1
              : `${left.schemaName}\u0000${left.fieldName}` >
                  `${right.schemaName}\u0000${right.fieldName}`
                ? 1
                : 0,
          )
          .map((row) => ({
            schemaName: row.schemaName,
            fieldName: row.fieldName,
            before: row.currentValue ?? null,
            requested: row.newValue ?? null,
          }));
        if (rows.length === 0)
          throw new ServiceUnavailableException({
            reason: 'user-preview-unavailable',
          });
        rowsTotal += rows.length;
        items.push({
          [target.userId]: {
            primaryEmail: target.primaryEmail,
            rows,
          },
        });
      }
    }
    if (
      items.length !== summary.eligible ||
      rowsTotal !== summary.attributeChanges
    )
      throw new ServiceUnavailableException({
        reason: 'user-preview-unavailable',
      });
    return items;
  }

  /**
   * Confirm one value preview from its files: begin, `JobStart.create` with the derived job ID,
   * and finish in one transaction; `JobStart.launch` follows the commit (B6, Ruling 7).
   */
  private async confirmValuePreview(
    session: SessionResponse,
    previewId: string,
    digest: string,
    correlationId: string,
  ): Promise<unknown> {
    const summary = await this.loadValuePreviewSummary(previewId);
    if (!summary || summary.createdBy !== session.identity.id)
      return { outcome: 'not-found' };
    const actor = session.identity.id;
    const version = session.identity.permissionVersion;
    const jobId = userCategoryJobId(summary.previewId);
    const previewForSql = {
      createdBy: summary.createdBy,
      permissionVersion: summary.permissionVersion,
      scopeRevision: summary.scopeRevision,
      expiresAt: summary.expiresAt,
      source: summary.source,
      etags: summary.etags,
    };
    const digestMatches = digest === summary.manifestDigest;
    const hasConflict = summary.conflicts > 0;
    const hasEligible = summary.eligible > 0;
    let result: Record<string, unknown>;
    try {
      result = await this.database.transaction(async (client) => {
        const begin = this.previewStatementResult(
          (
            await client.query(
              `SELECT cc.begin_user_value_confirm($1::uuid,$2::integer,$3::text,
                $4::integer,$5::uuid,$6::jsonb,$7::boolean,$8::boolean,$9::boolean) AS result`,
              [
                actor,
                version,
                summary.customerId,
                summary.generation,
                jobId,
                JSON.stringify(previewForSql),
                digestMatches,
                hasConflict,
                hasEligible,
              ],
            )
          ).rows[0]?.['result'],
        );
        if (begin['outcome'] !== 'ready') return begin;
        const settings = this.previewStatementResult(
          (
            await client.query('SELECT cc.job_settings($1) AS result', [
              summary.customerId,
            ])
          ).rows[0]?.['result'],
        );
        const roundSize = Number(settings['googleBatchLimit']);
        if (!Number.isInteger(roundSize) || roundSize < 1 || roundSize > 250)
          throw new ServiceUnavailableException({
            reason: 'user-preview-unavailable',
          });
        const users = await this.valueJobData(summary);
        const userIds = users.map(
          (item) => Object.keys(item as Record<string, unknown>)[0]!,
        );
        const userRows =
          userIds.length === 0
            ? []
            : (
                await client.query(
                  `SELECT user_id, full_name, org_unit_path
                    FROM cc.users
                    WHERE customer_id=$1 AND user_id=ANY($2::text[])`,
                  [summary.customerId, userIds],
                )
              ).rows;
        const usersById = new Map(
          userRows.map((row) => [String(row['user_id']), row] as const),
        );
        const recorded = Object.fromEntries(
          userIds.flatMap((userId) => {
            const user = usersById.get(userId);
            return user === undefined
              ? []
              : [
                  [
                    userId,
                    {
                      orgUnitPath:
                        typeof user['org_unit_path'] === 'string'
                          ? user['org_unit_path']
                          : null,
                      name:
                        typeof user['full_name'] === 'string'
                          ? user['full_name']
                          : null,
                    },
                  ],
                ];
          }),
        );
        const startInput: Parameters<JobStart['launch']>[1] = {
          session,
          jobId,
          customerId: summary.customerId,
          type: 'userAttributeUpdate',
          options: {
            source: summary.source,
            changes: summary.changes ?? [],
            etags: summary.etags,
            fields: summary.fields,
            roundSize,
            rowCount: summary.attributeChanges,
          },
          data: { users, recorded },
          targetCount: summary.eligible,
          action: null,
          targetOrgUnitPaths: jobTargetPaths(userIds, recorded),
          correlationId,
        };
        const creation = await this.jobStart.create(client, startInput);
        const finished = this.previewStatementResult(
          (
            await client.query(
              `SELECT cc.finish_user_value_confirm($1::uuid,$2::integer,$3::text,
                $4::uuid,$5::boolean) AS result`,
              [
                actor,
                version,
                summary.customerId,
                jobId,
                summary.source === 'selection',
              ],
            )
          ).rows[0]?.['result'],
        );
        if (finished['outcome'] !== 'finished')
          throw new ServiceUnavailableException({
            reason: 'user-preview-unavailable',
          });
        return {
          outcome: 'created',
          jobId: creation.jobId,
          displayId: creation.displayId,
          creation,
          startInput,
        };
      });
    } catch (error) {
      const raw =
        error instanceof ServiceUnavailableException &&
        typeof error === 'object' &&
        error !== null &&
        'cause' in error
          ? ((error as { cause?: unknown }).cause ?? error)
          : error;
      const code =
        typeof raw === 'object' && raw !== null && 'code' in raw
          ? (raw as { code?: unknown }).code
          : undefined;
      if (code === '23505') {
        const existing = await this.existingValueJob(jobId, summary.customerId);
        if (existing !== null)
          return {
            outcome: 'existing',
            receipt: this.valueReceipt(
              summary,
              existing.jobId,
              existing.displayId,
            ),
          };
      }
      if (code === '42501')
        throw new ForbiddenException({ reason: 'forbidden' });
      translate(error);
    }
    const outcome = String(result['outcome']);
    if (outcome === 'created') {
      const creation = result['creation'] as Parameters<JobStart['launch']>[0];
      const startInput = result['startInput'] as Parameters<
        JobStart['launch']
      >[1];
      await this.jobStart.launch(creation, startInput);
      return {
        outcome: 'created',
        receipt: this.valueReceipt(summary, creation.jobId, creation.displayId),
      };
    }
    if (outcome === 'existing') {
      return {
        outcome: 'existing',
        receipt: this.valueReceipt(
          summary,
          String(result['jobId']),
          String(result['displayId']),
        ),
      };
    }
    return result;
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
  /**
   * Start one full user sync through the job model (slice 7b, scope item 7). The answer is the
   * visible state after the start.
   */
  async requestSync(
    session: SessionResponse,
    current: UserSyncState,
    correlationId: string,
  ): Promise<UserSyncState> {
    await this.jobStart.start({
      session,
      customerId: current.customerId,
      type: 'userFullSync',
      options: {},
      data: {},
      targetCount: null,
      targetOrgUnitPaths: null,
      correlationId,
    });
    const state = await this.sync(session);
    if (!state)
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    return state;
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
    const rows = await this.heldRows(read.customerId, read.rows);
    return userPageSchema.parse({
      rows,
      matching: read.matching,
      total: read.total,
      observedAt: read.observedAt,
      refreshJobId,
    });
  }

  private heldReader(): EntityHeld {
    if (!this.held) {
      this.held = new EntityHeld({
        entity: 'user',
        query: (sql, values) => this.database.connection.query(sql, values),
        store: () => {
          if (!this.heldStore) {
            const opening = createJobFileStore({
              location:
                this.configuration?.deployment?.artifacts.location ?? '',
            }).catch((error: unknown) => {
              if (this.heldStore === opening) this.heldStore = undefined;
              throw error;
            });
            this.heldStore = opening;
          }
          return this.heldStore;
        },
      });
    }
    return this.held;
  }

  private async heldRows(
    customerId: string,
    rows: readonly UserRow[],
  ): Promise<UserRow[]> {
    if (rows.length === 0) return [...rows];
    const held = new Set(
      await this.heldReader().heldIds(
        customerId,
        rows.map((row) => row.userId),
      ),
    );
    if (held.size === 0) return [...rows];
    return rows.map((row) =>
      held.has(row.userId) ? { ...row, stale: true } : row,
    );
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
    const read = await this.read(
      session,
      async (client, customerId, _generation, scope) => ({
        customerId,
        rows: await this.browse.rowsById(scope, client, customerId, userIds),
      }),
      null,
    );
    if (!read) return [];
    return this.heldRows(read.customerId, read.rows);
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
          'SELECT cc.read_category_plan_base($1,$2) AS result',
          this.actor(session),
        ),
      );
  }

  /** The preview file store, built lazily by the API module. */
  private planFiles(): UserPreviewFiles {
    if (!this.previewFiles)
      throw new ServiceUnavailableException({
        reason: 'user-schema-unavailable',
      });
    return this.previewFiles;
  }

  /** The database clock of one plan summary. */
  private async categoryPlanClock(): Promise<string> {
    const now = await this.result(
      `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS result`,
      [],
    );
    if (typeof now !== 'string' || Number.isNaN(Date.parse(now)))
      throw new ServiceUnavailableException({
        reason: 'user-schema-unavailable',
      });
    return now;
  }

  /** One result object of a transaction statement. */
  private categoryStatementResult(value: unknown): Record<string, unknown> {
    const parsed = z.record(z.string(), z.unknown()).safeParse(value);
    if (!parsed.success)
      throw new ServiceUnavailableException({
        reason: 'user-schema-unavailable',
      });
    return parsed.data;
  }

  /**
   * Re-read the cache, then write the summary file of one plan (C7, Ruling 3, Ruling 7). The file
   * is the only plan record; PostgreSQL receives no row.
   */
  private async writeCategoryPlan(
    session: SessionResponse,
    plan: UserCategoryPlanStore,
  ): Promise<unknown> {
    const fresh = await this.categoryPlanBase(session);
    if (!fresh) return { outcome: 'connection-changed' };
    if (
      fresh.customerId !== plan.customerId ||
      fresh.generation !== plan.generation
    )
      return { outcome: 'connection-changed' };
    let category: UserAttributeCategory | null = null;
    let categories: number;
    let attributes: number;
    if (plan.kind === 'create-category') {
      if (
        fresh.categories.some(
          (one) =>
            one.schemaName.toLowerCase() === plan.schemaName.toLowerCase(),
        )
      )
        return { outcome: 'name-in-use' };
      const fields =
        plan.body !== null && Array.isArray(plan.body['fields'])
          ? plan.body['fields'].length
          : 0;
      categories = fresh.limits.categories + 1;
      attributes = fresh.limits.attributes + fields;
    } else {
      const found = fresh.categories.find(
        (one) => one.schemaId === plan.schemaId,
      );
      if (
        !found ||
        found.etag !== plan.baseEtag ||
        found.schemaName !== plan.schemaName ||
        (plan.kind === 'delete-category' &&
          found.displayName !== plan.displayName)
      )
        return { outcome: 'category-changed' };
      category = found;
      const added =
        plan.kind === 'edit-category'
          ? plan.changes.filter((change) => change.change === 'added').length
          : 0;
      const removed =
        plan.kind === 'delete-category'
          ? found.fields.length
          : plan.changes.filter((change) => change.change === 'removed').length;
      categories =
        fresh.limits.categories - (plan.kind === 'delete-category' ? 1 : 0);
      attributes = fresh.limits.attributes - removed + added;
    }
    if (categories > USER_ATTRIBUTE_CATEGORY_LIMIT)
      return {
        outcome: 'category-limit',
        limit: USER_ATTRIBUTE_CATEGORY_LIMIT,
      };
    if (attributes > USER_ATTRIBUTE_FIELD_LIMIT)
      return { outcome: 'attribute-limit', limit: USER_ATTRIBUTE_FIELD_LIMIT };
    const displayName =
      plan.body !== null && typeof plan.body['displayName'] === 'string'
        ? plan.body['displayName']
        : (plan.phrase ?? plan.displayName);
    const previousName =
      plan.kind === 'edit-category' &&
      category !== null &&
      category.displayName !== displayName
        ? category.displayName
        : null;
    const fieldTypes: Record<string, string> = Object.create(null) as Record<
      string,
      string
    >;
    if (category !== null)
      for (const field of category.fields)
        fieldTypes[field.fieldName] = field.fieldType;
    if (plan.body !== null && Array.isArray(plan.body['fields'])) {
      for (const raw of plan.body['fields']) {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
          continue;
        const field = raw as Record<string, unknown>;
        if (
          typeof field['fieldName'] === 'string' &&
          typeof field['fieldType'] === 'string'
        )
          fieldTypes[field['fieldName']] = field['fieldType'];
      }
    }
    const preparedAt = await this.categoryPlanClock();
    const expiresAt = new Date(
      Date.parse(preparedAt) + plan.expiresMinutes * 60_000,
    ).toISOString();
    const planId = randomUUID();
    const limits = {
      categories,
      categoryLimit: USER_ATTRIBUTE_CATEGORY_LIMIT,
      attributes,
      attributeLimit: USER_ATTRIBUTE_FIELD_LIMIT,
    };
    const summary = userCategoryPlanSummarySchema.parse({
      planId,
      customerId: plan.customerId,
      createdBy: session.identity.id,
      permissionVersion: session.identity.permissionVersion,
      generation: plan.generation,
      kind: plan.kind,
      method: plan.method,
      schemaId: plan.schemaId,
      schemaName: plan.schemaName,
      displayName,
      baseEtag: plan.baseEtag,
      body: plan.body,
      changes: plan.changes,
      phrase: plan.phrase,
      limits,
      digest: plan.digest,
      preparedAt,
      expiresAt,
      before: category,
      fieldTypes,
      previousName,
      scopeName: displayName,
      counts: { categories, attributes },
    }) as UserCategoryPlanSummary;
    try {
      await this.planFiles().writePlan(planId, summary);
    } catch {
      throw new ServiceUnavailableException({
        reason: 'user-schema-unavailable',
      });
    }
    return { outcome: 'created', plan: projectCategoryPlan(summary) };
  }

  /** Read and validate one plan summary file. Null means the file does not exist. */
  private async loadCategoryPlanSummary(
    planId: string,
  ): Promise<UserCategoryPlanSummary | null> {
    let raw: Record<string, unknown> | null;
    try {
      raw = await this.planFiles().readPlan(planId);
    } catch {
      throw new ServiceUnavailableException({
        reason: 'user-schema-unavailable',
      });
    }
    if (raw === null) return null;
    const parsed = userCategoryPlanSummarySchema.safeParse(raw);
    if (!parsed.success)
      throw new ServiceUnavailableException({
        reason: 'user-schema-unavailable',
      });
    return parsed.data as UserCategoryPlanSummary;
  }

  /** The plan route read: creator only, unconfirmed expiry, and today's projection. */
  private async readCategoryPlan(
    session: SessionResponse,
    planId: string,
  ): Promise<unknown> {
    const summary = await this.loadCategoryPlanSummary(planId);
    if (!summary || summary.createdBy !== session.identity.id)
      return { outcome: 'not-found' };
    const expired = await this.result(
      'SELECT (clock_timestamp()>=($1::text)::timestamptz) AS result',
      [summary.expiresAt],
    );
    if (expired === true) {
      const jobId = userCategoryJobId(summary.planId);
      const existing = await this.result(
        'SELECT 1 AS result FROM cc.jobs WHERE job_id=$1 AND customer_id=$2 AND type=$3 AND deleted_at IS NULL',
        [jobId, summary.customerId, 'userSchemaChange'],
      );
      if (existing === undefined)
        return { outcome: 'plan-expired', expiresAt: summary.expiresAt };
    }
    return {
      outcome: 'plan',
      customerId: summary.customerId,
      plan: projectCategoryPlan(summary),
    };
  }

  /** The receipt of a category job, from the plan summary and the job row. */
  private categoryReceipt(
    summary: UserCategoryPlanSummary,
    jobId: string,
    displayId: string,
  ): UserAttributeCategoryJobReceipt {
    return {
      jobId,
      displayId,
      status: 'accepted',
      action: summary.kind,
      changeCount: summary.changes.length,
    };
  }

  /** The existing category job of a plan, for a concurrent confirm or a replay. */
  private async existingCategoryJob(
    jobId: string,
    customerId: string,
  ): Promise<{ jobId: string; displayId: string } | null> {
    const value = await this.result(
      `SELECT jsonb_build_object('jobId',j.job_id,'displayId',j.display_id) AS result
        FROM cc.jobs j WHERE j.job_id=$1 AND j.customer_id=$2 AND j.type=$3 AND j.deleted_at IS NULL`,
      [jobId, customerId, 'userSchemaChange'],
    );
    const parsed = z
      .object({ jobId: z.string(), displayId: z.string() })
      .safeParse(value);
    return parsed.success ? parsed.data : null;
  }

  /**
   * Confirm one plan from its file: one transaction holds begin, `JobStart.create` with the
   * derived job ID, and finish. `JobStart.launch` follows the commit (Ruling 8).
   */
  private async confirmCategoryPlan(
    session: SessionResponse,
    planId: string,
    digest: string,
    phrase: string | null,
    correlationId: string,
  ): Promise<unknown> {
    const summary = await this.loadCategoryPlanSummary(planId);
    if (!summary || summary.createdBy !== session.identity.id)
      return { outcome: 'not-found' };
    const actor = session.identity.id;
    const version = session.identity.permissionVersion;
    const jobId = userCategoryJobId(summary.planId);
    const expectedPhrase =
      summary.phrase === null ? null : summary.phrase.trim();
    const digestMatches = digest === summary.digest;
    const phraseMatches = phrase === expectedPhrase;
    const planForSql = {
      createdBy: summary.createdBy,
      permissionVersion: summary.permissionVersion,
      expiresAt: summary.expiresAt,
      action: summary.kind,
      schemaId: summary.schemaId,
      schemaName: summary.schemaName,
      baseEtag: summary.baseEtag,
    };
    const key =
      summary.kind === 'create-category'
        ? summary.schemaName
        : (summary.schemaId as string);
    const startInput = {
      session,
      jobId,
      customerId: summary.customerId,
      type: 'userSchemaChange',
      options: {
        action: summary.kind,
        schemaId: summary.schemaId,
        schemaName: summary.schemaName,
        displayName: summary.displayName,
        baseEtag: summary.baseEtag,
        body: summary.body,
        changes: summary.changes,
        fieldTypes: summary.fieldTypes,
        previousName: summary.previousName,
        scopeName: summary.scopeName,
      },
      data: { categories: [{ [key]: { before: summary.before } }] },
      targetCount: 1,
      action: summary.kind,
      targetOrgUnitPaths: null,
      correlationId,
    };
    let result: Record<string, unknown>;
    try {
      result = await this.database.transaction(async (client) => {
        const begin = this.categoryStatementResult(
          (
            await client.query(
              `SELECT cc.begin_user_category_confirm($1::uuid,$2::integer,$3::text,
                $4::integer,$5::uuid,$6::jsonb,$7::boolean,$8::boolean) AS result`,
              [
                actor,
                version,
                summary.customerId,
                summary.generation,
                jobId,
                JSON.stringify(planForSql),
                digestMatches,
                phraseMatches,
              ],
            )
          ).rows[0]?.['result'],
        );
        if (begin['outcome'] !== 'ready') return begin;
        const creation = await this.jobStart.create(client, startInput);
        const finished = this.categoryStatementResult(
          (
            await client.query(
              `SELECT cc.finish_user_category_confirm($1::uuid,$2::integer,
                $3::text,$4::uuid,$5::text) AS result`,
              [actor, version, summary.customerId, jobId, summary.scopeName],
            )
          ).rows[0]?.['result'],
        );
        if (finished['outcome'] !== 'finished')
          throw new ServiceUnavailableException({
            reason: 'user-schema-unavailable',
          });
        return {
          outcome: 'created',
          jobId: creation.jobId,
          displayId: creation.displayId,
          creation,
        };
      });
    } catch (error) {
      const raw =
        error instanceof ServiceUnavailableException &&
        typeof error === 'object' &&
        error !== null &&
        'cause' in error
          ? ((error as { cause?: unknown }).cause ?? error)
          : error;
      const code =
        typeof raw === 'object' && raw !== null && 'code' in raw
          ? (raw as { code?: unknown }).code
          : undefined;
      if (code === '23505') {
        const existing = await this.existingCategoryJob(
          jobId,
          summary.customerId,
        );
        if (existing !== null)
          return {
            outcome: 'existing',
            receipt: this.categoryReceipt(
              summary,
              existing.jobId,
              existing.displayId,
            ),
          };
      }
      if (code === '42501')
        throw new ForbiddenException({ reason: 'forbidden' });
      translate(error);
    }
    const outcome = String(result['outcome']);
    if (outcome === 'created') {
      const creation = result['creation'] as Parameters<JobStart['launch']>[0];
      await this.jobStart.launch(creation, startInput);
      return {
        outcome: 'created',
        receipt: this.categoryReceipt(
          summary,
          creation.jobId,
          creation.displayId,
        ),
      };
    }
    if (outcome === 'existing') {
      return {
        outcome: 'existing',
        receipt: this.categoryReceipt(
          summary,
          String(result['jobId']),
          String(result['displayId']),
        ),
      };
    }
    return result;
  }

  /** Start or join the user schema sync job and wait for its terminal execution (slice 7c2). */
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
