import { ForbiddenException } from '@nestjs/common';
import {
  isAuthorized,
  type Action,
  type AssetAction,
  type AssetCoverage,
  type ResourceScope,
  type SessionResponse,
} from '@campus/application-contracts';

export interface AuthorizeDeps {
  /** The deployment phase. Authorization applies in phase 3 only. */
  phase: number | undefined;
  audit(
    event: 'access-denied',
    correlationId: string,
    actorId: string,
    detail: string,
  ): Promise<void>;
}

/** Authorize one action for one resource, and record an access-denied row before a 403. */
export async function authorizeAction(
  deps: AuthorizeDeps,
  session: SessionResponse,
  action: Action,
  resource: ResourceScope,
  correlationId: string,
): Promise<void> {
  if (
    deps.phase !== 3 ||
    !isAuthorized(session.identity.grants, action, resource)
  ) {
    await deps.audit(
      'access-denied',
      correlationId,
      session.identity.id,
      action,
    );
    throw new ForbiddenException('This action requires additional permission.');
  }
}

/**
 * Authorize one asset action by its coverage, and record an access-denied row before a 403
 * (S1 design :140, :146). It reads only the identity coverage, never the direct grants.
 */
export async function authorizeCoverage(
  deps: AuthorizeDeps,
  session: SessionResponse,
  action: AssetAction,
  correlationId: string,
): Promise<AssetCoverage> {
  const entry =
    deps.phase === 3
      ? session.identity.assetCoverage.find((item) => item.action === action)
      : undefined;
  if (entry) return entry.coverage;
  await deps.audit('access-denied', correlationId, session.identity.id, action);
  throw new ForbiddenException('This action requires additional permission.');
}
