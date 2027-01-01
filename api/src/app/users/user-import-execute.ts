import {
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import * as z from 'zod';
import {
  USER_IMPORT_CONFIRM_PHRASE,
  USER_IMPORT_EXECUTE_LIMITS,
  currentAttributeValue,
  storedAttributeRaw,
  userAttributeEntries,
  userAttributeKey,
  userCustomSchemasSchema,
  userEditCanonicalPath,
  userImportExecuteAnswerSchema,
  userImportJobItemSchema,
  userImportJobOptionsSchema,
  userImportJobUsersSchema,
  userImportNotRunFileSchema,
  userImportStepIndexSchema,
  userRowSchema,
  type UserAttributeField,
  type UserAttributeScalar,
  type UserImportApplyField,
  type UserImportExecuteAnswer,
  type UserImportExecuteRequest,
  type UserImportJobChange,
  type UserImportJobOptions,
  type UserImportNotRunFile,
  type UserImportNotRunReason,
  type UserImportStepIndex,
  type UserImportValidatedRow,
  type UserSyncState,
  type SessionResponse,
} from '@campus/application-contracts';
import {
  batchResultsPath,
  importNotRunPath,
  importUsersPath,
  jobConfigPath,
  stepIndexPath,
} from '@campus/job-files';
import {
  importPlanAnswer,
  storeFaultOf,
  type ImportFiles,
  type QueryClient,
} from '../devices/device-imports';
import {
  readExecutionUserImportOutputs,
  maximumJobConfigBytes,
} from '../jobs/job-execution-reads';
import {
  DefiniteOrchestrationUnavailable,
  JobConfigWriteFailed,
  MAXIMUM_JOB_RESULTS_BYTES,
  type JobCreation,
  type JobStart,
  type JobStartInput,
} from '../jobs/job-start';
import { jobTargetPaths } from '../jobs/job-target-paths';
import {
  USER_IMPORT_ACTIONS,
  userImportReadJobSchema,
  validateBatchSchema,
  type StoredUserImportJob,
  type ValidateBatchValue,
} from './user-imports';

/**
 * Execute of one user import plan (user export and import design sections 4, 5, 7 to 10, and 12;
 * card S5-B8).
 *
 * The request opens the write to Google: it creates the one `userImportApply` change job of a
 * validated plan. The compare runs before the access lock, because `DatabaseService` ends a
 * statement and an idle transaction after five seconds. The write transaction locks the plan row
 * and then the attributes category lock before it creates the row and marks the plan executed. No
 * transaction reads or writes a file. Both import files stand before the commit, so an executed
 * plan always holds them. When the jobConfig is close to the byte limit, the build's worst-case
 * settings digits decide that the file write and the write transaction need one settings snapshot.
 * That path takes the access advisory lock as a session lock before the file write and keeps it
 * through the transaction on the same connection, with no transaction open during the file write.
 */

export interface ExecuteDatabase {
  connection: QueryClient;
  transaction<T>(
    run: (client: QueryClient) => Promise<T>,
    options?: {
      replayable?: boolean;
      sessionLockKey?: string;
      beforeBegin?: (client: QueryClient) => Promise<void>;
    },
  ): Promise<T>;
}

/** One Execute service: the clock of the plan status answer and of the turn wait. */
export interface UserImportExecuteOptions {
  /** Monotonic milliseconds of the turn wait and the plan status answer. */
  clock?: () => number;
}

/** The plan test read of one validation job, with the user validation type. */
const readImportJobSql =
  "SELECT cc.read_import_job($1::uuid,$2::integer,$3::text,$4::text,'userImportValidate') AS result";

/** The access lock of the plan test and of the write transaction (migration 092). */
const lockImportPlanSql =
  "SELECT cc.lock_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[],'userImportValidate') AS result";

/** The plan write of the write transaction (migration 092). */
const executeImportPlanSql =
  "SELECT cc.execute_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[],$8::uuid,'userImportValidate') AS result";

/** The job settings call for `roundSize`. */
const settingsSql = 'SELECT cc.job_settings($1) AS result';

/** The attributes category lock, in the order that `cc.begin_user_value_confirm` takes it. */
const categoryLockSql =
  "SELECT pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext($1::text))";

/** The etags of the categories that a proposed attribute change uses. */
const categoryEtagsSql = `SELECT schema_name AS "schemaName", etag
  FROM cc.user_attribute_categories
  WHERE customer_id=$1 AND removed_at IS NULL AND schema_name = ANY($2::text[])`;

/**
 * The live users of one batch. A scoped person joins the validated unit path, so the values of a
 * user who left the access never reach the API. The unit path test and `removed_at` stand in the
 * query, and no answer tells the current value of a hidden user. The cached email, name, and unit
 * path are the Execute-time identity of the running item, its `recorded` entry, its import-user
 * entry, and its target OrgUnits (card S5-B8 scope 4).
 */
const liveUsersSql = `SELECT u.user_id AS "userId",u.org_unit_path AS "orgUnitPath",
  u.primary_email AS "primaryEmail",u.full_name AS "fullName",
  u.suspended,u.archived,u.custom_schemas AS "customSchemas"
  FROM cc.users u
  WHERE u.customer_id=$1 AND u.user_id = ANY($2::text[]) AND u.removed_at IS NULL
    AND ($3::jsonb IS NULL OR u.org_unit_path = ($3::jsonb ->> u.user_id))`;

/** The removal of the accepted row after a definite start refusal or a file fault. */
const abandonJobSql =
  'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result';

/** The widest created time of the jobConfig capacity check (job-start.ts). */
const CAPACITY_CREATED_ON = '1970-01-01T00:00:00.000Z';

/** The access lock of migration 092, taken as a session lock on the near-limit path. */
const ACCESS_LOCK_KEY = '7240173008';

/** The widest digits of `cc.job_settings`: jobBatchSize 1..1000, googleBatchLimit 1..250. */
const MAX_BATCH_SIZE = 1000;
const MAX_ROUND_SIZE = 250;

/** A request waits at most this long for the one Execute turn of the API process. */
const TURN_WAIT_MILLIS = 25_000;

/** The poll interval of the turn wait, so the injected clock decides when the wait ends. */
const TURN_POLL_MILLIS = 10;

/** The apply job pointer of an executed plan, as `cc.lock_import_plan` answers it. */
const applyPointerSchema = z.object({
  jobId: z.uuid(),
  displayId: z.string().min(1),
  targetCount: z.number().int().min(0),
});

/** The live user row of the compare, with the cached identity at Execute. */
const liveUserSchema = z.strictObject({
  userId: z.string().min(1).max(128),
  orgUnitPath: z.string().min(1).max(4096),
  primaryEmail: userRowSchema.shape.primaryEmail,
  fullName: userRowSchema.shape.fullName,
  suspended: z.boolean(),
  archived: z.boolean(),
  customSchemas: userCustomSchemasSchema,
});
type LiveUser = z.infer<typeof liveUserSchema>;

/** The empty data object of `jobConfig.json`, whose bytes are the base of the data size. */
const EMPTY_DATA_BYTES = Buffer.byteLength(
  JSON.stringify({ users: [], recorded: {} }),
  'utf8',
);

/** A field of the frozen validation categories, found by the attribute key. */
interface FieldInfo {
  key: string;
  schemaName: string;
  fieldName: string;
  field: UserAttributeField;
}

/** The built jobConfig data and import files of one plan, before the write transaction. */
interface BuiltApply {
  jobId: string;
  itemParts: Buffer[];
  recordedParts: Buffer[];
  usersEntryParts: Buffer[];
  notRunParts: string[];
  notRunCount: number;
  notRunChanges: number;
  runningCount: number;
  runningChanges: number;
  fields: UserImportApplyField[];
  targetPaths: string[] | null;
  dataParts: Buffer;
  /** Whether the widest settings digits could push the file over the byte limit. */
  nearLimit: boolean;
}

/** The short plan test outcome of (c). */
type PlanTestOutcome =
  | {
      kind: 'locked';
      job: StoredUserImportJob;
      executionId: string;
    }
  | {
      kind: 'executed';
      locked: Record<string, unknown>;
      planAnswer: unknown;
    };

/** The write transaction outcome of (f). */
interface WriteOutcome {
  creation: JobCreation | null;
  start: JobStartInput | null;
  answer: UserImportExecuteAnswer;
}

/** A rollback signal for when the write transaction finds the plan already executed. */
class PlanAlreadyExecuted extends Error {
  readonly locked: Record<string, unknown>;
  constructor(locked: Record<string, unknown>) {
    super('The import plan was executed between the plan test and the write.');
    this.locked = locked;
  }
}

/** Whether the session is scoped for the compare. A missing coverage entry is scoped. */
function holdsScopedCoverage(session: SessionResponse): boolean {
  const coverage = session.identity.assetCoverage ?? [];
  return !USER_IMPORT_ACTIONS.every((action) =>
    coverage.some(
      (entry) => entry.action === action && entry.coverage === 'all',
    ),
  );
}

/** The canonical name pair of an attribute key; the worker splits it the same way. */
function attributeNamesOf(key: string): {
  schemaName: string;
  fieldName: string;
} {
  if (!key.startsWith('attr:'))
    throw new Error('The change names no attribute.');
  const raw = key.slice('attr:'.length);
  const dot = raw.indexOf('.');
  if (dot <= 0) throw new Error('The change names no attribute.');
  return { schemaName: raw.slice(0, dot), fieldName: raw.slice(dot + 1) };
}

/** Whether two JSON values are equal in the form of the validation. */
function sameJsonValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** The Google form of one attribute value, keeping the stored entry of a list value it already holds. */
function googleFormOfValue(
  validated: unknown,
  liveRaw: unknown,
  field: UserAttributeField,
): unknown {
  if (validated === null || validated === undefined) return null;
  if (!field.multiValued) return validated;
  const list = Array.isArray(validated) ? validated : [validated];
  const stored = userAttributeEntries(liveRaw, field);
  const used = stored.map(() => false);
  const answer: unknown[] = [];
  for (const value of list as UserAttributeScalar[]) {
    const at = stored.findIndex(
      (entry, index) => !used[index] && entry.canonical === value,
    );
    if (at >= 0) {
      used[at] = true;
      answer.push(stored[at]!.raw);
    } else {
      answer.push({ value });
    }
  }
  return answer;
}

/** The status of one live user row: an archived user differs from each validated status. */
function liveStatusOf(row: LiveUser): 'active' | 'suspended' | 'archived' {
  if (row.archived) return 'archived';
  return row.suspended ? 'suspended' : 'active';
}

/** The bytes of one UTF-8 JSON text. */
function jsonBytes(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), 'utf8');
}

