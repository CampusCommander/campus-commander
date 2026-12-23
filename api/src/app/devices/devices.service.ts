import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  deviceFreshnessSchema,
  deviceFleetStatusSchema,
  deviceGroupPageSchema,
  deviceSelectionSpecSchema,
  deviceSyncFailureSchema,
  deviceOrgUnitsSchema,
  devicePageSchema,
  deviceSyncStateSchema,
  type DeviceDetail,
  type DeviceFleetStatus,
  type DeviceFreshness,
  type DeviceGroupField,
  type DeviceGroupPage,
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
import { ConfigurationService } from '../configuration/configuration.service';
import { DatabaseService } from '../database/database.service';
import { createJobFileStore, type JobFileStore } from '@campus/job-files';
import { jobVisibleSql, seesEveryJob } from '../jobs/job-visibility';
import { JobStart } from '../jobs/job-start';
import { OrchestrationService } from '../orchestration/orchestration.service';
import { deviceFleetCutoffs, deviceFleetOrgUnits } from './device-fleet-status';
import { deviceDescriptor, deviceFleetStatusSql } from './device-query';
import { scopeSync } from '../entity-kit/entity-scope';
import type { ReadScope } from '../entity-kit/entity-scope';
import { entityRead } from '../entity-kit/entity-read';
import { entityScopedIdsSql } from '../entity-kit/entity-stream';
import { entityGroupsSql } from '../entity-kit/entity-sql';
import {
  EntityBrowse,
  EntityNotFoundError,
  inventory,
} from '../entity-kit/entity-browse';
import { EntityHeld } from '../entity-kit/entity-held';
import { EntityPager } from '../entity-kit/entity-pager';
import { EntityRefresh } from '../entity-kit/entity-refresh';
import {
  EntitySelectionRefresh,
  type SelectionRefreshAnswer,
} from '../entity-kit/entity-selection-refresh';
import {
  emptySelection,
  readSelection,
  selectionSpec,
  type EntitySelectionState,
  type ParsedEntitySelection,
} from '../entity-kit/entity-selection';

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

@Injectable()
export class DevicesService {
  private readonly refresh: EntityRefresh;
  private readonly selectionRefresh: EntitySelectionRefresh<
    DevicePredicate,
    DeviceQuery['sort']
  >;
  private readonly browse: EntityBrowse<
    DevicePredicate,
    DeviceQuery['sort'],
    DeviceRow,
    DeviceDetail
  >;
  readonly pager: EntityPager<
    DevicePredicate,
    DeviceQuery['sort'],
    DeviceRow,
    DeviceDetail
  >;
  private held?: EntityHeld;
  private heldStore?: Promise<JobFileStore>;

  constructor(
    private readonly database: DatabaseService,
    // The old full sync flow starts are gone (slice 7b). The dependency keeps its position so a
    // caller that passes the three original arguments still builds the service.
    _orchestration: OrchestrationService,
    private readonly cache: CacheService,
    private readonly jobStart: JobStart,
    private readonly configuration?: ConfigurationService,
  ) {
    this.refresh = new EntityRefresh(
      deviceDescriptor,
      cache,
      jobStart,
      (sql, values) => this.result(sql, values),
    );
    this.selectionRefresh = new EntitySelectionRefresh(
      deviceDescriptor,
      database,
      cache,
      this.refresh,
    );
    this.pager = new EntityPager(deviceDescriptor, cache);
    this.browse = new EntityBrowse(deviceDescriptor, this.pager, cache);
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

  /**
   * The read scope of the session (S1 design 3.3, EC11). It runs one gated read and answers its
   * scope. A gated read without a row answers null.
   */
  async readScope(session: SessionResponse): Promise<ReadScope | null> {
    return this.read(
      session,
      async (_client, _customerId, _generation, scope) => scope,
      null,
    );
  }

  /**
   * The sync state under the read scope of the session (S1 design 3.6, item 8). A null sync
   * answers without a statement. A scoped scope counts the in-scope live rows in the same
   * transaction, so `deviceCount` follows the scope (E13).
   */
  async scopedSync(
    session: SessionResponse,
    sync: DeviceSyncState | null,
  ): Promise<DeviceSyncState | null> {
    if (!sync) return sync;
    return this.read(
      session,
      async (client, customerId, _generation, scope) =>
        scopeSync(scope, sync, async (state) =>
          deviceSyncStateSchema.parse({
            ...state,
            deviceCount: await this.inScopeCount(client, customerId, scope),
          }),
        ),
      null,
    );
  }

  /**
   * The IDs of one batch that lie inside the scope (S1 design 3.2 and 3.4, EC9). It runs the
   * scoped ID builder once on the pool and answers the returned IDs. The scope path table of each
   * action is the authority of the read, so it runs no gate. A store error reads through
   * `translate` as every other read does.
   */
  async scopedIds(
    scope: ReadScope,
    customerId: string,
    ids: readonly string[],
  ): Promise<readonly string[]> {
    const statement = entityScopedIdsSql(
      deviceDescriptor,
      scope,
      customerId,
      ids,
    );
    try {
      const answer = await this.database.connection.query(
        statement.text,
        statement.values,
      );
      // The builder selects one ID column, so the row holds the ID alone.
      return answer.rows.map((row) => String(Object.values(row)[0]));
    } catch (error) {
      translate(error);
    }
  }

  /** The live in-scope rows of the entity, read through the page total builder. */
  private async inScopeCount(
    client: PoolClient,
    customerId: string,
    scope: ReadScope,
  ): Promise<number> {
    const totals = await inventory(deviceDescriptor, scope, client, customerId);
    return Number(totals.total ?? 0);
  }

  /**
   * Start one full device sync through the job model (slice 7b, scope item 7). `JobStart` writes
   * the job row and the jobConfig, then starts the generic execution flow. The answer is the
   * visible state after the start, so the route keeps its schema.
   */
  async requestSync(
    session: SessionResponse,
    current: DeviceSyncState,
    correlationId: string,
  ): Promise<DeviceSyncState> {
    await this.jobStart.start({
      session,
      customerId: current.customerId,
      type: 'deviceFullSync',
      options: {},
      data: {},
      targetCount: null,
      targetOrgUnitPaths: null,
      correlationId,
    });
    const state = await this.sync(session);
    if (!state)
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    return state;
  }

  /** Re-read the selected devices from Google. Removed devices stay out of the job. */
  async refreshSelection(
    session: SessionResponse,
    customerId: string,
    key: DeviceSelectionKey,
    correlationId: string,
  ): Promise<SelectionRefreshAnswer> {
    // The selection refresh takes the scope of one gated read (S1 design 3.3, EC11).
    const scope = await this.readScope(session);
    if (!scope) throw new ConflictException({ reason: 'connection-required' });
    return this.selectionRefresh.request(
      scope,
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
        entityRead(deviceDescriptor, client, this.actor(session), run, empty),
      );
    } catch (error) {
      translate(error);
    }
  }

