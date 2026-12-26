import * as z from 'zod';
import {
  DEVICE_ACTION_PERMISSIONS,
  DEVICE_EDIT_TEMPLATE_COLUMNS,
  DEVICE_IMPORT_NOT_RUN_TEXTS,
  DEVICE_IMPORT_REJECTION_TEXTS,
  DEVICE_IMPORT_ROW_LIMIT,
  CsvError,
  createCsvReader,
  createCsvWriter,
  deviceEditCanonicalFieldValue,
  deviceEditCanonicalStatusCell,
  deviceEditChecksumIsWellFormed,
  deviceEditFieldCellIntent,
  deviceEditFieldChange,
  deviceEditRowChecksum,
  deviceEditStatusCellIntent,
  deviceEditUnescapeCell,
  deviceImportDuplicateTagWarning,
  deviceImportExportOnlyStatusWarning,
  deviceImportPermissionRejectionText,
  deviceImportRefusalText,
  deviceImportUnitRejectionText,
  freshnessCutoff,
  matchDeviceEditHeaders,
  type CsvRecord,
  type DeviceEditColumnKey,
  type DeviceImportMode,
  type DeviceImportNotRunReason,
  type DeviceImportRefusal,
  type DeviceOrgUnitTreeEntry,
  type DeviceStatusAction,
  type DeviceUpdateField,
} from '@campus/application-contracts';
import {
  GOOGLE_DRIVE_SOURCE_BYTES,
  GoogleConnectionError,
  GoogleDriveError,
  type DelegatedCredential,
  type DeviceState,
} from '@campus/google-connection';
import { batchPath, uploadPath, type JobFileStore } from '@campus/job-files';
import type {
  JobCacheStep,
  JobExternalStep,
  JobItem,
  JobItemValue,
  JobOutputsContext,
  JobBatchSingleStep,
  JobStepArrays,
  JobStepContext,
  JobStepFiles,
  JobTypeDefinition,
} from './job-types';
import {
  deviceCache,
  deviceStatesFetch,
  type SyncJobDependencies,
} from './sync-job-types';

/**
 * The import validation job type of the job execution design (sections 2.3 A, B, D, E, 5.1 to 5.6,
 * 6.2, 6.5, 7.1, 7.2 row `deviceImportValidate`, 8, 10, and slice 9b).
 *
 * Every step has one purpose (owner decision E):
 *   readSource        parse the uploaded file or the Drive source, check the header and the cells,
 *                     mark the unchanged rows, reject by cell and duplicate, write `upload.csv`.
 *   selectStale       mark each candidate device stale or fresh from the EntityCache, no Google.
 *   fetchFromApi      read the stale devices only (slice 7a `deviceFetch`).
 *   updateEntityCache write the fresh devices (slice 7a `deviceCache`).
 *   validateRows      compare each candidate row with the now-fresh cache, no Google.
 *
 * The rows live in the job files: `upload.csv`, the `readSource` answer, the `validateRows` batch
 * files, and `results.json` (owner rules of design section 1). No table holds a row.
 */

/** The type key of the import validation job (design 7.2). */
export const DEVICE_IMPORT_TYPE = 'deviceImportValidate';
/** The one name of the uploaded source in the store and in the `readSource` answer. */
export const IMPORT_FILE_NAME = 'upload.csv';
/** The step that parses the source (single, before split). */
const READ_SOURCE = 'readSource';
/** The step that marks each candidate stale or fresh (batched, no Google). */
const SELECT_STALE = 'selectStale';
/** The step that writes the fresh devices to the EntityCache (batched). */
const UPDATE_CACHE = 'updateEntityCache';
/** The step that compares each row with the fresh cache (batched, no Google). */
const VALIDATE_ROWS = 'validateRows';
/** The rows and the devices of one read (design section 6). */
export const DEVICE_IMPORT_BATCH_SIZE = 1_000;

const columnIndex = (key: DeviceEditColumnKey) =>
  DEVICE_EDIT_TEMPLATE_COLUMNS.findIndex((column) => column.key === key);
const DEVICE_ID_COLUMN = columnIndex('deviceId');
const STATUS_COLUMN = columnIndex('status');
const ORG_UNIT_COLUMN = columnIndex('orgUnitPath');
const CHECKSUM_COLUMN = columnIndex('checksum');
const ASSET_TAG_COLUMN = columnIndex('annotatedAssetId');

/** The five editable field columns, in template order. */
const FIELD_COLUMNS: readonly {
  field: DeviceUpdateField;
  column: number;
  header: string;
}[] = DEVICE_EDIT_TEMPLATE_COLUMNS.flatMap((column, index) =>
  column.field === undefined
    ? []
    : [{ field: column.field, column: index, header: column.header }],
);

/** Device IDs travel into Google request paths. Only plain identifiers enter a job. */
const PLAIN_DEVICE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The asset actions that one import row asks for, decided by its cells before any compare. */
function rowScopeActions(cells: readonly string[]): string[] {
  const actions = new Set<string>(['devices:bulk-actions']);
  for (const column of FIELD_COLUMNS) {
    const cell = deviceEditUnescapeCell(cells[column.column] ?? '');
    if (deviceEditFieldCellIntent(cell).intent !== 'keep')
      actions.add('devices:write');
  }
  const statusCell = deviceEditUnescapeCell(cells[STATUS_COLUMN] ?? '');
  const statusIntent = deviceEditStatusCellIntent(statusCell);
  if (statusIntent.ok && statusIntent.intent.intent !== 'none')
    actions.add(DEVICE_ACTION_PERMISSIONS[statusIntent.intent.intent]);
  return [...actions];
}

/** The move destination of one import row: the assigned Organization unit cell, when it assigns. */
function rowScopeDestination(cells: readonly string[]): string | undefined {
  const cell = deviceEditUnescapeCell(cells[ORG_UNIT_COLUMN] ?? '');
  const intent = deviceEditFieldCellIntent(cell);
  return intent.intent === 'assign' ? intent.value : undefined;
}

/** The status that each status action asks Google for (design section 6, step 16). */
const STATUS_RESULT: Readonly<Record<DeviceStatusAction, string>> =
  Object.freeze({
    disable: 'DISABLED',
    reenable: 'ACTIVE',
    deprovision: 'DEPROVISIONED',
  });

const columnHeader = (key: DeviceEditColumnKey): string =>
  DEVICE_EDIT_TEMPLATE_COLUMNS.find((column) => column.key === key)?.header ??
  key;
const STATUS_HEADER = columnHeader('status');
const DEVICE_ID_HEADER = columnHeader('deviceId');
const UNIT_HEADER = columnHeader('orgUnitPath');

/** One Sheet tab and its rows, as the Drive read consumes them. */
export interface ImportDriveTab {
  readonly title: string;
  rows(): AsyncIterable<string[]>;
}

/** The Drive calls of one import. A Sheet reads one tab by its ID; a CSV streams its bytes. */
export interface ImportDriveClient {
  readTab(fileId: string, tabId: number): Promise<ImportDriveTab>;
  stream(fileId: string): AsyncIterable<Uint8Array>;
}

/** Mint the Drive client of one import for the person of the job. */
export type ImportDriveFactory = (
  credential: DelegatedCredential,
  subject: string,
  signal: AbortSignal,
) => Promise<ImportDriveClient>;

/** The OrgUnit tree read that the unit check keeps (design section 6, step 13). */
export interface ImportOrgUnitReader {
  readOrgUnitTree(
    credential: DelegatedCredential,
    customerId: string,
    signal: AbortSignal,
  ): Promise<DeviceOrgUnitTreeEntry[]>;
}

