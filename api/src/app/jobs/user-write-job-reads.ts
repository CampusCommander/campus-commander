import { z } from 'zod';
import {
  JOB_BATCH_INPUT_MAX_BYTES,
  USER_IMPORT_FAILED_OUTCOMES,
  USER_IMPORT_PAGE_SIZE,
  jobAccountOutcomeSchema,
  jobBatchOutcomeSchema,
  jobFailureSchema,
  jsonDictionarySchema,
  userAccountFailureText,
  userAccountJobItemSchema,
  userAttributeStoredValue,
  userAttributeWireValue,
  userImportChangeRowsPageSchema,
  userImportJobItemSchema,
  userImportJobUsersSchema,
  userPasswordResetFailureText,
  userPasswordResetOutcomeSchema,
  type JobAccountOutcome,
  type JobAccountRow,
  type JobAccountRowView,
  type JobBatchOutcome,
  type UserImportJobChange,
  type UserImportJobItem,
  type UserImportJobUsers,
  type UserPasswordResetOutcome,
} from '@campus/application-contracts';
import {
  batchPath,
  batchResultsPath,
  importUsersPath,
  jobConfigPath,
  resultsPath,
  type JobFileStore,
} from '@campus/job-files';
import {
  TERMINAL_EXECUTION_STATUSES,
  maximumJobConfigBytes,
  maximumResultsFileBytes,
  recordedUserSchema,
  recordedValuesOf,
} from './job-execution-reads';
const VALUE_RESULT_STEP = 'verifyApiData';
const VALUE_RECORDED_STEP = 'updateApiData';
const VALUE_DATA_STEP = 'updateApiData';
const attributeName = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const categoryOptionsSchema = z.object({
  body: z.record(z.string(), z.unknown()).nullable(),
  changes: z.array(z.unknown()),
  fieldTypes: jsonDictionarySchema(z.string()),
  previousName: z.string().nullable(),
  scopeName: z.string().min(1),
});
const categoryConfigSchema = z.object({
  options: categoryOptionsSchema,
  data: z.unknown().optional(),
});
export type UserCategoryJobOptions = z.infer<typeof categoryOptionsSchema>;
const categoryBeforeFieldSchema = z.object({
  fieldName: z.string(),
  fieldType: z.string(),
});
function categoryBeforeFields(data: unknown): ReadonlyMap<string, string> {
  const fields = new Map<string, string>();
  if (typeof data !== 'object' || data === null) return fields;
  const categories = (data as Record<string, unknown>)['categories'];
  if (!Array.isArray(categories)) return fields;
  for (const item of categories) {
    if (typeof item !== 'object' || item === null) continue;
    for (const value of Object.values(item as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) continue;
      const before = (value as Record<string, unknown>)['before'];
      if (typeof before !== 'object' || before === null) continue;
      const beforeFields = (before as Record<string, unknown>)['fields'];
      if (!Array.isArray(beforeFields)) continue;
      for (const field of beforeFields) {
        const parsed = categoryBeforeFieldSchema.safeParse(field);
        if (parsed.success)
          fields.set(parsed.data.fieldName, parsed.data.fieldType);
      }
    }
  }
  return fields;
}
export interface UserCategoryJobConfigRead {
  readonly options: UserCategoryJobOptions;
  readonly beforeFieldTypes: ReadonlyMap<string, string>;
}
export async function readUserCategoryJobConfig(
  store: JobFileStore,
  jobId: string,
): Promise<UserCategoryJobConfigRead> {
  const parsed = categoryConfigSchema.safeParse(
    await store.readJson(jobConfigPath(jobId), maximumJobConfigBytes),
  );
  if (!parsed.success)
    throw new Error('The job config holds no category options.');
  return {
    options: parsed.data.options,
    beforeFieldTypes: categoryBeforeFields(parsed.data.data),
  };
}
export interface UserAttributeOutcome {
  outcome: JobBatchOutcome;
  failure: string | null;
  googleReason: string | null;
}
const outcomeSchema = z.object({
  outcome: jobBatchOutcomeSchema.optional(),
  error: z.string().min(1).optional(),
  reason: z.string().optional(),
  fallback: z.string().optional(),
  failure: z.string().optional(),
  googleReason: z.string().nullable().optional(),
});
const resultFileSchema = z.object({
  success: z.array(z.unknown()),
  failure: z.array(z.unknown()),
});
/** The form of `results.json`. A file of another execution is a fault. */
const endedFileSchema = (jobId: string, executionId: string) =>
  resultFileSchema.extend({
    jobId: z.literal(jobId),
    executionId: z.literal(executionId),
  });
