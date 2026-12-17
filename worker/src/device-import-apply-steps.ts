import {
  boundedResultText,
  type DeviceStatusAction,
} from '@campus/application-contracts';
import {
  DeviceCacheStep,
  DeviceStatusStep,
  DeviceUpdateStep,
  DeviceVerifyStep,
  READ_BACK_WAIT_MS,
  deviceIdOf,
  failureCode,
  groupItems,
  roundSize,
  sleepFor,
  type DeviceJobDependencies,
} from './device-job-types';
import type {
  JobCacheStep,
  JobExternalStep,
  JobItem,
  JobItemValue,
  JobStepArrays,
  JobStepContext,
  JobTypeDefinition,
  JobVerifyStep,
} from './job-types';

/**
 * The import apply job type of the job execution design (sections 4.6, 5.3, 5.5, 5.6, 6.2, 7.2 row
 * `deviceImportApply`, 8, 8.1, and slice 9c).
 *
 * The type runs the steps of `deviceUpdate`: `updateApiData`, `verifyApiData`, and
 * `updateEntityCache`. Each step is single purpose (owner decision E): only `updateEntityCache`
 * writes the EntityCache, and `updateApiData` and `verifyApiData` make their Google calls only.
 *
 * The jobConfig data holds one item per device in source row order. An item carries field parts,
 * a `status` part, or both (Ruling 3):
 *
 *   { "<deviceId>": {
 *       "<field>": { "before": "<cache value>", "requested": "<value or null>" },
 *       "status": { "before": "<cached status>", "action": "disable|reenable|deprovision",
 *                   "reason": "<deprovision reason or null>" } } }
 *
 * The `updateApiData` step sends the field parts through the shared `deviceUpdate` handler first,
 * then the status parts through the shared `deviceStatus` handler, one call per action and reason
 * (Ruling 5). It answers one entry per device, as a success or merged failure entry (Ruling 6).
 * The `verifyApiData` step reads back only the parts whose code is `unknown`, waits once per
 * batch, and merges the answers again. The `updateEntityCache` step applies the success entries
 * and the `applied` values of the failure entries through the shared cache handler (Ruling 7).
 */

/** The type key of the import apply job (design 7.2). */
export const DEVICE_IMPORT_APPLY_TYPE = 'deviceImportApply';

/** The edit action of a `deviceUpdate` job (device-write-confirm.ts updateActions). */
const UPDATE_ACTION = 'annotated-location';

/** The fixed order of the status calls of one round (Ruling 5). */
const STATUS_ORDER: readonly DeviceStatusAction[] = [
  'disable',
  'reenable',
  'deprovision',
];

/** The applied values of one part, or the failure code of the part. */
interface PartResult {
  ok: boolean;
  /** `succeeded` or the failure code of the part. */
  code: string;
  /** The applied field values, or the status value, of a succeeded part. */
  values: Record<string, string | null>;
  /** The observation time of the applied values. */
  observedAt: string | null;
  googleStatus: number | null;
  googleReason: string | null;
}

/** The parts of one device item, as far as the step has settled them. */
interface MergedParts {
  fields?: PartResult;
  status?: PartResult;
}

/** True when the entry value is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The value of one entry by its entity ID, or a programming fault when the entry is empty. */
function entryValue(entry: JobItem): { deviceId: string; value: JobItemValue } {
  const deviceId = deviceIdOf(entry);
  const value = entry[deviceId];
  if (value === undefined || !isRecord(value))
    throw new Error('The import apply result entry holds no value.');
  return { deviceId, value };
}

/** The applied values of one success part, by the kind of the part. */
function partValues(
  kind: 'fields' | 'status',
  value: JobItemValue,
): Record<string, string | null> {
  if (kind === 'status')
    return {
      status: typeof value['status'] === 'string' ? value['status'] : null,
    };
  const values: Record<string, string | null> = {};
  for (const [field, observed] of Object.entries(value)) {
    if (field === 'observedAt' || field === 'verifiedBy' || field === 'error')
      continue;
    values[field] = typeof observed === 'string' ? observed : null;
  }
  return values;
}

