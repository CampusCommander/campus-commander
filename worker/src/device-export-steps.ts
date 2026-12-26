import {
  DEVICE_EDIT_TEMPLATE_HEADERS,
  DEVICE_REPORT_FIELD_LABELS,
  calendarDateSchema,
  createCsvReader,
  createCsvWriter,
  deviceEditEscapeCell,
  deviceEditFileValue,
  deviceEditRowChecksum,
  deviceEditUnescapeCell,
  deviceExportFileName,
  deviceReportCellText,
  deviceReportFileValue,
  freshnessCutoff,
  jobDisplayIdSchema,
  jobExportPurposeSchema,
  type DeviceBattery,
  type DeviceReportFieldId,
  type DeviceRow,
} from '@campus/application-contracts';
import {
  batchResultsRoundPath,
  exportPath,
  type JobFileStore,
  type JobStepName,
} from '@campus/job-files';
import { GOOGLE_SHEET_TAB_TITLE } from '@campus/google-connection';
import { z } from 'zod';
import type {
  JobBatchSingleStep,
  JobExternalStep,
  JobItem,
  JobStepArrays,
  JobStepContext,
  JobStepFiles,
  JobTypeDefinition,
} from './job-types';

/**
 * The export job type of the job execution design (sections 5.7 and 7.2, slice 9a scope item 3).
 * The type reads the EntityCache values of the devices at run time, renders one batchResults file
 * per batch, joins those files into `export.csv`, and then creates and fills one Google Sheet for a
 * Sheet export. The cell and row rules are those of the released worker export
 * (`worker/src/device-export.ts` at 7c96dae), moved here unchanged.
 *
 * Every item outcome is a `success` or `failure` entry. A throw is an infrastructure fault only:
 * the frame answers 503 and Kestra retries the batch.
 */

/** The type key of the export job (design 7.2). */
export const DEVICE_EXPORT_TYPE = 'deviceExport';
/** The one name of the export file in results.json outputs and in its success entry. */
export const EXPORT_FILE_NAME = 'export.csv';
/** The step whose batchResults files hold the rendered cells. */
const BUILD_EXPORT: JobStepName = 'buildExport';
/** The step that joins the batch files into `export.csv`. */
const AGGREGATE: JobStepName = 'aggregateDataset';
/** The step that creates and fills the one Sheet of a Sheet export. */
const WRITE_SHEET: JobStepName = 'writeSheet';
/**
 * The cap of an export file (design section 4). A row at every limit takes at most 19,390 bytes,
 * and 50,000 such rows with the header stay under this cap.
 */
export const DEVICE_EXPORT_MAX_BYTES = 1_073_741_824;

/** The answer of one connection read (`cc.read_job_step_connection`). */
interface JobStepConnection {
  readonly outcome: 'ready' | 'connection-changed' | 'execution-ended';
  readonly generation?: number;
  readonly credentialId?: string;
  readonly envelope?: unknown;
}