function singleEntry<T = unknown>(value: unknown, what: string): [string, T] {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`The ${what} is not a JSON object.`);
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length !== 1)
    throw new Error(`The ${what} does not hold one key.`);
  return entries[0]! as [string, T];
}
/**
 * The outcome of one result entry of both user write types. The `error` code decides before the
 * `outcome` field, because the worker writes a cancelled user as `error` `cancelled` with
 * `outcome` `failed`.
 */
function outcomeOf(entry: z.infer<typeof outcomeSchema>): UserAttributeOutcome {
  const googleReason = entry.googleReason ?? null;
  const code = entry.error;
  if (code === 'skipped')
    return { outcome: code, failure: entry.reason ?? null, googleReason };
  if (code === 'cancelled')
    return { outcome: code, failure: null, googleReason };
  if (code === 'unknown')
    return { outcome: code, failure: entry.fallback ?? code, googleReason };
  if (code !== undefined)
    return { outcome: 'failed', failure: code, googleReason };
  if (entry.outcome === undefined)
    throw new Error('The value result entry holds no error code.');
  let failure: string | null = null;
  if (entry.outcome === 'failed' || entry.outcome === 'unknown') {
    failure = entry.fallback ?? entry.failure ?? null;
    if (failure === null || failure.length === 0)
      throw new Error('The failed value result holds no failure code.');
  } else if (entry.outcome === 'skipped') {
    failure = entry.reason ?? null;
  }
  return {
    outcome: entry.outcome,
    failure,
    googleReason,
  };
}
/** Add the outcome of each result item to a map by user. A repeated user is a fault. */
function addOutcomes(
  outcomes: Map<string, UserAttributeOutcome>,
  items: readonly unknown[],
  read: (value: unknown) => UserAttributeOutcome,
): Map<string, UserAttributeOutcome> {
  for (const item of items) {
    const [userId, value] = singleEntry(item, 'result item');
    if (outcomes.has(userId))
      throw new Error('The result file repeats a user.');
    outcomes.set(userId, read(value));
  }
  return outcomes;
}
async function readOutcomes(
  store: JobFileStore,
  path: string,
  schema: typeof resultFileSchema = resultFileSchema,
): Promise<Map<string, UserAttributeOutcome>> {
  const document = schema.parse(
    await store.readJson(path, maximumResultsFileBytes),
  );
  return addOutcomes(
    new Map(),
    [...document.success, ...document.failure],
    (value) => outcomeOf(outcomeSchema.parse(value)),
  );
}
const batchRowSchema = z.object({
  schemaName: attributeName,
  fieldName: attributeName,
  before: z.unknown().optional(),
  requested: z.unknown().optional(),
});
const batchUserSchema = z.object({
  primaryEmail: z.string().min(1).max(254),
  rows: z.array(batchRowSchema),
});
const batchSchema = z.object({
  batch: z.number().int().nonnegative(),
  users: z.array(jsonDictionarySchema(batchUserSchema)),
});
export interface UserAttributeFileRow {
  readonly ordinal: number;
  readonly userId: string;
  readonly primaryEmail: string;
  readonly schemaName: string;
  readonly fieldName: string;
  readonly before: unknown;
  readonly requested: unknown;
}
export interface UserAttributeJobConfig {
  readonly batchSize: number;
  readonly rowCount: number;
  readonly rowCountByUser: ReadonlyMap<string, number>;
  readonly recorded: ReadonlyMap<
    string,
    { orgUnitPath: string | null; name: string | null }
  > | null;
}
const configUserSchema = z.object({ rows: z.array(z.unknown()) });
const jobConfigSchema = z.object({
  batchSize: z.number().int().min(1).max(1000),
  options: z.object({ rowCount: z.number().int().nonnegative() }),
  data: z.object({
    users: z.array(jsonDictionarySchema(configUserSchema)),
    recorded: z.unknown().optional(),
  }),
});
export async function readUserAttributeJobConfig(
  store: JobFileStore,
  jobId: string,
): Promise<UserAttributeJobConfig> {
  const config = jobConfigSchema.parse(
    await store.readJson(jobConfigPath(jobId), maximumJobConfigBytes),
  );
  const rowCountByUser = new Map<string, number>();
  for (const item of config.data.users) {
    const [userId, user] = singleEntry<z.infer<typeof configUserSchema>>(
      item,
      'config user',
    );
    rowCountByUser.set(userId, user.rows.length);
  }
  return {
    batchSize: config.batchSize,
    rowCount: config.options.rowCount,
    rowCountByUser,
    recorded: recordedValuesOf(config.data.recorded, recordedUserSchema),
  };
}
export interface UserAttributeJobOutcomes {
  readonly failed: number;
  readonly byBatch: readonly (ReadonlyMap<
    string,
    UserAttributeOutcome
  > | null)[];
}
/**
 * The outcomes of each batch. While the execution runs, a user with an open read-back is Pending. A
 * terminal execution reads its `results.json` alone, as `readUserAccountRows` does. A missing file
 * and a user without an entry throw.
 */