/** Join the data parts of `jobConfig.json`: the users array and the recorded object. */
function joinDataParts(
  itemParts: readonly Buffer[],
  recordedParts: readonly Buffer[],
  expectedBytes: number,
): Buffer {
  const prefix = Buffer.from('{"users":[', 'utf8');
  const middle = Buffer.from('],"recorded":{', 'utf8');
  const suffix = Buffer.from('}}', 'utf8');
  const count = itemParts.length;
  if (recordedParts.length !== count)
    throw new Error('The recorded entries do not match the items.');
  const answer = Buffer.allocUnsafe(expectedBytes);
  let at = prefix.copy(answer, 0);
  for (let index = 0; index < count; index += 1) {
    if (index > 0) at += answer.write(',', at, 'utf8');
    at += itemParts[index]!.copy(answer, at);
  }
  at += middle.copy(answer, at);
  for (let index = 0; index < count; index += 1) {
    if (index > 0) at += answer.write(',', at, 'utf8');
    at += recordedParts[index]!.copy(answer, at);
  }
  at += suffix.copy(answer, at);
  if (at !== expectedBytes || answer.byteLength !== expectedBytes)
    throw new Error('The change job data bytes do not match the build.');
  return answer;
}

/** The small pieces one streamed import file collects before a write (R90). */
const STREAM_PIECE_BYTES = 256 * 1024;

