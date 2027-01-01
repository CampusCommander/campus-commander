import { Component, Injectable, signal, type Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import {
  deviceImportCountsSchema,
  deviceImportModeSchema,
  deviceImportReportViewSchema,
  jobImportPlanSchema,
  type JobDetail,
  type JobExportPurpose,
  type JobFailure,
  type JobSummary,
} from '@campus/application-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AuthStore } from '../auth.store';
import {
  DeviceExportImportDialog,
  ExportImportDialog,
} from './device-export-import-dialog';
import { DEVICE_EXPORT_IMPORT_PROFILE } from './device-export-import-profile';
import {
  DeviceExportImportStore,
  ExportImportStore,
} from './device-export-import.store';
import {
  exportFailureTextFor,
  exportLimitTextFor,
  exportOmittedTextFor,
  exportRefusalTextFor,
} from './device-export-messages';
import {
  executeFailureTextFor,
  importDriveFailureText,
  importDriveFailureTextFor,
  importFailureViewFor,
  importStoppedReadsLineFor,
  importUploadFailureTextFor,
  reportOldestLineFor,
  reportRefreshLineFor,
} from './device-import-messages';
import type {
  EntityNoun,
  ExportImportProfile,
  ExportImportTypes,
} from './export-import-profile';

/**
 * The shared store and the shared dialog with a made-up grid of items. Each word, route, and rule
 * comes from its profile, and the present device specs prove the device profile.
 */

/** The unit-test DOM has no `Blob.arrayBuffer`. Every browser that runs the app has one. */
if (typeof Blob.prototype.arrayBuffer !== 'function') {
  Blob.prototype.arrayBuffer = function arrayBuffer(this: Blob) {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(this);
    });
  };
}

/* ---------- The made-up grid ---------- */

const ITEM: EntityNoun = { one: 'item', many: 'items' };
const CELL = { clear: false, code: false, path: false };

const lineSchema = z.object({
  row: z.number().nullable(),
  itemId: z.string().nullable(),
  name: z.string(),
  change: z.object({ from: z.string(), to: z.string() }).nullable(),
  column: z.string().nullable(),
  submittedValue: z.string().nullable(),
  reason: z.string().nullable(),
  failed: z.boolean(),
});
/** The results page of this grid names no counts and no plan. */
const pageSchema = z.object({
  view: deviceImportReportViewSchema,
  page: z.number(),
  pageCount: z.number(),
  total: z.number(),
  lines: z.array(lineSchema),
});
const reportSchema = pageSchema.extend({
  counts: deviceImportCountsSchema,
  refresh: z.object({
    reads: z.number(),
    oldestObservedAt: z.string().nullable(),
  }),
  changes: z.object({ moves: z.number(), retired: z.number() }),
  plan: jobImportPlanSchema.nullable(),
});
const planSchema = z.object({ plan: jobImportPlanSchema });

interface ItemTypes extends ExportImportTypes {
  readonly request: {
    readonly purpose: JobExportPurpose;
    readonly selection: string;
    readonly columns: readonly string[];
  };
  readonly column: string;
  readonly changes: z.infer<typeof reportSchema>['changes'];
  readonly refresh: z.infer<typeof reportSchema>['refresh'];
  readonly line: z.infer<typeof lineSchema>;
}