export async function readUserAttributeJobOutcomes(
  store: JobFileStore,
  input: {
    readonly jobId: string;
    readonly executionId: string | null;
    readonly terminal: boolean;
    readonly targetCount: number;
    readonly config: UserAttributeJobConfig;
  },
): Promise<UserAttributeJobOutcomes> {
  const { jobId, executionId } = input;
  if (executionId === null || input.targetCount <= 0)
    return { failed: 0, byBatch: [] };
  const { batchSize, rowCountByUser } = input.config;
  const batchCount = Math.ceil(input.targetCount / batchSize);
  const failedRows = (
    outcomes: ReadonlyMap<string, UserAttributeOutcome>,
  ): number => {
    let rows = 0;
    for (const [userId, { outcome }] of outcomes)
      if (outcome === 'failed') rows += rowCountByUser.get(userId) ?? 0;
    return rows;
  };
  if (input.terminal) {
    const outcomes = await readOutcomes(
      store,
      resultsPath(jobId, executionId),
      endedFileSchema(jobId, executionId),
    );
    for (const userId of rowCountByUser.keys())
      if (!outcomes.has(userId))
        throw new Error('The result file holds no entry of a user.');
    return {
      failed: failedRows(outcomes),
      byBatch: Array.from({ length: batchCount }, () => outcomes),
    };
  }
  const byBatch: (Map<string, UserAttributeOutcome> | null)[] = [];
  let failed = 0;
  for (let batch = 0; batch < batchCount; batch += 1) {
    const resultPath = batchResultsPath(
      jobId,
      executionId,
      VALUE_RESULT_STEP,
      batch,
    );
    let outcomes: Map<string, UserAttributeOutcome> | null = null;
    if (await store.exists(resultPath))
      outcomes = await readOutcomes(store, resultPath);
    else {
      const recordedPath = batchResultsPath(
        jobId,
        executionId,
        VALUE_RECORDED_STEP,
        batch,
      );
      if (await store.exists(recordedPath))
        outcomes = withOpenReadBack(await readOutcomes(store, recordedPath));
    }
    byBatch.push(outcomes);
    if (outcomes !== null) failed += failedRows(outcomes);
  }
  return { failed, byBatch };
}
export async function hasUserAttributeBatch(
  store: JobFileStore,
  jobId: string,
  executionId: string,
  batch: number,
): Promise<boolean> {
  return store.exists(batchPath(jobId, executionId, VALUE_DATA_STEP, batch));
}
export async function readUserAttributeBatchRows(
  store: JobFileStore,
  jobId: string,
  executionId: string,
  batch: number,
  batchSize: number,
): Promise<UserAttributeFileRow[]> {
  const document = batchSchema.parse(
    await store.readJson(
      batchPath(jobId, executionId, VALUE_DATA_STEP, batch),
      JOB_BATCH_INPUT_MAX_BYTES,
    ),
  );
  if (document.batch !== batch)
    throw new Error('The batch file number does not match.');
  const rows: UserAttributeFileRow[] = [];
  for (const [index, item] of document.users.entries()) {
    const [userId, user] = singleEntry<z.infer<typeof batchUserSchema>>(
      item,
      'batch user',
    );
    if (userId.length < 1 || userId.length > 128)
      throw new Error('The batch user ID is invalid.');
    for (const row of user.rows)
      rows.push({
        ordinal: batch * batchSize + index,
        userId,
        primaryEmail: user.primaryEmail,
        schemaName: row.schemaName,
        fieldName: row.fieldName,
        before: row.before ?? null,
        requested: row.requested ?? null,
      });
  }
  return rows;
}
const PENDING: UserAttributeOutcome = {
  outcome: 'pending',
  failure: null,
  googleReason: null,
};
const SUCCEEDED: UserAttributeOutcome = { ...PENDING, outcome: 'succeeded' };
/**
 * The outcomes of a send step whose read-back is still open. That file does not settle an Unknown
 * user, so the user reads Pending.
 */
