import {
  auditReportReceiptSchema,
  type AuditReportReceipt,
  type AuditReportStartRequest,
} from '@campus/application-contracts';

/** The report route of the Audit API (audit technical design section 8, card 14). */
export const AUDIT_REPORTS_PATH = '/api/audit/reports';

/** The narrow AuthStore surface that the report start uses. */
export interface ReportStartAuth {
  request(path: string, body?: unknown): Promise<Response>;
}

/** A failed report start: the HTTP status, or 0 for a transport, parse, or schema fault. */
export class ReportStartError extends Error {
  constructor(readonly status: number) {
    super(`Report start failed (${status}).`);
    this.name = 'ReportStartError';
  }
}

/**
 * The change report start: one `POST /api/audit/reports` call. One request runs at a time, so a
 * second call while the first is pending sends nothing and answers null (card 16, guard G3).
 */
export class ReportStart {
  private pending: Promise<AuditReportReceipt> | null = null;

  constructor(private readonly auth: ReportStartAuth) {}

  /** The created report job, or null when another start still runs. */
  async start(
    request: AuditReportStartRequest,
  ): Promise<AuditReportReceipt | null> {
    if (this.pending) return null;
    const run = this.send(request);
    this.pending = run;
    try {
      return await run;
    } finally {
      if (this.pending === run) this.pending = null;
    }
  }

  private async send(
    request: AuditReportStartRequest,
  ): Promise<AuditReportReceipt> {
    let response: Response;
    try {
      response = await this.auth.request(AUDIT_REPORTS_PATH, {
        entityType: request.entityType,
        entityId: request.entityId,
      });
    } catch {
      throw new ReportStartError(0);
    }
    if (!response.ok) throw new ReportStartError(response.status);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ReportStartError(0);
    }
    const parsed = auditReportReceiptSchema.safeParse(body);
    if (!parsed.success) throw new ReportStartError(0);
    return parsed.data;
  }
}
