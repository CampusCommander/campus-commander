/**
 * The shared stream feed, its listener, its open rule, and its ping (design sections 5, 6,
 * and 7.3). One feed forwards the events of one entity.
 *
 * The descriptor names the entity type, the read action, and the forwarding rules, so this
 * module names no entity value (eng-lead rule 2). The feed holds the only entity filter of
 * the stream (Fix 3). The kit imports no entity slice, so it declares the input event type
 * that its filter reads.
 */
import { ForbiddenException } from '@nestjs/common';
import {
  assetActionSchema,
  entityEventSchema,
  entityEventsChannel,
  type AssetAction,
  type AssetCoverage,
  type EntityEvent,
  type SessionResponse,
} from '@campus/application-contracts';
import type { EntityDescriptor } from './entity-descriptor';
import { requireScope, scopeClause, scopeIds, scopeSync } from './entity-scope';
import type { ReadScope } from './entity-scope';

/** The entity channel and its schema. Both entities share one channel (baseline section 3.4). */
export const entityListener = {
  channel: entityEventsChannel,
  parse: (message: string): EntityEvent | null => {
    try {
      const parsed = entityEventSchema.safeParse(JSON.parse(message));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  },
};

/** The finished job of a `job-finished` event, as the feed reads it. */
export interface EntityStreamJobInput {
  /** The job ID of the failure read. */
  readonly jobId?: string;
  /** The entity type of the job. It decides a `job-finished` event (Fix 3). */
  readonly entityType?: string;
  /** The failure that the job recorded. */
  readonly failure?: unknown;
}

/**
 * One event of the entity channel as the feed reads it. The feed receives the events of both
 * entity feeds and of the job feed, so this type carries the fields that decide an entity and
 * leaves the rest to the stream schema of the descriptor.
 */
export interface EntityStreamInput {
  /** The event type of the channel. */
  readonly type: string;
  /** The entity type of every event except `job-finished` (Fix 3). */
  readonly entityType?: string;
  /** The ID list of a batch event. The channel schema requires it. */
  readonly ids?: readonly string[];
  /** The removed ID list of a batch event. The channel schema requires it. */
  readonly removedIds?: readonly string[];
  /** The sync state of a full sync event. The stream schema of the descriptor parses it. */
  readonly sync?: unknown;
  /** The finished job of a `job-finished` event. The channel schema requires it. */
  readonly job?: EntityStreamJobInput;
}

/** One stream event that a feed produced, and whether its failure ends the stream. */
export interface EntityStreamForwarded {
  event: unknown;
  /** A failed read sends its event and then ends the stream. */
  end?: boolean;
}

/** The two read callbacks, the two scoped reads, and the job visibility of one feed. */
export interface EntityStreamReads<Sync, Failure> {
  /** True when the caller receives the failure of every job. */
  readonly seesEveryJob: boolean;
  /**
   * The failure of one job that the caller can see (S1 design 3.1 and 3.4; OU design 10.4).
   * A hidden job and a missing header row answer null, and the feed then sends no frame.
   */
  visibleJob(
    jobId: string,
  ): Promise<{ readonly failure: Failure | null } | null>;
  /** The sync state projection of the caller. */
  sync(): Promise<Sync | null>;
  /** The batch IDs that lie inside the read scope. A scoped feed reads once per batch (N7, EC9). */
  inScope(ids: readonly string[]): Promise<readonly string[]>;
  /** The sync state with the in-scope count of a scoped feed (N7, E13). */
  count(sync: Sync): Promise<Sync>;
}

/** One feed of the entity channel: its listener and its event mapping. */
export interface EntityStreamFeed {
  readonly listener: typeof entityListener;
  readonly forward: (
    event: EntityStreamInput,
    failed: boolean,
  ) => Promise<EntityStreamForwarded | null>;
}

/** The sync state parts that opening a feed reads. Its customer decides the open rule. */
export interface EntityFeedSync {
  readonly customerId: string;
}

/** The reads that opening one feed runs, in this order. */
export interface EntityFeedPort<Sync extends EntityFeedSync> {
  /**
   * The sync state projection of the caller. The protected read denies a caller without the
   * read action of the descriptor with SQLSTATE 42501, which the service raises as a
   * ForbiddenException before `authorize` runs.
   */
  sync(session: SessionResponse): Promise<Sync | null>;
  /**
   * The coverage rule of the read action for the customer. A denial writes the audit row of the
   * refusal (S1 design 3.4 item 1).
   */
  authorize(
    session: SessionResponse,
    action: AssetAction,
    customerId: string,
    correlationId: string,
  ): Promise<AssetCoverage>;
  /** The read scope of one gated read (S1 design 3.4 item 2, EC11). */
  scope(session: SessionResponse): Promise<ReadScope | null>;
}

/** One open feed: the sync state of the customer, the read scope, and the coverage at open. */
export interface EntityOpenFeed<Sync> {
  readonly sync: Sync;
  readonly scope: ReadScope;
  /** The coverage that `authorize` answered, so the ping compares against the open coverage. */
  readonly coverage: AssetCoverage;
}

/** The session check of one feed ping. */
export interface EntityStreamAuth {
  authenticate(
    cookie: string | undefined,
    action: string,
    correlationId: string,
    options: { slide: boolean },
  ): Promise<SessionResponse>;
}

/** The reads of one feed ping. */
export interface EntityStreamPingReads {
  /** The sync of the customer, after the read action of the session. */
  current(session: SessionResponse): Promise<{ customerId: string } | null>;
  /**
   * True when the session holds jobs:read or jobs:manage at platform or district scope, or holds
   * audit:read at platform scope (docs/workflows/audit.md, Permissions and failures).
   */
  jobVisibility(session: SessionResponse, customerId: string): boolean;
  /** The coverage that the open feed authorized, so the ping refuses a change of coverage. */
  coverage: AssetCoverage;
}

export interface EntityStreamRecheck {
  /** False ends the stream, so the browser reconnects and reads the state it may no longer see. */
  allowed: boolean;
  /** The session of this ping when the check succeeded. */
  session: SessionResponse | null;
}

/**
 * The in-scope IDs of one batch (S1 design 3.2 and 3.4, EC9). The customer binds as `$1` and the
 * batch IDs as `$2`; `scopeClause` appends its own values after them. No session value enters the
 * text. The statement holds no condition on `removed_at`, so a removed row keeps its stored path
 * (kit gap 9). `FULL_ACCESS` adds no clause.
 */
export function entityScopedIdsSql(
  descriptor: Pick<
    EntityDescriptor<unknown, unknown>,
    'from' | 'customerColumn' | 'idColumn' | 'scopeColumn' | 'readAction'
  >,
  scope: ReadScope,
  customerId: string,
  ids: readonly string[],
): { text: string; values: unknown[] } {
  requireScope(scope);
  const values: unknown[] = [customerId, ids];
  const scoped = scopeClause(descriptor, scope, values);
  return {
    text: `SELECT ${descriptor.idColumn} ${descriptor.from} WHERE ${descriptor.customerColumn}=$1 AND ${descriptor.idColumn}=ANY($2::text[])${scoped ? ` AND ${scoped}` : ''}`,
    values,
  };
}

/**
 * One feed of one entity. The mapping never carries a job ID, a job record, or a requester,
 * and it never carries a failure that the caller cannot see.
 *
 * A `job-finished` event reaches only a caller that sees its job. A holder of every job keeps
 * the base frame, and every other caller receives a frame only when `visibleJob` answers a row.
 * That caller's failed read, timed-out read, hidden job, and missing job ID send no frame
 * (S1 design 3.4; OU design 10.4).
 *
 * Fix 3: an event whose entity type differs from the descriptor type reads null here, and
 * this is the only entity filter of the stream. The entity type of an event is
 * `job.entityType` for `job-finished` and `entityType` for every other event. An event
 * without either reads null and never throws.
 *
 * Each read runs in the order and the place of the twin that this feed replaces, and the
 * feed catches no read error. N7: one `inScope` read answers the batch IDs of both lists, and
 * each full sync state passes through `scopeSync`. EC9: a scoped batch without an in-scope ID
 * sends no frame, and a failed read never forwards an input list or the channel count.
 */
export function entityFeed<Sync, Failure>(
  descriptor: Pick<EntityDescriptor<unknown, unknown>, 'type' | 'stream'>,
  scope: ReadScope,
  reads: EntityStreamReads<Sync, Failure>,
): EntityStreamFeed {
  requireScope(scope);
  const { stream } = descriptor;
  const finished = (failure: unknown) =>
    stream.schema.parse(
      stream.jobFinishedType
        ? { type: 'job-finished', entityType: descriptor.type, failure }
        : { type: 'job-finished', failure },
    );
  return {
    listener: entityListener,
    forward: async (event, failed) => {
      const entityType =
        event.type === 'job-finished'
          ? event.job?.entityType
          : event.entityType;
      if (entityType !== descriptor.type) return null;
      if (event.type === 'entity-batch') {
        const ids = event.ids ?? [];
        const removedIds = event.removedIds ?? [];
        // One in-scope read per batch and scoped session, of both lists together (N7, EC9).
        const allowed = await scopeIds(
          scope,
          [...ids, ...removedIds],
          reads.inScope,
        );
        // The feed forwards only input IDs that the answer holds, each list in input order.
        const held = new Set<string>(allowed);
        const keep = (list: readonly string[]) =>
          list.filter((id) => held.has(id));
        const inside = keep(ids);
        const removed = keep(removedIds);
        // The scoped member holds a principal; FULL_ACCESS holds none (slot rule 2).
        // A scoped batch without an in-scope ID sends no frame. A FULL_ACCESS batch keeps its
        // base answer.
        const scoped = 'principalId' in scope;
        if (scoped && !inside.length && !removed.length) return null;
        return {
          event: stream.schema.parse({
            type: 'entity-batch',
            entityType: descriptor.type,
            ids: inside,
            removedIds: removed,
          }),
        };
      }
      if (event.type === 'job-finished') {
        const job = event.job ?? {};
        // A holder of every job keeps the base answers of either path, with no read.
        if (reads.seesEveryJob)
          return failed
            ? { event: finished(null), end: true }
            : { event: finished(job.failure ?? null) };
        // A caller that reads its own jobs receives a frame only for a job that it may see.
        // A failed read and a missing job ID send no frame, so the stream fails closed (S1
        // design 3.4; OU design 10.4). The feed catches no read error, so a rejected or
        // timed-out read reaches `fail`, which ends the stream.
        if (failed || !job.jobId) return null;
        const visible = await reads.visibleJob(job.jobId);
        return visible ? { event: finished(visible.failure) } : null;
      }
      if (event.type === 'full-sync') {
        if (failed)
          return {
            event: stream.schema.parse({
              type: 'full-sync',
              entityType: descriptor.type,
              sync: await scopeSync(
                scope,
                hideFailures(descriptor, event.sync) as Sync,
                reads.count,
              ),
            }),
            end: true,
          };
        if (reads.seesEveryJob)
          return {
            event: stream.schema.parse({
              type: 'full-sync',
              entityType: descriptor.type,
              sync: await scopeSync(scope, event.sync as Sync, reads.count),
            }),
          };
        // The projection runs the predicate for each failure requester of the twin.
        const sync = await reads.sync();
        return {
          event: stream.schema.parse({
            type: 'full-sync',
            entityType: descriptor.type,
            sync: await scopeSync(
              scope,
              (sync ?? hideFailures(descriptor, event.sync)) as Sync,
              reads.count,
            ),
          }),
        };
      }
      // An extra event carries no read. A failed read ends the stream after it.
      if (stream.extraEvents.includes(event.type))
        return {
          event: stream.schema.parse({
            type: event.type,
            entityType: descriptor.type,
          }),
          ...(failed ? { end: true } : {}),
        };
      // No other channel event reaches a feed.
      return null;
    },
  };
}

/**
 * The sync state without the failures that the caller cannot see. Each field that
 * `descriptor.stream.hiddenFailures` names reads null, so the entity keeps its own rule.
 */
export function hideFailures<Sync>(
  descriptor: Pick<EntityDescriptor<unknown, unknown>, 'stream'>,
  sync: Sync,
): Sync {
  const cleared = { ...(sync as Record<string, unknown>) };
  for (const field of descriptor.stream.hiddenFailures) cleared[field] = null;
  return cleared as Sync;
}

/**
 * Open one entity feed (S1 design 3.4 items 1 and 2; section 5, the five gate steps; section 6,
 * rule 1).
 *
 * It reads the sync state first, so a caller without the read action of the descriptor is
 * left out before the coverage rule runs. A state of another customer answers null without
 * `authorize`. It then authorizes the coverage of the read action for the customer, which writes
 * the audit row of a denial, and reads the scope of one gated read. A ForbiddenException from
 * any of the three reads answers null, and every other error throws, so a store failure refuses
 * the stream.
 *
 * A null scope and an unknown coverage answer null, so the feed never opens on a scope that no
 * gated read answered. The open feed holds the coverage that `authorize` answered, so the ping
 * compares against the open coverage (item 4). `openFeed` names no `FULL_ACCESS`.
 */
export async function openFeed<Sync extends EntityFeedSync>(
  descriptor: Pick<EntityDescriptor<unknown, unknown>, 'readAction'>,
  port: EntityFeedPort<Sync>,
  session: SessionResponse,
  customerId: string,
  correlationId: string,
): Promise<EntityOpenFeed<Sync> | null> {
  try {
    const sync = await port.sync(session);
    if (!sync || sync.customerId !== customerId) return null;
    // The descriptor names one asset action, so the coverage rule takes it unchanged.
    const action = assetActionSchema.parse(descriptor.readAction);
    const coverage = await port.authorize(
      session,
      action,
      customerId,
      correlationId,
    );
    // An unknown coverage refuses the feed. It never opens as full access.
    if (coverage !== 'all' && coverage !== 'scoped') return null;
    const scope = await port.scope(session);
    if (!scope) return null;
    return { sync, scope, coverage };
  } catch (error) {
    // A caller without the read action is left out of the feed. Every other failure refuses.
    if (error instanceof ForbiddenException) return null;
    throw error;
  }
}

/**
 * The open rule of one entity feed as a check that writes no audit row (S1 design 3.4 item 3).
 * `authorizeCoverage` answers the same rule, and it records every denial. A stream that repeats
 * this check on each ping must not write a denial per ping, so the rule reads the identity
 * coverage alone. It reads no grant, so a district grant without a coverage entry opens nothing.
 *
 * The customer decides nothing here: a coverage entry is the whole rule. The parameter keeps its
 * place, because section 4 fixes the argument order.
 */
export function feedReadable(
  descriptor: Pick<EntityDescriptor<unknown, unknown>, 'readAction'>,
  phase: number | undefined,
  session: SessionResponse,
  customerId: string,
): boolean {
  void customerId;
  return (
    phase === 3 &&
    session.identity.assetCoverage.some(
      (entry) => entry.action === descriptor.readAction,
    )
  );
}

/**
 * One ping of one feed. The session must still hold the read action of the entity for the
 * customer, its coverage must equal the coverage of the open feed, and its job visibility must
 * not change. A changed coverage or visibility closes the stream, so the browser reconnects and
 * reads the rows and the failures it may now see or no longer see (S1 design 3.4 item 4).
 *
 * It keeps its `current` read before the coverage check. The descriptor stays the first
 * argument, as section 4 requires.
 */
export async function recheckFeed(
  descriptor: Pick<EntityDescriptor<unknown, unknown>, 'type' | 'readAction'>,
  input: {
    auth: EntityStreamAuth;
    reads: EntityStreamPingReads;
    cookie: string | undefined;
    correlationId: string;
    customerId: string;
    seesEveryJob: boolean;
  },
): Promise<EntityStreamRecheck> {
  try {
    const session = await input.auth.authenticate(
      input.cookie,
      'identity:read',
      input.correlationId,
      { slide: false },
    );
    const current = await input.reads.current(session);
    // A missing entry refuses, as an entry of another coverage does.
    const entry = session.identity.assetCoverage.find(
      (item) => item.action === descriptor.readAction,
    );
    return {
      allowed:
        current?.customerId === input.customerId &&
        entry?.coverage === input.reads.coverage &&
        input.reads.jobVisibility(session, input.customerId) ===
          input.seesEveryJob,
      session,
    };
  } catch {
    return { allowed: false, session: null };
  }
}