/** The database surface of the family: the connection read and the device read. */
export interface ExportJobDatabase {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/** The Sheets calls of one Sheet export (design section 6, steps 4 to 6). */
export interface ExportSheetClient {
  createSheet(
    title: string,
  ): Promise<{ spreadsheetId: string; sheetId: number }>;
  setTextFormat(
    spreadsheetId: string,
    sheetId: number,
    columns: number,
  ): Promise<void>;
  writeRows(
    spreadsheetId: string,
    title: string,
    columns: number,
    rows: AsyncIterable<readonly string[]>,
  ): Promise<number>;
}

/** The connection credential of one Sheet export, with the person's Drive subject. */
export interface ExportSheetAccess {
  readonly customerId: string;
  readonly subject: string;
  readonly credentialId: string;
  readonly generation: number;
  readonly envelope: unknown;
}

/** What one export type needs. Tests pass doubles; no production source imports a double. */
export interface ExportJobDependencies {
  readonly database: ExportJobDatabase;
  /**
   * Mint the Drive client of the person from the connection credential. The production wiring
   * (`worker/src/google-connection.ts`) opens the credential and mints the token.
   */
  readonly drive: (
    access: ExportSheetAccess,
    signal: AbortSignal,
  ) => Promise<ExportSheetClient>;
  /** The clock of the render and of the freshness cut-off. A test pins it. */
  readonly now?: () => Date;
  /** The file cap of one export. A test lowers it. */
  readonly maxBytes?: number;
}

/** One device of the EntityCache, with the values that a file cell reads. */
interface ExportDeviceRecord {
  deviceId: string;
  serialNumber: string;
  model: string | null;
  status: string | null;
  assetTag: string | null;
  annotatedLocation: string | null;
  annotatedUser: string | null;
  notes: string | null;
  orgUnitPath: string;
  lastContact: unknown;
  autoUpdateThrough: string | null;
  batteryStatus: 'reported' | 'no-report' | 'unavailable';
  batteryHealth: 'normal' | 'replace-soon' | 'replace-now' | null;
  batteryCapacityPercent: number | null;
  batteryReportedAt: unknown;
  lastEntitySync: unknown;
}

/**
 * The device read of one batch, in batch order. The `unnest` keeps the order of the batch file and
 * the join keeps the released rule of `TARGET_BATCH_SQL`: a device that the cache no longer holds
 * writes no row and therefore no cell (design 5.7).
 */
const DEVICE_BATCH_SQL = `SELECT d.device_id, d.serial_number, d.model, d.status,
    d.asset_tag, d.annotated_location, d.annotated_user, d.notes, d.org_unit_path, d.last_contact,
    to_char(d.auto_update_through,'YYYY-MM-DD') AS auto_update_through,
    d.battery_status, d.battery_health, d.battery_capacity_percent, d.battery_reported_at,
    d.last_entity_sync
  FROM unnest($2::text[]) WITH ORDINALITY k(device_id, ordinal)
  JOIN cc.devices d ON d.customer_id=$1 AND d.device_id=k.device_id
  ORDER BY k.ordinal`;

const deviceRecordSchema = z.object({
  device_id: z.string().min(1).max(128),
  serial_number: z.string().max(256),
  model: z.string().max(256).nullable(),
  status: z.string().max(64).nullable(),
  asset_tag: z.string().max(4096).nullable(),
  annotated_location: z.string().max(4096).nullable(),
  annotated_user: z.string().max(4096).nullable(),
  notes: z.string().max(4096).nullable(),
  org_unit_path: z.string().min(1).max(4096),
  last_contact: z.unknown(),
  auto_update_through: calendarDateSchema.nullable(),
  battery_status: z.enum(['reported', 'no-report', 'unavailable']),
  battery_health: z.enum(['normal', 'replace-soon', 'replace-now']).nullable(),
  battery_capacity_percent: z.number().int().nullable(),
  battery_reported_at: z.unknown(),
  last_entity_sync: z.unknown(),
});

/** The cells of one rendered device, keyed by device ID (design 5.5). */
const cellsSchema = z.object({ cells: z.array(z.string()) });

/** The success entry of `aggregateDataset`: the file facts (design 5.7, slice 9a scope item 3). */
const exportFileSchema = z.object({
  rows: z.number().int().min(0),
  columns: z.number().int().min(0),
  sizeBytes: z.number().int().min(0),
});

/** The success entry of `writeSheet`: the Sheet facts. */
const sheetSchema = z.object({
  sheetUrl: z.url(),
  rows: z.number().int().min(0),
  columns: z.number().int().min(0),
});

/** The create intent of `writeSheet`, written before the create call (guard G4). */
const sheetIntentSchema = z.object({
  intent: z.literal('create-sheet'),
  title: z.string().min(1).max(255),
  columns: z.number().int().min(1),
});

/** The item actions of `deviceExport` (design section 3.6). */
function exportItemActions() {
  return {
    entity: 'device' as const,
    actions: ['devices:read', 'devices:bulk-actions', 'devices:export'],
  };
}

/** The two type definitions of the export family. */
export function exportJobTypes(
  dependencies: ExportJobDependencies,
): JobTypeDefinition[] {
  const now = (): Date => dependencies.now?.() ?? new Date();
  const build = new BuildExportStep(dependencies, now);
  const aggregate = new ExportFileJoinStep(
    headersOf,
    dependencies.maxBytes ?? DEVICE_EXPORT_MAX_BYTES,
  );
  const sheet = new WriteSheetStep(dependencies);
  return [
    {
      type: DEVICE_EXPORT_TYPE,
      dataKey: 'devices',
      itemActions: exportItemActions,
      steps: [BUILD_EXPORT],
      resultStep: BUILD_EXPORT,
      // `aggregateDataset` joins the batch files for both formats, and `writeSheet` runs for a
      // Sheet export only (design 7.2, slice 9a scope item 3).
      after: [AGGREGATE, WRITE_SHEET],
      afterFor: (options) =>
        formatOf(options) === 'sheet' ? [AGGREGATE, WRITE_SHEET] : [AGGREGATE],
      handlers: {
        [BUILD_EXPORT]: build,
        [AGGREGATE]: aggregate,
        [WRITE_SHEET]: sheet,
      },
      outputs: exportOutputs,
      // The rendered cells stay in the buildExport batchResults files, so results.json holds the
      // device ID only (design 5.5, slice 9a scope item 3).
      keepItem: (item) => ({ [deviceIdOf(item)]: {} }),
    },
  ];
}

/** `buildExport`: render one batch of devices to its cells (design 5.5 and 7.2). */
class BuildExportStep implements JobExternalStep {
  private readonly dependencies: ExportJobDependencies;
  private readonly now: () => Date;

