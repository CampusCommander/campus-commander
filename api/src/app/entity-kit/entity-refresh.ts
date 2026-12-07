/**
 * The shared refresh request: claim the IDs, create one sync job, and start its flow
 * (design section 5, the first EK-B3 Refresh row).
 *
 * The class takes the descriptor first, as every kit class does (section 4). The descriptor
 * supplies the entity type, the two 503 reasons, and the logger context, so this module names
 * no entity value. The IDs arrive already scoped from their source, so the methods take no
 * scope (N6).
 */
import { randomUUID } from 'node:crypto';
import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import {
  ENTITY_INFLIGHT_SECONDS,
  ENTITY_SYNC_BATCH_SIZE,
  entitySyncJobSchema,
  inflightKey,
} from '@campus/application-contracts';
import type { EntityType } from '@campus/application-contracts';
import type { CacheService } from '../cache/cache.service';
import { logSwallowedError } from '../error-log';
import type { OrchestrationService } from '../orchestration/orchestration.service';

/** The entity parts that a refresh request reads. */
export interface EntityRefreshDescriptor {
  readonly type: EntityType;
  /** The 503 reason of a store failure. */
  readonly storeUnavailable: string;
  /** The logger context of a swallowed purge failure. */
  readonly refreshLog: string;
}

/**
 * Start one refresh job for entity IDs. Each ID stays claimed for two minutes after its last
 * claim, so overlapping requests do not dispatch it twice.
 */
export class EntityRefresh {
  private readonly descriptor: EntityRefreshDescriptor;
  // Explicit fields: Node's type-stripping test runner rejects parameter properties.
  private readonly cache: Pick<CacheService, 'addMembers' | 'removeMembers'>;
  private readonly orchestration: Pick<OrchestrationService, 'startEntitySync'>;
  private readonly store: (sql: string, values: unknown[]) => Promise<unknown>;

  constructor(
    descriptor: EntityRefreshDescriptor,
    cache: Pick<CacheService, 'addMembers' | 'removeMembers'>,
    orchestration: Pick<OrchestrationService, 'startEntitySync'>,
    store: (sql: string, values: unknown[]) => Promise<unknown>,
  ) {
    this.descriptor = descriptor;
    this.cache = cache;
    this.orchestration = orchestration;
    this.store = store;
  }

  /**
   * Start one job for the given IDs. Returns the job ID, or null when every ID is already
   * claimed. A store or flow failure throws, because an explicit request reports its failure.
   */
  async request(
    actor: readonly [string, number],
    customerId: string,
    ids: readonly string[],
    correlationId: string,
  ): Promise<string | null> {
    if (ids.length === 0) return null;
    // Reaping old jobs is housekeeping. A store fault here must not block the refresh.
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
    const jobId = randomUUID();
    let createdId: string;
    let batchCount: number;
    try {
      const job = entitySyncJobSchema.parse(
        await this.store(
          'SELECT cc.create_entity_sync_job($1,$2,$3,$4,$5,$6,$7,$8) AS result',
          [
            ...actor,
            customerId,
            this.descriptor.type,
            JSON.stringify(fresh),
            ENTITY_SYNC_BATCH_SIZE,
            jobId,
            correlationId,
          ],
        ),
      );
      createdId = job.jobId;
      batchCount = job.batchCount;
    } catch (error) {
      await this.cache.removeMembers(key, fresh).catch(() => undefined);
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException({
        reason: this.descriptor.storeUnavailable,
      });
    }
    try {
      await this.orchestration.startEntitySync({
        customerId,
        jobId: createdId,
        batchCount,
        correlationId,
      });
    } catch {
      await this.store(
        'SELECT cc.abandon_entity_sync_job($1,$2,$3,$4) AS result',
        [...actor, customerId, createdId],
      ).catch(() => undefined);
      await this.cache.removeMembers(key, fresh).catch(() => undefined);
      throw new ServiceUnavailableException({
        reason: 'orchestration-unavailable',
      });
    }
    return createdId;
  }

  /** Returns the job ID, or null when nothing new needed a refresh or the refresh failed. */
  async dispatch(
    actor: readonly [string, number],
    customerId: string,
    ids: readonly string[],
    correlationId: string,
  ): Promise<string | null> {
    try {
      return await this.request(actor, customerId, ids, correlationId);
    } catch {
      // A page read leaves its grid unchanged when the refresh cannot start.
      return null;
    }
  }
}
