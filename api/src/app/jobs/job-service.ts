import {
  entityEventSchema,
  entityEventsChannel,
  jobEventSchema,
  jobEventsChannel,
  queryGenerationKey,
} from '@campus/application-contracts';

/** The relay runs on its own five-second timer (design section 3.6). */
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

export interface JobServiceOptions {
  database: JobServiceDatabase;
  cache: JobServiceCache;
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
 * The job event relay of design section 3.6, and the settlement of lost password resets. It runs
 * inside the API process as one instance and delivers every publication row. It holds no
 * orchestration and no job state.
 */
export class JobService {
  private readonly database: JobServiceDatabase;
  private readonly cache: JobServiceCache;
  private relaying = false;
  private settling = false;

  constructor(options: JobServiceOptions) {
    this.database = options.database;
    this.cache = options.cache;
  }

  private async rows(text: string, values: unknown[] = []) {
    return (await this.database.connection.query(text, values)).rows;
  }

  private async result<T>(text: string, values: unknown[] = []) {
    const rows = await this.rows(text, values);
    return rows[0]?.['result'] as T;
  }

  /**
   * Settle each password reset that its API process lost (S4 design section 3.5). The function reads
   * the age of each open reset, so it never ends a reset that still runs. One run executes at a
   * time. A failed run settles nothing, and the next timer tick retries.
   */
  async settleLostPasswordResets(): Promise<boolean> {
    if (this.settling) return false;
    this.settling = true;
    try {
      await this.rows('SELECT cc.settle_lost_password_resets() AS result');
      return true;
    } finally {
      this.settling = false;
    }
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
