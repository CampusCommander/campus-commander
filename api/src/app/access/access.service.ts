import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as z from 'zod';
import {
  ASSET_ACTIONS,
  accessAssignmentPageSchema,
  accessAssignmentQuerySchema,
  accessCollectionDetailSchema,
  accessCollectionListSchema,
  accessDeleteResultSchema,
  accessMeSchema,
  accessOrgUnitsSchema,
  accessRejectionSchema,
  accessRoleDetailSchema,
  accessRoleListSchema,
  accessSaveResultSchema,
  assetActionIncludes,
  assetActionLabels,
  assetActionSchema,
  assetCoverageSchema,
  assetPermissionCatalogSchema,
  builtinRoleSchema,
  createAccessAssignmentSchema,
  createAccessRoleSchema,
  createOrgUnitCollectionSchema,
  deleteAccessDefinitionSchema,
  saveAccessRoleSchema,
  saveOrgUnitCollectionSchema,
  wholeDomainActions,
  type SessionResponse,
} from '@campus/application-contracts';
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseService } from '../database/database.service';
import { logSwallowedError } from '../error-log';
import {
  ACCESS_COLLECTION_DETAILS_SQL,
  ACCESS_COLLECTIONS_SQL,
  collectionDetailsRowSchema,
  collectionListBaseRowSchema,
} from './access-collection-list';
import {
  ACCESS_CONNECTION_SQL,
  ACCESS_UNITS_SQL,
  parseAccessConnection,
  parseAccessUnits,
} from './access-units';
import { RunningJobCounts } from './running-job-counts';
import {
  DIRECTORY_SYNC_DEADLINE_MILLISECONDS,
  hierarchyFailureCode,
  orgUnitCacheState,
  readOrgUnitCache,
  type DirectorySync,
} from '../jobs/directory-sync';

/** The route inputs of Scope item 1, from the section 8 schemas of S1-B4. */
type AccessAssignmentQuery = z.infer<typeof accessAssignmentQuerySchema>;
type CreateAccessRole = z.infer<typeof createAccessRoleSchema>;
type SaveAccessRole = z.infer<typeof saveAccessRoleSchema>;
type DeleteAccessDefinition = z.infer<typeof deleteAccessDefinitionSchema>;
type CreateOrgUnitCollection = z.infer<typeof createOrgUnitCollectionSchema>;
type SaveOrgUnitCollection = z.infer<typeof saveOrgUnitCollectionSchema>;
type CreateAccessAssignment = z.infer<typeof createAccessAssignmentSchema>;

/** The catalog order, bound into every statement that answers catalog order. */
const catalog = [...ASSET_ACTIONS];

/** GET /api/access/me: the coverage entries, the scope revision, and the assignment names. */
const ME_SQL = `SELECT
  (SELECT p.scope_revision FROM cc.application_principals p WHERE p.id=$1) AS scope_revision,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object('action',x.action,'coverage',x.coverage)
      ORDER BY x.position),'[]'::jsonb)
    FROM (SELECT a.action,array_position($3::text[],a.action) AS position,
        cc.asset_coverage($1,$2,a.action) AS coverage
      FROM cc.asset_actions a) x
    WHERE x.coverage IS NOT NULL) AS coverage,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object('roleName',r.name,'collectionName',c.name)
      ORDER BY lower(r.name),lower(c.name) NULLS LAST,a.assignment_id),'[]'::jsonb)
    FROM cc.access_assignments a
    JOIN cc.access_roles r ON r.role_id=a.role_id AND r.deleted_at IS NULL
    LEFT JOIN cc.org_unit_collections c ON c.collection_id=a.collection_id AND c.deleted_at IS NULL
    WHERE a.principal_id=$1 AND a.deleted_at IS NULL) AS assignments`;

/** GET /api/access/roles: built-in roles first, then by name, then by ID (choice 2). */
const ROLES_SQL = `SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'roleId',r.role_id,'name',r.name,'builtin',r.builtin,
    'permissionCount',CASE WHEN r.builtin IS NULL
      THEN (SELECT count(*)::int FROM cc.access_role_actions ra WHERE ra.role_id=r.role_id)
      ELSE $1::int END,
    'assignmentCount',CASE WHEN r.builtin='platform-admin'
      THEN (SELECT count(*)::int FROM cc.application_principals p WHERE p.enabled AND NOT EXISTS(
        SELECT 1 FROM cc.application_actions a WHERE NOT EXISTS(
          SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p.id AND
            g.action=a.action AND g.scope='{"kind":"platform"}'::jsonb)))
      ELSE (SELECT count(*)::int FROM cc.access_assignments a WHERE a.role_id=r.role_id AND a.deleted_at IS NULL) END,
    'revision',r.revision) ORDER BY (r.builtin IS NULL),lower(r.name),r.role_id),'[]'::jsonb) AS items
  FROM cc.access_roles r WHERE r.deleted_at IS NULL`;

