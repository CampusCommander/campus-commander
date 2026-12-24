import { Component, computed, input, output, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import type {
  AuditRecordActionRow,
  AuditRecordJobRow,
  AuditRecordPage,
} from '@campus/application-contracts';
import { describe, expect, it, vi } from 'vitest';
import { formatTimestamp } from '../jobs/job-fields';
import { AuditFilterEditor } from './audit-filter';
import type { AuditFilter } from './audit-fields';
import { AuditRecordsPage } from './audit-records';
import { AuditRecordsStore } from './audit-records.store';

@Component({
  selector: 'app-audit-filter',
  template: '<p class="filter-stub"></p>',
})
class FilterStub {
  readonly editing = input<AuditFilter | null>(null);
  readonly people = input<unknown>();
  readonly applied = output<AuditFilter>();
  readonly closed = output<void>();
}

const admin = {
  principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Review administrator',
};

const job: AuditRecordJobRow = {
  kind: 'job',
  id: '33333333-3333-4333-8333-333333333333',
  at: '2026-12-19T15:42:00.000Z',
  jobId: '44444444-4444-4444-8444-444444444444',
  displayId: 'UPD-001',
  type: 'update-device-annotations',
  number: 1,
  action: 'update-device-annotations',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 3 },
  trigger: 'start',
  owner: admin,
  schedule: { displayId: 'SCH-003' },
  status: 'completed-with-errors',
  succeeded: 2,
  failed: 0,
  unknown: 0,
  expired: 0,
  skipped: 0,
  cancelled: 0,
};

const action: AuditRecordActionRow = {
  kind: 'action',
  id: '11111111-1111-4111-8111-111111111111',
  at: '2026-12-19T15:31:00.000Z',
  event: 'assignment-changed',
  actor: admin,
  targetId: null,
  targetLabel: 'Lee Tran',
  detail: null,
  correlationId: '22222222-2222-4222-8222-222222222222',
};

const page = (
  rows: AuditRecordPage['rows'] = [job, action],
  matching = rows.length,
  nextCursor: string | null = null,
  observedAt = '2026-12-19T15:45:00.000Z',
): AuditRecordPage => ({ rows, matching, nextCursor, observedAt });

function setup(
  options: {
    page?: AuditRecordPage | null;
    filters?: AuditFilter[];
    loading?: boolean;
    loaded?: boolean;
    reading?: boolean;
    refused?: boolean;
    stale?: boolean;
    error?: string;
    hasPrevious?: boolean;
    shownIndex?: number;
  } = {},
) {
  const pageSignal = signal<AuditRecordPage | null>(options.page ?? null);
  const filters = signal<AuditFilter[]>(options.filters ?? []);
  const store = {
    filters,
    page: pageSignal,
    loading: signal(options.loading ?? false),
    loaded: signal(options.loaded ?? true),
    reading: signal(options.reading ?? false),
    refreshing: signal(false),
    refused: signal(options.refused ?? false),
    stale: signal(options.stale ?? false),
    error: signal(options.error ?? ''),
    pageIndex: signal(0),
    shownIndex: signal(options.shownIndex ?? 0),
    hasPrevious: computed(() => options.hasPrevious ?? false),
    hasNext: computed(() => !!pageSignal()?.nextCursor),
    init: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    setFilters: vi.fn((next: AuditFilter[]) => filters.set(next)),
    clearFilters: vi.fn(),
    next: vi.fn(),
    previous: vi.fn(),
    people: vi.fn().mockResolvedValue([]),
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: AuditRecordsStore, useValue: store },
    ],
  });
  TestBed.overrideComponent(AuditRecordsPage, {
    remove: { imports: [AuditFilterEditor] },
    add: { imports: [FilterStub] },
  });
  const fixture = TestBed.createComponent(AuditRecordsPage);
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  const headers = () =>
    [...element.querySelectorAll('thead th')].map((header) =>
      header.textContent?.trim(),
    );
  const cells = () =>
    [...element.querySelectorAll('tbody tr')].map((row) =>
      [...row.querySelectorAll('td')].map((cell) => cell.textContent?.trim()),
    );
  const button = (name: string) =>
    [...element.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === name,
    );
  const filterEditor = () =>
    fixture.debugElement.query(By.directive(FilterStub))?.componentInstance as
      | FilterStub
      | undefined;
  return { fixture, element, store, headers, cells, button, filterEditor };
}

