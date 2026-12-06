import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  deviceFreshnessSchema,
  deviceFleetStatusSchema,
  deviceGroupPageSchema,
  deviceSyncFailureSchema,
  freshnessCutoff,
  deviceOrgUnitsSchema,
  devicePageSchema,
  deviceSyncStateSchema,
  type DeviceDetail,
  type DeviceFleetStatus,
  type DeviceFreshness,
  type DeviceGroupField,
  type DeviceGroupPage,
  type DeviceGrouping,
  type DeviceOrgUnit,
  type DevicePage,
  type DevicePredicate,
  type DeviceQuery,
  type DeviceRow,
  type DeviceSelectionKey,
  type DeviceSelectionOp,
  type DeviceSelectionSpec,
  type DeviceSyncFailure,
  type DeviceSyncState,
  type SessionResponse,
} from '@campus/application-contracts';
import { CacheService } from '../cache/cache.service';
import {
  SelectionBusyError,
  SelectionTooLargeError,
  applySelectionOps,
  changeSelection,
  emptySelection,
  parseSelection,
  selectionSpec,
  selectionStorageKey,
  type SelectionState,
  type ParsedSelection,
} from './device-selection';
import { DatabaseService } from '../database/database.service';
import { jobReadable } from '../jobs/jobs';
import { OrchestrationService } from '../orchestration/orchestration.service';
import { deviceFleetCutoffs, deviceFleetOrgUnits } from './device-fleet-status';
import {
  deviceDescriptor,
  deviceDetail,
  deviceFleetStatusSql,
} from './device-query';
import type { ReadScope } from '../entity-kit/entity-scope';
import { entityRead } from '../entity-kit/entity-read';
import {
  entityDetailSql,
  entityGroupSelectionSql,
  entityGroupsSql,
  entityMatchingAmongSql,
  entityOrgUnitsSql,
  entityRefreshingSql,
  entitySelectedAmongSql,
  entitySelectedInSql,
  entitySelectionCountSql,
  entityStaleCountSql,
} from '../entity-kit/entity-sql';
import { DevicePager, type Rows } from './device-pager';
import { DeviceRefresh } from './device-refresh';
import { DeviceSelectionRefresh } from './device-selection-refresh';
import type { SelectionRefreshAnswer } from './device-selection-refresh';

const conflicts = ['device-sync-running', 'connection-changed'];

function translate(error: unknown): never {
  if (error instanceof HttpException) throw error;
  const parsed = z
    .object({ code: z.string(), detail: z.string().optional() })
    .safeParse(error);
  if (parsed.success && parsed.data.code === '42501')
    throw new ForbiddenException({ reason: 'forbidden' });
  if (
    parsed.success &&
    parsed.data.code === 'P0001' &&
    conflicts.includes(parsed.data.detail ?? '')
  )
    throw new ConflictException({ reason: parsed.data.detail });
  throw new ServiceUnavailableException({ reason: 'device-store-unavailable' });
}

/** Run statements on one transaction's client. */
const rowsOf =
  (client: PoolClient): Rows =>
  async (statement) =>
    (await client.query(statement.text, statement.values)).rows;

@Injectable()
export class DevicesService {
  private readonly refresh: DeviceRefresh;
  private readonly selectionRefresh: DeviceSelectionRefresh;
  readonly pager: DevicePager;

  constructor(
    private readonly database: DatabaseService,
    private readonly orchestration: OrchestrationService,
    private readonly cache: CacheService,
  ) {
    this.refresh = new DeviceRefresh(cache, orchestration, (sql, values) =>
      this.result(sql, values),
    );
    this.selectionRefresh = new DeviceSelectionRefresh(
      database,
      cache,
      this.refresh,
    );
    this.pager = new DevicePager(cache);
  }

  private actor(session: SessionResponse): [string, number] {
    return [session.identity.id, session.identity.permissionVersion];
  }

  private async result(sql: string, values: unknown[]) {
    try {
      return (await this.database.connection.query(sql, values)).rows[0]?.[
        'result'
      ];
    } catch (error) {
      translate(error);
    }
  }

  async sync(session: SessionResponse): Promise<DeviceSyncState | null> {
    return deviceSyncStateSchema
      .nullable()
      .parse(
        await this.result(
          'SELECT cc.read_device_sync($1,$2) AS result',
          this.actor(session),
        ),
      );
  }