/** One part of a shared step answer, which is a success entry or a failure entry. */
function partFromEntry(entry: JobItem, kind: 'fields' | 'status'): PartResult {
  const { value } = entryValue(entry);
  const code = failureCode(entry);
  if (code === null) {
    const observedAt = value['observedAt'];
    if (typeof observedAt !== 'string')
      throw new Error(
        'The import apply success entry holds no observation time.',
      );
    return {
      ok: true,
      code: 'succeeded',
      values: partValues(kind, value),
      observedAt,
      googleStatus: null,
      googleReason: null,
    };
  }
  return {
    ok: false,
    code: boundedResultText(code),
    values: {},
    observedAt:
      typeof value['observedAt'] === 'string' ? value['observedAt'] : null,
    googleStatus:
      typeof value['googleStatus'] === 'number' ? value['googleStatus'] : null,
    googleReason:
      typeof value['googleReason'] === 'string' ? value['googleReason'] : null,
  };
}

/** Map every entry of a shared step answer by entity ID. */
function collectAnswers(
  answer: JobStepArrays,
  target: Map<string, JobItem>,
): void {
  for (const entry of [...answer.success, ...answer.failure]) {
    const deviceId = deviceIdOf(entry);
    if (target.has(deviceId))
      throw new Error('The import apply part answered one item twice.');
    target.set(deviceId, entry);
  }
}

/** One merged entry of one device item (Ruling 6). */
function mergedEntry(
  deviceId: string,
  parts: MergedParts,
): { success: JobItem | null; failure: JobItem | null } {
  const present = (['fields', 'status'] as const).filter(
    (kind) => parts[kind] !== undefined,
  );
  if (present.length === 0)
    throw new Error('The import apply item holds no change.');
  if (present.every((kind) => parts[kind]?.ok === true)) {
    const values: Record<string, string | null> = {};
    let latest: string | null = null;
    for (const kind of present) {
      const part = parts[kind] as PartResult;
      Object.assign(values, part.values);
      if (part.observedAt === null)
        throw new Error(
          'The import apply success part holds no observation time.',
        );
      if (latest === null || Date.parse(part.observedAt) > Date.parse(latest))
        latest = part.observedAt;
    }
    return {
      success: { [deviceId]: { ...values, observedAt: latest as string } },
      failure: null,
    };
  }
  const failed = present.filter((kind) => parts[kind]?.ok !== true);
  const first = parts[failed[0] as 'fields' | 'status'] as PartResult;
  const succeeded = present
    .filter((kind) => parts[kind]?.ok === true)
    .map((kind) => parts[kind] as PartResult);
  const codes: Record<string, string> = {};
  for (const kind of present)
    codes[kind] =
      parts[kind]?.ok === true ? 'succeeded' : (parts[kind] as PartResult).code;
  const value: Record<string, unknown> = {
    error: boundedResultText(first.code),
    googleStatus: first.googleStatus,
    googleReason:
      first.googleReason === null
        ? null
        : boundedResultText(first.googleReason),
    parts: codes,
  };
  if (succeeded.length > 0) {
    const applied: Record<string, string | null> = {};
    let latest: string | null = null;
    for (const part of succeeded) {
      Object.assign(applied, part.values);
      if (part.observedAt === null)
        throw new Error(
          'The import apply success part holds no observation time.',
        );
      if (latest === null || Date.parse(part.observedAt) > Date.parse(latest))
        latest = part.observedAt;
    }
    value['applied'] = applied;
    value['observedAt'] = latest;
  }
  return { success: null, failure: { [deviceId]: value as JobItemValue } };
}

/** The parts of one stored failure entry, before verification settles its unknowns. */
function storedParts(value: JobItemValue): MergedParts {
  const coded = value['parts'];
  if (!isRecord(coded))
    throw new Error('The import apply failure entry holds no part codes.');
  const applied = isRecord(value['applied']) ? value['applied'] : {};
  const observedAt =
    typeof value['observedAt'] === 'string' ? value['observedAt'] : null;
  const firstFailed =
    (['fields', 'status'] as const).find(
      (kind) => typeof coded[kind] === 'string' && coded[kind] !== 'succeeded',
    ) ?? null;
  const googleStatus =
    firstFailed !== null && typeof value['googleStatus'] === 'number'
      ? value['googleStatus']
      : null;
  const googleReason =
    firstFailed !== null && typeof value['googleReason'] === 'string'
      ? value['googleReason']
      : null;
  const parts: MergedParts = {};
  for (const kind of ['fields', 'status'] as const) {
    const code = coded[kind];
    if (typeof code !== 'string') continue;
    if (code === 'succeeded') {
      const values: Record<string, string | null> = {};
      if (kind === 'fields') {
        for (const [field, entry] of Object.entries(applied)) {
          if (field === 'status') continue;
          values[field] = typeof entry === 'string' ? entry : null;
        }
      } else if (Object.hasOwn(applied, 'status')) {
        values['status'] =
          typeof applied['status'] === 'string' ? applied['status'] : null;
      }
      parts[kind] = {
        ok: true,
        code,
        values,
        observedAt,
        googleStatus: null,
        googleReason: null,
      };
    } else {
      parts[kind] = {
        ok: false,
        code,
        values: {},
        observedAt: null,
        googleStatus: kind === firstFailed ? googleStatus : null,
        googleReason: kind === firstFailed ? googleReason : null,
      };
    }
  }
  return parts;
}

