import type { AuditRecordPage } from '@campus/application-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  AUDIT_RECORDS_PAGE_SIZE,
  AuditReadError,
  auditPeoplePath,
  auditRecordsPath,
  readAuditPeople,
  readAuditRecords,
  type AuditReaderAuth,
} from './audit-reader';
import type { AuditFilter } from './audit-fields';

const admin = {
  principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Review administrator',
};

const page: AuditRecordPage = {
  rows: [
    {
      kind: 'action',
      id: '11111111-1111-4111-8111-111111111111',
      at: '2026-12-19T15:31:00.000Z',
      event: 'assignment-changed',
      actor: admin,
      targetId: null,
      targetLabel: 'Lee Tran',
      detail: null,
      correlationId: '22222222-2222-4222-8222-222222222222',
    },
  ],
  matching: 1,
  nextCursor: null,
  observedAt: '2026-12-19T15:45:00.000Z',
};

const authOf = (response: Response) =>
  ({
    request: vi.fn(async () => response),
  }) satisfies AuditReaderAuth;

describe('auditRecordsPath', () => {
  it('sends the page size and the filter query', () => {
    const filters: AuditFilter[] = [{ field: 'source', value: 'jobs' }];
    const path = auditRecordsPath(filters, null);
    const url = new URL(path, 'http://example.test');
    expect(url.pathname).toBe('/api/audit/records');
    expect(url.searchParams.get('source')).toBe('jobs');
    expect(url.searchParams.get('limit')).toBe(String(AUDIT_RECORDS_PAGE_SIZE));
    expect(url.searchParams.get('cursor')).toBeNull();
  });

  it('sends entityType device with Entity ID and the cursor', () => {
    const url = new URL(
      auditRecordsPath(
        [{ field: 'entityId', value: '5CDHZNHYAH' }],
        'cursor-2',
      ),
      'http://example.test',
    );
    expect(url.searchParams.get('entityId')).toBe('5CDHZNHYAH');
    expect(url.searchParams.get('entityType')).toBe('device');
    expect(url.searchParams.get('cursor')).toBe('cursor-2');
    expect(url.searchParams.get('limit')).toBe('50');
  });
});

describe('readAuditRecords', () => {
  it('parses the answer with the card 10 schema', async () => {
    const auth = authOf(Response.json(page));
    await expect(
      readAuditRecords(auth, [{ field: 'source', value: 'actions' }], null),
    ).resolves.toEqual(page);
    expect(auth.request).toHaveBeenCalledWith(
      auditRecordsPath([{ field: 'source', value: 'actions' }], null),
    );
  });

  it('throws the status of a refused read', async () => {
    const auth = authOf(new Response(null, { status: 403 }));
    const error = await readAuditRecords(auth, [], null).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AuditReadError);
    expect((error as AuditReadError).status).toBe(403);
  });

  it('throws the status of a failed read', async () => {
    const auth = authOf(new Response(null, { status: 500 }));
    const error = await readAuditRecords(auth, [], null).catch(
      (caught: unknown) => caught,
    );
    expect((error as AuditReadError).status).toBe(500);
  });

  it('throws status 0 for an answer that fails the schema', async () => {
    const auth = authOf(Response.json({ rows: [], matching: 'many' }));
    const error = await readAuditRecords(auth, [], null).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AuditReadError);
    expect((error as AuditReadError).status).toBe(0);
  });

  it('throws status 0 for a body that is not JSON', async () => {
    const auth = authOf(new Response('not json', { status: 200 }));
    const error = await readAuditRecords(auth, [], null).catch(
      (caught: unknown) => caught,
    );
    expect((error as AuditReadError).status).toBe(0);
  });
});

describe('audit people read', () => {
  it('builds the people path with the query and limit', () => {
    const url = new URL(auditPeoplePath('Lee T'), 'http://example.test');
    expect(url.pathname).toBe('/api/audit/people');
    expect(url.searchParams.get('query')).toBe('Lee T');
    expect(url.searchParams.get('limit')).toBe('20');
  });

  it('parses the people answer', async () => {
    const auth = authOf(
      Response.json({
        people: [admin],
      }),
    );
    await expect(readAuditPeople(auth, 'Rev')).resolves.toEqual([admin]);
    expect(auth.request).toHaveBeenCalledWith(auditPeoplePath('Rev'));
  });

  it('throws status 0 for an invalid people answer', async () => {
    const auth = authOf(Response.json({ people: [{ principalId: 'x' }] }));
    const error = await readAuditPeople(auth, '').catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AuditReadError);
    expect((error as AuditReadError).status).toBe(0);
  });
});