const ITEM_PROFILE: ExportImportProfile<ItemTypes> = {
  drive: false,
  sheet: false,
  schedule: false,
  plainFormat: false,
  fileExpires: true,
  routes: { exports: '/api/items/exports' },
  // The present contracts bind a file, a source, and a plan to these two job actions.
  actions: { export: 'export-devices' },
  answers: {
    exportReceipt: z.object({
      displayId: z.string(),
      omittedCount: z.number(),
    }),
  },
  exportRequest: ({ tabId }, { purpose, columns }) => ({
    purpose,
    selection: tabId,
    columns,
  }),
  texts: {
    noun: ITEM,
    exportTitle: 'Export items',
    reportTitle: 'Create an item report',
    limit: (count) => exportLimitTextFor(ITEM, count),
    leftOut: (count) => exportOmittedTextFor(ITEM, count),
    exportRefusal: (status, reason) =>
      exportRefusalTextFor(ITEM, status, reason),
    exportFailure: (failure) => exportFailureTextFor(ITEM, failure),
    exportReceiptUnexpected:
      'Campus Commander answered an unexpected export receipt. Try again.',
    exportUnreachable:
      'Cannot reach Campus Commander. The export did not start.',
  },
  columnLabel: (column) => `Item ${column}`,
  help: [
    {
      id: 'export',
      label: 'Export',
      blocks: [
        { kind: 'paragraph', text: 'Export writes one row per item.' },
        { kind: 'heading', text: 'Columns' },
        { kind: 'table', head: ['Column', 'Use'], rows: [['Item ID', 'Key']] },
        { kind: 'list', items: ['Keep the first row.', 'Keep the Item ID.'] },
      ],
    },
    {
      id: 'import',
      label: 'Import',
      blocks: [
        { kind: 'terms', rows: [['Sync changes', 'Checks edited rows.']] },
        {
          kind: 'table',
          head: ['Shelf cell', 'Effect'],
          rows: [['SHELF:<code>', 'Moves the item']],
          code: true,
        },
      ],
    },
    {
      id: 'drive',
      label: 'Google Drive',
      blocks: [{ kind: 'paragraph', text: 'Item files in Google Drive.' }],
    },
  ],
  imports: {
    routes: { imports: '/api/items/imports' },
    actions: { validate: 'validate-device-import' },
    answers: {
      importReceipt: z.object({
        displayId: z.string(),
        mode: deviceImportModeSchema,
        name: z.string(),
      }),
      report: reportSchema,
      cancel: planSchema,
      execute: planSchema,
    },
    matchHeaders: (header) =>
      header[0] === 'Item ID'
        ? { ok: true }
        : { ok: false, reason: 'The file is missing the Item ID column.' },
    texts: {
      importTitle: 'Import items',
      refreshPhase: 'Refresh stale items',
      refresh: ({ reads }) => reportRefreshLineFor(ITEM, reads),
      oldest: (at) => reportOldestLineFor(ITEM, at),
      stoppedReads: (reads) => importStoppedReadsLineFor(ITEM, reads),
      uploadRefusal: (status, reason) =>
        importUploadFailureTextFor(ITEM, status, reason),
      validationFailure: (job) => importFailureViewFor(ITEM, job),
      executeRefusal: (status, reason) =>
        executeFailureTextFor('RETIRE', status, reason),
    },
    identity: {
      column: 'Item',
      route: '/items',
      id: (line) => line.itemId,
      linkLabel: (line) => `Open item ${line.itemId}`,
      name: (line) => line.name,
      missing: () => 'No such item',
    },
    change: {
      chip: () => ({ label: 'Shelf', tone: 'neutral' }),
      values: ({ from, to }) => ({
        current: { ...CELL, text: from, full: from },
        next: { ...CELL, text: to, full: to },
        note: '',
      }),
      cellText: (value) => value.text,
    },
    plan: {
      changes: ({ moves, retired }) => moves + retired,
      records: ({ proposed }) => proposed,
      summary: ({ moves, retired }) =>
        `Move ${moves} items · Retire ${retired}`,
      job: () => 'Execute creates one item job.',
      lines: ({ moves }) => [
        {
          key: 'move',
          action: 'Move items',
          line: '',
          scope: `${moves} items`,
        },
      ],
      oneWay: ({ retired }, lines) => [
        {
          key: 'retire',
          action: 'Retire',
          scope: `${retired} item: ${lines[0]?.name}`,
          reason: '(Worn out)',
          paragraphs: ['A retired item never returns.'],
        },
      ],
    },
    typedWord: {
      needed: ({ retired }) => retired > 0,
      label: 'Type RETIRE to confirm',
      error: 'Type RETIRE exactly.',
      matches: (typed) => typed.trim() === 'RETIRE',
    },
    results: {
      path: ({ jobs, view, page }) =>
        `/api/items/changes/${jobs[0]?.displayId}?view=${view}&page=${page}`,
      answer: pageSchema,
      operation: () => null,
      cell: ({ failed }) => ({
        chip: failed
          ? { label: 'Failed', tone: 'error' }
          : { label: 'Succeeded', tone: 'success' },
        failure: '',
        notes: [],
      }),
    },
  },
};

/** The profile of the store that the next case builds. */
let itemProfile = ITEM_PROFILE;