  constructor(dependencies: ExportJobDependencies, now: () => Date) {
    this.dependencies = dependencies;
    this.now = now;
  }

  /** One round per batch: the batch file already bounds the Google and SQL calls. */
  rounds(items: readonly JobItem[]): readonly (readonly JobItem[])[] {
    return items.length === 0 ? [] : [items];
  }

  async sendRound(
    group: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const records = await this.read(context, group.map(deviceIdOf));
    const cells = new Map(records.map((record) => [record.deviceId, record]));
    const arrays: JobStepArrays = { success: [], failure: [] };
    for (const item of group) {
      const record = cells.get(deviceIdOf(item));
      // A device that the cache no longer holds writes no entry, as the released join wrote no
      // row (design 5.7). The frame records the item `unknown`.
      if (record === undefined) continue;
      arrays.success.push({
        [record.deviceId]: { cells: await this.cells(record, context) },
      });
    }
    return arrays;
  }

  private async read(
    context: JobStepContext,
    ids: readonly string[],
  ): Promise<ExportDeviceRecord[]> {
    const rows = (
      await this.dependencies.database.query(DEVICE_BATCH_SQL, [
        context.customerId,
        ids,
      ])
    ).rows;
    return rows.map((row) => {
      const parsed = deviceRecordSchema.safeParse(row);
      if (!parsed.success)
        throw new Error('The device export read answered an invalid row.');
      const value = parsed.data;
      return {
        deviceId: value.device_id,
        serialNumber: value.serial_number,
        model: value.model,
        status: value.status,
        assetTag: value.asset_tag,
        annotatedLocation: value.annotated_location,
        annotatedUser: value.annotated_user,
        notes: value.notes,
        orgUnitPath: value.org_unit_path,
        lastContact: value.last_contact,
        autoUpdateThrough: value.auto_update_through,
        batteryStatus: value.battery_status,
        batteryHealth: value.battery_health,
        batteryCapacityPercent: value.battery_capacity_percent,
        batteryReportedAt: value.battery_reported_at,
        lastEntitySync: value.last_entity_sync,
      };
    });
  }