/** The credential decoder of a step. */
export interface ImportCipher {
  open(
    envelope: unknown,
    context: { recordId: string; customerId: string; generation: number },
  ): DelegatedCredential;
}

/** The reader of the import type: the sync reader plus per-device states (review ruling R6). */
export type ImportJobReader = SyncJobDependencies['reader'] & {
  deviceStates(
    credential: DelegatedCredential,
    customerId: string,
    deviceIds: readonly string[],
    signal: AbortSignal,
  ): Promise<DeviceState[]>;
};

/** The dependencies of the import type. Tests pass doubles; no production source imports one. */
export interface ImportJobDependencies
  extends Omit<SyncJobDependencies, 'reader'> {
  readonly reader: ImportJobReader;
  readonly cipher: ImportCipher;
  readonly orgUnits: ImportOrgUnitReader;
  /** The Drive client of a Drive source. A test supplies the real client over a fake transport. */
  readonly drive?: ImportDriveFactory;
  /** The clock of the freshness cut-off. A test pins it. */
  readonly now?: () => Date;
  /** The cap of one uploaded or Drive source (owner answer 1). A test lowers it. */
  readonly maxBytes?: number;
}

/** One reason of a rejected row, with the text that the report shows. */
export interface RejectionReason {
  /** The code of the reason. The device rules set none. */
  code?: string;
  column: string | null;
  submittedValue: string | null;
  reason: string;
}

/** The accepted source domain bounds the streamed intermediate record file (review R10). */
export const SOURCE_RECORDS_MAX_BYTES = 256 * 1024 ** 3;

/** One row of the file, in template order. */
interface FileRow {
  sourceRow: number;
  cells: string[];
}

/** What one pass over the source reads: the header first, and then each data row. */
type SourceItem =
  | { header: true; warnings: readonly string[] }
  | { header: false; row: FileRow };

/**
 * The streamed records of one parsed source (review R10). For a type other than devices, `deviceId`
 * holds the row ID of that type and `deviceIdCell` holds the cell of that ID.
 */
export type SourceRecord =
  | {
      k: 'warning';
      row: number | null;
      deviceId: string | null;
      warning: string;
    }
  | {
      k: 'rejected';
      row: number;
      deviceIdCell: string;
      reasons: RejectionReason[];
      identity?: Readonly<Record<string, string>>;
    }
  | { k: 'candidate'; deviceId: string; row: number; cells: string[] };

/** The source facts of one job, from jobConfig `options.source`. */
interface ImportSource {
  type: 'csv' | 'drive-sheet' | 'drive-csv';
  path: string | null;
  name: string;
  sizeBytes: number | null;
  fileId: string | null;
  tabId: number | null;
  tabTitle: string | null;
  driveSubject: string | null;
}

/** The parsed facts of one file: the `readSource` answer. The rows live in the record file. */
interface SourceEntry {
  rows: number;
  unchanged: number;
  candidates: number;
  rejected: number;
  rejectedReasons: number;
  warnings: number;
  records: string;
}

/** The records of one parsed source, streamed from its JSON array file. */
export async function* readSourceRecords(
  store: Pick<JobFileStore, 'openRead'>,
  path: string,
): AsyncGenerator<SourceRecord> {
  const stream = await store.openRead(path);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  const parseLine = (line: string): SourceRecord | null => {
    const text = line.trim();
    if (text === '' || text === '[' || text === ']') return null;
    const value = JSON.parse(
      text.startsWith(',') ? text.slice(1) : text,
    ) as SourceRecord;
    return value;
  };
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const record = parseLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      if (record !== null) yield record;
      index = buffer.indexOf('\n');
    }
  }
  buffer += decoder.decode();
  for (const line of buffer.split('\n')) {
    const record = parseLine(line);
    if (record !== null) yield record;
  }
}

/** Wrap streamed records in one valid JSON array of one record per line. */
export async function* sourceRecordChunks(
  records: AsyncIterable<SourceRecord>,
): AsyncGenerator<Buffer> {
  let chunk = '[\n';
  let first = true;
  for await (const record of records) {
    chunk += `${first ? '' : ','}${JSON.stringify(record)}\n`;
    first = false;
    if (chunk.length >= 64 * 1024) {
      yield Buffer.from(chunk, 'utf8');
      chunk = '';
    }
  }
  chunk += ']\n';
  yield Buffer.from(chunk, 'utf8');
}

/** The answer row of `cc.read_job_step_connection`. */
interface JobStepConnection {
  readonly outcome: 'ready' | 'connection-changed' | 'execution-ended';
  readonly generation?: number;
  readonly credentialId?: string;
  readonly envelope?: unknown;
}

/** The source object of one job. A missing or malformed source is a jobConfig fault. */
function sourceOf(options: Readonly<Record<string, unknown>>): ImportSource {
  const parsed = z
    .object({
      type: z.enum(['csv', 'drive-sheet', 'drive-csv']),
      path: z.string().min(1).max(512).nullable().optional(),
      name: z.string().min(1).max(255),
      sizeBytes: z
        .number()
        .int()
        .min(0)
        .max(GOOGLE_DRIVE_SOURCE_BYTES)
        .nullable()
        .optional(),
      fileId: z.string().min(1).max(128).nullable().optional(),
      tabId: z.number().int().min(0).nullable().optional(),
      tabTitle: z.string().min(1).max(255).nullable().optional(),
      driveSubject: z.string().min(3).max(254).nullable().optional(),
    })
    .strict()
    .safeParse(options['source']);
  if (!parsed.success) throw new Error('The import source is invalid.');
  return {
    type: parsed.data.type,
    path: parsed.data.path ?? null,
    name: parsed.data.name,
    sizeBytes: parsed.data.sizeBytes ?? null,
    fileId: parsed.data.fileId ?? null,
    tabId: parsed.data.tabId ?? null,
    tabTitle: parsed.data.tabTitle ?? null,
    driveSubject: parsed.data.driveSubject ?? null,
  };
}

/** The mode of one job, from jobConfig `options.mode`. */
function modeOf(options: Readonly<Record<string, unknown>>): DeviceImportMode {
  const value = options['mode'];
  return value === 'sync-all-rows' ? 'sync-all-rows' : 'sync-changes';
}

/** The status permissions that the job recorded at submission. */
function permissionsOf(
  options: Readonly<Record<string, unknown>>,
): readonly DeviceStatusAction[] {
  const value = options['statusPermissions'];
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is DeviceStatusAction =>
      entry === 'disable' || entry === 'reenable' || entry === 'deprovision',
  );
}

/** The entity ID of one item. An item holds exactly one entity. */
function deviceIdOf(item: JobItem): string {
  const keys = Object.keys(item);
  const [id] = keys;
  if (keys.length !== 1 || id === undefined)
    throw new Error('The job item holds exactly one entity ID.');
  return id;
}

/** The value of one item, or undefined when it holds no single keyed value. */
function valueOf(item: JobItem): JobItemValue {
  return item[deviceIdOf(item)];
}

/** One failure answer of a single step, keyed by the source file name. */
function refusalAnswer(code: string, text: string): JobStepArrays {
  return {
    success: [],
    failure: [{ [IMPORT_FILE_NAME]: { error: code, code, text } }],
  };
}

/** A timestamp of a device row as ISO 8601 UTC text, or null. */
function timestampText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const stamp = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(stamp.getTime())) return null;
  return stamp.toISOString();
}

/** The fresh value of one field, as the device row stores it. */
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