  async page(
    session: SessionResponse,
    query: DeviceQuery,
    correlationId: string,
  ): Promise<DevicePage> {
    const read = await this.read(
      session,
      async (client, customerId, connectionGeneration, scope) =>
        this.browse.page(scope, {
          client,
          customerId,
          connectionGeneration,
          actor: this.actor(session),
          query,
          selection: () =>
            query.selection
              ? this.storedSelection(session, query.selection)
              : Promise.resolve(null),
        }),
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
      session,
      read.customerId,
      read.stale,
      correlationId,
    );
    const rows = await this.heldRows(read.customerId, read.rows);
    return devicePageSchema.parse({
      rows,
      matching: read.matching,
      total: read.total,
      observedAt: read.observedAt,
      refreshJobId,
    });
  }

  private heldReader(): EntityHeld {
    if (!this.held) {
      this.held = new EntityHeld({
        entity: 'device',
        query: (sql, values) => this.database.connection.query(sql, values),
        store: () => {
          if (!this.heldStore) {
            const opening = createJobFileStore({
              location:
                this.configuration?.deployment?.artifacts.location ?? '',
            }).catch((error: unknown) => {
              if (this.heldStore === opening) this.heldStore = undefined;
              throw error;
            });
            this.heldStore = opening;
          }
          return this.heldStore;
        },
      });
    }
    return this.held;
  }

  private async heldRows(
    customerId: string,
    rows: readonly DeviceRow[],
  ): Promise<DeviceRow[]> {
    if (rows.length === 0) return [...rows];
    const held = new Set(
      await this.heldReader().heldIds(
        customerId,
        rows.map((row) => row.deviceId),
      ),
    );
    if (held.size === 0) return [...rows];
    return rows.map((row) =>
      held.has(row.deviceId) ? { ...row, stale: true } : row,
    );
  }