  async requestSync(
    session: SessionResponse,
    current: DeviceSyncState,
    correlationId: string,
  ): Promise<DeviceSyncState> {
    const syncId = randomUUID();
    const started = deviceSyncStateSchema.parse(
      await this.result(
        'SELECT cc.request_device_sync($1,$2,$3,$4,$5,$6) AS result',
        [
          ...this.actor(session),
          current.customerId,
          current.generation,
          syncId,
          correlationId,
        ],
      ),
    );
    try {
      await this.orchestration.startDeviceSync({
        customerId: current.customerId,
        syncId,
        correlationId,
      });
    } catch {
      await this.result(
        'SELECT cc.abandon_device_sync($1,$2,$3,$4,$5) AS result',
        [
          ...this.actor(session),
          current.customerId,
          syncId,
          'orchestration-unavailable',
        ],
      );
      throw new ServiceUnavailableException({
        reason: 'orchestration-unavailable',
      });
    }
    return started;
  }

  /** Re-read the selected devices from Google. Removed devices stay out of the job. */
  async refreshSelection(
    session: SessionResponse,
    customerId: string,
    key: DeviceSelectionKey,
    correlationId: string,
  ): Promise<SelectionRefreshAnswer> {
    return this.selectionRefresh.request(
      session,
      customerId,
      key,
      correlationId,
    );
  }

  /** Check authority and read in one transaction. The check takes no locks. */
  private async read<T>(
    session: SessionResponse,
    run: (
      client: PoolClient,
      customerId: string,
      connectionGeneration: number,
      scope: ReadScope,
    ) => Promise<T>,
    empty: T,
  ): Promise<T> {
    try {
      return await this.database.transaction(async (client) =>
        entityRead(
          client,
          deviceDescriptor.gateSql,
          this.actor(session),
          run,
          empty,
        ),
      );
    } catch (error) {
      translate(error);
    }
  }

  /** The district total and observation time of the published inventory. */
  private async inventory(client: PoolClient, customerId: string) {
    const state = (
      await client.query(
        'SELECT device_count,observed_at FROM cc.device_sync_state WHERE customer_id=$1',
        [customerId],
      )
    ).rows[0];
    return {
      total: state?.['device_count'] ?? 0,
      observedAt:
        state?.['observed_at'] instanceof Date
          ? state['observed_at'].toISOString()
          : null,
    };
  }

  async page(
    session: SessionResponse,
    query: DeviceQuery,
    correlationId: string,
  ): Promise<DevicePage> {
    const read = await this.read(
      session,
      async (client, customerId, connectionGeneration) => {
        const inventory = await this.inventory(client, customerId);
        const selection = query.selection
          ? await this.storedSelection(session, query.selection)
          : null;
        const page = await this.pager.page({
          customerId,
          connectionGeneration,
          actor: this.actor(session),
          query,
          selection,
          rows: rowsOf(client),
        });
        return { customerId, inventory, page };
      },
      null,
    );
    if (!read)
      return {
        rows: [],
        matching: 0,
        total: 0,
        observedAt: null,
        refreshJobId: null,
      };
    // The flow starts after the read transaction closes, so the page never waits on Kestra inside Postgres.
    const refreshJobId = await this.refresh.dispatch(
      this.actor(session),
      read.customerId,
      read.page.stale,
      correlationId,
    );
    return devicePageSchema.parse({
      rows: read.page.rows,
      matching: read.page.matching,
      ...read.inventory,
      refreshJobId,
    });
  }