describe('AuditRecordsPage columns and rows', () => {
  it('shows the six columns and the When header sorted newest first', () => {
    const { element, headers } = setup({ page: page() });
    expect(headers()).toEqual([
      'Record',
      'What',
      'Entity or target',
      'Result',
      'Who',
      'When',
    ]);
    expect(
      element.querySelector('thead th:nth-child(6)')?.getAttribute('aria-sort'),
    ).toBe('descending');
    expect(element.querySelector('caption')?.textContent?.trim()).toBe(
      'Audit records, newest first',
    );
    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      'Audit records',
    );
    expect(element.querySelector('.subtitle')?.textContent?.trim()).toBe(
      'Platform-wide record · Jobs and platform actions',
    );
  });

  it('hides the Entity outcome column without an Entity ID filter', () => {
    const without = setup({
      page: page([{ ...job, entityOutcome: 'failed' }, action]),
    });
    expect(without.headers()).not.toContain('Entity outcome');
    expect(without.headers()).toHaveLength(6);
  });

  it('shows the Entity outcome column while an Entity ID filter applies', () => {
    const withId = setup({
      page: page([{ ...job, entityOutcome: 'failed' }, action]),
      filters: [{ field: 'entityId', value: '5CDHZNHYAH' }],
    });
    expect(withId.headers()).toEqual([
      'Record',
      'What',
      'Entity or target',
      'Result',
      'Entity outcome',
      'Who',
      'When',
    ]);
    expect(withId.element.textContent).toContain('Failed');
    expect(
      withId.element.querySelector('.status-chip.small.tone-error'),
    ).not.toBeNull();
  });

  it.each([
    ['succeeded', 'Succeeded', 'success'],
    ['failed', 'Failed', 'error'],
    ['unknown', 'Unknown', 'warning'],
    ['expired', 'Expired', 'warning'],
    ['skipped', 'Skipped', 'neutral'],
    ['cancelled', 'Cancelled', 'neutral'],
  ] as const)(
    'shows the entity outcome %s with its label and tone',
    (entityOutcome, label, tone) => {
      const { element } = setup({
        page: page([{ ...job, entityOutcome }]),
        filters: [{ field: 'entityId', value: '5CDHZNHYAH' }],
      });
      const chip = element.querySelector('.status-chip.small');
      expect(chip?.textContent?.trim()).toBe(label);
      expect(
        [...(chip?.classList ?? [])].filter((name) => name.startsWith('tone-')),
      ).toEqual([`tone-${tone}`]);
    },
  );

  it('shows each count of a job apart from its failed count', () => {
    const { cells } = setup({
      page: page([
        { ...job, succeeded: 38, failed: 1, unknown: 1, cancelled: 8 },
        { ...job, id: action.id, succeeded: 15, cancelled: 45 },
        { ...job, id: action.correlationId, succeeded: 0, skipped: 1 },
      ]),
    });
    expect(cells().map((row) => row[3])).toEqual([
      '38 succeeded1 failed · 1 unknown · 8 cancelled',
      '15 succeeded0 failed · 45 cancelled',
      '0 succeeded0 failed · 1 skipped',
    ]);
  });

  it('renders a job row with its details link, scope, counts, schedule line, and zero failed count', () => {
    const { element, cells } = setup({ page: page([job]) });
    const link = element.querySelector<HTMLAnchorElement>('a.details');
    expect(link?.getAttribute('aria-label')).toBe(
      'Open details for job UPD-001',
    );
    expect(link?.getAttribute('href')).toBe('/jobs/UPD-001');
    expect(element.querySelector('.job-id')?.textContent?.trim()).toBe(
      'UPD-001',
    );
    const row = cells()[0];
    expect(row?.[0]).toContain('UPD-001');
    expect(row?.[0]).toContain('Job');
    expect(row?.[1]).toBe('Update device annotations');
    expect(row?.[2]).toBe('Device3 devices');
    expect(row?.[3]).toBe('2 succeeded0 failed');
    expect(row?.[4]).toContain('Review administrator');
    expect(row?.[4]).toContain('Schedule SCH-003');
    expect(row?.[5]).toBe(formatTimestamp(job.at));
    const schedule = element.querySelector<HTMLAnchorElement>(
      '.line.schedule-line a',
    );
    expect(schedule?.getAttribute('href')).toBe('/jobs/schedules/SCH-003');
    expect(element.textContent).toContain('0 failed');
  });

  it('renders a platform action row without a link and with the actor and target', () => {
    const { element, cells } = setup({ page: page([action]) });
    expect(element.querySelector('a.details')).toBeNull();
    expect(element.querySelector('.no-details')).not.toBeNull();
    expect(element.querySelector('.record-kind')?.textContent?.trim()).toBe(
      'Platform action',
    );
    const row = cells()[0];
    expect(row?.[1]).toBe('Assignment changed');
    expect(row?.[2]).toBe('Lee Tran');
    expect(row?.[3]).toBe('');
    expect(row?.[4]).toBe('Review administrator');
    expect(row?.[5]).toBe(formatTimestamp(action.at));
  });

  it('shows the mapped detail line and the System actor for a null actor', () => {
    const settings: AuditRecordActionRow = {
      ...action,
      id: '66666666-6666-4666-8666-666666666666',
      event: 'job-settings-changed',
      actor: null,
      targetLabel: 'Job settings',
      detail: 'revision:4',
    };
    const { cells } = setup({ page: page([settings]) });
    const row = cells()[0];
    expect(row?.[1]).toBe('Job settings changed');
    expect(row?.[2]).toBe('Job settingsRevision 4');
    expect(row?.[4]).toBe('System');
  });

  it('shows a deleted schedule row with the Schedule deleted label', () => {
    const schedule: AuditRecordActionRow = {
      ...action,
      id: '77777777-7777-4777-8777-777777777777',
      event: 'job-schedule-changed',
      targetLabel: 'Schedule SCH-003',
      detail: 'deleted',
    };
    const { cells } = setup({ page: page([schedule]) });
    expect(cells()[0]?.[1]).toBe('Schedule deleted');
    expect(cells()[0]?.[2]).toBe('Schedule SCH-003');
  });

  it('shows System for a job without an owner', () => {
    const { cells } = setup({
      page: page([{ ...job, owner: null, schedule: null }]),
    });
    expect(cells()[0]?.[4]).toBe('System');
  });

  it('hides the Entity outcome column while an Entity ID filter matches no record', () => {
    const empty = setup({
      page: page([], 0),
      filters: [{ field: 'entityId', value: '5CDTF8NTNS' }],
    });
    expect(empty.headers()).toEqual([
      'Record',
      'What',
      'Entity or target',
      'Result',
      'Who',
      'When',
    ]);
  });
});