  async groups(
    session: SessionResponse,
    query: DeviceQuery,
  ): Promise<DeviceGroupPage> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) => {
        const totals = await inventory(
          deviceDescriptor,
          scope,
          client,
          customerId,
        );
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
          ...totals,
        });
      },
      { groups: [], groupCount: 0, matching: 0, total: 0, observedAt: null },
    );
  }

  async orgUnits(session: SessionResponse): Promise<DeviceOrgUnit[]> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) =>
        deviceOrgUnitsSchema.parse(
          await this.browse.orgUnits(scope, client, customerId),
        ),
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
        // The sync state follows the scope, and the count reads the same transaction (item 8).
        const counted = await scopeSync(scope, sync, async (state) =>
          deviceSyncStateSchema.parse({
            ...state,
            deviceCount: await this.inScopeCount(client, customerId, scope),
          }),
        );
        const sql = deviceFleetStatusSql(scope, customerId, cutoffs);
        const groups = (await client.query(sql.text, sql.values)).rows;
        const sum = (column: string) =>
          groups.reduce((total, row) => total + Number(row[column] ?? 0), 0);
        return deviceFleetStatusSchema.parse({
          sync: counted,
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
    const found = await this.read<DeviceDetail | null>(
      session,
      async (client, customerId, _generation, scope) => {
        try {
          return await this.browse.detail(scope, client, customerId, deviceId);
        } catch (error) {
          // The base read committed when no row came back: catch only the kit not-found,
          // and let a genuine SQL error keep the rollback path.
          if (error instanceof EntityNotFoundError) return null;
          throw error;
        }
      },
      null,
    );
    // A closed gate answers no row, so this read answers the same built reason as the kit.
    if (!found)
      throw new NotFoundException({ reason: deviceDescriptor.notFound });
    return found;
  }

  /** Rows for device IDs, Redis first and Postgres for misses (D7). Unknown IDs are left out. */
  async rowsById(
    session: SessionResponse,
    deviceIds: readonly string[],
  ): Promise<DeviceRow[]> {
    const read = await this.read(
      session,
      async (client, customerId, _generation, scope) => ({
        customerId,
        rows: await this.browse.rowsById(scope, client, customerId, deviceIds),
      }),
      null,
    );
    if (!read) return [];
    return this.heldRows(read.customerId, read.rows);
  }

  /** Stale devices in a result set, and whether a refresh job runs (D11). */
  async freshness(
    session: SessionResponse,
    query: DeviceQuery,
  ): Promise<DeviceFreshness> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) =>
        deviceFreshnessSchema.parse(
          await this.browse.freshness(scope, {
            client,
            customerId,
            query,
            selection: () =>
              query.selection
                ? this.storedSelection(session, query.selection)
                : Promise.resolve(null),
          }),
        ),
      { stale: 0, refreshing: false },
    );
  }

  private async parsedSelection(
    session: SessionResponse,
    key: DeviceSelectionKey,
  ): Promise<ParsedEntitySelection<DevicePredicate>> {
    return readSelection(
      deviceDescriptor,
      this.cache,
      session.identity.id,
      key,
    );
  }

  private async storedSelection(
    session: SessionResponse,
    key: DeviceSelectionKey,
  ): Promise<EntitySelectionState<DevicePredicate>> {
    return (await this.parsedSelection(session, key)).state;
  }

  async selection(
    session: SessionResponse,
    key: DeviceSelectionKey,
  ): Promise<DeviceSelectionSpec> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) =>
        deviceSelectionSpecSchema.parse(
          await this.browse.selection(scope, {
            client,
            customerId,
            selection: await this.parsedSelection(session, key),
          }),
        ),
      deviceSelectionSpecSchema.parse(
        selectionSpec(
          deviceDescriptor,
          emptySelection(deviceDescriptor),
          0,
          null,
        ),
      ),
    );
  }

  async changeSelection(
    session: SessionResponse,
    key: DeviceSelectionKey,
    ops: DeviceSelectionOp[],
  ): Promise<DeviceSelectionSpec> {
    return this.read(
      session,
      async (client, customerId, _generation, scope) =>
        deviceSelectionSpecSchema.parse(
          await this.browse.changeSelection(scope, {
            client,
            customerId,
            identityId: session.identity.id,
            key,
            ops,
          }),
        ),
      deviceSelectionSpecSchema.parse(
        selectionSpec(deviceDescriptor, emptySelection(deviceDescriptor), 0),
      ),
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
      async (client, customerId, _generation, scope) =>
        this.browse.resolveSelection(scope, {
          client,
          customerId,
          identityId: session.identity.id,
          key,
          rowIds,
          groupRoutes,
          predicates,
          by,
        }),
      {},
    );
  }

  /**
   * True when the session sees every job: coverage all of jobs:read or jobs:manage, or audit:read
   * at platform scope (design 3.8). The entity feeds use it for the job-failure shortcut.
   */
  jobVisibility(session: SessionResponse, customerId: string): boolean {
    void customerId;
    return seesEveryJob(session);
  }

  /**
   * The failure of one job that the caller can see (S1 design 3.1 and 3.4; OU design 10.4).
   * The predicate decides, so a caller without the job read reads null for another person's
   * job. A missing header row and a hidden job both answer null, and the feed sends no frame.
   *
   * Review round 1, R7. A new-model job keeps `cc.jobs.failure` null and records the final code on
   * its latest execution (040 `cc.finalize_job_execution`), so the read answers that failure when
   * the header holds none. The visibility predicate stays the only authority.
   */
  async visibleJob(
    session: SessionResponse,
    customerId: string,
    jobId: string,
  ): Promise<{ readonly failure: DeviceSyncFailure | null } | null> {
    try {
      const row = (
        await this.database.connection.query(
          `SELECT cc.job_execution_failure(j.customer_id,j.job_id) AS failure
            FROM cc.jobs j WHERE j.customer_id=$3 AND j.job_id=$4 AND j.deleted_at IS NULL
            AND ${jobVisibleSql({ actor: '$1', version: '$2', customer: '$3' })}`,
          [...this.actor(session), customerId, jobId],
        )
      ).rows[0];
      if (!row) return null;
      return {
        failure: deviceSyncFailureSchema.nullable().parse(row['failure']),
      };
    } catch (error) {
      translate(error);
    }
  }
}
