/**
 * The shared browse reads: the page total, the grid page, the row reads, the freshness state,
 * the detail row, the OrgUnit list, and the selection (design section 5, the Pager and Refresh
 * rows).
 *
 * Every function and method takes the descriptor first and the scope as a required argument.
 * A missing scope throws, so a forgotten argument fails closed (section 6, rule 3). The gated
 * read and the refresh dispatch stay in each service. They reach this class as arguments.
 */
import { ConflictException, NotFoundException } from '@nestjs/common';
import type { CacheService } from '../cache/cache.service';
import type {
  EntityDescriptor,
  EntityGrouping,
  EntityInventory,
  EntityQuery,
  EntitySelection,
} from './entity-descriptor';
import type { ReadClient } from './entity-read';
import type { EntityPager, EntityRowState, Rows } from './entity-pager';
import { requireScope } from './entity-scope';
import type { ReadScope } from './entity-scope';
import type { EntityWhereDescriptor } from './entity-sql';
import {
  applySelectionOps,
  changeSelection,
  readSelection,
  selectionSpec,
  selectionStorageKey,
  SelectionBusyError,
  SelectionTooLargeError,
  type EntitySelectionKey,
  type EntitySelectionOp,
  type EntitySelectionSpec,
  type EntitySelectionState,
  type ParsedEntitySelection,
} from './entity-selection';
import {
  entityDetailSql,
  entityGroupSelectionSql,
  entityInventorySql,
  entityMatchingAmongSql,
  entityOrgUnitsSql,
  entityRefreshingSql,
  entitySelectedAmongSql,
  entitySelectedInSql,
  entitySelectionCountSql,
  entityStaleCountSql,
  idKeyOf,
  type SqlStatement,
} from './entity-sql';

/** The published inventory of the entity: its total and the time of the observation. */
export interface EntityInventoryRead {
  readonly total: unknown;
  readonly observedAt: string | null;
}

/**
 * The not-found answer of a detail read (N3). A service callback catches this class alone,
 * answers null, and raises its own 404 after the read commits, as the base service did. A
 * genuine SQL error is not this class and keeps the rollback path.
 */
export class EntityNotFoundError extends NotFoundException {
  constructor(reason: string) {
    super({ reason });
  }
}

/** One gated page read. */
export interface BrowsePageInput<P, S> {
  readonly client: ReadClient;
  readonly customerId: string;
  readonly connectionGeneration: number;
  readonly actor: readonly [string, number];
  readonly query: EntityQuery<P, S>;
  /** The stored selection of the query, read after the inventory of the same request. */
  readonly selection: () => Promise<EntitySelection<P> | null>;
  readonly now?: number;
}

export interface BrowsePage<Row> extends EntityInventoryRead {
  readonly customerId: string;
  readonly rows: Row[];
  readonly matching: number;
  /** Stale rows to refresh: the whole result set on a miss, the page on a hit. */
  readonly stale: string[];
}

/** One gated freshness read. */
export interface BrowseFreshnessInput<P, S> {
  readonly client: ReadClient;
  readonly customerId: string;
  readonly query: EntityQuery<P, S>;
  /** The stored selection of the query, read before the two statements. */
  readonly selection: () => Promise<EntitySelection<P> | null>;
  readonly now?: number;
}

export interface BrowseFreshness {
  readonly stale: unknown;
  readonly refreshing: boolean;
}

/** One gated selection read. */
export interface BrowseSelectionInput<P> {
  readonly client: ReadClient;
  readonly customerId: string;
  /** The parsed stored selection of the request, read before the count. */
  readonly selection: ParsedEntitySelection<P>;
}

/** One gated selection change. */
export interface BrowseSelectionChangeInput<P> {
  readonly client: ReadClient;
  readonly customerId: string;
  /** The person whose selection this is. */
  readonly identityId: string;
  /** The browser tab's grid and tab. */
  readonly key: EntitySelectionKey;
  readonly ops: readonly EntitySelectionOp<P>[];
}

/** One gated selection resolve. */
export interface BrowseSelectionResolveInput<P> {
  readonly client: ReadClient;
  readonly customerId: string;
  /** The person whose selection this is. */
  readonly identityId: string;
  /** The browser tab's grid and tab. */
  readonly key: EntitySelectionKey;
  readonly rowIds: readonly string[];
  /** A visible group row, resolved by its joined route. Absent when the entity has no groups. */
  readonly groupRoutes?: readonly string[];
  readonly predicates?: readonly P[];
  readonly by?: readonly string[];
}

/** Run statements on one read client. */
const rowsOf =
  (client: ReadClient): Rows =>
  async (statement) =>
    (await client.query(statement.text, statement.values)).rows;

/**
 * The published inventory of the entity (section 6.2, N2). FULL_ACCESS answers the sync state
 * row. The scoped member counts the live in-scope rows (S1 design 3.6, item 7).
 */