  /** The cells of one device: the edit template or the stored report columns of the job. */
  private async cells(
    record: ExportDeviceRecord,
    context: JobStepContext,
  ): Promise<string[]> {
    if (purposeOf(context.options) === 'report')
      return reportCells(
        reportColumns(context.options),
        record,
        freshnessCutoff('device', this.now().getTime()),
      );
    // A Sheet writes RAW values, so its rows skip the formula tab (design section 6, step 1). A
    // value that the import would read as a guarded cell keeps it, so the row reads as unedited.
    const values = await editValues(record);
    const raw = formatOf(context.options) === 'sheet';
    return values.map((value) =>
      raw && deviceEditUnescapeCell(value) === value
        ? value
        : deviceEditEscapeCell(value),
    );
  }
}

/** The header row of one export file, from the jobConfig options. */
type ExportHeaders = (
  options: Readonly<Record<string, unknown>>,
) => readonly string[];

/**
 * `aggregateDataset`: join every buildExport batch file into `export.csv` (design 5.7). Every
 * export type shares this step. The type gives the header row and the byte limit.
 */
export class ExportFileJoinStep implements JobBatchSingleStep {
  private readonly headersOf: ExportHeaders;
  private readonly maxBytes: number;

  constructor(headersOf: ExportHeaders, maxBytes: number) {
    this.headersOf = headersOf;
    this.maxBytes = maxBytes;
  }

  async run(
    context: JobStepContext,
    files: JobStepFiles,
  ): Promise<JobStepArrays> {
    const headers = this.headersOf(context.options);
    const maxBytes = this.maxBytes;
    const writer = createCsvWriter();
    let rows = 0;
    let columns = 0;
    let tooLarge = false;
    // The file streams the header and then the cells of every batch file in batch order, under
    // today's cap (design 5.7, slice 9a scope item 3).
    const source = async function* (): AsyncIterable<Uint8Array> {
      const header = Buffer.from(
        `${writer.start()}${writer.row(headers)}`,
        'utf8',
      );
      // A header above the cap is too large too, and the store would answer its own fault.
      if (writer.bytes > maxBytes) {
        tooLarge = true;
        throw new Error('The export file exceeds its size limit.');
      }
      yield header;
      for (let batch = 0; batch < files.batches(BUILD_EXPORT); batch += 1) {
        const file = await files.result(BUILD_EXPORT, batch);
        if (file === null)
          throw new Error('The export batch result file is missing.');
        // A batch above its file limit gives each of its users `export-too-large`. One such
        // entry ends the whole export with the same reason, and the store drops the staging file,
        // so no published file misses users (user export design section 12, card S5-B5).
        if (file.failure.some(tooLargeEntry)) {
          tooLarge = true;
          throw new Error('The export batch exceeds its file limit.');
        }
        for (const item of file.success) {
          const cells = cellsOf(item);
          if (cells === null) continue;
          rows += 1;
          columns = Math.max(columns, cells.length);
          const line = Buffer.from(writer.row(cells), 'utf8');
          // The cap check runs before the yield, so the handler answers its own reason instead of
          // the store's size fault (slice 9a scope item 3).
          if (writer.bytes > maxBytes) {
            tooLarge = true;
            throw new Error('The export file exceeds its size limit.');
          }
          yield line;
        }
      }
    };
    try {
      // The file is written once, so a repeated call finds the bytes of the winner (guard G3).
      await files.store.write(
        exportPath(context.jobId, context.executionId),
        source(),
        maxBytes,
      );
    } catch (error) {
      if (tooLarge)
        return failureAnswer(AGGREGATE, { error: 'export-too-large' });
      if (!isExistingFile(error)) throw error;
    }
    return {
      success: [
        {
          [EXPORT_FILE_NAME]: {
            rows,
            columns: columns === 0 ? headers.length : columns,
            sizeBytes: writer.bytes,
          },
        },
      ],
      failure: [],
    };
  }
}

/** `writeSheet`: create and fill the one Sheet of a Sheet export (design section 6). */
class WriteSheetStep implements JobBatchSingleStep {
  private readonly dependencies: ExportJobDependencies;

