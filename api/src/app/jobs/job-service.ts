import {
  entityEventSchema,
  entityEventsChannel,
  jobEventSchema,
  jobEventsChannel,
  queryGenerationKey,
} from '@campus/application-contracts';
import { randomUUID } from 'node:crypto';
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

  /** One tick: the recovery functions and the batch steps. */
  async tick(): Promise<void> {
    await this.exclusive(async () => {
      for (const customer of await this.customers()) {
        // The file recovery of design section 5.
        await this.step(() => this.recoverLocked(customer));
        // Section 4.1: the batch recovery, the closing writes, and one dispatch pass. Each step
        // repairs its own state, so a failed step never stops the next one.
        const closing = await this.step(() =>
          this.recoverBatchesLocked(customer),
        );
        await this.step(() => this.closeBatchesLocked(customer, closing ?? []));
        await this.step(() => this.dispatchBatchesLocked(customer));
      }
      // Section 10.2 step 4: one expiry pass per tick. A failed pass waits for the next tick.
      await this.step(() => this.expireDetailsLocked());
    });
  }

  /** Delete the detail rows of each job unread for 30 minutes (section 10.2 step 4). */
  private async expireDetailsLocked(): Promise<void> {
    await this.rows('SELECT cc.expire_job_details() AS result');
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
   * A terminal `job-changed` runs one batch dispatch pass at once. The tick repeats the work, so a
   * lost event only waits for the next tick.
   */
  async changed(customerId: string, _jobId?: string): Promise<void> {
    await this.exclusive(async () => {
      // Section 4.1: every job-changed event runs one dispatch pass, so a freed slot starts the
      // next batch at once. A failed pass waits for the next tick and stops no terminal work.
      await this.step(() => this.dispatchBatchesLocked(customerId));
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

  /**
   * Run the recovery function of the device files and return whether it failed a run.
   * `cc.recover_device_file_jobs` fails a lost export or validation run with `interrupted`.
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
    // The recovery result is committed. A publication failure leaves its rows for the relay and
    // never drops a committed start (R1-F1).
    await this.publishCommittedRows(customerId, after);
    return failedFiles.length > 0;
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