@Injectable({ providedIn: 'root' })
class ItemStore extends ExportImportStore<ItemTypes> {
  override get profile() {
    return itemProfile;
  }
}

/** The thin wrapper of a grid, as `DeviceExportImportDialog` is. */
@Component({
  selector: 'app-item-dialog',
  imports: [ExportImportDialog],
  template: `<app-export-import-dialog [source]="source" />`,
  providers: [{ provide: ExportImportStore, useExisting: ItemStore }],
})
class ItemDialog {
  readonly source: ItemTypes['source'] = {
    gridId: 'items',
    tabId: 'tab-1',
    sort: { field: 'name', direction: 'asc' },
  };
}

/* ---------- The answers of the API ---------- */

const uuid = (last: string) =>
  `0f1c2f0e-4c1e-4b8e-9a51-${last.padStart(12, '0')}`;
const lee = { id: uuid('a1'), displayName: 'Lee Example' };
const ago = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();
const plan = (state: 'open' | 'cancelled' | 'executed') => ({
  planId: uuid('b1'),
  revision: state === 'open' ? 1 : 2,
  state,
  expiresAt: ago(-60),
  changedBy: state === 'open' ? null : lee,
  changedAt: state === 'open' ? null : ago(1),
});

const base = () =>
  ({
    jobId: uuid('c1'),
    displayId: 'EXP-011',
    revision: 1,
    action: 'export-devices',
    status: 'running',
    entityType: 'user',
    scope: { kind: 'rows', deviceCount: 3 },
    requestedBy: lee,
    createdAt: ago(9),
    startedAt: ago(8),
    finishedAt: null,
    progress: {
      total: 3,
      succeeded: 0,
      failed: 0,
      unknown: 0,
      skipped: 0,
      expired: 0,
      cancelled: 0,
      pending: 3,
    },
    phase: { name: 'write-rows', done: 1, total: 3 },
    exportSummary: null,
    importSummary: null,
    failure: null,
    cancelRequest: null,
  }) satisfies JobSummary;
const job = (overrides: Partial<JobDetail>): JobDetail => ({
  ...base(),
  exportSummary: { purpose: 'edit' },
  exportFile: null,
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
  correlationId: uuid('d1'),
  latestActivity: {
    at: ago(1),
    failed: { count: 0, operations: [] },
    unknown: { count: 0, operations: [] },
  },
  ...overrides,
});
const importJob = (overrides: Partial<JobDetail>): JobDetail =>
  job({
    jobId: uuid('c2'),
    displayId: 'IMP-011',
    action: 'validate-device-import',
    phase: { name: 'refresh', done: 2, total: 3 },
    exportSummary: null,
    importSummary: {
      mode: 'sync-changes',
      planState: null,
      proposed: 0,
      rejected: 0,
      refusal: null,
    },
    importSource: {
      name: 'items.csv',
      sourceType: 'csv',
      sizeBytes: 64,
      rowsRead: 3,
      candidateRows: 3,
      tabTitle: null,
      refusalText: null,
    },
    ...overrides,
  });

const line = (overrides: Partial<ItemTypes['line']>): ItemTypes['line'] => ({
  row: 2,
  itemId: 'I-1',
  name: 'Tripod',
  change: { from: 'Shelf A', to: 'Shelf B' },
  column: null,
  submittedValue: null,
  reason: null,
  failed: false,
  ...overrides,
});
/** One line for each view, as the four views name them. */
const linesOf = (view: string) =>
  view === 'rejected'
    ? [
        line({
          itemId: null,
          change: null,
          column: 'Item ID',
          submittedValue: 'I-9',
          reason: 'No item has this ID.',
        }),
      ]
    : view === 'warnings'
      ? [line({ row: null, itemId: null, change: null, reason: 'New column.' })]
      : [line({ failed: view === 'failed' })];
const page = (path: string) => {
  const view = new URL(path, 'http://x').searchParams.get('view') ?? '';
  return { view, page: 0, pageCount: 1, total: 1, lines: linesOf(view) };
};

const answer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

/* ---------- The page ---------- */