export async function inventory<P, S>(
  descriptor: EntityWhereDescriptor<P, S> & {
    readonly inventory: EntityInventory;
  },
  scope: ReadScope,
  client: ReadClient,
  customerId: string,
): Promise<EntityInventoryRead> {
  requireScope(scope);
  const sql = entityInventorySql(descriptor, scope, customerId);
  const state = (await client.query(sql.text, sql.values)).rows[0];
  return {
    total: state?.[descriptor.inventory.countColumn] ?? 0,
    observedAt:
      state?.['observed_at'] instanceof Date
        ? state['observed_at'].toISOString()
        : null,
  };
}

/**
 * The browse reads of one entity. Each method holds one body of the service browse methods.
 * The page and the row reads run through the pager of the service.
 */
export class EntityBrowse<P, S, Row extends EntityRowState, Detail> {
  private readonly descriptor: EntityDescriptor<P, S, Row, Detail>;
  private readonly pager: EntityPager<P, S, Row, Detail>;
  /** The selection cache of the entity. A browse read that needs it answers a 500 without it. */
  private readonly cache?: Pick<CacheService, 'get' | 'swap'>;

  constructor(
    descriptor: EntityDescriptor<P, S, Row, Detail>,
    pager: EntityPager<P, S, Row, Detail>,
    cache?: Pick<CacheService, 'get' | 'swap'>,
  ) {
    this.descriptor = descriptor;
    this.pager = pager;
    this.cache = cache;
  }

  /** The selection cache, or the request that left it out fails closed. */
  private selectionCache(): Pick<CacheService, 'get' | 'swap'> {
    if (!this.cache)
      throw new TypeError('The selection methods need a selection cache.');
    return this.cache;
  }

  /** The row IDs of one statement, keyed by the ID column of the descriptor. */
  private async ids(
    scope: ReadScope,
    client: ReadClient,
    sql: SqlStatement,
  ): Promise<string[]> {
    const key = idKeyOf(this.descriptor, scope);
    return (await client.query(sql.text, sql.values)).rows.map((row) =>
      String(row[key]),
    );
  }

  /** The count of the selected rows, inside the read transaction of the request. */
  private async selectedTotal(
    scope: ReadScope,
    client: ReadClient,
    customerId: string,
    state: EntitySelectionState<P>,
  ): Promise<number> {
    const sql = entitySelectionCountSql(
      this.descriptor,
      scope,
      customerId,
      state,
    );
    const row = (await client.query(sql.text, sql.values)).rows[0];
    return Number(row?.['selected'] ?? 0);
  }

  /** The page total, the stored selection, and the grid page of one request, in that order. */
  async page(
    scope: ReadScope,
    input: BrowsePageInput<P, S>,
  ): Promise<BrowsePage<Row>> {
    requireScope(scope);
    const totals = await inventory(
      this.descriptor,
      scope,
      input.client,
      input.customerId,
    );
    const selection = await input.selection();
    const read = await this.pager.page(scope, {
      customerId: input.customerId,
      connectionGeneration: input.connectionGeneration,
      actor: input.actor,
      query: input.query,
      selection,
      rows: rowsOf(input.client),
      now: input.now,
    });
    return {
      customerId: input.customerId,
      ...totals,
      ...read,
    };
  }

  /** Rows for the requested IDs, Redis first and Postgres for misses (D7). Unknown IDs are left out. */
  async rowsById(
    scope: ReadScope,
    client: ReadClient,
    customerId: string,
    ids: readonly string[],
  ): Promise<Row[]> {
    requireScope(scope);
    return (await this.pager.hydrate(scope, customerId, ids, rowsOf(client)))
      .rows;
  }

  /**
   * Stale rows in a result set, and whether a refresh job runs (D11). The stored selection
   * resolves first, so the default clock samples the freshness boundary after it, as the
   * base service did.
   */
  async freshness(
    scope: ReadScope,
    input: BrowseFreshnessInput<P, S>,
  ): Promise<BrowseFreshness> {
    requireScope(scope);
    const selection = await input.selection();
    const now = input.now ?? Date.now();
    const rows = rowsOf(input.client);
    const [counted] = await rows(
      entityStaleCountSql(
        this.descriptor,
        scope,
        input.customerId,
        input.query,
        selection,
        new Date(this.descriptor.freshness(now)),
      ),
    );
    const [running] = await rows(
      entityRefreshingSql(this.descriptor, scope, input.customerId),
    );
    return {
      stale: counted?.['stale'] ?? 0,
      refreshing: running?.['refreshing'] === true,
    };
  }

