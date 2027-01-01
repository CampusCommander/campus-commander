import * as z from 'zod';
import {
  createCsvReader,
  freshnessCutoff,
  JOB_BATCH_INPUT_MAX_BYTES,
  matchUserEditHeaders,
  USER_IMPORT_ADMINISTRATOR_WARNING,
  USER_IMPORT_REJECTION_TEXTS,
  USER_IMPORT_SPLIT_ROW_TEXTS,
  userAttributeEntries,
  userAttributeKey,
  userEditAttributeAnswer,
  userEditCanonicalPath,
  userEditChecksumIsWellFormed,
  userEditColumns,
  userEditCurrentStatusCell,
  userEditNewStatusAnswer,
  userEditOrgUnitAnswer,
  userEditRowChecksum,
  userEditUnguardCell,
  userEditUserIdAnswer,
  userEditUserIdCell,
  userImportJobOptionsSchema,
  userImportOutsideAccessText,
  userImportUnitRejectionText,
  userRowSchema,
  type UserAttributeField,
  type UserAttributeScalar,
  type UserCustomSchemas,
  type UserEditAttributeMapping,
  type UserEditCellKind,
  type UserEditFixedColumnKey,
  type UserImportChange,
  type UserImportJobOptions,
  type UserImportReason,
  type UserImportRejection,
} from '@campus/application-contracts';
import {
  batchPath,
  JobFileExistsError,
  type JobFileStore,
} from '@campus/job-files';
import {
  IMPORT_FILE_NAME,
  ImportSourceStep,
  readSourceRecords,
  SOURCE_RECORDS_MAX_BYTES,
  sourceRecordChunks,
  type ImportSourceRules,
  type RejectionReason,
  type SourceRecord,
} from './device-import-steps';
import type {
  JobBatchPlan,
  JobBatchSingleStep,
  JobCacheStep,
  JobExternalStep,
  JobItem,
  JobOutputsContext,
  JobPlanContext,
  JobStepArrays,
  JobStepContext,
  JobTypeDefinition,
} from './job-types';
import {
  userCache,
  userStatesFetch,
  type SyncStepDependencies,
  type UserStatesReader,
} from './sync-job-types';
import { readFault } from './user-export-steps';

/**
 * The parts of the user import validation
 * (`docs/superpowers/specs/2026-12-24-user-export-import-design.md`, sections 2, 5, 6, and 12): the
 * file, the batches, and the refresh. No job type holds them yet.
 *
 * The record files, the batch files, and the EntityCache hold personal data. No error and no log line
 * holds a cell, a name, or an email address, and the answer of `readSource` holds counts.
 */

/** What the parts need. They take no Drive client, so a Drive source stops before each call. */
export interface UserImportDependencies extends SyncStepDependencies {
  readonly reader: UserStatesReader;
  /** The cap of one source that the source step writes itself. */
  readonly maxBytes?: number;
}

/**
 * The most bytes of one batch file. A start value: S5-W2b sizes it, and the validation runs one
 * batch call at a time (eng-lead ruling R88).
 */
export const USER_IMPORT_BATCH_MAX_BYTES = 16 * 1024 ** 2;

/** The parts that a user import type holds beside its own `selectStale` and `validateRows`. */
export function userImportParts(dependencies: UserImportDependencies) {
  const { database } = dependencies;
  return {
    handlers: {
      readSource: sourceStep(dependencies),
      fetchFromApi: {
        ...userStatesFetch(dependencies, dependencies.reader),
        input: 'selectStale',
        pick: (value) => value['stale'] === true,
      } satisfies JobExternalStep,
      updateEntityCache: userCache({
        ...dependencies,
        // The cache write sends the values of users, so PostgreSQL can quote one in its error.
        database: {
          async query(sql, values) {
            try {
              return await database.query(sql, values);
            } catch (error) {
              throw readFault(error, 'The user import could not store users.');
            }
          },
        },
      }) satisfies JobCacheStep,
    },
    plan: planBatches,
  };
}

/** The header of each fixed column. A reason names its column with it. */
const FIXED_HEADERS = new Map(
  userEditColumns([]).map(({ key, header }) => [key, header]),
);

/**
 * The header row of one user file. Each number is the place of a column in the cells of a record, in
 * the record files and in the batch files too.
 */
export interface UserImportHeader {
  /** The fixed columns. Only Sync all rows accepts a file without Checksum. */
  readonly fixed: Readonly<
    Record<Exclude<UserEditFixedColumnKey, 'checksum'>, number> & {
      checksum?: number;
    }
  >;
  /** Each key column in file order. The attribute is null when the categories hold none. */
  readonly attributes: readonly UserEditAttributeMapping[];
  /** The column with a blank header. A second one refuses the file. */
  readonly blank: number | undefined;
  /** Whether the template does not know a column. The column with a blank header counts. */
  readonly hasUnknown: boolean;
  /** How the guard of each cell reads. */
  readonly kinds: readonly UserEditCellKind[];
  readonly warnings: readonly string[];
}

/**
 * Read a header row with the frozen categories of the job. `validateRows` reads the header row of
 * `upload.csv` with it again, because no record holds the header.
 */
export function readUserImportHeader(
  headers: readonly string[],
  { mode, categories }: Pick<UserImportJobOptions, 'mode' | 'categories'>,
): { ok: true; header: UserImportHeader } | { ok: false; reason: string } {
  const columns = userEditColumns(categories);
  const answer = matchUserEditHeaders(headers, columns, mode);
  if (!answer.ok) return answer;
  const { match } = answer;
  const kindOf = new Map(columns.map(({ key, kind }) => [key, kind]));
  const kinds = headers.map((): UserEditCellKind => 'text');
  // The template holds no column of a removed attribute, so its cells stay `text`.
  for (const { key, index } of [...match.columns, ...match.attributes])
    kinds[index] = kindOf.get(key) ?? 'text';
  return {
    ok: true,
    header: {
      fixed: Object.fromEntries(
        match.columns.map(({ key, index }) => [key, index]),
      ) as UserImportHeader['fixed'],
      attributes: match.attributes,
      blank: match.unknown.find(({ header }) => header.trim() === '')?.index,
      hasUnknown: match.unknown.length > 0,
      kinds,
      warnings: match.warnings,
    },
  };
}

/** One reason of a refused row. A blank cell gives no submitted value. */
function refusal(
  code: UserImportRejection,
  column: UserEditFixedColumnKey | null,
  cell: string,
  reason: string,
): RejectionReason {
  return {
    code,
    column: column === null ? null : (FIXED_HEADERS.get(column) ?? null),
    submittedValue: cell.trim() === '' ? null : cell,
    reason,
  };
}