/** The field part of one item, or null when the item holds no field change. */
function projectFields(item: JobItem): JobItem | null {
  const { deviceId, value } = entryValue(item);
  const fields: Record<string, unknown> = {};
  for (const [field, change] of Object.entries(value)) {
    if (field === 'status') continue;
    if (!isRecord(change))
      throw new Error(
        'The import apply field entry holds no before and requested value.',
      );
    fields[field] = change;
  }
  return Object.keys(fields).length === 0
    ? null
    : { [deviceId]: fields as JobItemValue };
}

/** The status part of one item, or null when the item holds no status change. */
function statusSpecOf(item: JobItem): {
  action: DeviceStatusAction;
  reason: string | null;
} | null {
  const { value } = entryValue(item);
  if (value['status'] === undefined) return null;
  if (!isRecord(value['status']))
    throw new Error('The import apply status entry holds no status value.');
  const status = value['status'];
  const action = String(status['action'] ?? '');
  if (action !== 'disable' && action !== 'reenable' && action !== 'deprovision')
    throw new Error('The import apply status action is invalid.');
  const reason = status['reason'];
  if (action === 'deprovision') {
    if (typeof reason !== 'string' || reason.length === 0)
      throw new Error('The import apply deprovision holds no reason.');
    return { action, reason };
  }
  return { action, reason: null };
}

/** The status-only projection that the shared status handler and verify step read. */
function projectStatus(item: JobItem): JobItem {
  const { deviceId, value } = entryValue(item);
  if (!isRecord(value['status']))
    throw new Error('The import apply status entry holds no status value.');
  return {
    [deviceId]: {
      status: { before: value['status']['before'] ?? null },
    } as JobItemValue,
  };
}

/** `updateApiData` of the import apply type: field parts first, then status parts (Ruling 5). */
class ImportApplyUpdateStep implements JobExternalStep {
  private readonly update: DeviceUpdateStep;
  private readonly status: DeviceStatusStep;

  constructor(dependencies: DeviceJobDependencies) {
    this.update = new DeviceUpdateStep(dependencies);
    this.status = new DeviceStatusStep(dependencies);
  }

  rounds(
    items: readonly JobItem[],
    options: Readonly<Record<string, unknown>>,
  ): readonly (readonly JobItem[])[] {
    return groupItems(items, roundSize(options));
  }