function withOpenReadBack(
  outcomes: Map<string, UserAttributeOutcome>,
): Map<string, UserAttributeOutcome> {
  for (const [userId, { outcome }] of outcomes)
    if (outcome === 'unknown') outcomes.set(userId, PENDING);
  return outcomes;
}
export function userAttributeOutcome(
  outcomes: ReadonlyMap<string, UserAttributeOutcome> | null,
  userId: string,
): UserAttributeOutcome {
  return outcomes?.get(userId) ?? PENDING;
}

const accountJobConfigSchema = z.object({
  batchSize: z.number().int().min(1).max(1000),
  data: z.object({
    users: z.array(userAccountJobItemSchema),
    recorded: z.unknown().optional(),
  }),
});
/** The worker writes a code on each failure entry, so an entry without one is a fault. */
const accountFailureSchema = outcomeSchema.required({ error: true });

/** The store operations that an outcome read uses. */
type OutcomeStore = Pick<JobFileStore, 'readJson' | 'exists'>;

/** The outcomes of one account result file. Its `success` list alone makes a user Succeeded. */
async function readAccountOutcomes(
  store: OutcomeStore,
  path: string,
  schema: typeof resultFileSchema = resultFileSchema,
): Promise<Map<string, UserAttributeOutcome>> {
  const document = schema.parse(
    await store.readJson(path, maximumResultsFileBytes),
  );
  return addOutcomes(
    addOutcomes(new Map(), document.success, () => SUCCEEDED),
    document.failure,
    (value) => outcomeOf(accountFailureSchema.parse(value)),
  );
}

/** The newest outcomes of one batch of a running execution, or null before its first result. */
async function readOpenAccountOutcomes(
  store: OutcomeStore,
  jobId: string,
  executionId: string,
  batch: number,
): Promise<ReadonlyMap<string, UserAttributeOutcome> | null> {
  const pathOf = (
    step: typeof VALUE_RESULT_STEP | typeof VALUE_RECORDED_STEP,
  ) => batchResultsPath(jobId, executionId, step, batch);
  if (await store.exists(pathOf(VALUE_RESULT_STEP)))
    return readAccountOutcomes(store, pathOf(VALUE_RESULT_STEP));
  if (!(await store.exists(pathOf(VALUE_RECORDED_STEP)))) return null;
  return withOpenReadBack(
    await readAccountOutcomes(store, pathOf(VALUE_RECORDED_STEP)),
  );
}

/** The failure text of one outcome, from the present account texts of the contracts. */
function failureTextOf(result: UserAttributeOutcome): string | null {
  const { outcome, failure, googleReason } = result;
  return failure === null
    ? null
    : userAccountFailureText(
        failure,
        outcome === 'failed' ? googleReason : null,
      );
}

/**
 * The result rows of one account job (S4 design section 2), in the item order of its job file. A
 * run that was refused at its start holds no batch file, so no row comes from one.
 *
 * A terminal execution reads its `results.json` alone. Every fault of a file throws, and so does a
 * user without an entry, so the caller answers 503 and never a guessed outcome.
 */
export async function readUserAccountRows(
  store: JobFileStore,
  jobId: string,
  execution: { readonly id: string; readonly terminal: boolean } | null,
): Promise<JobAccountRow[]> {
  const { batchSize, data } = accountJobConfigSchema.parse(
    await store.readJson(jobConfigPath(jobId), maximumJobConfigBytes),
  );
  const recorded = recordedValuesOf(data.recorded, recordedUserSchema);
  let outcomes: ReadonlyMap<string, UserAttributeOutcome> | null = null;
  if (execution?.terminal)
    outcomes = await readAccountOutcomes(
      store,
      resultsPath(jobId, execution.id),
      endedFileSchema(jobId, execution.id),
    );
  const rows: JobAccountRow[] = [];
  for (const [index, item] of data.users.entries()) {
    if (execution?.terminal === false && index % batchSize === 0)
      outcomes = await readOpenAccountOutcomes(
        store,
        jobId,
        execution.id,
        index / batchSize,
      );
    const [userId, entry] = Object.entries(item)[0]!;
    const result = outcomes === null ? PENDING : outcomes.get(userId);
    if (result === undefined)
      throw new Error('The result file holds no entry of a user.');
    const { outcome } = result;
    rows.push({
      operation: index + 1,
      userId,
      userName: recorded?.get(userId)?.name ?? null,
      primaryEmail: entry.primaryEmail,
      currentValue: entry.before,
      newValue: entry.after,
      outcome: jobAccountOutcomeSchema.parse(outcome),
      failureText: failureTextOf(result),
    });
  }
  return rows;
}