/** The exclusion reason of one fresh Google status (design section 3). */
function statusExclusionReason(
  action: DeviceStatusAction,
  status: string | null,
): DeviceImportNotRunReason | null {
  if (
    status !== 'ACTIVE' &&
    status !== 'DISABLED' &&
    status !== 'DEPROVISIONED'
  )
    return 'status-unknown';
  if (status === 'DEPROVISIONED') return 'device-deprovisioned';
  if (action === 'deprovision') return null;
  if (action === 'reenable')
    return status === 'DISABLED' ? null : 'device-active';
  return status === 'ACTIVE' ? null : 'device-disabled';
}

/** The cells of one record in template order. A missing optional column is empty text. */
function cellsOf(
  record: CsvRecord,
  mapping: ReadonlyMap<DeviceEditColumnKey, number>,
): string[] {
  return DEVICE_EDIT_TEMPLATE_COLUMNS.map((column) => {
    const index = mapping.get(column.key);
    return index === undefined ? '' : (record.cells[index] ?? '');
  });
}

/** A file fault that stops validation before any row check (design section 6). */
class ImportRefusal extends Error {
  readonly code: DeviceImportRefusal;
  readonly text: string;
  constructor(code: DeviceImportRefusal, text: string) {
    super(text);
    this.name = 'ImportRefusal';
    this.code = code;
    this.text = text;
  }
}

/** The fault of one Drive read, as the refusal that ends the run, or null. */
function driveFaultOf(
  error: unknown,
  sourceName: string,
): ImportRefusal | null {
  const name = sourceName;
  if (error instanceof GoogleDriveError) {
    if (
      error.code === 'drive-file-unavailable' ||
      error.code === 'tab-missing' ||
      error.code === 'not-a-sheet'
    )
      return new ImportRefusal(
        'drive-source-unavailable',
        deviceImportRefusalText('drive-source-unavailable', undefined, name),
      );
    if (
      error.code === 'source-too-large' ||
      error.code === 'rows-too-large' ||
      error.code === 'too-many-rows' ||
      error.code === 'ragged-record'
    )
      return new ImportRefusal(error.code, deviceImportRefusalText(error.code));
    return null;
  }
  if (error instanceof GoogleConnectionError) {
    if (
      error.code === 'credential-rejected' ||
      error.code === 'delegation-not-authorized' ||
      error.code === 'scope-mismatch'
    )
      return new ImportRefusal(
        'drive-source-unavailable',
        deviceImportRefusalText('drive-source-unavailable', undefined, name),
      );
  }
  return null;
}

/**
 * The organization unit tree of one run (design section 6, step 13). One read serves the job, and a
 * failed read rejects each unit change. A path compares without case and in NFC.
 */
class UnitTree {
  private readonly load: () => Promise<readonly DeviceOrgUnitTreeEntry[]>;
  private paths: ReadonlySet<string> | null = null;
  private failed = false;

  constructor(load: () => Promise<readonly DeviceOrgUnitTreeEntry[]>) {
    this.load = load;
  }

  /** The reason of one unit cell, or null when the row may assign it. */
  async reason(
    cell: string,
    signal: AbortSignal,
  ): Promise<RejectionReason | null> {
    if (deviceEditFieldCellIntent(cell).intent !== 'assign') return null;
    if (this.paths === null && !this.failed) {
      try {
        const units = await this.load();
        this.paths = new Set(
          units.map((unit) =>
            deviceEditCanonicalFieldValue('orgUnitPath', unit.orgUnitPath),
          ),
        );
      } catch (error) {
        if (signal.aborted) throw error;
        this.failed = true;
      }
    }
    if (this.failed)
      return {
        column: UNIT_HEADER,
        submittedValue: cell,
        reason: DEVICE_IMPORT_REJECTION_TEXTS['org-unit-unavailable'],
      };
    if (
      !(this.paths as ReadonlySet<string>).has(
        deviceEditCanonicalFieldValue('orgUnitPath', cell),
      )
    )
      return {
        column: UNIT_HEADER,
        submittedValue: cell,
        reason: deviceImportUnitRejectionText(cell),
      };
    return null;
  }
}

/** The step credential of one execution, read through the 6a seam. */
async function connectionOf(
  database: {
    query(
      text: string,
      values?: unknown[],
    ): Promise<{ rows: Record<string, unknown>[] }>;
  },
  context: JobStepContext,
): Promise<JobStepConnection> {
  const rows = await database.query(
    'SELECT cc.read_job_step_connection($1,$2) AS result',
    [context.customerId, context.executionId],
  );
  const result = rows.rows[0]?.['result'];
  if (result === null || typeof result !== 'object' || Array.isArray(result))
    throw new Error('The job step connection read answered no result.');
  const connection = result as JobStepConnection;
  if (
    connection.outcome !== 'ready' ||
    connection.credentialId === undefined ||
    connection.generation === undefined
  )
    throw new Error('The job step connection is not ready.');
  return connection;
}

/** Open the person credential of one step. The cipher stays closed until a Google call needs it. */
function credentialOf(
  dependencies: Pick<ImportJobDependencies, 'cipher'>,
  connection: JobStepConnection,
  context: JobStepContext,
): DelegatedCredential {
  return dependencies.cipher.open(connection.envelope, {
    recordId: connection.credentialId as string,
    customerId: context.customerId,
    generation: connection.generation as number,
  });
}

/** The import validation type of the production frame. */
export function importJobType(
  dependencies: ImportJobDependencies,
): JobTypeDefinition {
  const now = (): Date => dependencies.now?.() ?? new Date();
  const readSource = new ImportSourceStep(
    dependencies,
    deviceSourceRules(dependencies),
  );
  const fetch = deviceStatesFetch(dependencies, dependencies.reader);
  const cache = deviceCache(dependencies);
  return {
    type: DEVICE_IMPORT_TYPE,
    dataKey: 'devices',
    itemActions: null,
    before: [READ_SOURCE],
    steps: [SELECT_STALE, 'fetchFromApi', UPDATE_CACHE, VALIDATE_ROWS],
    resultStep: VALIDATE_ROWS,
    handlers: {
      [READ_SOURCE]: readSource,
      [SELECT_STALE]: new SelectStaleStep(dependencies, now),
      fetchFromApi: {
        ...fetch,
        input: SELECT_STALE,
        pick: (value) => value['stale'] === true,
      } satisfies JobExternalStep,
      [UPDATE_CACHE]: {
        ...cache,
        input: 'fetchFromApi',
      } satisfies JobCacheStep,
      [VALIDATE_ROWS]: new ValidateRowsStep(dependencies),
    },
    splitItems: splitItems,
    outputs: importOutputs,
    // Slice 9b G19: the report pages read the validateRows batch line counts once instead of
    // scanning every batch of a 50,000-row job on each page request.
    stepIndex: (context) => ({
      version: 1,
      proposedLines: (context.resultBatches ?? []).map((batch) =>
        batch.success.reduce((total, item) => {
          const value = valueOf(item);
          const lines = Array.isArray(value['lines']) ? value['lines'] : [];
          return total + lines.length;
        }, 0),
      ),
    }),
    status: (arrays, outputs) => {
      const counts = outputs['counts'];
      const proposed =
        typeof counts === 'object' && counts !== null
          ? Number((counts as Record<string, unknown>)['proposed'] ?? 0)
          : 0;
      const rejected =
        typeof counts === 'object' && counts !== null
          ? Number((counts as Record<string, unknown>)['rejected'] ?? 0)
          : 0;
      return proposed === 0 && rejected > 0
        ? 'completed-with-errors'
        : 'completed';
    },
    // The counts and the index read the kind of each line. Its current and its new value stay in
    // the batchResults files.
    keepItem: (item) => {
      const { row, lines, warnings, read, observedAt } = valueOf(item);
      return {
        [deviceIdOf(item)]: {
          row,
          lines: (Array.isArray(lines) ? (lines as ChangeLine[]) : []).map(
            ({ changeType, action, reason }) => ({
              changeType,
              action,
              reason,
            }),
          ),
          warnings: Array.isArray(warnings) ? warnings.length : 0,
          read,
          observedAt,
        },
      };
    },
    // The refusal text stays in the validateRows batchResults files, so results.json holds the
    // refusal fields alone.
    keepFailure: (item) => {
      const value = valueOf(item);
      if (!('reasons' in value)) return item;
      const { error, row, read, observedAt } = value;
      return { [deviceIdOf(item)]: { error, row, read, observedAt } };
    },
    // The row lines stay in the validateRows batchResults files, so results.json holds one small
    // entry per row (design 5.5, guard G19).
    resultItem: (item) => {
      const value = valueOf(item);
      return {
        [deviceIdOf(item)]: {
          row: value['row'],
          proposes: Array.isArray(value['lines']) && value['lines'].length > 0,
        },
      };
    },
  };
}