/**
 * The rules of a user file for one run. The source step reads the header row before each other row,
 * so `matchHeaders` sets the places that the later rules read.
 */
function userSourceRules(options: UserImportJobOptions): ImportSourceRules {
  let header!: UserImportHeader;
  let keptColumns: ReadonlySet<number>;
  return {
    matchHeaders(headers) {
      const answer = readUserImportHeader(headers, options);
      if (!answer.ok) return answer;
      header = answer.header;
      const { fixed, attributes, kinds, warnings } = header;
      keptColumns = new Set([
        ...[fixed.name, fixed.primaryEmail, fixed.newStatus, fixed.orgUnitPath],
        ...attributes
          .filter(({ attribute }) => attribute !== null)
          .map(({ index }) => index),
        // Without this cell, each row reads as a row that a spreadsheet split.
        ...(fixed.checksum === undefined ? [] : [fixed.checksum]),
      ]);
      return {
        ok: true,
        warnings,
        // Each guard goes here, once. No later step removes one.
        cellsOf: ({ cells }) =>
          cells.map((cell, index) => userEditUnguardCell(cell, kinds[index])),
      };
    },
    rowId(cells) {
      const cell = cells[header.fixed.userId];
      const answer = userEditUserIdAnswer(cell);
      return answer.answer === 'user'
        ? { cell, id: answer.userId }
        : {
            cell,
            id: null,
            reason: refusal(answer.code, 'userId', cell, answer.reason),
          };
    },
    repeatedId: (cell) =>
      refusal(
        'user-id-duplicate',
        'userId',
        cell,
        USER_IMPORT_REJECTION_TEXTS['user-id-duplicate'],
      ),
    checksum: {
      cell(cells) {
        const { checksum } = header.fixed;
        return checksum === undefined ? '' : cells[checksum].trim();
      },
      isWellFormed: userEditChecksumIsWellFormed,
      hash: (cells) =>
        userEditRowChecksum({
          userId: cells[header.fixed.userId],
          newStatus: cells[header.fixed.newStatus],
          orgUnitPath: cells[header.fixed.orgUnitPath],
          // The export hashed a removed attribute too.
          attributes: header.attributes.map(({ key, index }) => [
            key,
            cells[index],
          ]),
        }),
    },
    get keptColumns() {
      return keptColumns;
    },
    /**
     * A spreadsheet that splits a row at another sign moves the later cells of the row to the right.
     * Each value then stands under the header of another column. Both tests read the file alone, so
     * they tell nothing about a user.
     *
     * The second test finds a split at `/`, because each unit path starts with that sign. An own
     * column can hold the cell that the split adds, so no cell stands under a blank header. The limit:
     * a split at `:`, `;`, `|`, or a backslash can leave the unit cell filled, and the test misses it.
     */
    async checkCells(cells) {
      const { blank, hasUnknown, fixed } = header;
      const reasons: RejectionReason[] = [];
      const outside = blank === undefined ? '' : cells[blank];
      if (outside.trim() !== '')
        reasons.push(
          refusal(
            'value-damaged',
            null,
            outside,
            USER_IMPORT_SPLIT_ROW_TEXTS.outsideColumns,
          ),
        );
      const unit = cells[fixed.orgUnitPath];
      if (hasUnknown && unit.trim() === '')
        reasons.push(
          refusal(
            'value-damaged',
            'orgUnitPath',
            unit,
            USER_IMPORT_SPLIT_ROW_TEXTS.blankUnit,
          ),
        );
      return reasons;
    },
    identity: (cells) => ({
      userName: cells[header.fixed.name],
      primaryEmail: cells[header.fixed.primaryEmail],
    }),
  };
}

/** The options of the job. The categories are the ones of the upload. */
function optionsOf(
  options: Readonly<Record<string, unknown>>,
): UserImportJobOptions {
  const parsed = userImportJobOptionsSchema.safeParse(options);
  if (!parsed.success)
    throw new Error('The options of the user import are invalid.');
  return parsed.data;
}

/** One of the two record files of `readSource`. */
const recordsPath = (
  { jobId, executionId }: Pick<JobPlanContext, 'jobId' | 'executionId'>,
  file: 0 | 1,
) => batchPath(jobId, executionId, 'readSource', file);

/**
 * `readSource`: the shared source step with the rules of a user file. `batch1.json` then holds the
 * warnings and the refused rows of `batch0.json`, so a report page passes no candidate (design section
 * 12). A retry that finds the first file alone writes the second one.
 */
function sourceStep({
  database,
  cipher,
  maxBytes,
}: UserImportDependencies): JobBatchSingleStep {
  const source = new ImportSourceStep(
    { database, cipher, maxBytes },
    async ({ options }) => userSourceRules(optionsOf(options)),
  );
  return {
    async run(context, files) {
      const answer = await source.run(context, files);
      const report = recordsPath(context, 1);
      if (answer.success.length > 0 && !(await files.store.exists(report)))
        await files.store.write(
          report,
          sourceRecordChunks(
            reportRecords(files.store, recordsPath(context, 0)),
          ),
          SOURCE_RECORDS_MAX_BYTES,
        );
      return answer;
    },
  };
}

/** The records of one file without its candidates. */
async function* reportRecords(
  store: Pick<JobFileStore, 'openRead'>,
  path: string,
): AsyncGenerator<SourceRecord> {
  for await (const record of readSourceRecords(store, path))
    if (record.k !== 'candidate') yield record;
}

/**
 * The batches of `selectStale`: each candidate once, in file order. One batch is in memory at a time,
 * because the candidates of a large file do not fit. A row above the byte limit is a batch of its own.
 *
 * The record file never changes, so a repeated call plans the same batches and keeps each file that an
 * earlier call wrote.
 */
async function planBatches(context: JobPlanContext): Promise<JobBatchPlan> {
  const { jobId, executionId, batchSize, store } = context;
  const counts: number[] = [];
  let users: JobItem[] = [];
  /** The bytes of the items, with one byte beside each for a comma or for the line end. */
  let bytes = 0;
  const fileOf = (items: readonly JobItem[]) => ({
    batch: counts.length,
    users: items,
  });
  const writeBatch = async () => {
    try {
      await store.writeJson(
        batchPath(jobId, executionId, 'selectStale', counts.length),
        fileOf(users),
        JOB_BATCH_INPUT_MAX_BYTES,
      );
    } catch (error) {
      if (!(error instanceof JobFileExistsError)) throw error;
    }
    counts.push(users.length);
    users = [];
    bytes = 0;
  };
  for await (const record of readSourceRecords(
    store,
    recordsPath(context, 0),
  )) {
    if (record.k !== 'candidate') continue;
    const { deviceId: userId, row, cells } = record;
    const item: JobItem = { [userId]: { row, cells } };
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (
      users.length === batchSize ||
      (users.length > 0 &&
        JSON.stringify(fileOf([])).length + bytes + size >
          USER_IMPORT_BATCH_MAX_BYTES)
    )
      await writeBatch();
    users.push(item);
    bytes += size;
  }
  if (users.length > 0) await writeBatch();
  return { counts, groups: null };
}