/** GET /api/access/roles/:roleId: the record with its selected actions in catalog order. */
const ROLE_SQL = `SELECT jsonb_build_object('roleId',r.role_id,'name',r.name,'builtin',r.builtin,
    'revision',r.revision,
    'permissions',COALESCE((SELECT jsonb_agg(ra.action ORDER BY array_position($2::text[],ra.action))
      FROM cc.access_role_actions ra WHERE ra.role_id=r.role_id),'[]'::jsonb)) AS role
  FROM cc.access_roles r WHERE r.role_id=$1 AND r.deleted_at IS NULL`;

/**
 * GET /api/access/collections/:collectionId: each entry with its current path, its last known
 * path, and the count of units that it covers. A missing entry covers nothing.
 */
const COLLECTION_SQL = `SELECT jsonb_build_object('collectionId',c.collection_id,'name',c.name,
    'revision',c.revision,
    'entries',COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'orgUnitId',e.org_unit_id,
        'orgUnitPath',u.org_unit_path,
        'lastKnownPath',e.last_known_path,
        'includeDescendants',e.include_descendants,
        'missing',u.org_unit_id IS NULL,
        'coveredUnitCount',CASE WHEN u.org_unit_id IS NULL THEN 0
          WHEN NOT e.include_descendants THEN 1 ELSE counted.covered END) ORDER BY e.org_unit_id)
      FROM cc.org_unit_collection_entries e
      LEFT JOIN cc.org_units u ON u.customer_id=c.customer_id AND u.org_unit_id=e.org_unit_id
        AND u.removed_at IS NULL
      LEFT JOIN LATERAL (
        WITH RECURSIVE tree AS (
          SELECT u.org_unit_id
          UNION
          SELECT child.org_unit_id FROM tree t
          JOIN cc.org_units child ON child.customer_id=c.customer_id AND
            child.parent_org_unit_id=t.org_unit_id AND child.removed_at IS NULL)
        SELECT count(*)::int AS covered FROM tree) counted
        ON u.org_unit_id IS NOT NULL AND e.include_descendants
      WHERE e.collection_id=c.collection_id),'[]'::jsonb)) AS collection
  FROM cc.org_unit_collections c WHERE c.collection_id=$1 AND c.deleted_at IS NULL`;

/**
 * GET /api/access/assignments: one row per assignment and one read-only row per enabled
 * principal with the full platform grant set (Q8, default 13). The page sorts in the service.
 */
const ASSIGNMENTS_SQL = `SELECT a.assignment_id,p.id AS principal_id,p.display_name,p.enabled,
    r.role_id,r.name AS role_name,r.builtin,
    c.collection_id,c.name AS collection_name,'assignment'::text AS source
  FROM cc.access_assignments a
  JOIN cc.application_principals p ON p.id=a.principal_id
  JOIN cc.access_roles r ON r.role_id=a.role_id AND r.deleted_at IS NULL
  LEFT JOIN cc.org_unit_collections c ON c.collection_id=a.collection_id AND c.deleted_at IS NULL
  WHERE a.deleted_at IS NULL
  UNION ALL
  SELECT NULL,p.id,p.display_name,p.enabled,
    r.role_id,r.name,r.builtin,NULL,NULL,'platform-users'::text
  FROM cc.application_principals p
  JOIN cc.access_roles r ON r.builtin='platform-admin' AND r.deleted_at IS NULL
  WHERE p.enabled AND NOT EXISTS(
    SELECT 1 FROM cc.application_actions a WHERE NOT EXISTS(
      SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p.id AND
        g.action=a.action AND g.scope='{"kind":"platform"}'::jsonb))`;

/** GET /api/access/org-units: the hierarchy row and its units. */

