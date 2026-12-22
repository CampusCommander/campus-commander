import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import {
  DEVICE_UPDATE_FIELD_ORDER,
  deviceUpdateChangesInOrder,
  deviceUpdateDestinationRefusalSchema,
  deviceUpdateEditPreviewRequestSchema,
  deviceUpdatePreviewRequestSchema,
  deviceUpdatePreviewSchema,
  deviceUpdateTargetSchema,
  freshnessCutoff,
  type DeviceSelectionKey,
  type SessionResponse,
  type DeviceSyncState,
  type DeviceUpdateChange,
  type DeviceUpdateConfirmRequest,
  type DeviceUpdateEdit,
  type DeviceUpdateEditPreviewRequest,
  type DeviceUpdateField,
  type DeviceUpdateJobReceipt,
  type DeviceUpdatePreview,
  type DeviceUpdatePreviewRequest,
  type DeviceUpdateTarget,
} from '@campus/application-contracts';
import { previewTargetRow } from './device-update-rows';
import {
  DevicePreviewFiles,
  type DevicePreviewSummary,
  type UpdatePageRecord,
} from './device-preview-files';
import { EntityRefresh } from '../entity-kit/entity-refresh';
import { entityRead } from '../entity-kit/entity-read';
import {
  parseSelection,
  selectionStorageKey,
  hasSelection,
} from '../entity-kit/entity-selection';
import { deviceDescriptor } from './device-query';
import {
  coverageTestClause,
  scopeClause,
  scopeCoversDomain,
  type ReadScope,
  type ScopeSession,
} from '../entity-kit/entity-scope';
import {
  entityScopeTestSql,
  entitySelectionIdsSql,
  type SqlStatement,
} from '../entity-kit/entity-sql';
import type {
  DeviceStartPort,
  DeviceWriteConfirm,
} from './device-write-confirm';

/** A preview expires 15 minutes after its preparation. */
const PREVIEW_MINUTES = 15;
/** A selection above this many devices is refused before a preview exists. */
export const MAX_PREVIEW_TARGETS = 100_000;
/** Device IDs travel into Google request paths. Only plain identifiers enter a job. */
const plainDeviceId = /^[A-Za-z0-9_-]{1,128}$/;
/** The actions that a row of a device update needs (S2 design 3.2 item 4). */
export const UPDATE_WRITE_ACTIONS = [
  'devices:bulk-actions',
  'devices:write',
] as const;

/** The session scope coverage that a write test reads (S2 design 3.2 item 3). */
export function scopeSessionOf(session: SessionResponse): ScopeSession {
  return {
    principalId: session.identity.id,
    revision: session.identity.scopeRevision,
    assetCoverage: session.identity.assetCoverage,
  };
}

/** Whether a gate refusal raises SQLSTATE 42501. */
export function isForbiddenError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '42501'
  );
}

/**
 * The M2 count (S2 design 3.3 item 2): the explicitly selected IDs that the scoped read did not
 * return. A whole-domain scope adds none, and an exception is removed, never moved outside.
 */
export function countOutsideRead(
  scope: ReadScope,
  rows: readonly Record<string, unknown>[],
  additions: readonly string[],
  exceptions: readonly string[] = [],
): number {
  if (scopeCoversDomain(scope)) return 0;
  const returned = new Set(rows.map((row) => String(row['device_id'])));
  const omitted = new Set(exceptions);
  return [...new Set(additions)].filter(
    (id) => !returned.has(id) && !omitted.has(id),
  ).length;
}

/** The refusal of a destination outside the Device Write scope (S2 design 3.3 item 7). */
function destinationRefusal(orgUnitPath: string): BadRequestException {
  return new BadRequestException(
    deviceUpdateDestinationRefusalSchema.parse({
      reason: 'destination-outside-scope',
      orgUnitPath,
    }),
  );
}

/**
 * Refuse the first destination, in request order, that lies outside the Device Write scope.
 * The destination needs no bulk scope, and the path compare is exact.
 */
async function assertDestinations(
  client: QueryClient,
  session: SessionResponse,
  destinations: readonly string[],
): Promise<void> {
  if (destinations.length === 0) return;
  const values: unknown[] = [];
  const tuples = destinations.map((destination, index) => {
    values.push(destination);
    return `(${index},$${values.length}::text)`;
  });
  const test = coverageTestClause(
    { scopeColumn: 'd.org_unit_path' },
    scopeSessionOf(session),
    'devices:write',
    values,
  );
  if (test === 'TRUE') return;
  if (test === 'FALSE') throw destinationRefusal(destinations[0]);
  const rows = (
    await client.query(
      `SELECT d.ord AS ord,(${test}) AS allowed FROM (VALUES ${tuples.join(',')}) AS d(ord,org_unit_path) ORDER BY d.ord`,
      values,
    )
  ).rows;
  for (let index = 0; index < destinations.length; index += 1) {
    const allowed = rows.find((row) => Number(row['ord']) === index)?.[
      'allowed'
    ];
    if (allowed !== true) throw destinationRefusal(destinations[index]);
  }
}
export const measuredAt = (value: unknown) =>
  value instanceof Date
    ? value.toISOString()
    : typeof value === 'string'
      ? value
      : null;