  constructor(dependencies: ExportJobDependencies) {
    this.dependencies = dependencies;
  }

  async run(
    context: JobStepContext,
    files: JobStepFiles,
  ): Promise<JobStepArrays> {
    // The Sheet writes the rows of the aggregate step, so a refused or missing export file stops
    // this step before any create intent and before any Google call (review R8). The original
    // failure reason stands, so finalize records `export-too-large` and not a Sheet fault.
    const aggregate = await files.result(AGGREGATE, 0);
    if (aggregate === null)
      return failureAnswer(WRITE_SHEET, { error: 'interrupted' });
    const refused = firstFailureCode(aggregate);
    if (refused !== null) return failureAnswer(WRITE_SHEET, { error: refused });
    if (aggregate.success.length === 0)
      return failureAnswer(WRITE_SHEET, { error: 'interrupted' });
    let source: Awaited<ReturnType<JobFileStore['openRead']>>;
    try {
      source = await files.store.openRead(
        exportPath(context.jobId, context.executionId),
      );
    } catch {
      return failureAnswer(WRITE_SHEET, { error: 'interrupted' });
    }
    try {
      return await this.create(context, files, source);
    } finally {
      source.destroy();
    }
  }

  /** Create and fill the one Sheet, from the export file that `run` opened. */
  private async create(
    context: JobStepContext,
    files: JobStepFiles,
    source: AsyncIterable<Buffer>,
  ): Promise<JobStepArrays> {
    const intentPath = batchResultsRoundPath(
      context.jobId,
      context.executionId,
      WRITE_SHEET,
      context.batch,
      1,
    );
    // A intent on disk means that a create call may have run. This call creates no second Sheet
    // (design section 6, step 3, guard G4).
    if (await files.store.exists(intentPath))
      return failureAnswer(WRITE_SHEET, { error: 'interrupted' });
    const purpose = purposeOf(context.options);
    const displayId = jobDisplayIdSchema.safeParse(context.displayId);
    if (!displayId.success) throw new Error('The job holds no display ID.');
    const title = deviceExportFileName(purpose, displayId.data, 'sheet');
    const headers = headersOf(context.options);
    await files.store.writeJson(
      intentPath,
      sheetIntentSchema.parse({
        intent: 'create-sheet',
        title,
        columns: headers.length,
      }),
      DEVICE_EXPORT_MAX_BYTES,
    );
    const subject = context.options['driveSubject'];
    if (typeof subject !== 'string' || subject.length < 3)
      return failureAnswer(WRITE_SHEET, { error: 'drive-unavailable' });
    let client: ExportSheetClient;
    try {
      client = await this.client(context, subject);
    } catch {
      return failureAnswer(WRITE_SHEET, { error: 'drive-unavailable' });
    }
    try {
      const sheet = await client.createSheet(title);
      await client.setTextFormat(
        sheet.spreadsheetId,
        sheet.sheetId,
        headers.length,
      );
      const written = await client.writeRows(
        sheet.spreadsheetId,
        GOOGLE_SHEET_TAB_TITLE,
        headers.length,
        stagedRows(source),
      );
      return {
        success: [
          {
            [sheet.spreadsheetId]: {
              sheetUrl: `https://docs.google.com/spreadsheets/d/${sheet.spreadsheetId}/edit`,
              rows: Math.max(written - 1, 0),
              columns: headers.length,
            },
          },
        ],
        failure: [],
      };
    } catch {
      // Today's codes stay: a refused or failed Sheet call ends the job `sheet-write-failed`.
      return failureAnswer(WRITE_SHEET, { error: 'sheet-write-failed' });
    }
  }

