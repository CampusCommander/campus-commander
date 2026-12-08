import {
  entityEventSchema,
  entityEventsChannel,
  jobEventSchema,
  jobEventsChannel,
  queryGenerationKey,
} from '@campus/application-contracts';
import { randomUUID } from 'node:crypto';
import { ServiceResponseError } from '../configuration/service-http';
import {
  JobBatchDispatcher,
  type ClosingJobBatch,
  type JobBatchOrchestration,
  type JobBatchStorage,
  type JobBatchTransaction,
} from './job-batch-dispatcher';

/** The tick and the relay each run on their own five-second timer (design section 3.6). */
export const JOB_TICK_MS = 5_000;
export const JOB_RELAY_MS = 5_000;
/** One relay run reads at most 500 rows (design section 3.6). */
export const JOB_RELAY_LIMIT = 500;

interface QueryResult {
  rows: Record<string, unknown>[];
}
interface QueryClient {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
}
export interface JobServiceDatabase {
  connection: QueryClient;
}

/** The Redis commands of the job service: the job and entity events, and the query generation. */
export interface JobServiceCache {
  publish(channel: string, message: string): Promise<unknown>;
  increment(key: string): Promise<unknown>;
}

export interface JobServiceOrchestration extends JobBatchOrchestration {
  startDeviceUpdateReconcile(input: {
    customerId: string;
    jobId: string;
    operationNumber: number | 'all';
    /** The batch of a fan-out reconcile (addendum section 10.4). */
    batch: number;
    verifyAttempt: string;
    correlationId: string;
  }): Promise<string>;
  /** Start the poll run of one awaiting-devices job batch (addendum section 6.6 step 4). */
  startJobBatchPoll(input: {
    customerId: string;
    jobId: string;
    batch: number;
    /** The poll attempt that the due call set. The flow must present it again. */
    leaseId: string;
    correlationId: string;
  }): Promise<string>;
  /** Start the one call of an admitted category job (design card K16, B section 7.1). */
  startUserSchemaChange(input: {
    customerId: string;
    jobId: string;
    dispatchToken: string;
    correlationId: string;
  }): Promise<string>;
  /** Start the one run of an admitted value job (design card K24, B section 7.2). */
  startUserAttributeUpdate(input: {
    customerId: string;
    jobId: string;
    dispatchToken: string;
    correlationId: string;
  }): Promise<string>;
  /** Start one read-back of an Unknown value operation (B section 7.3). */
  startUserAttributeReconcile(input: {
    customerId: string;
    jobId: string;
    operationNumber: number;
    verifyAttempt?: string;
    correlationId: string;
  }): Promise<string>;
  /** Start one full device sync after a changed OU path marked a follow-up (S1 design 3.10). */
  startDeviceSync(input: {
    customerId: string;
    syncId: string;
    correlationId: string;
  }): Promise<string>;
  /** Start one full user sync after a changed OU path marked a follow-up (S1 design 3.10). */
  startUserSync(input: {
    customerId: string;
    syncId: string;
    correlationId: string;
  }): Promise<string>;
}

export interface JobServiceOptions {
  database: JobServiceDatabase;
  cache: JobServiceCache;
  orchestration: JobServiceOrchestration;
  /**
   * The artifact store of the closing write of section 6.5. The production module always passes
   * it. A unit that holds no artifact store runs no batch step.
   */
  storage?: JobBatchStorage;
  /** One database transaction of the closing write. The module passes DatabaseService.transaction. */
  transaction?: JobBatchTransaction;
  /** The installer batch concurrency. The module passes the value of the configuration. */
  installerBatchConcurrency?: number | null;
}

/** One admitted job, as `cc.admit_device_update_job` answers it. */
export interface AdmittedJob {
  jobId: string;
  displayId: string;
  dispatchToken: string;
  correlationId: string;
  targetCount: number;
  /** The job kind. A category job starts its own flow (design card K16). */
  kind?: string;
}

