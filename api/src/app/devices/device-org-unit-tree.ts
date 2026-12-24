import { ConflictException } from '@nestjs/common';
import {
  GOOGLE_CAPABILITIES,
  deviceOrgUnitTreePickerEntrySchema,
  deviceOrgUnitTreeSchema,
  type AssetAction,
  type DeviceOrgUnitTree,
  type DeviceOrgUnitTreePickerEntry,
  type DeviceOrgUnitTreeState,
  type SessionResponse,
} from '@campus/application-contracts';
import { logSwallowedError } from '../error-log';
import {
  DIRECTORY_SYNC_DEADLINE_MILLISECONDS,
  hierarchyFailureCode,
  orgUnitCacheState,
  type DirectorySyncOutcome,
  type OrgUnitTreeCache,
} from '../jobs/directory-sync';
import { coverageTestClause } from '../entity-kit/entity-scope';
import type { DeviceWriteAccessContext } from './device-write-access';

/** The capability and the one scope that the tree read mints, from section 6. */
export const DEVICE_ORG_UNIT_SCOPE = GOOGLE_CAPABILITIES.find(
  (capability) => capability.id === 'school-ou-references',
)!.scope;

/** The Google failures that prove a missing grant. Every other code is unavailable. */
const deniedCodes = ['delegation-not-authorized', 'scope-mismatch'];

/**
 * The connection, the person check, the cached hierarchy read, and the directory sync start of
 * Rulings 4 and 8. No Google reader and no credential live here.
 */
export interface OrgUnitTreePort {
  /**
   * Resolve the connected customer through the write gate of the picker: cc.device_writer for
   * devices and cc.user_attribute_writer for users. The gate raises 42501 for a caller without
   * its write action. Null means no connection.
   */
  connection(
    session: SessionResponse,
  ): Promise<DeviceWriteAccessContext | null>;
  /** Run the coverage check of the write action for the connected customer. */
  authorize(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
  ): Promise<void>;
  /** Read the cached hierarchy, with its derived failure, and the cached units (Ruling 8). */
  tree(customerId: string): Promise<OrgUnitTreeCache>;
  /** Start or join the `orgUnitSync` job and wait for its terminal execution (Rulings 4, 5). */
  refresh(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
    deadlineMilliseconds: number,
  ): Promise<DirectorySyncOutcome>;
  /** Start or join the `orgUnitSync` job and answer its job ID (Ruling 2). */
  startStale(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
  ): Promise<string | null>;
  /** Read the read scope and the write scope of the unit paths (S2 design 3.4). */
  scope(
    session: SessionResponse,
    paths: readonly string[],
  ): Promise<ReadonlyMap<string, OrgUnitTreeVisibility>>;
}

/** Whether one unit path is readable and writable for the session (S2 design 3.4). */
export interface OrgUnitTreeVisibility {
  readonly readable: boolean;
  readonly writable: boolean;
}

