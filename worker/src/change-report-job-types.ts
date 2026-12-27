import {
  AUDIT_REPORT_BEFORE_LABEL,
  JOB_BATCH_INPUT_MAX_BYTES,
  JOB_RESULTS_MAX_BYTES,
  AUDIT_REPORT_DATA_KEYS,
  auditReportItemSchema,
  auditReportRowSchema,
  userAttributeKey,
  type AuditEntityOutcome,
  type AuditReportDataKey,
  type AuditReportFile,
  type AuditReportItem,
  type AuditReportJobType,
  type AuditReportJson,
  type AuditReportRow,
  type AuditReportType,
  type AuditReportValue,
} from '@campus/application-contracts';
import {
  JobFileExistsError,
  JobFileNotFoundError,
  batchResultsPath,
  jobConfigPath,
  reportPath,
  resultsPath,
  type JobFileStore,
  type JobStepName,
} from '@campus/job-files';
import type {
  JobBatchSingleStep,
  JobExternalStep,
  JobItem,
  JobItemValue,
  JobStepArrays,
  JobStepContext,
  JobStepFiles,
  JobTypeDefinition,
} from './job-types';

/**
 * The change-details report job types (audit technical design section 8 and section 11
 * card 13).
 *
 * Two types exist because a job type row holds one entity type: `deviceChangeReport` and
 * `userChangeReport`. Both run `split`, the per-batch `readEntityChanges`, the single
 * `aggregateDataset` step, and `finalize`; neither type sets `entityIndex`, so the frame writes
 * no index row for a report execution. Neither type calls Google or the database: each reads
 * the job files that the write jobs and the report job itself hold.
 */

export const DEVICE_CHANGE_REPORT_TYPE: AuditReportJobType =
  'deviceChangeReport';
export const USER_CHANGE_REPORT_TYPE: AuditReportJobType = 'userChangeReport';

const READ_ENTITY_CHANGES: JobStepName = 'readEntityChanges';
const AGGREGATE_DATASET: JobStepName = 'aggregateDataset';
const REPORT_FILE = 'report.json';

/** The file layout of one source write job type. */
interface SourceLayout {
  /** The jobConfig `data` array key that holds the source job items. */
  readonly dataKey: string;
  /** The result step whose entries hold the item outcome and observed values. */
  readonly resultStep: JobStepName;
}

/** The seven source types of the report table, with the files that each one leaves. */
const SOURCE_LAYOUTS: Readonly<Record<AuditReportType, SourceLayout>> = {
  deviceUpdate: { dataKey: 'devices', resultStep: 'verifyApiData' },
  deviceStatus: { dataKey: 'devices', resultStep: 'verifyApiData' },
  deviceCommand: { dataKey: 'devices', resultStep: 'pollCommands' },
  deviceImportApply: { dataKey: 'devices', resultStep: 'verifyApiData' },
  userAttributeUpdate: { dataKey: 'users', resultStep: 'verifyApiData' },
  userAccountAction: { dataKey: 'users', resultStep: 'verifyApiData' },
  userPasswordReset: { dataKey: 'users', resultStep: 'verifyApiData' },
  userImportApply: { dataKey: 'users', resultStep: 'verifyApiData' },
};

/** One source entry read from a batchResults file or from `results.json`. */
interface SourceEntry {
  readonly outcome: AuditEntityOutcome;
  readonly value: unknown;
}

/** The before and after value maps of one report row. */
interface RowValues {
  readonly before: Record<string, AuditReportValue>;
  readonly after: Record<string, AuditReportValue>;
}

/** The step and handler metadata of one result entry that is not a field value. */
const ENTRY_METADATA: ReadonlySet<string> = new Set([
  'observedAt',
  'partObservedAt',
  'verifiedBy',
  'error',
]);

const UNAVAILABLE: AuditReportValue = { state: 'unavailable' };
const NOT_APPLICABLE: AuditReportValue = { state: 'notApplicable' };

/** One change report job type of the two of audit design section 8. */
export function changeReportJobTypes(): readonly JobTypeDefinition[] {
  const read = new ReadEntityChangesStep();
  const aggregate = new AggregateReportStep();
  return [
    reportDefinition(DEVICE_CHANGE_REPORT_TYPE, read, aggregate),
    reportDefinition(USER_CHANGE_REPORT_TYPE, read, aggregate),
  ];
}