/** Stream one buffer list to the store in pieces of at least 256 KiB, and the rest at the end. */
async function* bufferList(
  prefix: string,
  parts: readonly Buffer[],
  suffix: string,
): AsyncGenerator<Buffer> {
  const pieces: Buffer[] = [];
  let held = 0;
  const append = (part: Buffer): void => {
    if (part.byteLength === 0) return;
    pieces.push(part);
    held += part.byteLength;
  };
  const flush = function* (): Generator<Buffer> {
    if (held === 0) return;
    yield pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces, held);
    pieces.length = 0;
    held = 0;
  };
  const comma = Buffer.from(',', 'utf8');
  append(Buffer.from(prefix, 'utf8'));
  for (let index = 0; index < parts.length; index += 1) {
    if (index > 0) append(comma);
    append(parts[index]!);
    if (held >= STREAM_PIECE_BYTES) yield* flush();
  }
  append(Buffer.from(suffix, 'utf8'));
  yield* flush();
}

/** One Execute of one user import plan. */
export class UserImportExecute {
  private readonly database: ExecuteDatabase;
  private readonly jobStart: JobStart;
  private readonly files: ImportFiles;
  private readonly clock: () => number;
  private turnHeld = false;

  constructor(
    database: ExecuteDatabase,
    jobStart: JobStart,
    files: ImportFiles,
    options: UserImportExecuteOptions = {},
  ) {
    this.database = database;
    this.jobStart = jobStart;
    this.files = files;
    this.clock = options.clock ?? (() => Date.now());
  }

  /** Run one Execute of the validated plan of `displayId` (scope item 1). */
  async execute(
    session: SessionResponse,
    current: UserSyncState,
    displayId: string,
    input: UserImportExecuteRequest,
    correlationId: string,
  ): Promise<UserImportExecuteAnswer> {
    return await this.inTurn(async () => {
      const tested = await this.planTest(session, current, displayId, input);
      if (tested.kind === 'executed')
        return await this.storedAnswer(tested.locked, tested.planAnswer);
      const { job, executionId } = tested;
      const execution = job.execution;
      if (execution === null)
        throw storeFaultOf(new Error('The locked plan holds no execution.'));
      const outputs = await this.outputsOf(
        job.jobId,
        execution.executionId,
        execution.status,
      );
      if (outputs.counts === null)
        throw storeFaultOf(new Error('The results file holds no counts.'));
      const summary = outputs.summary;
      // The word stands after the plan test, so another person receives 404 and not 422.
      if (
        summary.suspensions > 0 &&
        (input.typedPhrase ?? '').trim() !== USER_IMPORT_CONFIRM_PHRASE
      )
        throw new UnprocessableEntityException({ reason: 'phrase-mismatch' });
      const options = await this.optionsOf(job.jobId);
      const index = await this.stepIndex(job.jobId, executionId);
      const survey = await this.survey(job.jobId, executionId, index);
      if (
        survey.changes !== summary.changes ||
        survey.suspensions !== summary.suspensions
      )
        throw storeFaultOf(
          new Error('The validation files do not match the results file.'),
        );
      const scoped = holdsScopedCoverage(session);
      if (survey.categories.size > 0)
        await this.assertCategories(
          this.database.connection,
          current.customerId,
          options,
          survey.categories,
        );
      const jobId = randomUUID();
      const built = await this.buildApply({
        session,
        correlationId,
        customerId: current.customerId,
        scoped,
        sourceJobId: job.jobId,
        jobId,
        executionId,
        options,
        index,
        proposedChanges: survey.changes,
      });
      if (built.runningCount === 0)
        throw new ConflictException({ reason: 'nothing-to-run' });
      // A near-limit file waits for the settings snapshot of the write transaction: its
      // `beforeBegin` step checks the exact bytes under the session lock and writes both files.
      if (!built.nearLimit) await this.writeImportFiles(built);
      const written = await this.writeTransaction({
        session,
        customerId: current.customerId,
        job,
        input,
        correlationId,
        options,
        proposedCategories: survey.categories,
        built,
      });
      if (written.creation !== null && written.start !== null) {
        try {
          await this.jobStart.launch(written.creation, written.start);
        } catch (error) {
          if (
            error instanceof DefiniteOrchestrationUnavailable ||
            error instanceof JobConfigWriteFailed
          )
            await this.abandon(
              written.creation.jobId,
              session.identity.id,
              session.identity.permissionVersion,
              current.customerId,
            );
          throw error;
        }
      }
      return written.answer;
    });
  }

