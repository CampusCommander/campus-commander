import { signal } from '@angular/core';
import type { GridApi, IRowNode } from 'ag-grid-community';
import { z } from 'zod';
import type {
  SelectionOp,
  SelectionSpec,
  ServerSideSelectionProvider,
  SsrmSelectionService,
} from '@libregrid/server-side-selection';
import type {
  EntityQueryDescriptor,
  EntityQueryParts,
  EntitySelectionOp,
  EntityStreamEvent,
} from './entity-descriptor';

/**
 * The selection provider of one entity (design section 5, EK-F2).
 *
 * The API keeps the selection. The provider turns the grid's terms into requests, keeps
 * the latest spec for the status bar, and counts each applied change. The descriptor
 * supplies the grid ID, the tab storage key, the schemas, the filter rules, and the
 * per-entity options.
 *
 * This module names no route, field, or noun of an entity. The request paths are relative
 * to the descriptor route, and the store adds that route through `entityRequest`.
 */

/** Sends one selection request. The path is relative to the descriptor route. */
export type EntitySelectionCall = (
  path: string,
  body: unknown,
  owns?: () => boolean,
) => Promise<Response | null>;

/** What one provider needs from the store that owns it. */
export interface EntitySelectionInput<TParts extends EntityQueryParts> {
  /** Sends one request. The store adds the descriptor route. */
  readonly call: EntitySelectionCall;
  /** The filters, columns, and grouped fields of the grid that the person sees. */
  readonly context: () => TParts['selectionContext'];
}

const idBatch = 2000;
const opBatch = 100;
/** The edge accepts 96 KiB bodies. Lists and operation groups stay well inside that. */
const listBudget = 28 * 1024;
const opsBudget = 56 * 1024;
const encoder = new TextEncoder();

/** Split a list in order, so each part serializes within the budget and holds at most `most` items. */
function sized<T>(items: readonly T[], budget: number, most: number): T[][] {
  const parts: T[][] = [];
  let part: T[] = [];
  let size = 2;
  for (const item of items) {
    const itemSize = encoder.encode(JSON.stringify(item)).length + 1;
    if (part.length && (size + itemSize > budget || part.length >= most)) {
      parts.push(part);
      part = [];
      size = 2;
    }
    part.push(item);
    size += itemSize;
  }
  if (part.length) parts.push(part);
  return parts;
}

/** The node that holds all rows. It never shows, and no load or filter change removes it. */
function rootNode<TRow>(api: GridApi<TRow>): IRowNode<TRow> | null {
  let node = api.getDisplayedRowAtIndex(0) ?? null;
  while (node?.parent) node = node.parent;
  return node;
}

