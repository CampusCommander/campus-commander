/**
 * Production port of the manual hierarchy refresh (slice 7c1 Ruling 9).
 *
 * The connection read stays in the API through `cc.access_connection` (the route authority check
 * of the statement). The wait, the claim, and the start live in `DirectorySync`. The cached tree
 * read returns the stored hierarchy with the failure of the latest failed `orgUnitSync` execution.
 * No credential is loaded, no Google call is made, and no full sync follow-up starts here.
 */
import type { SessionResponse } from '@campus/application-contracts';
import type { DatabaseService } from '../database/database.service';
import type { DirectorySync } from '../jobs/directory-sync';
import { readOrgUnitTreeCache } from '../jobs/directory-sync';
import {
  ACCESS_CONNECTION_SQL,
  parseAccessConnection,
  type AccessConnection,
} from './access-units';
import { refreshRefusal, type OrgUnitRefreshPort } from './org-unit-refresh';

/** The connection read, the wait, and the cached tree read (Scope items 4 to 6). */
export function createOrgUnitRefreshPort(
  database: DatabaseService,
  directorySync: Pick<DirectorySync, 'refresh'>,
): OrgUnitRefreshPort {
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
    async refresh(
      session: SessionResponse,
      customerId: string,
      correlationId: string,
      deadlineMilliseconds: number,
    ) {
      try {
        return await directorySync.refresh(
          session,
          customerId,
          correlationId,
          deadlineMilliseconds,
        );
      } catch (error) {
        throw refreshRefusal(error);
      }
    },
    async tree(customerId: string) {
      try {
        return await readOrgUnitTreeCache(
          { connection: database.connection },
          customerId,
        );
      } catch (error) {
        throw refreshRefusal(error);
      }
    },
  };
}

export type {
  DirectorySyncOutcome,
  OrgUnitTreeCache,
} from '../jobs/directory-sync';