/** The connection subset that the picker scope read uses. */
export interface OrgUnitTreeScopeConnection {
  query(
    text: string,
    values: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/** The two actions that the picker tests: one shows a unit, and one makes it selectable. */
export interface OrgUnitTreeActions {
  readonly read: AssetAction;
  readonly write: AssetAction;
}

/**
 * The read scope filter and the `writable` answer of each cached unit path (S2 design 3.4).
 * Coverage `all` of the read action shows every unit. Coverage `scoped` shows only the units in
 * the read scope. A unit is writable for coverage `all` of the write action or for a path in that
 * scope. The path compare is exact and uses the clause of `coverageTestClause`.
 */
export async function readOrgUnitTreeScope(
  connection: OrgUnitTreeScopeConnection,
  session: SessionResponse,
  paths: readonly string[],
  actions: OrgUnitTreeActions,
): Promise<Map<string, OrgUnitTreeVisibility>> {
  const answer = new Map<string, OrgUnitTreeVisibility>();
  for (const path of paths)
    answer.set(path, { readable: false, writable: false });
  if (paths.length === 0) return answer;
  const values: unknown[] = [paths];
  const sessionScope = {
    principalId: session.identity.id,
    revision: session.identity.scopeRevision,
    assetCoverage: session.identity.assetCoverage,
  };
  const readable = coverageTestClause(
    { scopeColumn: 'd.org_unit_path' },
    sessionScope,
    actions.read,
    values,
  );
  const writable = coverageTestClause(
    { scopeColumn: 'd.org_unit_path' },
    sessionScope,
    actions.write,
    values,
  );
  const rows = (
    await connection.query(
      `SELECT d.org_unit_path,(${readable}) AS readable,(${writable}) AS writable
        FROM unnest($1::text[]) AS d(org_unit_path)`,
      values,
    )
  ).rows;
  for (const row of rows) {
    const path = row['org_unit_path'];
    if (typeof path !== 'string') continue;
    answer.set(path, {
      readable: row['readable'] === true,
      writable: row['writable'] === true,
    });
  }
  return answer;
}

/** The route options. Production uses the tree deadline of Ruling 5. */
export interface DeviceOrgUnitTreeOptions {
  /** The overall deadline of one read, from its first call. */
  deadlineMilliseconds?: number;
  /** The clock of the staleness check and of the failure answer, for a fake clock in tests. */
  now?: () => number;
}

/**
 * The organization unit tree of the connected customer (design section 6, slice 7c1 Rulings 4
 * and 8). The route reads `cc.org_units` and the hierarchy row. A fresh cache answers at once. A
 * stale cache answers at once and starts one `orgUnitSync` job. A cache that no job ever filled
 * starts the job and waits, then answers the cache or the failing execution.
 */
export class DeviceOrgUnitTreeRoute {
  private readonly port: OrgUnitTreePort;
  private readonly deadlineMilliseconds: number;
  private readonly now: () => number;

  constructor(port: OrgUnitTreePort, options: DeviceOrgUnitTreeOptions = {}) {
    this.port = port;
    this.deadlineMilliseconds =
      options.deadlineMilliseconds ?? DIRECTORY_SYNC_DEADLINE_MILLISECONDS;
    this.now = options.now ?? (() => Date.now());
  }

  private answer(
    state: DeviceOrgUnitTreeState,
    code: DeviceOrgUnitTree['failure'],
    orgUnits: DeviceOrgUnitTreePickerEntry[] | null,
    observedAt: string,
    stale = false,
    refreshJobId: string | null = null,
  ): DeviceOrgUnitTree {
    return deviceOrgUnitTreeSchema.parse({
      state,
      scope: DEVICE_ORG_UNIT_SCOPE,
      failure: code,
      orgUnits,
      observedAt,
      stale,
      refreshJobId,
    });
  }

  private async granted(
    session: SessionResponse,
    cached: OrgUnitTreeCache,
    stale = false,
    refreshJobId: string | null = null,
  ): Promise<DeviceOrgUnitTree> {
    const access = await this.port.scope(
      session,
      cached.units.map((unit) => unit.orgUnitPath),
    );
    const orgUnits = cached.units
      .filter((unit) => access.get(unit.orgUnitPath)?.readable === true)
      .map((unit) =>
        deviceOrgUnitTreePickerEntrySchema.parse({
          orgUnitId: unit.orgUnitId,
          name: unit.name,
          orgUnitPath: unit.orgUnitPath,
          parentOrgUnitId: unit.parentOrgUnitId,
          writable: access.get(unit.orgUnitPath)?.writable === true,
        }),
      );
    return this.answer(
      'granted',
      null,
      orgUnits,
      cached.hierarchy!.refreshedAt!,
      stale,
      refreshJobId,
    );
  }

  private failed(code: string): DeviceOrgUnitTree {
    return this.answer(
      deniedCodes.includes(code) ? 'denied' : 'unavailable',
      code as DeviceOrgUnitTree['failure'],
      null,
      new Date(this.now()).toISOString(),
    );
  }

  async read(
    session: SessionResponse,
    correlationId: string,
  ): Promise<DeviceOrgUnitTree> {
    // The write gate names the connected customer and refuses every caller without a write action.
    const context = await this.port.connection(session);
    if (!context)
      throw new ConflictException({ reason: 'connection-required' });
    await this.port.authorize(session, context.customerId, correlationId);
    const cached = await this.port.tree(context.customerId);
    const hasTree =
      cached.hierarchy?.refreshedAt != null && cached.units.length > 0;
    const state = hasTree
      ? orgUnitCacheState(cached.hierarchy, this.now())
      : 'empty';
    if (state !== 'empty') {
      if (state === 'stale') {
        // Ruling 2: the stale read answers the cached tree and names the started or claimed
        // job. A failed start answers null; the cached answer still stands (7c1 Ruling 4).
        let refreshJobId: string | null = null;
        try {
          refreshJobId =
            (await this.port.startStale(
              session,
              context.customerId,
              correlationId,
            )) ?? null;
        } catch (error) {
          logSwallowedError('DeviceOrgUnitTreeRoute', error, correlationId);
        }
        return this.granted(session, cached, true, refreshJobId);
      }
      return this.granted(session, cached);
    }
    // Ruling 4: a cache that no job ever filled starts the job and waits.
    let outcome: DirectorySyncOutcome;
    try {
      outcome = await this.port.refresh(
        session,
        context.customerId,
        correlationId,
        this.deadlineMilliseconds,
      );
    } catch (error) {
      logSwallowedError('DeviceOrgUnitTreeRoute', error, correlationId);
      return this.failed('request-failed');
    }
    const after = await this.port.tree(context.customerId);
    if (after.hierarchy?.refreshedAt != null && after.units.length > 0)
      return this.granted(session, after);
    // Ruling 8: without a tree, answer the failure state of the latest failed execution. Review
    // round 2, R8: the current timeout code wins over an earlier synthetic failure.
    return this.failed(
      outcome.timedOut
        ? hierarchyFailureCode(outcome.failure ?? 'network-failure')
        : hierarchyFailureCode(
            after.hierarchy?.failure ?? outcome.failure ?? null,
          ),
    );
  }
}