describe('AuditRecordsPage states', () => {
  it('shows the loading state and count', () => {
    const { element } = setup({ loading: true, loaded: false });
    expect(element.textContent).toContain('Loading records');
    expect(element.textContent).toContain('Retrieving audit records.');
    expect(element.textContent).toContain('Loading record count');
    expect(element.textContent).toContain('—');
  });

  it('shows no records before any record exists', () => {
    const { element } = setup({ page: page([], 0) });
    expect(element.textContent).toContain('No records yet');
    expect(element.textContent).toContain(
      'Jobs and platform actions will appear here.',
    );
    expect(element.textContent).toContain('0 records');
    expect(element.textContent).toContain('0 rows');
  });

  it('shows no matches with Clear filters under filters', () => {
    const { button, element, store } = setup({
      page: page([], 0, null, '2026-12-19T15:45:00.000Z'),
      filters: [{ field: 'entityId', value: '5CDTF8NTNS' }],
    });
    expect(element.textContent).toContain('No records match these filters');
    expect(element.textContent).toContain(
      'Change or clear the filters to view records.',
    );
    expect(element.textContent).toContain(
      `0 matching records · Updated ${formatTimestamp('2026-12-19T15:45:00.000Z')}`,
    );
    expect(element.textContent).toContain('0 rows');
    button('Clear filters')!.click();
    expect(store.clearFilters).toHaveBeenCalled();
  });

  it('shows the refusal message with no record count', () => {
    const { element } = setup({ refused: true, loaded: false });
    const alert = element.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Access to audit records was refused');
    expect(alert?.textContent).toContain(
      'Your account does not have permission to view audit records.',
    );
    expect(element.textContent).not.toContain('0 records');
  });

  it('shows the read failure alert', () => {
    const { element } = setup({
      error: 'Audit records are unavailable.',
      loaded: false,
    });
    expect(element.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      'Audit records are unavailable.',
    );
  });

  it('shows the stale banner and keeps the rows', () => {
    const { button, element, store } = setup({
      page: page([action]),
      stale: true,
    });
    expect(element.textContent).toContain('Audit records are stale');
    expect(element.textContent).toContain(
      'Showing the last received audit records. Current data stays visible during refresh.',
    );
    expect(element.textContent).toContain('Assignment changed');
    button('Refresh')!.click();
    expect(store.refresh).toHaveBeenCalled();
  });
});