  /**
   * Mint the Drive client of the person. The credential comes from the step connection read of
   * slice 6a, and the subject is the one frozen in jobConfig (design section 6).
   */
  private async client(
    context: JobStepContext,
    subject: string,
  ): Promise<ExportSheetClient> {
    const rows = await this.dependencies.database.query(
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
    return await this.dependencies.drive(
      {
        customerId: context.customerId,
        subject,
        credentialId: connection.credentialId,
        generation: connection.generation,
        envelope: connection.envelope,
      },
      context.signal,
    );
  }
}

/** The `outputs` block of the export type (design 5.7, slice 9a scope item 3). */
function exportOutputs(context: {
  jobId: string;
  executionId: string;
  displayId: string;
  options: Readonly<Record<string, unknown>>;
  stepResults: ReadonlyMap<JobStepName, JobStepArrays>;
}): Record<string, unknown> {
  const file =
    context.stepResults.get(AGGREGATE)?.success[0]?.[EXPORT_FILE_NAME];
  const parsed = exportFileSchema.safeParse(file);
  if (!parsed.success) return {};
  const format = formatOf(context.options);
  const sheet = sheetSchema.safeParse(
    context.stepResults.get(WRITE_SHEET)?.success[0] === undefined
      ? null
      : Object.values(
          context.stepResults.get(WRITE_SHEET)?.success[0] ?? {},
        )[0],
  );
  return {
    exportPath: exportPath(context.jobId, context.executionId),
    // A Sheet export keeps the file with a null size, as the released Sheet file did (decision F).
    sizeBytes: format === 'sheet' ? null : parsed.data.sizeBytes,
    rows: sheet.success ? sheet.data.rows : parsed.data.rows,
    columns: parsed.data.columns,
    sheetUrl: sheet.success ? sheet.data.sheetUrl : null,
  };
}

/** The rows of `export.csv`, the header first, as the Sheet writes them (design section 6). */
async function* stagedRows(
  stream: AsyncIterable<Buffer>,
): AsyncIterable<readonly string[]> {
  const reader = createCsvReader();
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    for (const record of reader.push(decoder.decode(chunk, { stream: true })))
      yield record.cells;
  }
  for (const record of reader.push(decoder.decode())) yield record.cells;
  for (const record of reader.end()) yield record.cells;
}

/** The first failure code of one step answer, or null when the answer holds no failure. */
function firstFailureCode(arrays: JobStepArrays): string | null {
  for (const entry of arrays.failure) {
    const value = Object.values(entry)[0];
    if (typeof value === 'object' && value !== null && 'error' in value)
      return typeof value.error === 'string' ? value.error : 'interrupted';
  }
  return null;
}

/** Whether one failure entry of a batch result carries the `export-too-large` reason. */
function tooLargeEntry(item: JobItem): boolean {
  return Object.values(item).some(
    (value) =>
      typeof value === 'object' &&
      value !== null &&
      'error' in value &&
      (value as { error?: unknown }).error === 'export-too-large',
  );
}

/** One failure answer of a single step, keyed by its step name, with the reason code. */
function failureAnswer(
  step: JobStepName,
  value: { error: string },
): JobStepArrays {
  return { success: [], failure: [{ [step]: value }] };
}

/** True when the store refused a second write of one path. */
function isExistingFile(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'JOB_FILE_EXISTS'
  );
}

/** The purpose of one export job (design section 1). */
function purposeOf(
  options: Readonly<Record<string, unknown>>,
): 'edit' | 'report' {
  const parsed = jobExportPurposeSchema.safeParse(options['purpose']);
  if (!parsed.success) throw new Error('The export purpose is invalid.');
  return parsed.data;
}

/** The format of one export job (design section 1). */
function formatOf(options: Readonly<Record<string, unknown>>): 'csv' | 'sheet' {
  return options['format'] === 'sheet' ? 'sheet' : 'csv';
}

/** The headers of one export file: the template or the stored report columns. */
function headersOf(
  options: Readonly<Record<string, unknown>>,
): readonly string[] {
  if (purposeOf(options) === 'edit') return DEVICE_EDIT_TEMPLATE_HEADERS;
  return reportColumns(options).map(
    (field) => DEVICE_REPORT_FIELD_LABELS[field],
  );
}

