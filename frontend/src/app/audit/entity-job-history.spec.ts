import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type {
  AuditRecordJobRow,
  AuditRecordPage,
  EntityType,
} from '@campus/application-contracts';
import { signal, type WritableSignal } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthStore } from '../auth.store';
import { formatTimestamp } from '../jobs/job-fields';
import { EntityJobHistory } from './entity-job-history';

const admin = {
  principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayName: 'Review administrator',
};
const lee = {
  principalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  displayName: 'Lee Tran',
};

const uuid = (value: number) =>
  `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;

/** Unique per display ID: the three-letter prefix and the sequence number both contribute. */
const displayNumber = (displayId: string) => {
  const prefix = [...displayId.slice(0, 3)].reduce(
    (value, letter) => value * 26 + letter.charCodeAt(0) - 64,
    0,
  );
  return prefix * 1000 + Number(displayId.slice(-3));
};

const jobRow = (
  displayId: string,
  action: AuditRecordJobRow['action'],
  fields: Partial<AuditRecordJobRow> = {},
): AuditRecordJobRow => ({
  kind: 'job',
  id: uuid(displayNumber(displayId)),
  at: '2026-12-19T15:42:00.000Z',
  jobId: uuid(20_000_000 + displayNumber(displayId)),
  displayId,
  type: action,
  number: 1,
  action,
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 3 },
  trigger: 'start',
  owner: admin,
  schedule: null,
  status: 'completed',
  succeeded: 3,
  failed: 0,
  unknown: 0,
  expired: 0,
  skipped: 0,
  cancelled: 0,
  ...fields,
});

const upd001 = jobRow('UPD-001', 'update-device-annotations', {
  at: '2026-12-19T15:42:00.000Z',
  succeeded: 2,
  failed: 1,
  status: 'completed-with-errors',
  entityOutcome: 'failed',
});
const cmd002 = jobRow('CMD-002', 'reboot-devices', {
  at: '2026-12-19T14:40:00.000Z',
  owner: lee,
  schedule: { displayId: 'SCH-003' },
  trigger: 'schedule',
  entityOutcome: 'succeeded',
});
const ref099 = jobRow('REF-099', 'refresh-inventory', {
  at: '2026-12-19T15:00:00.000Z',
  owner: lee,
  entityOutcome: 'succeeded',
});

const page = (
  rows: AuditRecordPage['rows'] = [],
  matching = rows.length,
  nextCursor: string | null = null,
): AuditRecordPage => ({
  rows,
  matching,
  nextCursor,
  observedAt: '2026-12-19T15:45:00.000Z',
});

const receipt = {
  jobId: uuid(9000),
  displayId: 'RPT-001',
};

interface TestSession {
  identity: { id: string; grants: unknown[] };
  expiresAt: string;
  csrfToken: string;
}

const sessionFor = (id: string): TestSession => ({
  identity: { id, grants: [] },
  expiresAt: '2026-12-20T12:00:00.000Z',
  csrfToken: 'a'.repeat(64),
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

function setup(
  options: {
    entityType?: EntityType;
    entityId?: string;
    title?: string;
    session?: WritableSignal<TestSession | null>;
    answer?: (path: string, body?: unknown) => Promise<Response>;
  } = {},
) {
  const session =
    options.session ?? signal<TestSession | null>(sessionFor('person-a'));
  const answer: (path: string, body?: unknown) => Promise<Response> =
    options.answer ??
    (async (_path, body) =>
      body === undefined
        ? Response.json(page())
        : Response.json(receipt, { status: 201 }));
  const request = vi.fn((path: string, body?: unknown) => answer(path, body));
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: AuthStore,
        useValue: {
          session,
          request,
          can: vi.fn(() => true),
          metadata: signal({ phase: 3 }),
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(EntityJobHistory);
  fixture.componentRef.setInput('entityType', options.entityType ?? 'device');
  fixture.componentRef.setInput('entityId', options.entityId ?? '5CDHZNHYAH');
  fixture.componentRef.setInput('title', options.title ?? '5CDHZNHYAH');
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const button = (name: string) =>
    [...element.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === name,
    );
  const headers = () =>
    [...element.querySelectorAll('thead th')].map((header) =>
      header.textContent?.trim(),
    );
  const cells = () =>
    [...element.querySelectorAll('tbody tr')].map((row) =>
      [...row.querySelectorAll('td')].map((cell) =>
        cell.textContent?.replace(/\s+/g, ' ').trim(),
      ),
    );
  const readCalls = () =>
    request.mock.calls.filter(([, body]) => body === undefined);
  const startCalls = () =>
    request.mock.calls.filter(([, body]) => body !== undefined) as [
      string,
      unknown,
    ][];
  return {
    fixture,
    element,
    session,
    request,
    button,
    headers,
    cells,
    readCalls,
    startCalls,
  };
}

async function flush(fixture: ComponentFixture<EntityJobHistory>) {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  fixture.detectChanges();
}

async function shows(
  fixture: ComponentFixture<EntityJobHistory>,
  text: string,
) {
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain(text);
  });
}

describe('EntityJobHistory', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('reads the entity history and shows the four columns of the Job history grid', async () => {
    const { fixture, element, headers, cells, readCalls } = setup({
      answer: async () => Response.json(page([upd001, cmd002], 2)),
    });
    await shows(fixture, 'UPD-001');

    expect(readCalls()).toHaveLength(1);
    const path = readCalls()[0][0];
    const url = new URL(path, 'http://example.test');
    expect(url.pathname).toBe('/api/audit/records');
    expect(url.searchParams.get('source')).toBe('jobs');
    expect(url.searchParams.get('entityType')).toBe('device');
    expect(url.searchParams.get('entityId')).toBe('5CDHZNHYAH');
    expect(url.searchParams.get('limit')).toBe('50');
    expect(url.searchParams.get('cursor')).toBeNull();

    expect(element.querySelector('h2')?.textContent?.trim()).toBe(
      'Job history',
    );
    expect(headers()).toEqual(['Job', 'Requested by', 'Outcome', 'When']);
    expect(
      element.querySelector('thead th:nth-child(4)')?.getAttribute('aria-sort'),
    ).toBe('descending');
    expect(
      element
        .querySelector('caption')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toBe('Jobs that targeted 5CDHZNHYAH, newest first');

    const link = element.querySelector<HTMLAnchorElement>(
      'a[aria-label="Open details for job UPD-001"]',
    );
    expect(link?.getAttribute('href')).toBe('/jobs/UPD-001');
    expect(element.textContent).toContain('Update device annotations');
    expect(element.textContent).toContain('Reboot devices');
    expect(
      element
        .querySelector<HTMLAnchorElement>('.schedule-line a')
        ?.getAttribute('href'),
    ).toBe('/jobs/schedules/SCH-003');
    expect(element.textContent).toContain('Schedule SCH-003');
    const rows = cells();
    expect(rows[0][1]).toBe('Review administrator');
    expect(rows[0][2]).toBe('Failed');
    expect(rows[0][3]).toBe(formatTimestamp(upd001.at));
    expect(rows[1][1]).toContain('Lee Tran');
    expect(
      element
        .querySelector('tbody tr:nth-child(2) .owner-line')
        ?.textContent?.trim(),
    ).toBe('Lee Tran');
    expect(element.querySelector('.owner-line .schedule-line')).toBeNull();
    expect(rows[1][2]).toBe('Succeeded');
    expect(rows[1][3]).toBe(formatTimestamp(cmd002.at));

    expect(element.querySelector('.footer-count')?.textContent?.trim()).toBe(
      '2 jobs',
    );
    expect(element.querySelector('.footer-rows')?.textContent?.trim()).toBe(
      'Rows 1–2 of 2',
    );
    expect(
      element.querySelector<HTMLButtonElement>(
        'button[aria-label="Previous page"]',
      )?.disabled,
    ).toBe(true);
    expect(
      element.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')
        ?.disabled,
    ).toBe(true);
  });

  it('shows each outcome of the entity with the label and the tone of the job page', async () => {
    const outcomes = [
      ['succeeded', 'Succeeded', 'success'],
      ['failed', 'Failed', 'error'],
      ['unknown', 'Unknown', 'warning'],
      ['expired', 'Expired', 'warning'],
      ['skipped', 'Skipped', 'neutral'],
      ['cancelled', 'Cancelled', 'neutral'],
    ] as const;
    const { fixture, element } = setup({
      answer: async () =>
        Response.json(
          page(
            outcomes.map(([entityOutcome], index) =>
              jobRow(`UPD-00${index + 1}`, 'update-device-annotations', {
                entityOutcome,
              }),
            ),
          ),
        ),
    });
    await shows(fixture, 'UPD-006');
    expect(
      [...element.querySelectorAll('tbody .status-chip.small')].map((chip) => [
        chip.textContent?.trim(),
        ...[...chip.classList].filter((name) => name.startsWith('tone-')),
      ]),
    ).toEqual(outcomes.map(([, label, tone]) => [label, `tone-${tone}`]));
  });

  it('shows System when a job has no owner', async () => {
    const { fixture, cells } = setup({
      answer: async () =>
        Response.json(
          page([
            jobRow('UPD-001', 'update-device-annotations', {
              owner: null,
              entityOutcome: 'succeeded',
            }),
          ]),
        ),
    });
    await shows(fixture, 'UPD-001');
    expect(cells()[0][1]).toBe('System');
  });

  it('never sends the page title as the entity ID', async () => {
    const { fixture, readCalls } = setup({
      entityId: 'route-device-id',
      title: 'C0A1-0001',
      answer: async () => Response.json(page([upd001], 1)),
    });
    await shows(fixture, 'UPD-001');
    const path = readCalls()[0][0];
    expect(path).toContain('entityId=route-device-id');
    expect(path).not.toContain('C0A1-0001');
    expect(path).not.toContain('route-device-id%2F');
  });

  it('shows the loading state while the first read is pending', () => {
    const pending = new Promise<Response>(() => undefined);
    const { element, button, fixture } = setup({ answer: () => pending });
    fixture.detectChanges();
    expect(element.textContent).toContain('Loading jobs');
    expect(element.textContent).toContain('Retrieving audit jobs.');
    expect(element.querySelector('.footer-count')?.textContent?.trim()).toBe(
      'Loading job count',
    );
    expect(element.querySelector('.footer-rows')?.textContent?.trim()).toBe(
      '—',
    );
    expect(button('Create report')!.disabled).toBe(true);
  });

  it('shows the read failure with the Audit wording and footer placeholders', async () => {
    const { fixture, element, button } = setup({
      answer: async () => Response.json({}, { status: 500 }),
    });
    await shows(fixture, 'Audit jobs are unavailable.');
    expect(element.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      'Audit jobs are unavailable.',
    );
    expect(element.querySelector('.footer-count')?.textContent?.trim()).toBe(
      '—',
    );
    expect(element.querySelector('.footer-rows')?.textContent?.trim()).toBe(
      '—',
    );
    expect(button('Create report')!.disabled).toBe(true);
  });

  it('shows the refusal when the read answers 403', async () => {
    const { fixture, element } = setup({
      answer: async () =>
        Response.json({ reason: 'forbidden' }, { status: 403 }),
    });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('[role="alert"]')?.textContent).toContain(
        'Access to audit jobs was refused',
      );
    });
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(
      'Your account does not have permission to view audit jobs.',
    );
    expect(element.querySelector('.footer-count')?.textContent?.trim()).toBe(
      '—',
    );
  });

  it('shows the device empty history with no footer and a disabled Create report', async () => {
    const { fixture, element, button } = setup();
    await shows(fixture, 'No jobs yet');
    expect(element.textContent).toContain(
      'This list shows Campus Commander jobs only. Other changes to this device are not listed.',
    );
    expect(element.querySelector('.grid-footer')).toBeNull();
    expect(button('Create report')!.disabled).toBe(true);
  });

  it('uses the user entity type and the user empty line', async () => {
    const { fixture, element, readCalls } = setup({
      entityType: 'user',
      entityId: '110000000000000000001',
      title: 'Amara Okafor',
      answer: async () => Response.json(page()),
    });
    await shows(fixture, 'No jobs yet');
    const url = new URL(readCalls()[0][0], 'http://example.test');
    expect(url.searchParams.get('source')).toBe('jobs');
    expect(url.searchParams.get('entityType')).toBe('user');
    expect(url.searchParams.get('entityId')).toBe('110000000000000000001');
    expect(element.textContent).toContain(
      'This list shows Campus Commander jobs only. Other changes to this user are not listed.',
    );
    expect(
      element
        .querySelector('caption')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toBe('Jobs that targeted Amara Okafor, newest first');
  });

  it('uses a singular job count for one job', async () => {
    const { fixture, element } = setup({
      answer: async () => Response.json(page([upd001], 1)),
    });
    await shows(fixture, 'UPD-001');
    expect(element.querySelector('.footer-count')?.textContent?.trim()).toBe(
      '1 job',
    );
    expect(element.querySelector('.footer-rows')?.textContent?.trim()).toBe(
      'Rows 1–1 of 1',
    );
  });

  it('pages with the cursor and returns to the earlier page', async () => {
    const answers = [
      page([upd001, cmd002], 55, 'cursor-2'),
      page([ref099], 55, null),
      page([upd001, cmd002], 55, 'cursor-2'),
    ];
    let index = 0;
    const { fixture, element, readCalls } = setup({
      answer: async () => Response.json(answers[index++]),
    });
    await shows(fixture, 'UPD-001');
    expect(element.querySelector('.footer-rows')?.textContent?.trim()).toBe(
      'Rows 1–2 of 55',
    );
    const previous = element.querySelector<HTMLButtonElement>(
      'button[aria-label="Previous page"]',
    )!;
    const next = element.querySelector<HTMLButtonElement>(
      'button[aria-label="Next page"]',
    )!;
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(false);

    next.click();
    await shows(fixture, 'REF-099');
    expect(
      new URL(readCalls()[1][0], 'http://example.test').searchParams.get(
        'cursor',
      ),
    ).toBe('cursor-2');
    expect(element.querySelector('.footer-rows')?.textContent?.trim()).toBe(
      'Rows 51–51 of 55',
    );
    expect(previous.disabled).toBe(false);
    expect(next.disabled).toBe(true);

    previous.click();
    await shows(fixture, 'UPD-001');
    expect(
      new URL(readCalls()[2][0], 'http://example.test').searchParams.get(
        'cursor',
      ),
    ).toBeNull();
    expect(element.querySelector('.footer-rows')?.textContent?.trim()).toBe(
      'Rows 1–2 of 55',
    );
  });

  it('re-reads on an entity ID change and drops the late answer of the previous entity', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const pending = [first.promise, second.promise];
    let index = 0;
    const { fixture, element, readCalls, request } = setup({
      entityId: 'device-a',
      title: 'Device A',
      answer: () => pending[index++],
    });
    expect(readCalls()).toHaveLength(1);
    expect(readCalls()[0][0]).toContain('entityId=device-a');

    fixture.componentRef.setInput('entityId', 'device-b');
    fixture.componentRef.setInput('title', 'Device B');
    fixture.detectChanges();
    expect(readCalls()).toHaveLength(2);
    expect(readCalls()[1][0]).toContain('entityId=device-b');
    expect(element.textContent).toContain('Loading jobs');

    second.resolve(Response.json(page([ref099], 1)));
    await shows(fixture, 'REF-099');
    expect(
      element
        .querySelector('caption')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toBe('Jobs that targeted Device B, newest first');

    first.resolve(Response.json(page([upd001], 1)));
    await flush(fixture);
    expect(element.textContent).toContain('REF-099');
    expect(element.textContent).not.toContain('UPD-001');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('keeps the caption current when only the page title changes', async () => {
    const { fixture, element, readCalls } = setup({
      title: 'Old title',
      answer: async () => Response.json(page([upd001], 1)),
    });
    await shows(fixture, 'UPD-001');
    fixture.componentRef.setInput('title', 'New title');
    fixture.detectChanges();
    expect(
      element
        .querySelector('caption')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toBe('Jobs that targeted New title, newest first');
    expect(readCalls()).toHaveLength(1);
  });

  it('G3: disables Create report with 0 jobs and while a start runs, and two fast clicks send one request', async () => {
    const start = deferred<Response>();
    const { fixture, element, button, startCalls } = setup({
      answer: async (_path, body) =>
        body === undefined
          ? Response.json(page([upd001, cmd002], 55))
          : start.promise,
    });
    await shows(fixture, 'UPD-001');
    const create = button('Create report') as HTMLButtonElement;
    expect(create.disabled).toBe(false);

    create.click();
    create.click();
    await Promise.resolve();
    expect(startCalls()).toHaveLength(1);
    expect(startCalls()[0][1]).toEqual({
      entityType: 'device',
      entityId: '5CDHZNHYAH',
    });
    fixture.detectChanges();
    expect(button('Create report')!.disabled).toBe(true);

    start.resolve(Response.json(receipt, { status: 201 }));
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('.bulk-sheet')).not.toBeNull();
    });
    expect(element.querySelector('.sheet-head h1')?.textContent?.trim()).toBe(
      'Report job created',
    );
    expect(element.querySelector('.subtitle')?.textContent?.trim()).toBe(
      'Job RPT-001 · Accepted',
    );
    expect(element.textContent).toContain(
      '5CDHZNHYAH · 55 jobs. The report file is not ready yet.',
    );
    expect(button('Create report')!.disabled).toBe(false);

    const done = [...element.querySelectorAll('.sheet-foot button')].find(
      (candidate) => candidate.textContent?.trim() === 'Done',
    ) as HTMLButtonElement;
    done.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 20));
    fixture.detectChanges();
    expect(element.querySelector('.bulk-sheet')).toBeNull();
    await vi.waitFor(() =>
      expect(document.activeElement?.textContent?.trim()).toBe('Create report'),
    );
  });

  it('G7: shows one error line and opens no sheet on a refused or failed start, then enables the button', async () => {
    let status = 403;
    const { fixture, element, button, startCalls } = setup({
      answer: async (_path, body) => {
        if (body === undefined) return Response.json(page([upd001, cmd002], 5));
        return status === 201
          ? Response.json(receipt, { status: 201 })
          : Response.json({ reason: 'failed' }, { status });
      },
    });
    await shows(fixture, 'UPD-001');

    for (const nextStatus of [403, 500]) {
      status = nextStatus;
      button('Create report')!.click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(
          element.querySelector('[role="alert"]')?.textContent?.trim(),
        ).toBe('Could not start the report job. Try again.');
      });
      expect(element.querySelector('.bulk-sheet')).toBeNull();
      expect(button('Create report')!.disabled).toBe(false);
    }
    expect(startCalls()).toHaveLength(2);

    status = 201;
    button('Create report')!.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('.bulk-sheet')).not.toBeNull();
    });
    expect(element.querySelector('[role="alert"]')).toBeNull();
  });

  it('G6: clears rows on sign-out and another sign-in, and drops a late answer of the earlier person', async () => {
    const session = signal<TestSession | null>(sessionFor('person-a'));
    const answers = [
      deferred<Response>(),
      deferred<Response>(),
      deferred<Response>(),
      deferred<Response>(),
    ];
    let index = 0;
    const { fixture, element, request, readCalls } = setup({
      session,
      answer: () => answers[index++].promise,
    });
    expect(readCalls()).toHaveLength(1);

    answers[0].resolve(Response.json(page([upd001], 5, 'cursor-2')));
    await shows(fixture, 'UPD-001');

    // A paging read of person A is in flight when another person signs in.
    element
      .querySelector<HTMLButtonElement>('button[aria-label="Next page"]')!
      .click();
    expect(readCalls()).toHaveLength(2);

    session.set(sessionFor('person-b'));
    fixture.detectChanges();
    expect(element.textContent).not.toContain('UPD-001');
    expect(element.textContent).toContain('Loading jobs');
    expect(readCalls()).toHaveLength(3);

    answers[2].resolve(Response.json(page([ref099], 1)));
    await shows(fixture, 'REF-099');

    // The late answer of person A must not replace person B's rows.
    answers[1].resolve(Response.json(page([upd001], 5)));
    await flush(fixture);
    expect(element.textContent).toContain('REF-099');
    expect(element.textContent).not.toContain('UPD-001');

    // Sign-out clears the rows and sends nothing.
    session.set(null);
    fixture.detectChanges();
    await flush(fixture);
    expect(element.textContent).not.toContain('REF-099');
    expect(request).toHaveBeenCalledTimes(3);

    // The next person reads their own history.
    session.set(sessionFor('person-b'));
    fixture.detectChanges();
    expect(readCalls()).toHaveLength(4);
    answers[3].resolve(Response.json(page([ref099], 1)));
    await shows(fixture, 'REF-099');
  });
});
