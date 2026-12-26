import {
  JOB_BATCH_INPUT_MAX_BYTES,
  matchUserEditHeaders,
  USER_IMPORT_REJECTION_TEXTS,
  USER_IMPORT_SPLIT_ROW_TEXTS,
  userEditChecksumIsWellFormed,
  userEditColumns,
  userEditRowChecksum,
  userEditUnguardCell,
  userEditUserIdAnswer,
  userImportJobOptionsSchema,
  type UserEditAttributeMapping,
  type UserEditCellKind,
  type UserEditFixedColumnKey,
  type UserImportJobOptions,
  type UserImportRejection,
} from '@campus/application-contracts';
import {
  batchPath,
  JobFileExistsError,
  type JobFileStore,
} from '@campus/job-files';
import {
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
  JobPlanContext,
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
 * The most bytes of one batch file. A start value: S5-W2b measures `validateRows` with two batches of
 * this size at the same time.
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
  for (const { key, index } of [...match.columns, ...match.attributes])
    // The template holds no column of a removed attribute, so its cells stay `text`.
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