const meRowSchema = z.object({
  scope_revision: z.number().int().positive(),
  coverage: z.array(
    z.strictObject({
      action: assetActionSchema,
      coverage: assetCoverageSchema,
    }),
  ),
  assignments: z.array(
    z.strictObject({
      roleName: z.string().min(1),
      collectionName: z.string().min(1).nullable(),
    }),
  ),
});

const listRowSchema = z.object({ items: z.array(z.unknown()) });

const roleRowSchema = z.object({
  role: z
    .strictObject({
      roleId: z.uuid(),
      name: z.string().min(1),
      builtin: builtinRoleSchema.nullable(),
      revision: z.number().int().positive(),
      permissions: z.array(assetActionSchema),
    })
    .nullable(),
});

const collectionRowSchema = z.object({ collection: z.unknown().nullable() });

const assignmentDbRowSchema = z.object({
  assignment_id: z.uuid().nullable(),
  principal_id: z.uuid(),
  display_name: z.string().min(1),
  enabled: z.boolean(),
  role_id: z.uuid(),
  role_name: z.string().min(1),
  builtin: builtinRoleSchema.nullable(),
  collection_id: z.uuid().nullable(),
  collection_name: z.string().min(1).nullable(),
  source: z.enum(['assignment', 'platform-users']),
});
type AssignmentRow = z.infer<typeof assignmentDbRowSchema>;

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** The page order: display name, role name, collection name (nulls last), then the IDs. */
function compareNullable(left: string | null, right: string | null): number {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return compareText(left, right);
}

function compareAssignments(left: AssignmentRow, right: AssignmentRow): number {
  return (
    compareText(
      left.display_name.toLowerCase(),
      right.display_name.toLowerCase(),
    ) ||
    compareText(left.role_name.toLowerCase(), right.role_name.toLowerCase()) ||
    compareNullable(
      left.collection_name?.toLowerCase() ?? null,
      right.collection_name?.toLowerCase() ?? null,
    ) ||
    compareText(left.principal_id, right.principal_id) ||
    compareNullable(left.assignment_id, right.assignment_id)
  );
}

/**
 * The access reads and saves of S1-B5. Every read runs as the runtime role through
 * DatabaseService with bound values only, in a fixed number of statements. Every save runs one
 * statement and maps each refusal of Scope item 2 to HTTP.
 */
@Injectable()
export class AccessService {
  constructor(
    private readonly configuration: ConfigurationService,
    private readonly database: DatabaseService,
    private readonly directorySync: Pick<
      DirectorySync,
      'refresh' | 'startStale'
    >,
    private readonly runningJobCounts: RunningJobCounts,
  ) {}

  /** A route of phase 3 only answers 404 at every other phase, before any statement. */
  private ready() {
    if (this.configuration.deployment?.phase !== 3)
      throw new NotFoundException();
  }

  private async rows(text: string, values: unknown[]) {
    this.ready();
    try {
      return (await this.database.connection.query(text, values))
        .rows as Record<string, unknown>[];
    } catch (error) {
      throw this.readRefusal(error);
    }
  }

  private async row(text: string, values: unknown[]) {
    return (await this.rows(text, values))[0];
  }

  private readRefusal(error: unknown): Error {
    const parsed = z.object({ code: z.string().optional() }).safeParse(error);
    if (parsed.success && parsed.data.code === '42501')
      return new ForbiddenException({ reason: 'forbidden' }, { cause: error });
    return new ServiceUnavailableException(
      {
        reason: 'access-store-unavailable',
      },
      { cause: error },
    );
  }