interface QueryResult {
  rows: Record<string, unknown>[];
}
interface QueryClient {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
}
export interface UpdatesDatabase {
  connection: QueryClient;
  transaction<T>(run: (client: QueryClient) => Promise<T>): Promise<T>;
}
export interface UpdatesCache {
  get(key: string): Promise<string | null>;
  addMembers(
    key: string,
    members: readonly string[],
    seconds: number,
  ): Promise<string[]>;
  removeMembers(key: string, members: readonly string[]): Promise<void>;
}

/** One refresh request of the device descriptor. `EntityRefresh` satisfies it. */
export interface PreviewRefresh {
  dispatch(
    session: SessionResponse,
    customerId: string,
    ids: readonly string[],
    correlationId: string,
  ): Promise<string | null>;
}

/** The construction inputs of one device preview service. Tests replace the file store. */
export interface DevicePreviewServiceOptions {
  previews: DevicePreviewFiles;
  jobStart: DeviceStartPort;
  /** A replaced refresh port for tests; production builds one `EntityRefresh`. */
  refresh?: PreviewRefresh;
}

/** Build the device refresh port over the shared cache and job start. */
export function previewRefreshPort(
  database: UpdatesDatabase,
  cache: UpdatesCache,
  jobStart: DeviceStartPort,
): PreviewRefresh {
  return new EntityRefresh(
    deviceDescriptor,
    cache,
    jobStart,
    async (sql, values) =>
      (await database.connection.query(sql, values)).rows[0]?.['result'],
  );
}

export interface PreviewField {
  field: DeviceUpdateField;
  /** The value that confirmation writes. A Clear row holds null. */
  requestedValue: string | null;
  /** The value that the preview observed on the device. */
  observedValue: string | null;
  /** The value that the row held when the edit began. */
  baselineValue: string | null;
  disposition: 'eligible' | 'unchanged' | 'excluded' | 'conflict';
}

export interface PreviewTarget {
  ordinal: number;
  deviceId: string;
  serialNumber: string;
  orgUnitPath: string;
  observedAt: string | null;
  disposition: 'eligible' | 'unchanged' | 'excluded' | 'conflict';
  exclusionReason: string | null;
  /** One row per change, in contract order. */
  fields: PreviewField[];
}

/** The cached value of one field on one device row. */
function observedValue(
  row: Record<string, unknown>,
  field: DeviceUpdateField,
): string | null {
  const column = {
    annotatedLocation: 'annotated_location',
    annotatedAssetId: 'asset_tag',
    annotatedUser: 'annotated_user',
    notes: 'notes',
    orgUnitPath: 'org_unit_path',
  }[field];
  const value = row[column];
  return typeof value === 'string' ? value : null;
}

/** The field, mode, and value of one change or edit. */
type FieldChange = Pick<DeviceUpdateChange, 'field' | 'mode'> & {
  value?: string;
};

/** The value that a change would write. Clear writes null. */
function changeValue(change: FieldChange): string | null {
  return change.mode === 'clear' ? null : (change.value ?? null);
}

/**
 * A path compares without case, because Google OU paths are case-insensitive (section 2). A text
 * field compares exactly.
 */
function sameValue(change: FieldChange, observed: string | null): boolean {
  const approved = changeValue(change);
  if (change.field === 'orgUnitPath')
    return (observed ?? '').toLowerCase() === (approved ?? '').toLowerCase();
  return observed === approved;
}

/** The baseline compare of the edit list: a path ignores case, and every text field is exact. */
function sameBaseline(
  field: DeviceUpdateField,
  current: string | null,
  baseline: string | null,
): boolean {
  return field === 'orgUnitPath'
    ? (current ?? '').toLowerCase() === (baseline ?? '').toLowerCase()
    : current === baseline;
}

/**
 * Freeze one selected device for every change. Removed devices and non-plain IDs stay as
 * exclusions, and every field row of an excluded device is excluded. A selection row stores its
 * request, its observation, and its observation as its baseline, so the conflict rule of the edit
 * list never fires for it (addendum section 2).
 */
export function previewTargets(
  rows: readonly Record<string, unknown>[],
  changes: readonly DeviceUpdateChange[],
): PreviewTarget[] {
  return rows.map((row, index) => {
    const deviceId = String(row['device_id']);
    const exclusionReason =
      row['outside_write_scope'] === true
        ? 'outside-write-scope'
        : row['removed_at']
          ? 'removed'
          : plainDeviceId.test(deviceId)
            ? null
            : 'invalid-device-id';
    const fields = changes.map((change) => {
      const observed = observedValue(row, change.field);
      return {
        field: change.field,
        requestedValue: changeValue(change),
        observedValue: observed,
        baselineValue: observed,
        disposition: exclusionReason
          ? ('excluded' as const)
          : sameValue(change, observed)
            ? ('unchanged' as const)
            : ('eligible' as const),
      };
    });
    // A selection row never answers conflict: its baseline equals its observation, so the conflict
    // rule of the edit list cannot fire (addendum section 2).
    const disposition = exclusionReason
      ? ('excluded' as const)
      : fields.some((field) => field.disposition === 'eligible')
        ? ('eligible' as const)
        : ('unchanged' as const);
    return {
      ordinal: index,
      deviceId,
      serialNumber: String(row['serial_number'] ?? ''),
      orgUnitPath: String(row['org_unit_path'] ?? ''),
      observedAt: measuredAt(row['last_entity_sync']),
      disposition,
      exclusionReason,
      fields,
    };
  });
}