  /** Hold the one Execute turn of the process, and release it after each fault. */
  private async inTurn<T>(work: () => Promise<T>): Promise<T> {
    const started = this.clock();
    for (;;) {
      // Check the wait after waking and before granting the turn: a holder that releases after
      // the limit must not admit a waiter that already waited too long.
      if (this.clock() - started > TURN_WAIT_MILLIS)
        throw new ServiceUnavailableException({
          reason: 'job-store-unavailable',
        });
      if (!this.turnHeld) {
        this.turnHeld = true;
        break;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, TURN_POLL_MILLIS);
      });
    }
    try {
      return await work();
    } finally {
      this.turnHeld = false;
    }
  }

  /** Run one SQL function and return its JSON result. */
  private async call<T>(
    client: QueryClient,
    text: string,
    values: unknown[],
  ): Promise<T> {
    const row = (await client.query(text, values)).rows[0];
    if (!row || row['result'] == null)
      throw new Error('The user import execute function returned no result.');
    return row['result'] as T;
  }

  /** (c) The short plan test: read the job, then lock the plan, and end at once. */
  private async planTest(
    session: SessionResponse,
    current: UserSyncState,
    displayId: string,
    input: UserImportExecuteRequest,
  ): Promise<PlanTestOutcome> {
    try {
      return await this.database.transaction(async (client) => {
        const read = (
          await client.query(readImportJobSql, [
            session.identity.id,
            session.identity.permissionVersion,
            current.customerId,
            displayId,
          ])
        ).rows[0]?.['result'];
        if (read === null || read === undefined)
          throw new NotFoundException({ reason: 'job-not-found' });
        const parsed = userImportReadJobSchema.safeParse(read);
        if (!parsed.success) throw storeFaultOf(parsed.error);
        const job = parsed.data;
        const locked = await this.call<Record<string, unknown>>(
          client,
          lockImportPlanSql,
          [
            session.identity.id,
            session.identity.permissionVersion,
            current.customerId,
            job.jobId,
            input.planId,
            input.planRevision,
            [],
          ],
        );
        const outcome = String(locked['outcome']);
        if (outcome === 'executed')
          return {
            kind: 'executed' as const,
            locked,
            planAnswer: await importPlanAnswer(
              client,
              this.clock,
              locked['plan'],
            ),
          };
        if (outcome !== 'locked') await this.outcomeFault(client, locked);
        const execution = job.execution;
        if (execution === null)
          throw storeFaultOf(
            new Error('The locked validation job holds no execution.'),
          );
        return {
          kind: 'locked' as const,
          job,
          executionId: execution.executionId,
        };
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw storeFaultOf(error);
    }
  }

  /** (f) The write transaction: lock, category test, settings, create, plan write. */
  private async writeTransaction(args: {
    session: SessionResponse;
    customerId: string;
    job: StoredUserImportJob;
    input: UserImportExecuteRequest;
    correlationId: string;
    options: UserImportJobOptions;
    proposedCategories: ReadonlySet<string>;
    built: BuiltApply;
  }): Promise<WriteOutcome> {
    const {
      session,
      customerId,
      job,
      input,
      correlationId,
      options,
      proposedCategories,
      built,
    } = args;
    const actor = session.identity.id;
    const version = session.identity.permissionVersion;
    // A near-limit file takes the access advisory lock as a session lock before it writes, so no
    // settings save can change the digits of `batchSize` or `roundSize` between the exact byte
    // check and `cc.create_job`. The lock is released after COMMIT or ROLLBACK. No transaction is
    // open while the file write runs.
    const writeOptions: {
      sessionLockKey?: string;
      beforeBegin?: (client: QueryClient) => Promise<void>;
    } = built.nearLimit
      ? {
          sessionLockKey: ACCESS_LOCK_KEY,
          beforeBegin: async (client) => {
            const settings = await this.settingsOf(client, customerId);
            const preflight = this.startInput({
              session,
              customerId,
              correlationId,
              jobId: built.jobId,
              roundSize: settings.roundSize,
              fields: built.fields,
              targetPaths: built.targetPaths,
              targetCount: built.runningCount,
              dataParts: built.dataParts,
            });
            if (
              this.jobStart.jobConfigBytes(
                preflight,
                CAPACITY_CREATED_ON,
                settings.batchSize,
              ) > USER_IMPORT_EXECUTE_LIMITS.bytes
            )
              throw new PayloadTooLargeException({
                reason: 'selection-too-large',
              });
            await this.writeImportFiles(built);
          },
        }
      : {};
    let outcome: WriteOutcome;
    try {
      outcome = await this.database.transaction(async (client) => {
        const locked = await this.call<Record<string, unknown>>(
          client,
          lockImportPlanSql,
          [
            actor,
            version,
            customerId,
            job.jobId,
            input.planId,
            input.planRevision,
            [],
          ],
        );
        const result = String(locked['outcome']);
        if (result === 'executed') throw new PlanAlreadyExecuted(locked);
        if (result !== 'locked') await this.outcomeFault(client, locked);
        await client.query(categoryLockSql, [customerId]);
        if (proposedCategories.size > 0)
          await this.assertCategories(
            client,
            customerId,
            options,
            proposedCategories,
          );
        const roundSize = await this.roundSizeOf(client, customerId);
        const fields = built.fields;
        const start = this.startInput({
          session,
          customerId,
          correlationId,
          jobId: built.jobId,
          roundSize,
          fields,
          targetPaths: built.targetPaths,
          targetCount: built.runningCount,
          dataParts: built.dataParts,
        });
        const creation = await this.jobStart.create(client, start);
        const written = await this.call<Record<string, unknown>>(
          client,
          executeImportPlanSql,
          [
            actor,
            version,
            customerId,
            job.jobId,
            input.planId,
            input.planRevision,
            [],
            creation.jobId,
          ],
        );
        if (String(written['outcome']) !== 'executed')
          await this.outcomeFault(client, written);
        const plan = await importPlanAnswer(
          client,
          this.clock,
          written['plan'],
        );
        const answer = userImportExecuteAnswerSchema.parse({
          plan,
          receipt: {
            jobId: creation.jobId,
            displayId: creation.displayId,
            action: 'apply-user-import',
            status: 'accepted',
            userCount: built.runningCount,
          },
          notRunCount: built.notRunCount,
        });
        return { creation, start, answer };
      }, writeOptions);
    } catch (error) {
      if (error instanceof PlanAlreadyExecuted) {
        try {
          const planAnswer = await importPlanAnswer(
            this.database.connection,
            this.clock,
            error.locked['plan'],
          );
          return {
            creation: null,
            start: null,
            answer: await this.storedAnswer(error.locked, planAnswer),
          };
        } catch (fault) {
          if (fault instanceof HttpException) throw fault;
          throw storeFaultOf(fault);
        }
      }
      if (error instanceof HttpException) throw error;
      throw storeFaultOf(error);
    }
    return outcome;
  }

  /** The start input of the change job, with the finished data bytes (R72). */
  private startInput(args: {
    session: SessionResponse;
    customerId: string;
    correlationId: string;
    jobId: string;
    roundSize: number;
    fields: UserImportApplyField[];
    targetPaths: string[] | null;
    targetCount: number;
    dataParts: Uint8Array;
  }): JobStartInput {
    const {
      session,
      customerId,
      correlationId,
      jobId,
      roundSize,
      fields,
      targetPaths,
      targetCount,
      dataParts,
    } = args;
    return {
      session,
      jobId,
      customerId,
      type: 'userImportApply',
      options: {
        roundSize,
        fields,
      },
      data: { users: [], recorded: {} },
      dataParts,
      targetCount,
      action: 'apply-user-import',
      targetOrgUnitPaths: targetPaths,
      correlationId,
    };
  }

  /** Map one refusal outcome of a plan function to its built error. */
  private async outcomeFault(
    client: QueryClient,
    value: Record<string, unknown>,
  ): Promise<never> {
    const outcome = String(value['outcome']);
    if (outcome === 'scope-changed')
      throw new ConflictException({ reason: 'scope-changed' });
    if (outcome === 'conflict')
      throw new ConflictException({
        reason: 'plan-conflict',
        plan: await importPlanAnswer(client, this.clock, value['plan']),
      });
    if (outcome === 'expired')
      throw new GoneException({
        reason: 'plan-expired',
        plan: await importPlanAnswer(client, this.clock, value['plan']),
      });
    if (outcome === 'not-found')
      throw new NotFoundException({ reason: 'job-not-found' });
    if (outcome === 'forbidden')
      throw new ForbiddenException(
        'This action requires additional permission.',
      );
    throw new Error(`The import plan function returned ${outcome}.`);
  }

  /** The stored answer of a repeated Execute (R8): no second job and no second start. */
  private async storedAnswer(
    locked: Record<string, unknown>,
    planAnswer: unknown,
  ): Promise<UserImportExecuteAnswer> {
    const parsed = applyPointerSchema.safeParse(locked['applyJob']);
    if (!parsed.success)
      throw storeFaultOf(
        new Error('The executed import plan holds no apply job.'),
      );
    const apply = parsed.data;
    let notRun: UserImportNotRunFile;
    try {
      notRun = await this.readJsonFile(
        importNotRunPath(apply.jobId),
        userImportNotRunFileSchema,
      );
    } catch (error) {
      throw storeFaultOf(error);
    }
    const answer = userImportExecuteAnswerSchema.safeParse({
      plan: planAnswer,
      receipt: {
        jobId: apply.jobId,
        displayId: apply.displayId,
        action: 'apply-user-import',
        status: 'accepted',
        userCount: apply.targetCount,
      },
      notRunCount: notRun.rows.length,
    });
    if (!answer.success) throw storeFaultOf(answer.error);
    return answer.data;
  }

  /** Remove the accepted row after a definite start refusal or a config file fault. */
  private async abandon(
    jobId: string,
    actorId: string,
    permissionVersion: number,
    customerId: string,
  ): Promise<void> {
    try {
      await this.database.connection.query(abandonJobSql, [
        actorId,
        permissionVersion,
        customerId,
        jobId,
      ]);
    } catch {
      // The start fault is the answer. A kept row still names the job that never started.
    }
  }

  /** Read both job settings that bound the jobConfig bytes (jobBatchSize 1..1000, googleBatchLimit 1..250). */
  private async settingsOf(
    client: QueryClient,
    customerId: string,
  ): Promise<{ batchSize: number; roundSize: number }> {
    let settings: Record<string, unknown>;
    try {
      settings = await this.call<Record<string, unknown>>(client, settingsSql, [
        customerId,
      ]);
    } catch (error) {
      throw storeFaultOf(error);
    }
    const batchSize = Number(settings['jobBatchSize']);
    const roundSize = Number(settings['googleBatchLimit']);
    if (
      !Number.isInteger(batchSize) ||
      batchSize < 1 ||
      batchSize > MAX_BATCH_SIZE
    )
      throw new Error('The job settings answer no job batch size.');
    if (
      !Number.isInteger(roundSize) ||
      roundSize < 1 ||
      roundSize > MAX_ROUND_SIZE
    )
      throw new Error('The job settings answer no Google batch limit.');
    return { batchSize, roundSize };
  }

  /** Read the job settings that bound the jobConfig bytes before the build. */
  private async capacitySettingsOf(
    customerId: string,
  ): Promise<{ batchSize: number; roundSize: number }> {
    return await this.settingsOf(this.database.connection, customerId);
  }

  /** Read one job setting that the write transaction freezes as `roundSize`. */
  private async roundSizeOf(
    client: QueryClient,
    customerId: string,
  ): Promise<number> {
    return (await this.settingsOf(client, customerId)).roundSize;
  }

  /** The results file of the validation execution. */
  private async outputsOf(jobId: string, executionId: string, status: string) {
    try {
      const outputs = await readExecutionUserImportOutputs(
        this.files,
        jobId,
        executionId,
        status,
      );
      if (outputs === null)
        throw new Error('The results file holds no outputs.');
      return outputs;
    } catch (error) {
      throw storeFaultOf(error);
    }
  }

  /** The options of one validation job, parsed against `userImportJobOptionsSchema`. */
  private async optionsOf(jobId: string): Promise<UserImportJobOptions> {
    let config: unknown;
    try {
      config = await this.files.readJson(
        jobConfigPath(jobId),
        maximumJobConfigBytes,
      );
    } catch (error) {
      throw storeFaultOf(error);
    }
    const parsed = z
      .object({ options: userImportJobOptionsSchema })
      .safeParse(config);
    if (!parsed.success) throw storeFaultOf(parsed.error);
    return parsed.data.options;
  }

  /** The `validateRows` step index, with each batch and its first row. */
  private async stepIndex(
    jobId: string,
    executionId: string,
  ): Promise<UserImportStepIndex> {
    return await this.readJsonFile(
      stepIndexPath(jobId, executionId, 'validateRows'),
      userImportStepIndexSchema,
    );
  }

  /** One batchResults file of `validateRows`. */
  private async validateBatchOf(
    jobId: string,
    executionId: string,
    batch: number,
  ): Promise<ValidateBatchValue> {
    return await this.readJsonFile(
      batchResultsPath(jobId, executionId, 'validateRows', batch),
      validateBatchSchema,
    );
  }

  /** A JSON job file, with a store fault mapped to 503 `job-store-unavailable`. */
  private async readJsonFile<T>(
    path: string,
    schema: z.ZodType<T>,
  ): Promise<T> {
    let value: unknown;
    try {
      value = await this.files.readJson(path, MAXIMUM_JOB_RESULTS_BYTES);
    } catch (error) {
      throw storeFaultOf(error);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw storeFaultOf(parsed.error);
    return parsed.data;
  }

  /**
   * The survey of (d): read only the validation batches with a proposed change and count the
   * changes and suspensions that the files hold. The counts must equal `outputs.summary`, because
   * a wrong count passes a suspension without its word.
   */
  private async survey(
    jobId: string,
    executionId: string,
    index: UserImportStepIndex,
  ): Promise<{
    changes: number;
    suspensions: number;
    categories: Set<string>;
  }> {
    let changes = 0;
    let suspensions = 0;
    const categories = new Set<string>();
    for (let batch = 0; batch < index.batches.length; batch += 1) {
      if (index.batches[batch]!.changes === 0) continue;
      const value = await this.validateBatchOf(jobId, executionId, batch);
      for (const item of value.success) {
        for (const row of Object.values(item)) {
          for (const change of row.changes) {
            changes += 1;
            if (change.type === 'status' && change.newValue === 'suspended')
              suspensions += 1;
            if (change.type === 'attribute') {
              const { schemaName } = attributeNamesOf(change.attribute);
              categories.add(schemaName);
            }
          }
        }
      }
    }
    return { changes, suspensions, categories };
  }

  /** The live etags of the used categories must equal the frozen etags of the validation. */
  private async assertCategories(
    client: QueryClient,
    customerId: string,
    options: UserImportJobOptions,
    proposed: ReadonlySet<string>,
  ): Promise<void> {
    const frozen = new Map<string, string>();
    for (const category of options.categories) {
      frozen.set(category.schemaName, category.etag);
    }
    const names = [...proposed];
    let rows: Record<string, unknown>[];
    try {
      rows = (await client.query(categoryEtagsSql, [customerId, names])).rows;
    } catch (error) {
      throw storeFaultOf(error);
    }
    const live = new Map<string, unknown>();
    for (const row of rows) {
      const name = row['schemaName'];
      if (typeof name === 'string') live.set(name, row['etag']);
    }
    for (const name of names) {
      const expected = frozen.get(name);
      const actual = live.get(name);
      if (expected === undefined || actual !== expected)
        throw new ConflictException({ reason: 'category-changed' });
    }
  }

  /** The frozen categories' fields, found by the attribute key used in a change. */
  private fieldMapOf(options: UserImportJobOptions): Map<string, FieldInfo> {
    const map = new Map<string, FieldInfo>();
    for (const category of options.categories) {
      for (const field of category.fields) {
        map.set(userAttributeKey(category.schemaName, field.fieldName), {
          key: userAttributeKey(category.schemaName, field.fieldName),
          schemaName: category.schemaName,
          fieldName: field.fieldName,
          field,
        });
      }
    }
    return map;
  }

  /** The frozen field list of the running attribute changes, in frozen category order. */
  private fieldsOf(
    options: UserImportJobOptions,
    used: ReadonlySet<string>,
  ): UserImportApplyField[] {
    const fields: UserImportApplyField[] = [];
    for (const category of options.categories) {
      for (const field of category.fields) {
        if (!used.has(userAttributeKey(category.schemaName, field.fieldName)))
          continue;
        fields.push({
          schemaName: category.schemaName,
          fieldName: field.fieldName,
          fieldType: field.fieldType,
          multiValued: field.multiValued,
        });
      }
    }
    return fields;
  }

  /**
   * (e) The build of the change job file. One loop makes the item, its entry in `importUsers.json`,
   * and its entry in `recorded`. After each batch, an item stands in memory as its JSON bytes
   * alone (R72). The limits stop the build at the first user above one of them.
   */
  private async buildApply(args: {
    session: SessionResponse;
    correlationId: string;
    customerId: string;
    scoped: boolean;
    sourceJobId: string;
    jobId: string;
    executionId: string;
    options: UserImportJobOptions;
    index: UserImportStepIndex;
    proposedChanges: number;
  }): Promise<BuiltApply> {
    const {
      session,
      correlationId,
      customerId,
      scoped,
      sourceJobId,
      jobId,
      executionId,
      options,
      index,
      proposedChanges,
    } = args;
    const fieldMap = this.fieldMapOf(options);
    const itemParts: Buffer[] = [];
    const recordedParts: Buffer[] = [];
    const usersEntryParts: Buffer[] = [];
    const notRunParts: string[] = [];
    const notRunCountRef = { count: 0 };
    const recorded = Object.create(null) as Record<
      string,
      { orgUnitPath: unknown; name: unknown }
    >;
    const runningIds: string[] = [];
    const destinations = Object.create(null) as Record<string, unknown>;
    const usedFields = new Set<string>();
    const seenRunning = new Set<string>();
    let runningChanges = 0;
    let seenChanges = 0;
    let itemBytesSum = 0;
    let recordedBytesSum = 0;
    let fieldsExtra = 0;
    const capacitySettings = await this.capacitySettingsOf(customerId);
    const zeroConfigBytes = this.jobStart.jobConfigBytes(
      this.startInput({
        session,
        customerId,
        correlationId,
        jobId,
        roundSize: capacitySettings.roundSize,
        fields: [],
        targetPaths: null,
        targetCount: 1,
        dataParts: new Uint8Array(0),
      }),
      CAPACITY_CREATED_ON,
      capacitySettings.batchSize,
    );
    // The widest digits of `jobBatchSize` and `googleBatchLimit`. A build that fits this bound
    // cannot cross the byte limit when a settings save changes the digits later. A build that fits
    // only its current digits takes the near-limit path, where the write transaction checks the
    // exact bytes under the access advisory lock before either import file exists.
    const worstZeroConfigBytes = this.jobStart.jobConfigBytes(
      this.startInput({
        session,
        customerId,
        correlationId,
        jobId,
        roundSize: MAX_ROUND_SIZE,
        fields: [],
        targetPaths: null,
        targetCount: 1,
        dataParts: new Uint8Array(0),
      }),
      CAPACITY_CREATED_ON,
      MAX_BATCH_SIZE,
    );
    const addNotRun = (
      batch: number,
      row: number,
      reason: UserImportNotRunReason,
    ): void => {
      notRunParts.push(JSON.stringify({ batch, row, reason }));
      notRunCountRef.count += 1;
    };
    for (let batch = 0; batch < index.batches.length; batch += 1) {
      if (index.batches[batch]!.changes === 0) continue;
      const value = await this.validateBatchOf(sourceJobId, executionId, batch);
      const entries: {
        userId: string;
        row: UserImportValidatedRow;
      }[] = [];
      for (const item of value.success) {
        for (const [userId, row] of Object.entries(item)) {
          if (userId.length < 1 || userId.length > 128)
            throw storeFaultOf(
              new Error('The validation batch holds an invalid user ID.'),
            );
          // A row without a proposal is already counted in `noChangeNeeded`; Execute keeps it
          // out in every batch layout. A row whose proposal is satisfied at Execute still stays
          // out below with `no-change-needed`.
          if (row.changes.length === 0) continue;
          entries.push({ userId, row });
        }
      }
      const changed = entries;
      let live: Map<string, LiveUser>;
      if (changed.length === 0) {
        live = new Map();
      } else {
        const paths = scoped
          ? Object.fromEntries(
              changed.map((entry) => [entry.userId, entry.row.orgUnitPath]),
            )
          : null;
        let rows: Record<string, unknown>[];
        try {
          rows = (
            await this.database.connection.query(liveUsersSql, [
              customerId,
              changed.map((entry) => entry.userId),
              paths === null ? null : JSON.stringify(paths),
            ])
          ).rows;
        } catch (error) {
          throw storeFaultOf(error);
        }
        live = new Map();
        for (const raw of rows) {
          const parsed = liveUserSchema.safeParse(raw);
          if (!parsed.success) throw storeFaultOf(parsed.error);
          live.set(parsed.data.userId, parsed.data);
        }
      }
      for (const { userId, row } of entries) {
        seenChanges += row.changes.length;
        const current = live.get(userId);
        if (current === undefined) {
          addNotRun(batch, row.row, 'changed-after-validation');
          continue;
        }
        const open: UserImportJobChange[] = [];
        let changedAfter = false;
        for (const change of row.changes) {
          if (change.type === 'status') {
            const liveStatus = liveStatusOf(current);
            if (liveStatus === change.newValue) continue;
            if (liveStatus === change.currentValue) {
              open.push(change);
              continue;
            }
            changedAfter = true;
            break;
          }
          if (change.type === 'org-unit') {
            const livePath = userEditCanonicalPath(current.orgUnitPath);
            if (livePath === userEditCanonicalPath(change.newValue)) continue;
            if (livePath === userEditCanonicalPath(change.currentValue)) {
              open.push(change);
              continue;
            }
            changedAfter = true;
            break;
          }
          const info = fieldMap.get(change.attribute);
          if (info === undefined)
            throw storeFaultOf(
              new Error(
                'The change names an attribute outside the frozen categories.',
              ),
            );
          const raw = storedAttributeRaw(current.customSchemas, {
            schemaName: info.schemaName,
            field: info.field,
          });
          const currentValue = currentAttributeValue(raw, info.field);
          if (sameJsonValue(currentValue, change.newValue)) continue;
          if (!sameJsonValue(currentValue, change.currentValue)) {
            changedAfter = true;
            break;
          }
          const jobChange = {
            ...change,
            currentValue: googleFormOfValue(
              change.currentValue,
              raw,
              info.field,
            ),
            newValue: googleFormOfValue(change.newValue, raw, info.field),
          } as UserImportJobChange;
          open.push(jobChange);
        }
        if (changedAfter) {
          addNotRun(batch, row.row, 'changed-after-validation');
          continue;
        }
        if (open.length === 0) {
          addNotRun(batch, row.row, 'no-change-needed');
          continue;
        }
        if (seenRunning.has(userId))
          throw storeFaultOf(
            new Error('The validation files name a user twice.'),
          );
        const entry = {
          row: row.row,
          primaryEmail: current.primaryEmail,
          changes: open,
        };
        const itemParsed = userImportJobItemSchema.safeParse({
          [userId]: entry,
        });
        if (!itemParsed.success) throw storeFaultOf(itemParsed.error);
        const itemBytes = jsonBytes({ [userId]: entry });
        const recordedValue = {
          orgUnitPath: current.orgUnitPath,
          name: current.fullName,
        };
        const recordedEntry = Buffer.from(
          `${JSON.stringify(userId)}:${JSON.stringify(recordedValue)}`,
          'utf8',
        );
        const usersEntryValue = {
          userId,
          userName: current.fullName,
          changes: open.length,
        };
        const parsedUsersEntry =
          userImportJobUsersSchema.shape.users.element.safeParse(
            usersEntryValue,
          );
        if (!parsedUsersEntry.success)
          throw storeFaultOf(parsedUsersEntry.error);
        const usersEntry = jsonBytes(parsedUsersEntry.data);
        const nextCount = runningIds.length + 1;
        const nextChanges = runningChanges + open.length;
        const nextFieldsExtra = (() => {
          let extra = fieldsExtra;
          let count = usedFields.size;
          for (const change of open) {
            if (change.type !== 'attribute') continue;
            if (usedFields.has(change.attribute)) continue;
            const info = fieldMap.get(change.attribute);
            if (info === undefined)
              throw storeFaultOf(
                new Error('The field of the change is missing.'),
              );
            const field: UserImportApplyField = {
              schemaName: info.schemaName,
              fieldName: info.fieldName,
              fieldType: info.field.fieldType,
              multiValued: info.field.multiValued,
            };
            extra +=
              Buffer.byteLength(JSON.stringify(field), 'utf8') +
              (count > 0 ? 1 : 0);
            count += 1;
          }
          return extra;
        })();
        const nextItemBytes = itemBytesSum + itemBytes.length;
        const nextRecordedBytes = recordedBytesSum + recordedEntry.length;
        const nextDataBytes =
          EMPTY_DATA_BYTES +
          nextItemBytes +
          nextRecordedBytes +
          2 * (nextCount - 1);
        const move = open.find((change) => change.type === 'org-unit');
        const nextBytes = zeroConfigBytes + nextFieldsExtra + nextDataBytes;
        if (
          nextCount > USER_IMPORT_EXECUTE_LIMITS.users ||
          nextChanges > USER_IMPORT_EXECUTE_LIMITS.changes ||
          nextBytes > USER_IMPORT_EXECUTE_LIMITS.bytes
        )
          throw new PayloadTooLargeException({ reason: 'selection-too-large' });
        for (const change of open) {
          if (change.type === 'attribute') usedFields.add(change.attribute);
        }
        fieldsExtra = nextFieldsExtra;
        itemBytesSum = nextItemBytes;
        recordedBytesSum = nextRecordedBytes;
        runningChanges = nextChanges;
        itemParts.push(itemBytes);
        recordedParts.push(recordedEntry);
        usersEntryParts.push(usersEntry);
        runningIds.push(userId);
        seenRunning.add(userId);
        Object.defineProperty(recorded, userId, {
          value: recordedValue,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        if (move !== undefined && move.type === 'org-unit')
          Object.defineProperty(destinations, userId, {
            value: move.newValue,
            enumerable: true,
            configurable: true,
            writable: true,
          });
      }
      // Drop the batch objects before the next batch read.
      entries.length = 0;
    }
    if (seenChanges !== proposedChanges)
      throw storeFaultOf(
        new Error('The validation files changed between two reads.'),
      );
    const runningCount = runningIds.length;
    const dataBytes =
      EMPTY_DATA_BYTES +
      itemBytesSum +
      recordedBytesSum +
      2 * Math.max(0, runningCount - 1);
    const dataParts = joinDataParts(itemParts, recordedParts, dataBytes);
    const fields = this.fieldsOf(options, usedFields);
    const targetPaths = jobTargetPaths(runningIds, recorded, destinations);
    const nearLimit =
      worstZeroConfigBytes + fieldsExtra + dataBytes >
      USER_IMPORT_EXECUTE_LIMITS.bytes;
    return {
      jobId,
      itemParts,
      recordedParts,
      usersEntryParts,
      notRunParts,
      notRunCount: notRunCountRef.count,
      notRunChanges: proposedChanges - runningChanges,
      runningCount,
      runningChanges,
      fields,
      targetPaths,
      dataParts,
      nearLimit,
    };
  }

  /** Write `importUsers.json` and `importNotRun.json` into the change job folder. */
  private async writeImportFiles(built: BuiltApply): Promise<void> {
    if (built.notRunChanges < 0)
      throw storeFaultOf(new Error('The not-run change count is negative.'));
    const notRunParts = built.notRunParts.map((text) =>
      Buffer.from(text, 'utf8'),
    );
    try {
      await this.files.write(
        importUsersPath(built.jobId),
        bufferList(
          `{"version":1,"notRun":${built.notRunChanges},"users":[`,
          built.usersEntryParts,
          ']}\n',
        ),
        this.jobStart.maximumJobConfigBytes,
      );
      await this.files.write(
        importNotRunPath(built.jobId),
        bufferList('{"version":1,"rows":[', notRunParts, ']}\n'),
        this.jobStart.maximumJobConfigBytes,
      );
    } catch (error) {
      throw storeFaultOf(error);
    }
  }
}
