import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { QueryResult } from 'pg';
import { z } from 'zod';
import {
  AUDIT_REPORT_DATA_KEYS,
  AUDIT_REPORT_HISTORY_LIMIT,
  auditReportDisplayIdPattern,
  auditReportItemSchema,
  auditReportJobItemsSchema,
  auditReportReceiptSchema,
  type AuditReportJobItems,
  type AuditReportJobType,
  type AuditReportReceipt,
  type AuditReportStartRequest,
  type SessionResponse,
} from '@campus/application-contracts';
import {
  createJobFileStore,
  reportPath,
  type JobFileStore,
} from '@campus/job-files';
import { translateCreate, type JobStart } from '../jobs/job-start';

/**
 * The change report start and file routes (audit technical design section 8 and section 11 card
 * 14).
 *
 * The start reads the entity history through `cc.read_entity_history`, freezes one jobConfig
 * item per index row, and starts a `deviceChangeReport` or `userChangeReport` job through
 * `JobStart.start`. The file route reads the execution through `cc.read_report_execution` and
 * streams `reportPath(jobId, executionId)` as a JSON attachment. Both SQL reads gate
 * `audit:read` inside the database, so the routes add no second permission rule.
 */

/** The database surface of the report reads. */
export interface QueryClient {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
}
export interface AuditReportsDatabase {
  connection: QueryClient;
}

/** The download answer of the report file route. */
export interface AuditReportFile {
  /** The download name of the file. */
  name: string;
  sizeBytes: number;
  stream: AsyncIterable<Buffer>;
}

/** The job file reads of the report file route. */
export type ReportFiles = Pick<JobFileStore, 'openRead' | 'exists'> & {
  /** The byte size of a stored file, from its store entry. */
  size(path: string): Promise<number>;
};

/**
 * The reads of the production job file store, built on demand. The store root is
 * `{location}/jobs`, the same root that `createJobFileStore` validates, so the size probe
 * resolves the bytes that `openRead` and `exists` read. A stored path stays relative to that
 * root. The store opens its root on the first read, so an API instance without a configured
 * artifacts location still starts, and only the report call that needs the store answers 503
 * `storage-unavailable`.
 */
export function reportFiles(
  location: string,
  store: (location: string) => Promise<JobFileStore>,
): ReportFiles {
  const root = join(location, 'jobs');
  let opened: Promise<JobFileStore> | undefined;
  const current = (): Promise<JobFileStore> => {
    opened ??= store(location).catch((error: unknown) => {
      opened = undefined;
      throw error;
    });
    return opened;
  };
  return {
    openRead: async (path) => (await current()).openRead(path),
    exists: async (path) => (await current()).exists(path),
    size: async (path) => {
      await current();
      return (await stat(join(root, path))).size;
    },
  };
}

const executionNumberPattern = /^[1-9]\d{0,8}$/;

/**
 * Parse the optional `execution` query of the file route. Another value names no execution, so
 * the route answers the body refusal of the report file.
 */
export function reportExecutionNumber(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !executionNumberPattern.test(value))
    throw new BadRequestException({ reason: 'invalid-report' });
  return Number(value);
}

/**
 * Map one refusal of the report reads to the route answer: an access refusal is 403
 * `forbidden`, and an invalid SQL argument is 400 `invalid-report`. Every other fault is an
 * infrastructure fault.
 */
export function translateReportError(error: unknown): never {
  if (error instanceof HttpException) throw error;
  const parsed = z.object({ code: z.string() }).safeParse(error);
  if (parsed.success && parsed.data.code === '42501')
    throw new ForbiddenException({ reason: 'forbidden' });
  if (parsed.success && parsed.data.code === '22023')
    throw new BadRequestException({ reason: 'invalid-report' });
  throw error;
}

/** The report job type of one start body entity type. */
export function auditReportJobType(
  entityType: AuditReportStartRequest['entityType'],
): AuditReportJobType {
  return entityType === 'device' ? 'deviceChangeReport' : 'userChangeReport';
}

/**
 * Build the report jobConfig items from the frozen index rows of the history read. Each item is
 * one card 13 item keyed by its row ordinal from zero, in the order that the read answered.
 */
export function buildAuditReportJobItems(
  rows: readonly unknown[],
): AuditReportJobItems {
  const items = rows.map((row, ordinal) => ({
    [String(ordinal)]: auditReportItemSchema.parse(row),
  }));
  return auditReportJobItemsSchema.parse(items);
}

/** The JSON download name of one report job. */
export function auditReportFileName(displayId: string): string {
  return `change-report-${displayId}.json`;
}

const reportExecutionSchema = z.strictObject({
  jobId: z.uuid(),
  visible: z.literal(true),
  folder: z.string().min(1),
  execution: z
    .strictObject({
      number: z.number().int().min(1),
      executionId: z.uuid(),
      status: z.string(),
    })
    .nullable(),
});

export interface AuditReportsServiceOptions {
  database: AuditReportsDatabase;
  launch: Pick<JobStart, 'start'>;
  location: string;
  store?: (location: string) => Promise<JobFileStore>;
  files?: ReportFiles;
}