  async sendRound(
    group: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const deviceIds: string[] = [];
    const fieldItems: JobItem[] = [];
    const fieldIds = new Set<string>();
    const statusOf = new Map<
      string,
      { action: DeviceStatusAction; reason: string | null }
    >();
    const statusCalls = new Map<
      string,
      { action: DeviceStatusAction; reason: string | null; items: JobItem[] }
    >();
    for (const item of group) {
      const deviceId = deviceIdOf(item);
      deviceIds.push(deviceId);
      const value = item[deviceId];
      if (!isRecord(value))
        throw new Error('The import apply item holds no change.');
      const projected = projectFields(item);
      if (projected !== null) {
        fieldItems.push(projected);
        fieldIds.add(deviceId);
      }
      const spec = statusSpecOf(item);
      if (spec !== null) {
        statusOf.set(deviceId, spec);
        const key = `${spec.action}\u0000${spec.reason ?? ''}`;
        const call = statusCalls.get(key) ?? {
          action: spec.action,
          reason: spec.reason,
          items: [],
        };
        call.items.push(projectStatus(item));
        statusCalls.set(key, call);
      }
      if (!fieldIds.has(deviceId) && spec === null)
        throw new Error('The import apply item holds no change.');
    }
    // The field call completes before the first status call starts (guard G1).
    const fieldAnswers = new Map<string, JobItem>();
    if (fieldItems.length > 0) {
      const answer = await this.update.sendRound(fieldItems, {
        ...context,
        options: { ...context.options, action: UPDATE_ACTION },
      });
      collectAnswers(answer, fieldAnswers);
    }
    // One status call per action and reason, in the fixed action order (guard G3).
    const statusAnswers = new Map<string, JobItem>();
    for (const action of STATUS_ORDER) {
      for (const call of statusCalls.values()) {
        if (call.action !== action) continue;
        const answer = await this.status.sendRound(call.items, {
          ...context,
          options: {
            ...context.options,
            action: call.action,
            deprovisionReason: call.reason,
          },
        });
        collectAnswers(answer, statusAnswers);
      }
    }
    const arrays: JobStepArrays = { success: [], failure: [] };
    for (const deviceId of deviceIds) {
      const parts: MergedParts = {};
      if (fieldIds.has(deviceId)) {
        const entry = fieldAnswers.get(deviceId);
        if (entry === undefined)
          throw new Error(
            'The import apply field part answered no entry for its item.',
          );
        parts.fields = partFromEntry(entry, 'fields');
      }
      if (statusOf.has(deviceId)) {
        const entry = statusAnswers.get(deviceId);
        if (entry === undefined)
          throw new Error(
            'The import apply status part answered no entry for its item.',
          );
        parts.status = partFromEntry(entry, 'status');
      }
      const merged = mergedEntry(deviceId, parts);
      if (merged.success !== null) arrays.success.push(merged.success);
      if (merged.failure !== null) arrays.failure.push(merged.failure);
    }
    return arrays;
  }
}

/** `verifyApiData`: read back only the `unknown` parts, after one wait per batch (guard G4). */
class ImportApplyVerifyStep implements JobVerifyStep {
  readonly input = 'updateApiData';
  private readonly dependencies: DeviceJobDependencies;
  private readonly fieldVerify: DeviceVerifyStep;
  private readonly statusVerify: DeviceVerifyStep;

  constructor(dependencies: DeviceJobDependencies) {
    this.dependencies = dependencies;
    // Each delegated verify step waits at once; this handler owns the single batch wait.
    const atOnce: DeviceJobDependencies = {
      ...dependencies,
      sleep: async () => true,
    };
    this.fieldVerify = new DeviceVerifyStep(atOnce, 'device-update');
    this.statusVerify = new DeviceVerifyStep(atOnce, 'device-status');
  }

  async verify(
    input: JobStepArrays,
    data: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const items = new Map(data.map((item) => [deviceIdOf(item), item]));
    const unknown: { deviceId: string; value: JobItemValue }[] = [];
    for (const entry of input.failure) {
      const { deviceId, value } = entryValue(entry);
      if (!isRecord(value['parts']))
        throw new Error('The import apply failure entry holds no part codes.');
      const parts = value['parts'];
      if (parts['fields'] === 'unknown' || parts['status'] === 'unknown')
        unknown.push({ deviceId, value });
    }
    // No unknown part: no wait and no Google call. The output equals the input.
    if (unknown.length === 0) return input;
    const sleep = this.dependencies.sleep ?? sleepFor;
    const waited = await sleep(READ_BACK_WAIT_MS, context.signal);
    if (!waited) throw new Error('The job step read-back was aborted.');
    const fieldRead = new Map<string, PartResult>();
    const statusRead = new Map<string, PartResult>();
    const fieldIds: string[] = [];
    const fieldData: JobItem[] = [];
    for (const { deviceId, value } of unknown) {
      if ((value['parts'] as Record<string, unknown>)['fields'] !== 'unknown')
        continue;
      const item = items.get(deviceId);
      const projected = item === undefined ? null : projectFields(item);
      if (projected === null) continue;
      fieldIds.push(deviceId);
      fieldData.push(projected);
    }
    if (fieldIds.length > 0) {
      const answer = await this.fieldVerify.verify(
        {
          success: [],
          failure: fieldIds.map((deviceId) => ({
            [deviceId]: { error: 'unknown' },
          })),
        },
        fieldData,
        { ...context, options: { ...context.options, action: UPDATE_ACTION } },
      );
      collectParts(answer, fieldRead, 'fields');
    }
    for (const action of STATUS_ORDER) {
      const groups = new Map<
        string,
        { reason: string | null; ids: string[]; data: JobItem[] }
      >();
      for (const { deviceId, value } of unknown) {
        if ((value['parts'] as Record<string, unknown>)['status'] !== 'unknown')
          continue;
        const item = items.get(deviceId);
        const spec = item === undefined ? null : statusSpecOf(item);
        if (spec === null || spec.action !== action) continue;
        const key = spec.reason ?? '';
        const group = groups.get(key) ?? {
          reason: spec.reason,
          ids: [],
          data: [],
        };
        group.ids.push(deviceId);
        group.data.push(projectStatus(item as JobItem));
        groups.set(key, group);
      }
      for (const group of groups.values()) {
        const answer = await this.statusVerify.verify(
          {
            success: [],
            failure: group.ids.map((deviceId) => ({
              [deviceId]: { error: 'unknown' },
            })),
          },
          group.data,
          {
            ...context,
            options: {
              ...context.options,
              action,
              deprovisionReason: group.reason,
            },
          },
        );
        collectParts(answer, statusRead, 'status');
      }
    }
    const success: JobItem[] = [...input.success];
    const failure: JobItem[] = [];
    for (const entry of input.failure) {
      const { deviceId, value } = entryValue(entry);
      const parts = storedParts(value);
      const rebuilt: MergedParts = {};
      if (parts.fields !== undefined)
        rebuilt.fields =
          parts.fields.code === 'unknown'
            ? (fieldRead.get(deviceId) ?? parts.fields)
            : parts.fields;
      if (parts.status !== undefined)
        rebuilt.status =
          parts.status.code === 'unknown'
            ? (statusRead.get(deviceId) ?? parts.status)
            : parts.status;
      const merged = mergedEntry(deviceId, rebuilt);
      if (merged.success !== null) success.push(merged.success);
      if (merged.failure !== null) failure.push(merged.failure);
    }
    return { success, failure };
  }
}

