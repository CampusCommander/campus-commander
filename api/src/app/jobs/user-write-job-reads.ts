import { z } from 'zod';
import {
  JOB_BATCH_INPUT_MAX_BYTES,
  jobBatchOutcomeSchema,
  jsonDictionarySchema,
  type JobBatchOutcome,
} from '@campus/application-contracts';
import {
  batchPath,
  batchResultsPath,
  jobConfigPath,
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
  error: z.string().optional(),
  reason: z.string().optional(),
  fallback: z.string().optional(),
  failure: z.string().optional(),
  googleReason: z.string().nullable().optional(),
});
const resultFileSchema = z.object({
  success: z.array(z.unknown()),
  failure: z.array(z.unknown()),
});
function singleEntry<T = unknown>(value: unknown, what: string): [string, T] {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`The ${what} is not a JSON object.`);
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length !== 1)
    throw new Error(`The ${what} does not hold one key.`);
  return entries[0]! as [string, T];
}
function outcomeOf(value: unknown): UserAttributeOutcome {
  const entry = outcomeSchema.parse(value);
  const googleReason = entry.googleReason ?? null;
  if (entry.outcome === undefined) {
    const code = entry.error;
    if (code === undefined || code.length === 0)
      throw new Error('The value result entry holds no error code.');
    if (code === 'skipped')
      return {
        outcome: 'skipped',
        failure: entry.reason ?? null,
        googleReason,
      };
    if (code === 'cancelled' || code === 'unknown')
      return {
        outcome: code,
        failure: code === 'unknown' ? code : null,
        googleReason,
      };
    return { outcome: 'failed', failure: code, googleReason };
  }
  let failure: string | null = null;
  if (entry.outcome === 'failed' || entry.outcome === 'unknown') {
    failure =
      entry.error !== undefined && entry.error !== 'unknown'
        ? entry.error
        : (entry.fallback ?? entry.error ?? entry.failure ?? null);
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
async function readOutcomes(
  store: JobFileStore,
  path: string,
): Promise<Map<string, UserAttributeOutcome>> {
  const document = resultFileSchema.parse(
    await store.readJson(path, maximumResultsFileBytes),
  );
  const outcomes = new Map<string, UserAttributeOutcome>();
  for (const item of [...document.success, ...document.failure]) {
    const [userId, value] = singleEntry(item, 'result item');
    if (outcomes.has(userId))
      throw new Error('The batch result file repeats a user.');
    outcomes.set(userId, outcomeOf(value));
  }
  return outcomes;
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
export async function readUserAttributeJobOutcomes(
  store: JobFileStore,
  input: {
    readonly jobId: string;
    readonly executionId: string | null;
    readonly targetCount: number;
    readonly config: UserAttributeJobConfig;
  },
): Promise<UserAttributeJobOutcomes> {
  if (input.executionId === null || input.targetCount <= 0)
    return { failed: 0, byBatch: [] };
  const batchCount = Math.ceil(input.targetCount / input.config.batchSize);
  const byBatch: (Map<string, UserAttributeOutcome> | null)[] = [];
  let failed = 0;
  for (let batch = 0; batch < batchCount; batch += 1) {
    const resultPath = batchResultsPath(
      input.jobId,
      input.executionId,
      VALUE_RESULT_STEP,
      batch,
    );
    let outcomes: Map<string, UserAttributeOutcome> | null = null;
    if (await store.exists(resultPath))
      outcomes = await readOutcomes(store, resultPath);
    else {
      const recordedPath = batchResultsPath(
        input.jobId,
        input.executionId,
        VALUE_RECORDED_STEP,
        batch,
      );
      if (await store.exists(recordedPath))
        outcomes = await readOutcomes(store, recordedPath);
    }
    byBatch.push(outcomes);
    if (outcomes !== null)
      for (const [userId, outcome] of outcomes)
        if (outcome.outcome === 'failed')
          failed += input.config.rowCountByUser.get(userId) ?? 0;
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
export function userAttributeOutcome(
  outcomes: ReadonlyMap<string, UserAttributeOutcome> | null,
  userId: string,
): UserAttributeOutcome {
  return (
    outcomes?.get(userId) ?? {
      outcome: 'pending',
      failure: null,
      googleReason: null,
    }
  );
}
