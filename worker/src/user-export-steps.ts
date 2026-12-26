import {
  USER_EDIT_READ_ONLY_TOKEN,
  USER_EDIT_TEMPLATE_VERSION,
  userEditAttributeCell,
  userEditColumns,
  userEditCurrentStatusCell,
  userEditGuardCell,
  userEditHeaders,
  userEditRowChecksum,
  userEditRowWithinLimit,
  userEditUserIdCell,
  userExportJobOptionsSchema,
  userExportRowSchema,
  userReportCellText,
  userReportCellBreaks,
  userReportHeaders,
  type UserEditColumn,
  type UserEditFixedColumnKey,
  type UserExportJobOptions,
  type UserExportRow,
} from '@campus/application-contracts';
import { exportPath } from '@campus/job-files';
import { z } from 'zod';
import { BatchSlots } from './batch-slots';
import {
  DEVICE_EXPORT_MAX_BYTES,
  EXPORT_FILE_NAME,
  ExportFileJoinStep,
  type ExportJobDatabase,
} from './device-export-steps';
import type {
  JobExternalStep,
  JobItem,
  JobOutputsContext,
  JobStepArrays,
  JobStepContext,
  JobTypeDefinition,
} from './job-types';
import { entityIdOf } from './user-write-steps';

/**
 * The export job type of the Users export and import design
 * (`docs/superpowers/specs/2026-12-24-user-export-import-design.md`, sections 2 and 5). Each batch
 * reads its users at run time and keeps their cells in its result file. The join step of the device
 * export then writes `export.csv`.
 *
 * The file holds personal data. No error, no log line, and no `results.json` holds a value of a user.
 */

/** The type key of the user export job. */
export const USER_EXPORT_TYPE = 'userExport';

/**
 * The most UTF-8 bytes of `JSON.stringify(cells)` that one batch file may hold (user export design
 * section 12, card S5-B5). The join step answers `export-too-large` when a batch exceeds it. Four
 * batches at 67,108,864 bytes stopped the fresh worker for memory, so acceptance 7 halves the limit.
 */
export const USER_EXPORT_BATCH_MAX_BYTES = 33_554_432;

/**
 * The most `buildExport` batches of one worker process that hold their rows and cells, and write
 * their result files, at once (card S5-B5, acceptance 7). The fresh worker gives its container
 * 512 MiB and runs four batches together. One batch call holds its raw rows before the byte check,
 * its cells after it, and the frame's round and batch writes; the next batch call waits for a slot.
 */
export const USER_EXPORT_BUILD_CONCURRENCY = 1;

/** The actions that the requester needs at the organization unit of each user. */
const USER_EXPORT_ACTIONS = [
  'users:read',
  'users:bulk-actions',
  'users:export',
];

/** What the type needs. A test lowers the file limit. */
export interface UserExportJobDependencies {
  readonly database: ExportJobDatabase;
  readonly maxBytes?: number;
  /** The batch file limit. A test lowers it. */
  readonly batchMaxBytes?: number;
  /** The overlapping batch bound. A test sets another value. */
  readonly buildConcurrency?: number;
}

/**
 * The read of one batch. One statement holds the scope screen and the cells, so both see one state of
 * the database. The frame screens the recorded path before the step, and a user can move after that.
 * A hidden, an unknown, and a removed user give no row. The screen alone admits a removed user for a
 * requester with access to every organization unit.
 */
const USER_BATCH_SQL = `SELECT u.user_id AS "userId",u.primary_email AS "primaryEmail",
    u.org_unit_path AS "orgUnitPath",u.full_name AS "fullName",u.suspended,u.archived,
    u.last_login_time AS "lastLoginTime",u.creation_time AS "creationTime",
    u.two_step_enrolled AS "twoStepEnrolled",u.is_admin AS "isAdmin",
    u.is_delegated_admin AS "isDelegatedAdmin",u.department,u.title,
    u.custom_schemas AS "customSchemas"
  FROM unnest($3::text[]) WITH ORDINALITY k(user_id,ordinal)
  JOIN cc.users u ON u.customer_id=$1 AND u.user_id=k.user_id AND u.removed_at IS NULL
  JOIN cc.screen_job_batch_scope($1,$2,(
    SELECT jsonb_agg(jsonb_build_object('id',a.user_id,'entity','user',
        'actions',$4::text[],'path',p.org_unit_path))
      FROM unnest($3::text[]) a(user_id)
      LEFT JOIN cc.users p ON p.customer_id=$1 AND p.user_id=a.user_id)) s
    ON s.item_id=u.user_id AND NOT s.outside
  ORDER BY k.ordinal`;

