import {
  ConflictException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  USER_ATTRIBUTE_CATEGORY_LIMIT,
  USER_ATTRIBUTE_FIELD_LIMIT,
  googleFailureSchema,
  userAttributeCategoriesSchema,
  type SessionResponse,
  type UserAttributeCategories,
} from '@campus/application-contracts';
import { logSwallowedError } from '../error-log';
import type { DirectorySyncOutcome } from '../jobs/directory-sync';

/** The cache rule of B section 9: a category read stays current for 24 hours. */
export const USER_CATEGORY_CACHE_MILLISECONDS = 24 * 60 * 60 * 1000;
/** The Google read deadline of B section 9. The reader applies it again to its own call. */
export const USER_CATEGORY_DEADLINE_MILLISECONDS = 25_000;

/** The connection, the cache, the background start, and the bounded wait of one category read. */
export interface UserCategoryPort {
  /** The connected customer from cc.entity_job_reader. Null means no connection. */
  connection(
    session: SessionResponse,
  ): Promise<{ customerId: string; generation: number } | null>;
  /** The cached set. Null means no connection. It carries no category before the first read. */
  cached(session: SessionResponse): Promise<UserAttributeCategories | null>;
  /** Start one job in the background through the 7c1 claim. Never throws. */
  startStale(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
  ): Promise<void>;
  /** Start or join the claimed job and wait for its terminal execution (7c1). */
  refresh(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
    deadlineMilliseconds: number,
  ): Promise<DirectorySyncOutcome>;
}

export interface UserCategoryOptions {
  /** The clock of the cache rule. The tests pass their own. */
  now?(): number;
  deadlineMilliseconds?: number;
}

/** The empty read of a customer without a category. */
export function emptyUserAttributeCategories(): UserAttributeCategories {
  return {
    categories: [],
    limits: {
      categories: 0,
      categoryLimit: USER_ATTRIBUTE_CATEGORY_LIMIT,
      attributes: 0,
      attributeLimit: USER_ATTRIBUTE_FIELD_LIMIT,
    },
    observedAt: null,
  };
}

/** Map an execution failure code to the Google failure set (Ruling 6). */
function executionFailureCode(failure: string | null): string {
  return failure !== null && googleFailureSchema.safeParse(failure).success
    ? failure
    : 'request-failed';
}

/**
 * The category read of B section 10 row 1, by the cache rules of B section 9 and the directory
 * sync rules of 7c head Rulings 4 and 5 (slice 7c2 Rulings 5 to 7). The route reads no Google
 * value and holds no credential. A stale set answers the cache and starts one background job. A
 * set that no job ever filled and a Refresh start or join the job and wait for its execution.
 */
export class UserAttributeCategoriesRoute {
  private readonly port: UserCategoryPort;
  private readonly now: () => number;
  private readonly deadlineMilliseconds: number;

  constructor(port: UserCategoryPort, options: UserCategoryOptions = {}) {
    this.port = port;
    this.now = options.now ?? Date.now;
    this.deadlineMilliseconds =
      options.deadlineMilliseconds ?? USER_CATEGORY_DEADLINE_MILLISECONDS;
  }

  private readFailure(failure: string) {
    return new ServiceUnavailableException({
      reason: 'user-schema-read-failed',
      failure,
    });
  }

  /**
   * Keep an authority refusal or a required conflict of the job start. Convert any other failure
   * of the connection, cache, or job start to the category 503 contract (review round 1, R3).
   */
  private normalizeInfrastructure(
    error: unknown,
    correlationId: string,
  ): never {
    if (
      error instanceof HttpException &&
      [401, 403, 409].includes(error.getStatus())
    )
      throw error;
    logSwallowedError('UserAttributeCategoriesRoute', error, correlationId);
    throw this.readFailure('request-failed');
  }

  private async cachedAnswer(
    session: SessionResponse,
    correlationId: string,
  ): Promise<UserAttributeCategories | null> {
    try {
      return await this.port.cached(session);
    } catch (error) {
      this.normalizeInfrastructure(error, correlationId);
    }
  }

  private async connectionAnswer(
    session: SessionResponse,
    correlationId: string,
  ): Promise<{ customerId: string; generation: number } | null> {
    try {
      return await this.port.connection(session);
    } catch (error) {
      this.normalizeInfrastructure(error, correlationId);
    }
  }

  /** Answer the stored set in its base shape, also after a refused older read. */
  private async storedAnswer(
    session: SessionResponse,
    correlationId: string,
  ): Promise<UserAttributeCategories> {
    const cached = await this.cachedAnswer(session, correlationId);
    return userAttributeCategoriesSchema.parse(
      cached ?? emptyUserAttributeCategories(),
    );
  }

  /** Start the job of a stale set and answer at once. A failed or refused start logs only. */
  private startInBackground(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
  ): void {
    try {
      void this.port
        .startStale(session, customerId, correlationId)
        .catch((error: unknown) =>
          logSwallowedError(
            'UserAttributeCategoriesRoute',
            error,
            correlationId,
          ),
        );
    } catch (error) {
      logSwallowedError('UserAttributeCategoriesRoute', error, correlationId);
    }
  }

  /** Wait for the terminal job execution and answer the cache or its failure (Ruling 6). */
  private async waitedAnswer(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
  ): Promise<UserAttributeCategories> {
    let outcome: DirectorySyncOutcome;
    try {
      outcome = await this.port.refresh(
        session,
        customerId,
        correlationId,
        this.deadlineMilliseconds,
      );
    } catch (error) {
      this.normalizeInfrastructure(error, correlationId);
    }
    if (outcome.timedOut) throw this.readFailure('network-failure');
    if (outcome.status === 'completed')
      return this.storedAnswer(session, correlationId);
    throw this.readFailure(executionFailureCode(outcome.failure));
  }

  /** Start or join the job now, wait for its terminal execution, and answer the cache. */
  async refresh(session: SessionResponse): Promise<UserAttributeCategories> {
    const correlationId = randomUUID();
    const connection = await this.connectionAnswer(session, correlationId);
    if (!connection)
      throw new ConflictException({ reason: 'connection-required' });
    return this.waitedAnswer(session, connection.customerId, correlationId);
  }

  /**
   * Read the categories of the tab (Ruling 5). A cache younger than 24 hours answers alone. A
   * stale cache answers at once and starts one background job. A set that no job ever filled
   * starts or joins the job and waits. No connection answers the empty set and starts no job.
   */
  async read(session: SessionResponse): Promise<UserAttributeCategories> {
    const correlationId = randomUUID();
    const cached = await this.cachedAnswer(session, correlationId);
    if (!cached) return emptyUserAttributeCategories();
    const observedAt = cached.observedAt ? Date.parse(cached.observedAt) : NaN;
    if (
      Number.isFinite(observedAt) &&
      this.now() - observedAt < USER_CATEGORY_CACHE_MILLISECONDS
    )
      return cached;
    const connection = await this.connectionAnswer(session, correlationId);
    if (!connection) return emptyUserAttributeCategories();
    if (cached.observedAt === null)
      return this.waitedAnswer(session, connection.customerId, correlationId);
    this.startInBackground(session, connection.customerId, correlationId);
    return cached;
  }
}