/** One publication element of the relay (design section 3.6). */
interface PublicationElement {
  publicationId: number | string;
  jobId: string;
  displayId: string;
  requestedBy: string;
  revision: number;
  statusChanged: boolean;
  deviceIds: string[];
  removedIds: string[];
  batch: number | null;
  batchCount: number | null;
}

/**
 * A job in one of these statuses keeps no write slot: it finished, or a command job in
 * `awaiting-devices` released the slot when issuing ended (design section 1). The next admission
 * therefore runs without waiting for the last command. A cancelled job is finished and keeps no
 * slot (cancel design section 4).
 */
const slotReleased = `('completed','completed-with-errors','failed','needs-review','awaiting-devices','cancelled')`;

/**
 * The job service of design section 6 and the relay of section 3.6. It runs inside the API process as
 * one instance. One in-process lock serializes every admission decision, every recovery, and every
 * batch step.
 *
 * Every database call is its own statement, so no transaction spans two 017 function calls (rule G).
 * The tick and the relay never share a timer or a lock: a slow Kestra start delays no relay run.
 */
export class JobService {
  private readonly database: JobServiceDatabase;
  private readonly cache: JobServiceCache;
  private readonly orchestration: JobServiceOrchestration;
  private readonly batch?: JobBatchDispatcher;
  private lock: Promise<void> = Promise.resolve();
  private relaying = false;

  constructor(options: JobServiceOptions) {
    this.database = options.database;
    this.cache = options.cache;
    this.orchestration = options.orchestration;
    this.batch =
      options.storage !== undefined && options.transaction !== undefined
        ? new JobBatchDispatcher({
            database: options.database,
            transaction: options.transaction,
            storage: options.storage,
            orchestration: options.orchestration,
            installerBatchConcurrency: options.installerBatchConcurrency,
          })
        : undefined;
  }

  private async rows(text: string, values: unknown[] = []) {
    return (await this.database.connection.query(text, values)).rows;
  }

  private async result<T>(text: string, values: unknown[] = []) {
    const rows = await this.rows(text, values);
    return rows[0]?.['result'] as T;
  }

