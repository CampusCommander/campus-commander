import * as z from 'zod';
import {
  auditRecordPageSchema,
  auditRecordPersonSchema,
  type AuditRecordPage,
  type AuditRecordPerson,
} from '@campus/application-contracts';
import { auditFilterQuery, type AuditFilter } from './audit-fields';

/** Rows per page. The API caps a page at 100. */
export const AUDIT_RECORDS_PAGE_SIZE = 50;

const AUDIT_PEOPLE_LIMIT = 20;

/** The narrow AuthStore surface that the Audit reads use. */
export interface AuditReaderAuth {
  request(path: string): Promise<Response>;
}

/** A failed Audit read: the HTTP status, or 0 for a transport, parse, or schema fault. */
export class AuditReadError extends Error {
  constructor(readonly status: number) {
    super(`Audit read failed (${status}).`);
    this.name = 'AuditReadError';
  }
}

/** The answer of `GET /api/audit/people` (card 11). */
export const auditPeopleAnswerSchema = z.strictObject({
  people: z.array(auditRecordPersonSchema).max(100),
});
export type AuditPeopleAnswer = z.infer<typeof auditPeopleAnswerSchema>;

/** The path of `GET /api/audit/records` for the filters and the cursor. */
export function auditRecordsPath(
  filters: readonly AuditFilter[],
  cursor: string | null,
): string {
  const query = auditFilterQuery(filters, cursor);
  const limit = `limit=${AUDIT_RECORDS_PAGE_SIZE}`;
  return `/api/audit/records?${query ? `${query}&${limit}` : limit}`;
}

/** The path of the Job owner people read. */
export function auditPeoplePath(query: string): string {
  return `/api/audit/people?query=${encodeURIComponent(query)}&limit=${AUDIT_PEOPLE_LIMIT}`;
}

async function readAnswer<Schema extends z.ZodTypeAny>(
  auth: AuditReaderAuth,
  path: string,
  schema: Schema,
): Promise<z.infer<Schema>> {
  const response = await auth.request(path);
  if (!response.ok) throw new AuditReadError(response.status);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new AuditReadError(0);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new AuditReadError(0);
  return parsed.data;
}

/** One page of the Audit records read, parsed with the card 10 contract (card 16 reuses it). */
export async function readAuditRecords(
  auth: AuditReaderAuth,
  filters: readonly AuditFilter[],
  cursor: string | null,
): Promise<AuditRecordPage> {
  return readAnswer(
    auth,
    auditRecordsPath(filters, cursor),
    auditRecordPageSchema,
  );
}

/** The people list of the Job owner autocomplete. */
export async function readAuditPeople(
  auth: AuditReaderAuth,
  query: string,
): Promise<AuditRecordPerson[]> {
  const answer = await readAnswer(
    auth,
    auditPeoplePath(query),
    auditPeopleAnswerSchema,
  );
  return answer.people;
}
