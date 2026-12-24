import {
  BadRequestException,
  ForbiddenException,
  HttpException,
} from '@nestjs/common';
import { z } from 'zod';
import {
  auditRecordEntityTypeSchema,
  auditRecordFilterSchema,
  auditRecordPageSchema,
  auditRecordPersonSchema,
  auditRecordSourceSchema,
  securityEventSchema,
  type AuditRecordFilter,
  type AuditRecordPage,
  type SessionResponse,
} from '@campus/application-contracts';
import { actionOf } from '../jobs/jobs';

/**
 * The Audit records route and the people read of the Job owner filter (audit technical design
 * section 7 and section 11 cards 10 and 11).
 *
 * `cc.read_audit_records` answers the SQL page and its cursor object. This module encodes the
 * cursor to the opaque `nextCursor` string, maps the SQL job row with `actionOf`, and parses the
 * page with the card 10 contract before the reply.
 */

/** A repeated query key or a comma-separated value. The card 10 filter contract bounds the list. */
const many = <Schema extends z.ZodTypeAny>(schema: Schema, max = 100) =>
  z
    .preprocess(
      (value) =>
        value === undefined
          ? undefined
          : Array.isArray(value)
            ? value
            : String(value).split(','),
      z.array(schema).min(1).max(max),
    )
    .optional();

const timestamp = z.iso.datetime({ offset: true });