/** A time of the database as ISO 8601 UTC text. */
const readTime = z
  .date()
  .transform((time) => time.toISOString())
  .nullable();
const userReadSchema = userExportRowSchema.extend({
  lastLoginTime: readTime,
  creationTime: readTime,
});

/** The success entry of `aggregateDataset`: the facts of the file. */
const exportFileSchema = z.object({
  rows: z.number().int().min(0),
  columns: z.number().int().min(0),
  sizeBytes: z.number().int().min(0),
});

/** The one definition of the user export. */
export function userExportJobTypes({
  database,
  maxBytes = DEVICE_EXPORT_MAX_BYTES,
  batchMaxBytes = USER_EXPORT_BATCH_MAX_BYTES,
  buildConcurrency = USER_EXPORT_BUILD_CONCURRENCY,
}: UserExportJobDependencies): JobTypeDefinition[] {
  const slots = new BatchSlots(buildConcurrency);
  return [
    {
      type: USER_EXPORT_TYPE,
      dataKey: 'users',
      batchConcurrency: buildConcurrency,
      itemActions: () => ({ entity: 'user', actions: USER_EXPORT_ACTIONS }),
      steps: ['buildExport'],
      resultStep: 'buildExport',
      after: ['aggregateDataset'],
      handlers: {
        buildExport: buildStep(database, batchMaxBytes, slots),
        aggregateDataset: new ExportFileJoinStep(headersOf, maxBytes),
      },
      outputs: exportOutputs,
      // The cells stay in the batch files, so results.json holds the user ID alone.
      keepItem: (item) => ({ [entityIdOf(item)]: {} }),
    },
  ];
}

/** `buildExport`: read one batch of users and render their cells. */
function buildStep(
  database: ExportJobDatabase,
  batchMaxBytes: number,
  slots: BatchSlots,
): JobExternalStep {
  return {
    rounds: (items) => (items.length === 0 ? [] : [items]),
    async sendRound(group, context) {
      // The raw rows of a batch and its cells stay in memory together, so overlapping batches wait
      // for a slot. The frame writes the batch file after this returns; the returned arrays hold
      // the cells until then.
      return await slots.run(async () => {
        const cellsOf = cellsFor(optionsOf(context.options));
        const users = await readUsers(database, context, group.map(entityIdOf));
        const arrays: JobStepArrays = { success: [], failure: [] };
        let batchBytes = 0;
        for (const item of group) {
          const userId = entityIdOf(item);
          const user = users.get(userId);
          // The frame writes the same entry for a user that its own screen puts outside. So the
          // entry does not tell a hidden user from an unknown or a removed one.
          if (user === undefined) {
            arrays.failure.push({
              [userId]: { error: 'skipped', reason: 'permission-changed' },
            });
            continue;
          }
          // The row leaves the map once its cells exist, so the batch does not keep both copies.
          users.delete(userId);
          const cells = await cellsOf(user);
          batchBytes += Buffer.byteLength(JSON.stringify(cells), 'utf8');
          // Above the limit the step stops, drops every cell, and marks each asked user, so the
          // join step ends the whole export with `export-too-large` and writes no file.
          if (batchBytes > batchMaxBytes)
            return {
              success: [],
              failure: group.map((asked) => ({
                [entityIdOf(asked)]: { error: 'export-too-large' },
              })),
            };
          arrays.success.push({ [userId]: { cells } });
        }
        return arrays;
      });
    },
  };
}

/** The live users of a batch that the requester can export now, by user ID. */
async function readUsers(
  database: ExportJobDatabase,
  { customerId, executionId }: JobStepContext,
  userIds: readonly string[],
): Promise<Map<string, UserExportRow>> {
  const { rows } = await database
    .query(USER_BATCH_SQL, [
      customerId,
      executionId,
      userIds,
      USER_EXPORT_ACTIONS,
    ])
    .catch((error: unknown) => {
      throw readFault(error, 'The user export read failed.');
    });
  return new Map(
    rows.map((row) => {
      const user = userReadSchema.safeParse(row);
      if (!user.success)
        throw new Error('The user export read answered an invalid row.');
      return [user.data.userId, user.data];
    }),
  );
}