function setup(
  profile: Partial<ExportImportProfile<ItemTypes>> = {},
  more: { resultsPage?: (path: string) => unknown } = {},
) {
  itemProfile = { ...ITEM_PROFILE, ...profile };
  /** The job that each display ID answers. A case replaces it, as the worker does. */
  const jobs = new Map<string, JobDetail>();
  const calls: { path: string; body?: unknown }[] = [];
  const session = signal<{ identity: { id: string } } | null>({
    identity: { id: lee.id },
  });
  const request = vi.fn(async (path: string, body?: unknown) => {
    calls.push({ path, body });
    if (path === '/api/google/drive')
      return answer({
        sheetExport: { available: true },
        driveImport: { available: true },
      });
    if (path.startsWith('/api/jobs/'))
      return answer(jobs.get(path.slice('/api/jobs/'.length)) ?? {});
    if (path === '/api/items/exports')
      return answer({ displayId: 'EXP-011', omittedCount: 1 });
    if (path === '/api/devices/exports')
      return answer({
        jobId: uuid('c9'),
        displayId: 'EXP-001',
        status: 'accepted',
        rows: 48,
      });
    if (path.endsWith('/cancel')) return answer({ plan: plan('cancelled') });
    if (path.endsWith('/execute')) return answer({ plan: plan('executed') });
    if (path.startsWith('/api/items/changes/'))
      return answer(more.resultsPage?.(path) ?? page(path));
    if (path.includes('/report?'))
      return answer({
        ...page(path),
        counts: {
          rows: 3,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 2,
          rejected: 1,
        },
        refresh: { reads: 2, oldestObservedAt: null },
        changes: { moves: 1, retired: 1 },
        plan: plan('open'),
      });
    // The upload and Validate again answer the same receipt.
    return answer({
      displayId: 'IMP-011',
      mode: 'sync-changes',
      name: 'items.csv',
    });
  });
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: AuthStore, useValue: { session, can: () => true, request } },
    ],
  });
  let connections = 0;
  /** Renders the wrapper of one grid, whose store counts each live connection that it opens. */
  const show = (
    wrapper: Type<unknown>,
    store: Pick<ItemStore, 'eventSource'>,
  ) => {
    store.eventSource = () => {
      connections += 1;
      return { addEventListener: vi.fn(), close: vi.fn() } as never;
    };
    const fixture = TestBed.createComponent(wrapper);
    if (wrapper === DeviceExportImportDialog)
      fixture.componentRef.setInput('tabId', 'tab-1');
    fixture.detectChanges();
    return fixture;
  };
  const store = TestBed.inject(ItemStore);
  const fixture = show(ItemDialog, store);
  const element: HTMLElement = fixture.nativeElement;
  const settle = async () => {
    for (let turn = 0; turn < 6; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  /** Every text and every accessible name of the dialog, its tooltips included. */
  const words = () =>
    [
      element.textContent,
      document.querySelector('.cdk-describedby-message-container')?.textContent,
      ...[...element.querySelectorAll('*')].flatMap((node) =>
        ['aria-label', 'aria-description', 'title', 'data-label', 'href'].map(
          (name) => node.getAttribute(name),
        ),
      ),
    ]
      .join(' ')
      .replace(/\s+/g, ' ');
  const button = (label: string) =>
    [...element.querySelectorAll<HTMLButtonElement>('button')].find((node) =>
      node.textContent?.replace(/\s+/g, ' ').trim().startsWith(label),
    );
  const click = async (label: string) => {
    const found = button(label);
    if (!found) throw new Error(`The dialog shows no button ${label}.`);
    found.click();
    await settle();
  };
  /** The dialog shows this step with these texts, and no text or name holds the device word. */
  const expectStep = (step: string, ...texts: string[]) => {
    expect(store.step()).toBe(step);
    for (const text of texts) expect(words()).toContain(text);
    expect(words()).not.toMatch(/device/i);
  };
  const paths = () => calls.map(({ path }) => path);
  return {
    store,
    element,
    jobs,
    calls,
    paths,
    session,
    show,
    connections: () => connections,
    settle,
    words,
    button,
    click,
    expectStep,
  };
}

/** Chooses a CSV file and starts its validation, which answers a running job. */
async function validate(grid: ReturnType<typeof setup>, header = 'Item ID') {
  grid.jobs.set('IMP-011', importJob({}));
  grid.store.openImport();
  await grid.settle();
  await grid.store.chooseImportFile(
    new File([`${header},Shelf\r\nI-1,B\r\n`], 'items.csv'),
  );
  await grid.settle();
}

/** The validation ends with an open plan, and the entry opens its report. */
async function report(grid: ReturnType<typeof setup>) {
  await validate(grid);
  await grid.click('Start validation');
  grid.jobs.set(
    'IMP-011',
    importJob({ revision: 2, status: 'completed', plan: plan('open') }),
  );
  grid.store.openImport();
  await grid.settle();
}

afterEach(() => {
  TestBed.resetTestingModule();
  itemProfile = ITEM_PROFILE;
});

describe('the shared export and import dialog with a made-up grid', () => {
  it('names no device in the configure, running, and file steps', async () => {
    const grid = setup();
    grid.store.openExport(50_001);
    await grid.settle();
    grid.expectStep('configure', 'An edit export holds at most 50,000 items.');
    grid.store.openReport(3, ['name']);
    await grid.settle();
    grid.expectStep('configure', 'Create an item report', 'Item name');

    grid.jobs.set('EXP-011', job({}));
    grid.store.openExport(3);
    await grid.settle();
    grid.expectStep('configure', 'Export items', '3 selected items');
    await grid.click('Export 3 items');
    grid.expectStep('monitor', 'Write rows', '1 selected item is outside');

    grid.jobs.set(
      'EXP-011',
      job({
        revision: 2,
        status: 'completed',
        exportFile: {
          name: 'items.csv',
          format: 'csv',
          sizeBytes: 64,
          rows: 3,
          columns: 2,
          expiresAt: ago(-60),
          sheetUrl: null,
          canDownload: true,
        },
      }),
    );
    grid.store.openExport(3);
    await grid.settle();
    grid.expectStep('file', 'Ready', '/api/items/exports/EXP-011/file');
    expect(grid.calls[0]).toEqual({
      path: '/api/items/exports',
      body: { purpose: 'edit', selection: 'tab-1', columns: [] },
    });
  });

  it('names no device from the import setup to the results', async () => {
    const grid = setup();
    await validate(grid, 'Name');
    grid.expectStep('import', 'The file is missing the Item ID column.');
    await validate(grid);
    grid.expectStep('import', 'Import items', 'items.csv');
    await grid.click('Start validation');
    grid.expectStep('validation', 'Refresh stale items', '2 of 3');

    grid.jobs.set(
      'IMP-011',
      importJob({ revision: 2, status: 'completed', plan: plan('open') }),
    );
    grid.store.openImport();
    await grid.settle();
    grid.expectStep(
      'report',
      'Proposed changes: Move 1 items · Retire 1',
      'Validation refreshed 2 stale items',
      'No item needed a refresh.',
      'Open item I-1',
      'Tripod',
      'Shelf B',
      '/items/I-1',
      '/api/items/imports/IMP-011/rejected',
    );
    await grid.click('Rejected rows');
    grid.expectStep('report', 'No such item', 'No item has this ID.');
    await grid.click('Warnings');
    grid.expectStep('report', 'Header row', 'New column.');
    await grid.click('Proposed changes');

    await grid.click('Execute 2 changes');
    grid.expectStep(
      'confirm',
      'Execute 2 changes on 2 items?',
      'Execute creates one item job.',
      'Move items',
      '1 item: Tripod',
      'A retired item never returns.',
      'Type RETIRE to confirm',
    );
    grid.store.typedPhrase.set('RETIRE');
    await grid.settle();

    grid.jobs.set(
      'IMP-011',
      importJob({
        revision: 3,
        status: 'completed',
        plan: plan('executed'),
        planJobs: [
          {
            ...base(),
            jobId: uuid('c3'),
            displayId: 'CHG-011',
            action: 'set-attributes',
            phase: null,
          },
        ],
        executionCounts: {
          succeeded: 1,
          failed: 1,
          unknown: 0,
          skipped: 0,
          expired: 0,
          cancelled: 0,
          pending: 0,
          notRun: 0,
        },
      }),
    );
    await grid.click('Execute 2 changes');
    // The results page of this grid names no plan, so the line comes from the job.
    grid.expectStep(
      'results',
      'CHG-011',
      'Open item I-1',
      'Succeeded',
      'Executed by Lee Example',
    );
    await grid.click('Failed');
    grid.expectStep('results', 'Rows 1–1 of 1 change');
  });

  it('sends every request to a route of its profile', async () => {
    const grid = setup();
    await report(grid);
    await grid.store.cancelImport();
    await grid.store.revalidate();
    await grid.settle();
    await grid.click('Execute 2 changes');
    grid.store.typedPhrase.set('RETIRE');
    await grid.store.execute();
    await grid.settle();

    const own = grid.paths().filter((path) => !path.startsWith('/api/jobs/'));
    expect(new Set(own.map((path) => path.split('&page=')[0]))).toEqual(
      new Set([
        '/api/items/imports?mode=sync-changes&name=items.csv',
        '/api/items/imports/IMP-011/report?view=proposed',
        '/api/items/imports/IMP-011/report?view=rejected',
        '/api/items/imports/IMP-011/report?view=warnings',
        '/api/items/imports/IMP-011/revalidate',
        '/api/items/imports/IMP-011/cancel',
        '/api/items/imports/IMP-011/execute',
      ]),
    );
  });

  it('opens Execute with the word of its profile only', async () => {
    const grid = setup();
    await report(grid);
    await grid.click('Execute 2 changes');
    const type = async (word: string) => {
      const field = grid.element.querySelector<HTMLInputElement>(
        '.phrase-field input',
      );
      if (!field) throw new Error('The confirm step shows no typed word.');
      field.value = word;
      field.dispatchEvent(new Event('input'));
      await grid.settle();
    };
    expect(grid.button('Execute 2 changes')?.disabled).toBe(true);
    await type('DEPROVISION');
    expect(grid.button('Execute 2 changes')?.disabled).toBe(true);
    expect(grid.words()).toContain('Type RETIRE exactly.');
    await type('RETIRE');
    expect(grid.button('Execute 2 changes')?.disabled).toBe(false);
    await grid.click('Execute 2 changes');
    expect(
      grid.calls.find(({ path }) => path.endsWith('/execute'))?.body,
    ).toMatchObject({ typedPhrase: 'RETIRE' });
  });

  it.each([
    ['no switch', {}, [false, false, false, false], [0, 0]],
    ['the sheet switch', { sheet: true }, [true, false, false, true], [1, 0]],
    ['the drive switch', { drive: true }, [false, true, false, true], [0, 1]],
    [
      'the schedule switch',
      { schedule: true },
      [false, false, true, false],
      [0, 0],
    ],
  ])(
    'shows the controls, the help topic, and the reads of %s',
    async (_name, switches, shown, reads) => {
      const grid = setup(switches);
      const driveReads = () =>
        grid.paths().filter((path) => path.startsWith('/api/google/drive'))
          .length;
      grid.store.openExport(3);
      await grid.settle();
      const sheetCard = grid.words().includes('Google Sheet');
      const whenToRun = !!grid.element.querySelector('app-when-to-run');
      const exportReads = driveReads();
      grid.store.openImport();
      grid.store.toggleHelp();
      await grid.settle();
      const sourceCards = !!grid.element.querySelector('#source-label');
      const driveTopic = !!grid.button('Google Drive');
      expect([sheetCard, sourceCards, whenToRun, driveTopic]).toEqual(shown);
      expect([exportReads, driveReads() - exportReads]).toEqual(reads);
    },
  );

  it('shows each help topic as the data of its profile', async () => {
    const grid = setup();
    grid.store.openExport(3);
    grid.store.toggleHelp();
    await grid.settle();
    const body = () => grid.element.querySelector('.help-body')?.innerHTML;
    const text = (selector: string) =>
      [...grid.element.querySelectorAll(`.help-body ${selector}`)].map((node) =>
        node.textContent?.trim(),
      );
    expect(text('p, h4, th, td, li')).toEqual([
      'Export writes one row per item.',
      'Columns',
      'Column',
      'Use',
      'Item ID',
      'Key',
      'Keep the first row.',
      'Keep the Item ID.',
    ]);
    await grid.click('Import');
    expect(text('dt, dd, thead th')).toEqual([
      'Sync changes',
      'Checks edited rows.',
      'Shelf cell',
      'Effect',
    ]);
    expect(body()).toContain('<code');
    expect(text('code')).toEqual(['SHELF:<code>']);
  });

  it('keeps the job of each grid apart on one live connection', async () => {
    const grid = setup();
    const devices = TestBed.inject(DeviceExportImportStore);
    grid.show(DeviceExportImportDialog, devices);
    grid.jobs.set('EXP-011', job({}));
    grid.jobs.set('EXP-001', job({ jobId: uuid('c9'), displayId: 'EXP-001' }));
    const startItems = async () => {
      grid.store.openExport(3);
      await grid.settle();
      await grid.click('Export 3 items');
    };
    const startDevices = async () => {
      devices.openExport(48);
      await devices.submit({
        gridId: 'devices',
        tabId: 'tab-1',
        purpose: 'edit',
        format: 'csv',
        sort: { field: 'serialNumber', direction: 'asc' },
        columns: [],
      });
      await grid.settle();
    };
    const active = () => [
      grid.store.activeJobs().edit?.displayId,
      devices.activeJobs().edit?.displayId,
    ];
    await startItems();
    await startDevices();
    expect(active()).toEqual(['EXP-011', 'EXP-001']);
    expect(grid.connections()).toBe(1);

    grid.store.done();
    expect(active()).toEqual([undefined, 'EXP-001']);
    expect(devices.open()).toBe(true);
    await startItems();
    devices.done();
    expect(active()).toEqual(['EXP-011', undefined]);

    await startDevices();
    expect(active()).toEqual(['EXP-011', 'EXP-001']);
    grid.session.set({ identity: { id: uuid('a2') } });
    await grid.settle();
    expect(active()).toEqual([undefined, undefined]);
    expect([grid.store.open(), devices.open()]).toEqual([false, false]);
  });

  it('keeps the Failed view over a job event and a page turn and follows the results pager (R24)', async () => {
    const planJob = {
      ...base(),
      jobId: uuid('c3'),
      displayId: 'CHG-011',
      action: 'apply-user-import',
      status: 'completed',
      finishedAt: ago(1),
      phase: null,
      progress: {
        total: 2,
        succeeded: 0,
        failed: 2,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
      },
    } satisfies JobSummary;
    const executed = importJob({
      status: 'completed',
      finishedAt: ago(1),
      phase: null,
      plan: plan('executed'),
      planJobs: [planJob],
      executionCounts: {
        succeeded: 0,
        failed: 2,
        unknown: 0,
        skipped: 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
        notRun: 0,
      },
    });
    const distinct = (path: string) => {
      const url = new URL(path, 'http://x');
      const view = url.searchParams.get('view') ?? '';
      const pageIndex = Number(url.searchParams.get('page') ?? '0');
      const names = ['Failed alpha', 'Failed beta'];
      return {
        view,
        page: pageIndex,
        pageCount: 2,
        total: 2,
        lines: [
          line({
            itemId: `I-${pageIndex + 1}`,
            name: names[pageIndex] ?? 'Failed gamma',
            failed: view === 'failed',
          }),
        ],
      };
    };
    const grid = setup(
      {},
      {
        resultsPage: (path) => {
          const pageIndex = Number(
            new URL(path, 'http://x').searchParams.get('page') ?? '0',
          );
          if (pageIndex > 1) {
            // A past-end request still names the real page count; the store moves to the last page.
            return {
              ...distinct('/x?view=failed&page=1'),
              page: 1,
              pageCount: 2,
              total: 2,
            };
          }
          return distinct(path);
        },
      },
    );
    grid.jobs.set('IMP-011', executed);
    grid.store.openJob('IMP-011');
    await grid.settle();
    expect(grid.store.step()).toBe('results');
    await grid.store.setReportView('failed');
    await grid.settle();
    const resultCalls = () =>
      grid
        .paths()
        .filter((path) => path.startsWith('/api/items/changes/'))
        .map((path) => {
          const url = new URL(path, 'http://x');
          return `${url.searchParams.get('view')}/${url.searchParams.get('page')}`;
        });
    expect(resultCalls().at(-1)).toBe('failed/0');
    expect(grid.words()).toContain('Failed alpha');

    // A event of the plan job refreshes the same tab and page, not All changes.
    const detailReads = () =>
      grid.paths().filter((path) => path === '/api/jobs/IMP-011').length;
    const beforeEvent = detailReads();
    (grid.store as unknown as { onEvent: (data: string) => void }).onEvent(
      JSON.stringify({
        type: 'job-changed',
        jobId: planJob.jobId,
        displayId: 'CHG-011',
        revision: 2,
        requestedBy: lee.id,
      }),
    );
    await vi.waitFor(() => expect(detailReads()).toBeGreaterThan(beforeEvent), {
      timeout: 2000,
    });
    await grid.settle();
    expect(grid.store.step()).toBe('results');
    expect(grid.store.resultsView()).toBe('failed');
    expect(grid.store.reportPage()).toBe(0);
    expect(grid.words()).toContain('Failed alpha');

    // Next follows to the second distinct failed row and keeps the Failed view.
    const next = (): HTMLButtonElement | null =>
      grid.element.querySelector<HTMLButtonElement>(
        'button[aria-label="Next results page"]',
      );
    expect(next()?.disabled).toBe(false);
    next()?.click();
    await vi.waitFor(() => expect(grid.store.reportPage()).toBe(1), {
      timeout: 2000,
    });
    await grid.settle();
    expect(grid.store.resultsView()).toBe('failed');
    expect(resultCalls()).toContain('failed/1');
    expect(grid.words()).toContain('Failed beta');

    // The same route pages back to the first row.
    const previous = (): HTMLButtonElement | null =>
      grid.element.querySelector<HTMLButtonElement>(
        'button[aria-label="Previous results page"]',
      );
    previous()?.click();
    await vi.waitFor(() => expect(grid.store.reportPage()).toBe(0), {
      timeout: 2000,
    });
    await grid.settle();
    expect(grid.store.resultsView()).toBe('failed');
    expect(grid.words()).toContain('Failed alpha');

    // A page past the last page corrects to the last page.
    (
      grid.store as unknown as {
        requestResults: (
          view: string,
          page: number,
          fresh: boolean,
          queued: boolean,
        ) => Promise<void>;
      }
    ).requestResults('failed', 2, false, true);
    await vi.waitFor(() => expect(grid.store.reportPage()).toBe(1), {
      timeout: 2000,
    });
    await grid.settle();
    expect(grid.store.resultsView()).toBe('failed');
    expect(resultCalls()).toContain('failed/2');
    expect(grid.words()).toContain('Failed beta');
  });

  it('gives each device text the noun of another grid', () => {
    const texts = DEVICE_EXPORT_IMPORT_PROFILE.texts;
    const deviceImports = DEVICE_EXPORT_IMPORT_PROFILE.imports;
    const items = ITEM_PROFILE.texts;
    const itemImports = ITEM_PROFILE.imports;
    if (!deviceImports || !itemImports)
      throw new Error('The item profile keeps its import texts.');
    const statuses = [400, 401, 403, 404, 409, 413, 422, 500];
    const failures: (JobFailure | null)[] = [
      'export-too-large',
      'storage-unavailable',
      'inventory-unavailable',
      'permission-changed',
      null,
    ];
    const pairs = [
      ...[0, 1, 2, 60_000].flatMap((count) => [
        [texts.limit(count), items.limit(count)],
        [texts.leftOut(count, 'edit'), items.leftOut(count, 'edit')],
        [
          deviceImports.texts.stoppedReads(count),
          itemImports.texts.stoppedReads(count),
        ],
      ]),
      ...statuses.flatMap((status) => [
        [
          texts.exportRefusal(status, 'nothing-selected'),
          items.exportRefusal(status, 'nothing-selected'),
        ],
        [
          deviceImports.texts.uploadRefusal(status, null),
          itemImports.texts.uploadRefusal(status, null),
        ],
        [
          importDriveFailureText(status, null, 'items.csv'),
          importDriveFailureTextFor(ITEM, status, null, 'items.csv'),
        ],
      ]),
      ...failures.flatMap((failure) => [
        [texts.exportFailure(failure), items.exportFailure(failure)],
        [
          deviceImports.texts
            .validationFailure(importJob({ failure }))
            .paragraphs.join(' '),
          itemImports.texts
            .validationFailure(importJob({ failure }))
            .paragraphs.join(' '),
        ],
      ]),
      [deviceImports.texts.oldest(null), itemImports.texts.oldest(null)],
    ];
    for (const [device, item] of pairs)
      expect(item).toBe(device.replaceAll('device', 'item'));
    expect(pairs.some(([device]) => device.includes('device'))).toBe(true);
  });
});