/** The type key of the user import validation. S5-B7 registers it. */
export const USER_IMPORT_VALIDATE_TYPE = 'userImportValidate';

/**
 * The batch calls of one validation that run at one time (design section 12, eng-lead ruling
 * R88). One 16 MiB batch and the finalize of another import fit the worker container memory.
 */
export const USER_IMPORT_VALIDATE_CONCURRENCY = 1;

/** One candidate per batch, as S5-W2a plans it. */
const SELECT_STALE = 'selectStale';
const FETCH_FROM_API = 'fetchFromApi';
const UPDATE_ENTITY_CACHE = 'updateEntityCache';
const VALIDATE_ROWS = 'validateRows';
const READ_SOURCE = 'readSource';

/**
 * The stale read. One statement holds the read screen and the stamp, so both see one state of the
 * database. A hidden, an unknown, and a removed user give no row, so each reads `stale: false`.
 */
const USER_STALE_SQL = `SELECT u.user_id AS "userId"
  FROM unnest($3::text[]) AS k(user_id)
  JOIN cc.users u ON u.customer_id=$1 AND u.user_id=k.user_id AND u.removed_at IS NULL
  JOIN cc.screen_job_batch_scope($1,$2,COALESCE((
    SELECT jsonb_agg(jsonb_build_object('id',a.user_id,'entity','user',
        'actions',ARRAY['users:read']::text[],'path',p.org_unit_path))
      FROM unnest($3::text[]) AS a(user_id)
      LEFT JOIN cc.users p ON p.customer_id=$1 AND p.user_id=a.user_id),'[]'::jsonb)) AS s
    ON s.item_id=u.user_id AND NOT s.outside
  WHERE u.last_entity_sync < $4::timestamptz`;

/**
 * The live rows of one validation batch. One statement holds the read screen, the live user row,
 * and the write and bulk-action screens, so every answer sees one state of the database.
 */
const USER_VALIDATE_SQL = `WITH batch AS (
    SELECT k.user_id, k.ordinal
      FROM unnest($3::text[]) WITH ORDINALITY AS k(user_id,ordinal)
  ), live AS (
    SELECT b.user_id, b.ordinal,
      u.primary_email, u.full_name, u.org_unit_path, u.suspended, u.archived,
      u.custom_schemas, u.last_entity_sync
      FROM batch b
      JOIN cc.users u ON u.customer_id=$1 AND u.user_id=b.user_id AND u.removed_at IS NULL
      JOIN cc.screen_job_batch_scope($1,$2,COALESCE((
        SELECT jsonb_agg(jsonb_build_object('id',a.user_id,'entity','user',
            'actions',ARRAY['users:read']::text[],'path',p.org_unit_path))
          FROM batch a
          LEFT JOIN cc.users p ON p.customer_id=$1 AND p.user_id=a.user_id),'[]'::jsonb)) AS r
        ON r.item_id=u.user_id AND NOT r.outside
  ), write_screen AS MATERIALIZED (
    SELECT s.item_id, s.outside
      FROM cc.screen_job_batch_scope($1,$2,COALESCE((
        SELECT jsonb_agg(jsonb_build_object('id',l.user_id,'entity','user',
            'actions',ARRAY['users:write']::text[],'path',l.org_unit_path))
          FROM live l),'[]'::jsonb)) AS s
  ), bulk_screen AS MATERIALIZED (
    SELECT s.item_id, s.outside
      FROM cc.screen_job_batch_scope($1,$2,COALESCE((
        SELECT jsonb_agg(jsonb_build_object('id',l.user_id,'entity','user',
            'actions',ARRAY['users:bulk-actions']::text[],'path',l.org_unit_path))
          FROM live l),'[]'::jsonb)) AS s
  )
  SELECT l.user_id AS "userId",
    l.primary_email AS "primaryEmail",
    l.full_name AS "fullName",
    l.org_unit_path AS "orgUnitPath",
    l.suspended AS "suspended",
    l.archived AS "archived",
    l.custom_schemas AS "customSchemas",
    l.last_entity_sync AS "lastEntitySync",
    w.outside AS "writeOutside",
    k.outside AS "bulkOutside"
    FROM live l
    LEFT JOIN write_screen w ON w.item_id=l.user_id
    LEFT JOIN bulk_screen k ON k.item_id=l.user_id
    ORDER BY l.ordinal`;

/** The live organization unit paths of the customer. */
const USER_UNITS_SQL = `SELECT org_unit_path AS "orgUnitPath"
  FROM cc.org_units
  WHERE customer_id=$1 AND removed_at IS NULL
  ORDER BY org_unit_path`;

/** The destination screen of the unit test. */
const USER_DESTINATION_SQL =
  'SELECT item_id AS "itemId",outside FROM cc.screen_job_batch_scope($1,$2,$3::jsonb)';

/** The account protection of the rows with a status or organization unit change. */
const USER_PROTECTION_SQL = `WITH person AS MATERIALIZED (
  SELECT p.id,p.permission_version FROM cc.job_executions e
    JOIN cc.jobs j ON j.job_id=e.job_id
    JOIN cc.application_principals p ON p.id=e.run_subject
    WHERE e.execution_id=$2 AND j.customer_id=$1)
SELECT u.user_id AS "userId",u.connection_account AS "connectionAccount",
    u.google_role AS "googleRole"
  FROM person CROSS JOIN LATERAL
    cc.user_protection(person.id,person.permission_version,$3::jsonb) u
  JOIN cc.users live ON live.customer_id=$1 AND live.user_id=u.user_id
    AND live.removed_at IS NULL`;

/** One time of the database as ISO 8601 UTC text. */
const storedTime = z.union([
  z.date().transform((time) => time.toISOString()),
  z.iso.datetime({ offset: true }),
]);

