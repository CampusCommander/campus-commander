import { ServiceUnavailableException } from '@nestjs/common';
import * as z from 'zod';
import {
  orgUnitHierarchySchema,
  type SessionResponse,
} from '@campus/application-contracts';
import {
  GoogleDeviceReader,
  loadCredentialCipher,
  type CredentialCipher,
} from '@campus/google-connection';
import type { SecretReference } from 'deployment';
import type { ConfigurationService } from '../configuration/configuration.service';
import type { JobStart } from '../jobs/job-start';
import { logSwallowedError } from '../error-log';
import type { DatabaseService } from '../database/database.service';
import {
  ACCESS_CONNECTION_SQL,
  ACCESS_UNITS_SQL,
  parseAccessConnection,
  parseAccessUnits,
  type AccessOrgUnit,
} from './access-units';
import {
  refreshRefusal,
  type AccessConnection,
  type OrgUnitRefreshClaim,
  type OrgUnitRefreshPort,
} from './org-unit-refresh';

/** The credential claim of cc.org_unit_refresh_credential. The envelope stays encrypted. */
const refreshClaimSchema = z.strictObject({
  customerId: z.string().min(1),
  generation: z.number().int().positive(),
  credentialId: z.uuid(),
  envelope: z.unknown(),
});

/** The key set that encrypts the stored Google credential (device-write-access-store.ts:46-53). */
interface CipherConfig {
  keyId: string;
  encryptionKeySecretRef: SecretReference;
  additionalKeys?: readonly {
    keyId: string;
    encryptionKeySecretRef: SecretReference;
  }[];
}

/**
 * The production port of the manual hierarchy refresh. The database answers the three access
 * calls, the cipher of the device write store opens the envelope in memory, and
 * `GoogleDeviceReader` reads the tree. No value of the claim leaves this module.
 */
export function createOrgUnitRefreshPort(
  database: DatabaseService,
  configuration: ConfigurationService,
  jobStart: Pick<JobStart, 'start'>,
): OrgUnitRefreshPort {
  const reader = new GoogleDeviceReader();
  // Every open builds its own cipher from a fresh key read (device-write-access-store.ts:114-133).
  const cipher = (): CredentialCipher => {
    const google = configuration.deployment?.googleConnection as
      | CipherConfig
      | undefined;
    if (!google)
      throw new ServiceUnavailableException({
        reason: 'connection-not-configured',
      });
    try {
      return loadCredentialCipher(google, (reference) =>
        configuration.secret(reference),
      );
    } catch {
      throw new ServiceUnavailableException({
        reason: 'connection-key-unavailable',
      });
    }
  };
  return {
    async connection(
      session: SessionResponse,
      correlationId: string,
    ): Promise<AccessConnection | null> {
      void correlationId;
      try {
        return parseAccessConnection(
          (
            await database.connection.query(ACCESS_CONNECTION_SQL, [
              session.identity.id,
              session.identity.permissionVersion,
              'platform-users:manage',
            ])
          ).rows[0]?.['result'],
        );
      } catch (error) {
        throw refreshRefusal(error);
      }
    },
    async credential(
      session: SessionResponse,
      connection: AccessConnection,
    ): Promise<OrgUnitRefreshClaim | null> {
      try {
        const result = (
          await database.connection.query(
            'SELECT cc.org_unit_refresh_credential($1,$2,$3,$4) AS result',
            [
              session.identity.id,
              session.identity.permissionVersion,
              connection.customerId,
              connection.generation,
            ],
          )
        ).rows[0]?.['result'];
        if (result === null || result === undefined) return null;
        return refreshClaimSchema.parse(result);
      } catch (error) {
        throw refreshRefusal(error);
      }
    },
    open(claim: OrgUnitRefreshClaim) {
      // The envelope opens in memory, and no caller keeps it or the credential identifier.
      return cipher().open(claim.envelope, {
        recordId: claim.credentialId,
        customerId: claim.customerId,
        generation: claim.generation,
      });
    },
    read: (credential, customerId, signal) =>
      reader.readOrgUnitTree(credential, customerId, signal),
    async publish(session, connection, units, code, correlationId) {
      try {
        return orgUnitHierarchySchema.parse(
          (
            await database.connection.query(
              'SELECT cc.refresh_org_units($1,$2,$3,$4,$5,$6,$7) AS result',
              [
                session.identity.id,
                session.identity.permissionVersion,
                connection.customerId,
                connection.generation,
                units === null ? null : JSON.stringify(units),
                code,
                correlationId,
              ],
            )
          ).rows[0]?.['result'],
        );
      } catch (error) {
        throw refreshRefusal(error);
      }
    },
    async startFullSyncs(session, customerId, correlationId): Promise<void> {
      // One job of each full sync type. A refusal or a failed start is logged, and the refresh
      // answer stays unchanged (ruling 9).
      for (const type of ['deviceFullSync', 'userFullSync'])
        try {
          await jobStart.start({
            session,
            customerId,
            type,
            options: {},
            data: {},
            targetCount: null,
            targetOrgUnitPaths: null,
            correlationId,
          });
        } catch (error) {
          logSwallowedError('OrgUnitRefresh', error, correlationId);
        }
    },
    async units(customerId: string): Promise<AccessOrgUnit[]> {
      try {
        return parseAccessUnits(
          (await database.connection.query(ACCESS_UNITS_SQL, [customerId]))
            .rows[0]?.['units'],
        );
      } catch (error) {
        throw refreshRefusal(error);
      }
    },
  };
}
