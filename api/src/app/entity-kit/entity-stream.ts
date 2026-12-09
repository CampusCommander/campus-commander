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
  entityEventSchema,
  entityEventsChannel,
  isAuthorized,
  type Action,
  type EntityEvent,
  type SessionResponse,
} from '@campus/application-contracts';
import type { EntityDescriptor } from './entity-descriptor';
import { FULL_ACCESS, requireScope, scopeIds, scopeSync } from './entity-scope';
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

/** The two read callbacks and the job visibility of one feed. */
export interface EntityStreamReads<Sync, Failure> {
  /** True when the caller receives the failure of every job. */
  readonly seesEveryJob: boolean;
  /** The failure of one job, as the caller may see it. A missing header row reads null. */
  jobFailure(jobId: string): Promise<Failure | null>;
  /** The sync state projection of the caller. */
  sync(): Promise<Sync | null>;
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
  /** The audit rule of the read action. A denial writes the audit row of the refusal. */
  authorize(
    session: SessionResponse,
    action: Action,
    resource: { readonly kind: 'district'; readonly customerId: string },
    correlationId: string,
  ): Promise<unknown>;
}

/** One open feed: the sync state of the customer and the read scope of the request. */
export interface EntityOpenFeed<Sync> {
  readonly sync: Sync;
  readonly scope: ReadScope;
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
  /** True when the session holds jobs:read or jobs:manage at platform or district scope. */
  jobVisibility(session: SessionResponse, customerId: string): boolean;
}

export interface EntityStreamRecheck {
  /** False ends the stream, so the browser reconnects and reads the state it may no longer see. */
  allowed: boolean;
  /** The session of this ping when the check succeeded. */
  session: SessionResponse | null;
}

/**
 * One feed of one entity. The mapping never carries a job ID, a job record, or a requester,
 * and it never carries a failure that the caller cannot see.
 *
 * Fix 3: an event whose entity type differs from the descriptor type reads null here, and
 * this is the only entity filter of the stream. The entity type of an event is
 * `job.entityType` for `job-finished` and `entityType` for every other event. An event
 * without either reads null and never throws.
 *
 * Each read runs in the order and the place of the twin that this feed replaces, and the
 * feed catches no read error. N7: the batch ID lists pass through `scopeIds` and the sync
 * states pass through `scopeSync`.
 */
export function entityFeed<Sync, Failure>(
  descriptor: Pick<EntityDescriptor<unknown, unknown>, 'type' | 'stream'>,
  scope: ReadScope,
  reads: EntityStreamReads<Sync, Failure>,
): EntityStreamFeed {
  requireScope(scope);
  const { stream } = descriptor;
  // The scoped member needs the in-scope ID read and the in-scope count. A later slice supplies
  // both through the controller (S1 design 3.2 and 3.4), so this feed fails closed and forwards
  // no ID for the scoped member.
  const inScope = async (): Promise<never> => {
    throw new TypeError('The scoped stream read is not built.');
  };
  const count = async (): Promise<never> => {
    throw new TypeError('The scoped stream count is not built.');
  };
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
        return {
          event: stream.schema.parse({
            type: 'entity-batch',
            entityType: descriptor.type,
            ids: await scopeIds(scope, event.ids ?? [], inScope),
            removedIds: await scopeIds(scope, event.removedIds ?? [], inScope),
          }),
        };
      }
      if (event.type === 'job-finished') {
        if (failed) return { event: finished(null), end: true };
        const job = event.job ?? {};
        const failure = reads.seesEveryJob
          ? (job.failure ?? null)
          : await reads.jobFailure(job.jobId ?? '');
        return { event: finished(failure) };
      }
      if (event.type === 'full-sync') {
        if (failed)
          return {
            event: stream.schema.parse({
              type: 'full-sync',
              entityType: descriptor.type,
              sync: await scopeSync(
                scope,
                hideFailures(descriptor, event.sync),
                count,
              ),
            }),
            end: true,
          };
        if (reads.seesEveryJob)
          return {
            event: stream.schema.parse({
              type: 'full-sync',
              entityType: descriptor.type,
              sync: await scopeSync(scope, event.sync, count),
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
              sync ?? hideFailures(descriptor, event.sync),
              count,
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
 * Open one entity feed (section 5, the five gate steps; section 6, rule 1).
 *
 * It reads the sync state first, so a caller without the read action of the descriptor is
 * left out before the audit rule runs. A state of another customer answers null without
 * `authorize`. It then authorizes the read action for the district. A ForbiddenException
 * from either read answers null, and every other error throws, so a store failure refuses
 * the stream.
 *
 * It keeps the audit-writing `authorize` rule, so a denial writes its audit row. It does not
 * call `feedReadable`: the no-audit rule runs only for a feed that the stream leaves out.
 * It answers FULL_ACCESS as the scope of the request.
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
    await port.authorize(
      session,
      descriptor.readAction,
      { kind: 'district', customerId },
      correlationId,
    );
    return { sync, scope: FULL_ACCESS };
  } catch (error) {
    // A caller without the read action is left out of the feed. Every other failure refuses.
    if (error instanceof ForbiddenException) return null;
    throw error;
  }
}

/**
 * The open rule of one entity feed as a check that writes no audit row. `AuthService.authorize`
 * answers the same rule, and it records every denial. A stream that repeats this check on each
 * ping must not write a denial per ping, so the rule reads the grants directly.
 */
export function feedReadable(
  descriptor: Pick<EntityDescriptor<unknown, unknown>, 'readAction'>,
  phase: number | undefined,
  session: SessionResponse,
  customerId: string,
): boolean {
  return (
    phase === 3 &&
    isAuthorized(session.identity.grants, descriptor.readAction, {
      kind: 'district',
      customerId,
    })
  );
}

/**
 * One ping of one feed. The session must still hold the read action of the entity for the
 * customer, and its job visibility must not change. A changed visibility closes the stream,
 * so the browser reconnects and reads the failures it may now see or no longer see.
 *
 * The ping reads no row of the entity, so it reads no field of the descriptor. The
 * descriptor stays the first argument, as section 4 requires.
 */
export async function recheckFeed(
  descriptor: Pick<EntityDescriptor<unknown, unknown>, 'type'>,
  input: {
    auth: EntityStreamAuth;
    reads: EntityStreamPingReads;
    cookie: string | undefined;
    correlationId: string;
    customerId: string;
    seesEveryJob: boolean;
  },
): Promise<EntityStreamRecheck> {
  // The ping needs no field of the descriptor. It stays the first argument for section 4.
  void descriptor;
  try {
    const session = await input.auth.authenticate(
      input.cookie,
      'identity:read',
      input.correlationId,
      { slide: false },
    );
    const current = await input.reads.current(session);
    return {
      allowed:
        current?.customerId === input.customerId &&
        input.reads.jobVisibility(session, input.customerId) ===
          input.seesEveryJob,
      session,
    };
  } catch {
    return { allowed: false, session: null };
  }
}
