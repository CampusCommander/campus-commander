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
} from './job-execution-reads';

const VALUE_RESULT_STEP = 'verifyApiData';
const VALUE_RECORDED_STEP = 'updateApiData';
const VALUE_DATA_STEP = 'updateApiData';
const attributeName = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);

const categoryOptionsSchema = z.object({
  options: z.object({
    body: z.record(z.string(), z.unknown()).nullable(),
    changes: z.array(z.unknown()),
    // The plan dictionary keeps an own `__proto__` key (user-category-plans.ts).
    fieldTypes: jsonDictionarySchema(z.string()),
    previousName: z.string().nullable(), scopeName: z.string().min(1),
  }),
});
export type UserCategoryJobOptions = z.infer<typeof categoryOptionsSchema>['options'];
export async function readUserCategoryJobOptions(store: JobFileStore, jobId: string): Promise<UserCategoryJobOptions> {
  const parsed = categoryOptionsSchema.safeParse(
    await store.readJson(jobConfigPath(jobId), maximumJobConfigBytes),
  );
  if (!parsed.success) throw new Error('The job config holds no category options.');
  return parsed.data.options;
}

interface UserOutcome {
  outcome: JobBatchOutcome;
  failure: string | null;
  googleReason: string | null;
}
const outcomeSchema = z.object({
  outcome: jobBatchOutcomeSchema,
  error: z.string().optional(),
  fallback: z.string().optional(),
  failure: z.string().optional(),
  googleReason: z.string().nullable().optional(),
});
const resultFileSchema = z.object({ success: z.array(z.unknown()), failure: z.array(z.unknown()) });

function singleEntry<T = unknown>(value: unknown, what: string): [string, T] {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`The ${what} is not a JSON object.`);
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length !== 1) throw new Error(`The ${what} does not hold one key.`);
  return entries[0]! as [string, T];
}

function outcomeOf(value: unknown): UserOutcome {
  const entry = outcomeSchema.parse(value);
  let failure: string | null = null;
  if (entry.outcome === 'failed' || entry.outcome === 'unknown') {
    failure =
      entry.error !== undefined && entry.error !== 'unknown'
        ? entry.error
        : (entry.fallback ?? (entry.error ?? entry.failure) ?? null);
    if (failure === null || failure.length === 0)
      throw new Error('The failed value result holds no failure code.');
  }
  return {
    outcome: entry.outcome,
    failure,
    googleReason: entry.googleReason ?? null,
  };
}