/** The query of `GET /api/audit/records`. It mirrors the card 10 filter contract and adds the cursor. */
export const auditRecordsQuerySchema = z.strictObject({
  source: auditRecordSourceSchema.optional(),
  entityType: auditRecordEntityTypeSchema.optional(),
  entityId: z.string().min(1).max(200).optional(),
  from: timestamp.optional(),
  to: timestamp.optional(),
  owner: many(z.uuid()),
  actionType: many(securityEventSchema),
  cursor: z.string().min(1).max(1024).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type AuditRecordsQuery = z.infer<typeof auditRecordsQuerySchema>;

/** The query of the people read of the Job owner filter. */
export const auditPeopleQuerySchema = z.strictObject({
  query: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type AuditPeopleQuery = z.infer<typeof auditPeopleQuerySchema>;

/** One page of people: a job owner or a platform action actor, by display name. */
export const auditPeopleSchema = z.strictObject({
  people: z.array(auditRecordPersonSchema).max(100),
});
export type AuditPeople = z.infer<typeof auditPeopleSchema>;

const FILTER_KEYS = [
  'source',
  'entityType',
  'entityId',
  'from',
  'to',
  'owner',
  'actionType',
] as const;

/** The card 10 filter object of a parsed query. The cursor and the limit are not filters. */
export function auditFiltersOf(input: AuditRecordsQuery): AuditRecordFilter {
  const filters: Record<string, unknown> = {};
  for (const key of FILTER_KEYS)
    if (input[key] !== undefined) filters[key] = input[key];
  return auditRecordFilterSchema.parse(filters);
}

/** The SQL cursor shape: the last row of the previous page. */
export const auditCursorSchema = z.strictObject({
  at: timestamp,
  kind: z.enum(['job', 'action']),
  id: z.uuid(),
});
export type AuditCursor = z.infer<typeof auditCursorSchema>;

const base64url = /^[A-Za-z0-9_-]+$/;

const invalidCursor = () =>
  new BadRequestException({ reason: 'invalid-cursor' });

/** Encode the SQL cursor as base64url JSON, 1 to 1,024 characters. */
export function encodeAuditCursor(cursor: AuditCursor): string {
  return Buffer.from(
    JSON.stringify({ at: cursor.at, kind: cursor.kind, id: cursor.id }),
  ).toString('base64url');
}

/** Decode one route cursor. A cursor that fails to decode or match answers 400 invalid-cursor. */
export function decodeAuditCursor(
  cursor: string | undefined,
): AuditCursor | null {
  if (cursor === undefined) return null;
  if (!base64url.test(cursor)) throw invalidCursor();
  const bytes = Buffer.from(cursor, 'base64url');
  if (bytes.toString('base64url') !== cursor) throw invalidCursor();
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  const parsed = auditCursorSchema.safeParse(value);
  if (!parsed.success) throw invalidCursor();
  return parsed.data;
}

/**
 * Map the two SQL refusals of the Audit reads. Every other fault stays an infrastructure fault.
 */
export function translateAuditError(error: unknown): never {
  if (error instanceof HttpException) throw error;
  const parsed = z.object({ code: z.string() }).safeParse(error);
  if (parsed.success && parsed.data.code === '42501')
    throw new ForbiddenException({ reason: 'forbidden' });
  if (parsed.success && parsed.data.code === '22023')
    throw new BadRequestException({ reason: 'invalid-audit-filter' });
  throw error;
}

const auditSqlPageSchema = z.strictObject({
  rows: z.array(z.unknown()),
  matching: z.number().int().min(0),
  nextCursor: auditCursorSchema.nullable(),
  observedAt: timestamp,
});

function mapAuditRow(row: unknown): unknown {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return row;
  const value = row as Record<string, unknown>;
  if (value['kind'] === 'job') {
    const mapped: Record<string, unknown> = {
      kind: 'job',
      id: value['id'],
      at: value['at'],
      jobId: value['jobId'],
      displayId: value['displayId'],
      type: value['type'],
      number: value['number'],
      action: actionOf({ kind: value['jobKind'], action: value['jobAction'] }),
      entityType: value['entityType'],
      scope: value['scope'],
      trigger: value['trigger'],
      owner: value['owner'],
      schedule: value['schedule'],
      status: value['status'],
      succeeded: value['succeeded'],
      failed: value['failed'],
      unknown: value['unknown'],
      expired: value['expired'],
      skipped: value['skipped'],
      cancelled: value['cancelled'],
    };
    if (value['entityOutcome'] !== undefined)
      mapped['entityOutcome'] = value['entityOutcome'];
    return mapped;
  }
  if (value['kind'] === 'action') {
    return {
      kind: 'action',
      id: value['id'],
      at: value['at'],
      event: value['event'],
      actor: value['actor'],
      targetId: value['targetId'],
      targetLabel: value['targetLabel'],
      detail: value['detail'],
      correlationId: value['correlationId'],
    };
  }
  return row;
}

/** Map the SQL page to the card 10 answer shape; the caller parses the page with the contract. */
export function mapAuditPage(result: unknown): unknown {
  const page = auditSqlPageSchema.parse(result);
  return {
    rows: page.rows.map(mapAuditRow),
    matching: page.matching,
    nextCursor:
      page.nextCursor === null ? null : encodeAuditCursor(page.nextCursor),
    observedAt: page.observedAt,
  };
}

/** One query result, as the API uses it. */
interface QueryResult {
  rows: Record<string, unknown>[];
}
interface QueryClient {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
}
export interface AuditDatabase {
  connection: QueryClient;
}

/**
 * The two Audit reads of card 11. Each SQL call gates `audit:read` inside the database; the
 * routes add no second permission rule.
 */
export class AuditRecordsService {
  private readonly database: AuditDatabase;

  constructor(database: AuditDatabase) {
    this.database = database;
  }

  private actor(session: SessionResponse): [string, number] {
    return [session.identity.id, session.identity.permissionVersion];
  }

  /** Read one page of Audit records through `cc.read_audit_records`. */
  async records(
    session: SessionResponse,
    input: AuditRecordsQuery,
  ): Promise<AuditRecordPage> {
    const cursor = decodeAuditCursor(input.cursor);
    const filters = auditFiltersOf(input);
    const [actor, version] = this.actor(session);
    let result: unknown;
    try {
      const answer = await this.database.connection.query(
        'SELECT cc.read_audit_records($1::uuid,$2::integer,$3::jsonb,$4::jsonb,$5::integer) AS result',
        [
          actor,
          version,
          JSON.stringify(filters),
          cursor === null ? null : JSON.stringify(cursor),
          input.limit ?? null,
        ],
      );
      result = answer.rows[0]?.['result'];
    } catch (error) {
      translateAuditError(error);
    }
    return auditRecordPageSchema.parse(mapAuditPage(result));
  }

  /**
   * Every person who owns a job of the connection customer or acts in a platform action. The
   * `cc.audit_reader` call gates `audit:read` before the people query runs.
   */
  async people(
    session: SessionResponse,
    input: AuditPeopleQuery,
  ): Promise<AuditPeople> {
    const [actor, version] = this.actor(session);
    const query = input.query ?? '';
    const limit = input.limit ?? 100;
    let rows: Record<string, unknown>[];
    try {
      const gate = await this.database.connection.query(
        'SELECT r.customer_id FROM cc.audit_reader($1,$2) r',
        [actor, version],
      );
      const customerId = gate.rows[0]?.['customer_id'] ?? null;
      const answer = await this.database.connection.query(
        `SELECT p.id, p.display_name
           FROM cc.application_principals p
          WHERE p.id IN (
            SELECT e.run_subject
              FROM cc.job_executions e
              JOIN cc.jobs j ON j.job_id = e.job_id
             WHERE j.customer_id = $1::text
               AND e.run_subject IS NOT NULL
            UNION
            SELECT ev.actor_id
              FROM cc.security_events ev
             WHERE ev.actor_id IS NOT NULL
          )
            AND ($2::text = '' OR p.display_name ILIKE $2 || '%')
          ORDER BY p.display_name, p.id
          LIMIT $3::integer`,
        [customerId, query, limit],
      );
      rows = answer.rows;
    } catch (error) {
      translateAuditError(error);
    }
    return auditPeopleSchema.parse({
      people: rows.map((row) => ({
        principalId: row['id'],
        displayName: row['display_name'],
      })),
    });
  }
}