/** Map the entries of one verify answer into part results of one kind. */
function collectParts(
  answer: JobStepArrays,
  target: Map<string, PartResult>,
  kind: 'fields' | 'status',
): void {
  for (const entry of [...answer.success, ...answer.failure]) {
    const deviceId = deviceIdOf(entry);
    if (target.has(deviceId))
      throw new Error('The import apply read-back answered one item twice.');
    target.set(deviceId, partFromEntry(entry, kind));
  }
}

/** `updateEntityCache`: apply verified successes and the `applied` values of failures (Ruling 7). */
class ImportApplyCacheStep implements JobCacheStep {
  readonly input = 'verifyApiData';
  private readonly cache: DeviceCacheStep;

  constructor(dependencies: DeviceJobDependencies) {
    this.cache = new DeviceCacheStep(dependencies);
  }

  async apply(
    success: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const verified = await context.result('verifyApiData');
    const applied: JobItem[] = [];
    for (const entry of verified?.failure ?? []) {
      const { deviceId, value } = entryValue(entry);
      const values = value['applied'];
      if (values === undefined) continue;
      if (!isRecord(values))
        throw new Error(
          'The import apply failure entry holds malformed applied values.',
        );
      const observedAt = value['observedAt'];
      if (typeof observedAt !== 'string')
        throw new Error(
          'The import apply failure entry holds applied values without an observation time.',
        );
      const item: Record<string, unknown> = { ...values, observedAt };
      applied.push({ [deviceId]: item as JobItemValue });
    }
    const combined = [...success, ...applied];
    if (combined.length === 0) return { success: [], failure: [] };
    // One shared cache call applies the verified successes and the applied values of the
    // failures. The frame adds the verify failure entries back to the failure array, so this
    // step answers only the verified success entries in `success`.
    await this.cache.apply(combined, context);
    return { success: [...success], failure: [] };
  }
}

/** The import apply type of the production frame. */
export function importApplyJobType(
  dependencies: DeviceJobDependencies,
): JobTypeDefinition {
  return {
    type: DEVICE_IMPORT_APPLY_TYPE,
    dataKey: 'devices',
    steps: ['updateApiData', 'verifyApiData', 'updateEntityCache'],
    resultStep: 'verifyApiData',
    recordedOutcomeStep: 'updateApiData',
    handlers: {
      updateApiData: new ImportApplyUpdateStep(dependencies),
      verifyApiData: new ImportApplyVerifyStep(dependencies),
      updateEntityCache: new ImportApplyCacheStep(dependencies),
    },
  };
}