describe('AuditRecordsPage filters and footer', () => {
  it('renders chips with labels and remove buttons', () => {
    const filters: AuditFilter[] = [
      { field: 'source', value: 'jobs' },
      { field: 'entityId', value: '5CDHZNHYAH' },
    ];
    const { button, element, store } = setup({
      page: page([job], 1),
      filters,
    });
    expect(button('Clear filters')).not.toBeUndefined();
    expect(
      [...element.querySelectorAll('.chip-body')].map((chip) =>
        chip.textContent?.trim(),
      ),
    ).toEqual(['Jobs or actions: Jobs', 'Entity ID: 5CDHZNHYAH']);
    expect(
      element.querySelector('.chip-remove')?.getAttribute('aria-label'),
    ).toBe('Remove filter Jobs or actions: Jobs');
    (element.querySelectorAll('.chip-remove')[1] as HTMLButtonElement).click();
    expect(store.setFilters).toHaveBeenCalledWith([filters[0]]);
  });

  it('applies an added filter', () => {
    const existing: AuditFilter = { field: 'source', value: 'jobs' };
    const { filterEditor, store } = setup({
      page: page([job], 1),
      filters: [existing],
    });
    filterEditor()!.applied.emit({ field: 'entityType', value: 'device' });
    expect(store.setFilters).toHaveBeenCalledWith([
      existing,
      { field: 'entityType', value: 'device' },
    ]);
  });

  it('opens a chip for edit', () => {
    const existing: AuditFilter = { field: 'source', value: 'jobs' };
    const { element, filterEditor, fixture } = setup({
      page: page([job], 1),
      filters: [existing],
    });
    (element.querySelector('.chip-body') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(filterEditor()?.editing()).toEqual(existing);
  });

  it('replaces an edited chip and removes filters through the page', () => {
    const first: AuditFilter = { field: 'source', value: 'jobs' };
    const second: AuditFilter = { field: 'entityId', value: '5CDHZNHYAH' };
    const replacement: AuditFilter = { field: 'entityId', value: '5CDTF8NTNS' };
    const { button, element, filterEditor, fixture, store } = setup({
      page: page([job], 1),
      filters: [first, second],
    });
    (element.querySelectorAll('.chip-body')[1] as HTMLButtonElement).click();
    fixture.detectChanges();
    filterEditor()!.applied.emit(replacement);
    fixture.detectChanges();
    expect(store.setFilters).toHaveBeenCalledWith([first, replacement]);
    (element.querySelector('.chip-remove') as HTMLButtonElement).click();
    expect(store.setFilters).toHaveBeenLastCalledWith([replacement]);
    button('Clear filters')!.click();
    expect(store.clearFilters).toHaveBeenCalled();
  });

  it('shows the total count and row range for an unfiltered page', () => {
    const manyRows = Array.from({ length: 50 }, (_, index) => ({
      ...action,
      id: `${String(index + 1).padStart(8, '0')}-0000-4000-8000-000000000000`,
    }));
    const unfiltered = setup({
      page: page(manyRows, 1284, 'cursor-2'),
    });
    expect(unfiltered.element.textContent).toContain(
      `1,284 records · Updated ${formatTimestamp('2026-12-19T15:45:00.000Z')}`,
    );
    expect(unfiltered.element.textContent).toContain('Rows 1–50 of 1,284');
    expect(
      unfiltered.element.querySelector<HTMLButtonElement>(
        'button[aria-label="Previous page"]',
      )?.disabled,
    ).toBe(true);
    expect(
      unfiltered.element.querySelector<HTMLButtonElement>(
        'button[aria-label="Next page"]',
      )?.disabled,
    ).toBe(false);
    (
      unfiltered.element.querySelector(
        'button[aria-label="Next page"]',
      ) as HTMLButtonElement
    ).click();
    expect(unfiltered.store.next).toHaveBeenCalled();
  });

  it('shows the matching count and row range with a filter', () => {
    const sevenRows = Array.from({ length: 7 }, (_, index) => ({
      ...action,
      id: `${String(index + 1).padStart(8, '0')}-0000-4000-8000-000000000000`,
    }));
    const filtered = setup({
      page: page(sevenRows, 7, null),
      filters: [{ field: 'source', value: 'jobs' }],
    });
    expect(filtered.element.textContent).toContain(
      `7 matching records · Updated ${formatTimestamp('2026-12-19T15:45:00.000Z')}`,
    );
    expect(filtered.element.textContent).toContain('Rows 1–7 of 7');
  });

  it('enables Previous on a later page and calls store.previous', () => {
    const { element, store } = setup({
      page: page([action], 51, null),
      shownIndex: 1,
      hasPrevious: true,
    });
    const previous = element.querySelector<HTMLButtonElement>(
      'button[aria-label="Previous page"]',
    )!;
    expect(previous.disabled).toBe(false);
    previous.click();
    expect(store.previous).toHaveBeenCalled();
    expect(element.textContent).toContain('Rows 51–51 of 51');
  });
});