  /** Map the refusals of Scope item 2 to HTTP, and every other failure to 503. */
  private saveRefusal(error: unknown): Error {
    const parsed = z
      .object({
        code: z.string().optional(),
        detail: z.string().optional(),
        hint: z.string().optional(),
      })
      .safeParse(error);
    const code = parsed.success ? parsed.data.code : undefined;
    const detail = parsed.success ? parsed.data.detail : undefined;
    const hint = parsed.success ? parsed.data.hint : undefined;
    if (code === '42501')
      return new ForbiddenException(
        'This action requires additional permission.',
      );
    if (code === '22023') {
      // The refusal table of Scope item 2: without a DETAIL the built 400 answers, a DETAIL of
      // accessRejectionSchema answers 400 with its reason, and any other DETAIL answers 503.
      if (detail === undefined) return new BadRequestException();
      const rejection = accessRejectionSchema.safeParse({ reason: detail });
      return rejection.success
        ? new BadRequestException({ reason: rejection.data.reason })
        : new ServiceUnavailableException({
            reason: 'access-store-unavailable',
          });
    }
    if (code === 'P0001') {
      const rejection = accessRejectionSchema.safeParse({ reason: detail });
      if (!rejection.success)
        return new ServiceUnavailableException({
          reason: 'access-store-unavailable',
        });
      if (rejection.data.reason === 'in-use') {
        const assignmentCount = Number(hint);
        if (!Number.isInteger(assignmentCount) || assignmentCount < 0)
          return new ServiceUnavailableException({
            reason: 'access-store-unavailable',
          });
        return new ConflictException({
          reason: 'in-use',
          assignmentCount,
        });
      }
      return new ConflictException({ reason: rejection.data.reason });
    }
    return new ServiceUnavailableException({
      reason: 'access-store-unavailable',
    });
  }

  private async statement(text: string, values: unknown[]) {
    this.ready();
    let result: unknown;
    try {
      result = (await this.database.connection.query(text, values)).rows[0]?.[
        'result'
      ];
    } catch (error) {
      throw this.saveRefusal(error);
    }
    // An unknown subject or ID answers SQL NULL, and the route answers the built 404 (OU :298).
    if (result === null || result === undefined) throw new NotFoundException();
    return result;
  }

  /** GET /api/access/me is the one route that takes no grant. */
  async me(session: SessionResponse) {
    const row = meRowSchema.parse(
      await this.row(ME_SQL, [
        session.identity.id,
        session.identity.permissionVersion,
        catalog,
      ]),
    );
    return accessMeSchema.parse({
      assetCoverage: row.coverage,
      scopeRevision: row.scope_revision,
      assignments: row.assignments,
    });
  }

  /** GET /api/access/permissions answers the catalog of OU design 7.2 without a statement. */
  permissions() {
    this.ready();
    return assetPermissionCatalogSchema.parse({
      areas: (['devices', 'users', 'jobs'] as const).map((area) => ({
        area,
        permissions: ASSET_ACTIONS.filter((action) =>
          action.startsWith(`${area}:`),
        ).map((action) => ({
          action,
          label: assetActionLabels[action],
          includes: [...assetActionIncludes[action]],
          wholeDomain: (wholeDomainActions as readonly string[]).includes(
            action,
          ),
        })),
      })),
    });
  }

  async roles() {
    const row = listRowSchema.parse(
      await this.row(ROLES_SQL, [catalog.length]),
    );
    return accessRoleListSchema.parse({ items: row.items });
  }

  async role(roleId: string) {
    const raw = await this.row(ROLE_SQL, [roleId, catalog]);
    // ROLE_SQL answers zero rows for an unknown ID, and `row()` answers undefined. The route
    // answers the built 404 before any output parse (OU :298).
    if (raw === undefined) throw new NotFoundException();
    const row = roleRowSchema.parse(raw);
    if (row.role === null) throw new NotFoundException();
    // A built-in role lists every asset action in both (B20). An ordinary role lists the selected
    // actions and their includes, in catalog order.
    const permissions =
      row.role.builtin === null ? row.role.permissions : catalog;
    const covered = new Set<string>(permissions);
    for (const action of permissions)
      for (const included of assetActionIncludes[action]) covered.add(included);
    return accessRoleDetailSchema.parse({
      ...row.role,
      permissions,
      coverage: catalog.filter((action) => covered.has(action)),
    });
  }

  /**
   * GET /api/access/collections: the S1-B5 list read, then one more statement for the paths and
   * device count of every collection. Two statements for any number of collections or entries.
   */
  async collections() {
    const row = collectionListBaseRowSchema.parse(
      await this.row(ACCESS_COLLECTIONS_SQL, []),
    );
    const details = z
      .array(collectionDetailsRowSchema)
      .parse(await this.rows(ACCESS_COLLECTION_DETAILS_SQL, []));
    const byCollection = new Map(
      details.map((detail) => [detail.collection_id, detail]),
    );
    return accessCollectionListSchema.parse({
      items: row.items.map((item) => {
        const detail = byCollection.get(item.collectionId);
        return {
          ...item,
          paths: detail?.paths ?? [],
          deviceCount: detail?.device_count ?? 0,
        };
      }),
    });
  }

