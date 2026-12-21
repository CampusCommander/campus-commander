import type { AuditReportStartRequest } from '@campus/application-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  AUDIT_REPORTS_PATH,
  ReportStart,
  ReportStartError,
  type ReportStartAuth,
} from './report-start';

const request: AuditReportStartRequest = {
  entityType: 'device',
  entityId: '5CDHZNHYAH',
};

const receipt = {
  jobId: '11111111-1111-4111-8111-111111111111',
  displayId: 'RPT-001',
};

function setup(response: () => Promise<Response>) {
  const auth: ReportStartAuth = { request: vi.fn(response) };
  return { auth, starter: new ReportStart(auth) };
}

describe('ReportStart', () => {
  it('sends one POST body with the entity type and entity ID', async () => {
    const { auth, starter } = setup(async () =>
      Response.json(receipt, { status: 201 }),
    );
    await expect(starter.start(request)).resolves.toEqual(receipt);
    expect(auth.request).toHaveBeenCalledTimes(1);
    expect(auth.request).toHaveBeenCalledWith(AUDIT_REPORTS_PATH, {
      entityType: 'device',
      entityId: '5CDHZNHYAH',
    });
  });

  it('sends one request while a start runs and ignores a second call', async () => {
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => (release = resolve));
    const { auth, starter } = setup(() => pending);
    const first = starter.start(request);
    const second = starter.start(request);
    await expect(second).resolves.toBeNull();
    expect(auth.request).toHaveBeenCalledTimes(1);
    release(Response.json(receipt, { status: 201 }));
    await expect(first).resolves.toEqual(receipt);
  });

  it('allows a later start after the first finishes', async () => {
    const { auth, starter } = setup(async () =>
      Response.json(receipt, { status: 201 }),
    );
    await starter.start(request);
    await starter.start({
      entityType: 'user',
      entityId: '110000000000000000001',
    });
    expect(auth.request).toHaveBeenCalledTimes(2);
    expect(auth.request).toHaveBeenLastCalledWith(AUDIT_REPORTS_PATH, {
      entityType: 'user',
      entityId: '110000000000000000001',
    });
  });

  it('raises the HTTP status of a refused start', async () => {
    const { starter } = setup(async () =>
      Response.json({ reason: 'forbidden' }, { status: 403 }),
    );
    await expect(starter.start(request)).rejects.toBeInstanceOf(
      ReportStartError,
    );
    await expect(starter.start(request)).rejects.toMatchObject({ status: 403 });
  });

  it('raises a zero status for a transport fault or an unreadable answer', async () => {
    const transport = setup(async () => {
      throw new Error('offline');
    });
    await expect(transport.starter.start(request)).rejects.toMatchObject({
      status: 0,
    });
    const malformed = setup(async () =>
      Response.json({ displayId: 'RPT-001' }),
    );
    await expect(malformed.starter.start(request)).rejects.toMatchObject({
      status: 0,
    });
  });

  it('clears the pending start after a failure', async () => {
    const auth = {
      request: vi.fn(async () =>
        Response.json({ reason: 'failed' }, { status: 500 }),
      ),
    };
    const starter = new ReportStart(auth);
    await expect(starter.start(request)).rejects.toMatchObject({ status: 500 });
    auth.request.mockResolvedValueOnce(Response.json(receipt, { status: 201 }));
    await expect(starter.start(request)).resolves.toEqual(receipt);
  });
});