/** The Asset tag that one candidate row intends to assign, or null when it changes none. */
function intendedAssetTag(cells: readonly string[]): string | null {
  const cell = deviceEditUnescapeCell(cells[ASSET_TAG_COLUMN] ?? '');
  const answer = deviceEditFieldChange('annotatedAssetId', cell);
  if (!answer.ok || answer.change === null || answer.change.mode !== 'replace')
    return null;
  return answer.change.value ?? '';
}

/** The items of the type: one item per candidate row, in file order (F1). */
async function splitItems(files: JobStepFiles): Promise<readonly JobItem[]> {
  const file = await files.result(READ_SOURCE, 0);
  const entry = file?.success[0]?.[IMPORT_FILE_NAME] as
    | { records?: unknown }
    | undefined;
  if (entry === undefined || typeof entry.records !== 'string') return [];
  const candidates: {
    deviceId: string;
    row: number;
    cells: string[];
  }[] = [];
  const tagCounts = new Map<string, number>();
  for await (const record of readSourceRecords(files.store, entry.records)) {
    if (record.k !== 'candidate') continue;
    candidates.push(record);
    const tag = intendedAssetTag(record.cells);
    if (tag !== null) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  }
  return candidates.map((candidate) => {
    const tag = intendedAssetTag(candidate.cells);
    const duplicateTags =
      tag !== null && (tagCounts.get(tag) ?? 0) > 1 ? [tag] : undefined;
    return {
      [candidate.deviceId]: {
        row: candidate.row,
        cells: candidate.cells,
        ...(duplicateTags === undefined ? {} : { duplicateTags }),
      },
    };
  });
}

/** The header row of one file: the warnings and the reader of its records, or a refusal. */
export type ImportHeaderMatch =
  | {
      ok: true;
      warnings: readonly string[];
      /** The cells of one record, in the column order of the type. */
      cellsOf(record: CsvRecord): string[];
    }
  | { ok: false; reason: string };

/** The cell of one row ID, and the ID or the reason that the cell holds none. */
export type ImportRowId =
  | { cell: string; id: string }
  | { cell: string; id: null; reason: RejectionReason };

/**
 * The rules that one import type gives to the source step for one run. Each `cells` argument is an
 * answer of `cellsOf`.
 */
export interface ImportSourceRules {
  matchHeaders(headers: readonly string[]): ImportHeaderMatch;
  rowId(cells: readonly string[]): ImportRowId;
  /** The reason of each row whose ID another row holds too. */
  repeatedId(cell: string): RejectionReason;
  /** The checksum cell, the test of its form, and the checksum that the row itself gives. */
  readonly checksum: {
    cell(cells: readonly string[]): string;
    isWellFormed(cell: string): boolean;
    hash(cells: readonly string[]): Promise<string>;
  };
  /** The indexes of the cells that a candidate record keeps. Each other cell becomes empty. */
  readonly keptColumns: ReadonlySet<number>;
  /** The check of the other cells. Without it, only a Drive source causes a query. */
  checkCells?(cells: readonly string[]): Promise<RejectionReason[]>;
  /** The cells that name a rejected row in a report. */
  identity?(cells: readonly string[]): Readonly<Record<string, string>>;
}

/** The rules of one run. The step asks once for each call, before it reads the source. */
export type ImportSourceRulesOf = (
  context: JobStepContext,
  mode: DeviceImportMode,
) => Promise<ImportSourceRules>;

/** What the source step itself uses. Only a Drive source needs the first three. */
export type ImportSourceDependencies = Pick<
  ImportJobDependencies,
  'database' | 'cipher' | 'drive' | 'maxBytes'
>;

/**
 * `readSource`: read the uploaded file, or the Drive source, and answer the parsed rows (design
 * section 6, steps 1 to 7). The upload route writes `{jobId}/upload.csv` before the start; a Drive
 * job writes the same path here. A retry that finds the file reads no Drive file. Every import type
 * shares this step, and the type gives its rules.
 */
export class ImportSourceStep implements JobBatchSingleStep {
  private readonly dependencies: ImportSourceDependencies;
  private readonly rulesOf: ImportSourceRulesOf;

  constructor(
    dependencies: ImportSourceDependencies,
    rulesOf: ImportSourceRulesOf,
  ) {
    this.dependencies = dependencies;
    this.rulesOf = rulesOf;
  }

  async run(
    context: JobStepContext,
    files: JobStepFiles,
  ): Promise<JobStepArrays> {
    const mode = modeOf(context.options);
    const rules = await this.rulesOf(context, mode);
    const source = sourceOf(context.options);
    const path = source.path ?? uploadPath(context.jobId);
    try {
      if (!(await files.store.exists(path))) {
        if (source.type === 'csv')
          return refusalAnswer(
            'source-expired',
            'The uploaded file is no longer stored. Import the file again.',
          );
        await this.writeDrive(context, files, source, path);
      }
      const entry = await this.parse(context, files.store, path, mode, rules);
      return {
        success: [{ [IMPORT_FILE_NAME]: entry as unknown as JobItemValue }],
        failure: [],
      };
    } catch (error) {
      if (error instanceof ImportRefusal)
        return refusalAnswer(error.code, error.text);
      if (error instanceof CsvError)
        return refusalAnswer(error.code, deviceImportRefusalText(error.code));
      throw error;
    }
  }

  /** Write the Drive source to the one upload path, once (F2, guard G10). */
  private async writeDrive(
    context: JobStepContext,
    files: JobStepFiles,
    source: ImportSource,
    path: string,
  ): Promise<void> {
    const { client } = await this.driveClient(context, source);
    const maxBytes = this.dependencies.maxBytes ?? GOOGLE_DRIVE_SOURCE_BYTES;
    const produce = (): AsyncIterable<Buffer> =>
      this.driveBytes(client, source);
    try {
      await files.store.write(path, produce(), maxBytes);
    } catch (error) {
      const refused = driveFaultOf(error, source.name);
      if (refused !== null) throw refused;
      throw error;
    }
  }

  /** The bytes of one Drive source, with the client's faults named as refusals. */
  private async *driveBytes(
    client: ImportDriveClient,
    source: ImportSource,
  ): AsyncIterable<Buffer> {
    if (source.type === 'drive-csv') {
      for await (const chunk of client.stream(source.fileId as string))
        yield Buffer.from(chunk);
      return;
    }
    // A Sheet source is a generated CSV file, so it carries the byte order mark of an export.
    const writer = createCsvWriter();
    yield Buffer.from(writer.start(), 'utf8');
    const tab = await client.readTab(
      source.fileId as string,
      source.tabId as number,
    );
    for await (const row of tab.rows()) {
      const text = writer.row(row);
      if (writer.bytes > GOOGLE_DRIVE_SOURCE_BYTES)
        throw new ImportRefusal(
          'source-too-large',
          deviceImportRefusalText('source-too-large'),
        );
      yield Buffer.from(text, 'utf8');
    }
  }