  async groups(
    session: SessionResponse,
    query: DeviceQuery,
  ): Promise<DeviceGroupPage> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) => {
        const inventory = await this.inventory(client, customerId);
        const selection = query.selection
          ? await this.storedSelection(session, query.selection)
          : null;
        const sql = entityGroupsSql(
          deviceDescriptor,
          scope,
          customerId,
          query,
          selection,
        );
        const counts = (await client.query(sql.count.text, sql.count.values))
          .rows[0];
        const rows = (await client.query(sql.groups.text, sql.groups.values))
          .rows;
        return deviceGroupPageSchema.parse({
          groups: rows.map((row) => ({
            key: row['key'],
            devices: row['devices'],
          })),
          groupCount: counts?.['groups'] ?? 0,
          matching: counts?.['matching'] ?? 0,
          ...inventory,
        });
      },
      { groups: [], groupCount: 0, matching: 0, total: 0, observedAt: null },
    );
  }

  async orgUnits(session: SessionResponse): Promise<DeviceOrgUnit[]> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) => {
        const sql = entityOrgUnitsSql(deviceDescriptor, scope, customerId);
        const rows = (await client.query(sql.text, sql.values)).rows;
        return deviceOrgUnitsSchema.parse(
          rows.map((row) => ({
            path: row['org_unit_path'],
            devices: row['devices'],
          })),
        );
      },
      [],
    );
  }

  /**
   * The device counts of design section 7.2. The gate and the one statement run in one
   * transaction. A null sync answers the read time, the zone, and null for every other key.
   */
  async fleetStatus(
    session: SessionResponse,
    sync: DeviceSyncState | null,
    timeZone: string,
    readAt: Date,
  ): Promise<DeviceFleetStatus> {
    const cutoffs = deviceFleetCutoffs(readAt, timeZone);
    const unanswered = (state: DeviceSyncState | null): DeviceFleetStatus =>
      deviceFleetStatusSchema.parse({
        sync: state,
        readAt: readAt.toISOString(),
        timeZone,
        cutoffs: null,
        devices: null,
        orgUnits: null,
        contact: null,
        battery: null,
        autoUpdate: null,
      });
    // No Google connection answers no counts (design section 11).
    if (!sync) return unanswered(null);
    const answer = await this.read(
      session,
      async (client, customerId, _generation, scope) => {
        const sql = deviceFleetStatusSql(scope, customerId, cutoffs);
        const groups = (await client.query(sql.text, sql.values)).rows;
        const sum = (column: string) =>
          groups.reduce((total, row) => total + Number(row[column] ?? 0), 0);
        return deviceFleetStatusSchema.parse({
          sync,
          readAt: readAt.toISOString(),
          timeZone,
          cutoffs,
          devices: {
            population: sum('population'),
            total: sum('total'),
            active: sum('active'),
            disabled: sum('disabled'),
            deprovisioned: sum('deprovisioned'),
            otherStatus: sum('other_status'),
          },
          orgUnits: deviceFleetOrgUnits(
            groups.map((row) => ({
              path: String(row['org_unit_path']),
              own: Number(row['population'] ?? 0),
            })),
          ),
          contact: {
            days0to7: sum('days_0_7'),
            days8to28: sum('days_8_28'),
            days29to90: sum('days_29_90'),
            over90: sum('over_90'),
            never: sum('never'),
            noRecentContact: sum('no_recent_contact'),
          },
          battery: {
            normal: sum('battery_normal'),
            replaceSoon: sum('battery_replace_soon'),
            replaceNow: sum('battery_replace_now'),
            noReport: sum('battery_no_report'),
            unavailable: sum('battery_unavailable'),
          },
          autoUpdate: {
            expired: sum('expired'),
            within12Months: sum('within_12_months'),
            later: sum('later'),
            noData: sum('no_data'),
          },
        });
      },
      null,
    );
    // A connection that closes between the gate and the statement answers the null state.
    return answer ?? unanswered(null);
  }

  async device(
    session: SessionResponse,
    deviceId: string,
  ): Promise<DeviceDetail> {
    const found = await this.read(
      session,
      async (client, customerId, _generation, scope) => {
        const sql = entityDetailSql(
          deviceDescriptor,
          scope,
          customerId,
          deviceId,
        );
        const row = (await client.query(sql.text, sql.values)).rows[0];
        return row
          ? deviceDetail(row, freshnessCutoff('device').getTime())
          : null;
      },
      null,
    );
    if (!found) throw new NotFoundException({ reason: 'device-not-found' });
    return found;
  }

  /** Rows for device IDs, Redis first and Postgres for misses (D7). Unknown IDs are left out. */
  async rowsById(
    session: SessionResponse,
    deviceIds: readonly string[],
  ): Promise<DeviceRow[]> {
    return this.read(
      session,
      async (client, customerId) =>
        (await this.pager.hydrate(customerId, deviceIds, rowsOf(client))).rows,
      [],
    );
  }

  /** Stale devices in a result set, and whether a refresh job runs (D11). */
  async freshness(
    session: SessionResponse,
    query: DeviceQuery,
  ): Promise<DeviceFreshness> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) => {
        const selection = query.selection
          ? await this.storedSelection(session, query.selection)
          : null;
        const [counted] = await rowsOf(client)(
          entityStaleCountSql(
            deviceDescriptor,
            scope,
            customerId,
            query,
            selection,
            freshnessCutoff('device'),
          ),
        );
        const [running] = await rowsOf(client)(
          entityRefreshingSql(deviceDescriptor, scope, customerId),
        );
        return deviceFreshnessSchema.parse({
          stale: counted?.['stale'] ?? 0,
          refreshing: running?.['refreshing'] === true,
        });
      },
      { stale: 0, refreshing: false },
    );
  }

  private async parsedSelection(
    session: SessionResponse,
    key: DeviceSelectionKey,
  ): Promise<ParsedSelection> {
    return parseSelection(
      await this.cache.get(selectionStorageKey(session.identity.id, key)),
    );
  }

  private async storedSelection(
    session: SessionResponse,
    key: DeviceSelectionKey,
  ): Promise<SelectionState> {
    return (await this.parsedSelection(session, key)).state;
  }

  private async selectedCount(
    client: PoolClient,
    scope: ReadScope,
    customerId: string,
    state: SelectionState,
  ): Promise<number> {
    const sql = entitySelectionCountSql(
      deviceDescriptor,
      scope,
      customerId,
      state,
    );
    return (
      (await client.query(sql.text, sql.values)).rows[0]?.['selected'] ?? 0
    );
  }

  private async deviceIds(
    client: PoolClient,
    sql: { text: string; values: unknown[] },
  ) {
    return (await client.query(sql.text, sql.values)).rows.map((row) =>
      String(row['device_id']),
    );
  }

  async selection(
    session: SessionResponse,
    key: DeviceSelectionKey,
  ): Promise<DeviceSelectionSpec> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) => {
        const { state, expiredAt } = await this.parsedSelection(session, key);
        return selectionSpec(
          state,
          await this.selectedCount(client, scope, customerId, state),
          expiredAt,
        );
      },
      selectionSpec(emptySelection(), 0, null),
    );
  }

  async changeSelection(
    session: SessionResponse,
    key: DeviceSelectionKey,
    ops: DeviceSelectionOp[],
  ): Promise<DeviceSelectionSpec> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) => {
        const matching = (
          predicates: DevicePredicate[],
          ids: string[],
          group?: DeviceGrouping,
        ) =>
          this.deviceIds(
            client,
            entityMatchingAmongSql(
              deviceDescriptor,
              scope,
              customerId,
              predicates,
              ids,
              group ?? null,
            ),
          );
        const selectedIn = (
          state: SelectionState,
          predicates: DevicePredicate[],
          group: DeviceGrouping,
        ) =>
          this.deviceIds(
            client,
            entitySelectedInSql(
              deviceDescriptor,
              scope,
              customerId,
              state,
              predicates,
              group,
            ),
          );
        let state: SelectionState;
        try {
          state = await changeSelection(
            this.cache,
            selectionStorageKey(session.identity.id, key),
            (current) => applySelectionOps(current, ops, matching, selectedIn),
          );
        } catch (error) {
          if (error instanceof SelectionTooLargeError)
            throw new ConflictException({ reason: 'selection-too-large' });
          if (error instanceof SelectionBusyError)
            throw new ConflictException({ reason: 'selection-busy' });
          throw error;
        }
        return selectionSpec(
          state,
          await this.selectedCount(client, scope, customerId, state),
        );
      },
      selectionSpec(emptySelection(), 0),
    );
  }

  /** Rows resolve by device ID. Group rows resolve by their joined route under the grid's filters. */
  async resolveSelection(
    session: SessionResponse,
    key: DeviceSelectionKey,
    rowIds: string[],
    groupRoutes: string[],
    predicates: DevicePredicate[],
    by: DeviceGroupField[],
  ): Promise<Record<string, boolean>> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) => {
        const state = await this.storedSelection(session, key);
        const chosen = new Set(
          await this.deviceIds(
            client,
            entitySelectedAmongSql(
              deviceDescriptor,
              scope,
              customerId,
              state,
              rowIds,
            ),
          ),
        );
        const selected: Record<string, boolean> = Object.fromEntries(
          rowIds.map((id) => [id, chosen.has(id)]),
        );
        for (const route of groupRoutes) selected[route] = false;
        if (groupRoutes.length)
          for (let depth = 1; depth <= by.length; depth++) {
            const sql = entityGroupSelectionSql(
              deviceDescriptor,
              scope,
              customerId,
              state,
              predicates,
              by.slice(0, depth),
              groupRoutes,
            );
            for (const row of (await client.query(sql.text, sql.values)).rows)
              if (row['selected'] === true)
                selected[String(row['route'])] = true;
          }
        return selected;
      },
      {},
    );
  }

  /** True when the caller holds jobs:read or jobs:manage for this customer (engineering default 16). */
  jobVisibility(session: SessionResponse, customerId: string): boolean {
    return jobReadable(session, customerId);
  }

  /**
   * The failure of one job, as the caller may see it. The predicate decides, so a caller without
   * the job read reads null for another person's job. A missing header row reads as null.
   */
  async jobFailure(
    session: SessionResponse,
    customerId: string,
    jobId: string,
  ): Promise<DeviceSyncFailure | null> {
    try {
      const row = (
        await this.database.connection.query(
          `SELECT CASE WHEN cc.job_visible($1,$2,$3,j.requested_by) THEN j.failure END AS failure
            FROM cc.jobs j WHERE j.customer_id=$3 AND j.job_id=$4`,
          [...this.actor(session), customerId, jobId],
        )
      ).rows[0];
      return deviceSyncFailureSchema.nullable().parse(row?.['failure'] ?? null);
    } catch (error) {
      translate(error);
    }
  }
}
