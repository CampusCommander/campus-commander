import {
  ConflictException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  accessOrgUnitSchema,
  deviceOrgUnitTreeEntrySchema,
  orgUnitHierarchySchema,
  orgUnitRefreshSchema,
  type SessionResponse,
} from '@campus/application-contracts';
import type * as z from 'zod';
import {
  CredentialError,
  failure,
  type DelegatedCredential,
} from '@campus/google-connection';
import { logSwallowedError } from '../error-log';

export type AccessOrgUnit = z.infer<typeof accessOrgUnitSchema>;
export type OrgUnitHierarchy = z.infer<typeof orgUnitHierarchySchema>;
export type DeviceOrgUnitTreeEntry = z.infer<
  typeof deviceOrgUnitTreeEntrySchema
>;

/** The two Google failures that prove a missing grant (device-org-unit-tree.ts:23-24). */
const deniedCodes = ['delegation-not-authorized', 'scope-mismatch'];

/**
 * The failure codes that `cc.refresh_org_units` accepts (039:538-540). A code outside the list
 * reaches the function as `request-failed`.
 */
const failureCodes = [
  'credential-rejected',
  'delegation-not-authorized',
  'api-not-enabled',
  'policy-restricted',
  'network-failure',
  'scope-mismatch',
  'permission-denied',
  'quota',
  'provider-unavailable',
  'invalid-response',
  'wrong-customer',
  'request-failed',
];

/** The connection row of `cc.access_connection` (scope item 5). */
import type { AccessConnection } from './access-units';
export type { AccessConnection } from './access-units';

/** The credential claim of `cc.org_unit_refresh_credential`. The envelope stays encrypted. */
export interface OrgUnitRefreshClaim {
  customerId: string;
  generation: number;
  credentialId: string;
  envelope: unknown;
}

/**
 * The connection, the credential, the cipher, the Google read, the refresh write, and the unit
 * read of one manual hierarchy refresh (S1 design 3.10, E10). Production wires the database, the
 * cipher of the device write store, and `GoogleDeviceReader`; a test supplies a double.
 */
export interface OrgUnitRefreshPort {
  /** Read the singleton connection through cc.access_connection. Null means no connection. */
  connection(
    session: SessionResponse,
    correlationId: string,
  ): Promise<AccessConnection | null>;
  /** Read the active credential through cc.org_unit_refresh_credential. */
  credential(
    session: SessionResponse,
    connection: AccessConnection,
  ): Promise<OrgUnitRefreshClaim | null>;
  /** Open the envelope in memory. A key failure throws CredentialError or 503. */
  open(claim: OrgUnitRefreshClaim): DelegatedCredential;
  /** Read orgunits.list with the OU read scope alone. */
  read(
    credential: DelegatedCredential,
    customerId: string,
    signal: AbortSignal,
  ): Promise<DeviceOrgUnitTreeEntry[]>;
  /** Write the tree or its failure through cc.refresh_org_units. */
  publish(
    session: SessionResponse,
    connection: AccessConnection,
    units: DeviceOrgUnitTreeEntry[] | null,
    code: string | null,
    correlationId: string,
  ): Promise<OrgUnitHierarchy>;
  /** Read the units of the customer (scope item 3). */
  units(customerId: string): Promise<AccessOrgUnit[]>;
  /**
   * Start one `deviceFullSync` and one `userFullSync` job after a changed path (eng-lead ruling
   * 9). The refresh logs a refused or failed start and keeps its answer.
   */
  startFullSyncs(
    session: SessionResponse,
    customerId: string,
    correlationId: string,
  ): Promise<void>;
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

  /** Map a statement refusal of the port to its HTTP answer (Scope item 6, step 3). */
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
    // Step 3: the active credential. cc.org_unit_refresh_credential checks the action again.
    const claim = await this.guarded(() =>
      this.port.credential(session, connection),
    );
    if (!claim) throw new ConflictException({ reason: 'connection-required' });
    // Step 4: open the envelope in memory. The route keeps no copy of it or of the token.
    let credential: DelegatedCredential;
    try {
      credential = this.port.open(claim);
    } catch (error) {
      if (
        error instanceof CredentialError ||
        error instanceof ServiceUnavailableException
      )
        throw new ServiceUnavailableException({
          reason: 'connection-key-unavailable',
        });
      throw error;
    }
    // Step 5: the tree read. A failed read records its code, and the refresh call runs.
    let units: DeviceOrgUnitTreeEntry[] | null = null;
    let code: string | null = null;
    try {
      units = await this.port.read(
        credential,
        connection.customerId,
        AbortSignal.timeout(30_000),
      );
    } catch (error) {
      const read = failure(error, 'read').code;
      code = failureCodes.includes(read) ? read : 'request-failed';
    }
    // Review round 1, R5: the stored units before the publication. The write replaces the stored
    // paths, so only this read can prove that the publication changed a unit.
    const before =
      units !== null
        ? await this.guarded(() => this.port.units(connection.customerId))
        : null;
    // Step 6: the one write of the route. A refusal of the claim answers as step 3 does.
    const hierarchy = await this.guarded(() =>
      this.port.publish(session, connection, units, code, correlationId),
    );
    // Step 7: granted after a read, denied for the two grant failures, else unavailable.
    const state =
      units !== null
        ? 'granted'
        : deniedCodes.includes(code ?? '')
          ? 'denied'
          : 'unavailable';
    const stored = await this.guarded(() =>
      this.port.units(connection.customerId),
    );
    // Step 8: a publication that changed a unit path starts both full syncs once (ruling 9, guard
    // G12). The comparison is keyed by OrgUnit ID, so a rename and two units that exchange paths
    // both count, and an unchanged tree starts nothing. The refresh keeps its answer.
    if (before !== null && changedUnits(before, stored))
      try {
        await this.port.startFullSyncs(
          session,
          connection.customerId,
          correlationId,
        );
      } catch (error) {
        // A refused or failed start never changes the refresh answer (ruling 9).
        logSwallowedError('OrgUnitRefresh', error, correlationId);
      }
    return this.answer(hierarchy, stored, state);
  }
}

/**
 * True when the committed publication changed a unit path. The map is keyed by the OrgUnit ID, so
 * a rename and two units that exchange paths both count (review round 1, R5).
 */
function changedUnits(
  before: readonly AccessOrgUnit[],
  after: readonly AccessOrgUnit[],
): boolean {
  const left = new Map(
    before.map((unit) => [unit.orgUnitId, unit.orgUnitPath]),
  );
  const right = new Map(
    after.map((unit) => [unit.orgUnitId, unit.orgUnitPath]),
  );
  if (left.size !== right.size) return true;
  for (const [id, path] of left)
    if (!right.has(id) || right.get(id) !== path) return true;
  return false;
}

/** A refusal of a statement of the refresh, in the form of the tree route (device-org-unit-tree). */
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