  /** Mint the Drive client of the person from the step credential (guard G10). */
  private async driveClient(
    context: JobStepContext,
    source: ImportSource,
  ): Promise<{ client: ImportDriveClient }> {
    if (
      this.dependencies.drive === undefined ||
      source.fileId === null ||
      source.driveSubject === null ||
      (source.type === 'drive-sheet' && source.tabId === null)
    )
      throw new ImportRefusal(
        'drive-source-unavailable',
        deviceImportRefusalText(
          'drive-source-unavailable',
          undefined,
          source.name,
        ),
      );
    const { connection } = {
      connection: await connectionOf(this.dependencies.database, context),
    };
    const opened = credentialOf(this.dependencies, connection, context);
    try {
      const client = await this.dependencies.drive(
        opened,
        source.driveSubject,
        context.signal,
      );
      return { client };
    } catch (error) {
      const refused = driveFaultOf(error, source.name);
      if (refused !== null) throw refused;
      throw error;
    }
  }

  /**
   * Stream the data rows of one source, checking the header on the first record and enforcing the
   * row limit as records arrive (review R11). No caller holds more than one source row.
   */
  private async *sourceRows(
    context: JobStepContext,
    store: JobFileStore,
    path: string,
    rules: ImportSourceRules,
  ): AsyncGenerator<SourceItem> {
    let header: (ImportHeaderMatch & { ok: true }) | null = null;
    let dataRows = 0;
    const sourceStream = await store.openRead(path);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const reader = createCsvReader();
    const decode = (chunk: Uint8Array | undefined): string => {
      try {
        return chunk === undefined
          ? decoder.decode()
          : decoder.decode(chunk, { stream: true });
      } catch {
        throw new ImportRefusal(
          'unreadable-file',
          deviceImportRefusalText('unreadable-file'),
        );
      }
    };
    const process = function* (
      records: readonly CsvRecord[],
    ): Generator<SourceItem> {
      for (const record of records) {
        if (header === null) {
          const match = rules.matchHeaders(record.cells);
          if (!match.ok)
            throw new ImportRefusal(
              'header-refused',
              deviceImportRefusalText('header-refused', match.reason),
            );
          header = match;
          yield { header: true, warnings: match.warnings };
          continue;
        }
        dataRows += 1;
        if (dataRows > DEVICE_IMPORT_ROW_LIMIT)
          throw new ImportRefusal(
            'too-many-rows',
            deviceImportRefusalText('too-many-rows'),
          );
        yield {
          header: false,
          row: { sourceRow: record.row, cells: header.cellsOf(record) },
        };
      }
    };
    for await (const chunk of sourceStream) {
      if (context.signal.aborted) throw new Error('aborted');
      yield* process(reader.push(decode(chunk)));
    }
    yield* process([...reader.push(decode(undefined)), ...reader.end()]);
    if (header === null)
      throw new ImportRefusal(
        'header-refused',
        deviceImportRefusalText(
          'header-refused',
          'The file holds no header row.',
        ),
      );
  }

  /**
   * Parse one stored file into the `readSource` answer (design section 6, steps 5 to 7). The rows
   * stream into one record file so the accepted source domain stays bounded in memory (review R10).
   */
  private async parse(
    context: JobStepContext,
    store: JobFileStore,
    path: string,
    mode: DeviceImportMode,
    rules: ImportSourceRules,
  ): Promise<SourceEntry> {
    const sourceRows = this.sourceRows.bind(this);
    const occurrences = new Map<string, number[]>();
    let headerSeen = false;
    for await (const item of this.sourceRows(context, store, path, rules)) {
      if (item.header) {
        headerSeen = true;
        continue;
      }
      const { id } = rules.rowId(item.row.cells);
      if (id !== null) {
        const found = occurrences.get(id);
        if (found === undefined) occurrences.set(id, [item.row.sourceRow]);
        else found.push(item.row.sourceRow);
      }
    }
    if (!headerSeen)
      throw new ImportRefusal(
        'header-refused',
        deviceImportRefusalText(
          'header-refused',
          'The file holds no header row.',
        ),
      );
    // Every occurrence of a duplicated row ID rejects (design section 6, step 5).
    const duplicates = new Set<number>();
    for (const sourceRows of occurrences.values()) {
      if (sourceRows.length < 2) continue;
      for (const sourceRow of sourceRows) duplicates.add(sourceRow);
    }
    const entry: SourceEntry = {
      rows: 0,
      unchanged: 0,
      candidates: 0,
      rejected: 0,
      rejectedReasons: 0,
      warnings: 0,
      records: '',
    };
    const recordsPath = batchPath(
      context.jobId,
      context.executionId,
      READ_SOURCE,
      0,
    );
    entry.records = recordsPath;
    async function* generate(): AsyncGenerator<SourceRecord> {
      for await (const item of sourceRows(context, store, path, rules)) {
        if (item.header) {
          for (const warning of item.warnings) {
            entry.warnings += 1;
            yield { k: 'warning', row: null, deviceId: null, warning };
          }
          continue;
        }
        entry.rows += 1;
        if (context.signal.aborted) throw new Error('aborted');
        const row = item.row;
        const { cells } = row;
        const rowId = rules.rowId(cells);
        const duplicate = duplicates.has(row.sourceRow);
        let checksumMatch = false;
        if (rowId.id !== null && mode === 'sync-changes') {
          const checksumCell = rules.checksum.cell(cells);
          if (
            checksumCell !== '' &&
            !rules.checksum.isWellFormed(checksumCell)
          ) {
            entry.warnings += 1;
            yield {
              k: 'warning',
              row: row.sourceRow,
              deviceId: rowId.id,
              warning:
                'The Checksum cell is not a well-formed checksum. The row is checked, and no change is applied from the checksum.',
            };
          } else if (
            checksumCell !== '' &&
            (await rules.checksum.hash(cells)) === checksumCell
          )
            checksumMatch = true;
        }
        if (checksumMatch && !duplicate) {
          entry.unchanged += 1;
          continue;
        }
        const reasons: RejectionReason[] = [];
        if (!checksumMatch) {
          if (rowId.id === null) reasons.push(rowId.reason);
          if (rules.checkCells !== undefined)
            reasons.push(...(await rules.checkCells(cells)));
        }
        if (duplicate) reasons.push(rules.repeatedId(rowId.cell));
        if (rowId.id === null || reasons.length > 0) {
          entry.rejected += 1;
          entry.rejectedReasons += reasons.length;
          yield {
            k: 'rejected',
            row: row.sourceRow,
            deviceIdCell: rowId.cell,
            reasons,
            identity: rules.identity?.(cells),
          };
          continue;
        }
        entry.candidates += 1;
        yield {
          k: 'candidate',
          deviceId: rowId.id,
          row: row.sourceRow,
          cells: cells.map((cell, index) =>
            rules.keptColumns.has(index) ? cell : '',
          ),
        };
      }
    }
    if (await store.exists(recordsPath)) {
      // A retry that finds a published records file recovers the answer from that snapshot
      // instead of parsing the source again. The immutable records decide every warning, rejection,
      // and candidate; the immutable source decides the row total (review R12).
      await this.recoverEntry(context, store, path, rules, entry);
      return entry;
    }
    await store.write(
      recordsPath,
      sourceRecordChunks(generate()),
      SOURCE_RECORDS_MAX_BYTES,
    );
    return entry;
  }