async function readOutcomes(store: JobFileStore, path: string): Promise<Map<string, UserOutcome>> {
  const document = resultFileSchema.parse(
    await store.readJson(path, maximumResultsFileBytes),
  );
  const outcomes = new Map<string, UserOutcome>();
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
const batchUserSchema = z.object({ primaryEmail: z.string().min(1).max(254), rows: z.array(batchRowSchema) });
const batchSchema = z.object({ batch: z.number().int().nonnegative(), users: z.array(jsonDictionarySchema(batchUserSchema)) });
type BatchRow = { ordinal: number; userId: string; primaryEmail: string; schemaName: string; fieldName: string; before: unknown; requested: unknown };

async function readBatchRows(store: JobFileStore, jobId: string, executionId: string, batch: number, batchSize: number): Promise<BatchRow[]> {
  const document = batchSchema.parse(
    await store.readJson(
      batchPath(jobId, executionId, VALUE_DATA_STEP, batch),
      JOB_BATCH_INPUT_MAX_BYTES,
    ),
  );
  if (document.batch !== batch) throw new Error('The batch file number does not match.');
  const rows: BatchRow[] = [];
  for (const [index, item] of document.users.entries()) {
    const [userId, user] = singleEntry<z.infer<typeof batchUserSchema>>(item, 'batch user');
    if (userId.length < 1 || userId.length > 128)
      throw new Error('The batch user ID is invalid.');
    const sorted = [...user.rows].sort((left, right) => {
      const a = `${left.schemaName}\u0000${left.fieldName}`;
      const b = `${right.schemaName}\u0000${right.fieldName}`;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    for (const row of sorted)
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

export interface UserAttributeRowsRead {
  readonly rows: Record<string, unknown>[];
  readonly totals: { readonly all: number; readonly failed: number };
}

export interface UserAttributeRowsInput {
  readonly jobId: string;
  readonly executionId: string | null;
  readonly targetCount: number;
  readonly view: 'all' | 'failed';
  readonly after: { readonly ordinal: number; readonly schemaName: string; readonly fieldName: string } | null;
  readonly pageSize: number;
}

const configUserSchema = z.object({ rows: z.array(z.unknown()) });
const jobConfigSchema = z.object({
  batchSize: z.number().int().min(1).max(1000),
  options: z.object({ rowCount: z.number().int().nonnegative() }),
  data: z.object({ users: z.array(jsonDictionarySchema(configUserSchema)) }),
});

/** One typed UAT page from job and result files; a fault throws for the caller's 503. */
export async function readUserAttributeRows(
  store: JobFileStore,
  input: UserAttributeRowsInput,
): Promise<UserAttributeRowsRead> {
  const config = jobConfigSchema.parse(
    await store.readJson(jobConfigPath(input.jobId), maximumJobConfigBytes),
  );
  const { rowCount } = config.options;
  const { batchSize } = config;
  const rowCountByUser = new Map<string, number>();
  for (const item of config.data.users) {
    const [userId, user] = singleEntry<z.infer<typeof configUserSchema>>(
      item,
      'config user',
    );
    rowCountByUser.set(userId, user.rows.length);
  }
  if (input.executionId === null || input.targetCount <= 0)
    return { rows: [], totals: { all: rowCount, failed: 0 } };
  const batchCount = Math.ceil(input.targetCount / batchSize);
  const outcomeMaps: (Map<string, UserOutcome> | null)[] = [];
  let failed = 0;
  for (let batch = 0; batch < batchCount; batch += 1) {
    const resultPath = batchResultsPath(
      input.jobId,
      input.executionId,
      VALUE_RESULT_STEP,
      batch,
    );
    let outcomes: Map<string, UserOutcome> | null = null;
    if (await store.exists(resultPath)) outcomes = await readOutcomes(store, resultPath);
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
    outcomeMaps.push(outcomes);
    if (outcomes !== null)
      for (const [userId, outcome] of outcomes)
        if (outcome.outcome === 'failed') failed += rowCountByUser.get(userId) ?? 0;
  }
  const { after } = input;
  const startBatch =
    after === null
      ? 0
      : Math.min(Math.floor(after.ordinal / batchSize), batchCount);
  const rows: Record<string, unknown>[] = [];
  for (let batch = startBatch; batch < batchCount; batch += 1) {
    if (rows.length > input.pageSize) break;
    const dataPath = batchPath(input.jobId, input.executionId, VALUE_DATA_STEP, batch);
    if (!(await store.exists(dataPath))) continue;
    const batchRows = await readBatchRows(
      store,
      input.jobId,
      input.executionId,
      batch,
      batchSize,
    );
    const outcomes = outcomeMaps[batch] ?? null;
    for (const row of batchRows) {
      if (
        after !== null &&
        (row.ordinal < after.ordinal ||
          (row.ordinal === after.ordinal &&
            (row.schemaName < after.schemaName ||
              (row.schemaName === after.schemaName &&
                row.fieldName <= after.fieldName))))
      )
        continue;
      const outcome = outcomes?.get(row.userId) ?? {
        outcome: 'pending',
        failure: null,
        googleReason: null,
      };
      if (input.view === 'failed' && outcome.outcome !== 'failed') continue;
      rows.push({
        ordinal: row.ordinal,
        operation: row.ordinal + 1,
        user_id: row.userId,
        primary_email: row.primaryEmail,
        schema_name: row.schemaName,
        field_name: row.fieldName,
        current_value: row.before,
        requested_value: row.requested,
        outcome: outcome.outcome,
        failure: outcome.failure,
        google_reason: outcome.googleReason,
      });
      if (rows.length > input.pageSize) break;
    }
  }
  return { rows, totals: { all: rowCount, failed } };
}