  async collection(collectionId: string) {
    const raw = await this.row(COLLECTION_SQL, [collectionId]);
    // COLLECTION_SQL answers zero rows for an unknown ID. The route answers the built 404 before
    // any output parse (OU :298).
    if (raw === undefined) throw new NotFoundException();
    const row = collectionRowSchema.parse(raw);
    if (row.collection === null || row.collection === undefined)
      throw new NotFoundException();
    return accessCollectionDetailSchema.parse(row.collection);
  }

  async assignments(query: AccessAssignmentQuery) {
    // The query schema accepts either letter case of a UUID, and PostgreSQL answers the canonical
    // lower-case text. Filter with one spelling on both sides, so an upper-case request keeps its
    // rows.
    const principalId = query.principalId?.toLowerCase();
    const rows = z
      .array(assignmentDbRowSchema)
      .parse(await this.rows(ASSIGNMENTS_SQL, []))
      .filter(
        (row) =>
          principalId === undefined ||
          row.principal_id.toLowerCase() === principalId,
      )
      .sort(compareAssignments);
    return accessAssignmentPageSchema.parse({
      total: rows.length,
      items: rows
        .slice(query.offset, query.offset + query.limit)
        .map((row) => ({
          assignmentId: row.assignment_id,
          principal: {
            id: row.principal_id,
            displayName: row.display_name,
            enabled: row.enabled,
          },
          role: {
            roleId: row.role_id,
            name: row.role_name,
            builtin: row.builtin,
          },
          collection:
            row.collection_id === null
              ? null
              : { collectionId: row.collection_id, name: row.collection_name },
          source: row.source,
        })),
    });
  }