/** Sort targets by device ID. The digest sorts its device list the same way. */
function byDeviceId(left: PreviewTarget, right: PreviewTarget): number {
  return left.deviceId < right.deviceId
    ? -1
    : left.deviceId > right.deviceId
      ? 1
      : 0;
}

/** Sort one device's edits into contract order. The rows and the digest use that order. */
function byField(
  left: { field: DeviceUpdateField },
  right: { field: DeviceUpdateField },
): number {
  return (
    DEVICE_UPDATE_FIELD_ORDER.indexOf(left.field) -
    DEVICE_UPDATE_FIELD_ORDER.indexOf(right.field)
  );
}

/**
 * Freeze one device of an edit list (addendum section 4). C is the current value of the fresh read,
 * B the baseline that the edit carried, and R the request. The first match wins: a removed device
 * or a non-plain ID is excluded, a current value that equals the request is unchanged, a current
 * value that differs from the baseline is a conflict, and every other row is eligible.
 */
export function editPreviewTargets(
  rows: readonly Record<string, unknown>[],
  edits: readonly DeviceUpdateEdit[],
): PreviewTarget[] {
  const byDevice = new Map<string, DeviceUpdateEdit[]>();
  for (const edit of edits) {
    const device = byDevice.get(edit.deviceId);
    if (device) device.push(edit);
    else byDevice.set(edit.deviceId, [edit]);
  }
  const rowById = new Map(
    rows.map((row) => [String(row['device_id']), row] as const),
  );
  return [...byDevice.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([deviceId, deviceEdits], index) => {
      const row = rowById.get(deviceId);
      // The inventory check of the fresh read refuses an unknown device before this point.
      if (!row)
        throw new ServiceUnavailableException({
          reason: 'device-store-unavailable',
        });
      const exclusionReason =
        row['outside_write_scope'] === true
          ? 'outside-write-scope'
          : row['removed_at']
            ? 'removed'
            : plainDeviceId.test(deviceId)
              ? null
              : 'invalid-device-id';
      const fields = [...deviceEdits].sort(byField).map((edit) => {
        const current = observedValue(row, edit.field);
        return {
          field: edit.field,
          requestedValue: changeValue(edit),
          observedValue: current,
          baselineValue: edit.baselineValue,
          disposition: exclusionReason
            ? ('excluded' as const)
            : sameValue(edit, current)
              ? ('unchanged' as const)
              : sameBaseline(edit.field, current, edit.baselineValue)
                ? ('eligible' as const)
                : ('conflict' as const),
        };
      });
      // One conflict row makes the device a conflict, and one eligible row makes it eligible.
      const disposition = exclusionReason
        ? ('excluded' as const)
        : fields.some((field) => field.disposition === 'conflict')
          ? ('conflict' as const)
          : fields.some((field) => field.disposition === 'eligible')
            ? ('eligible' as const)
            : ('unchanged' as const);
      return {
        ordinal: index,
        deviceId,
        serialNumber: String(row['serial_number'] ?? ''),
        orgUnitPath: String(row['org_unit_path'] ?? ''),
        observedAt: measuredAt(row['last_entity_sync']),
        disposition,
        exclusionReason,
        fields,
      };
    });
}

/**
 * The version 3 digest, fed one target at a time (design section 7, "Bounded serialization"). Each
 * eligible target writes its own canonical text into the hash, so a plan of 50,000 devices never
 * becomes one string. `add` takes its targets in device ID order, which is the `COLLATE "C"` order
 * of the plan read and the order of `byDeviceId`. The text equals the built form byte for byte.
 */
export class ManifestDigest {
  private readonly hash = createHash('sha256');
  private count = 0;
  private lastDeviceId: string | null = null;
  private value: string | null = null;

  constructor() {
    this.hash.update('{"actionVersion":3,"targets":[');
  }

  /** Add one page of targets. A target that is not eligible contributes nothing. */
  add(targets: readonly PreviewTarget[]): this {
    for (const target of targets) {
      if (target.disposition !== 'eligible') continue;
      if (this.lastDeviceId !== null && target.deviceId < this.lastDeviceId)
        throw new Error('The digest pages arrive out of device ID order.');
      this.lastDeviceId = target.deviceId;
      this.hash.update(
        `${this.count === 0 ? '' : ','}${canonicalTarget(target)}`,
      );
      this.count += 1;
    }
    return this;
  }

