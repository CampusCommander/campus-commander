import type { AssetAction, AssetCoverage } from '@campus/application-contracts';
import type { AuthStore } from '../auth.store';

type Auth = InstanceType<typeof AuthStore>;

/**
 * The coverage of one asset action, or null when the session holds none.
 *
 * The answer comes from `assetCoverage` of the session identity (S1 design :206). No reader
 * falls back to `grants`: a grant answers a write until S2, and coverage answers a read
 * (S1 design :183).
 */
export function coverageOf(
  auth: Auth,
  action: AssetAction,
): AssetCoverage | null {
  if (auth.metadata()?.phase !== 3) return null;
  const entries = auth.session()?.identity.assetCoverage ?? [];
  return entries.find((entry) => entry.action === action)?.coverage ?? null;
}

/** True only for whole-domain coverage of the action. */
export function wholeDomain(auth: Auth, action: AssetAction): boolean {
  return coverageOf(auth, action) === 'all';
}

/** True when the action is readable at all: coverage `all` or coverage `scoped`. */
export function covered(auth: Auth, action: AssetAction): boolean {
  return coverageOf(auth, action) !== null;
}