function browserSession(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/** Each browser tab keeps its own selection. A reload in the same tab keeps it. */
export function entitySelectionTab<
  TRow,
  TEvent extends EntityStreamEvent,
  TParts extends EntityQueryParts,
>(
  descriptor: EntityQueryDescriptor<TRow, TEvent, TParts>,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = browserSession(),
): string {
  const storageKey = descriptor.selection.tabKey;
  try {
    const saved = storage?.getItem(storageKey);
    if (saved && z.uuid().safeParse(saved).success) return saved;
    const created = crypto.randomUUID();
    storage?.setItem(storageKey, created);
    return created;
  } catch {
    return crypto.randomUUID();
  }
}

const emptySpec = (): SelectionSpec => ({ terms: [], selectedCount: 0 });

/**
 * The LibreGrid selection provider of one entity. The API keeps the selection.
 *
 * An entity with a fence answers twice. A reset (another person signed in) invalidates
 * every request that an earlier person started. A spec read publishes only while no
 * selection change and no newer read came after it began, so an old answer never replaces
 * a newer selection (R1, R9). An entity without a fence publishes every answer.
 */
export class EntitySelectionProvider<
  TRow,
  TEvent extends EntityStreamEvent,
  TParts extends EntityQueryParts,
> implements ServerSideSelectionProvider
{
  /** The latest selection that the API reported, for the status bar. */
  readonly spec = signal<TParts['selectionSpec'] | null>(null);
  /**
   * Counts every applied selection change. The spec holds counts, so a same-count
   * row replacement leaves it unchanged. This count tells those changes apart.
   */
  readonly revision = signal(0);
  /**
   * The pending view's row IDs while that view is on, or null for the person's query.
   * Select All then selects exactly the rows on screen (SELECT-01).
   */
  readonly pendingScope = signal<readonly string[] | null>(null);

  /** Bumps when another person signs in. Answers of the earlier person never publish. */
  private epoch = 0;
  /** Bumps when a selection change starts. A superseded change stops its later batches. */
  private writeTicket = 0;
  /** Counts the published selection changes. A read taken before one stays unpublished. */
  private publishedWrites = 0;
  /** Numbers the started reads. An older read never restores a count that a newer one replaced. */
  private readTicket = 0;
  /** The LibreGrid service of the open grid. It queues the changes that the person makes. */
  private service: SsrmSelectionService | null = null;
  /** A change is in that queue. The next `applyOps` takes the complete queue. */
  private changeWaits = false;
  /** Counts the changes that wait for an answer of the API. */
  private writing = 0;
  /** The loaded rows resolved before such a change applied, so they show the old selection. */
  private rowsBehind = false;

  constructor(
    private readonly descriptor: EntityQueryDescriptor<TRow, TEvent, TParts>,
    private readonly input: EntitySelectionInput<TParts>,
  ) {}

  /**
   * Make each press of `Select All` and `Deselect All` send one operation (SELECT-01).
   *
   * LibreGrid 1.3.5 queues the operation of a press when a loaded row changes. A press that
   * changed no loaded row sent nothing, so a row off the loaded page stayed selected. The
   * root node stands for all rows and is always loaded, so each press now changes it too.
   * The queue keeps one operation for one press, after the row changes that still wait.
   */
  attach(service: SsrmSelectionService, api: GridApi<TRow>): void {
    this.service = service;
    this.changeWaits = false;
    this.rowsBehind = false;
    api.addEventListener('selectionChanged', ({ source }) => {
      // The source `api` shows an answer of the API. Every other source is the person.
      if (source !== 'api') this.changeWaits = true;
    });
    api.addEventListener('gridPreDestroyed', () => {
      if (this.service === service) this.service = null;
    });
    // LibreGrid is ready after its first rows load, so a row leads to the root here.
    let root = rootNode(api);
    const press = (selected: boolean): void => {
      root ??= rootNode(api);
      // The first source queues nothing. The second one queues the operation of the press.
      root?.setSelected(!selected, false, 'selectableChanged');
      root?.setSelected(selected, false, 'apiSelectAllFiltered');
    };
    const { deselectAll, selectAllFiltered } = service;
    service.deselectAll = () => {
      deselectAll.call(service);
      press(false);
    };
    service.selectAllFiltered = () => {
      selectAllFiltered.call(service);
      // Show All Selected holds selected rows only. An operation there would also select
      // every row outside that view. Without a loaded row, the press selects nothing.
      if (!service.isViewActive() && api.getSelectedNodes().length) press(true);
    };
  }

  /** Another person signed in. Drop the selection of the earlier person and fence its answers. */
  reset(): void {
    this.epoch++;
    this.writeTicket++;
    this.publishedWrites++;
    this.pendingScope.set(null);
    this.spec.set(null);
  }

  /**
   * The grid shows the pending view of these rows, or the query when the list is null.
   * Select All then names these IDs instead of the whole collection (R1-A).
   */
  setPending(ids: readonly string[] | null): void {
    const next = ids?.length ? [...new Set(ids)] : null;
    const current = this.pendingScope();
    if (next === current) return;
    if (
      next !== null &&
      current !== null &&
      next.length === current.length &&
      next.every((id, index) => id === current[index])
    )
      return;
    this.pendingScope.set(next);
    // The visible selection starts empty for the new scope. The server keeps the tab's
    // selection, and leaving the pending view reads it again (R1-A).
    this.clear();
  }

  /** A change ended the selection. Show it as empty before the provider reads it again (R10). */
  clear(): void {
    this.writeTicket++;
    this.publishedWrites++;
    this.spec.set(this.descriptor.selection.empty(new Date().toISOString()));
  }

  /** True while the answer still belongs to the caller. An entity without a fence owns all. */
  private owned(epoch: number): boolean {
    return !this.descriptor.selection.fence || epoch === this.epoch;
  }

  /** The columns of the grid's attribute filters, when the entity has them. */
  private columns(): readonly TParts['column'][] {
    return this.descriptor.selection.contextColumns(this.input.context());
  }

  /** The key of one grid and tab, as the entity schema accepts it. */
  private key(params: {
    gridId: string;
    tabId: string;
  }): TParts['selectionKey'] {
    return this.descriptor.selection.key({
      gridId: params.gridId,
      tabId: params.tabId,
    });
  }

  /** The spec of a response body, or null when the body is unreadable. */
  private parseSpec(body: unknown): TParts['selectionSpec'] | null {
    return this.descriptor.selection.spec(
      (body as { selection?: unknown } | null)?.selection,
    );
  }

  /** The spec as the grid reads it: filter terms, then group terms. */
  private gridSpec(spec: TParts['selectionSpec']): SelectionSpec {
    const columns = this.columns();
    const terms = this.descriptor.selection.terms(spec).map((term) => ({
      type: 'all' as const,
      filter: this.descriptor.filter.model(term.predicates, columns),
    }));
    const groups = (this.descriptor.selection.groups?.(spec) ?? []).map(
      (group) => ({ type: 'group' as const, route: [...group.route] }),
    );
    return {
      terms: [...terms, ...groups],
      selectedCount: spec.selectedCount,
    };
  }

  /** Sends one request. Null means a principal change fenced the answer. */
  private async send(
    path: string,
    body: unknown,
    epoch: number,
  ): Promise<unknown | null> {
    if (!this.owned(epoch)) return null;
    const owns = (): boolean => this.owned(epoch);
    const response = this.descriptor.selection.fence
      ? await this.input.call(path, body, owns)
      : await this.input.call(path, body);
    if (!this.owned(epoch)) return null;
    if (!response?.ok)
      throw new Error(this.descriptor.selection.unavailableText);
    const decoded: unknown = await response.json();
    // The body decodes after the request answers. A reset can land while it decodes (R1).
    return this.owned(epoch) ? decoded : null;
  }

  /** The operations of one grid change, as the entity API receives them. */
  private entityOps(
    op: SelectionOp,
    context: TParts['selectionContext'],
  ): EntitySelectionOp<TParts['predicate'], TParts['groupField']>[] {
    const rules = this.descriptor.selection;
    const pending = this.pendingScope();
    switch (op.op) {
      case 'selectAll': {
        // The pending view lists rows outside the person's filters, so an unrestricted
        // Select All would capture the whole collection. It selects exactly its rows.
        if (pending) {
          if (rules.pending.batches)
            return sized(pending, listBudget, idBatch).map(
              (
                ids,
              ): EntitySelectionOp<
                TParts['predicate'],
                TParts['groupField']
              > => ({ op: 'select', ids }),
            );
          if (pending.length) return [{ op: 'select', ids: [...pending] }];
        }
        const modeled = this.descriptor.filter.predicates(
          op.filter,
          this.columns(),
        );
        // The predicates that the grid cannot show join the grid filter (R4).
        const unshown = this.descriptor.filter.unshown;
        const kept = unshown ? unshown(rules.contextPredicates(context)) : [];
        const keep = this.descriptor.filter.keep;
        return [
          { op: 'selectAll', predicates: keep ? keep(modeled, kept) : modeled },
        ];
      }
      case 'deselectAll':
        return [{ op: 'deselectAll' }];
      case 'select':
      case 'deselect': {
        const batches: EntitySelectionOp<
          TParts['predicate'],
          TParts['groupField']
        >[] = [];
        for (const ids of sized(op.ids, listBudget, idBatch))
          batches.push({ op: op.op, ids });
        return batches;
      }
      // An entity without groups reports no group operation.
      case 'selectGroup':
      case 'deselectGroup': {
        if (!this.descriptor.grouping) return [];
        return [
          {
            op: op.op,
            predicates: rules.contextPredicates(context),
            by: rules.contextGroups?.(context) ?? [],
            route: op.route,
          },
        ];
      }
    }
  }

  async getSpec(params: {
    gridId: string;
    tabId: string;
  }): Promise<SelectionSpec> {
    const rules = this.descriptor.selection;
    if (!rules.fence) {
      const spec = this.parseSpec(
        await this.send('/selection', this.key(params), 0),
      );
      if (!spec) return emptySpec();
      this.spec.set(spec);
      return this.gridSpec(spec);
    }
    const epoch = this.epoch;
    const writes = this.publishedWrites;
    // The newest read owns the published count (R9).
    const read = ++this.readTicket;
    const spec = this.parseSpec(
      await this.send('/selection', this.key(params), epoch),
    );
    if (!spec || !this.owned(epoch)) return emptySpec();
    if (read !== this.readTicket || writes !== this.publishedWrites) {
      // A newer read or a selection change replaced this answer. Show the current selection.
      const current = this.spec();
      return current ? this.gridSpec(current) : emptySpec();
    }
    this.spec.set(spec);
    return this.gridSpec(spec);
  }

  async applyOps(params: {
    gridId: string;
    tabId: string;
    ops: SelectionOp[];
  }): Promise<void> {
    this.changeWaits = false;
    this.writing++;
    try {
      await this.write(params);
    } finally {
      this.writing--;
    }
    if (this.rowsBehind) this.service?.refresh();
  }

  private async write(params: {
    gridId: string;
    tabId: string;
    ops: SelectionOp[];
  }): Promise<void> {
    const rules = this.descriptor.selection;
    const epoch = rules.fence ? this.epoch : 0;
    const context = this.input.context();
    let ops: EntitySelectionOp<TParts['predicate'], TParts['groupField']>[];
    try {
      ops = params.ops.flatMap((op) => this.entityOps(op, context));
    } catch (error) {
      // A change that no query can express sends nothing, or it rejects the change.
      if (this.descriptor.filter.ignoreOpError?.(error)) return;
      throw error;
    }
    if (!ops.length) return;
    const ticket = rules.fence ? ++this.writeTicket : 0;
    for (const part of sized(ops, opsBudget, opBatch)) {
      if (!this.owned(epoch) || (rules.fence && ticket !== this.writeTicket))
        return;
      const spec = this.parseSpec(
        await this.send(
          '/selection/ops',
          { ...this.key(params), ops: part },
          epoch,
        ),
      );
      if (!rules.fence) {
        if (!spec) return;
        this.spec.set(spec);
        continue;
      }
      if (!this.owned(epoch) || ticket !== this.writeTicket || !spec) return;
      this.spec.set(spec);
      this.publishedWrites++;
    }
    if (this.owned(epoch)) this.revision.update((value) => value + 1);
  }

  async resolveSelected(params: {
    gridId: string;
    tabId: string;
    rowIds: string[];
    groupRoutes: string[];
  }): Promise<Record<string, boolean>> {
    const rules = this.descriptor.selection;
    const grouping = this.descriptor.grouping;
    const epoch = rules.fence ? this.epoch : 0;
    const context = this.input.context();
    const writes = this.publishedWrites;
    const selected: Record<string, boolean> = {};
    const rows = sized(params.rowIds, listBudget, idBatch);
    const routes = grouping
      ? sized(params.groupRoutes, listBudget, idBatch)
      : [];
    // Group rows resolve without leaf rows, so at least one request goes out.
    const batches = Math.max(1, rows.length, routes.length);
    for (let batch = 0; batch < batches; batch++) {
      if (!this.owned(epoch)) return {};
      const body = await this.send(
        '/selection/resolve',
        {
          ...this.key(params),
          rowIds: rows[batch] ?? [],
          ...(grouping
            ? {
                groupRoutes: routes[batch] ?? [],
                predicates: rules.contextPredicates(context),
                by: rules.contextGroups?.(context) ?? [],
              }
            : { predicates: rules.contextPredicates(context) }),
        },
        epoch,
      );
      // A reset discards the rows read under the earlier person, accumulated batches too (R1).
      if (body === null || !this.owned(epoch)) return {};
      Object.assign(
        selected,
        z
          .record(z.string(), z.boolean())
          .parse((body as { selected?: unknown }).selected),
      );
    }
    // A change that the API applied during this read makes the answer old. Read again.
    if (writes !== this.publishedWrites) return this.resolveSelected(params);
    // A change that still waits makes the answer old later. `applyOps` then reads again.
    this.rowsBehind = this.changeWaits || this.writing > 0;
    return selected;
  }
}

/**
 * What Select All and group selection captured, with the explicit changes (SELECT-01).
 * A term without predicates names the whole collection.
 */
export function entitySelectionScope<
  TRow,
  TEvent extends EntityStreamEvent,
  TParts extends EntityQueryParts,
>(
  descriptor: EntityQueryDescriptor<TRow, TEvent, TParts>,
  spec: TParts['selectionSpec'] | null,
  columns: readonly TParts['column'][] = [],
): string {
  if (!spec) return '';
  const terms = descriptor.selection.terms(spec);
  const groups = descriptor.selection.groups?.(spec) ?? [];
  if (!terms.length && !groups.length) return '';
  const termText = terms
    .map((term) =>
      term.predicates.length
        ? term.predicates
            .map((predicate) => descriptor.filter.chip(predicate, columns))
            .join(' and ')
        : `All ${descriptor.nouns.many}`,
    )
    .join('; ');
  const grouping = descriptor.grouping;
  const groupText = grouping
    ? groups
        .map((group) =>
          group.route
            .map((routeKey, level) => grouping.label(group.by[level], routeKey))
            .join(' › '),
        )
        .join('; ')
    : '';
  return [
    ...(termText ? [`Selected by filter: ${termText}`] : []),
    ...(groupText ? [`Selected groups: ${groupText}`] : []),
    ...(spec.added ? [`${spec.added} added`] : []),
    ...(spec.excluded ? [`${spec.excluded} excluded`] : []),
  ].join(' · ');
}