function reportDefinition(
  type: AuditReportJobType,
  read: JobExternalStep,
  aggregate: JobBatchSingleStep,
): JobTypeDefinition {
  const dataKey: AuditReportDataKey = AUDIT_REPORT_DATA_KEYS[type];
  // No `entityIndex` field: a report execution writes no index row (audit design section 2.2).
  return {
    type,
    dataKey,
    itemActions: null,
    steps: [READ_ENTITY_CHANGES],
    resultStep: READ_ENTITY_CHANGES,
    after: [AGGREGATE_DATASET],
    handlers: {
      [READ_ENTITY_CHANGES]: read,
      [AGGREGATE_DATASET]: aggregate,
    },
  };
}

/**
 * `readEntityChanges`: for each frozen index row, read the jobConfig item of `itemKey` in the
 * source job and the entry of `itemKey` in the source result batch (or in `results.json` for a
 * null `batch`), then write one report row. A missing file or entry gives `unavailable` values.
 * A read fault throws, so the frame answers 503 and the Kestra retry repeats the item.
 */
class ReadEntityChangesStep implements JobExternalStep {
  rounds(items: readonly JobItem[]): readonly (readonly JobItem[])[] {
    return items.length === 0 ? [] : [items];
  }

  async sendRound(
    group: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const store = context.store;
    if (store === undefined)
      throw new Error('The job file store is unavailable.');
    const success: JobItem[] = [];
    const failure: JobItem[] = [];
    for (const item of group) {
      const keys = Object.keys(item);
      const key = keys[0];
      if (keys.length !== 1 || key === undefined)
        throw new Error('A change report item holds one row ordinal.');
      const parsed = auditReportItemSchema.safeParse(item[key]);
      if (!parsed.success)
        throw new Error('The change report jobConfig item is invalid.');
      const row = await buildRow(parsed.data, store);
      success.push({ [key]: { ...row } });
    }
    return { success, failure };
  }
}

/** One report row from the frozen index row and the two source files. */
async function buildRow(
  item: AuditReportItem,
  store: JobFileStore,
): Promise<AuditReportRow> {
  const layout = SOURCE_LAYOUTS[item.type];
  const beforeItem = await readJobConfigItem(store, item, layout);
  const entry = await readSourceEntry(store, item, layout);
  const values = valuesOf(item.type, beforeItem, entry);
  return {
    displayId: item.displayId,
    type: item.type,
    actorId: item.actorId,
    time: item.begunAt,
    outcome: item.outcome,
    before: { label: AUDIT_REPORT_BEFORE_LABEL, values: values.before },
    after: values.after,
  };
}

/** The frozen row's source jobConfig item, or undefined when no file or item holds it. */
async function readJobConfigItem(
  store: JobFileStore,
  item: AuditReportItem,
  layout: SourceLayout,
): Promise<unknown> {
  const file = await readJsonOrMissing(
    store,
    jobConfigPath(item.jobId),
    JOB_BATCH_INPUT_MAX_BYTES,
  );
  if (!isRecord(file)) return undefined;
  const data = file['data'];
  if (!isRecord(data)) return undefined;
  const items = data[layout.dataKey];
  if (!Array.isArray(items)) return undefined;
  return findEntry(items, item.itemKey)?.value;
}

/** The frozen row's source result entry, or undefined when no file or entry holds it. */
async function readSourceEntry(
  store: JobFileStore,
  item: AuditReportItem,
  layout: SourceLayout,
): Promise<SourceEntry | undefined> {
  const path =
    item.batch === null
      ? resultsPath(item.jobId, item.executionId)
      : batchResultsPath(
          item.jobId,
          item.executionId,
          layout.resultStep,
          item.batch,
        );
  const file = await readJsonOrMissing(store, path, JOB_RESULTS_MAX_BYTES);
  if (!isRecord(file)) return undefined;
  // The result files hold two arrays. The array `failure` holds each entry without a success, so
  // it also holds a cancelled, unknown, expired, or skipped entry.
  const entries = file[item.outcome === 'succeeded' ? 'success' : 'failure'];
  if (!Array.isArray(entries)) return undefined;
  const found = findEntry(entries, item.itemKey);
  if (found === undefined) return undefined;
  return { outcome: item.outcome, value: found.value };
}