  /**
   * GET /api/access/org-units: the connection read (scope item 5), the cached tree, and the stale
   * start of Ruling 4. A fresh cache answers at once. A stale cache answers at once and starts one
   * `orgUnitSync` job in the background. A cache that no job ever filled starts the job and waits.
   */
  async orgUnits(session: SessionResponse) {
    const connection = await this.accessConnection(
      session,
      'platform-users:read',
    );
    if (!connection)
      return accessOrgUnitsSchema.parse({ hierarchy: null, units: [] });
    try {
      const cached = await readOrgUnitCache(
        { connection: this.database.connection },
        connection.customerId,
      );
      const state = orgUnitCacheState(cached.hierarchy, Date.now());
      if (state !== 'empty') {
        if (state === 'stale') {
          const correlationId = randomUUID();
          // Ruling 4: the cached answer does not wait for job creation, files, or Kestra.
          // A start failure or a refused start never fails a stale read.
          void this.directorySync
            .startStale(session, connection.customerId, correlationId)
            .catch((error) =>
              logSwallowedError('AccessService', error, correlationId),
            );
        }
        return accessOrgUnitsSchema.parse({
          hierarchy: cached.hierarchy,
          units: cached.units,
        });
      }
      const outcome = await this.directorySync.refresh(
        session,
        connection.customerId,
        randomUUID(),
        DIRECTORY_SYNC_DEADLINE_MILLISECONDS,
      );
      const after = await readOrgUnitCache(
        { connection: this.database.connection },
        connection.customerId,
      );
      if (after.hierarchy !== null && after.hierarchy.refreshedAt !== null)
        return accessOrgUnitsSchema.parse({
          hierarchy: after.hierarchy,
          units: after.units,
        });
      // Review round 2, R8: a timeout from the bounded wait projects its current network-failure
      // code, even when an earlier failed execution left a synthetic zero hierarchy.
      const failure = outcome.timedOut
        ? hierarchyFailureCode(outcome.failure ?? 'network-failure')
        : (after.hierarchy?.failure ??
          hierarchyFailureCode(outcome.failure ?? null));
      return accessOrgUnitsSchema.parse({
        hierarchy:
          after.hierarchy === null
            ? {
                revision: 0,
                refreshedAt: null,
                unitCount: 0,
                failure,
              }
            : { ...after.hierarchy, failure },
        units: after.units,
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw this.readRefusal(error);
    }
  }

  /** The units of a customer, for the refresh answer (scope item 3). */
  async units(customerId: string) {
    return parseAccessUnits(
      (await this.row(ACCESS_UNITS_SQL, [customerId]))?.['units'],
    );
  }

  private async accessConnection(
    session: SessionResponse,
    action: 'platform-users:read' | 'platform-users:manage',
  ) {
    return parseAccessConnection(
      (
        await this.row(ACCESS_CONNECTION_SQL, [
          session.identity.id,
          session.identity.permissionVersion,
          action,
        ])
      )?.['result'],
    );
  }

  async createRole(
    session: SessionResponse,
    input: CreateAccessRole,
    correlationId: string,
  ) {
    const answer = await this.statement(
      'SELECT cc.create_access_role($1,$2,$3,$4,$5) AS result',
      [
        session.identity.id,
        session.identity.permissionVersion,
        input.name,
        input.permissions,
        correlationId,
      ],
    );
    return accessSaveResultSchema.parse({
      ...(answer as Record<string, unknown>),
      runningJobs: [],
    });
  }

  async saveRole(
    session: SessionResponse,
    roleId: string,
    input: SaveAccessRole,
    correlationId: string,
  ) {
    const answer = await this.statement(
      'SELECT cc.save_access_role($1,$2,$3,$4,$5,$6,$7) AS result',
      [
        session.identity.id,
        session.identity.permissionVersion,
        roleId,
        input.expectedRevision,
        input.name,
        input.permissions,
        correlationId,
      ],
    );
    // The save statement runs first. Only after it returns do the running job counts read.
    const runningJobs = await this.runningJobCounts.forRole(
      roleId,
      correlationId,
    );
    return accessSaveResultSchema.parse({
      ...(answer as Record<string, unknown>),
      runningJobs,
    });
  }

  async deleteRole(
    session: SessionResponse,
    roleId: string,
    input: DeleteAccessDefinition,
    correlationId: string,
  ) {
    return accessDeleteResultSchema.parse(
      await this.statement(
        'SELECT cc.delete_access_role($1,$2,$3,$4,$5) AS result',
        [
          session.identity.id,
          session.identity.permissionVersion,
          roleId,
          input.expectedRevision,
          correlationId,
        ],
      ),
    );
  }

  async createCollection(
    session: SessionResponse,
    input: CreateOrgUnitCollection,
    correlationId: string,
  ) {
    return accessSaveResultSchema.parse(
      await this.statement(
        'SELECT cc.create_org_unit_collection($1,$2,$3,$4,$5) AS result',
        [
          session.identity.id,
          session.identity.permissionVersion,
          input.name,
          JSON.stringify(input.entries),
          correlationId,
        ],
      ),
    );
  }

  async saveCollection(
    session: SessionResponse,
    collectionId: string,
    input: SaveOrgUnitCollection,
    correlationId: string,
  ) {
    return accessSaveResultSchema.parse(
      await this.statement(
        'SELECT cc.save_org_unit_collection($1,$2,$3,$4,$5,$6,$7) AS result',
        [
          session.identity.id,
          session.identity.permissionVersion,
          collectionId,
          input.expectedRevision,
          input.name,
          JSON.stringify(input.entries),
          correlationId,
        ],
      ),
    );
  }

  async deleteCollection(
    session: SessionResponse,
    collectionId: string,
    input: DeleteAccessDefinition,
    correlationId: string,
  ) {
    return accessDeleteResultSchema.parse(
      await this.statement(
        'SELECT cc.delete_org_unit_collection($1,$2,$3,$4,$5) AS result',
        [
          session.identity.id,
          session.identity.permissionVersion,
          collectionId,
          input.expectedRevision,
          correlationId,
        ],
      ),
    );
  }

  async createAssignment(
    session: SessionResponse,
    input: CreateAccessAssignment,
    correlationId: string,
  ) {
    return accessSaveResultSchema.parse(
      await this.statement(
        'SELECT cc.create_access_assignment($1,$2,$3,$4,$5,$6) AS result',
        [
          session.identity.id,
          session.identity.permissionVersion,
          input.principalId,
          input.roleId,
          input.collectionId,
          correlationId,
        ],
      ),
    );
  }

  async deleteAssignment(
    session: SessionResponse,
    assignmentId: string,
    correlationId: string,
  ) {
    return accessDeleteResultSchema.parse(
      await this.statement(
        'SELECT cc.delete_access_assignment($1,$2,$3,$4) AS result',
        [
          session.identity.id,
          session.identity.permissionVersion,
          assignmentId,
          correlationId,
        ],
      ),
    );
  }
}
