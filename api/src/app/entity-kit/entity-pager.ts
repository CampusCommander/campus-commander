/**
 * The shared pager: the query cache key, the cached row path, and the grid page (design
 * section 5, the two Pager rows).
 *
 * Every function and method takes the descriptor first and the scope as a required argument.
 * A missing scope throws, so a forgotten argument fails closed (section 6, rule 3).
 */
import { createHash } from 'node:crypto';
import {
  QUERY_CACHE_MAX_IDS,
  QUERY_CACHE_SECONDS,
  entityKey,
  queryCacheKey,
  queryGenerationKey,
} from '@campus/application-contracts';
import type { CacheService } from '../cache/cache.service';
import { logSwallowedError } from '../error-log';
import type {
  EntityDescriptor,
  EntityEntryValue,
  EntityQuery,
  EntitySelection,
} from './entity-descriptor';
import { requireScope, scopeKeyParts } from './entity-scope';
import type { ReadScope } from './entity-scope';
import {
  entityIdsSql,
  entityPageSql,
  entityRowsByIdSql,
  entityStaleIdsSql,
  idKeyOf,
  type SqlStatement,
} from './entity-sql';

export type Rows = (
  statement: SqlStatement,
) => Promise<Record<string, unknown>[]>;
export type PagerCache = Pick<
  CacheService,
  'get' | 'getMany' | 'listSlice' | 'replaceList' | 'remove'
>;

/** Every entity row names its ID and its stale state. */
export interface EntityRowState {
  readonly stale: boolean;
}

/** The actor, the connection, and the query shape of one page read. Paging is not part of it. */
export interface PageInput<P, S> {
  readonly customerId: string;
  readonly connectionGeneration: number;
  readonly actor: readonly [string, number];
  readonly query: EntityQuery<P, S>;
  readonly selection: EntitySelection<P> | null;
  readonly rows: Rows;
  readonly now?: number;
}

export interface PageRead<Row> {
  readonly rows: Row[];
  readonly matching: number;
  /** Stale rows to refresh: the whole result set on a miss, the page on a hit. */
  readonly stale: string[];
}

/** The rows of the requested IDs, in request order, and the IDs that no read answered. */
export interface Hydrated<Row> {
  readonly rows: Row[];
  readonly missing: string[];
}

/**
 * The query cache key covers who asks, the connection, and the query shape of the descriptor,
 * and then the scope parts (D2, N5). Paging is not part of it.
 */
export function queryCacheHash<P, S>(
  descriptor: {
    readonly cacheKeyParts: (query: EntityQuery<P, S>) => readonly unknown[];
  },
  scope: ReadScope,
  input: {
    readonly actor: readonly [string, number];
    readonly connectionGeneration: number;
    readonly query: EntityQuery<P, S>;
  },
): string {
  requireScope(scope);
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.actor[0],
        input.actor[1],
        input.connectionGeneration,
        ...descriptor.cacheKeyParts(input.query),
        ...scopeKeyParts(scope),
      ]),
    )
    .digest('base64url');
}

/** A cache view for one request. After any call rejects, every later call rejects without reaching Redis. */
function guarded(cache: PagerCache): PagerCache {
  let fault: unknown;
  const wrap =
    <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      if (fault) throw fault;
      try {
        return await call(...args);
      } catch (error) {
        fault = error;
        throw error;
      }
    };
  return {
    get: wrap((key: string) => cache.get(key)),
    getMany: wrap((keys: readonly string[]) => cache.getMany(keys)),
    listSlice: wrap((key: string, start: number, count: number) =>
      cache.listSlice(key, start, count),
    ),
    replaceList: wrap((key: string, ids: readonly string[], seconds: number) =>
      cache.replaceList(key, ids, seconds),
    ),
    remove: wrap((key: string) => cache.remove(key)),
  };
}

/**
 * Grid pages through the Redis query cache (D1, D2). A miss reads Postgres and stores the
 * ordered ID list. Rows come from the worker's entity records first and from Postgres for
 * the rest. The scope reaches every statement and the cache key.
 */
export class EntityPager<P, S, Row extends EntityRowState, Detail> {
  // Explicit field: Node's type-stripping test runner rejects parameter properties.
  private readonly descriptor: EntityDescriptor<P, S, Row, Detail>;
  private readonly cache: PagerCache;

  constructor(
    descriptor: EntityDescriptor<P, S, Row, Detail>,
    cache: PagerCache,
  ) {
    this.descriptor = descriptor;
    this.cache = cache;
  }

  /** Redis first per ID, Postgres for misses (D7, D9). Rows keep the order of `ids`. */
  async hydrate(
    scope: ReadScope,
    customerId: string,
    ids: readonly string[],
    rows: Rows,
    now = Date.now(),
  ): Promise<Hydrated<Row>> {
    requireScope(scope);
    return this.hydrateWith(this.cache, scope, customerId, ids, rows, now);
  }