/**
 * Read one job file. A missing file is not a read fault: the caller turns it into `unavailable`
 * values. Any other fault, including a malformed JSON document, propagates to the frame.
 */
async function readJsonOrMissing(
  store: JobFileStore,
  path: string,
  maxBytes: number,
): Promise<unknown> {
  try {
    return await store.readJson(path, maxBytes);
  } catch (error) {
    if (error instanceof JobFileNotFoundError) return undefined;
    throw error;
  }
}

/** The one-key entry of one item list whose key is `itemKey`, or undefined when absent. */
function findEntry(
  items: readonly unknown[],
  itemKey: string,
): { readonly value: unknown } | undefined {
  for (const candidate of items) {
    if (!isRecord(candidate)) continue;
    const keys = Object.keys(candidate);
    if (keys.length === 1 && keys[0] === itemKey)
      return { value: candidate[itemKey] };
  }
  return undefined;
}

/** The before and after value maps of one source type (design section 8 table). */
function valuesOf(
  type: AuditReportType,
  beforeItem: unknown,
  entry: SourceEntry | undefined,
): RowValues {
  switch (type) {
    case 'deviceUpdate':
      return mergedValues(baselineFields(beforeItem), succeededFields(entry));
    case 'deviceStatus':
      return statusValues(beforeItem, entry);
    case 'deviceCommand':
      return commandValues(entry);
    case 'deviceImportApply':
      return importValues(beforeItem, entry);
    case 'userAttributeUpdate':
      return attributeValues(beforeItem, entry);
    case 'userAccountAction':
      return accountValues(beforeItem, entry);
    case 'userPasswordReset':
      return notApplicableValues('password');
    case 'userImportApply':
      return userImportValues(beforeItem, entry);
  }
}

/**
 * The user import change report row: status under `suspended`, the unit under `orgUnitPath`, and
 * each attribute under its `attr:schema.field` key, the field names that the account and attribute
 * jobs use. A success shows the job item values; a Failed or an Unknown user shows no after value.
 */
function userImportValues(
  beforeItem: unknown,
  entry: SourceEntry | undefined,
): RowValues {
  const before: Record<string, AuditReportValue> = {};
  const after: Record<string, AuditReportValue> = {};
  const changes =
    isRecord(beforeItem) && Array.isArray(beforeItem['changes'])
      ? beforeItem['changes']
      : [];
  const applied = entry !== undefined && entry.outcome === 'succeeded';
  for (const change of changes) {
    if (!isRecord(change)) continue;
    if (change['type'] === 'status') {
      before['suspended'] =
        typeof change['currentValue'] === 'string'
          ? present(change['currentValue'] === 'suspended')
          : UNAVAILABLE;
      after['suspended'] =
        applied && typeof change['newValue'] === 'string'
          ? present(change['newValue'] === 'suspended')
          : UNAVAILABLE;
    } else if (change['type'] === 'org-unit') {
      before['orgUnitPath'] =
        typeof change['currentValue'] === 'string'
          ? present(change['currentValue'])
          : UNAVAILABLE;
      after['orgUnitPath'] =
        applied && typeof change['newValue'] === 'string'
          ? present(change['newValue'])
          : UNAVAILABLE;
    } else if (
      change['type'] === 'attribute' &&
      typeof change['attribute'] === 'string'
    ) {
      const key = change['attribute'];
      before[key] = Object.hasOwn(change, 'currentValue')
        ? present(change['currentValue'])
        : UNAVAILABLE;
      after[key] =
        applied && Object.hasOwn(change, 'newValue')
          ? present(change['newValue'])
          : UNAVAILABLE;
    }
  }
  return { before, after };
}

/**
 * The jobConfig baseline of an update or import item: each field's `before` value (a change
 * without a `before` property is unavailable; a null `before` is an actual empty value).
 */