/**
 * The error of a failed query, with a fixed text. A PostgreSQL error can quote a value of a user, so
 * its text and its details stay out. The frame reads the code: it decides whether the flow repeats the
 * batch.
 */
export function readFault(error: unknown, text: string): Error {
  const fault = new Error(text);
  return error instanceof Error && 'code' in error
    ? Object.assign(fault, { code: error.code })
    : fault;
}

/** The options of the job. They hold the columns and the categories of the request. */
function optionsOf(
  options: Readonly<Record<string, unknown>>,
): UserExportJobOptions {
  const parsed = userExportJobOptionsSchema.safeParse(options);
  if (!parsed.success)
    throw new Error('The options of the user export are invalid.');
  return parsed.data;
}

/**
 * The header row. No header takes a guard, in both purposes. With a tab in the header line, LibreOffice
 * can split each row at its guards (`docs/research/user-file-spreadsheet-round-trip.md`, "A sign in
 * every line"). `userEditHeaders` and `userReportHeaders` write the key of an attribute instead of a
 * label that is unsafe without a guard, or too long for the line.
 */
function headersOf(options: Readonly<Record<string, unknown>>): string[] {
  const job = optionsOf(options);
  return job.purpose === 'edit'
    ? userEditHeaders(job.categories)
    : userReportHeaders(job);
}

/** The function that renders one user for the purpose of the job. */
function cellsFor({
  purpose,
  columns,
  categories,
}: UserExportJobOptions): (
  user: UserExportRow,
) => string[] | Promise<string[]> {
  const editColumns = userEditColumns(categories);
  if (purpose === 'edit') return (user) => editCells(user, editColumns);
  const attributes = new Map(
    editColumns.map((column) => [`attr:${column.key}`, column]),
  );
  const shown = columns.map(
    (column): Pick<UserEditColumn, 'kind' | 'attribute'> =>
      attributes.get(column) ?? { kind: 'text', attribute: null },
  );
  return (user) => {
    const cells = columns.map((column) => {
      const text = userReportCellText(column, user);
      return userReportCellBreaks(text, columns.length)
        ? USER_EDIT_READ_ONLY_TOKEN
        : text;
    });
    return userEditRowWithinLimit(shown, cells, purpose).map((cell, index) =>
      userEditGuardCell(cell, shown[index].kind),
    );
  };
}

/** A cell with the length of a checksum. The line limit counts it before the checksum exists. */
const CHECKSUM_SPACE = `${USER_EDIT_TEMPLATE_VERSION}.${'x'.repeat(22)}`;

/** The cells of one user in the edit file. */
async function editCells(
  user: UserExportRow,
  columns: readonly UserEditColumn[],
): Promise<string[]> {
  const fixed: Record<UserEditFixedColumnKey, string> = {
    userId: userEditUserIdCell(user.userId),
    name: user.fullName ?? '',
    primaryEmail: user.primaryEmail,
    currentStatus: userEditCurrentStatusCell(user),
    newStatus: '',
    orgUnitPath: user.orgUnitPath,
    checksum: CHECKSUM_SPACE,
  };
  const row = userEditRowWithinLimit(
    columns,
    columns.map(({ key, attribute }) =>
      attribute === null
        ? fixed[key as UserEditFixedColumnKey]
        : userEditAttributeCell(user.customSchemas, attribute),
    ),
    'edit',
  );
  // The import reads the cells of the file without their guard, so the checksum covers these cells.
  const checksum = await userEditRowChecksum({
    ...fixed,
    attributes: columns.flatMap(({ key, attribute }, index) =>
      attribute === null ? [] : [[key, row[index]] as const],
    ),
  });
  return columns.map(({ key, kind }, index) =>
    userEditGuardCell(key === 'checksum' ? checksum : row[index], kind),
  );
}

/** The `outputs` block of results.json. A job without a file writes none. */
function exportOutputs({
  jobId,
  executionId,
  stepResults,
}: JobOutputsContext): Record<string, unknown> {
  const [entry]: readonly (JobItem | undefined)[] =
    stepResults.get('aggregateDataset')?.success ?? [];
  const file = exportFileSchema.safeParse(entry?.[EXPORT_FILE_NAME]);
  return file.success
    ? {
        exportPath: exportPath(jobId, executionId),
        ...file.data,
        sheetUrl: null,
      }
    : {};
}