  /** One row for the detail drawer. No row answers the built 404 reason of the descriptor (N3). */
  async detail(
    scope: ReadScope,
    client: ReadClient,
    customerId: string,
    id: string,
  ): Promise<Detail> {
    requireScope(scope);
    const sql = entityDetailSql(this.descriptor, scope, customerId, id);
    const row = (await client.query(sql.text, sql.values)).rows[0];
    if (!row) throw new EntityNotFoundError(this.descriptor.notFound);
    return this.descriptor.detail(row, this.descriptor.freshness(Date.now()));
  }

  /** The OrgUnit paths of the customer, with the row count of each path. */
  async orgUnits(
    scope: ReadScope,
    client: ReadClient,
    customerId: string,
  ): Promise<Record<string, unknown>[]> {
    requireScope(scope);
    const sql = entityOrgUnitsSql(this.descriptor, scope, customerId);
    const rows = (await client.query(sql.text, sql.values)).rows;
    return rows.map((row) => ({
      path: row['org_unit_path'],
      [this.descriptor.countAlias]: row[this.descriptor.countAlias],
    }));
  }

  /**
   * One stored selection with the count of the rows it selects. The stored value resolved
   * before this call, so the count is the only statement of the read (section 5, Refresh row).
   */
  async selection(
    scope: ReadScope,
    input: BrowseSelectionInput<P>,
  ): Promise<EntitySelectionSpec<P>> {
    requireScope(scope);
    return selectionSpec(
      this.descriptor,
      input.selection.state,
      await this.selectedTotal(
        scope,
        input.client,
        input.customerId,
        input.selection.state,
      ),
      input.selection.expiredAt,
    );
  }

  /**
   * Apply one batch of selection operations and answer the new selection. The Redis read, the
   * matching statements, and the count keep their order inside the read transaction.
   */
  async changeSelection(
    scope: ReadScope,
    input: BrowseSelectionChangeInput<P>,
  ): Promise<EntitySelectionSpec<P>> {
    requireScope(scope);
    const cache = this.selectionCache();
    const matching = (
      predicates: readonly P[],
      ids: readonly string[],
      group?: EntityGrouping,
    ) =>
      this.ids(
        scope,
        input.client,
        entityMatchingAmongSql(
          this.descriptor,
          scope,
          input.customerId,
          predicates,
          ids,
          group ?? null,
        ),
      );
    // The group terms of a grouped entity, and nothing for an entity without groups.
    const selectedIn = this.descriptor.selection.group
      ? (
          state: EntitySelectionState<P>,
          predicates: readonly P[],
          group: EntityGrouping,
        ) =>
          this.ids(
            scope,
            input.client,
            entitySelectedInSql(
              this.descriptor,
              scope,
              input.customerId,
              state,
              predicates,
              group,
            ),
          )
      : undefined;
    let state: EntitySelectionState<P>;
    try {
      state = await changeSelection(
        this.descriptor,
        cache,
        selectionStorageKey(this.descriptor, input.identityId, input.key),
        (current) =>
          applySelectionOps(
            this.descriptor,
            current,
            input.ops,
            matching,
            selectedIn,
          ),
      );
    } catch (error) {
      if (error instanceof SelectionTooLargeError)
        throw new ConflictException({ reason: 'selection-too-large' });
      if (error instanceof SelectionBusyError)
        throw new ConflictException({ reason: 'selection-busy' });
      throw error;
    }
    return selectionSpec(
      this.descriptor,
      state,
      await this.selectedTotal(scope, input.client, input.customerId, state),
    );
  }

  /**
   * Whether each requested row is selected. Rows resolve by ID. A group row of a grouped
   * entity resolves by its joined route under the grid's filters, one depth at a time.
   */
  async resolveSelection(
    scope: ReadScope,
    input: BrowseSelectionResolveInput<P>,
  ): Promise<Record<string, boolean>> {
    requireScope(scope);
    const state = (
      await readSelection(
        this.descriptor,
        this.selectionCache(),
        input.identityId,
        input.key,
      )
    ).state;
    const chosen = new Set(
      await this.ids(
        scope,
        input.client,
        entitySelectedAmongSql(
          this.descriptor,
          scope,
          input.customerId,
          state,
          input.rowIds,
        ),
      ),
    );
    const selected: Record<string, boolean> = Object.fromEntries(
      input.rowIds.map((id) => [id, chosen.has(id)]),
    );
    // Only a grouped entity has group rows. An ungrouped one answers its row IDs alone.
    if (!this.descriptor.selection.group) return selected;
    const routes = input.groupRoutes ?? [];
    for (const route of routes) selected[route] = false;
    if (routes.length)
      for (let depth = 1; depth <= (input.by ?? []).length; depth++) {
        const sql = entityGroupSelectionSql(
          this.descriptor,
          scope,
          input.customerId,
          state,
          input.predicates ?? [],
          (input.by ?? []).slice(0, depth),
          routes,
        );
        for (const row of (await input.client.query(sql.text, sql.values)).rows)
          if (row['selected'] === true) selected[String(row['route'])] = true;
      }
    return selected;
  }
}
