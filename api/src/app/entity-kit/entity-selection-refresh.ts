/**
 * The shared Refresh Selected: resolve the stored selection to row IDs, then start one
 * refresh job (design section 5, the fourth EK-B3 Refresh row, and section 6, N6).
 *
 * The class takes the descriptor first, as every kit class does (section 4). The descriptor
 * supplies the selection rules, the removed marker column, and the two 503 reasons. The
 * method reads rows, so it takes the scope as a required argument (rule 3).
 */
import {
  ConflictException,
  HttpException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { SessionResponse } from '@campus/application-contracts';
import type { EntityDescriptor } from './entity-descriptor';
import { requireScope } from './entity-scope';
import type { ReadScope } from './entity-scope';
import { entitySelectionIdsSql, idKeyOf } from './entity-sql';
import {
  hasSelection,
  parseSelection,
  selectionStorageKey,
  type EntitySelectionKey,
  type EntitySelectionState,
} from './entity-selection';

/** The preview and cc.create_entity_sync_job both bound one selection at 100,000 rows. */
export const MAX_SELECTION_REFRESH = 100_000;
/** IDs travel into Google request paths. Only plain identifiers enter a job. */
const plainId = /^[A-Za-z0-9_-]{1,128}$/;

interface QueryResult {
  rows: Record<string, unknown>[];
}
interface QueryClient {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
}
export interface SelectionRefreshDatabase {
  transaction<T>(run: (client: QueryClient) => Promise<T>): Promise<T>;
}
export interface SelectionRefreshCache {
  get(key: string): Promise<string | null>;
}
export interface SelectionRefreshDispatch {
  request(
    actor: readonly [string, number],
    customerId: string,
    ids: readonly string[],
    correlationId: string,
  ): Promise<string | null>;
}

export interface SelectionRefreshAnswer {
  jobId: string | null;
  selected: number;
}

/** A new job answers 201. A selection whose rows are all claimed answers 200. */
export function selectionRefreshStatus(
  answer: SelectionRefreshAnswer,
): 200 | 201 {
  return answer.jobId === null ? 200 : 201;
}

/**
 * Refresh Selected: resolve the stored selection to row IDs, then start one refresh job.
 * Removed rows and non-plain IDs stay out of the job, the same rule the preview applies.
 */
export class EntitySelectionRefresh<P, S> {
  private readonly descriptor: EntityDescriptor<P, S>;
  private readonly database: SelectionRefreshDatabase;
  private readonly cache: SelectionRefreshCache;
  private readonly refresh: SelectionRefreshDispatch;

  constructor(
    descriptor: EntityDescriptor<P, S>,
    database: SelectionRefreshDatabase,
    cache: SelectionRefreshCache,
    refresh: SelectionRefreshDispatch,
  ) {
    this.descriptor = descriptor;
    this.database = database;
    this.cache = cache;
    this.refresh = refresh;
  }

  private async stored(
    session: SessionResponse,
    key: EntitySelectionKey,
  ): Promise<string | null> {
    try {
      return await this.cache.get(
        selectionStorageKey(this.descriptor, session.identity.id, key),
      );
    } catch {
      throw new ServiceUnavailableException({
        reason: this.descriptor.storeUnavailable,
      });
    }
  }

  private async selectedRows(
    scope: ReadScope,
    customerId: string,
    state: EntitySelectionState<P>,
  ) {
    const sql = entitySelectionIdsSql(
      this.descriptor,
      scope,
      customerId,
      state,
    );
    try {
      return await this.database.transaction(
        async (client) => (await client.query(sql.text, sql.values)).rows,
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException({
        reason: this.descriptor.storeUnavailable,
      });
    }
  }

  async request(
    scope: ReadScope,
    session: SessionResponse,
    customerId: string,
    key: EntitySelectionKey,
    correlationId: string,
  ): Promise<SelectionRefreshAnswer> {
    requireScope(scope);
    const { state, expiredAt } = parseSelection(
      this.descriptor,
      await this.stored(session, key),
    );
    if (expiredAt)
      throw new ConflictException({ reason: 'selection-expired', expiredAt });
    if (!hasSelection(this.descriptor, state))
      throw new UnprocessableEntityException({ reason: 'nothing-selected' });
    const rows = await this.selectedRows(scope, customerId, state);
    if (rows.length > MAX_SELECTION_REFRESH)
      throw new UnprocessableEntityException({
        reason: 'selection-too-large',
      });
    const removed = this.descriptor.selection.removedColumn;
    const idKey = idKeyOf(this.descriptor, scope);
    const ids = rows
      .filter((row) => !row[removed] && plainId.test(String(row[idKey])))
      .map((row) => String(row[idKey]));
    if (ids.length === 0)
      throw new UnprocessableEntityException({ reason: 'nothing-selected' });
    const jobId = await this.refresh.request(
      [session.identity.id, session.identity.permissionVersion],
      customerId,
      ids,
      correlationId,
    );
    return { jobId, selected: ids.length };
  }
}