  /** Run one critical section under the admission lock (design section 6.5). */
  private async exclusive<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.lock;
    let release: () => void = () => undefined;
    this.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await run();
    } finally {
      release();
    }
  }

  /**
   * The customers with work. The job service reads them from the rows that need work through the
   * existing SELECT grants (eng-lead ruling 4). A running export or validation job needs the
   * recovery of design section 5.
   */
  async customers(): Promise<string[]> {
    const rows = await this.rows(
      `SELECT DISTINCT j.customer_id FROM cc.jobs j
        WHERE (j.kind IN ('device-update','device-command','device-status','device-import-apply','user-schema-change','user-attribute-update') AND j.status IN ('accepted','queued','held','running','awaiting-devices'))
          OR (j.kind IN ('device-export','device-import') AND j.status='running')
        ORDER BY j.customer_id`,
    );
    return rows.map((row) => String(row['customer_id']));
  }

  /** One tick: the recovery functions, the user-kind admission, and the batch steps. */
  async tick(): Promise<void> {
    await this.exclusive(async () => {
      for (const customer of await this.customers()) {
        // The file, category, and value recovery of design section 5, then one admission
        // decision for the user kinds (design section 6.5).
        await this.step(() => this.recoverLocked(customer));
        await this.step(() => this.admitLocked(customer));
        // Section 4.1: the batch recovery, the closing writes, and one dispatch pass. Each step
        // repairs its own state, so a failed step never stops the next one.
        const closing = await this.step(() =>
          this.recoverBatchesLocked(customer),
        );
        await this.step(() => this.closeBatchesLocked(customer, closing ?? []));
        await this.step(() => this.dispatchBatchesLocked(customer));
        // Section 6.6 step 4: one poll flow per due batch, after the dispatcher pass.
        await this.step(() => this.pollBatchesLocked(customer));
      }
      // Section 10.2 step 4: one expiry pass per tick. A failed pass waits for the next tick.
      await this.step(() => this.expireDetailsLocked());
      // S1 design 3.10: one follow-up step per tick, after the expiry pass and inside the same
      // exclusive section. It reads its own due marks, so a tick without job work still runs it.
      await this.step(() => this.followUpsLocked());
    });
  }

  /** Delete the detail rows of each job unread for 30 minutes (section 10.2 step 4). */
  private async expireDetailsLocked(): Promise<void> {
    await this.rows('SELECT cc.expire_job_details() AS result');
  }

  /**
   * The E9 sync follow-ups of S1 design 3.10: one due mark at a time. The read runs in one
   * statement through the runtime SELECT grants, and device marks come first.
   */
  private async followUpsLocked(): Promise<void> {
    const due = await this.rows(
      `SELECT m.kind,m.customer_id FROM (
        SELECT 0 AS ord,'device' AS kind,s.customer_id,s.follow_up_after
          FROM cc.device_sync_state s
          WHERE s.follow_up_by IS NOT NULL AND s.follow_up_after<=clock_timestamp()
        UNION ALL
        SELECT 1,'user',s.customer_id,s.follow_up_after
          FROM cc.user_sync_state s
          WHERE s.follow_up_by IS NOT NULL AND s.follow_up_after<=clock_timestamp()
      ) m ORDER BY m.ord,m.follow_up_after,m.customer_id`,
    );
    for (const mark of due) await this.step(() => this.followUpLocked(mark));
  }

  /**
   * Reserve one due mark and start its flow. A start that throws abandons the sync with the same
   * identifier, so the mark returns with the five-minute delay of EC18. Each call is its own
   * statement (rule G).
   */
  private async followUpLocked(mark: Record<string, unknown>): Promise<void> {
    const customerId = String(mark['customer_id']);
    const kind = String(mark['kind']);
    const syncId = randomUUID();
    const correlationId = randomUUID();
    const reserved = await this.result<{ outcome?: string } | null>(
      'SELECT cc.reserve_sync_follow_up($1,$2,$3,$4) AS result',
      [customerId, kind, syncId, correlationId],
    );
    if (reserved?.outcome !== 'reserved') return;
    try {
      if (kind === 'device')
        await this.orchestration.startDeviceSync({
          customerId,
          syncId,
          correlationId,
        });
      else
        await this.orchestration.startUserSync({
          customerId,
          syncId,
          correlationId,
        });
    } catch {
      // The sync stays unclaimed. The abandon closes it and restores the mark. Its own failure
      // waits for the next tick, which reads the mark again.
      await this.result(
        'SELECT cc.abandon_sync_follow_up($1,$2,$3) AS result',
        [customerId, kind, syncId],
      ).catch(() => undefined);
    }
  }

  /**
   * One dispatcher pass of one customer (section 4.1). A settings save and a confirmation call it
   * after their commit. Card B8 calls it from the settings routes and card B9 from confirmation.
   */
  async dispatchBatches(customerId: string): Promise<number> {
    return this.exclusive(() => this.dispatchBatchesLocked(customerId));
  }

  private batchLocked(): JobBatchDispatcher {
    if (this.batch === undefined)
      throw new Error('The job batch dispatcher is not configured.');
    return this.batch;
  }

  private async dispatchBatchesLocked(customerId: string): Promise<number> {
    return this.batchLocked().dispatch(customerId);
  }

  /**
   * The recovery of section 4.3. Its committed rows publish as the recovery of the old write path
   * does: the largest publication before the call, then the rows that the call committed.
   */
  private async recoverBatchesLocked(
    customerId: string,
  ): Promise<ClosingJobBatch[]> {
    const after = await this.maxPublication(customerId);
    const closing = await this.batchLocked().recover(customerId);
    await this.publishCommittedRows(customerId, after);
    return closing;
  }

  /**
   * The closing writes of section 6.5, one batch at a time. A failed batch stays for the next
   * tick, and its failure stops no sibling batch.
   */
  private async closeBatchesLocked(
    customerId: string,
    closing: readonly ClosingJobBatch[],
  ): Promise<number> {
    if (closing.length === 0) return 0;
    const dispatcher = this.batchLocked();
    let closed = 0;
    for (const batch of closing) {
      const after = await this.maxPublication(customerId);
      if (await dispatcher.close(batch)) {
        closed += 1;
        // Section 6.5: a closing write with `unknown` update or status items starts one
        // reconcile of the whole batch.
        await this.startBatchReconcileLocked(customerId, batch);
      }
      await this.publishCommittedRows(customerId, after);
    }
    return closed;
  }

  /**
   * Section 6.5: after a closing write with `unknown` update or status items, claim the batch
   * read-back with a new attempt and start one `all` reconcile. A command batch gets no reconcile
   * (command design section 4 step 11). A failed claim or start is not retried, as the recovery
   * reconcile of section 5.10 is not (eng-lead ruling 6).
   */
  private async startBatchReconcileLocked(
    customerId: string,
    batch: ClosingJobBatch,
  ): Promise<void> {
    try {
      const row = (
        await this.rows(
          `SELECT j.kind,b.result_version,b.unknown
            FROM cc.job_batches b JOIN cc.jobs j ON j.job_id=b.job_id
            WHERE b.job_id=$1 AND b.batch=$2`,
          [batch.jobId, batch.batch],
        )
      )[0];
      if (!row) return;
      const kind = String(row['kind']);
      // A command item never reconciles; Google holds the command, and its polls settle it.
      if (
        kind !== 'device-update' &&
        kind !== 'device-status' &&
        kind !== 'device-import-apply'
      )
        return;
      if (Number(row['unknown'] ?? 0) < 1) return;
      const attempt = randomUUID();
      const claimed = await this.result<{ outcome?: unknown } | undefined>(
        'SELECT cc.claim_job_batch_verification($1,$2,$3,$4,$5) AS result',
        [
          customerId,
          batch.jobId,
          batch.batch,
          Number(row['result_version']),
          attempt,
        ],
      );
      // A held batch starts no second flow. A rejected claim changes nothing.
      if (claimed?.outcome !== 'claimed') return;
      await this.orchestration.startDeviceUpdateReconcile({
        customerId,
        jobId: batch.jobId,
        operationNumber: 'all',
        batch: batch.batch,
        verifyAttempt: attempt,
        correlationId: randomUUID(),
      });
    } catch {
      // A failed claim or start is not retried. The verify lease lapses after 120 seconds.
    }
  }

  /**
   * Start one poll flow for each due batch (addendum section 6.6 step 4). The call sets the poll
   * attempt and a ten-minute poll lease. A failed start waits for that lease to lapse.
   */
  private async pollBatchesLocked(customerId: string): Promise<void> {
    const picked =
      (await this.result<
        {
          jobId?: unknown;
          batch?: unknown;
          pollAttempt?: unknown;
          correlationId?: unknown;
        }[]
      >('SELECT cc.start_job_batch_polls($1) AS result', [customerId])) ?? [];
    for (const one of Array.isArray(picked) ? picked : []) {
      const jobId = String(one.jobId ?? '');
      const batch = Number(one.batch);
      const leaseId = String(one.pollAttempt ?? '');
      const correlationId = String(one.correlationId ?? '');
      if (jobId === '' || leaseId === '' || correlationId === '') continue;
      if (!Number.isInteger(batch) || batch < 0) continue;
      try {
        await this.orchestration.startJobBatchPoll({
          customerId,
          jobId,
          batch,
          leaseId,
          correlationId,
        });
      } catch {
        // The ten-minute poll lease lapses, and the next tick retries.
      }
    }
  }

  /**
   * A terminal `job-changed` runs admission at once (design section 6.4). The tick repeats the
   * work, so a lost event only waits for the next tick.
   */
  async changed(customerId: string, jobId: string): Promise<void> {
    await this.exclusive(async () => {
      // Section 4.1: every job-changed event runs one dispatch pass, so a freed slot starts the
      // next batch at once. A failed pass waits for the next tick and stops no terminal work.
      await this.step(() => this.dispatchBatchesLocked(customerId));
      const rows = await this.rows(
        `SELECT 1 FROM cc.jobs j WHERE j.customer_id=$1 AND j.job_id=$2
          AND j.kind IN ('device-update','device-command','device-status','device-import-apply','user-schema-change','user-attribute-update') AND j.status IN ${slotReleased}`,
        [customerId, jobId],
      );
      // A job that keeps no write slot frees it for the next admission.
      if (rows.length === 0) return;
      await this.admitLocked(customerId);
    });
  }

  /** A failed step leaves the next step and the next tick to repair the state. */
  private async step<T>(run: () => Promise<T>): Promise<T | undefined> {
    try {
      return await run();
    } catch {
      return undefined;
    }
  }

  /** One admission decision (design section 6.5). Returns true when the start was refused. */
  async admit(customerId: string): Promise<boolean> {
    return this.exclusive(() => this.admitLocked(customerId));
  }

  private async admitLocked(customerId: string): Promise<boolean> {
    const after = await this.maxPublication(customerId);
    // Card B10e removed the hold parameter. The admission reads the customer only.
    const admitted = await this.result<AdmittedJob | null>(
      'SELECT cc.admit_device_update_job($1) AS result',
      [customerId],
    );
    // An admission, a label, a refused start, and a recovery run publish at once (design sections
    // 3.2, 6.5). A publication failure leaves the rows for the relay and cancels no committed
    // start (R1-F1).
    await this.publishCommittedRows(customerId, after);
    if (!admitted) return false;
    return this.startLocked(customerId, admitted);
  }

  /**
   * Start the admitted flow. Admission and the start share no transaction (design section 5.3).
   * Only a 4xx answer runs the refused start. A timeout, a network failure, and a 5xx answer change
   * nothing at once: the start deadline resolves them.
   */
  private async startLocked(
    customerId: string,
    admitted: AdmittedJob,
  ): Promise<boolean> {
    // A category job starts its own flow. A value job starts the value flow (design card K16,
    // K24). No other kind takes an admission after card B9c.
    if (String(admitted.kind ?? '') === 'user-schema-change')
      return this.startUserSchemaChangeLocked(customerId, admitted);
    if (String(admitted.kind ?? '') === 'user-attribute-update')
      return this.startUserAttributeUpdateLocked(customerId, admitted);
    return false;
  }

  /**
   * Start the one call of an admitted category job. Only a 4xx answer runs the refused start, and
   * a timeout or a 5xx answer waits for the start deadline.
   */
  private async startUserSchemaChangeLocked(
    customerId: string,
    admitted: AdmittedJob,
  ): Promise<boolean> {
    const jobId = String(admitted.jobId);
    const token = String(admitted.dispatchToken);
    let executionId: string;
    try {
      executionId = await this.orchestration.startUserSchemaChange({
        customerId,
        jobId,
        dispatchToken: token,
        correlationId: String(admitted.correlationId),
      });
    } catch (error) {
      if (
        error instanceof ServiceResponseError &&
        error.status >= 400 &&
        error.status < 500
      ) {
        const after = await this.maxPublication(customerId);
        await this.result(
          'SELECT cc.abandon_user_schema_change_start($1,$2,$3) AS result',
          [customerId, jobId, token],
        );
        await this.publishCommittedRows(customerId, after);
        return true;
      }
      return false;
    }
    await this.result(
      'SELECT cc.record_user_schema_change_start($1,$2,$3,$4) AS result',
      [customerId, jobId, token, executionId],
    ).catch(() => undefined);
    return false;
  }

  /**
   * Start the one run of an admitted value job. Only a 4xx answer runs the refused start, and a
   * timeout or a 5xx answer waits for the start deadline (design card K24, B section 7.2).
   */
  private async startUserAttributeUpdateLocked(
    customerId: string,
    admitted: AdmittedJob,
  ): Promise<boolean> {
    const jobId = String(admitted.jobId);
    const token = String(admitted.dispatchToken);
    let executionId: string;
    try {
      executionId = await this.orchestration.startUserAttributeUpdate({
        customerId,
        jobId,
        dispatchToken: token,
        correlationId: String(admitted.correlationId),
      });
    } catch (error) {
      if (
        error instanceof ServiceResponseError &&
        error.status >= 400 &&
        error.status < 500
      ) {
        const after = await this.maxPublication(customerId);
        await this.result(
          'SELECT cc.abandon_user_attribute_start($1,$2,$3) AS result',
          [customerId, jobId, token],
        );
        await this.publishCommittedRows(customerId, after);
        return true;
      }
      return false;
    }
    await this.result(
      'SELECT cc.record_user_attribute_start($1,$2,$3,$4) AS result',
      [customerId, jobId, token, executionId],
    ).catch(() => undefined);
    return false;
  }

  /**
   * Run the recovery functions and start what they ask for (design sections 5.3, 5.10, and 5).
   * `cc.recover_device_file_jobs` fails a lost export or validation run with `interrupted`.
   * `cc.recover_user_schema_change_jobs` restarts a category start and ends a lost category runner.
   * `cc.recover_user_attribute_jobs` restarts a value start and ends a lost value runner.
   */
  async recover(customerId: string): Promise<boolean> {
    return this.exclusive(() => this.recoverLocked(customerId));
  }

  private async recoverLocked(customerId: string): Promise<boolean> {
    const after = await this.maxPublication(customerId);
    const files =
      (await this.step(() =>
        this.result<{ failed?: unknown[] } | null>(
          'SELECT cc.recover_device_file_jobs($1) AS result',
          [customerId],
        ),
      )) ?? {};
    // A recovered file run needs no start and no reconcile: it ends Failed or Cancelled.
    const failedFiles = Array.isArray(files.failed) ? files.failed : [];
    // A category start that never claimed and a lost category runner need the same tick.
    const schema =
      (await this.step(() =>
        this.result<{ starts?: unknown[] } | null>(
          'SELECT cc.recover_user_schema_change_jobs($1) AS result',
          [customerId],
        ),
      )) ?? {};
    const schemaStarts = Array.isArray(schema.starts) ? schema.starts : [];
    // A value start that never claimed and a lost value runner need the same tick (B section 7.4).
    const value =
      (await this.step(() =>
        this.result<{ starts?: unknown[] } | null>(
          'SELECT cc.recover_user_attribute_jobs($1) AS result',
          [customerId],
        ),
      )) ?? {};
    const valueStarts = Array.isArray(value.starts) ? value.starts : [];
    for (const start of [...schemaStarts, ...valueStarts])
      await this.startLocked(customerId, start as AdmittedJob);
    // The recovery result is committed. A publication failure leaves its rows for the relay and
    // never drops a committed start (R1-F1).
    await this.publishCommittedRows(customerId, after);
    return (
      schemaStarts.length > 0 ||
      valueStarts.length > 0 ||
      failedFiles.length > 0
    );
  }

  private async maxPublication(customerId: string): Promise<string> {
    const row = (
      await this.rows(
        'SELECT COALESCE(max(publication_id),0) AS value FROM cc.job_publications WHERE customer_id=$1',
        [customerId],
      )
    )[0];
    return String(row?.['value'] ?? '0');
  }

  /**
   * Publish the rows that a committed dispatch decision produced. A Redis failure leaves them for the
   * relay and never cancels the start or the admission that follows (R1-F1).
   */
  private async publishCommittedRows(
    customerId: string,
    after: string,
  ): Promise<void> {
    await this.publishRows(customerId, after).catch(() => undefined);
  }

  /**
   * Publish the rows that one job service call committed, at once, and complete them
   * (design sections 3.2 and 6.5). A refresh row and a worker row stay for the relay.
   */
  private async publishRows(customerId: string, after: string): Promise<void> {
    const rows = await this.rows(
      `SELECT p.publication_id,p.job_id,j.display_id,j.revision,j.requested_by
        FROM cc.job_publications p JOIN cc.jobs j ON j.job_id=p.job_id
        WHERE p.customer_id=$1 AND p.publication_id>$2::bigint AND j.kind IN ('device-update','device-command','device-status','device-import-apply','user-schema-change','user-attribute-update')
          AND p.status_changed AND jsonb_array_length(p.device_ids)=0 AND jsonb_array_length(p.removed_ids)=0
        ORDER BY p.publication_id`,
      [customerId, after],
    );
    if (rows.length === 0) return;
    const jobs = new Map<string, Record<string, unknown>>();
    for (const row of rows) jobs.set(String(row['job_id']), row);
    for (const row of jobs.values())
      await this.publishJobChanged(customerId, row);
    await this.result('SELECT cc.complete_job_publications($1,$2) AS result', [
      customerId,
      JSON.stringify(rows.map((row) => Number(row['publication_id']))),
    ]);
  }

  private async publishJobChanged(
    customerId: string,
    row: Record<string, unknown>,
  ) {
    const event = jobEventSchema.parse({
      type: 'job-changed',
      jobId: String(row['job_id']),
      displayId: String(row['display_id']),
      revision: Number(row['revision']),
      requestedBy: String(row['requested_by']),
    });
    await this.cache.publish(
      jobEventsChannel(customerId),
      JSON.stringify(event),
    );
  }

  /** One relay run. One run executes at a time (design section 3.6). */
  async relay(): Promise<boolean> {
    if (this.relaying) return false;
    this.relaying = true;
    try {
      // A database outage skips this run; the next timer tick retries.
      const customers = await this.rows(
        'SELECT DISTINCT customer_id FROM cc.job_publications ORDER BY customer_id',
      ).catch(() => []);
      for (const row of customers) {
        try {
          await this.relayCustomer(String(row['customer_id']));
        } catch {
          // A Redis failure keeps this customer's rows for the next run.
        }
      }
      return true;
    } finally {
      this.relaying = false;
    }
  }

  private async relayCustomer(customerId: string): Promise<void> {
    const elements = await this.result<PublicationElement[]>(
      'SELECT cc.read_job_publications($1,$2) AS result',
      [customerId, JOB_RELAY_LIMIT],
    );
    if (!Array.isArray(elements) || elements.length === 0) return;
    const events: [string, string][] = [];
    const jobs = new Map<string, PublicationElement>();
    for (const element of elements) {
      const jobId = String(element.jobId);
      const deviceIds = (element.deviceIds ?? []).map(String);
      const removedIds = (element.removedIds ?? []).map(String);
      if (deviceIds.length > 0 || removedIds.length > 0) {
        // The relay bumps the query generation and publishes entity-batch. It never touches an
        // entity key: the API never writes the entity cache.
        await this.cache.increment(queryGenerationKey('device', customerId));
        events.push([
          entityEventsChannel(customerId),
          JSON.stringify(
            entityEventSchema.parse({
              type: 'entity-batch',
              jobId,
              entityType: 'device',
              batch: Number(element.batch),
              batchCount: Number(element.batchCount),
              ids: deviceIds,
              removedIds,
            }),
          ),
        ]);
      }
      // One job-changed per job per run, at the current revision that the relay read.
      if (!jobs.has(jobId)) jobs.set(jobId, element);
    }
    for (const element of jobs.values()) {
      events.push([
        jobEventsChannel(customerId),
        JSON.stringify(
          jobEventSchema.parse({
            type: 'job-changed',
            jobId: String(element.jobId),
            displayId: String(element.displayId),
            revision: Number(element.revision),
            requestedBy: String(element.requestedBy),
          }),
        ),
      ]);
    }
    // A publish failure throws here, so no row of this customer completes.
    for (const [channel, message] of events)
      await this.cache.publish(channel, message);
    await this.result('SELECT cc.complete_job_publications($1,$2) AS result', [
      customerId,
      JSON.stringify(elements.map((element) => Number(element.publicationId))),
    ]);
  }
}
