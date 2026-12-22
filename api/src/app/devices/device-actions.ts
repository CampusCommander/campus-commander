import {
  ConflictException,
  ForbiddenException,
  GoneException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import {
  DEVICE_ACTION_PERMISSIONS,
  deviceActionPreviewSchema,
  deviceActionTargetSchema,
  type DeprovisionReason,
  type DeviceAction,
  type DeviceActionConfirmRequest,
  type DeviceActionJobReceipt,
  type DeviceActionPreview,
  type DeviceActionTarget,
  type DeviceCommandType,
  type DeviceSelectionKey,
  type DeviceSyncState,
  type SessionResponse,
} from '@campus/application-contracts';
import {
  deviceWriteFunctionError,
  countOutsideRead,
  isForbiddenError,
  measuredAt,
  previewFreezeSummary,
  previewRefreshPort,
  scopeSessionOf,
  staleDeviceIds,
  type DevicePreviewServiceOptions,
  type PreviewRefresh,
  type UpdatesCache,
  type UpdatesDatabase,
} from './device-updates';
import type {
  DeviceStartPort,
  DeviceWriteConfirm,
} from './device-write-confirm';
import {
  DevicePreviewFiles,
  type DevicePreviewSummary,
  type PreviewActionTargetRecord,
} from './device-preview-files';
import {
  hasSelection,
  parseSelection,
  selectionStorageKey,
} from '../entity-kit/entity-selection';
import {
  assertScheduleAdmitted,
  scheduleFlowType,
  validateConfirmSchedule,
} from '../jobs/job-schedule-confirm';
import { deviceDescriptor } from './device-query';
import { entityRead } from '../entity-kit/entity-read';
import { type ReadScope } from '../entity-kit/entity-scope';
import {
  entityScopeTestSql,
  entitySelectionIdsSql,
} from '../entity-kit/entity-sql';

/** A command or status preview expires 15 minutes after its preparation. */
const PREVIEW_MINUTES = 15;
/** A selection above this many devices is refused before a preview exists. */
export const MAX_ACTION_PREVIEW_TARGETS = 100_000;
/** Device IDs travel into Google request paths. Only plain identifiers enter a job. */
const plainDeviceId = /^[A-Za-z0-9_-]{1,128}$/;

/** The action of each route family (section 1). */
export const COMMAND_PREVIEW_FAMILY = [
  'reboot',
  'wipe-users',
  'powerwash',
] as const;
export const STATUS_PREVIEW_FAMILY = [
  'disable',
  'reenable',
  'deprovision',
] as const;

/** The action of each command preview body (section 1). */
export const COMMAND_PREVIEW_ACTION: Readonly<
  Record<DeviceCommandType, DeviceAction>
> = Object.freeze({
  REBOOT: 'reboot',
  WIPE_USERS: 'wipe-users',
  REMOTE_POWERWASH: 'powerwash',
});

/** The command type of each command action, and null for a status action. */
const COMMAND_TYPE: Readonly<Partial<Record<DeviceAction, DeviceCommandType>>> =
  Object.freeze({
    reboot: 'REBOOT',
    'wipe-users': 'WIPE_USERS',
    powerwash: 'REMOTE_POWERWASH',
  });

/** The Google action that each device action sends (section 1). */
export const GOOGLE_ACTION = {
  reboot: 'REBOOT',
  'wipe-users': 'WIPE_USERS',
  powerwash: 'REMOTE_POWERWASH',
  disable: 'DISABLE',
  reenable: 'REENABLE',
  deprovision: 'DEPROVISION',
} as const;

/** One person check of the requested action, after the family guard (section 2). */
export type DeviceActionAuthorizer = (action: DeviceAction) => Promise<void>;

export interface ActionPreviewTarget {
  ordinal: number;
  deviceId: string;
  serialNumber: string;
  orgUnitPath: string;
  observedStatus: string | null;
  observedAt: string | null;
  disposition: 'eligible' | 'excluded';
  exclusionReason: string | null;
}

/**
 * The exclusion reason of one cached Google status (section 2). A null or unrecognized value is
 * `status-unknown`: Google decides a device's status, so the client never guesses one.
 */
export function statusExclusion(
  action: DeviceAction,
  status: string | null,
): string | null {
  if (
    status !== 'ACTIVE' &&
    status !== 'DISABLED' &&
    status !== 'DEPROVISIONED'
  )
    return 'status-unknown';
  if (status === 'DEPROVISIONED') return 'device-deprovisioned';
  // Deprovision accepts an ACTIVE or a DISABLED device (section 3).
  if (action === 'deprovision') return null;
  if (action === 'reenable')
    return status === 'DISABLED' ? null : 'device-active';
  return status === 'ACTIVE' ? null : 'device-disabled';
}

/** Freeze one selected device with the cached status it matched (section 2). */
export function actionTargets(
  rows: readonly Record<string, unknown>[],
  action: DeviceAction,
): ActionPreviewTarget[] {
  return rows.map((row, index) => {
    const deviceId = String(row['device_id']);
    const observedStatus =
      typeof row['status'] === 'string' ? row['status'] : null;
    const target: ActionPreviewTarget = {
      ordinal: index,
      deviceId,
      serialNumber: String(row['serial_number'] ?? ''),
      orgUnitPath: String(row['org_unit_path'] ?? ''),
      observedStatus,
      observedAt: measuredAt(row['status_observed_at']),
      disposition: 'eligible',
      exclusionReason: null,
    };
    if (row['outside_write_scope'] === true) {
      target.disposition = 'excluded';
      target.exclusionReason = 'outside-write-scope';
    } else if (row['removed_at']) {
      target.disposition = 'excluded';
      target.exclusionReason = 'removed';
    } else if (!plainDeviceId.test(deviceId)) {
      target.disposition = 'excluded';
      target.exclusionReason = 'invalid-device-id';
    } else {
      const reason = statusExclusion(action, observedStatus);
      if (reason) {
        target.disposition = 'excluded';
        target.exclusionReason = reason;
      }
    }
    return target;
  });
}

/**
 * The part of an action target that its digest covers. A paged caller keeps these two fields per
 * device and never the target's values (design section 7, "Bounded serialization").
 */
export type ActionDigestTarget = Pick<
  ActionPreviewTarget,
  'deviceId' | 'observedStatus' | 'disposition'
>;

/**
 * SHA-256 over the action, its version, the Google action, and the ordered eligible device IDs
 * with their cached baseline statuses (section 2). A Deprovision preview also covers its reason,
 * so a new reason needs a new preview (D12).
 */
export function actionManifestDigest(
  action: DeviceAction,
  targets: readonly ActionDigestTarget[],
  deprovisionReason: DeprovisionReason | null = null,
): string {
  const eligible = targets
    .filter((target) => target.disposition === 'eligible')
    .sort((left, right) => left.deviceId.localeCompare(right.deviceId));
  const canonical = JSON.stringify({
    action,
    actionVersion: 1,
    googleAction: GOOGLE_ACTION[action],
    ...(action === 'deprovision' ? { deprovisionReason } : {}),
    targets: eligible.map((target) => [target.deviceId, target.observedStatus]),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** Project a stored action summary onto the wire contract (section 7). */
export function projectActionPreview(
  frozen: DevicePreviewSummary,
): DeviceActionPreview {
  const action = frozen.action as DeviceAction;
  const commandType = COMMAND_TYPE[action] ?? null;
  return deviceActionPreviewSchema.parse({
    previewId: frozen.previewId,
    displayId: frozen.displayId,
    action,
    commandType,
    statusAction: commandType ? null : action,
    deprovisionReason: frozen.deprovisionReason,
    selected: frozen.selected,
    eligible: frozen.eligible,
    excluded: frozen.excluded,
    oldestObservedAt: frozen.oldestObservedAt,
    stale: frozen.stale,
    refreshJobId: frozen.refreshJobId,
    preparedAt: frozen.preparedAt,
    expiresAt: frozen.expiresAt,
    manifestDigest: frozen.manifestDigest,
  });
}

/** One frozen action target page row (section 7). */
export function actionTargetRow(
  target: PreviewActionTargetRecord,
): DeviceActionTarget {
  return deviceActionTargetSchema.parse({
    deviceId: target.deviceId,
    serialNumber: target.serialNumber,
    orgUnitPath: target.orgUnitPath,
    observedStatus: target.observedStatus,
    observedAt: measuredAt(target.observedAt),
    disposition: target.disposition,
    exclusionReason: target.exclusionReason,
  });
}

/** The command and status previews and confirmations of section 7. */
export class DeviceActions {
  private readonly database: UpdatesDatabase;
  private readonly cache: UpdatesCache;
  private readonly confirmations: DeviceWriteConfirm;
  private readonly previews: DevicePreviewFiles;
  private readonly refreshOverride: PreviewRefresh | null;
  private readonly jobStart: DeviceStartPort;
  private builtRefresh: PreviewRefresh | null = null;

  constructor(
    database: UpdatesDatabase,
    cache: UpdatesCache,
    confirmations: DeviceWriteConfirm,
    options: DevicePreviewServiceOptions,
  ) {
    this.database = database;
    this.cache = cache;
    this.confirmations = confirmations;
    this.previews = options.previews;
    this.refreshOverride = options.refresh ?? null;
    this.jobStart = options.jobStart;
  }

  /** The refresh port is built on first use, never in a provider factory (scope item 7). */
  private refreshPort(): PreviewRefresh {
    this.builtRefresh ??=
      this.refreshOverride ??
      previewRefreshPort(this.database, this.cache, this.jobStart);
    return this.builtRefresh;
  }

  private async selection(session: SessionResponse, key: DeviceSelectionKey) {
    return parseSelection(
      deviceDescriptor,
      await this.cache.get(
        selectionStorageKey(deviceDescriptor, session.identity.id, key),
      ),
    );
  }

  private async previewStore<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch {
      throw new ServiceUnavailableException({
        reason: 'device-store-unavailable',
      });
    }
  }

  /**
   * Run one preview read under the read scope of `entityRead` (S2 design 3.3 item 1). A gate
   * refusal or an empty gate row answers 403 forbidden.
   */
  private async gatedRead<T>(
    session: SessionResponse,
    run: (
      client: UpdatesDatabase['connection'],
      customerId: string,
      generation: number,
      scope: ReadScope,
    ) => Promise<T>,
  ): Promise<T> {
    let answer: T | null;
    try {
      answer = await entityRead(
        deviceDescriptor,
        this.database.connection,
        [session.identity.id, session.identity.permissionVersion],
        run,
        null as T | null,
      );
    } catch (error) {
      if (isForbiddenError(error))
        throw new ForbiddenException({ reason: 'forbidden' });
      throw error;
    }
    if (answer === null) throw new ForbiddenException({ reason: 'forbidden' });
    return answer;
  }

  async preview(
    session: SessionResponse,
    current: DeviceSyncState,
    action: DeviceAction,
    input: DeviceSelectionKey,
    authorize?: DeviceActionAuthorizer,
    deprovisionReason: DeprovisionReason | null = null,
    correlationId: string = randomUUID(),
  ): Promise<DeviceActionPreview> {
    // The person check of the requested action runs after the family guard and before any read.
    await authorize?.(action);
    const { state, expiredAt } = await this.selection(session, input);
    if (expiredAt)
      throw new ConflictException({ reason: 'selection-expired', expiredAt });
    if (!hasSelection(deviceDescriptor, state))
      throw new UnprocessableEntityException({ reason: 'nothing-selected' });
    const sessionScope = scopeSessionOf(session);
    const required = [
      'devices:bulk-actions',
      DEVICE_ACTION_PERMISSIONS[action],
    ] as const;
    const result = await this.gatedRead(
      session,
      async (client, customerId, _generation, readScope) => {
        const sql = entitySelectionIdsSql(
          deviceDescriptor,
          readScope,
          customerId,
          state,
          undefined,
          (values) => {
            const test = entityScopeTestSql(
              deviceDescriptor,
              sessionScope,
              required,
              values,
            );
            return `NOT (${test}) AS outside_write_scope`;
          },
        );
        const rows = (await client.query(sql.text, sql.values)).rows;
        return { readScope, rows };
      },
    );
    const outsideAccessCount = countOutsideRead(
      result.readScope,
      result.rows,
      state.additions,
      state.exceptions,
    );
    if (result.rows.length === 0 && outsideAccessCount === 0)
      throw new UnprocessableEntityException({ reason: 'nothing-selected' });
    if (result.rows.length > MAX_ACTION_PREVIEW_TARGETS)
      throw new UnprocessableEntityException({
        reason: 'selection-too-large',
      });
    const targets = actionTargets(result.rows, action);
    const digest = actionManifestDigest(action, targets, deprovisionReason);
    // The stateless open call keeps the input checks, the global access lock, and the person check.
    const opened = await this.call<Record<string, unknown>>(
      this.database.connection,
      `SELECT cc.open_device_preview($1::uuid,$2::integer,$3::text,$4::text,$5::integer) AS result`,
      [
        session.identity.id,
        session.identity.permissionVersion,
        current.customerId,
        action,
        PREVIEW_MINUTES,
      ],
    );
    if (opened['outcome'] !== 'opened') deviceWriteFunctionError(opened);
    const preparedAt = measuredAt(opened['preparedAt']);
    const expiresAt = measuredAt(opened['expiresAt']);
    if (
      typeof opened['displayId'] !== 'string' ||
      preparedAt === null ||
      expiresAt === null
    )
      throw new Error('The device preview open call returned no timing.');
    const staleIds = staleDeviceIds(targets);
    const refreshJobId =
      staleIds.length === 0
        ? null
        : await this.refreshPort().dispatch(
            session,
            current.customerId,
            staleIds,
            correlationId,
          );
    const previewId = randomUUID();
    const frozen = await this.previewStore(() =>
      this.previews.write(
        previewId,
        targets as PreviewActionTargetRecord[],
        previewFreezeSummary({
          action,
          actionVersion: 1,
          deprovisionReason,
          changes: null,
          fieldChanges: 0,
          targets,
          outsideAccessCount,
          digest,
          displayId: opened['displayId'] as string,
          preparedAt,
          expiresAt,
          createdBy: session.identity.id,
          permissionVersion: session.identity.permissionVersion,
          customerId: current.customerId,
          generation: current.generation,
          scopeRevision: session.identity.scopeRevision,
          refreshJobId,
        }),
      ),
    );
    return projectActionPreview(frozen);
  }

  /** Load one preview of this route family. Another family answers as a missing preview. */
  private async load(
    session: SessionResponse,
    previewId: string,
    family: readonly DeviceAction[],
    authorize?: DeviceActionAuthorizer,
  ): Promise<DevicePreviewSummary> {
    const frozen = await this.previewStore(() =>
      this.previews.summary(previewId),
    );
    if (
      !frozen ||
      frozen.createdBy !== session.identity.id ||
      !family.includes(frozen.action as DeviceAction)
    )
      throw new NotFoundException({ reason: 'preview-not-found' });
    // Another person's preview answers 404 before the person check of its action (section 2).
    await authorize?.(frozen.action as DeviceAction);
    return frozen;
  }

  /** Compare the stored scope revision after the owner check (S2 design 3.3 item 10). */
  private ensureScope(
    session: SessionResponse,
    frozen: DevicePreviewSummary,
  ): void {
    if (frozen.scopeRevision !== session.identity.scopeRevision)
      throw new ConflictException({ reason: 'scope-changed' });
  }

  private expired(frozen: DevicePreviewSummary): never {
    throw new GoneException({
      reason: 'preview-expired',
      expiresAt: measuredAt(frozen.expiresAt),
    });
  }

  async previewById(
    session: SessionResponse,
    previewId: string,
    family: readonly DeviceAction[],
    authorize?: DeviceActionAuthorizer,
  ): Promise<DeviceActionPreview> {
    const frozen = await this.load(session, previewId, family, authorize);
    this.ensureScope(session, frozen);
    if (Date.parse(frozen.expiresAt) <= Date.now()) this.expired(frozen);
    return projectActionPreview(frozen);
  }

  async targets(
    session: SessionResponse,
    previewId: string,
    family: readonly DeviceAction[],
    disposition: string | undefined,
    cursor: string | undefined,
    limit: number | undefined,
    authorize?: DeviceActionAuthorizer,
  ): Promise<{ targets: DeviceActionTarget[]; nextCursor: string | null }> {
    const frozen = await this.load(session, previewId, family, authorize);
    this.ensureScope(session, frozen);
    if (Date.parse(frozen.expiresAt) <= Date.now()) this.expired(frozen);
    const page = await this.previewStore(() =>
      this.previews.actionPage(previewId, frozen, {
        disposition,
        cursor,
        limit,
      }),
    );
    return {
      targets: page.rows.map((target) => actionTargetRow(target)),
      nextCursor: page.nextCursor,
    };
  }

  /** Run one SECURITY DEFINER function and return its JSON result. */
  private async call<T>(
    client: UpdatesDatabase['connection'],
    text: string,
    values: unknown[],
  ): Promise<T> {
    const row = (await client.query(text, values)).rows[0];
    if (!row || row['result'] == null)
      throw new Error('The device action function returned no result.');
    return row['result'] as T;
  }

  async confirm(
    session: SessionResponse,
    current: DeviceSyncState,
    previewId: string,
    input: DeviceActionConfirmRequest,
    family: readonly DeviceAction[],
    authorize?: DeviceActionAuthorizer,
  ): Promise<{ receipt: DeviceActionJobReceipt; existing: boolean }> {
    if (input.schedule !== undefined) validateConfirmSchedule(input.schedule);
    // A preview of another route family answers as a missing preview before any job is read. The
    // typed phrase runs in the begin confirmation function, so a mismatch stages no file.
    const frozen = await this.load(session, previewId, family, authorize);
    // Ruling 3: the route refuses an unschedulable type and action before the job row.
    if (input.schedule !== undefined)
      assertScheduleAdmitted(scheduleFlowType(frozen.action), frozen.action);
    return this.confirmations.confirm({
      actorId: session.identity.id,
      permissionVersion: session.identity.permissionVersion,
      customerId: current.customerId,
      previewId,
      manifestDigest: input.manifestDigest,
      typedPhrase: input.typedPhrase?.trim() ?? null,
      ...(input.schedule === undefined ? {} : { schedule: input.schedule }),
    });
  }
}