function baselineFields(item: unknown): Record<string, AuditReportValue> {
  const fields: Record<string, AuditReportValue> = {};
  if (!isRecord(item)) return fields;
  for (const [field, change] of Object.entries(item))
    fields[field] =
      isRecord(change) && Object.hasOwn(change, 'before')
        ? present(change['before'])
        : UNAVAILABLE;
  return fields;
}

/** The verified field values of a success entry: every field except the entry metadata. */
function succeededFields(
  entry: SourceEntry | undefined,
): Record<string, AuditReportValue> | undefined {
  if (entry === undefined || entry.outcome !== 'succeeded') return undefined;
  return entryFields(entry.value);
}

function entryFields(value: unknown): Record<string, AuditReportValue> {
  const fields: Record<string, AuditReportValue> = {};
  if (!isRecord(value)) return fields;
  for (const [field, observed] of Object.entries(value))
    if (!ENTRY_METADATA.has(field)) fields[field] = present(observed);
  return fields;
}

/** Join the baseline fields and an observed field map into the two report maps. */
function mergedValues(
  beforeValues: Readonly<Record<string, AuditReportValue>>,
  afterObserved: Readonly<Record<string, AuditReportValue>> | undefined,
): RowValues {
  const before: Record<string, AuditReportValue> = {};
  const after: Record<string, AuditReportValue> = {};
  const keys = Object.keys(beforeValues);
  if (afterObserved !== undefined)
    for (const key of Object.keys(afterObserved))
      if (!keys.includes(key)) keys.push(key);
  for (const key of keys) {
    before[key] = stateAt(beforeValues, key) ?? UNAVAILABLE;
    after[key] = stateAt(afterObserved, key) ?? UNAVAILABLE;
  }
  return { before, after };
}

/** The STS row: the cached `status.before` and the verified status of a success. */
function statusValues(
  beforeItem: unknown,
  entry: SourceEntry | undefined,
): RowValues {
  const baseline = baselineFields(beforeItem);
  const beforeValues: Record<string, AuditReportValue> = {
    status: stateAt(baseline, 'status') ?? UNAVAILABLE,
  };
  const observed = succeededFields(entry);
  const status = stateAt(observed, 'status');
  return mergedValues(
    beforeValues,
    status === undefined ? undefined : { status },
  );
}

/** The CMD row: before is notApplicable, and after is the settled command value. */
function commandValues(entry: SourceEntry | undefined): RowValues {
  const before: Record<string, AuditReportValue> = {
    command: NOT_APPLICABLE,
  };
  if (entry === undefined) return { before, after: { command: UNAVAILABLE } };
  return { before, after: { command: present(entry.value) } };
}

/**
 * The CHG row: before holds each field and `status.before`. After is a success entry, or the
 * `applied` values of a failure. A part without applied values stays unavailable.
 */
function importValues(
  beforeItem: unknown,
  entry: SourceEntry | undefined,
): RowValues {
  const beforeValues = baselineFields(beforeItem);
  let afterObserved: Record<string, AuditReportValue> | undefined;
  if (entry !== undefined) {
    if (entry.outcome === 'succeeded') afterObserved = entryFields(entry.value);
    else if (isRecord(entry.value) && isRecord(entry.value['applied']))
      afterObserved = entryFields(entry.value['applied']);
  }
  return mergedValues(beforeValues, afterObserved);
}

/**
 * The UAT row: before holds each row's `before` value keyed by `attr:schema.field`. After is
 * the field in a present `observed` object; a null or missing `observed` is unavailable, and a
 * field absent from a present `observed` is an actual empty value.
 */