  /**
   * Recover the `readSource` answer of a published records file (review R12). The records decide
   * the warning, rejection, and candidate counts, so the answer and the splitter describe one
   * snapshot. The source file decides the row total, and every row that is not in the records is a
   * checksum-unchanged row.
   */
  private async recoverEntry(
    context: JobStepContext,
    store: JobFileStore,
    path: string,
    rules: ImportSourceRules,
    entry: SourceEntry,
  ): Promise<void> {
    for await (const record of readSourceRecords(store, entry.records)) {
      if (record.k === 'warning') entry.warnings += 1;
      else if (record.k === 'rejected') {
        entry.rejected += 1;
        entry.rejectedReasons += record.reasons.length;
      } else {
        entry.candidates += 1;
      }
    }
    let rows = 0;
    for await (const item of this.sourceRows(context, store, path, rules)) {
      if (item.header) continue;
      rows += 1;
    }
    entry.rows = rows;
    entry.unchanged = rows - entry.rejected - entry.candidates;
  }
}

/** The device rules of one run: the edit template, the plain Device ID, and the cell check. */
function deviceSourceRules(
  dependencies: ImportJobDependencies,
): ImportSourceRulesOf {
  return async (context, mode) => {
    const permissions = permissionsOf(context.options);
    const units = new UnitTree(async () => {
      const connection = await connectionOf(dependencies.database, context);
      return await dependencies.orgUnits.readOrgUnitTree(
        credentialOf(dependencies, connection, context),
        context.customerId,
        context.signal,
      );
    });
    return {
      matchHeaders: (headers) => {
        const answer = matchDeviceEditHeaders(headers, mode);
        if (!answer.ok) return answer;
        const { columns, warnings } = answer.match;
        const mapping = new Map(
          columns.map((column) => [column.key, column.index]),
        );
        return {
          ok: true,
          warnings,
          cellsOf: (record) => cellsOf(record, mapping),
        };
      },
      rowId: deviceRowId,
      repeatedId: (cell) => ({
        column: DEVICE_ID_HEADER,
        submittedValue: cell,
        reason: DEVICE_IMPORT_REJECTION_TEXTS['device-id-duplicate'],
      }),
      checksum: {
        cell: (cells) => deviceEditUnescapeCell(cells[CHECKSUM_COLUMN]).trim(),
        isWellFormed: deviceEditChecksumIsWellFormed,
        hash: rowChecksum,
      },
      keptColumns: new Set([
        STATUS_COLUMN,
        ...FIELD_COLUMNS.map((column) => column.column),
      ]),
      checkCells: (cells) =>
        cellReasons(cells, permissions, units, context.signal),
    };
  };
}

/** The Device ID of one row, or the reason that its cell holds none. */
function deviceRowId(cells: readonly string[]): ImportRowId {
  const cell = deviceEditUnescapeCell(cells[DEVICE_ID_COLUMN]);
  if (PLAIN_DEVICE_ID.test(cell)) return { cell, id: cell };
  const missing = cell === '';
  return {
    cell,
    id: null,
    reason: {
      column: DEVICE_ID_HEADER,
      submittedValue: missing ? null : cell,
      reason:
        DEVICE_IMPORT_REJECTION_TEXTS[
          missing ? 'device-id-missing' : 'device-id-malformed'
        ],
    },
  };
}

/** The reasons of one row, from every check of its unit, status, and field cells. */
async function cellReasons(
  cells: readonly string[],
  permissions: readonly DeviceStatusAction[],
  units: UnitTree,
  signal: AbortSignal,
): Promise<RejectionReason[]> {
  const reasons: RejectionReason[] = [];
  const unitReason = await units.reason(
    deviceEditUnescapeCell(cells[ORG_UNIT_COLUMN]),
    signal,
  );
  if (unitReason !== null) reasons.push(unitReason);
  const statusCell = deviceEditUnescapeCell(cells[STATUS_COLUMN]);
  const intent = deviceEditStatusCellIntent(statusCell);
  if (!intent.ok)
    reasons.push({
      column: STATUS_HEADER,
      submittedValue: statusCell,
      reason: intent.reason,
    });
  else if (
    intent.intent.intent !== 'none' &&
    !permissions.includes(intent.intent.intent)
  )
    reasons.push({
      column: STATUS_HEADER,
      submittedValue: statusCell,
      reason: deviceImportPermissionRejectionText(intent.intent.intent),
    });
  for (const column of FIELD_COLUMNS) {
    const cell = deviceEditUnescapeCell(cells[column.column]);
    const answer = deviceEditFieldChange(column.field, cell);
    if (!answer.ok)
      reasons.push({
        column: column.header,
        submittedValue: cell,
        reason: answer.reason,
      });
  }
  return reasons;
}

/** The checksum of one row of the file (design section 8.1). */
function rowChecksum(cells: readonly string[]): Promise<string> {
  const cell = (column: number) => deviceEditUnescapeCell(cells[column]);
  return deviceEditRowChecksum({
    deviceId: cell(DEVICE_ID_COLUMN),
    status: cell(STATUS_COLUMN),
    annotatedAssetId: cell(ASSET_TAG_COLUMN),
    annotatedLocation: cell(columnIndex('annotatedLocation')),
    annotatedUser: cell(columnIndex('annotatedUser')),
    notes: cell(columnIndex('notes')),
    orgUnitPath: cell(ORG_UNIT_COLUMN),
  });
}

/** `selectStale`: mark each candidate device stale or fresh from the EntityCache, no Google. */
class SelectStaleStep implements JobExternalStep {
  private readonly dependencies: ImportJobDependencies;
  private readonly now: () => Date;

  constructor(dependencies: ImportJobDependencies, now: () => Date) {
    this.dependencies = dependencies;
    this.now = now;
  }

  rounds(items: readonly JobItem[]): readonly (readonly JobItem[])[] {
    return items.length === 0 ? [] : [items];
  }

  async sendRound(
    group: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const ids = group.map(deviceIdOf);
    const rows = (
      await this.dependencies.database.query(
        `SELECT device_id,removed_at,last_entity_sync FROM cc.devices
          WHERE customer_id=$1 AND device_id=ANY($2::text[])`,
        [context.customerId, ids],
      )
    ).rows;
    const stored = new Map(
      rows.map((row) => [
        String(row['device_id']),
        {
          removed:
            row['removed_at'] !== null && row['removed_at'] !== undefined,
          syncedAt: timestampText(row['last_entity_sync']),
        },
      ]),
    );
    const cutoff = freshnessCutoff('device', this.now().getTime()).getTime();
    const success = group.map((item) => {
      const id = deviceIdOf(item);
      const device = stored.get(id);
      const stale =
        device !== undefined &&
        !device.removed &&
        (device.syncedAt === null || Date.parse(device.syncedAt) < cutoff);
      return { [id]: { stale } };
    });
    return { success, failure: [] };
  }
}

/** `validateRows`: compare each candidate row with the now-fresh cache, no Google. */
class ValidateRowsStep implements JobExternalStep {
  private readonly dependencies: ImportJobDependencies;

  constructor(dependencies: ImportJobDependencies) {
    this.dependencies = dependencies;
  }

  rounds(items: readonly JobItem[]): readonly (readonly JobItem[])[] {
    return items.length === 0 ? [] : [items];
  }