/** The stored reset of one job, as `cc.read_user_password_reset_job` answers it. */
const passwordResetJobSchema = z.object({
  userId: z.string(),
  userName: z.string().nullable(),
  primaryEmail: z.string(),
  outcome: userPasswordResetOutcomeSchema,
  reason: jobFailureSchema.nullable(),
});
const passwordResetOutcomes: Readonly<
  Record<UserPasswordResetOutcome, JobAccountOutcome>
> = {
  running: 'pending',
  done: 'succeeded',
  failed: 'failed',
  unknown: 'unknown',
};

/** The one result row of a password reset. It has no value on both sides, because no store holds
 * the password (S4 design section 10). */
export function userPasswordResetJobRow(stored: unknown): JobAccountRow {
  const { outcome, reason, ...user } = passwordResetJobSchema.parse(stored);
  return {
    operation: 1,
    ...user,
    currentValue: null,
    newValue: null,
    outcome: passwordResetOutcomes[outcome],
    failureText: userPasswordResetFailureText(outcome, reason),
  };
}

/** The store operations that the change row reader uses. */
type ImportRowStore = Pick<JobFileStore, 'readJson' | 'exists'>;

/** The batch row of one user import change job, as the read query of the jobs service returns it. */
export interface UserImportBatchRow {
  readonly step_name: 'updateApiData' | 'verifyApiData';
  readonly batch: number;
  readonly status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly item_count: number;
  readonly success_count: number;
  readonly failure_count: number;
  readonly skipped_count: number;
  readonly cancelled_count: number;
  readonly unknown_count: number;
  readonly expired_count: number;
}

const importBatchRowSchema = z.object({
  step_name: z.enum(['updateApiData', 'verifyApiData']),
  batch: z.coerce.number().int().min(0),
  status: z.enum(['pending', 'running', 'succeeded', 'failed', 'cancelled']),
  item_count: z.coerce.number().int().min(0),
  success_count: z.coerce.number().int().min(0),
  failure_count: z.coerce.number().int().min(0),
  skipped_count: z.coerce.number().int().min(0),
  cancelled_count: z.coerce.number().int().min(0),
  unknown_count: z.coerce.number().int().min(0),
  expired_count: z.coerce.number().int().min(0),
});

/** Parse the batch rows of one user import execution from the row shape of the database. */
export function userImportBatchRows(
  rows: readonly Record<string, unknown>[],
): UserImportBatchRow[] {
  return rows.map((row) => importBatchRowSchema.parse(row));
}

/** The SQL that reads the data and read-back batch rows of one execution. */
export const USER_IMPORT_BATCH_ROWS_SQL =
  'SELECT step_name,batch,status,item_count,success_count,failure_count,' +
  'skipped_count,cancelled_count,unknown_count,expired_count ' +
  'FROM cc.job_execution_batches ' +
  "WHERE execution_id=$1 AND step_name IN ('updateApiData','verifyApiData') " +
  'ORDER BY step_name,batch';

/** Read the strict `importUsers.json` of one change job. A missing or invalid file throws. */
export async function readUserImportUsers(
  store: Pick<JobFileStore, 'readJson'>,
  jobId: string,
): Promise<UserImportJobUsers> {
  return userImportJobUsersSchema.parse(
    await store.readJson(importUsersPath(jobId), maximumJobConfigBytes),
  );
}

const importJobConfigSchema = z.object({
  data: z.object({ users: z.array(userImportJobItemSchema) }),
});
const importBatchFileSchema = z.strictObject({
  batch: z.number().int().min(0),
  users: z.array(userImportJobItemSchema),
});
type ImportJobEntry = z.infer<typeof userImportJobItemSchema>[string];
interface ImportItem {
  readonly userId: string;
  readonly entry: ImportJobEntry;
}
function importItemOf(item: UserImportJobItem): ImportItem {
  const [userId, entry] = singleEntry<ImportJobEntry>(item, 'import job item');
  return { userId, entry };
}