/** The stored report columns of one export job, in their order. */
function reportColumns(
  options: Readonly<Record<string, unknown>>,
): readonly DeviceReportFieldId[] {
  const columns = options['columns'];
  if (!Array.isArray(columns))
    throw new Error('The export job holds no report columns.');
  const parsed = z.array(z.string()).safeParse(columns);
  if (!parsed.success)
    throw new Error('The export job holds no report columns.');
  return parsed.data as DeviceReportFieldId[];
}

/** A timestamp of a device row as ISO 8601 UTC text. */
function timestampText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const stamp = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(stamp.getTime()))
    throw new Error('The device export row holds no timestamp.');
  return stamp.toISOString();
}

/** A timestamp that the device row always holds. */
function requiredTimestampText(value: unknown): string {
  const text = timestampText(value);
  if (text === null)
    throw new Error('The device export row holds no timestamp.');
  return text;
}

/** The battery text of one device row. The row read keeps a reported battery complete. */
function batteryOf(record: ExportDeviceRecord): DeviceBattery {
  if (record.batteryStatus !== 'reported')
    return { status: record.batteryStatus };
  if (record.batteryHealth === null || record.batteryReportedAt === null)
    throw new Error('The device export row holds no battery.');
  return {
    status: 'reported',
    health: record.batteryHealth,
    capacityPercent: record.batteryCapacityPercent,
    reportedAt: requiredTimestampText(record.batteryReportedAt),
  };
}

/**
 * The ten values of one edit row, without the formula tab: the template columns and the row
 * checksum. The checksum covers each value as the file holds it, so a row with a `[read only]` cell
 * reads as unedited too (design section 5, item 4).
 */
async function editValues(record: ExportDeviceRecord): Promise<string[]> {
  const values = [
    record.deviceId,
    record.serialNumber,
    record.model,
    // Google's status value, not the grid label (design section 5, item 3).
    record.status,
    record.assetTag,
    record.annotatedLocation,
    record.annotatedUser,
    record.notes,
    record.orgUnitPath,
  ].map((value) => deviceEditFileValue(value ?? ''));
  const [deviceId, , , status, ...fields] = values;
  const [
    annotatedAssetId,
    annotatedLocation,
    annotatedUser,
    notes,
    orgUnitPath,
  ] = fields;
  const checksum = await deviceEditRowChecksum({
    deviceId,
    status,
    annotatedAssetId,
    annotatedLocation,
    annotatedUser,
    notes,
    orgUnitPath,
  });
  return [...values, checksum];
}

/** The report row of one device: the grid columns of the contract. */
function reportRow(record: ExportDeviceRecord, cutoff: Date): DeviceRow {
  const lastEntitySync = requiredTimestampText(record.lastEntitySync);
  return {
    deviceId: record.deviceId,
    serialNumber: record.serialNumber,
    model: record.model,
    assetTag: record.assetTag,
    orgUnitPath: record.orgUnitPath,
    lastContact: timestampText(record.lastContact),
    autoUpdateThrough: record.autoUpdateThrough,
    annotatedLocation: record.annotatedLocation,
    annotatedUser: record.annotatedUser,
    notes: record.notes,
    status: record.status,
    battery: batteryOf(record),
    lastEntitySync,
    stale: new Date(lastEntitySync).getTime() < cutoff.getTime(),
  };
}

/** The cells of one report row: the stored columns in their order, with the guard of a report. */
function reportCells(
  columns: readonly DeviceReportFieldId[],
  record: ExportDeviceRecord,
  cutoff: Date,
): string[] {
  const row = reportRow(record, cutoff);
  return columns.map((field) =>
    deviceEditEscapeCell(
      deviceReportFileValue(deviceReportCellText(field, row)),
    ),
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

/** The rendered cells of one buildExport success entry, or null for another shape. */
function cellsOf(item: JobItem): string[] | null {
  const parsed = cellsSchema.safeParse(item[deviceIdOf(item)]);
  return parsed.success ? parsed.data.cells : null;
}
