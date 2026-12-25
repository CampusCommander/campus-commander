import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { JobDetail } from '@campus/application-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { DeviceExportImportDialog } from './device-export-import-dialog';
import { DeviceExportImportStore } from './device-export-import.store';
import { exportOmittedText } from './device-export-messages';

/**
 * The omitted line of the export dialog (S1-Q4 A, V2-1 A, choice 26).
 *
 * The count comes from the export receipt alone. The store publishes it for the retained job of
 * the shown display ID, and the dialog renders one plain `.note` paragraph for a count above
 * zero. Nothing here reads a route or a stored value.
 */

const jobId = '0f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const person = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'District Admin',
};
/** A future expiry, so a ready file stays ready whenever the suite runs. */
const futureExpiry = () =>
  new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

const exportDetail = (overrides: Partial<JobDetail> = {}): JobDetail => ({
  jobId,
  displayId: 'EXP-001',
  revision: 3,
  action: 'export-devices',
  status: 'running',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 48 },
  requestedBy: person,
  createdAt: new Date(Date.now() - 60_000).toISOString(),
  startedAt: new Date(Date.now() - 50_000).toISOString(),
  finishedAt: null,
  progress: {
    total: 48,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 48,
  },
  phase: { name: 'write-rows', done: 32, total: 48 },
  exportSummary: { purpose: 'edit' },
  exportFile: null,
  importSummary: null,
  cancelRequest: null,
  failure: null,
  confirmedBy: null,
  previewDisplayId: null,
  changes: null,
  commandType: null,
  statusAction: null,
  deprovisionReason: null,
  targetOrgUnitPaths: null,
  canCancel: false,
  importSource: null,
  plan: null,
  importDisplayId: null,
  planJobs: null,
  executionCounts: null,
  correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  latestActivity: {
    at: new Date().toISOString(),
    failed: { count: 0, operations: [] },
    unknown: { count: 0, operations: [] },
  },
  ...overrides,
});

/** The completed job of the file step, with a downloaded CSV file. */
const finishedDetail = (displayId = 'EXP-001') =>
  exportDetail({
    displayId,
    revision: 9,
    status: 'completed',
    finishedAt: new Date().toISOString(),
    phase: null,
    progress: {
      total: 48,
      succeeded: 48,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 0,
    },
    exportFile: {
      name: `devices-for-editing-${displayId}.csv`,
      format: 'csv',
      sizeBytes: 7987,
      rows: 48,
      columns: 10,
      expiresAt: futureExpiry(),
      sheetUrl: null,
      canDownload: true,
    },
  });

const response = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as unknown as Response;

/** The export receipt with the count of this card, or without the key (S1-B8 default 0). */
const receipt = (omittedCount?: number) =>
  response({
    jobId,
    displayId: 'EXP-001',
    status: 'accepted',
    rows: 48,
    ...(omittedCount === undefined ? {} : { omittedCount }),
  });

const sheetAccessAvailable = {
  sheetExport: { available: true },
  driveImport: { available: true },
};