function attributeValues(
  beforeItem: unknown,
  entry: SourceEntry | undefined,
): RowValues {
  const beforeValues: Record<string, AuditReportValue> = {};
  if (isRecord(beforeItem) && Array.isArray(beforeItem['rows'])) {
    for (const row of beforeItem['rows']) {
      if (!isRecord(row)) continue;
      const schemaName = row['schemaName'];
      const fieldName = row['fieldName'];
      if (typeof schemaName !== 'string' || typeof fieldName !== 'string')
        continue;
      let key: string;
      try {
        key = userAttributeKey(schemaName, fieldName);
      } catch {
        continue;
      }
      beforeValues[key] = Object.hasOwn(row, 'before')
        ? present(row['before'])
        : UNAVAILABLE;
    }
  }
  const observed = observedAttributes(entry);
  const keys = Object.keys(beforeValues);
  if (observed !== undefined)
    for (const key of Object.keys(observed))
      if (!keys.includes(key)) keys.push(key);
  const before: Record<string, AuditReportValue> = {};
  const after: Record<string, AuditReportValue> = {};
  for (const key of keys) {
    before[key] = stateAt(beforeValues, key) ?? UNAVAILABLE;
    after[key] =
      observed === undefined
        ? UNAVAILABLE
        : (stateAt(observed, key) ?? present(null));
  }
  return { before, after };
}

/** The `observed` object of a UAT entry, keyed by attribute key; undefined when unavailable. */
function observedAttributes(
  entry: SourceEntry | undefined,
): Record<string, AuditReportValue> | undefined {
  if (entry === undefined || !isRecord(entry.value)) return undefined;
  if (!Object.hasOwn(entry.value, 'observed')) return undefined;
  const observed = entry.value['observed'];
  if (!isRecord(observed)) return undefined;
  const fields: Record<string, AuditReportValue> = {};
  for (const [schemaName, schema] of Object.entries(observed)) {
    if (!isRecord(schema)) continue;
    for (const [fieldName, value] of Object.entries(schema)) {
      let key: string;
      try {
        key = userAttributeKey(schemaName, fieldName);
      } catch {
        continue;
      }
      fields[key] = present(value);
    }
  }
  return fields;
}

/** A present JSON value. Null is an actual empty value, never an unavailable one. */
function present(value: unknown): AuditReportValue {
  return { state: 'value', value: value as AuditReportJson };
}

/**
 * The account row of S4 design section 10. Suspend and Reactivate show `suspended`, and Move shows
 * `orgUnitPath`. Before comes from the job item, and after comes from a success entry. The two
 * actions without a value are notApplicable on both sides.
 */
function accountValues(
  beforeItem: unknown,
  entry: SourceEntry | undefined,
): RowValues {
  const observed = succeededObservation(entry);
  switch (accountActionOf(beforeItem, entry, observed)) {
    case 'suspend':
    case 'reactivate':
      return accountColumns(['suspended'], beforeItem, observed);
    case 'move-org-unit':
      return accountColumns(['orgUnitPath'], beforeItem, observed);
    case 'sign-out':
      return notApplicableValues('signOut');
    case 'require-password-change':
      return notApplicableValues('changePasswordAtNextLogin');
    default:
      // No file names the action, so the row shows each written column that Google answered.
      return accountColumns(
        observed === undefined ? [] : ['suspended', 'orgUnitPath'],
        beforeItem,
        observed,
      );
  }
}

/**
 * The stored action of one account item. The job item names it. Without the job file, a success
 * entry still tells the two actions without a value: Sign out holds no observed state, and Require
 * password change holds `changePasswordAtNextLogin`.
 */
function accountActionOf(
  beforeItem: unknown,
  entry: SourceEntry | undefined,
  observed: Record<string, unknown> | undefined,
): unknown {
  if (isRecord(beforeItem)) return beforeItem['action'];
  if (entry?.outcome !== 'succeeded') return undefined;
  if (observed === undefined) return 'sign-out';
  return Object.hasOwn(observed, 'changePasswordAtNextLogin')
    ? 'require-password-change'
    : undefined;
}

/** The `observed` object of a success entry, or undefined when the entry holds none. */
function succeededObservation(
  entry: SourceEntry | undefined,
): Record<string, unknown> | undefined {
  if (entry?.outcome !== 'succeeded' || !isRecord(entry.value))
    return undefined;
  const observed = entry.value['observed'];
  return isRecord(observed) ? observed : undefined;
}

/** The named columns of an account row. A value that its file does not hold is unavailable. */
function accountColumns(
  columns: readonly string[],
  beforeItem: unknown,
  observed: Record<string, unknown> | undefined,
): RowValues {
  const values: RowValues = { before: {}, after: {} };
  for (const column of columns) {
    values.before[column] =
      isRecord(beforeItem) && Object.hasOwn(beforeItem, 'before')
        ? present(beforeItem['before'])
        : UNAVAILABLE;
    values.after[column] =
      observed !== undefined && Object.hasOwn(observed, column)
        ? present(observed[column])
        : UNAVAILABLE;
  }
  return values;
}