/** The item order and change counts of the items must equal those of `importUsers.json`. */
function checkImportItems(
  users: UserImportJobUsers['users'],
  items: readonly ImportItem[],
  what: string,
): void {
  if (items.length !== users.length)
    throw new Error(`The ${what} holds another item count.`);
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const user = users[index]!;
    if (item.userId !== user.userId)
      throw new Error(`The ${what} is not in the import users order.`);
    if (item.entry.changes.length !== user.changes)
      throw new Error(`The ${what} holds another change count.`);
  }
}

interface ImportBatchLayout {
  readonly updates: readonly UserImportBatchRow[];
  readonly verifies: readonly UserImportBatchRow[];
  readonly starts: readonly number[];
}
/** The contiguous batch rows of one execution, in the item order of the job. */
function importBatchLayout(
  batches: readonly UserImportBatchRow[],
  userCount: number,
): ImportBatchLayout {
  const sorted = (
    step: UserImportBatchRow['step_name'],
  ): UserImportBatchRow[] =>
    batches
      .filter((row) => row.step_name === step)
      .sort((left, right) => left.batch - right.batch);
  const updates = sorted('updateApiData');
  const verifies = sorted('verifyApiData');
  if (updates.length === 0)
    throw new Error('The batch rows hold no data step.');
  const check = (rows: readonly UserImportBatchRow[]): void => {
    rows.forEach((row, index) => {
      if (row.batch !== index)
        throw new Error('The batch rows are not contiguous.');
      if (row.item_count < 1) throw new Error('The batch row holds no item.');
    });
  };
  check(updates);
  if (verifies.length > 0) {
    check(verifies);
    if (verifies.length !== updates.length)
      throw new Error('The read-back batch rows hold another batch count.');
    verifies.forEach((row, index) => {
      if (row.item_count !== updates[index]!.item_count)
        throw new Error('The read-back batch row holds another item count.');
    });
  }
  const starts: number[] = [];
  let total = 0;
  for (const row of updates) {
    starts.push(total);
    total += row.item_count;
  }
  if (total !== userCount)
    throw new Error('The batch rows do not match the import users file.');
  return { updates, verifies, starts };
}

/** The outcomes of a terminal change job, from its `results.json` alone. */
async function readImportTerminalOutcomes(
  store: ImportRowStore,
  jobId: string,
  executionId: string,
  users: UserImportJobUsers['users'],
): Promise<UserAttributeOutcome[]> {
  const outcomes = await readAccountOutcomes(
    store,
    resultsPath(jobId, executionId),
    endedFileSchema(jobId, executionId),
  );
  return users.map((user) => {
    const outcome = outcomes.get(user.userId);
    if (outcome === undefined)
      throw new Error('The result file holds no entry of a user.');
    return outcome;
  });
}

/**
 * The outcomes of the users of a running change job, in item order. A batch that ended without a
 * failure is all Succeeded without a file. A batch with a read-back result uses that file; without
 * it the `updateApiData` file stands in and an open read-back reads Pending.
 */
async function readImportRunningOutcomes(
  store: ImportRowStore,
  jobId: string,
  executionId: string,
  layout: ImportBatchLayout,
  users: UserImportJobUsers['users'],
): Promise<UserAttributeOutcome[]> {
  const outcomes: UserAttributeOutcome[] = [];
  for (let index = 0; index < layout.updates.length; index += 1) {
    const update = layout.updates[index]!;
    const verify = layout.verifies[index];
    const start = layout.starts[index]!;
    const slice = users.slice(start, start + update.item_count);
    const clean =
      verify !== undefined &&
      verify.status === 'succeeded' &&
      verify.failure_count === 0 &&
      verify.success_count === verify.item_count &&
      verify.item_count === update.item_count;
    if (clean) {
      for (let at = 0; at < slice.length; at += 1) outcomes.push(SUCCEEDED);
      continue;
    }
    let batchOutcomes: ReadonlyMap<string, UserAttributeOutcome> | null = null;
    if (!(verify === undefined && update.status === 'pending')) {
      batchOutcomes = await readOpenAccountOutcomes(
        store,
        jobId,
        executionId,
        index,
      );
    }
    if (batchOutcomes === null) {
      for (let at = 0; at < slice.length; at += 1) outcomes.push(PENDING);
      continue;
    }
    if (batchOutcomes.size !== slice.length)
      throw new Error('The result file holds another item count.');
    for (const user of slice) {
      const outcome = batchOutcomes.get(user.userId);
      if (outcome === undefined)
        throw new Error('The result file holds no entry of a user.');
      outcomes.push(outcome);
    }
  }
  return outcomes;
}