function setup(options: {
  detail?: JobDetail;
  /** The accepted export receipt, or the count that it answers. */
  omittedCount?: number;
  /** The detail that a later job read answers, for the another-display-ID check. */
  nextDetail?: JobDetail;
  /** Hold the second detail answer, so the shown display ID fence is observable alone. */
  holdNextDetail?: boolean;
}) {
  const session = signal<{ identity: { id: string } }>({
    identity: { id: person.id },
  });
  let detailReads = 0;
  let releaseHold: () => void = () => undefined;
  const hold = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  const request = vi.fn(async (path: string) => {
    if (path === '/api/google/drive') return response(sheetAccessAvailable);
    if (path.startsWith('/api/jobs/')) {
      // Capture the read index before any await: a shared counter re-read after it lets
      // read 1 continue into read 2's hold.
      const read = ++detailReads;
      const body =
        read === 1
          ? (options.detail ?? exportDetail())
          : (options.nextDetail ?? options.detail ?? exportDetail());
      if (options.holdNextDetail && read === 2) await hold;
      return response(body);
    }
    return receipt(options.omittedCount);
  });
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: AuthStore,
        useValue: {
          session: () => session(),
          can: () => true,
          request,
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(DeviceExportImportDialog);
  fixture.componentRef.setInput(
    'tabId',
    '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
  );
  const store = TestBed.inject(DeviceExportImportStore);
  // The store reads the job through the same stub, and no stream reaches a server.
  store.eventSource = () =>
    ({
      addEventListener: () => undefined,
      close: () => undefined,
    }) as never;
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  const render = async () => {
    // The job read settles on a microtask and a timer, outside the fixture's own stability.
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const panel = () =>
    element.querySelector<HTMLElement>('section[role="dialog"]');
  const step = () => panel()?.querySelector<HTMLElement>('.step') ?? null;
  /** The primary action of the configure step. */
  const primary = () =>
    panel()?.querySelector<HTMLButtonElement>(
      '.export-actions button[mat-flat-button]',
    );
  const notes = () => [...(step()?.querySelectorAll('p.note') ?? [])];
  const text = () => panel()?.textContent?.replace(/\s+/g, ' ') ?? '';
  return {
    fixture,
    store,
    session,
    render,
    panel,
    step,
    primary,
    notes,
    text,
    request,
    releaseNextDetail: () => releaseHold(),
  };
}

afterEach(() => {
  TestBed.resetTestingModule();
  vi.useRealTimers();
});

beforeEach(() => {
  TestBed.resetTestingModule();
});

describe('exportOmittedText', () => {
  it('names the count in the plural, the singular, and the en-US format (U7)', () => {
    expect(exportOmittedText(2)).toBe(
      '2 selected devices are outside your access and are left out of the export.',
    );
    expect(exportOmittedText(1)).toBe(
      '1 selected device is outside your access and is left out of the export.',
    );
    expect(exportOmittedText(1234)).toBe(
      '1,234 selected devices are outside your access and are left out of the export.',
    );
    expect(exportOmittedText(0)).toBe('');
  });
});

describe('the store publishes the receipt count', () => {
  it('answers the receipt count (U5)', async () => {
    const { store, render, primary } = setup({ omittedCount: 2 });
    store.openExport(48);
    await render();
    primary()?.click();
    await render();
    expect(store.omittedCount()).toBe(2);
  });

  it('answers 0 for a receipt without the key (U5)', async () => {
    const { store, render, primary } = setup({});
    store.openExport(48);
    await render();
    primary()?.click();
    await render();
    expect(store.omittedCount()).toBe(0);
  });

  it('answers 0 after Done, and the count again on a reopen (U6)', async () => {
    const { store, render, primary } = setup({ omittedCount: 2 });
    store.openExport(48);
    await render();
    primary()?.click();
    await render();
    expect(store.omittedCount()).toBe(2);

    store.close();
    await render();
    store.openExport(48);
    await render();
    expect(store.step()).toBe('monitor');
    expect(store.omittedCount()).toBe(2);

    store.done();
    await render();
    expect(store.omittedCount()).toBe(0);
  });

  it('keeps the count through a detail read of the same job (U6)', async () => {
    const { store, render, primary } = setup({ omittedCount: 2 });
    store.openExport(48);
    await render();
    primary()?.click();
    await render();
    store.close();
    await render();
    // A reopen reads the job detail of the retained display ID, which keeps the count.
    store.openExport(48);
    await render();
    expect(store.displayId()).toBe('EXP-001');
    expect(store.omittedCount()).toBe(2);
  });

  it('answers 0 for another display ID before its detail settles (U6)', async () => {
    const { store, render, primary, releaseNextDetail } = setup({
      omittedCount: 2,
      nextDetail: finishedDetail('EXP-002'),
      holdNextDetail: true,
    });
    store.openExport(48);
    await render();
    primary()?.click();
    await render();
    expect(store.omittedCount()).toBe(2);

    // The detail read of EXP-002 is held. The shown display ID alone answers 0, so the
    // retained job of EXP-001 cannot supply its count to another display ID.
    store.openJob('EXP-002');
    expect(store.displayId()).toBe('EXP-002');
    expect(store.omittedCount()).toBe(0);

    // The detail retains EXP-002 without a count, because only its receipt holds one.
    releaseNextDetail();
    await render();
    expect(store.omittedCount()).toBe(0);
  });

  it('answers 0 on a new identity while the receipt count is still 2 (U6)', async () => {
    const { store, session, fixture, render, primary } = setup({
      omittedCount: 2,
    });
    store.openExport(48);
    await render();
    primary()?.click();
    await render();
    expect(store.omittedCount()).toBe(2);

    // A new identity releases every retained job of the earlier person.
    session.set({ identity: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } });
    fixture.detectChanges();
    await render();
    expect(store.omittedCount()).toBe(0);
  });
});

describe('the dialog line', () => {
  it('renders one note under the phases for a count of 2 (U8)', async () => {
    const { store, render, primary, step } = setup({ omittedCount: 2 });
    store.openExport(48);
    await render();
    primary()?.click();
    await render();
    expect(store.step()).toBe('monitor');
    const phases = step()?.querySelector('section.group');
    const note = phases?.nextElementSibling;
    expect(note?.matches('p.note')).toBe(true);
    expect(note?.textContent?.trim()).toBe(
      '2 selected devices are outside your access and are left out of the export.',
    );
    // One plain paragraph: no icon, no box, and no link.
    expect(note?.children.length).toBe(0);
  });

  it('renders no note for a count of 0 (U8)', async () => {
    const { store, render, primary, notes } = setup({});
    store.openExport(48);
    await render();
    primary()?.click();
    await render();
    expect(store.step()).toBe('monitor');
    expect(notes()).toHaveLength(0);
  });

  it('renders the same note for a Reports job (U8)', async () => {
    const { store, render, primary, notes } = setup({
      detail: exportDetail({ exportSummary: { purpose: 'report' } }),
      omittedCount: 2,
    });
    store.openReport(48, ['serialNumber']);
    await render();
    primary()?.click();
    await render();
    expect(store.purpose()).toBe('report');
    expect(notes().map((note) => note.textContent?.trim())).toEqual([
      '2 selected devices are outside your access and are left out of the export.',
    ]);
  });

  it('renders the note after the file card for a count of 2 (U9)', async () => {
    const { store, render, primary, step } = setup({
      detail: finishedDetail(),
      omittedCount: 2,
    });
    store.openExport(48);
    await render();
    primary()?.click();
    await render();
    expect(store.step()).toBe('file');
    const card = step()?.querySelector('.file-card');
    const note = card?.nextElementSibling;
    expect(note?.matches('p.note')).toBe(true);
    expect(note?.textContent?.trim()).toBe(
      '2 selected devices are outside your access and are left out of the export.',
    );
  });

  it('renders no note after the file card for a count of 0 (U9)', async () => {
    const { store, render, primary, notes } = setup({
      detail: finishedDetail(),
    });
    store.openExport(48);
    await render();
    primary()?.click();
    await render();
    expect(store.step()).toBe('file');
    expect(notes()).toHaveLength(0);
  });
});