/** One field without a value on either side. The row of the password reset reads no file. */
function notApplicableValues(field: string): RowValues {
  return {
    before: { [field]: NOT_APPLICABLE },
    after: { [field]: NOT_APPLICABLE },
  };
}

/** Read one own map value. An absent key answers undefined. */
function stateAt(
  values: Readonly<Record<string, AuditReportValue>> | undefined,
  key: string,
): AuditReportValue | undefined {
  if (values === undefined || !Object.hasOwn(values, key)) return undefined;
  return values[key];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * One ISO 8601 timestamp split into the exact whole-second epoch instant and the fractional
 * second digits. `Date.parse` drops every fractional digit past milliseconds, while a report
 * row carries the PostgreSQL `begunAt` microseconds.
 */
interface TimestampPosition {
  readonly second: number;
  readonly fraction: string;
}

const TIMESTAMP_PARTS =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

function timestampPosition(time: string): TimestampPosition {
  const match = TIMESTAMP_PARTS.exec(time);
  if (match === null)
    throw new Error(`A change report row holds an invalid time: ${time}`);
  const second = Date.parse(`${match[1]}${match[3]}`);
  if (Number.isNaN(second))
    throw new Error(`A change report row holds an invalid time: ${time}`);
  return { second, fraction: (match[2] ?? '').replace(/0+$/, '') };
}

/** Order two positions oldest first without dropping fractional second precision. */
function compareTimestamps(
  left: TimestampPosition,
  right: TimestampPosition,
): number {
  if (left.second !== right.second) return left.second < right.second ? -1 : 1;
  const width = Math.max(left.fraction.length, right.fraction.length);
  const leftFraction = left.fraction.padEnd(width, '0');
  const rightFraction = right.fraction.padEnd(width, '0');
  if (leftFraction === rightFraction) return 0;
  return leftFraction < rightFraction ? -1 : 1;
}

/**
 * `aggregateDataset`: joins the batch results of `readEntityChanges` into
 * `{jobId}/{executionId}/report.json`, newest row first. The file is write-once; a retry after
 * `JobFileExistsError` keeps the first file and answers success.
 */
class AggregateReportStep implements JobBatchSingleStep {
  async run(
    context: JobStepContext,
    files: JobStepFiles,
  ): Promise<JobStepArrays> {
    const rows: AuditReportRow[] = [];
    const batches = files.batches(READ_ENTITY_CHANGES);
    for (let batch = 0; batch < batches; batch += 1) {
      const result = await files.result(READ_ENTITY_CHANGES, batch);
      if (result === null)
        throw new Error('A change report batch result file is missing.');
      for (const entry of result.success) {
        const keys = Object.keys(entry);
        const key = keys[0];
        if (keys.length !== 1 || key === undefined)
          throw new Error('A change report batch entry holds one row ordinal.');
        const parsed = auditReportRowSchema.safeParse(entry[key]);
        if (!parsed.success) throw new Error('A change report row is invalid.');
        rows.push(parsed.data);
      }
    }
    const ordered = rows.map((row) => ({
      row,
      position: timestampPosition(row.time),
    }));
    ordered.sort((left, right) =>
      compareTimestamps(right.position, left.position),
    );
    const report: AuditReportFile = {
      rows: ordered.map((entry) => entry.row),
    };
    const text = `${JSON.stringify(report)}\n`;
    try {
      await files.store.writeJson(
        reportPath(context.jobId, context.executionId),
        report,
        JOB_RESULTS_MAX_BYTES,
      );
    } catch (error) {
      if (!(error instanceof JobFileExistsError)) throw error;
    }
    const facts: JobItemValue = {
      rows: report.rows.length,
      sizeBytes: Buffer.byteLength(text, 'utf8'),
    };
    return {
      success: [{ [REPORT_FILE]: facts }],
      failure: [],
    };
  }
}