const storedIdSchema = z.strictObject({ userId: z.string().min(1) });
const storedRowSchema = z.strictObject({
  userId: z.string().min(1),
  primaryEmail: userRowSchema.shape.primaryEmail,
  fullName: userRowSchema.shape.fullName,
  orgUnitPath: userRowSchema.shape.orgUnitPath,
  suspended: z.boolean(),
  archived: z.boolean(),
  customSchemas: userRowSchema.shape.customSchemas,
  lastEntitySync: storedTime,
  writeOutside: z.boolean(),
  bulkOutside: z.boolean(),
});
type StoredRow = z.infer<typeof storedRowSchema>;
const unitRowSchema = z.strictObject({
  orgUnitPath: userRowSchema.shape.orgUnitPath,
});
const protectionRowSchema = z.strictObject({
  userId: z.string().min(1),
  connectionAccount: z.boolean(),
  googleRole: z.enum(['super', 'delegated']).nullable(),
});
type ProtectionRow = z.infer<typeof protectionRowSchema>;
const destinationRowSchema = z.strictObject({
  itemId: z.string().min(1),
  outside: z.boolean(),
});
const sourceEntrySchema = z.strictObject({
  rows: z.number().int().min(0),
  unchanged: z.number().int().min(0),
  candidates: z.number().int().min(0),
  rejected: z.number().int().min(0),
  rejectedReasons: z.number().int().min(0),
  warnings: z.number().int().min(0),
  records: z.string(),
});

/** The identifier of one batch item. */
function userIdOf(item: JobItem): string {
  return Object.keys(item)[0] as string;
}

/** The value of one batch item. */
function valueOf(item: JobItem): Readonly<Record<string, unknown>> {
  return Object.values(item)[0] as Readonly<Record<string, unknown>>;
}

/** One reason of a refused row in `validateRows`. A blank cell gives no submitted value. */
function rowReason(
  code: UserImportRejection,
  column: string | null,
  cell: string,
  text: string,
): UserImportReason {
  return {
    code,
    column,
    submittedValue: cell.trim() === '' ? null : cell,
    text,
  };
}

/** The header text of one fixed column. */
function fixedHeader(key: UserEditFixedColumnKey): string {
  return FIXED_HEADERS.get(key) ?? key;
}

/** The rows of a batch with a failed refresh, as `fetchFromApi` answered them. */
function fetchOutcome(read: JobStepArrays | null): {
  readIds: Set<string>;
  failedIds: Set<string>;
} {
  const failedIds = new Set(
    (read?.failure ?? []).flatMap((entry) => Object.keys(entry)),
  );
  const readIds = new Set([
    ...(read?.success ?? []).flatMap((entry) => Object.keys(entry)),
    ...failedIds,
  ]);
  return { readIds, failedIds };
}

/** The current value of one attribute through `userAttributeEntries`. */
function currentAttributeValue(
  raw: unknown,
  field: UserAttributeField,
): Extract<UserImportChange, { type: 'attribute' }>['currentValue'] {
  if (raw === undefined || raw === null) return null as never;
  const list = Array.isArray(raw) ? raw : [raw];
  const values = list.map((entry) => {
    const readable = userAttributeEntries([entry], field);
    return readable.length === 1 ? readable[0].canonical : entry;
  });
  return (Array.isArray(raw) ? values : values[0]) as never;
}

/** The new value of one attribute in the form of `userAttributeRowValueSchema`. */
function newAttributeValue(
  values: readonly UserAttributeScalar[],
  field: UserAttributeField,
): UserAttributeScalar | UserAttributeScalar[] | null {
  if (values.length === 0) return null;
  return field.multiValued ? [...values] : values[0];
}

/** The stored value of one attribute, with own-property reads only. */
function storedAttributeRaw(
  customSchemas: UserCustomSchemas,
  attribute: { schemaName: string; field: UserAttributeField },
): unknown {
  if (!Object.hasOwn(customSchemas, attribute.schemaName)) return undefined;
  const category = customSchemas[attribute.schemaName];
  if (
    category === null ||
    typeof category !== 'object' ||
    Array.isArray(category)
  )
    return undefined;
  if (!Object.hasOwn(category, attribute.field.fieldName)) return undefined;
  return (category as Record<string, unknown>)[attribute.field.fieldName];
}

/** The one statement of `selectStale`. */
class UserSelectStaleStep implements JobExternalStep {
  private readonly dependencies: UserImportDependencies;
  private readonly now: () => Date;

  constructor(dependencies: UserImportDependencies, now: () => Date) {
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
    const ids = group.map(userIdOf);
    const cutoff = freshnessCutoff('user', this.now().getTime());
    let rows: readonly unknown[];
    try {
      rows = (
        await this.dependencies.database.query(USER_STALE_SQL, [
          context.customerId,
          context.executionId,
          ids,
          cutoff,
        ])
      ).rows;
    } catch (error) {
      throw readFault(error, 'The user import stale read failed.');
    }
    const staleIds = new Set<string>();
    for (const row of rows) {
      const parsed = storedIdSchema.safeParse(row);
      if (!parsed.success)
        throw new Error('The user import stale read answered an invalid row.');
      staleIds.add(parsed.data.userId);
    }
    return {
      success: group.map((item) => {
        const id = userIdOf(item);
        return { [id]: { stale: staleIds.has(id) } };
      }),
      failure: [],
    };
  }
}

/** The file row and the identity cells of a refused row. */
interface RowCells {
  row: number;
  cells: readonly string[];
  userName: string;
  primaryEmail: string;
}

function rowCellsOf(item: JobItem, header: UserImportHeader): RowCells {
  const value = valueOf(item);
  const row = Number(value['row']);
  const cells = Array.isArray(value['cells'])
    ? (value['cells'] as unknown[]).map((cell) =>
        typeof cell === 'string' ? cell : '',
      )
    : [];
  if (!Number.isInteger(row) || row < 2)
    throw new Error('The user import batch holds an invalid row.');
  return {
    row,
    cells,
    userName: cells[header.fixed.name] ?? '',
    primaryEmail: cells[header.fixed.primaryEmail] ?? '',
  };
}