  private async hydrateWith(
    cache: PagerCache,
    scope: ReadScope,
    customerId: string,
    ids: readonly string[],
    rows: Rows,
    now: number,
  ): Promise<Hydrated<Row>> {
    const unique = [...new Set(ids)];
    const found = new Map<string, Row>();
    const entries = new Map<string, EntityEntryValue>();
    let cached: (string | null)[] = [];
    try {
      cached = await cache.getMany(
        unique.map((id) => entityKey(this.descriptor.type, customerId, id)),
      );
    } catch {
      // A Redis fault reads every row from Postgres.
    }
    const recordId = this.descriptor.recordIdField;
    unique.forEach((id, index) => {
      const raw = cached[index];
      if (!raw) return;
      try {
        const entry = this.descriptor.entry.schema.parse(JSON.parse(raw));
        const record = entry.record as Record<string, unknown>;
        if (String(record[recordId]) === id) entries.set(id, entry);
      } catch {
        // An unreadable entry counts as an absent entry.
      }
    });
    if (unique.length) {
      const cutoff = this.descriptor.freshness(now);
      for (const row of await rows(
        entityRowsByIdSql(
          this.descriptor,
          scope,
          customerId,
          unique.map((id) => ({
            id,
            version: entries.get(id)?.version ?? null,
          })),
        ),
      )) {
        const id = String(row[idKeyOf(this.descriptor, scope)]);
        const entry = entries.get(id);
        // Only the current entry version serves its record. Every other ID takes its row.
        if (entry && String(entry.version) === String(row['entry_version']))
          found.set(id, this.recordRow(entry, row, now));
        else found.set(id, this.descriptor.row(row, cutoff));
      }
    }
    return {
      rows: unique.flatMap((id) => found.get(id) ?? []),
      missing: unique.filter((id) => !found.has(id)),
    };
  }

  /** The record of a current entry, with the overlay of the entity when it names one. */
  private recordRow(
    entry: EntityEntryValue,
    row: Record<string, unknown>,
    now: number,
  ): Row {
    const overlay = this.descriptor.entry.overlay;
    return overlay
      ? overlay(entry, row, now)
      : (entry.record as unknown as Row);
  }

  async page(scope: ReadScope, input: PageInput<P, S>): Promise<PageRead<Row>> {
    requireScope(scope);
    const { customerId, query, selection, rows } = input;
    const now = input.now ?? Date.now();
    // After one Redis fault the request skips Redis so the open transaction never idles on a dead connection.
    const cache = guarded(this.cache);
    // Show All Selected follows a selection that changes between requests.
    const key = selection ? null : await this.key(cache, scope, input);
    if (key) {
      const hit = await this.cached(
        cache,
        scope,
        customerId,
        key,
        query,
        rows,
        now,
      );
      if (hit) return hit;
    }
    const sql = entityPageSql(
      this.descriptor,
      scope,
      customerId,
      query,
      selection,
    );
    const matching = Number((await rows(sql.count))[0]?.['matching'] ?? 0);
    const cutoff = this.descriptor.freshness(now);
    const idKey = idKeyOf(this.descriptor, scope);
    const stale = (
      await rows(
        entityStaleIdsSql(
          this.descriptor,
          scope,
          customerId,
          query,
          selection,
          new Date(cutoff),
        ),
      )
    ).map((row) => String(row[idKey]));
    if (!key || matching > QUERY_CACHE_MAX_IDS) {
      return {
        rows: (await rows(sql.rows)).map((row) =>
          this.descriptor.row(row, cutoff),
        ),
        matching,
        stale,
      };
    }
    const ids = (
      await rows(
        entityIdsSql(
          this.descriptor,
          scope,
          customerId,
          query,
          QUERY_CACHE_MAX_IDS,
        ),
      )
    ).map((row) => String(row[idKey]));
    if (ids.length)
      await cache
        .replaceList(key, ids, QUERY_CACHE_SECONDS)
        .catch((failure: unknown) => logSwallowedError('EntityPager', failure));
    const read = await this.hydrateWith(
      cache,
      scope,
      customerId,
      ids.slice(query.offset, query.offset + query.limit),
      rows,
      now,
    );
    return { rows: read.rows, matching: ids.length, stale };
  }

  private async key(
    cache: PagerCache,
    scope: ReadScope,
    input: PageInput<P, S>,
  ): Promise<string | null> {
    try {
      const generation =
        (await cache.get(
          queryGenerationKey(this.descriptor.type, input.customerId),
        )) ?? '0';
      return queryCacheKey(
        this.descriptor.type,
        input.customerId,
        generation,
        queryCacheHash(this.descriptor, scope, input),
      );
    } catch {
      return null;
    }
  }

  /** A cached page, or null on a miss. A list that names an unknown row is dropped. */
  private async cached(
    cache: PagerCache,
    scope: ReadScope,
    customerId: string,
    key: string,
    query: EntityQuery<P, S>,
    rows: Rows,
    now: number,
  ): Promise<PageRead<Row> | null> {
    let slice: { length: number; ids: string[] };
    try {
      slice = await cache.listSlice(key, query.offset, query.limit);
    } catch {
      return null;
    }
    if (slice.length === 0) return null;
    const read = await this.hydrateWith(
      cache,
      scope,
      customerId,
      slice.ids,
      rows,
      now,
    );
    if (read.missing.length) {
      // LibreGrid shows a loading stub for each row that a block leaves out.
      await cache.remove(key).catch(() => undefined);
      return null;
    }
    return {
      rows: read.rows,
      matching: slice.length,
      stale: read.rows.filter((row) => row.stale).map((row) => this.rowId(row)),
    };
  }

  /** The ID of one row, read through the record ID field of the descriptor. */
  private rowId(row: Row): string {
    return String(
      (row as unknown as Record<string, unknown>)[
        this.descriptor.recordIdField
      ],
    );
  }
}
