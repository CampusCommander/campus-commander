/**
 * The shared refresh request: claim the IDs, start one sync job, and let `JobStart` create its row,
 * write its jobConfig, and start its flow (design 2.4 answer 7, design 7.2 rows `deviceSync` and
 * `userSync`, and the owner-approved job execution pattern).
 *
 * The class takes the descriptor first, as every kit class does (section 4). The descriptor
 * supplies the entity type, the two 503 reasons, and the logger context, so this module names no
 * entity value. The IDs arrive already scoped from their source, so the methods take no scope (N6).
 */
import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import {
  ENTITY_INFLIGHT_SECONDS,
  inflightKey,
  type SessionResponse,
} from '@campus/application-contracts';
import { z } from 'zod';
import type { CacheService } from '../cache/cache.service';
import { logSwallowedError } from '../error-log';
import type { JobStart } from '../jobs/job-start';

/** The entity parts that a refresh request reads. */
export interface EntityRefreshDescriptor {
  readonly type: 'device' | 'user';
  /** The 503 reason of a store failure. */
  readonly storeUnavailable: string;
  /** The logger context of a swallowed purge failure. */
  readonly refreshLog: string;
}

/** The job type and the data key of each entity type (design 7.2). */
const syncTypes = {
  device: { type: 'deviceSync', dataKey: 'devices' },
  user: { type: 'userSync', dataKey: 'users' },
} as const;

/** The `cc.sync_job_targets` answer: the covered IDs and their distinct OrgUnit paths. */
const syncTargets = z.object({
  ids: z
    .array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/))
    .min(1)
    .max(100_000),
  paths: z.array(z.string()),
});

/**
 * Start one refresh job for entity IDs. Each ID stays claimed for two minutes after its last
 * claim, so overlapping requests do not dispatch it twice.
 */
export class EntityRefresh {
  private readonly descriptor: EntityRefreshDescriptor;
  // Explicit fields: Node's type-stripping test runner rejects parameter properties.
  private readonly cache: Pick<CacheService, 'addMembers' | 'removeMembers'>;
  private readonly jobStart: Pick<JobStart, 'start'>;
  private readonly store: (sql: string, values: unknown[]) => Promise<unknown>;

  constructor(
    descriptor: EntityRefreshDescriptor,
    cache: Pick<CacheService, 'addMembers' | 'removeMembers'>,
    jobStart: Pick<JobStart, 'start'>,
    store: (sql: string, values: unknown[]) => Promise<unknown>,
  ) {
    this.descriptor = descriptor;
    this.cache = cache;
    this.jobStart = jobStart;
    this.store = store;
  }

  /**
   * Start one job for the given IDs. Returns the job ID, or null when every ID is already
   * claimed. A store or flow failure throws, because an explicit request reports its failure.
   */
  async request(
    session: SessionResponse,
    customerId: string,
    ids: readonly string[],
    correlationId: string,
  ): Promise<string | null> {
    if (ids.length === 0) return null;
    const syncType = syncTypes[this.descriptor.type];
    if (syncType === undefined)
      throw new ServiceUnavailableException({
        reason: this.descriptor.storeUnavailable,
      });
    // Reaping old files and overlays is housekeeping. A store fault here must not block the
    // refresh.
    await this.store('SELECT cc.purge_jobs($1,$2) AS result', [
      customerId,
      100,
    ]).catch((failure: unknown) =>
      logSwallowedError(this.descriptor.refreshLog, failure, correlationId),
    );
    const key = inflightKey(this.descriptor.type, customerId);
    let fresh: string[];
    try {
      fresh = await this.cache.addMembers(key, ids, ENTITY_INFLIGHT_SECONDS);
    } catch {
      throw new ServiceUnavailableException({
        reason: this.descriptor.storeUnavailable,
      });
    }
    if (fresh.length === 0) return null;
    let targets: z.infer<typeof syncTargets>;
    try {
      // The scope filter of the removed entity sync job function
      // (039-ou-scoped-access.sql:1684). It keeps the IDs whose stored row lies on a read scope
      // path of the person, raises 42501 when it keeps none, and answers the distinct OrgUnit
      // paths of the kept IDs.
      targets = syncTargets.parse(
        await this.store(
          'SELECT cc.sync_job_targets($1,$2,$3,$4,$5) AS result',
          [
            session.identity.id,
            session.identity.permissionVersion,
            customerId,
            this.descriptor.type,
            JSON.stringify(fresh),
          ],
        ),
      );
    } catch (error) {
      await this.cache.removeMembers(key, fresh).catch(() => undefined);
      // The store maps an access refusal itself, as the released path did.
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(
        { reason: this.descriptor.storeUnavailable },
        { cause: error },
      );
    }
    try {
      const answer = await this.jobStart.start({
        session,
        customerId,
        type: syncType.type,
        options: {},
        data: {
          [syncType.dataKey]: targets.ids.map((id) => ({ [id]: {} })),
        },
        targetCount: targets.ids.length,
        targetOrgUnitPaths: targets.paths,
        correlationId,
      });
      return answer.jobId;
    } catch (error) {
      // A refused start frees the claims, so the next read dispatches the IDs again.
      await this.cache.removeMembers(key, fresh).catch(() => undefined);
      throw error;
    }
  }

  /** Returns the job ID, or null when nothing new needed a refresh or the refresh failed. */
  async dispatch(
    session: SessionResponse,
    customerId: string,
    ids: readonly string[],
    correlationId: string,
  ): Promise<string | null> {
    try {
      return await this.request(session, customerId, ids, correlationId);
    } catch {
      // A page read leaves its grid unchanged when the refresh cannot start.
      return null;
    }
  }
}