/** The file row of `upload.csv` with the frozen categories of the job. */
async function readUploadHeader(
  context: JobStepContext,
  options: UserImportJobOptions,
): Promise<{ header: UserImportHeader; cells: readonly string[] }> {
  const store = context.store;
  if (store === undefined)
    throw new Error('The user import header could not be read.');
  let stream;
  try {
    stream = await store.openRead(options.source.path);
  } catch (error) {
    throw readFault(error, 'The user import header could not be read.');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const reader = createCsvReader();
  let cells: readonly string[] | null = null;
  const take = (records: readonly { cells: readonly string[] }[]) => {
    for (const record of records) {
      if (cells === null) cells = record.cells;
    }
  };
  try {
    for await (const chunk of stream) {
      take(reader.push(decoder.decode(chunk, { stream: true })));
      if (cells !== null) break;
    }
    if (cells === null)
      take([...reader.push(decoder.decode()), ...reader.end()]);
  } catch (error) {
    throw readFault(error, 'The user import header could not be read.');
  }
  if (cells === null)
    throw new Error('The user import header could not be read.');
  const answer = readUserImportHeader(cells, options);
  if (!answer.ok) throw new Error('The user import header could not be read.');
  return { header: answer.header, cells };
}

/** One row of a validation batch, in the middle of the tests of the order table. */
interface RowWork {
  readonly id: string;
  readonly identity: RowCells;
  readonly userIdCell: string;
  readonly statusCell: string;
  readonly unitCell: string;
  readonly stored: StoredRow;
  readonly read: boolean;
  /** The reasons of tests 4 to 6, in the order of the table. */
  readonly reasons: UserImportReason[];
  /** Where the attribute reasons start, so a late unit refusal keeps its place. */
  readonly attributeReasonStart: number;
  readonly statusChange: {
    currentValue: 'active' | 'suspended';
    newValue: 'active' | 'suspended';
  } | null;
  readonly changes: UserImportChange[];
  /** The matched live unit path, or the cell when no unit matches. */
  unitDestination: string | null;
  readonly unitMatched: boolean;
  unitChange: { currentValue: string; newValue: string } | null;
}

/** The end of a batch row before tests 4 to 7. */
interface RowEnd {
  readonly id: string;
  readonly identity: RowCells;
  readonly read: boolean;
  readonly reasons: readonly UserImportReason[];
}

/** The one statement of `validateRows` and the tests of the order table. */
class UserValidateRowsStep implements JobExternalStep {
  private readonly dependencies: UserImportDependencies;

  constructor(dependencies: UserImportDependencies) {
    this.dependencies = dependencies;
  }

  rounds(items: readonly JobItem[]): readonly (readonly JobItem[])[] {
    return items.length === 0 ? [] : [items];
  }

  async sendRound(
    group: readonly JobItem[],
    context: JobStepContext,
  ): Promise<JobStepArrays> {
    const options = optionsOf(context.options);
    const { header, cells: headerCells } = await readUploadHeader(
      context,
      options,
    );
    const ids = group.map(userIdOf);
    const { readIds, failedIds } = fetchOutcome(
      await context.result(FETCH_FROM_API),
    );
    const stored = new Map<string, StoredRow>();
    let rowValues: readonly unknown[];
    try {
      rowValues = (
        await this.dependencies.database.query(USER_VALIDATE_SQL, [
          context.customerId,
          context.executionId,
          ids,
        ])
      ).rows;
    } catch (error) {
      throw readFault(error, 'The user import read failed.');
    }
    for (const raw of rowValues) {
      const parsed = storedRowSchema.safeParse(raw);
      if (!parsed.success)
        throw new Error('The user import read answered an invalid row.');
      if (stored.has(parsed.data.userId))
        throw new Error('The user import read answered an invalid row.');
      stored.set(parsed.data.userId, parsed.data);
    }
    let unitValues: readonly unknown[];
    try {
      unitValues = (
        await this.dependencies.database.query(USER_UNITS_SQL, [
          context.customerId,
        ])
      ).rows;
    } catch (error) {
      throw readFault(
        error,
        'The user import could not read the organization units.',
      );
    }
    const parsedUnits: string[] = [];
    for (const row of unitValues) {
      const unit = unitRowSchema.safeParse(row);
      if (!unit.success)
        throw new Error(
          'The user import could not read the organization units.',
        );
      parsedUnits.push(unit.data.orgUnitPath);
    }
    const liveUnits: readonly string[] = parsedUnits;
    const liveByPath = new Map<string, string>();
    const liveByCanonical = new Map<string, string>();
    for (const path of liveUnits) {
      if (!liveByPath.has(path)) liveByPath.set(path, path);
      const canonical = userEditCanonicalPath(path);
      if (!liveByCanonical.has(canonical)) liveByCanonical.set(canonical, path);
    }
    const ends: RowEnd[] = [];
    const works: RowWork[] = [];
    const needsProtection: string[] = [];
    const destinationItems: Record<string, unknown>[] = [];

    for (const item of group) {
      const id = userIdOf(item);
      const identity = rowCellsOf(item, header);
      const userIdCell = userEditUserIdCell(id);
      const storedRow = stored.get(id);
      if (storedRow === undefined) {
        ends.push({
          id,
          identity,
          read: false,
          reasons: [
            rowReason(
              'user-unknown',
              fixedHeader('userId'),
              userIdCell,
              USER_IMPORT_REJECTION_TEXTS['user-unknown'],
            ),
          ],
        });
        continue;
      }
      if (failedIds.has(id)) {
        ends.push({
          id,
          identity,
          read: readIds.has(id),
          reasons: [
            rowReason(
              'current-values-unavailable',
              null,
              '',
              USER_IMPORT_REJECTION_TEXTS['current-values-unavailable'],
            ),
          ],
        });
        continue;
      }
      if (storedRow.writeOutside || storedRow.bulkOutside) {
        const permission = storedRow.writeOutside
          ? 'users:write'
          : 'users:bulk-actions';
        ends.push({
          id,
          identity,
          read: false,
          reasons: [
            rowReason(
              'outside-write-access',
              null,
              '',
              userImportOutsideAccessText(permission, storedRow.orgUnitPath),
            ),
          ],
        });
        continue;
      }
      const reasons: UserImportReason[] = [];
      const changes: UserImportChange[] = [];
      const statusCell = identity.cells[header.fixed.newStatus] ?? '';
      const unitCell = identity.cells[header.fixed.orgUnitPath] ?? '';
      let statusChange: RowWork['statusChange'] = null;
      const statusAnswer = userEditNewStatusAnswer(statusCell);
      if (statusAnswer.answer === 'refused') {
        reasons.push(
          rowReason(
            statusAnswer.code,
            fixedHeader('newStatus'),
            statusCell,
            statusAnswer.reason,
          ),
        );
      } else if (statusAnswer.answer === 'assign') {
        if (storedRow.archived) {
          reasons.push(
            rowReason(
              'status-archived',
              fixedHeader('newStatus'),
              statusCell,
              USER_IMPORT_REJECTION_TEXTS['status-archived'],
            ),
          );
        } else {
          const currentStatus = userEditCurrentStatusCell({
            suspended: storedRow.suspended,
            archived: false,
          }) as 'ACTIVE' | 'SUSPENDED';
          if (currentStatus !== statusAnswer.value) {
            const currentValue = currentStatus.toLowerCase() as
              | 'active'
              | 'suspended';
            const newValue = statusAnswer.value.toLowerCase() as
              | 'active'
              | 'suspended';
            statusChange = { currentValue, newValue };
            changes.push({ type: 'status', currentValue, newValue });
          }
        }
      }
      const unitAnswer = userEditOrgUnitAnswer(unitCell, storedRow.orgUnitPath);
      let unitDestination: string | null = null;
      let unitMatched = false;
      if (unitAnswer.answer === 'refused') {
        reasons.push(
          rowReason(
            unitAnswer.code,
            fixedHeader('orgUnitPath'),
            unitCell,
            unitAnswer.reason,
          ),
        );
      } else if (unitAnswer.answer === 'assign') {
        const canonical = userEditCanonicalPath(unitAnswer.value);
        const exact = liveByPath.get(unitAnswer.value);
        const matched = exact ?? liveByCanonical.get(canonical);
        unitMatched = matched !== undefined;
        unitDestination = matched ?? unitAnswer.value;
      }
      const blankChecksum =
        header.fixed.checksum !== undefined &&
        (identity.cells[header.fixed.checksum] ?? '').trim() === '';
      const attributeReasonStart = reasons.length;
      for (const mapping of header.attributes) {
        const attribute = mapping.attribute;
        if (attribute === null) continue;
        const cell = identity.cells[mapping.index] ?? '';
        const answer = userEditAttributeAnswer(
          cell,
          attribute,
          storedRow.customSchemas,
          blankChecksum,
        );
        if (answer.answer === 'refused') {
          reasons.push(
            rowReason(
              answer.code,
              headerCells[mapping.index] ?? mapping.key,
              cell,
              answer.reason,
            ),
          );
          continue;
        }
        if (answer.answer === 'keep') continue;
        const raw = storedAttributeRaw(storedRow.customSchemas, attribute);
        const change: Extract<UserImportChange, { type: 'attribute' }> = {
          type: 'attribute',
          attribute: userAttributeKey(
            attribute.schemaName,
            attribute.field.fieldName,
          ),
          label: attribute.field.displayName,
          currentValue: currentAttributeValue(raw, attribute.field),
          newValue:
            answer.answer === 'clear'
              ? null
              : newAttributeValue(answer.value, attribute.field),
        };
        changes.push(change);
      }
      const work: RowWork = {
        id,
        identity,
        userIdCell,
        statusCell,
        unitCell,
        stored: storedRow,
        read: readIds.has(id),
        reasons,
        attributeReasonStart,
        statusChange,
        changes,
        unitDestination,
        unitMatched,
        unitChange: null,
      };
      works.push(work);
      if (unitAnswer.answer === 'assign' && unitDestination !== null) {
        destinationItems.push({
          id,
          entity: 'user',
          actions: ['users:write'],
          path: storedRow.orgUnitPath,
          destination: unitDestination,
        });
      }
    }

    if (destinationItems.length > 0) {
      let rows: readonly unknown[];
      try {
        rows = (
          await this.dependencies.database.query(USER_DESTINATION_SQL, [
            context.customerId,
            context.executionId,
            JSON.stringify(destinationItems),
          ])
        ).rows;
      } catch (error) {
        throw readFault(error, 'The user import read failed.');
      }
      const outside = new Map<string, boolean>();
      for (const raw of rows) {
        const parsed = destinationRowSchema.safeParse(raw);
        if (!parsed.success)
          throw new Error('The user import read answered an invalid row.');
        if (outside.has(parsed.data.itemId))
          throw new Error('The user import read answered an invalid row.');
        outside.set(parsed.data.itemId, parsed.data.outside);
      }
      if (rows.length !== destinationItems.length)
        throw new Error('The user import read answered an invalid row.');
      for (const work of works) {
        if (work.unitDestination === null) continue;
        const isOutside = outside.get(work.id);
        if (isOutside === undefined)
          throw new Error('The user import read answered an invalid row.');
        if (isOutside) {
          work.reasons.splice(
            work.attributeReasonStart,
            0,
            rowReason(
              'org-unit-outside',
              fixedHeader('orgUnitPath'),
              work.unitCell,
              USER_IMPORT_REJECTION_TEXTS['org-unit-outside'],
            ),
          );
          work.unitDestination = null;
        } else if (!work.unitMatched) {
          work.reasons.splice(
            work.attributeReasonStart,
            0,
            rowReason(
              'org-unit-unknown',
              fixedHeader('orgUnitPath'),
              work.unitCell,
              userImportUnitRejectionText(work.unitDestination),
            ),
          );
          work.unitDestination = null;
        } else {
          const currentValue = work.stored.orgUnitPath;
          const newValue = work.unitDestination;
          if (
            userEditCanonicalPath(currentValue) !==
            userEditCanonicalPath(newValue)
          ) {
            work.unitChange = { currentValue, newValue };
            work.changes.unshift({ type: 'org-unit', currentValue, newValue });
          }
        }
      }
    }

    for (const work of works) {
      if (work.statusChange !== null || work.unitChange !== null)
        needsProtection.push(work.id);
    }
    // Rebuild the change order: status first, then the unit, then the attributes in file order.
    for (const work of works) {
      const status = work.changes.filter((change) => change.type === 'status');
      const unit = work.changes.filter((change) => change.type === 'org-unit');
      const attributes = work.changes.filter(
        (change) => change.type === 'attribute',
      );
      work.changes.splice(
        0,
        work.changes.length,
        ...status,
        ...unit,
        ...attributes,
      );
    }

    const protections = new Map<string, ProtectionRow>();
    if (needsProtection.length > 0) {
      let rows: readonly unknown[];
      try {
        rows = (
          await this.dependencies.database.query(USER_PROTECTION_SQL, [
            context.customerId,
            context.executionId,
            JSON.stringify(needsProtection.map((userId) => ({ userId }))),
          ])
        ).rows;
      } catch (error) {
        throw readFault(error, 'The user import read failed.');
      }
      const expected = new Set(needsProtection);
      for (const raw of rows) {
        const parsed = protectionRowSchema.safeParse(raw);
        if (!parsed.success || !expected.has(parsed.data.userId))
          throw new Error('The user import read answered an invalid row.');
        if (protections.has(parsed.data.userId))
          throw new Error('The user import read answered an invalid row.');
        protections.set(parsed.data.userId, parsed.data);
      }
    }

    const success: JobItem[] = [];
    const failure: JobItem[] = [];
    for (const end of ends) {
      failure.push({
        [end.id]: {
          error: 'row-rejected',
          row: end.identity.row,
          read: end.read,
          userName: end.identity.userName,
          primaryEmail: end.identity.primaryEmail,
          reasons: end.reasons,
          observedAt: null,
        },
      });
    }
    for (const work of works) {
      const protection = needsProtection.includes(work.id)
        ? protections.get(work.id)
        : undefined;
      if (needsProtection.includes(work.id) && protection === undefined) {
        failure.push({
          [work.id]: {
            error: 'row-rejected',
            row: work.identity.row,
            read: false,
            userName: work.identity.userName,
            primaryEmail: work.identity.primaryEmail,
            reasons: [
              rowReason(
                'user-unknown',
                fixedHeader('userId'),
                work.userIdCell,
                USER_IMPORT_REJECTION_TEXTS['user-unknown'],
              ),
            ],
            observedAt: null,
          },
        });
        continue;
      }
      if (protection !== undefined && protection.connectionAccount) {
        if (work.statusChange !== null)
          work.reasons.push(
            rowReason(
              'account-protected',
              fixedHeader('newStatus'),
              work.statusCell,
              USER_IMPORT_REJECTION_TEXTS['account-protected'],
            ),
          );
        if (work.unitChange !== null)
          work.reasons.push(
            rowReason(
              'account-protected',
              fixedHeader('orgUnitPath'),
              work.unitCell,
              USER_IMPORT_REJECTION_TEXTS['account-protected'],
            ),
          );
      }
      const role =
        protection !== undefined &&
        (work.statusChange?.newValue === 'suspended' ||
          work.unitChange !== null)
          ? protection.googleRole
          : null;
      const warnings = role !== null ? [USER_IMPORT_ADMINISTRATOR_WARNING] : [];
      if (work.reasons.length > 0) {
        failure.push({
          [work.id]: {
            error: 'row-rejected',
            row: work.identity.row,
            read: work.read,
            userName: work.identity.userName,
            primaryEmail: work.identity.primaryEmail,
            reasons: work.reasons,
            observedAt: work.stored.lastEntitySync,
          },
        });
        continue;
      }
      success.push({
        [work.id]: {
          row: work.identity.row,
          read: work.read,
          userName: work.stored.fullName,
          primaryEmail: work.stored.primaryEmail,
          orgUnitPath: work.stored.orgUnitPath,
          googleRole: role,
          changes: work.changes,
          warnings,
          observedAt: work.stored.lastEntitySync,
        },
      });
    }
    // Keep the batch order of the file in both arrays.
    const order = new Map(group.map((item, index) => [userIdOf(item), index]));
    const sort = (items: JobItem[]) =>
      items.sort(
        (left, right) =>
          (order.get(userIdOf(left)) ?? 0) - (order.get(userIdOf(right)) ?? 0),
      );
    sort(success);
    sort(failure);
    return { success, failure };
  }
}

/** One kept change of a validated row: status fields or a move without its paths. */
type KeptChange =
  | { type: 'status'; currentValue: string; newValue: string }
  | { type: 'org-unit' };

/** What `finalize` keeps of one validated row. */
function userImportKeepItem(item: JobItem): JobItem {
  const id = userIdOf(item);
  const value = valueOf(item);
  const changes = Array.isArray(value['changes'])
    ? (value['changes'] as UserImportChange[])
    : [];
  let attributeChanges = 0;
  const compact: KeptChange[] = [];
  for (const change of changes) {
    if (change === null || typeof change !== 'object') continue;
    if (change.type === 'attribute') {
      attributeChanges += 1;
    } else if (change.type === 'status') {
      compact.push({
        type: 'status',
        currentValue: change.currentValue,
        newValue: change.newValue,
      });
    } else if (change.type === 'org-unit') {
      compact.push({ type: 'org-unit' });
    }
  }
  const rawWarnings = value['warnings'];
  const warnings = Array.isArray(rawWarnings)
    ? rawWarnings.length
    : typeof rawWarnings === 'number'
      ? rawWarnings
      : 0;
  const googleRole =
    typeof value['googleRole'] === 'string' ? value['googleRole'] : null;
  const read = value['read'] === true;
  const observedAt =
    typeof value['observedAt'] === 'string' ? value['observedAt'] : '';
  const suspended = compact.some(
    (change) => change.type === 'status' && change.newValue === 'suspended',
  );
  let name: string | undefined;
  if (suspended) {
    const userName =
      typeof value['userName'] === 'string' ? value['userName'] : '';
    const primaryEmail =
      typeof value['primaryEmail'] === 'string' ? value['primaryEmail'] : '';
    const display = userName === '' ? primaryEmail : userName;
    name = [...display].slice(0, 256).join('');
  }
  return {
    [id]: {
      row: value['row'],
      attributeChanges,
      changes: compact,
      googleRole,
      warnings,
      read,
      observedAt,
      ...(name === undefined ? {} : { name }),
    },
  } as JobItem;
}

/** What `finalize` keeps of one refused row. */
function userImportKeepFailure(item: JobItem): JobItem {
  const value = valueOf(item);
  if (!('reasons' in value)) return item;
  return {
    [userIdOf(item)]: {
      error: value['error'],
      row: value['row'],
      read: value['read'],
      observedAt: value['observedAt'],
    },
  } as JobItem;
}

/** The source entry of `readSource`, parsed, or undefined. */
function sourceEntryOf(context: JobOutputsContext) {
  const raw =
    context.stepResults.get(READ_SOURCE)?.success[0]?.[IMPORT_FILE_NAME];
  const parsed = sourceEntrySchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** The `outputs` object of a validation job. */
function userImportOutputs(
  context: JobOutputsContext,
): Record<string, unknown> {
  const options = optionsOf(context.options);
  const sourceEntry = sourceEntryOf(context);
  const result = context.stepResults.get(VALIDATE_ROWS);
  const success = result?.success ?? [];
  const failure = result?.failure ?? [];
  let proposed = 0;
  let noChangeNeeded = 0;
  let staleUsersRead = 0;
  let oldestMs: number | null = null;
  let oldest: string | null = null;
  let warnings = sourceEntry?.warnings ?? 0;
  let changes = 0;
  let attributeChanges = 0;
  let attributeUsers = 0;
  let moves = 0;
  let reactivations = 0;
  let suspensions = 0;
  let googleAdministrators = 0;
  let suspendedAdministrators = 0;
  const suspendedNames: string[] = [];
  const observe = (value: Readonly<Record<string, unknown>>) => {
    if (value['read'] === true) staleUsersRead += 1;
    const observedAt =
      typeof value['observedAt'] === 'string' ? value['observedAt'] : null;
    if (observedAt === null) return;
    const time = Date.parse(observedAt);
    if (Number.isNaN(time)) return;
    if (oldestMs === null || time < oldestMs) {
      oldestMs = time;
      oldest = observedAt;
    }
  };
  for (const item of success) {
    const value = valueOf(item);
    const attrs =
      typeof value['attributeChanges'] === 'number'
        ? value['attributeChanges']
        : 0;
    const compact = Array.isArray(value['changes'])
      ? (value['changes'] as { type?: unknown; newValue?: unknown }[])
      : [];
    let statusChange: string | null = null;
    let unitChange = false;
    for (const change of compact) {
      if (change === null || typeof change !== 'object') continue;
      if (change.type === 'org-unit') unitChange = true;
      else if (change.type === 'status')
        statusChange =
          typeof change.newValue === 'string' ? change.newValue : null;
    }
    const hasChanges = attrs > 0 || compact.length > 0;
    if (hasChanges) proposed += 1;
    else noChangeNeeded += 1;
    changes += attrs + compact.length;
    attributeChanges += attrs;
    if (attrs > 0) attributeUsers += 1;
    if (unitChange) moves += 1;
    if (statusChange === 'active') reactivations += 1;
    if (statusChange === 'suspended') suspensions += 1;
    const role =
      typeof value['googleRole'] === 'string' ? value['googleRole'] : null;
    if (role !== null) googleAdministrators += 1;
    if (statusChange === 'suspended' && role !== null)
      suspendedAdministrators += 1;
    if (statusChange === 'suspended' && suspendedNames.length < 10) {
      const name = typeof value['name'] === 'string' ? value['name'] : '';
      suspendedNames.push(name);
    }
    const rowWarnings = value['warnings'];
    if (typeof rowWarnings === 'number') warnings += rowWarnings;
    else if (Array.isArray(rowWarnings)) warnings += rowWarnings.length;
    observe(value);
  }
  let refusedCount = 0;
  for (const item of failure) {
    const value = valueOf(item);
    if (value['error'] === 'row-rejected') refusedCount += 1;
    observe(value);
  }
  const answered = success.length + refusedCount;
  const counts =
    sourceEntry !== undefined && answered === sourceEntry.candidates
      ? {
          rows: sourceEntry.rows,
          unchanged: sourceEntry.unchanged,
          noChangeNeeded,
          proposed,
          rejected: sourceEntry.rejected + refusedCount,
        }
      : null;
  const refusalEntry = context.stepResults.get(READ_SOURCE)?.failure[0]?.[
    IMPORT_FILE_NAME
  ] as { code?: unknown; text?: unknown } | undefined;
  const refusal =
    typeof refusalEntry?.code === 'string'
      ? {
          code: refusalEntry.code,
          text: typeof refusalEntry.text === 'string' ? refusalEntry.text : '',
        }
      : null;
  return {
    counts,
    refresh: { staleUsersRead, oldestObservedAt: oldest },
    summary: {
      changes,
      attributeChanges,
      attributeUsers,
      moves,
      reactivations,
      suspensions,
      googleAdministrators,
      suspendedAdministrators,
      suspendedNames,
    },
    warnings,
    refusal,
    source: {
      name: options.source.name,
      sizeBytes: options.source.sizeBytes,
      mode: options.mode,
    },
  };
}

/** The per-batch index of `validateRows` (design section 12, R13). */
function userImportStepIndex(
  context: JobOutputsContext,
): Record<string, unknown> {
  return {
    version: 1,
    batches: (context.resultBatches ?? []).map((batch) => {
      let firstRow: number | null = null;
      let changes = 0;
      let warnings = 0;
      for (const item of batch.success) {
        const value = valueOf(item);
        const row = value['row'];
        if (typeof row === 'number' && (firstRow === null || row < firstRow))
          firstRow = row;
        const attrs =
          typeof value['attributeChanges'] === 'number'
            ? value['attributeChanges']
            : 0;
        const compact = Array.isArray(value['changes'])
          ? value['changes'].length
          : 0;
        changes += attrs + compact;
        const rowWarnings = value['warnings'];
        if (typeof rowWarnings === 'number') warnings += rowWarnings;
        else if (Array.isArray(rowWarnings)) warnings += rowWarnings.length;
      }
      for (const item of batch.failure) {
        const value = valueOf(item);
        const row = value['row'];
        if (typeof row === 'number' && (firstRow === null || row < firstRow))
          firstRow = row;
      }
      return {
        firstRow,
        changes,
        rejected: batch.failure.length,
        warnings,
      };
    }),
  };
}

/** The status of a validation job from its counts. */
function userImportStatus(
  _arrays: JobStepArrays,
  outputs: Record<string, unknown>,
): 'completed' | 'completed-with-errors' {
  const counts = outputs['counts'];
  const proposed =
    typeof counts === 'object' && counts !== null
      ? Number((counts as Record<string, unknown>)['proposed'] ?? 0)
      : 0;
  const rejected =
    typeof counts === 'object' && counts !== null
      ? Number((counts as Record<string, unknown>)['rejected'] ?? 0)
      : 0;
  return proposed === 0 && rejected > 0 ? 'completed-with-errors' : 'completed';
}

/** One kept row in `results.json`: its row number and whether it proposes a change. */
function userImportResultItem(item: JobItem): JobItem {
  const value = valueOf(item);
  const attrs =
    typeof value['attributeChanges'] === 'number'
      ? value['attributeChanges']
      : 0;
  const compact = Array.isArray(value['changes']) ? value['changes'].length : 0;
  return {
    [userIdOf(item)]: {
      row: value['row'],
      proposes: attrs + compact > 0,
    },
  } as JobItem;
}

/**
 * The user import validation job type. S5-B7 registers it with the route. Its parts come from
 * S5-W2a; this definition adds the stale read, the row tests, and the end of the job.
 */
export function userImportJobTypes(
  dependencies: UserImportDependencies,
): JobTypeDefinition[] {
  const parts = userImportParts(dependencies);
  return [
    {
      type: USER_IMPORT_VALIDATE_TYPE,
      dataKey: 'users',
      batchConcurrency: USER_IMPORT_VALIDATE_CONCURRENCY,
      itemActions: null,
      before: [READ_SOURCE],
      steps: [SELECT_STALE, FETCH_FROM_API, UPDATE_ENTITY_CACHE, VALIDATE_ROWS],
      resultStep: VALIDATE_ROWS,
      handlers: {
        [READ_SOURCE]: parts.handlers.readSource,
        [SELECT_STALE]: new UserSelectStaleStep(
          dependencies,
          dependencies.now ?? (() => new Date()),
        ),
        [FETCH_FROM_API]: parts.handlers.fetchFromApi,
        [UPDATE_ENTITY_CACHE]: parts.handlers.updateEntityCache,
        [VALIDATE_ROWS]: new UserValidateRowsStep(dependencies),
      },
      plan: parts.plan,
      outputs: userImportOutputs,
      stepIndex: userImportStepIndex,
      status: userImportStatus,
      keepItem: userImportKeepItem,
      keepFailure: userImportKeepFailure,
      resultItem: userImportResultItem,
    },
  ];
}