export class AuditReportsService {
  private readonly database: AuditReportsDatabase;
  private readonly launch: Pick<JobStart, 'start'>;
  private readonly files: ReportFiles;

  constructor(options: AuditReportsServiceOptions) {
    this.database = options.database;
    this.launch = options.launch;
    this.files =
      options.files ??
      reportFiles(
        options.location,
        options.store ?? ((location) => createJobFileStore({ location })),
      );
  }

  private actor(session: SessionResponse): [string, number] {
    return [session.identity.id, session.identity.permissionVersion];
  }

  /** The connection customer of the session, through the audit:read gate. */
  private async customer(
    actor: string,
    version: number,
  ): Promise<string | null> {
    let customerId: unknown;
    try {
      const gate = await this.database.connection.query(
        'SELECT r.customer_id FROM cc.audit_reader($1,$2) r',
        [actor, version],
      );
      customerId = gate.rows[0]?.['customer_id'] ?? null;
    } catch (error) {
      translateReportError(error);
    }
    if (customerId === null) return null;
    if (typeof customerId !== 'string')
      throw new ServiceUnavailableException({ reason: 'storage-unavailable' });
    return customerId;
  }

  /** The frozen index rows of one entity, newest first. */
  private async history(
    actor: string,
    version: number,
    input: AuditReportStartRequest,
  ): Promise<unknown[]> {
    let result: unknown;
    try {
      const answer = await this.database.connection.query(
        'SELECT cc.read_entity_history($1::uuid,$2::integer,$3::text,$4::text) AS result',
        [actor, version, input.entityType, input.entityId],
      );
      result = answer.rows[0]?.['result'];
    } catch (error) {
      translateReportError(error);
    }
    return z.array(z.unknown()).max(AUDIT_REPORT_HISTORY_LIMIT).parse(result);
  }

  /**
   * Start one change report job of one entity. An entity without history answers 409
   * `no-history` and starts no job. The target count is the row count and the job carries no
   * action and no org-unit paths.
   */
  async start(
    session: SessionResponse,
    input: AuditReportStartRequest,
    correlationId: string,
  ): Promise<AuditReportReceipt> {
    const [actor, version] = this.actor(session);
    const rows = await this.history(actor, version, input);
    if (rows.length === 0)
      throw new ConflictException({ reason: 'no-history' });
    const items = buildAuditReportJobItems(rows);
    const customerId = await this.customer(actor, version);
    if (customerId === null)
      throw new ConflictException({ reason: 'connection-required' });
    const type = auditReportJobType(input.entityType);
    const dataKey = AUDIT_REPORT_DATA_KEYS[type];
    const answer = await this.launch
      .start({
        session,
        customerId,
        type,
        options: { entityType: input.entityType, entityId: input.entityId },
        data: { [dataKey]: items },
        targetCount: items.length,
        action: null,
        targetOrgUnitPaths: null,
        correlationId,
      })
      .catch((error: unknown) => translateCreate(error));
    return auditReportReceiptSchema.parse({
      jobId: answer.jobId,
      displayId: answer.displayId,
    });
  }

  /**
   * The report file of the latest or named execution of one report job. A malformed display ID,
   * a missing job, and a job of another kind read as 404 `job-not-found`; a job without a
   * report file reads as 404 `report-not-found`. The file opens before the answer starts, so a
   * storage fault still answers 503.
   */
  async file(
    session: SessionResponse,
    displayId: string,
    executionNumber?: number,
  ): Promise<AuditReportFile> {
    if (!auditReportDisplayIdPattern.test(displayId))
      throw new NotFoundException({ reason: 'job-not-found' });
    const [actor, version] = this.actor(session);
    const customerId = await this.customer(actor, version);
    if (customerId === null)
      throw new NotFoundException({ reason: 'job-not-found' });
    let result: unknown;
    try {
      const answer = await this.database.connection.query(
        'SELECT cc.read_report_execution($1::uuid,$2::integer,$3::text,$4::text,$5::integer) AS result',
        [actor, version, customerId, displayId, executionNumber ?? null],
      );
      result = answer.rows[0]?.['result'] ?? null;
    } catch (error) {
      translateReportError(error);
    }
    if (result === null || result === undefined)
      throw new NotFoundException({ reason: 'job-not-found' });
    const row = reportExecutionSchema.parse(result);
    if (row.execution === null)
      throw new NotFoundException({ reason: 'report-not-found' });
    const path = reportPath(row.jobId, row.execution.executionId);
    let sizeBytes: number;
    let stream: AsyncIterable<Buffer>;
    try {
      if (!(await this.files.exists(path)))
        throw new NotFoundException({ reason: 'report-not-found' });
      const size = await this.files.size(path);
      if (!Number.isSafeInteger(size) || size < 0)
        throw new Error('The report file holds no size.');
      sizeBytes = size;
      stream = await this.files.openRead(path);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(
        { reason: 'storage-unavailable' },
        { cause: error },
      );
    }
    return {
      name: auditReportFileName(displayId),
      sizeBytes,
      stream,
    };
  }
}