/** The executed counts and pages of one user import change job. */
export interface UserImportChangeExecution {
  readonly id: string;
  readonly terminal: boolean;
  readonly batches: readonly UserImportBatchRow[];
}
export interface UserImportChangeRowsInput {
  readonly jobId: string;
  readonly execution: UserImportChangeExecution | null;
  readonly view: JobAccountRowView;
  readonly page: number;
}
export interface UserImportExecutionCounts {
  readonly succeeded: number;
  readonly failed: number;
  readonly unknown: number;
  readonly skipped: number;
  readonly expired: number;
  readonly cancelled: number;
  readonly pending: number;
  readonly notRun: number;
}

type OutcomeCounts = Record<JobAccountOutcome | 'all', number>;
function emptyOutcomeCounts(): OutcomeCounts {
  return {
    all: 0,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    cancelled: 0,
    pending: 0,
  };
}

/**
 * The page of change rows of one user import change job (S5-B6 scope item 1). It pages by change,
 * so a user whose changes cross a page end stands on both pages with the changes of that page.
 * Every fault of a file, every mismatch of the item order, and every user without an entry throws,
 * and the caller answers 503.
 */
export async function readUserImportChangeRows(
  store: ImportRowStore,
  input: UserImportChangeRowsInput,
): Promise<z.infer<typeof userImportChangeRowsPageSchema>> {
  const users = await readUserImportUsers(store, input.jobId);
  const execution = input.execution;
  const hasBatches = execution !== null && execution.batches.length > 0;
  let configItems: ImportItem[] | null = null;
  if (!hasBatches) {
    const config = importJobConfigSchema.parse(
      await store.readJson(jobConfigPath(input.jobId), maximumJobConfigBytes),
    );
    configItems = config.data.users.map(importItemOf);
    checkImportItems(users.users, configItems, 'job config');
  }
  const layout =
    hasBatches && execution !== null
      ? importBatchLayout(execution.batches, users.users.length)
      : null;
  let outcomes: UserAttributeOutcome[];
  if (execution === null) {
    outcomes = users.users.map(() => PENDING);
  } else if (execution.terminal) {
    outcomes = await readImportTerminalOutcomes(
      store,
      input.jobId,
      execution.id,
      users.users,
    );
  } else if (layout !== null) {
    outcomes = await readImportRunningOutcomes(
      store,
      input.jobId,
      execution.id,
      layout,
      users.users,
    );
  } else {
    outcomes = users.users.map(() => PENDING);
  }
  const accountOutcomes = outcomes.map((result) =>
    jobAccountOutcomeSchema.parse(result.outcome),
  );
  const userTotals = emptyOutcomeCounts();
  const changeTotals = emptyOutcomeCounts();
  users.users.forEach((user, index) => {
    const outcome = accountOutcomes[index]!;
    userTotals[outcome] += 1;
    userTotals.all += 1;
    changeTotals[outcome] += user.changes;
    changeTotals.all += user.changes;
  });
  const entries: { index: number; start: number; end: number }[] = [];
  let viewTotal = 0;
  for (let index = 0; index < users.users.length; index += 1) {
    const outcome = accountOutcomes[index]!;
    if (
      input.view === 'failed' &&
      !USER_IMPORT_FAILED_OUTCOMES.includes(outcome)
    )
      continue;
    const count = users.users[index]!.changes;
    entries.push({ index, start: viewTotal, end: viewTotal + count });
    viewTotal += count;
  }
  const pageCount = Math.max(1, Math.ceil(viewTotal / USER_IMPORT_PAGE_SIZE));
  const page = Math.min(input.page, pageCount - 1);
  const pageStart = page * USER_IMPORT_PAGE_SIZE;
  const pageEnd = Math.min(pageStart + USER_IMPORT_PAGE_SIZE, viewTotal);
  const pageEntries = entries.filter(
    (entry) => entry.end > pageStart && entry.start < pageEnd,
  );
  const batchItems = new Map<number, readonly ImportItem[]>();
  const itemAt = async (index: number): Promise<ImportItem> => {
    if (layout === null) return configItems![index]!;
    let batch = 0;
    while (
      batch + 1 < layout.starts.length &&
      layout.starts[batch + 1]! <= index
    )
      batch += 1;
    const cached = batchItems.get(batch);
    if (cached !== undefined) return cached[index - layout.starts[batch]!]!;
    const row = layout.updates[batch]!;
    const document = importBatchFileSchema.parse(
      await store.readJson(
        batchPath(input.jobId, execution!.id, 'updateApiData', batch),
        JOB_BATCH_INPUT_MAX_BYTES,
      ),
    );
    if (document.batch !== batch)
      throw new Error('The import batch file number does not match.');
    if (document.users.length !== row.item_count)
      throw new Error('The import batch file holds another item count.');
    const items = document.users.map(importItemOf);
    const start = layout.starts[batch]!;
    checkImportItems(
      users.users.slice(start, start + row.item_count),
      items,
      'import batch file',
    );
    batchItems.set(batch, items);
    return items[index - start]!;
  };
  const rows: unknown[] = [];
  for (const entry of pageEntries) {
    const item = await itemAt(entry.index);
    const start = Math.max(0, pageStart - entry.start);
    const end = Math.min(item.entry.changes.length, pageEnd - entry.start);
    rows.push({
      userId: users.users[entry.index]!.userId,
      userName: users.users[entry.index]!.userName,
      primaryEmail: item.entry.primaryEmail,
      row: item.entry.row,
      outcome: accountOutcomes[entry.index]!,
      failureText: failureTextOf(outcomes[entry.index]!),
      changes: item.entry.changes.slice(start, end).map(importChangeValueOf),
    });
  }
  return userImportChangeRowsPageSchema.parse({
    view: input.view,
    page,
    pageCount,
    total: viewTotal,
    rows,
    totals: { users: userTotals, changes: changeTotals },
  });
}