  /** The digest of every target that the pages held. A second call answers the same value. */
  digest(): string {
    this.value ??= this.hash.copy().update(']}').digest('hex');
    return this.value;
  }
}

/** The canonical text of one eligible target: its device and its eligible rows. */
function canonicalTarget(target: PreviewTarget): string {
  return JSON.stringify([
    target.deviceId,
    target.fields
      .filter((field) => field.disposition === 'eligible')
      .sort(byField)
      .map((field) => [
        field.field,
        field.requestedValue,
        field.observedValue,
        field.baselineValue,
      ]),
  ]);
}

/**
 * SHA-256 over the action version and, for each eligible device, its eligible rows as
 * `[field, requestedValue, observedValue, baselineValue]` in contract order (addendum section 2).
 * The selection builder and the edit builder both call this one function, and the digest drops the
 * change list because each row carries its own request. The pages of a paged caller feed the same
 * text through `ManifestDigest`, one page at a time.
 */
export function manifestDigest(targets: readonly PreviewTarget[]): string {
  return new ManifestDigest().add([...targets].sort(byDeviceId)).digest();
}

/** The frozen targets, as the preview function freezes them. */
export function targetDocument(targets: readonly PreviewTarget[]) {
  return targets.map((target) => ({
    ordinal: target.ordinal,
    device_id: target.deviceId,
    serial_number: target.serialNumber,
    org_unit_path: target.orgUnitPath,
    observed_at: target.observedAt,
    disposition: target.disposition,
    exclusion_reason: target.exclusionReason,
    fields: target.fields.map((field) => ({
      field: field.field,
      requested_value: field.requestedValue,
      observed_value: field.observedValue,
      baseline_value: field.baselineValue,
      disposition: field.disposition,
    })),
  }));
}

/** A target whose disposition or observation decides its stale state and duplicate warning. */
interface PreviewTargetLike {
  disposition: string;
  observedAt: string | null;
  exclusionReason: string | null;
  deviceId: string;
}

/**
 * The devices of one preview that need a `deviceSync` refresh (owner decision D and Ruling 6).
 * A target is stale when its EntityCache observation is missing or older than
 * `freshnessCutoff('device')`. Every target refreshes except a removed device and an invalid
 * device ID, so unchanged and status-excluded targets refresh as well.
 */
export function staleDeviceIds(
  targets: readonly PreviewTargetLike[],
  now = Date.now(),
): string[] {
  const cutoff = freshnessCutoff('device', now).getTime();
  const ids = new Set<string>();
  for (const target of targets) {
    if (
      target.exclusionReason === 'removed' ||
      target.exclusionReason === 'invalid-device-id'
    )
      continue;
    if (
      target.observedAt === null ||
      Number.isNaN(Date.parse(target.observedAt)) ||
      Date.parse(target.observedAt) < cutoff
    )
      ids.add(target.deviceId);
  }
  return [...ids];
}

/** The fixed summary values of one freeze, before the counts and stale state are derived. */
export interface PreviewFreezeInput {
  action: DevicePreviewSummary['action'];
  actionVersion: number;
  deprovisionReason: DevicePreviewSummary['deprovisionReason'];
  changes: DeviceUpdateChange[] | null;
  fieldChanges?: number;
  targets: readonly PreviewTargetLike[];
  /** The M2 count of selected IDs outside the read scope (S2 design 3.3 item 2). */
  outsideAccessCount: number;
  digest: string;
  displayId: string;
  preparedAt: string;
  expiresAt: string;
  createdBy: string;
  permissionVersion: number;
  customerId: string;
  generation: number;
  scopeRevision: number;
  refreshJobId: string | null;
}

/**
 * Build the summary values that every freeze writes. Counts read the frozen targets; the oldest
 * observation is the earliest `observedAt` of an eligible target. The digest is the manifest
 * digest of the frozen targets. The stale flag keeps the rule of the released preview: eligible
 * targets exist, their oldest observation exists, and it is older than the freshness cutoff.
 */
export function previewFreezeSummary(
  input: PreviewFreezeInput,
  now = Date.now(),
): Omit<DevicePreviewSummary, 'previewId' | 'targetFiles'> {
  let eligible = 0;
  let unchanged = 0;
  let excluded = 0;
  let conflicts = 0;
  const outside = input.outsideAccessCount;
  if (!Number.isInteger(outside) || outside < 0)
    throw new TypeError('The outside access count is invalid.');
  let oldest: string | null = null;
  for (const target of input.targets) {
    if (target.disposition === 'eligible') {
      eligible += 1;
      if (
        target.observedAt !== null &&
        (oldest === null || Date.parse(target.observedAt) < Date.parse(oldest))
      )
        oldest = target.observedAt;
    } else if (target.disposition === 'unchanged') unchanged += 1;
    else if (target.disposition === 'excluded') excluded += 1;
    else if (target.disposition === 'conflict') conflicts += 1;
  }
  return {
    displayId: input.displayId,
    createdBy: input.createdBy,
    permissionVersion: input.permissionVersion,
    customerId: input.customerId,
    generation: input.generation,
    scopeRevision: input.scopeRevision,
    action: input.action,
    actionVersion: input.actionVersion,
    deprovisionReason: input.deprovisionReason,
    changes: input.changes,
    fieldChanges: input.fieldChanges ?? 0,
    selected: input.targets.length + outside,
    eligible,
    unchanged,
    excluded: excluded + outside,
    conflicts,
    oldestObservedAt: oldest,
    stale:
      eligible > 0 &&
      oldest !== null &&
      Date.parse(oldest) < freshnessCutoff('device', now).getTime(),
    refreshJobId: input.refreshJobId,
    preparedAt: input.preparedAt,
    expiresAt: input.expiresAt,
    manifestDigest: input.digest,
  };
}

