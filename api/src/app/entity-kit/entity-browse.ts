/**
 * The shared browse reads: the page total, the grid page, the row reads, the freshness state,
 * the detail row, and the OrgUnit list (design section 5, the second Pager row).
 *
 * Every function and method takes the descriptor first and the scope as a required argument.
 * A missing scope throws, so a forgotten argument fails closed (section 6, rule 3). The gated
 * read, the stored selection, and the refresh dispatch stay in each service. They reach this
 * class as arguments.
 */
import { NotFoundException } from '@nestjs/common';
import type {
  EntityDescriptor,
  EntityInventory,
  EntityQuery,
  EntitySelection,
} from './entity-descriptor';
import type { ReadClient } from './entity-read';
import type { EntityPager, EntityRowState, Rows } from './entity-pager';
import { requireScope } from './entity-scope';
import type { ReadScope } from './entity-scope';
import {
  entityDetailSql,
  entityInventorySql,
  entityOrgUnitsSql,
  entityRefreshingSql,
  entityStaleCountSql,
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

/** Run statements on one read client. */
const rowsOf =
  (client: ReadClient): Rows =>
  async (statement) =>
    (await client.query(statement.text, statement.values)).rows;

/**
 * The published inventory of the entity (section 6.2, N2). The scope slot changes nothing
 * today. OU slice S1 supplies the scoped count.
 */
export async function inventory(
  descriptor: { readonly inventory: EntityInventory },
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

  constructor(
    descriptor: EntityDescriptor<P, S, Row, Detail>,
    pager: EntityPager<P, S, Row, Detail>,
  ) {
    this.descriptor = descriptor;
    this.pager = pager;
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
}
