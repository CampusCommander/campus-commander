/**
 * The manual hierarchy refresh of the collection editor (S1 design :238, E10, slice 7c1 Ruling 9).
 *
 * The route keeps its connection check and its route authority. It starts one `orgUnitSync` job or
 * joins the claimed job, waits up to its deadline, and answers the cached tree per Ruling 8. The
 * Google read, the credential, and the full sync follow-up start moved into the job.
 */
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  orgUnitRefreshSchema,
  type SessionResponse,
} from '@campus/application-contracts';
import {
  DIRECTORY_SYNC_DEADLINE_MILLISECONDS,
  hierarchyFailureCode,
  type DirectorySyncOutcome,
  type OrgUnitHierarchy as DirectoryHierarchy,
  type OrgUnitTreeCache,
} from '../jobs/directory-sync';
import type { AccessOrgUnit, AccessConnection } from './access-units';

export type OrgUnitHierarchy = DirectoryHierarchy;

/** The two Google failures that prove a missing grant (device-org-unit-tree.ts:23-24). */
const deniedCodes = ['delegation-not-authorized', 'scope-mismatch'];

/**
 * The connection, the bounded wait, and the cached tree read of one manual hierarchy refresh.
 * Production wires the database and the directory sync start. A test supplies a double.
 */
export interface OrgUnitRefreshPort {
  /** Read the singleton connection through cc.access_connection. Null means no connection. */
  connection(
    session: SessionResponse,
    correlationId: string,
  ): Promise<AccessConnection | null>;
  /** Start or join the `orgUnitSync` job and wait for its terminal execution (Rulings 5 and 6). */
  refresh(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
    deadlineMilliseconds: number,
  ): Promise<DirectorySyncOutcome>;
  /** Read the cached hierarchy, with its derived failure, and the cached units (Ruling 8). */
  tree(customerId: string): Promise<OrgUnitTreeCache>;
}

/** The manual hierarchy refresh of the collection editor (S1 design :238, E10). */
export class OrgUnitRefresh {
  private readonly port: OrgUnitRefreshPort;

  constructor(port: OrgUnitRefreshPort) {
    this.port = port;
  }

  private answer(
    hierarchy: OrgUnitHierarchy,
    units: AccessOrgUnit[],
    state: 'granted' | 'denied' | 'unavailable',
  ) {
    return orgUnitRefreshSchema.parse({ hierarchy, units, state });
  }

  /** Map a refusal of the statements or of the start to its HTTP answer. */
  private async guarded<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw refreshRefusal(error);
    }
  }

  async refresh(session: SessionResponse, correlationId: string) {
    // Step 2: the singleton connection. A missing or disconnected connection answers 409.
    const connection = await this.guarded(() =>
      this.port.connection(session, correlationId),
    );
    if (!connection || !connection.active)
      throw new ConflictException({ reason: 'connection-required' });
    // Step 3: start or join the one orgUnitSync job and wait up to the tree deadline.
    const outcome = await this.guarded(() =>
      this.port.refresh(
        session,
        connection.customerId,
        correlationId,
        DIRECTORY_SYNC_DEADLINE_MILLISECONDS,
      ),
    );
    // Step 4: the cached tree. A failed execution without a hierarchy row answers the zero row of
    // Ruling 8 with its failure code; a timeout answers network-failure.
    const cached = await this.guarded(() =>
      this.port.tree(connection.customerId),
    );
    const failureCode =
      outcome.status === 'completed'
        ? null
        : hierarchyFailureCode(
            outcome.failure ?? (outcome.timedOut ? 'network-failure' : null),
          );
    const hierarchy: OrgUnitHierarchy =
      cached.hierarchy === null
        ? ({
            revision: 0,
            refreshedAt: null,
            unitCount: 0,
            failure: failureCode,
          } as OrgUnitHierarchy)
        : failureCode === null
          ? cached.hierarchy
          : { ...cached.hierarchy, failure: failureCode };
    // Step 5: granted after a completed job, denied for the two grant failures, else unavailable.
    const state =
      outcome.status === 'completed'
        ? 'granted'
        : deniedCodes.includes(outcome.failure ?? '')
          ? 'denied'
          : 'unavailable';
    return this.answer(hierarchy, cached.units, state);
  }
}

/** A refusal of a statement or of the start, in the form of the tree route. */
export function refreshRefusal(error: unknown): Error {
  if (error instanceof HttpException) return error;
  const parsed = error && typeof error === 'object' ? error : {};
  const code = 'code' in parsed ? parsed.code : undefined;
  const detail = 'detail' in parsed ? parsed.detail : undefined;
  if (code === '42501')
    return new ForbiddenException(
      'This action requires additional permission.',
    );
  if (
    code === 'P0001' &&
    (detail === 'credential-changed' || detail === 'connection-disconnected')
  )
    return new ConflictException({ reason: detail });
  return new ServiceUnavailableException({
    reason: 'access-store-unavailable',
  });
}
