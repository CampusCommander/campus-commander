/**
 * The shared domain refresh: start the full entity sync, then check the two domain reads
 * (design section 5, the second EK-B3 Refresh row, and section 6, N6).
 *
 * The class takes the descriptor first, as every kit class does (section 4). A domain
 * refresh reads no row of its entity, so the kit reads no field of the descriptor.
 */
import { ForbiddenException, HttpException } from '@nestjs/common';
import type {
  EntityType,
  GoogleHealth,
  GoogleHealthCapability,
  GoogleHealthFailure,
  SessionResponse,
} from '@campus/application-contracts';
import { requireScope, scopeCoversDomain } from './entity-scope';
import type { ReadScope } from './entity-scope';

/** The two reads that a Refresh Domain request refreshes. */
const refreshCapabilities: GoogleHealthCapability[] = [
  'customer-identity',
  'domain-observations',
];

/** The sync state parts that a domain refresh reads. */
export interface DomainRefreshSync {
  readonly customerId: string;
  readonly generation: number;
}

export interface DomainRefreshPort<Sync extends DomainRefreshSync> {
  /** Authorize connection:diagnose for this district. */
  authorize(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
  ): Promise<void>;
  /** Start the full sync. A running sync throws 409. A start failure throws 503. */
  requestSync(
    session: SessionResponse,
    current: Sync,
    correlationId: string,
  ): Promise<Sync>;
  /** Run the two capability checks and answer the stored health state. */
  checkHealth(
    session: SessionResponse,
    customerId: string,
    generation: number,
    capabilities: GoogleHealthCapability[],
    correlationId: string,
  ): Promise<GoogleHealth>;
}

export interface DomainRefreshAnswer {
  status: 'refreshed' | 'failed';
  reason: GoogleHealthFailure | 'busy' | 'unavailable' | null;
}

export interface DomainRefreshResult<Sync> {
  sync: Sync;
  domain: DomainRefreshAnswer;
}

/**
 * Refresh Domain: start the full entity sync, then check the domain details. The sync carries
 * each row's org unit and battery data, so no Google org unit tree read runs here.
 */
export class EntityDomainRefresh<Sync extends DomainRefreshSync> {
  /**
   * The entity of this refresh. A domain refresh reads no row, so the kit reads no other field
   * of the descriptor. It stays the first constructor argument, as section 4 requires.
   */
  readonly descriptor: { readonly type: EntityType };
  private readonly port: DomainRefreshPort<Sync>;

  constructor(
    descriptor: { readonly type: EntityType },
    port: DomainRefreshPort<Sync>,
  ) {
    this.descriptor = descriptor;
    this.port = port;
  }

  private async domain(
    session: SessionResponse,
    sync: Sync,
    correlationId: string,
  ): Promise<DomainRefreshAnswer> {
    try {
      const health = await this.port.checkHealth(
        session,
        sync.customerId,
        sync.generation,
        refreshCapabilities,
        correlationId,
      );
      // The stored state lists every capability. Only this refresh decides the answer.
      const failed = health.capabilities.find(
        (entry: GoogleHealth['capabilities'][number]) =>
          refreshCapabilities.includes(entry.capability) &&
          entry.failure !== null,
      );
      return failed
        ? { status: 'failed', reason: failed.failure }
        : { status: 'refreshed', reason: null };
    } catch (error) {
      // A check failure leaves the sync running. The client names each cause.
      return {
        status: 'failed',
        reason:
          error instanceof HttpException && error.getStatus() === 429
            ? 'busy'
            : 'unavailable',
      };
    }
  }

  async request(
    scope: ReadScope,
    session: SessionResponse,
    current: Sync,
    correlationId: string,
  ): Promise<DomainRefreshResult<Sync>> {
    requireScope(scope);
    // A domain refresh covers every unit of its district. The refusal comes before the
    // authorize, before the sync request, and before any statement, and it writes no audit row
    // (S1 design 3.3, EC10).
    if (!scopeCoversDomain(scope))
      throw new ForbiddenException({ reason: 'domain-scope-required' });
    await this.port.authorize(session, current.customerId, correlationId);
    const sync = await this.port.requestSync(session, current, correlationId);
    return { sync, domain: await this.domain(session, sync, correlationId) };
  }
}