function importChangeValueOf(change: UserImportJobChange): unknown {
  if (change.type !== 'attribute') return change;
  // The rows route shows the value in the form that the contract says, without the Google `type`
  // wrapper (card S5-B8 scope 5). A stored change whose value breaks an editor rule stays as JSON
  // instead of throwing.
  return {
    ...change,
    currentValue: userAttributeStoredValue(change.currentValue),
    newValue: userAttributeWireValue(change.newValue),
  };
}

/** Read the outcomes of one user import change execution, active or in any state. */
async function importOutcomesOfExecution(
  source: UserImportQuerySource,
  store: ImportRowStore,
  jobId: string,
  execution: { readonly id: string; readonly status: string },
  users: UserImportJobUsers['users'],
): Promise<UserAttributeOutcome[]> {
  if (TERMINAL_EXECUTION_STATUSES.has(execution.status))
    return await readImportTerminalOutcomes(store, jobId, execution.id, users);
  const rows = (await source.query(USER_IMPORT_BATCH_ROWS_SQL, [execution.id]))
    .rows;
  const batches = userImportBatchRows(rows);
  if (batches.length === 0) return users.map(() => PENDING);
  const layout = importBatchLayout(batches, users.length);
  return await readImportRunningOutcomes(
    store,
    jobId,
    execution.id,
    layout,
    users,
  );
}

/** The query handle of the executed plan counts read. */
export interface UserImportQuerySource {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/**
 * The change counts of one executed user import plan by outcome (S5-B6 scope item 2). The weight
 * of each user is its change count in `importUsers.json`; `notRun` comes from that file too.
 */
export async function userImportApplyExecutionCounts(
  source: UserImportQuerySource,
  store: ImportRowStore,
  apply: { readonly jobId: string },
): Promise<UserImportExecutionCounts> {
  const users = await readUserImportUsers(store, apply.jobId);
  const row = (
    await source.query(
      'SELECT execution_id,status FROM cc.job_executions WHERE job_id=$1 ORDER BY number DESC LIMIT 1',
      [apply.jobId],
    )
  ).rows[0];
  const outcomes: UserAttributeOutcome[] =
    row === undefined
      ? users.users.map(() => PENDING)
      : await importOutcomesOfExecution(
          source,
          store,
          apply.jobId,
          {
            id: String(row['execution_id']),
            status: String(row['status']),
          },
          users.users,
        );
  const counts = {
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
    notRun: users.notRun,
  };
  users.users.forEach((user, index) => {
    const outcome = jobAccountOutcomeSchema.parse(outcomes[index]!.outcome);
    counts[outcome] += user.changes;
  });
  return counts;
}
