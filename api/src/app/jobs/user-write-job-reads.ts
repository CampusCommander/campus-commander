import { z } from 'zod';
import {
  JOB_BATCH_INPUT_MAX_BYTES,
  jobAccountOutcomeSchema,
  jobBatchOutcomeSchema,
  jobFailureSchema,
  jsonDictionarySchema,
  userAccountFailureText,
  userAccountJobItemSchema,
  userPasswordResetFailureText,
  userPasswordResetOutcomeSchema,
  type JobAccountOutcome,
  type JobAccountRow,
  type JobBatchOutcome,
  type UserPasswordResetOutcome,
} from '@campus/application-contracts';
import {
  batchPath,
  batchResultsPath,
  jobConfigPath,
  resultsPath,
  type JobFileStore,
} from '@campus/job-files';
import {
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

/** The outcomes of one account result file. Its `success` list alone makes a user Succeeded. */
async function readAccountOutcomes(
  store: JobFileStore,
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
  store: JobFileStore,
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
    const { outcome, failure, googleReason } = result;
    rows.push({
      operation: index + 1,
      userId,
      userName: recorded?.get(userId)?.name ?? null,
      primaryEmail: entry.primaryEmail,
      currentValue: entry.before,
      newValue: entry.after,
      outcome: jobAccountOutcomeSchema.parse(outcome),
      failureText:
        failure === null
          ? null
          : userAccountFailureText(
              failure,
              outcome === 'failed' ? googleReason : null,
            ),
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