/** Project a stored update summary onto the wire contract. */
export function projectUpdatePreview(
  frozen: DevicePreviewSummary,
): DeviceUpdatePreview {
  return deviceUpdatePreviewSchema.parse({
    previewId: frozen.previewId,
    displayId: frozen.displayId,
    changes: frozen.changes,
    fieldChanges: frozen.fieldChanges,
    selected: frozen.selected,
    eligible: frozen.eligible,
    unchanged: frozen.unchanged,
    excluded: frozen.excluded,
    conflicts: frozen.conflicts,
    oldestObservedAt: frozen.oldestObservedAt,
    stale: frozen.stale,
    refreshJobId: frozen.refreshJobId,
    preparedAt: frozen.preparedAt,
    expiresAt: frozen.expiresAt,
    manifestDigest: frozen.manifestDigest,
  });
}

/**
 * The inventory devices that hold one of the requested tags (addendum section 6). A removed device
 * keeps no tag that a save could duplicate, so it stays out. The index devices_asset serves it.
 * The check stays domain-wide; the answer names a serial only inside the read scope of the
 * session (S2 design 3.3 item 8).
 */
export function assetTagHoldersSql(
  customerId: string,
  tags: readonly string[],
  session: SessionResponse,
): SqlStatement {
  const values: unknown[] = [customerId, tags];
  const inReadScope = coverageTestClause(
    { scopeColumn: 'd.org_unit_path' },
    scopeSessionOf(session),
    'devices:read',
    values,
  );
  return {
    text: `SELECT d.asset_tag,d.device_id,
      CASE WHEN ${inReadScope} THEN d.serial_number END AS serial_number,
      (${inReadScope}) AS in_scope
      FROM cc.devices d
      WHERE d.customer_id=$1 AND d.asset_tag=ANY($2::text[]) AND d.removed_at IS NULL
      ORDER BY d.asset_tag,d.device_id`,
    values,
  };
}

/** The answer of one target row in the duplicate map. */
interface DuplicateAnswer {
  readonly serialNumber: string | null;
  readonly outsideAccess: boolean;
}
function assetRowKey(deviceId: unknown, field: unknown): string {
  return `${String(deviceId)}\u0000${String(field)}`;
}

/** A display number with at least three digits. `lpad` would truncate 1000 to 100. */
export function displayNumber(prefix: 'PV' | 'UPD', number: number): string {
  return `${prefix}-${number < 1000 ? String(number).padStart(3, '0') : number}`;
}

/**
 * Parse a preview body. A refused change names its field label and its limit (design section 1).
 * The generic 400 body of the error filter would hide that message, so the route answers the
 * first issue.
 */
export function previewInput(body: unknown): DeviceUpdatePreviewRequest {
  const parsed = deviceUpdatePreviewRequestSchema.safeParse(body);
  if (parsed.success) return parsed.data;
  throw new BadRequestException({
    reason: 'invalid-change',
    message: parsed.error.issues[0]?.message ?? 'The request is invalid.',
  });
}

/** Parse an edit-list body, with the same named refusal as a selection preview. */
export function editPreviewInput(
  body: unknown,
): DeviceUpdateEditPreviewRequest {
  const parsed = deviceUpdateEditPreviewRequestSchema.safeParse(body);
  if (parsed.success) return parsed.data;
  throw new BadRequestException({
    reason: 'invalid-change',
    message: parsed.error.issues[0]?.message ?? 'The request is invalid.',
  });
}

/** Map one write-function outcome to the status and code of section 2.4. */
export function deviceWriteFunctionError(
  result: Record<string, unknown>,
): never {
  const outcome = String(result['outcome']);
  if (outcome === 'forbidden')
    throw new ForbiddenException('This action requires additional permission.');
  if (outcome === 'not-found')
    throw new NotFoundException({ reason: 'preview-not-found' });
  if (outcome === 'preview-expired')
    throw new GoneException({
      reason: 'preview-expired',
      expiresAt: measuredAt(result['expiresAt']),
    });
  if (outcome === 'nothing-to-update' || outcome === 'phrase-mismatch')
    throw new UnprocessableEntityException({ reason: outcome });
  // A preview that froze a conflict device never confirms (addendum section 2).
  if (outcome === 'preview-conflict')
    throw new ConflictException({ reason: 'preview-conflict' });
  // A paged preview holds no digest until the seal writes one, so confirmation refuses it.
  if (outcome === 'preview-unsealed')
    throw new ConflictException({ reason: 'preview-unsealed' });
  if (outcome === 'artifact-missing')
    throw new InternalServerErrorException(
      'The manifest artifact is unavailable.',
    );
  if (
    outcome === 'preview-changed' ||
    outcome === 'permission-changed' ||
    outcome === 'connection-changed' ||
    outcome === 'scope-changed'
  )
    throw new ConflictException({ reason: outcome });
  throw new Error(`The device update function returned ${outcome}.`);
}