  async sendRound(
    group: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const ids = group.map(deviceIdOf);
    const read = await context.result('fetchFromApi');
    const failedReads = new Set(
      (read?.failure ?? []).map((entry) => Object.keys(entry)[0] as string),
    );
    const readIds = new Set([
      ...(read?.success ?? []).map((entry) => Object.keys(entry)[0] as string),
      ...failedReads,
    ]);
    const rows = (
      await this.dependencies.database.query(
        `SELECT device_id,status,asset_tag,annotated_location,annotated_user,notes,
          org_unit_path,serial_number,last_entity_sync,removed_at FROM cc.devices
          WHERE customer_id=$1 AND device_id=ANY($2::text[])`,
        [context.customerId, ids],
      )
    ).rows;
    const stored = new Map(rows.map((row) => [String(row['device_id']), row]));
    const scopeItems = group.flatMap((item) => {
      const id = deviceIdOf(item);
      const device = stored.get(id);
      if (device === undefined) return [];
      const value = valueOf(item);
      const cells = Array.isArray(value['cells'])
        ? (value['cells'] as string[])
        : [];
      const entry: Record<string, unknown> = {
        id,
        entity: 'device',
        actions: rowScopeActions(cells),
        path:
          typeof device['org_unit_path'] === 'string'
            ? device['org_unit_path']
            : null,
      };
      const destination = rowScopeDestination(cells);
      if (destination !== undefined) entry['destination'] = destination;
      return [entry];
    });
    const outsideIds = new Set<string>();
    if (scopeItems.length > 0) {
      const scopeRows = (
        await this.dependencies.database.query(
          'SELECT item_id AS "itemId",current_path AS "currentPath",outside FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)',
          [context.customerId, context.executionId, JSON.stringify(scopeItems)],
        )
      ).rows;
      const expected = new Set(
        scopeItems.map((entry) => entry['id'] as string),
      );
      if (scopeRows.length !== scopeItems.length)
        throw new Error('The row scope answer holds one row for each item.');
      const seen = new Set<string>();
      for (const row of scopeRows) {
        const id = row['itemId'] ?? row['item_id'];
        const currentPath = Object.hasOwn(row, 'currentPath')
          ? row['currentPath']
          : row['current_path'];
        const outside = row['outside'];
        if (
          typeof id !== 'string' ||
          !expected.has(id) ||
          seen.has(id) ||
          typeof outside !== 'boolean' ||
          (currentPath !== null && typeof currentPath !== 'string')
        )
          throw new Error('The row scope answer is invalid.');
        seen.add(id);
        if (outside) outsideIds.add(id);
      }
    }
    const outcomes = group.map((item) => {
      const id = deviceIdOf(item);
      const value = valueOf(item);
      const sourceRow = Number(value['row']);
      const cells = Array.isArray(value['cells'])
        ? (value['cells'] as string[])
        : [];
      const duplicateTags = new Set(
        Array.isArray(value['duplicateTags'])
          ? (value['duplicateTags'] as unknown[]).filter(
              (tag): tag is string => typeof tag === 'string',
            )
          : [],
      );
      const wasRead = readIds.has(id);
      if (outsideIds.has(id))
        return {
          id,
          sourceRow,
          wasRead: false,
          duplicateTags,
          failure: {
            error: 'row-rejected',
            row: sourceRow,
            reasons: [
              {
                column: null,
                submittedValue: null,
                reason: DEVICE_IMPORT_REJECTION_TEXTS['outside-write-scope'],
              },
            ],
            read: false,
            observedAt: null,
          },
          success: null,
          observedAt: null,
        };
      if (failedReads.has(id))
        return {
          id,
          sourceRow,
          wasRead,
          duplicateTags,
          failure: {
            error: 'row-rejected',
            row: sourceRow,
            reasons: [
              {
                column: null,
                submittedValue: null,
                reason:
                  DEVICE_IMPORT_REJECTION_TEXTS['current-values-unavailable'],
              },
            ],
            read: wasRead,
            observedAt: null,
          },
          success: null,
          observedAt: null,
        };
      const device = stored.get(id);
      if (device === undefined)
        return {
          id,
          sourceRow,
          wasRead,
          duplicateTags,
          failure: {
            error: 'row-rejected',
            row: sourceRow,
            reasons: [
              {
                column: DEVICE_ID_HEADER,
                submittedValue: id,
                reason: DEVICE_IMPORT_REJECTION_TEXTS['device-unknown'],
              },
            ],
            read: wasRead,
            observedAt: null,
          },
          success: null,
          observedAt: null,
        };
      const removed =
        device['removed_at'] !== null && device['removed_at'] !== undefined;
      if (removed)
        return {
          id,
          sourceRow,
          wasRead,
          duplicateTags,
          failure: {
            error: 'row-rejected',
            row: sourceRow,
            reasons: [
              {
                column: DEVICE_ID_HEADER,
                submittedValue: id,
                reason: DEVICE_IMPORT_REJECTION_TEXTS['device-removed'],
              },
            ],
            read: wasRead,
            observedAt: null,
          },
          success: null,
          observedAt: null,
        };
      const compared = compareRow({ sourceRow, deviceId: id, cells }, device);
      const observedAt = timestampText(device['last_entity_sync']);
      if (compared.reasons.length > 0)
        return {
          id,
          sourceRow,
          wasRead,
          duplicateTags,
          failure: {
            error: 'row-rejected',
            row: sourceRow,
            reasons: compared.reasons,
            read: wasRead,
            observedAt,
          },
          success: null,
          observedAt,
        };
      return {
        id,
        sourceRow,
        wasRead,
        duplicateTags,
        failure: null,
        success: {
          row: sourceRow,
          lines: compared.lines,
          warnings: compared.warnings,
          serialNumber:
            typeof device['serial_number'] === 'string'
              ? device['serial_number'].slice(0, 256)
              : null,
          orgUnitPath:
            typeof device['org_unit_path'] === 'string'
              ? device['org_unit_path']
              : null,
          read: wasRead,
          observedAt,
        },
        observedAt,
      };
    });
    // The duplicate Asset tag warning reads the fresh tags of the same batch, and the file-wide
    // duplicate tags that splitItems marked (review R8). A removed holder counts none.
    const tags = outcomes.flatMap((outcome) =>
      (outcome.success?.lines ?? []).flatMap((line) =>
        line.changeType === 'field' &&
        line.field === 'annotatedAssetId' &&
        line.newValue !== null
          ? [line.newValue]
          : [],
      ),
    );
    const holders = await this.tagHolders(context.customerId, tags);
    for (const outcome of outcomes) {
      if (outcome.success === null) continue;
      for (const line of outcome.success.lines)
        if (
          line.changeType === 'field' &&
          line.field === 'annotatedAssetId' &&
          line.newValue !== null &&
          ((holders.get(line.newValue) ?? []).some((id) => id !== outcome.id) ||
            outcome.duplicateTags.has(line.newValue))
        )
          outcome.success.warnings.push(
            deviceImportDuplicateTagWarning(line.newValue),
          );
    }
    return {
      success: outcomes.flatMap((outcome) =>
        outcome.success === null ? [] : [{ [outcome.id]: outcome.success }],
      ),
      failure: outcomes.flatMap((outcome) =>
        outcome.failure === null ? [] : [{ [outcome.id]: outcome.failure }],
      ),
    };
  }

  /** The devices that hold each of these asset tags. A removed holder counts none. */
  private async tagHolders(
    customerId: string,
    tags: readonly string[],
  ): Promise<Map<string, string[]>> {
    if (tags.length === 0) return new Map();
    const rows = (
      await this.dependencies.database.query(
        `SELECT device_id,asset_tag FROM cc.devices
          WHERE customer_id=$1 AND asset_tag=ANY($2::text[]) AND removed_at IS NULL`,
        [customerId, [...new Set(tags)]],
      )
    ).rows;
    const holders = new Map<string, string[]>();
    for (const row of rows) {
      const tag = row['asset_tag'];
      if (typeof tag !== 'string') continue;
      const ids = holders.get(tag) ?? [];
      ids.push(String(row['device_id']));
      holders.set(tag, ids);
    }
    return holders;
  }
}