export class DeviceUpdates {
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

  /** Call the stateless open function (Ruling 3) and read its display ID and clock stamps. */
  private async open(
    session: SessionResponse,
    current: DeviceSyncState,
    action: DevicePreviewSummary['action'],
  ): Promise<{ displayId: string; preparedAt: string; expiresAt: string }> {
    const result = await this.call<Record<string, unknown>>(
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
    if (result['outcome'] !== 'opened') this.functionError(result);
    const preparedAt = measuredAt(result['preparedAt']);
    const expiresAt = measuredAt(result['expiresAt']);
    if (
      typeof result['displayId'] !== 'string' ||
      preparedAt === null ||
      expiresAt === null
    )
      throw new Error('The device preview open call returned no timing.');
    return { displayId: result['displayId'], preparedAt, expiresAt };
  }

  /**
   * Freeze one preview as files (Ruling 1). A stale eligible target starts one background refresh
   * job (owner decision D and design 8.1). The files are written after the access check.
   */
  private async freeze(
    session: SessionResponse,
    current: DeviceSyncState,
    input: {
      action: DevicePreviewSummary['action'];
      actionVersion: number;
      deprovisionReason: DevicePreviewSummary['deprovisionReason'];
      changes: DeviceUpdateChange[] | null;
      fieldChanges: number;
      targets: readonly {
        disposition: string;
        observedAt: string | null;
        exclusionReason: string | null;
        deviceId: string;
      }[];
      outsideAccessCount: number;
      digest: string;
      correlationId: string;
    },
  ): Promise<DeviceUpdatePreview> {
    const staleIds = staleDeviceIds(
      input.targets as readonly PreviewTargetLike[],
    );
    const opened = await this.open(session, current, input.action);
    const refreshJobId =
      staleIds.length === 0
        ? null
        : await this.refreshPort().dispatch(
            session,
            current.customerId,
            staleIds,
            input.correlationId,
          );
    const previewId = randomUUID();
    const frozen = await this.previewStore(() =>
      this.previews.write(
        previewId,
        input.targets as Parameters<DevicePreviewFiles['write']>[1],
        previewFreezeSummary({
          action: input.action,
          actionVersion: input.actionVersion,
          deprovisionReason: input.deprovisionReason,
          changes: input.changes,
          fieldChanges: input.fieldChanges,
          targets: input.targets,
          outsideAccessCount: input.outsideAccessCount,
          digest: input.digest,
          displayId: opened.displayId,
          preparedAt: opened.preparedAt,
          expiresAt: opened.expiresAt,
          createdBy: session.identity.id,
          permissionVersion: session.identity.permissionVersion,
          customerId: current.customerId,
          generation: current.generation,
          scopeRevision: session.identity.scopeRevision,
          refreshJobId,
        }),
      ),
    );
    return projectUpdatePreview(frozen);
  }

  /**
   * Run one preview read under the read scope of `entityRead` (S2 design 3.3 item 1). A gate
   * refusal or an empty gate row answers 403 forbidden.
   */
  private async gatedRead<T>(
    session: SessionResponse,
    run: (
      client: QueryClient,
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
    input: DeviceUpdatePreviewRequest,
    correlationId: string = randomUUID(),
  ): Promise<DeviceUpdatePreview> {
    const { state, expiredAt } = await this.selection(session, {
      gridId: input.gridId,
      tabId: input.tabId,
    });
    if (expiredAt)
      throw new ConflictException({ reason: 'selection-expired', expiredAt });
    if (!hasSelection(deviceDescriptor, state))
      throw new UnprocessableEntityException({ reason: 'nothing-selected' });
    const changes = deviceUpdateChangesInOrder(input.changes);
    await assertDestinations(
      this.database.connection,
      session,
      changes
        .filter((change) => change.field === 'orgUnitPath')
        .map((change) => String(change.value)),
    );
    const sessionScope = scopeSessionOf(session);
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
              UPDATE_WRITE_ACTIONS,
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
    if (result.rows.length > MAX_PREVIEW_TARGETS)
      throw new UnprocessableEntityException({
        reason: 'selection-too-large',
      });
    const targets = previewTargets(result.rows, changes);
    return this.freeze(session, current, {
      action: 'annotated-location',
      actionVersion: 3,
      deprovisionReason: null,
      changes,
      fieldChanges: targets.reduce(
        (count, target) =>
          count +
          target.fields.filter((field) => field.disposition === 'eligible')
            .length,
        0,
      ),
      targets,
      outsideAccessCount,
      digest: manifestDigest(targets),
      correlationId,
    });
  }

  /**
   * Freeze one edit list (addendum sections 1 and 4). The stored EntityCache rows hold the
   * values, so no Google read runs here (design 7.3 and 8). Every target carries its own request,
   * its observation, and its baseline. A null change list marks the preview as an edit list. A
   * whole-domain person's unknown device ID answers 422 and writes no file; a scoped person
   * counts each ID outside the scope instead (S2 design 3.3 item 4).
   */
  async editPreview(
    session: SessionResponse,
    current: DeviceSyncState,
    input: DeviceUpdateEditPreviewRequest,
    correlationId: string = randomUUID(),
  ): Promise<DeviceUpdatePreview> {
    const ids = [...new Set(input.edits.map((edit) => edit.deviceId))];
    await assertDestinations(
      this.database.connection,
      session,
      input.edits
        .filter((edit) => edit.field === 'orgUnitPath')
        .map((edit) => String(edit.value)),
    );
    const sessionScope = scopeSessionOf(session);
    let read: {
      readScope: ReadScope;
      known: Set<string>;
      rows: Record<string, unknown>[];
    };
    try {
      read = await this.gatedRead(
        session,
        async (client, customerId, _generation, readScope) => {
          const knownValues: unknown[] = [customerId, ids];
          const knownScope = scopeClause(
            deviceDescriptor,
            readScope,
            knownValues,
          );
          const known = new Set(
            (
              await client.query(
                `SELECT d.device_id FROM cc.devices d
                  WHERE d.customer_id=$1 AND d.device_id=ANY($2::text[])${knownScope ? ` AND ${knownScope}` : ''}`,
                knownValues,
              )
            ).rows.map((row) => String(row['device_id'])),
          );
          const rowValues: unknown[] = [customerId, ids];
          const rowScope = scopeClause(deviceDescriptor, readScope, rowValues);
          const writeTest = entityScopeTestSql(
            deviceDescriptor,
            sessionScope,
            UPDATE_WRITE_ACTIONS,
            rowValues,
          );
          const rows = (
            await client.query(
              `SELECT d.device_id,d.serial_number,d.org_unit_path,d.asset_tag,
                d.annotated_location,d.annotated_user,d.notes,d.removed_at,d.last_entity_sync,
                NOT (${writeTest}) AS outside_write_scope
                FROM cc.devices d
                WHERE d.customer_id=$1 AND d.device_id=ANY($2::text[])${rowScope ? ` AND ${rowScope}` : ''}
                ORDER BY d.device_id`,
              rowValues,
            )
          ).rows;
          return { readScope, known, rows };
        },
      );
    } catch (error) {
      if (error instanceof ForbiddenException) throw error;
      throw new ServiceUnavailableException({
        reason: 'device-store-unavailable',
      });
    }
    const { readScope, known, rows } = read;
    const wholeDomain = scopeCoversDomain(readScope);
    const unknown = ids.filter((id) => !known.has(id));
    if (wholeDomain && unknown.length)
      throw new UnprocessableEntityException({
        reason: 'unknown-device',
        deviceIds: unknown,
      });
    const visibleIds = wholeDomain ? ids : ids.filter((id) => known.has(id));
    const stored = new Set(rows.map((row) => String(row['device_id'])));
    if (visibleIds.some((id) => !stored.has(id)))
      throw new ServiceUnavailableException({
        reason: 'device-store-unavailable',
      });
    const visible = new Set(visibleIds);
    const targets = editPreviewTargets(
      rows,
      input.edits.filter((edit) => visible.has(edit.deviceId)),
    );
    const outsideAccessCount = wholeDomain ? 0 : unknown.length;
    if (targets.length === 0 && outsideAccessCount === 0)
      throw new UnprocessableEntityException({ reason: 'nothing-selected' });
    return this.freeze(session, current, {
      action: 'annotated-location',
      actionVersion: 3,
      deprovisionReason: null,
      changes: null,
      fieldChanges: targets.reduce(
        (count, target) =>
          count +
          target.fields.filter((field) => field.disposition === 'eligible')
            .length,
        0,
      ),
      targets,
      outsideAccessCount,
      digest: manifestDigest(targets),
      correlationId,
    });
  }

  private async load(
    session: SessionResponse,
    previewId: string,
  ): Promise<DevicePreviewSummary> {
    const frozen = await this.previewStore(() =>
      this.previews.summary(previewId),
    );
    if (!frozen || frozen.createdBy !== session.identity.id)
      throw new NotFoundException({ reason: 'preview-not-found' });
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
  ): Promise<DeviceUpdatePreview> {
    const frozen = await this.load(session, previewId);
    this.ensureScope(session, frozen);
    if (Date.parse(frozen.expiresAt) <= Date.now()) this.expired(frozen);
    return projectUpdatePreview(frozen);
  }

  /**
   * The duplicate Asset tag warning of addendum section 6. It names a device that holds the request
   * after the save: an inventory device whose tag this preview leaves alone, or another row of this
   * preview with the same request. A swap of two tags therefore names no device. The warning never
   * blocks. The check stays domain-wide; a holder outside the read scope answers no serial and
   * sets `duplicateOutsideAccess` when every holder is outside (S2 design 3.3 item 8).
   */
  private async duplicates(
    session: SessionResponse,
    frozen: DevicePreviewSummary,
    page: readonly UpdatePageRecord[],
  ): Promise<Map<string, DuplicateAnswer>> {
    const answer = new Map<string, DuplicateAnswer>();
    const wanted = page.filter(
      (row) =>
        row.field === 'annotatedAssetId' &&
        row.disposition === 'eligible' &&
        typeof row.requestedValue === 'string',
    );
    if (wanted.length === 0) return answer;
    const writtenRows = await this.previewStore(() =>
      this.previews.assetTags(frozen.previewId, frozen),
    );
    const written = new Map<string, string>();
    const byRequest = new Map<
      string,
      { deviceId: string; serialNumber: string }[]
    >();
    for (const row of writtenRows) {
      written.set(row.deviceId, row.requestedValue);
      const list = byRequest.get(row.requestedValue) ?? [];
      list.push({ deviceId: row.deviceId, serialNumber: row.serialNumber });
      byRequest.set(row.requestedValue, list);
    }
    const tags = [...new Set(wanted.map((row) => String(row.requestedValue)))];
    const inventory = assetTagHoldersSql(frozen.customerId, tags, session);
    const holders = (
      await this.database.connection.query(inventory.text, inventory.values)
    ).rows;
    for (const row of wanted) {
      const deviceId = row.deviceId;
      const request = String(row.requestedValue);
      // A device that this preview moves to another tag no longer holds the request.
      const remaining = holders.filter(
        (holder) =>
          holder['asset_tag'] === request &&
          String(holder['device_id']) !== deviceId &&
          (written.get(String(holder['device_id'])) ?? request) === request,
      );
      const inside = remaining.find(
        (holder) =>
          holder['in_scope'] === true &&
          typeof holder['serial_number'] === 'string',
      );
      let duplicate: string | null =
        inside === undefined ? null : String(inside['serial_number']);
      if (duplicate === null) {
        duplicate =
          byRequest.get(request)?.find((one) => one.deviceId !== deviceId)
            ?.serialNumber ?? null;
      }
      const outsideAccess =
        duplicate === null &&
        remaining.length > 0 &&
        remaining.every((holder) => holder['in_scope'] !== true);
      answer.set(assetRowKey(deviceId, 'annotatedAssetId'), {
        serialNumber: duplicate,
        outsideAccess,
      });
    }
    return answer;
  }

  async targets(
    session: SessionResponse,
    previewId: string,
    disposition: string | undefined,
    cursor: string | undefined,
    limit: number | undefined,
  ): Promise<{ targets: DeviceUpdateTarget[]; nextCursor: string | null }> {
    const frozen = await this.load(session, previewId);
    this.ensureScope(session, frozen);
    if (Date.parse(frozen.expiresAt) <= Date.now()) this.expired(frozen);
    const page = await this.previewStore(() =>
      this.previews.updatePage(previewId, frozen, {
        disposition,
        cursor,
        limit,
      }),
    );
    const duplicates = await this.duplicates(session, frozen, page.rows);
    return {
      targets: page.rows.map((target) => {
        const duplicate = duplicates.get(
          assetRowKey(target.deviceId, target.field),
        );
        return deviceUpdateTargetSchema.parse(
          previewTargetRow(
            target,
            duplicate?.serialNumber ?? null,
            duplicate?.outsideAccess ?? false,
          ),
        );
      }),
      nextCursor: page.nextCursor,
    };
  }

  /** Run one SECURITY DEFINER function and return its JSON result. */
  private async call<T>(
    client: QueryClient,
    text: string,
    values: unknown[],
  ): Promise<T> {
    const row = (await client.query(text, values)).rows[0];
    if (!row || row['result'] == null)
      throw new Error('The device update function returned no result.');
    return row['result'] as T;
  }

  /** Map one function outcome to the status and code of section 2.4. */
  private functionError(result: Record<string, unknown>): never {
    return deviceWriteFunctionError(result);
  }

  async confirm(
    session: SessionResponse,
    current: DeviceSyncState,
    previewId: string,
    input: DeviceUpdateConfirmRequest,
  ): Promise<{ receipt: DeviceUpdateJobReceipt; existing: boolean }> {
    // The begin check, the planner, and the finish check run in one transaction. The typed phrase
    // of an action runs in the begin check, so this family passes none.
    return this.confirmations.confirm({
      actorId: session.identity.id,
      permissionVersion: session.identity.permissionVersion,
      customerId: current.customerId,
      previewId,
      manifestDigest: input.manifestDigest,
      typedPhrase: null,
      ...(input.schedule === undefined ? {} : { schedule: input.schedule }),
    });
  }
}