/** One change line of a compared row (design section 6, steps 15 to 18). */
interface ChangeLine {
  changeType: 'field' | 'status';
  field?: DeviceUpdateField;
  mode?: 'replace' | 'clear' | 'move';
  action?: DeviceStatusAction;
  reason?: string | null;
  currentValue: string | null;
  newValue: string | null;
}

/** The changes and the reasons of one candidate row (design section 6, steps 15 to 18). */
function compareRow(
  row: { sourceRow: number; deviceId: string; cells: readonly string[] },
  stored: Record<string, unknown>,
): { lines: ChangeLine[]; warnings: string[]; reasons: RejectionReason[] } {
  const lines: ChangeLine[] = [];
  const warnings: string[] = [];
  const reasons: RejectionReason[] = [];
  const cellOf = (column: number) => deviceEditUnescapeCell(row.cells[column]);

  for (const column of FIELD_COLUMNS) {
    const cell = cellOf(column.column);
    const answer = deviceEditFieldChange(column.field, cell);
    if (!answer.ok) {
      reasons.push({
        column: column.header,
        submittedValue: cell,
        reason: answer.reason,
      });
      continue;
    }
    if (answer.change === null) continue;
    const fresh = observedValue(stored, column.field);
    if (answer.change.mode === 'clear') {
      if (deviceEditCanonicalFieldValue(column.field, fresh) === '') continue;
      lines.push({
        changeType: 'field',
        field: column.field,
        mode: 'clear',
        currentValue: fresh,
        newValue: null,
      });
      continue;
    }
    const value = answer.change.value ?? '';
    if (
      deviceEditCanonicalFieldValue(column.field, value) ===
      deviceEditCanonicalFieldValue(column.field, fresh)
    )
      continue;
    lines.push({
      changeType: 'field',
      field: column.field,
      mode: answer.change.mode,
      currentValue: fresh,
      newValue: value,
    });
  }

  const statusCell = cellOf(STATUS_COLUMN);
  const freshStatus =
    typeof stored['status'] === 'string' ? stored['status'] : null;
  const intent = deviceEditStatusCellIntent(statusCell);
  if (!intent.ok) {
    reasons.push({
      column: STATUS_HEADER,
      submittedValue: statusCell,
      reason: intent.reason,
    });
    return { lines, warnings, reasons };
  }
  if (intent.intent.intent === 'none') {
    const value = intent.intent.status;
    if (
      value !== null &&
      freshStatus !== null &&
      value !== deviceEditCanonicalStatusCell(freshStatus)
    )
      warnings.push(
        deviceImportExportOnlyStatusWarning(statusCell, freshStatus),
      );
    return { lines, warnings, reasons };
  }
  const action = intent.intent.intent;
  if (freshStatus === STATUS_RESULT[action])
    return { lines, warnings, reasons };
  const exclusion = statusExclusionReason(action, freshStatus);
  if (exclusion !== null) {
    reasons.push({
      column: STATUS_HEADER,
      submittedValue: statusCell,
      reason: DEVICE_IMPORT_NOT_RUN_TEXTS[exclusion],
    });
    return { lines, warnings, reasons };
  }
  if (
    action === 'deprovision' &&
    lines.some((line) => line.changeType === 'field')
  ) {
    reasons.push({
      column: STATUS_HEADER,
      submittedValue: statusCell,
      reason: DEVICE_IMPORT_REJECTION_TEXTS['deprovision-with-field-changes'],
    });
    return { lines: [], warnings, reasons };
  }
  lines.push({
    changeType: 'status',
    action,
    reason:
      intent.intent.intent === 'deprovision' ? intent.intent.reason : null,
    currentValue: freshStatus,
    newValue: STATUS_RESULT[action],
  });
  return { lines, warnings, reasons };
}

/** The `outputs` block of the import type (design 5.6, slice 9b scope item 3). */
function importOutputs(context: JobOutputsContext): Record<string, unknown> {
  const sourceEntry = context.stepResults.get(READ_SOURCE)?.success[0]?.[
    IMPORT_FILE_NAME
  ] as SourceEntry | undefined;
  const result = context.stepResults.get(VALIDATE_ROWS);
  const success = result?.success ?? [];
  const failure = result?.failure ?? [];
  const source = sourceOf(context.options);
  const rejectedSource = sourceEntry?.rejected ?? 0;
  let proposed = 0;
  let noChangeNeeded = 0;
  let staleDevicesRead = 0;
  let oldest: string | null = null;
  let warnings = sourceEntry?.warnings ?? 0;
  const fieldLines: (ChangeLine & { deviceId: string })[] = [];
  for (const item of success) {
    const id = deviceIdOf(item);
    const value = valueOf(item);
    const lines = Array.isArray(value['lines'])
      ? (value['lines'] as ChangeLine[])
      : [];
    const itemWarnings = value['warnings'];
    warnings +=
      typeof itemWarnings === 'number'
        ? itemWarnings
        : Array.isArray(itemWarnings)
          ? itemWarnings.length
          : 0;
    staleDevicesRead += value['read'] === true ? 1 : 0;
    const observedAt = timestampText(value['observedAt']);
    if (observedAt !== null && (oldest === null || observedAt < oldest))
      oldest = observedAt;
    if (lines.length > 0) proposed += 1;
    else noChangeNeeded += 1;
    for (const line of lines) fieldLines.push({ ...line, deviceId: id });
  }
  for (const item of failure) {
    const value = valueOf(item);
    staleDevicesRead += value['read'] === true ? 1 : 0;
    const observedAt = timestampText(value['observedAt']);
    if (observedAt !== null && (oldest === null || observedAt < oldest))
      oldest = observedAt;
  }
  const rows = sourceEntry?.rows ?? 0;
  const unchanged = sourceEntry?.unchanged ?? 0;
  const rejected = rejectedSource + failure.length;
  const fields = fieldLines.filter((line) => line.changeType === 'field');
  const status = fieldLines.filter((line) => line.changeType === 'status');
  const deprovision = new Map<string, number>();
  for (const line of status)
    if (line.action === 'deprovision' && typeof line.reason === 'string')
      deprovision.set(line.reason, (deprovision.get(line.reason) ?? 0) + 1);
  const refusalEntry = context.stepResults.get(READ_SOURCE)?.failure[0]?.[
    IMPORT_FILE_NAME
  ] as { code?: unknown; text?: unknown } | undefined;
  return {
    counts: {
      rows,
      unchanged,
      noChangeNeeded,
      proposed,
      rejected,
    },
    refresh: { staleDevicesRead, oldestObservedAt: oldest },
    changes: {
      fieldChanges: fields.length,
      fieldChangeDevices: new Set(fields.map((line) => line.deviceId)).size,
      disable: status.filter((line) => line.action === 'disable').length,
      reenable: status.filter((line) => line.action === 'reenable').length,
      deprovision: [...deprovision.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([reason, devices]) => ({ reason, devices })),
    },
    warnings,
    refusal:
      typeof refusalEntry?.code === 'string'
        ? {
            code: refusalEntry.code,
            text:
              typeof refusalEntry.text === 'string' ? refusalEntry.text : '',
          }
        : null,
    source: {
      name: source.name,
      sizeBytes: source.sizeBytes,
      mode: modeOf(context.options),
    },
  };
}
