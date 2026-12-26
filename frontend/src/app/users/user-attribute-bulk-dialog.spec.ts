import { signal, type WritableSignal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { MatSelect } from '@angular/material/select';
import type { MatChipInputEvent } from '@angular/material/chips';
import { vi, type Mock } from 'vitest';
import type {
  JobAttributeRow,
  JobDetail,
  UserAttributeCategory,
  UserAttributeField,
  UserAttributePreview,
  UserAttributeTarget,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { UserAttributeBulkDialog } from './user-attribute-bulk-dialog';
import { UserAttributeBulkFlow } from './user-attribute-bulk-flow';
import { UserAttributeEditFlow } from './user-attribute-edit-flow';
import {
  USER_ATTRIBUTE_CONFIRMATION_PREFIX,
  UserAttributeConfirmationStore,
} from './user-attribute-confirmation';

function field(extra: Partial<UserAttributeField>): UserAttributeField {
  return {
    fieldId: 'Student.grade_level',
    fieldName: 'grade_level',
    displayName: 'Grade level',
    fieldType: 'INT64',
    multiValued: false,
    indexed: true,
    readAccessType: 'ALL_DOMAIN_USERS',
    numericIndexingSpec: null,
    holders: 1,
    ...extra,
  };
}

const categories: UserAttributeCategory[] = [
  {
    schemaId: 'schema-student',
    schemaName: 'Student',
    displayName: 'Student information',
    etag: '"student-etag"',
    fields: [
      field({}),
      field({
        fieldId: 'Student.homeroom',
        fieldName: 'homeroom',
        displayName: 'Homeroom',
        fieldType: 'STRING',
      }),
      field({
        fieldId: 'Student.programs',
        fieldName: 'programs',
        displayName: 'Programs',
        fieldType: 'STRING',
        multiValued: true,
      }),
    ],
    holders: 2,
    readAt: '2026-11-01T13:12:00.000Z',
  },
  {
    schemaId: 'schema-device',
    schemaName: 'Device',
    displayName: 'Device program',
    etag: '"device-etag"',
    fields: [
      field({
        fieldId: 'Device.take_home',
        fieldName: 'take_home',
        displayName: 'Take-home approved',
        fieldType: 'BOOL',
      }),
    ],
    holders: 1,
    readAt: '2026-11-01T13:12:00.000Z',
  },
];

const previewId = '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a910';
const tabId = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const observedAt = '2026-11-01T13:12:00.000Z';

function preview(
  extra: Partial<UserAttributePreview> = {},
): UserAttributePreview {
  return {
    previewId,
    source: 'selection',
    changes: [
      {
        schemaName: 'Student',
        fieldName: 'programs',
        mode: 'add',
        values: ['ESL'],
      },
    ],
    attributeChanges: 18,
    selected: 25,
    eligible: 18,
    unchanged: 7,
    conflicts: 0,
    excluded: 0,
    oldestObservedAt: observedAt,
    stale: false,
    preparedAt: observedAt,
    expiresAt: '2026-11-01T13:22:00.000Z',
    manifestDigest: 'a'.repeat(64),
    ...extra,
  };
}

function target(
  index: number,
  extra: Partial<UserAttributeTarget> = {},
): UserAttributeTarget {
  return {
    userId: `1100000000000000000${String(index).padStart(2, '0')}`,
    userName: `User ${index}`,
    primaryEmail: `user${index}@example.org`,
    attribute: 'attr:Student.programs',
    currentValue: ['Band'],
    newValue: ['Band', 'ESL'],
    disposition: 'eligible',
    observedAt,
    ...extra,
  };
}

function row(
  operation: number,
  extra: Partial<JobAttributeRow> = {},
): JobAttributeRow {
  return {
    operation,
    userId: `1100000000000000000${String(operation).padStart(2, '0')}`,
    userName: `User ${operation}`,
    primaryEmail: `user${operation}@example.org`,
    attribute: 'attr:Student.programs',
    displayName: 'Programs',
    currentValue: ['Band'],
    newValue: ['Band', 'ESL'],
    outcome: 'succeeded',
    failureText: null,
    ...extra,
  };
}

const job = {
  displayId: 'UAT-014',
  action: 'set-attributes',
  status: 'completed-with-errors',
  progress: {
    total: 18,
    succeeded: 17,
    failed: 1,
    unknown: 0,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 0,
  },
  requestedBy: { displayName: 'Review administrator' },
  confirmedBy: { displayName: 'Review administrator' },
  createdAt: observedAt,
  finishedAt: '2026-11-01T14:41:00.000Z',
} as unknown as JobDetail;

const receipt = {
  ok: true as const,
  value: {
    jobId: '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1',
    displayId: 'UAT-014',
    status: 'accepted' as const,
    userCount: 18,
    changeCount: 18,
  },
};

interface DialogInternals {
  chooseCategory(name: string): void;
  chooseField(name: string): void;
  chooseMode(mode: string): void;
  setText(event: Event): void;
  setBool(value: boolean): void;
  addChip(event: MatChipInputEvent): void;
  review(): Promise<void>;
  confirm(): Promise<void>;
  back(): void;
  close(): void;
  step(): string;
}

/** One answer that the test holds until it releases it. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

describe('the Set attributes dialog', () => {
  let bulk: {
    prepare: ReturnType<typeof vi.fn>;
    readTargetsPage: ReturnType<typeof vi.fn>;
    readRowsPage: ReturnType<typeof vi.fn>;
  };
  let edit: {
    confirm: ReturnType<typeof vi.fn>;
    readJob: ReturnType<typeof vi.fn>;
    waitForJob: ReturnType<typeof vi.fn>;
  };
  let fixture: ComponentFixture<UserAttributeBulkDialog>;
  let element: HTMLElement;
  let dialog: DialogInternals;
  /** The person of an ended session, until somebody signs in again. */
  const interruptedPrincipalId = signal<string | null>(null);

  beforeEach(() => {
    // A retained confirmation lives in the tab. One test never reads another test's record.
    sessionStorage.clear();
    interruptedPrincipalId.set(null);
    bulk = {
      prepare: vi.fn().mockResolvedValue({ ok: true, value: preview() }),
      readTargetsPage: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          targets: Array.from({ length: 10 }, (_, index) => target(index + 1)),
          nextCursor: 'p2',
        },
      }),
      readRowsPage: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          rows: Array.from({ length: 10 }, (_, index) => row(index + 1)),
          totals: { all: 18, failed: 1 },
          nextCursor: 'r2',
        },
      }),
    };
    edit = {
      confirm: vi.fn().mockResolvedValue(receipt),
      readJob: vi.fn(),
      waitForJob: vi.fn().mockResolvedValue({ ok: true, value: job }),
    };
  });

  function build(
    prepared: UserAttributePreview | null = null,
    categoryList: UserAttributeCategory[] = categories,
    categoryError = '',
    /** The signed-in person, for a spec that seeds a retained confirmation. */
    session?: () => { identity: { id: string } } | null,
    /** The grid confirmation scope of a prepared grid save. */
    confirmationScope: string | null = null,
  ): void {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: UserAttributeBulkFlow, useValue: bulk },
        { provide: UserAttributeEditFlow, useValue: edit },
        ...(session
          ? [
              {
                provide: AuthStore,
                useValue: { session, interruptedPrincipalId },
              },
            ]
          : []),
      ],
    });
    fixture = TestBed.createComponent(UserAttributeBulkDialog);
    fixture.componentRef.setInput('selection', { gridId: 'users', tabId });
    fixture.componentRef.setInput('selected', 25);
    fixture.componentRef.setInput('categories', categoryList);
    fixture.componentRef.setInput('categoriesError', categoryError);
    fixture.componentRef.setInput('prepared', prepared);
    fixture.componentRef.setInput('confirmationScope', confirmationScope);
    fixture.detectChanges();
    element = fixture.nativeElement as HTMLElement;
    dialog = fixture.componentInstance as unknown as DialogInternals;
  }

  async function settle(
    target: ComponentFixture<UserAttributeBulkDialog> = fixture,
  ): Promise<void> {
    for (let index = 0; index < 8; index += 1) {
      target.detectChanges();
      await Promise.resolve();
    }
    target.detectChanges();
    await target.whenStable();
    target.detectChanges();
  }

  /** Render and drain microtasks without waiting for a held answer. */
  async function flush(
    target: ComponentFixture<UserAttributeBulkDialog> = fixture,
  ): Promise<void> {
    for (let index = 0; index < 6; index += 1) {
      target.detectChanges();
      await Promise.resolve();
    }
    target.detectChanges();
  }

  /** Open the setup of Programs and Add values with the ESL chip. */
  async function openProgramsReview(): Promise<void> {
    dialog.chooseField('programs');
    fixture.detectChanges();
    dialog.addChip({
      value: 'ESL',
      chipInput: { clear: () => undefined },
    } as unknown as MatChipInputEvent);
    fixture.detectChanges();
    (button('Review') as HTMLButtonElement).click();
    await settle();
  }

  /** Mount a second dialog against the same root stores, as a reopening does. */
  function reopen(
    prepared: UserAttributePreview | null = null,
    confirmationScope: string | null = null,
  ): ComponentFixture<UserAttributeBulkDialog> {
    const next = TestBed.createComponent(UserAttributeBulkDialog);
    next.componentRef.setInput('selection', { gridId: 'users', tabId });
    next.componentRef.setInput('selected', 25);
    next.componentRef.setInput('categories', categories);
    next.componentRef.setInput('prepared', prepared);
    next.componentRef.setInput('confirmationScope', confirmationScope);
    next.detectChanges();
    return next;
  }

  function text(): string {
    return element.textContent ?? '';
  }

  function button(label: string): HTMLButtonElement | undefined {
    return [...element.querySelectorAll('button')].find((item) =>
      `${item.textContent ?? ''} ${item.getAttribute('aria-label') ?? ''}`.includes(
        label,
      ),
    ) as HTMLButtonElement | undefined;
  }

  /** A button of a second dialog, which the outer fixture does not hold. */
  function buttonIn(
    host: HTMLElement,
    label: string,
  ): HTMLButtonElement | undefined {
    return [...host.querySelectorAll('button')].find((item) =>
      `${item.textContent ?? ''} ${item.getAttribute('aria-label') ?? ''}`.includes(
        label,
      ),
    ) as HTMLButtonElement | undefined;
  }

  function selects(): MatSelect[] {
    return fixture.debugElement
      .queryAll(By.directive(MatSelect))
      .map((debug) => debug.injector.get(MatSelect));
  }

  it('offers every attribute, the modes of its kind, and its info type (states 08 and 11)', () => {
    build();
    expect(text()).toContain('25 selected users');
    expect(text()).toContain('Whole number · Single value');
    expect(text()).toContain('Set value');
    expect(text()).toContain('Clear value');
    const [category, attribute] = selects();
    expect(category.options.map((option) => option.value)).toEqual([
      'Student',
      'Device',
    ]);
    expect(attribute.options.map((option) => option.value)).toEqual([
      'grade_level',
      'homeroom',
      'programs',
    ]);

    dialog.chooseField('programs');
    fixture.detectChanges();
    expect(text()).toContain('Text · Multiple values');
    expect(text()).toContain('Add values');
    expect(text()).toContain('Remove values');
    expect(text()).toContain('Replace all values');
    expect(text()).toContain('Clear values');
    expect(text()).toContain('Values');

    dialog.chooseCategory('Device');
    fixture.detectChanges();
    expect(text()).toContain('Yes');
    expect(text()).toContain('No');
    expect(text()).toContain('Set value');
  });

  it('holds the review until a value passes the value rules, then sends one change', async () => {
    build();
    dialog.chooseField('programs');
    fixture.detectChanges();
    await dialog.review();
    await settle();
    expect(text()).toContain('Enter at least one value.');
    expect(bulk.prepare).not.toHaveBeenCalled();

    dialog.addChip({
      value: 'ESL',
      chipInput: { clear: () => undefined },
    } as unknown as MatChipInputEvent);
    fixture.detectChanges();
    (button('Review') as HTMLButtonElement).click();
    await settle();

    expect(bulk.prepare).toHaveBeenCalledWith({ gridId: 'users', tabId }, [
      {
        schemaName: 'Student',
        fieldName: 'programs',
        mode: 'add',
        values: ['ESL'],
      },
    ]);
  });

  it('shows the preview counts and one page of rows, then asks the next page at the cursor (state 09)', async () => {
    build();
    dialog.chooseField('programs');
    fixture.detectChanges();
    dialog.addChip({
      value: 'ESL',
      chipInput: { clear: () => undefined },
    } as unknown as MatChipInputEvent);
    fixture.detectChanges();
    (button('Review') as HTMLButtonElement).click();
    await settle();

    expect(text()).toContain('25');
    expect(text()).toContain('No change needed');
    expect(text()).toContain('Proposed');
    expect(text()).toContain('1–10 of 18 proposed changes');
    expect(text()).toContain('Band');
    expect(element.querySelectorAll('tbody tr').length).toBe(10);
    expect(bulk.readTargetsPage).toHaveBeenCalledWith(
      previewId,
      'eligible',
      null,
    );

    (button('Next review page') as HTMLButtonElement).click();
    await settle();
    expect(bulk.readTargetsPage).toHaveBeenLastCalledWith(
      previewId,
      'eligible',
      'p2',
    );

    (button('No change needed') as HTMLButtonElement).click();
    await settle();
    expect(bulk.readTargetsPage).toHaveBeenLastCalledWith(
      previewId,
      'unchanged',
      null,
    );
  });

  it('shows the stale note and turns Confirm off while a conflict remains (state 09)', async () => {
    bulk.prepare.mockResolvedValue({
      ok: true,
      value: preview({ stale: true, conflicts: 1, unchanged: 6 }),
    });
    build();
    dialog.chooseField('programs');
    fixture.detectChanges();
    dialog.addChip({
      value: 'ESL',
      chipInput: { clear: () => undefined },
    } as unknown as MatChipInputEvent);
    fixture.detectChanges();
    (button('Review') as HTMLButtonElement).click();
    await settle();

    expect(text()).toContain('more than 24 hours old');
    expect(text()).toContain('A value changed in Google');
    const confirm = button('Set attributes on 18 users') as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
  });

  it('keeps the setup and the value when the request is too large (acceptance 6)', async () => {
    bulk.prepare.mockResolvedValue({
      ok: false,
      message: 'The request exceeds the size limit.',
    });
    build();
    dialog.chooseField('programs');
    fixture.detectChanges();
    dialog.addChip({
      value: 'ESL',
      chipInput: { clear: () => undefined },
    } as unknown as MatChipInputEvent);
    fixture.detectChanges();
    (button('Review') as HTMLButtonElement).click();
    await settle();

    expect(text()).toContain('The request exceeds the size limit.');
    expect(text()).toContain('ESL');
    expect(text()).toContain('Add values');
  });

  it('opens at the review of an edit-list preview and keeps Conflict rows from Confirm (K26 entry)', async () => {
    build(
      preview({
        source: 'edit-list',
        changes: null,
        attributeChanges: 2,
        selected: 2,
        eligible: 2,
        unchanged: 0,
      }),
    );
    await settle();
    expect(dialog.step()).toBe('review');
    expect(text()).toContain('2 selected users');
    expect(bulk.readTargetsPage).toHaveBeenCalledWith(
      previewId,
      'eligible',
      null,
    );
    expect(button('Back')).toBeTruthy();
    const confirm = button('Set attributes on 2 users') as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
  });

  it('keeps a Conflict edit-list preview from Confirm (acceptance 5)', async () => {
    build(
      preview({
        source: 'edit-list',
        changes: null,
        attributeChanges: 1,
        selected: 2,
        eligible: 1,
        unchanged: 0,
        conflicts: 1,
        excluded: 0,
      }),
    );
    await settle();
    const confirm = button('Set attributes on 1 user') as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(text()).toContain('A value changed in Google');
  });

  it('follows the accepted job to the result counts, band, and rows, then pages by cursor (state 10)', async () => {
    build();
    dialog.chooseField('programs');
    fixture.detectChanges();
    dialog.addChip({
      value: 'ESL',
      chipInput: { clear: () => undefined },
    } as unknown as MatChipInputEvent);
    fixture.detectChanges();
    (button('Review') as HTMLButtonElement).click();
    await settle();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await settle();

    expect(edit.confirm).toHaveBeenCalledWith(
      previewId,
      'a'.repeat(64),
      'grid',
    );
    expect(edit.waitForJob).toHaveBeenCalledWith(
      'UAT-014',
      600,
      1000,
      expect.any(Function),
      'grid',
    );
    expect(text()).toContain('UAT-014');
    expect(text()).toContain('Completed with errors');
    expect(text()).toContain('17');
    expect(text()).toContain('Succeeded');
    expect(text()).toContain('Failed');
    expect(text()).toContain('Executed by Review administrator');
    expect(text()).toContain('Finished');
    expect(text()).toContain('1–10 of 18 changes');
    expect(bulk.readRowsPage).toHaveBeenCalledWith('UAT-014', 'all', null);

    (button('Next results page') as HTMLButtonElement).click();
    await settle();
    expect(bulk.readRowsPage).toHaveBeenLastCalledWith('UAT-014', 'all', 'r2');

    (button('Failed') as HTMLButtonElement).click();
    await settle();
    expect(bulk.readRowsPage).toHaveBeenLastCalledWith(
      'UAT-014',
      'failed',
      null,
    );
  });

  it('names an unreadable job answer and keeps its job link (W5)', async () => {
    edit.waitForJob.mockResolvedValue({
      ok: false,
      message:
        'Campus Commander could not read the job. Open the job to see the result.',
    });
    build();
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await settle();

    expect(text()).toContain(
      'Campus Commander could not read the job. Open the job to see the result.',
    );
    expect(edit.waitForJob).toHaveBeenCalledWith(
      'UAT-014',
      600,
      1000,
      expect.any(Function),
      'grid',
    );
    expect(element.querySelector('a[href="/jobs/UAT-014"]')).not.toBeNull();
    expect(text()).not.toContain('The values did not save.');
  });

  it('names a failed category read and asks the page to retry (UI-08)', () => {
    build(null, [], 'You do not have permission to read custom attributes.');
    let retried = 0;
    fixture.componentInstance.categoriesRetry.subscribe(() => (retried += 1));
    expect(text()).toContain(
      'You do not have permission to read custom attributes.',
    );
    (button('Retry') as HTMLButtonElement).click();
    expect(retried).toBe(1);
  });

  it('names a failed result read and retries the same page', async () => {
    bulk.readRowsPage.mockResolvedValue({
      ok: false,
      message: 'Campus Commander could not read the results. Retry.',
    });
    build();
    dialog.chooseField('programs');
    fixture.detectChanges();
    dialog.addChip({
      value: 'ESL',
      chipInput: { clear: () => undefined },
    } as unknown as MatChipInputEvent);
    fixture.detectChanges();
    (button('Review') as HTMLButtonElement).click();
    await settle();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await settle();

    expect(text()).toContain(
      'Campus Commander could not read the results. Retry.',
    );
    (button('Retry') as HTMLButtonElement).click();
    await settle();
    expect(bulk.readRowsPage).toHaveBeenCalledTimes(2);
  });

  it('keeps the chosen review view when an earlier page answers late (R1-A)', async () => {
    const older = deferred<unknown>();
    const current = deferred<unknown>();
    bulk.readTargetsPage
      .mockResolvedValueOnce({
        ok: true,
        value: {
          targets: Array.from({ length: 10 }, (_, index) => target(index + 1)),
          nextCursor: 'p2',
        },
      })
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(current.promise);
    build();
    await openProgramsReview();

    (button('Next review page') as HTMLButtonElement).click();
    await flush();
    (button('No change needed') as HTMLButtonElement).click();
    await flush();

    older.resolve({
      ok: true,
      value: {
        targets: Array.from({ length: 8 }, (_, index) =>
          target(index + 1, { disposition: 'eligible' }),
        ),
        nextCursor: 'p3',
      },
    });
    await flush();
    // The selected view stays No change needed, and its held page still owns the panel.
    expect(text()).toContain('Preparing the preview…');
    expect(element.querySelectorAll('tbody tr').length).toBe(1);

    current.resolve({
      ok: true,
      value: {
        targets: Array.from({ length: 7 }, (_, index) =>
          target(index + 1, { disposition: 'unchanged' }),
        ),
        nextCursor: null,
      },
    });
    await settle();
    expect(element.querySelectorAll('tbody tr').length).toBe(7);
    expect(text()).toContain('1–7 rows · 7 users need no change');
  });

  it('keeps a failed earlier review page from naming the current view (R1-A)', async () => {
    const older = deferred<unknown>();
    const current = deferred<unknown>();
    bulk.readTargetsPage
      .mockResolvedValueOnce({
        ok: true,
        value: {
          targets: Array.from({ length: 10 }, (_, index) => target(index + 1)),
          nextCursor: 'p2',
        },
      })
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(current.promise);
    build();
    await openProgramsReview();

    (button('Next review page') as HTMLButtonElement).click();
    await flush();
    (button('No change needed') as HTMLButtonElement).click();
    await flush();

    older.resolve({ ok: false, message: 'The earlier page failed.' });
    await flush();
    expect(text()).not.toContain('The earlier page failed.');
    expect(text()).toContain('Preparing the preview…');

    current.resolve({
      ok: true,
      value: {
        targets: Array.from({ length: 2 }, (_, index) =>
          target(index + 1, { disposition: 'unchanged' }),
        ),
        nextCursor: null,
      },
    });
    await settle();
    expect(text()).toContain('1–2 rows · 7 users need no change');
  });

  it('names one user who needs no change in the singular', async () => {
    bulk.prepare.mockResolvedValue({
      ok: true,
      value: preview({ attributeChanges: 1, eligible: 1, unchanged: 1 }),
    });
    bulk.readTargetsPage.mockResolvedValue({
      ok: true,
      value: {
        targets: [target(1, { disposition: 'unchanged' })],
        nextCursor: null,
      },
    });
    build();
    await openProgramsReview();
    (button('No change needed') as HTMLButtonElement).click();
    await settle();
    expect(element.querySelectorAll('tbody tr').length).toBe(1);
    expect(text()).toContain('1–1 rows · 1 user needs no change');
  });

  it('names two users who need no change with the plural noun', async () => {
    bulk.prepare.mockResolvedValue({
      ok: true,
      value: preview({ attributeChanges: 2, eligible: 2, unchanged: 2 }),
    });
    bulk.readTargetsPage.mockResolvedValue({
      ok: true,
      value: {
        targets: [
          target(1, { disposition: 'unchanged' }),
          target(2, { disposition: 'unchanged' }),
        ],
        nextCursor: null,
      },
    });
    build();
    await openProgramsReview();
    (button('No change needed') as HTMLButtonElement).click();
    await settle();
    expect(text()).toContain('1–2 rows · 2 users need no change');
  });

  it('keeps the chosen results view when an earlier page answers late (R1-A)', async () => {
    const older = deferred<unknown>();
    const current = deferred<unknown>();
    bulk.readRowsPage
      .mockResolvedValueOnce({
        ok: true,
        value: {
          rows: Array.from({ length: 10 }, (_, index) => row(index + 1)),
          totals: { all: 18, failed: 1 },
          nextCursor: 'r2',
        },
      })
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(current.promise);
    build();
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await settle();

    (button('Next results page') as HTMLButtonElement).click();
    await flush();
    (button('Failed') as HTMLButtonElement).click();
    await flush();

    older.resolve({
      ok: true,
      value: {
        rows: Array.from({ length: 4 }, (_, index) => row(index + 11)),
        totals: { all: 18, failed: 1 },
        nextCursor: 'r3',
      },
    });
    await flush();
    // The Failed view keeps its own held page and the All continuation never appears.
    expect(text()).toContain('Loading results…');
    expect(element.querySelectorAll('tbody tr').length).toBe(1);

    current.resolve({
      ok: true,
      value: {
        rows: [row(3, { outcome: 'failed', failureText: 'No such user.' })],
        totals: { all: 18, failed: 1 },
        nextCursor: null,
      },
    });
    await settle();
    expect(element.querySelectorAll('tbody tr').length).toBe(1);
    expect(text()).toContain('1–1 of 1 change');
    expect((button('Next results page') as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('keeps a failed earlier results page from naming the current view (R1-A)', async () => {
    const older = deferred<unknown>();
    const current = deferred<unknown>();
    bulk.readRowsPage
      .mockResolvedValueOnce({
        ok: true,
        value: {
          rows: Array.from({ length: 10 }, (_, index) => row(index + 1)),
          totals: { all: 18, failed: 1 },
          nextCursor: 'r2',
        },
      })
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(current.promise);
    build();
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await settle();

    (button('Next results page') as HTMLButtonElement).click();
    await flush();
    (button('Failed') as HTMLButtonElement).click();
    await flush();

    older.resolve({ ok: false, message: 'The earlier results failed.' });
    await flush();
    expect(text()).not.toContain('The earlier results failed.');
    expect(text()).toContain('Loading results…');

    current.resolve({
      ok: true,
      value: {
        rows: [],
        totals: { all: 18, failed: 0 },
        nextCursor: null,
      },
    });
    await settle();
    expect(text()).toContain('0 of 0 changes');
  });

  it('retains an accepted receipt when the dialog closes during acceptance (R1-B)', async () => {
    const held = deferred<unknown>();
    edit.confirm.mockReturnValue(held.promise);
    build();
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await flush();
    expect(text()).toContain('Creating the job…');

    dialog.close();
    held.resolve(receipt);
    await flush();

    const store = TestBed.inject(UserAttributeConfirmationStore);
    const entry = store.pending(`bulk-selection:users:${tabId}`);
    expect(entry).toMatchObject({
      phase: 'accepted',
      displayId: 'UAT-014',
      preview: { previewId },
    });
    expect(edit.waitForJob).not.toHaveBeenCalled();

    fixture.destroy();
    const reopened = reopen();
    for (let index = 0; index < 8; index += 1) {
      reopened.detectChanges();
      await Promise.resolve();
    }
    await reopened.whenStable();
    reopened.detectChanges();
    // The page follows that job. The next dialog starts at its setup.
    const host = reopened.nativeElement as HTMLElement;
    expect(host.textContent).not.toContain('UAT-014');
    expect(buttonIn(host, 'Review')).toBeDefined();
    expect(edit.waitForJob).not.toHaveBeenCalled();
  });

  it('keeps an uncertain confirmation and replays it instead of a replacement (R1-B)', async () => {
    edit.confirm.mockResolvedValueOnce({
      ok: false,
      message: 'The network failed before the server answered.',
      uncertain: true,
    });
    build();
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await settle();

    expect(text()).toContain(
      'Retry the confirmation to keep the same preview.',
    );
    expect((button('Back') as HTMLButtonElement).disabled).toBe(true);
    const confirm = button('Set attributes on 18 users') as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);

    edit.confirm.mockResolvedValueOnce(receipt);
    confirm.click();
    await settle();
    expect(edit.confirm).toHaveBeenNthCalledWith(
      2,
      previewId,
      'a'.repeat(64),
      'grid',
    );
    expect(bulk.prepare).toHaveBeenCalledTimes(1);
    expect(edit.waitForJob).toHaveBeenCalled();
  });

  it('replays a confirmation that the tab kept through a reload (K27)', async () => {
    const principal = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const session = signal({ identity: { id: principal } });
    const stored = preview();
    const scope = `bulk-selection:users:${tabId}`;
    sessionStorage.setItem(
      `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${principal}.${scope}`,
      JSON.stringify({
        userId: scope,
        submittedBy: principal,
        preview: stored,
        attributeNames: ['Programs'],
        edits: [],
        message: '',
        phase: 'confirming',
        displayId: null,
      }),
    );
    build(null, categories, '', session);
    await settle();
    // The reopened dialog replays the frozen preview and prepares no replacement.
    expect(edit.confirm).toHaveBeenCalledWith(
      stored.previewId,
      stored.manifestDigest,
      'grid',
    );
    expect(bulk.prepare).not.toHaveBeenCalled();
    expect(edit.waitForJob).toHaveBeenCalled();
  });

  /** Send one held confirmation, then close the dialog and sign in another person. */
  async function heldConfirmation(first: string, second: string) {
    let signedIn: { identity: { id: string } } | null = {
      identity: { id: first },
    };
    const session = () => signedIn;
    const held = deferred<unknown>();
    edit.confirm.mockReturnValue(held.promise);
    build(null, categories, '', session);
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await flush();
    // The dialog closes before the answer arrives, and another person signs in.
    fixture.destroy();
    signedIn = { identity: { id: second } };
    const store = TestBed.inject(UserAttributeConfirmationStore);
    store.restore();
    return { held, store };
  }

  it('never retains a late uncertain answer under the person who signed in next (K27)', async () => {
    const first = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const second = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const { held, store } = await heldConfirmation(first, second);
    const uncertain = vi.spyOn(store, 'uncertain');
    held.resolve({
      ok: false,
      message: 'The network failed.',
      uncertain: true,
    });
    await vi.waitFor(() => expect(uncertain).toHaveBeenCalled());

    const scope = `bulk-selection:users:${tabId}`;
    expect(store.pending(scope)).toBeNull();
    expect(
      sessionStorage.getItem(
        `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${second}.${scope}`,
      ),
    ).toBeNull();
    // A fresh store of the second person restores nothing.
    const fresh = TestBed.runInInjectionContext(
      () => new UserAttributeConfirmationStore(),
    );
    expect(fresh.pending(scope)).toBeNull();
    vi.restoreAllMocks();
  });

  it('never retains a late accepted receipt under the person who signed in next (K27)', async () => {
    const first = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const second = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const { held, store } = await heldConfirmation(first, second);
    const accept = vi.spyOn(store, 'accept');
    held.resolve(receipt);
    await vi.waitFor(() => expect(accept).toHaveBeenCalled());

    const scope = `bulk-selection:users:${tabId}`;
    expect(store.pending(scope)).toBeNull();
    expect(
      sessionStorage.getItem(
        `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${second}.${scope}`,
      ),
    ).toBeNull();
    const fresh = TestBed.runInInjectionContext(
      () => new UserAttributeConfirmationStore(),
    );
    expect(fresh.pending(scope)).toBeNull();
    vi.restoreAllMocks();
  });

  it('clears a reopened busy review after a definite refusal (R2-A)', async () => {
    const held = deferred<unknown>();
    edit.confirm.mockReturnValue(held.promise);
    build();
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await flush();
    expect(text()).toContain('Creating the job…');

    // Dismissal destroys the dialog. A reopening before the answer restores the
    // retained confirmation as a busy review.
    dialog.close();
    fixture.destroy();
    const reopened = reopen();
    await flush(reopened);
    const host = reopened.nativeElement as HTMLElement;
    expect(host.textContent).toContain('Creating the job…');

    held.resolve({
      ok: false,
      message: 'The category changed.',
      uncertain: false,
    });
    await flush(reopened);

    const store = TestBed.inject(UserAttributeConfirmationStore);
    // The refusal reaches the reopened owner instead of a coalesced null observation.
    expect(host.textContent).toContain('The category changed.');
    expect(host.textContent).not.toContain('Creating the job…');
    expect(buttonIn(host, 'Review')?.disabled).toBe(false);
    expect(store.pending(`bulk-selection:users:${tabId}`)).toBeNull();
  });

  it('shows a definite refusal that settled while no dialog was open (R2-A)', async () => {
    const held = deferred<unknown>();
    edit.confirm.mockReturnValue(held.promise);
    build();
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await flush();

    dialog.close();
    fixture.destroy();
    held.resolve({
      ok: false,
      message: 'The preview expired.',
      uncertain: false,
    });
    for (let index = 0; index < 6; index += 1) await Promise.resolve();

    const store = TestBed.inject(UserAttributeConfirmationStore);
    expect(store.pending(`bulk-selection:users:${tabId}`)).toMatchObject({
      phase: 'refused',
      message: 'The preview expired.',
    });

    // A dialog that mounts at Setup still consumes the retained sentence.
    const reopened = reopen();
    await flush(reopened);
    const host = reopened.nativeElement as HTMLElement;
    expect(host.textContent).toContain('The preview expired.');
    expect(host.textContent).not.toContain('Creating the job…');
    expect(buttonIn(host, 'Review')?.disabled).toBe(false);
    expect(store.pending(`bulk-selection:users:${tabId}`)).toBeNull();
  });

  it('clears a reopened prepared-preview review after a definite refusal (R2-A)', async () => {
    const held = deferred<unknown>();
    edit.confirm.mockReturnValue(held.promise);
    const prepared = preview({
      source: 'edit-list',
      changes: null,
      attributeChanges: 2,
      selected: 2,
      eligible: 2,
      unchanged: 0,
    });
    build(prepared);
    await settle();
    (button('Set attributes on 2 users') as HTMLButtonElement).click();
    await flush();
    expect(text()).toContain('Creating the job…');

    dialog.close();
    fixture.destroy();
    const reopened = reopen(prepared);
    await flush(reopened);
    const host = reopened.nativeElement as HTMLElement;
    expect(host.textContent).toContain('Creating the job…');

    held.resolve({
      ok: false,
      message: 'Campus Commander no longer accepts this preview.',
      uncertain: false,
    });
    await flush(reopened);

    const store = TestBed.inject(UserAttributeConfirmationStore);
    expect(host.textContent).toContain(
      'Campus Commander no longer accepts this preview.',
    );
    expect(host.textContent).not.toContain('Creating the job…');
    expect(store.pending(`bulk-preview:${previewId}`)).toBeNull();
  });

  it('keeps an uncertain save uncertain through a later definite refusal (R2-A)', async () => {
    edit.confirm.mockResolvedValueOnce({
      ok: false,
      message: 'The network failed before the server answered.',
      uncertain: true,
    });
    build();
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await settle();

    edit.confirm.mockResolvedValueOnce({
      ok: false,
      message: 'The category changed.',
      uncertain: false,
    });
    const confirm = button('Set attributes on 18 users') as HTMLButtonElement;
    confirm.click();
    await settle();

    const store = TestBed.inject(UserAttributeConfirmationStore);
    // A previously uncertain save never becomes a definite refusal.
    expect(store.pending(`bulk-selection:users:${tabId}`)).toMatchObject({
      phase: 'uncertain',
      message: 'The category changed.',
    });
    expect(text()).toContain('The category changed.');
    expect((button('Back') as HTMLButtonElement).disabled).toBe(true);
    expect(edit.confirm).toHaveBeenNthCalledWith(
      2,
      previewId,
      'a'.repeat(64),
      'grid',
    );
    expect(bulk.prepare).toHaveBeenCalledTimes(1);
  });

  it('distinguishes attribute rows from users on an edit-list preview (R1-C)', async () => {
    const mixed = preview({
      source: 'edit-list',
      changes: null,
      attributeChanges: 2,
      selected: 1,
      eligible: 1,
      unchanged: 0,
    });
    bulk.readTargetsPage.mockResolvedValue({
      ok: true,
      value: {
        targets: [
          target(1, {
            userId: '110000000000000000001',
            userName: 'Aisha Rahman',
            attribute: 'attr:Student.programs',
            currentValue: ['Band'],
            newValue: ['Band', 'ESL'],
          }),
          target(1, {
            userId: '110000000000000000001',
            userName: 'Aisha Rahman',
            attribute: 'attr:Student.homeroom',
            currentValue: '118',
            newValue: '216',
          }),
        ],
        nextCursor: null,
      },
    });
    build(mixed);
    await settle();

    expect(text()).toContain('1 selected user');
    expect(text()).toContain('1–2 of 2 proposed changes');
    expect(element.querySelectorAll('tbody tr').length).toBe(2);
    expect(text()).toContain('Student information · Programs');
    expect(text()).toContain('Student information · Homeroom');
    const confirm = button('Set attributes on 1 user') as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);

    edit.confirm.mockResolvedValue({
      ok: true,
      value: { ...receipt.value, userCount: 1, changeCount: 2 },
    });
    edit.waitForJob.mockResolvedValue({
      ok: true,
      value: {
        ...job,
        progress: { ...job.progress, total: 1, succeeded: 1, failed: 0 },
      },
    });
    bulk.readRowsPage.mockResolvedValue({
      ok: true,
      value: {
        rows: [
          row(1, {
            userId: '110000000000000000001',
            userName: 'Aisha Rahman',
            attribute: 'attr:Student.programs',
            displayName: 'Programs',
            outcome: 'succeeded',
          }),
          row(1, {
            userId: '110000000000000000001',
            userName: 'Aisha Rahman',
            attribute: 'attr:Student.homeroom',
            displayName: 'Homeroom',
            outcome: 'succeeded',
          }),
        ],
        totals: { all: 2, failed: 0 },
        nextCursor: null,
      },
    });
    confirm.click();
    await settle();

    expect(element.querySelectorAll('tbody tr').length).toBe(2);
    const equation = element.querySelector('.count-equation')?.textContent;
    // The first worker is the Users term, so the first operator is equality. The
    // operator follows the term position, not the term label (R2-B).
    expect((equation ?? '').replace(/\s+/g, '')).toBe(
      '1Users=1Succeeded+0Failed',
    );
    expect(text()).toContain('1–2 of 2 changes');
    expect(text()).toContain('Student information · Homeroom');
  });

  it('names a Cancelled bucket in the results equation (R1-D)', async () => {
    edit.waitForJob.mockResolvedValue({
      ok: true,
      value: {
        ...job,
        progress: {
          ...job.progress,
          total: 1,
          succeeded: 0,
          failed: 0,
          cancelled: 1,
        },
      },
    });
    build();
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await settle();
    const equation = element.querySelector('.count-equation')?.textContent;
    expect(equation).toContain('Cancelled');
    expect(equation).toContain('0Succeeded');
  });

  it('names a Skipped bucket in the results equation (R1-D)', async () => {
    edit.waitForJob.mockResolvedValue({
      ok: true,
      value: {
        ...job,
        progress: {
          ...job.progress,
          total: 1,
          succeeded: 0,
          failed: 0,
          skipped: 1,
        },
      },
    });
    build();
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await settle();
    const equation = element.querySelector('.count-equation')?.textContent;
    expect(equation).toContain('Skipped');
  });

  it('names Unknown, Expired, and Pending when the job reports them (R1-D)', async () => {
    edit.waitForJob.mockResolvedValue({
      ok: true,
      value: {
        ...job,
        progress: {
          ...job.progress,
          total: 4,
          succeeded: 1,
          failed: 0,
          unknown: 1,
          skipped: 0,
          expired: 1,
          cancelled: 0,
          pending: 1,
        },
      },
    });
    build();
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await settle();
    const equation = element.querySelector('.count-equation')?.textContent;
    expect(equation).toContain('Unknown');
    expect(equation).toContain('Expired');
    expect(equation).toContain('Pending');
  });

  it('shows Excluded in the count sum and tab, with the exclusion line and Not updated (S2-F2)', async () => {
    build(
      preview({
        selected: 21,
        eligible: 18,
        unchanged: 1,
        conflicts: 0,
        excluded: 2,
        attributeChanges: 18,
      }),
    );
    await settle();
    expect(dialog.step()).toBe('review');
    const equation = (
      element.querySelector('.count-equation')?.textContent ?? ''
    ).replace(/\s+/g, '');
    expect(equation).toBe('21Users=1Nochangeneeded+18Proposed+2Excluded');
    expect(button('Excluded')).toBeTruthy();

    bulk.readTargetsPage.mockResolvedValue({
      ok: true,
      value: {
        targets: [
          target(1, {
            userName: 'Aisha Rahman',
            disposition: 'excluded',
            newValue: null,
          }),
        ],
        nextCursor: null,
      },
    });
    (button('Excluded') as HTMLButtonElement).click();
    await settle();

    expect(bulk.readTargetsPage).toHaveBeenLastCalledWith(
      previewId,
      'excluded',
      null,
    );
    expect(text()).toContain('1–1 rows · 2 excluded');
    const rowElement = element.querySelector('tbody tr') as HTMLElement;
    expect(rowElement.textContent).toContain('Aisha Rahman');
    expect(rowElement.textContent).toContain('Excluded · Outside your access');
    expect(rowElement.textContent).toContain('Not updated');
    expect(rowElement.querySelector('.val-new')).toBeNull();
    expect(rowElement.textContent).not.toContain('arrow_forward');
  });

  it('shows only the excluded count when no row holds it, and keeps Confirm disabled without an eligible user (S2-F2)', async () => {
    bulk.readTargetsPage.mockResolvedValue({
      ok: true,
      value: { targets: [], nextCursor: null },
    });
    build(
      preview({
        selected: 25,
        eligible: 0,
        unchanged: 0,
        conflicts: 0,
        excluded: 25,
        attributeChanges: 0,
      }),
    );
    await settle();
    expect(dialog.step()).toBe('review');
    (button('Excluded') as HTMLButtonElement).click();
    await settle();
    expect(text()).toContain('0 rows · 25 excluded');
    expect(text()).toContain('No rows in this view.');
    expect(element.querySelector('tbody')?.textContent).not.toContain(
      '@example.org',
    );
    const confirm = button('Set attributes on 0 users') as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
  });

  it('allows a count above its rows without inventing a row (S2-F2)', async () => {
    build(
      preview({
        selected: 21,
        eligible: 18,
        unchanged: 0,
        conflicts: 0,
        excluded: 3,
        attributeChanges: 18,
      }),
    );
    await settle();
    bulk.readTargetsPage.mockResolvedValue({
      ok: true,
      value: {
        targets: [
          target(7, {
            userName: 'Aisha Rahman',
            disposition: 'excluded',
            newValue: null,
          }),
        ],
        nextCursor: null,
      },
    });
    (button('Excluded') as HTMLButtonElement).click();
    await settle();
    expect(element.querySelectorAll('tbody tr').length).toBe(1);
    expect(text()).toContain('1–1 rows · 3 excluded');
  });

  it('shows no Excluded term or tab while excluded is zero (S2-F2)', async () => {
    build(preview());
    await settle();
    expect(text()).not.toContain('Excluded');
    expect(button('Excluded')).toBeUndefined();
    expect(
      element.querySelector('.count-equation')?.textContent ?? '',
    ).not.toContain('Excluded');
  });

  const SCOPE_CHANGED_TEXT =
    'Your access changed after this preview was prepared. Prepare a new preview.';
  const KEPT_SCOPE_TEXT = 'Your access changed. Your changes are still here.';

  it('returns to Setup with the value and text 2 when a first confirm answers scope-changed (S2-F2)', async () => {
    edit.confirm.mockResolvedValueOnce({
      ok: false,
      message: SCOPE_CHANGED_TEXT,
      uncertain: false,
      reason: 'scope-changed',
    });
    build();
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await settle();
    expect(dialog.step()).toBe('setup');
    expect(text()).toContain(SCOPE_CHANGED_TEXT);
    expect(text()).toContain('ESL');
    expect(button('Retry')).toBeUndefined();
    expect(bulk.prepare).toHaveBeenCalledTimes(1);
    expect(bulk.readTargetsPage).toHaveBeenCalledTimes(1);
    const scope = `bulk-selection:users:${tabId}`;
    expect(
      TestBed.inject(UserAttributeConfirmationStore).pending(scope),
    ).toBeNull();
  });

  it('closes a grid preview and emits text 2 when a first confirm answers scope-changed (S2-F2)', async () => {
    const gridScope = `grid:users:${tabId}`;
    const prepared = preview({
      source: 'edit-list',
      changes: null,
      attributeChanges: 2,
      selected: 2,
      eligible: 2,
      unchanged: 0,
    });
    edit.confirm.mockResolvedValueOnce({
      ok: false,
      message: SCOPE_CHANGED_TEXT,
      uncertain: false,
      reason: 'scope-changed',
    });
    const changes: string[] = [];
    let closed = 0;
    build(prepared, categories, '', undefined, gridScope);
    fixture.componentInstance.scopeChanged.subscribe((message) =>
      changes.push(message),
    );
    fixture.componentInstance.closed.subscribe(() => (closed += 1));
    await settle();
    (button('Set attributes on 2 users') as HTMLButtonElement).click();
    await settle();
    expect(changes).toEqual([SCOPE_CHANGED_TEXT]);
    expect(closed).toBe(1);
    expect(dialog.step()).not.toBe('setup');
    expect(bulk.prepare).not.toHaveBeenCalled();
    expect(
      TestBed.inject(UserAttributeConfirmationStore).pending(gridScope),
    ).toBeNull();
  });

  it('returns to Setup with text 2 when a stored read answers scope-changed (S2-F2)', async () => {
    build();
    await openProgramsReview();
    bulk.readTargetsPage.mockResolvedValueOnce({
      ok: false,
      message: SCOPE_CHANGED_TEXT,
      reason: 'scope-changed',
    });
    (button('Next review page') as HTMLButtonElement).click();
    await settle();
    expect(dialog.step()).toBe('setup');
    expect(text()).toContain(SCOPE_CHANGED_TEXT);
    expect(text()).toContain('ESL');
    expect(button('Retry')).toBeUndefined();
    expect(bulk.prepare).toHaveBeenCalledTimes(1);
    const scope = `bulk-selection:users:${tabId}`;
    expect(
      TestBed.inject(UserAttributeConfirmationStore).pending(scope),
    ).toBeNull();
  });

  it('closes a grid preview and emits text 2 when a stored read answers scope-changed (S2-F2)', async () => {
    const gridScope = `grid:users:${tabId}`;
    const prepared = preview({
      source: 'edit-list',
      changes: null,
      attributeChanges: 2,
      selected: 2,
      eligible: 2,
      unchanged: 0,
    });
    bulk.readTargetsPage.mockResolvedValueOnce({
      ok: false,
      message: SCOPE_CHANGED_TEXT,
      reason: 'scope-changed',
    });
    const changes: string[] = [];
    let closed = 0;
    build(prepared, categories, '', undefined, gridScope);
    fixture.componentInstance.scopeChanged.subscribe((message) =>
      changes.push(message),
    );
    fixture.componentInstance.closed.subscribe(() => (closed += 1));
    await settle();
    expect(changes).toEqual([SCOPE_CHANGED_TEXT]);
    expect(closed).toBe(1);
    expect(dialog.step()).not.toBe('setup');
    expect(bulk.prepare).not.toHaveBeenCalled();
    expect(
      TestBed.inject(UserAttributeConfirmationStore).pending(gridScope),
    ).toBeNull();
  });

  it('keeps the record and shows the built text when a replay answers scope-changed (S2-F2)', async () => {
    edit.confirm
      .mockResolvedValueOnce({
        ok: false,
        message: 'Cannot reach Campus Commander. Your changes are still here.',
        uncertain: true,
      })
      .mockResolvedValueOnce({
        ok: false,
        message: SCOPE_CHANGED_TEXT,
        uncertain: false,
        reason: 'scope-changed',
      });
    build();
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await settle();
    const scope = `bulk-selection:users:${tabId}`;
    const store = TestBed.inject(UserAttributeConfirmationStore);
    expect(store.pending(scope)?.phase).toBe('uncertain');
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await settle();
    expect(text()).toContain(KEPT_SCOPE_TEXT);
    expect(text()).not.toContain(SCOPE_CHANGED_TEXT);
    expect(store.pending(scope)?.phase).toBe('uncertain');
    expect(store.pending(scope)?.message).toBe(KEPT_SCOPE_TEXT);
    expect(bulk.prepare).toHaveBeenCalledTimes(1);
    expect(edit.confirm).toHaveBeenCalledTimes(2);
  });

  it('keeps the record and shows the built text when a stored read answers scope-changed (S2-F2)', async () => {
    edit.confirm.mockResolvedValueOnce({
      ok: false,
      message: 'Cannot reach Campus Commander. Your changes are still here.',
      uncertain: true,
    });
    build();
    await openProgramsReview();
    (button('Set attributes on 18 users') as HTMLButtonElement).click();
    await settle();
    const scope = `bulk-selection:users:${tabId}`;
    const store = TestBed.inject(UserAttributeConfirmationStore);
    bulk.readTargetsPage.mockResolvedValueOnce({
      ok: false,
      message: SCOPE_CHANGED_TEXT,
      reason: 'scope-changed',
    });
    (button('Next review page') as HTMLButtonElement).click();
    await settle();
    expect(text()).toContain(KEPT_SCOPE_TEXT);
    expect(text()).not.toContain(SCOPE_CHANGED_TEXT);
    expect(button('Retry')).toBeUndefined();
    expect(store.pending(scope)?.phase).toBe('uncertain');
    expect(store.pending(scope)?.preview.previewId).toBe(previewId);
    expect(bulk.prepare).toHaveBeenCalledTimes(1);
    expect(edit.confirm).toHaveBeenCalledTimes(1);
  });

  it('keeps the record and shows the built text when a reload replay answers scope-changed (S2-F2)', async () => {
    const principal = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const session = signal({ identity: { id: principal } });
    const stored = preview();
    const scope = `bulk-selection:users:${tabId}`;
    sessionStorage.setItem(
      `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${principal}.${scope}`,
      JSON.stringify({
        userId: scope,
        submittedBy: principal,
        preview: stored,
        attributeNames: ['Programs'],
        edits: [],
        message: '',
        phase: 'confirming',
        displayId: null,
      }),
    );
    edit.confirm.mockResolvedValueOnce({
      ok: false,
      message: SCOPE_CHANGED_TEXT,
      uncertain: false,
      reason: 'scope-changed',
    });
    build(null, categories, '', session);
    await settle();
    expect(edit.confirm).toHaveBeenCalledTimes(1);
    expect(bulk.prepare).not.toHaveBeenCalled();
    expect(text()).toContain(KEPT_SCOPE_TEXT);
    expect(text()).not.toContain(SCOPE_CHANGED_TEXT);
    const store = TestBed.inject(UserAttributeConfirmationStore);
    expect(store.pending(scope)?.phase).toBe('uncertain');
    expect(store.pending(scope)?.message).toBe(KEPT_SCOPE_TEXT);
    expect(store.pending(scope)?.preview.previewId).toBe(previewId);
  });

  it('keeps a restored grid confirmation and shows the built text when its stored read answers scope-changed (S2-F2)', async () => {
    const principal = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const session = signal({ identity: { id: principal } });
    const gridScope = `grid:users:${tabId}`;
    const prepared = preview({
      source: 'edit-list',
      changes: null,
      attributeChanges: 2,
      selected: 2,
      eligible: 2,
      unchanged: 0,
    });
    sessionStorage.setItem(
      `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${principal}.${gridScope}`,
      JSON.stringify({
        userId: gridScope,
        submittedBy: principal,
        preview: prepared,
        attributeNames: ['Programs'],
        edits: [],
        message: 'Cannot reach Campus Commander. Your changes are still here.',
        phase: 'uncertain',
        displayId: null,
      }),
    );
    bulk.readTargetsPage.mockResolvedValueOnce({
      ok: false,
      message: SCOPE_CHANGED_TEXT,
      reason: 'scope-changed',
    });
    build(prepared, categories, '', session, gridScope);
    await settle();
    expect(text()).toContain(KEPT_SCOPE_TEXT);
    expect(text()).not.toContain(SCOPE_CHANGED_TEXT);
    expect(button('Retry')).toBeUndefined();
    expect(bulk.prepare).not.toHaveBeenCalled();
    expect(edit.confirm).not.toHaveBeenCalled();
    const store = TestBed.inject(UserAttributeConfirmationStore);
    expect(store.pending(gridScope)?.phase).toBe('uncertain');
    expect(store.pending(gridScope)?.preview.previewId).toBe(previewId);
  });

  const bulkScope = `bulk-selection:users:${tabId}`;
  const lee = { identity: { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } };
  const kim = { identity: { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' } };
  const submit = () => button('Set attributes on 18 users')!;

  describe('a running job of an earlier change', () => {
    /** Lee opens Set attributes beside a job of the last change. */
    async function openBesideJob(): Promise<void> {
      sessionStorage.setItem(
        `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${lee.identity.id}.${bulkScope}`,
        JSON.stringify({
          userId: bulkScope,
          submittedBy: lee.identity.id,
          preview: preview({
            previewId: '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a913',
          }),
          attributeNames: ['Programs'],
          edits: [],
          message: '',
          phase: 'accepted',
          displayId: 'UAT-013',
        }),
      );
      build(null, categories, '', signal(lee));
      await settle();
    }

    it('opens no job: the dialog starts at its setup', async () => {
      await openBesideJob();
      expect(dialog.step()).toBe('setup');
      expect(text()).not.toContain('UAT-013');
      expect(edit.waitForJob).not.toHaveBeenCalled();
    });

    it('stops no second change: Review reaches its own confirm and its own job', async () => {
      await openBesideJob();
      await openProgramsReview();
      expect(bulk.prepare).toHaveBeenCalledOnce();
      submit().click();
      await settle();
      expect(edit.confirm.mock.calls).toEqual([
        [previewId, 'a'.repeat(64), 'grid'],
      ]);
      expect(edit.waitForJob.mock.calls.map(([job]) => job)).toEqual([
        'UAT-014',
      ]);
      expect(dialog.step()).toBe('result');
    });
  });

  describe('a change of the person without a reload', () => {
    type Use = 'bulk' | 'grid';
    const gridScope = `grid:users:${tabId}`;
    const grid = preview({ source: 'edit-list', changes: null });
    let session: WritableSignal<typeof lee | null>;
    let closed: Mock<() => void>;
    let accepted: Mock<(displayId: string) => void>;

    /** Lee opens the review of Set attributes, or the review of a grid save. */
    async function openReview(use: Use): Promise<void> {
      session = signal<typeof lee | null>(lee);
      if (use === 'grid') build(grid, categories, '', session, gridScope);
      else build(null, categories, '', session);
      closed = vi.fn();
      accepted = vi.fn();
      fixture.componentInstance.closed.subscribe(closed);
      fixture.componentInstance.accepted.subscribe(accepted);
      if (use === 'bulk') await openProgramsReview();
      await flush();
    }

    // The page prepares the preview of a grid save, so its dialog waits for four answers.
    it.each([
      ['preview', 'bulk'],
      ['rows', 'bulk'],
      ['confirm', 'bulk'],
      ['job', 'bulk'],
      ['results', 'bulk'],
      ['rows', 'grid'],
      ['confirm', 'grid'],
      ['job', 'grid'],
      ['results', 'grid'],
    ] as const)(
      'closes the dialog, and ignores its late %s answer (%s)',
      async (route, use) => {
        const requests = {
          preview: bulk.prepare,
          rows: bulk.readTargetsPage,
          confirm: edit.confirm,
          job: edit.waitForJob,
          results: bulk.readRowsPage,
        };
        const request = requests[route] as Mock<() => Promise<unknown>>;
        const answer = await request();
        const held = deferred<unknown>();
        request.mockClear().mockReturnValue(held.promise);
        await openReview(use);
        if (route !== 'preview' && route !== 'rows') {
          submit().click();
          await flush();
        }
        expect(request).toHaveBeenCalledOnce();
        const state = () => ({
          text: text(),
          accepted: accepted.mock.calls,
          sent: Object.values(requests).map(({ mock }) => mock.calls.length),
        });
        const before = structuredClone(state());

        // The answer for Lee arrives before the screen follows the session of Kim.
        session.set(kim);
        held.resolve(answer);
        for (let index = 0; index < 8; index += 1) await Promise.resolve();
        await flush();
        expect(closed).toHaveBeenCalledOnce();
        expect(state()).toEqual(before);
      },
    );

    it.each(['bulk', 'grid'] as const)(
      'confirms nothing for a click that meets the new person (%s)',
      async (use) => {
        await openReview(use);
        const [next, confirm] = [button('Next review page')!, submit()];
        session.set(kim);
        next.click();
        confirm.click();
        await flush();
        expect(closed).toHaveBeenCalledOnce();
        expect(edit.confirm).not.toHaveBeenCalled();
        expect(bulk.readTargetsPage).toHaveBeenCalledOnce();
      },
    );

    it('prepares nothing for a click on Review that meets the new person', async () => {
      await openReview('bulk');
      button('Back')!.click();
      await flush();
      const review = button('Review')!;
      session.set(kim);
      review.click();
      await flush();
      expect(closed).toHaveBeenCalledOnce();
      expect(bulk.prepare).toHaveBeenCalledOnce();
    });

    it('reads no more results for a click that meets the new person', async () => {
      await openReview('bulk');
      submit().click();
      await settle();
      const next = button('Next results page')!;
      session.set(kim);
      next.click();
      await flush();
      expect(closed).toHaveBeenCalledOnce();
      expect(bulk.readRowsPage).toHaveBeenCalledOnce();
    });

    it.each(['bulk', 'grid'] as const)(
      'keeps an unclear confirm for the person who sent it (%s)',
      async (use) => {
        const unclear = 'Retry the confirmation to keep the same preview.';
        edit.confirm.mockResolvedValueOnce({
          ok: false,
          message: 'The network failed before the server answered.',
          uncertain: true,
        });
        await openReview(use);
        submit().click();
        await settle();
        expect(text()).toContain(unclear);
        session.set(kim);
        await flush();
        expect(closed).toHaveBeenCalledOnce();
        fixture.destroy();

        const scope = use === 'grid' ? gridScope : bulkScope;
        const store = TestBed.inject(UserAttributeConfirmationStore);
        expect(store.pending(scope)).toBeNull();
        session.set(lee);
        TestBed.tick();
        const next =
          use === 'grid' ? reopen(grid, gridScope) : reopen(null, null);
        await settle(next);
        const host = next.nativeElement as HTMLElement;
        expect(host.textContent).toContain(unclear);
        buttonIn(host, 'Set attributes on 18 users')!.click();
        await settle(next);
        const [first, second, ...more] = edit.confirm.mock.calls;
        expect(second).toEqual(first);
        expect(more).toEqual([]);
      },
    );

    it('stays open when the same person gets a new access', async () => {
      await openReview('bulk');
      session.set({ identity: { ...lee.identity } });
      await flush();
      expect(closed).not.toHaveBeenCalled();
      expect(dialog.step()).toBe('review');
    });

    it.each([
      ['an ended session', lee.identity.id],
      ['a failed session read', null],
    ])('stays open through %s', async (_, interrupted) => {
      await openReview('bulk');
      session.set(null);
      interruptedPrincipalId.set(interrupted);
      await flush();
      interruptedPrincipalId.set(null);
      session.set(lee);
      await flush();
      expect(closed).not.toHaveBeenCalled();
      submit().click();
      await settle();
      expect(edit.confirm).toHaveBeenCalledOnce();
      expect(dialog.step()).toBe('result');
    });
  });

  it.each([
    ['Cancel', 'setup'],
    ['Cancel', 'preparing'],
    ['Close', 'progress'],
    ['Done', 'unreadable'],
    ['Done', 'result'],
  ])(
    'closes on one click on %s (%s), and not on the second click of a double click',
    async (label, step) => {
      const open = deferred<unknown>();
      if (step === 'preparing') bulk.prepare.mockReturnValue(open.promise);
      if (step === 'progress') edit.waitForJob.mockReturnValue(open.promise);
      if (step === 'unreadable')
        edit.waitForJob.mockResolvedValue({ ok: false, message: 'No answer.' });
      build();
      const closed = vi.fn<() => void>();
      fixture.componentInstance.closed.subscribe(closed);
      if (step !== 'setup') await openProgramsReview();
      if (dialog.step() === 'review') {
        submit().click();
        await flush();
      }
      expect(dialog.step()).toBe(step);
      const click = (target: Element, detail: number) =>
        target.dispatchEvent(new MouseEvent('click', { detail }));
      const control = [
        ...element.querySelectorAll('.export-actions button'),
      ].find((item) => item.textContent?.trim() === label)!;
      const scrim = element.querySelector('.picker-scrim')!;
      const head = element.querySelector('.export-tools button:last-child')!;
      for (const target of [scrim, head, control]) click(target, 2);
      expect(closed).not.toHaveBeenCalled();
      click(control, 1);
      expect(closed).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['the scrim', '.picker-scrim'],
    ['the head button', '.export-tools button:last-child'],
  ])('closes on one click on %s', (_, selector) => {
    build();
    const closed = vi.fn<() => void>();
    fixture.componentInstance.closed.subscribe(closed);
    element
      .querySelector(selector)!
      .dispatchEvent(new MouseEvent('click', { detail: 1 }));
    expect(closed).toHaveBeenCalledOnce();
  });

  it('logs nothing when Escape closed the dialog before the confirm answered', async () => {
    const held = deferred<unknown>();
    edit.confirm.mockReturnValue(held.promise);
    build();
    await openProgramsReview();
    submit().click();
    await flush();
    const log = [vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    element
      .querySelector('.export-dialog')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.destroy();
    held.resolve(receipt);
    const store = TestBed.inject(UserAttributeConfirmationStore);
    await vi.waitFor(() =>
      expect(store.pending(bulkScope)?.displayId).toBe('UAT-014'),
    );
    for (const messages of log) expect(messages.mock.calls).toEqual([]);
    vi.restoreAllMocks();
  });

  it.each(['late', 'early'] as const)(
    'fences an obsolete acceptance from a newer uncertain confirmation (%s)',
    async (order) => {
      const secondId = '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a911';
      const secondPreview = preview({
        previewId: secondId,
        manifestDigest: 'b'.repeat(64),
        changes: [
          {
            schemaName: 'Student',
            fieldName: 'programs',
            mode: 'add',
            values: ['Math'],
          },
        ],
      });
      const firstConfirm = deferred<unknown>();
      const runningJob = deferred<unknown>();
      const session = signal<typeof lee | null>(lee);
      edit.confirm
        .mockReturnValueOnce(firstConfirm.promise)
        .mockResolvedValueOnce(receipt);
      edit.waitForJob.mockReturnValue(runningJob.promise);
      build(null, categories, '', session);
      const closed = vi.fn();
      fixture.componentInstance.closed.subscribe(closed);
      await openProgramsReview();
      submit().click();
      await flush();
      expect(edit.confirm).toHaveBeenCalledOnce();
      const firstArgs = edit.confirm.mock.calls[0];
      const store = TestBed.inject(UserAttributeConfirmationStore);
      const accept = vi.spyOn(store, 'accept');
      const key = `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${lee.identity.id}.${bulkScope}`;

      // Another person takes the tab over before the first answer arrives.
      session.set(kim);
      TestBed.tick();
      await flush();
      expect(closed).toHaveBeenCalledOnce();
      fixture.destroy();
      if (order === 'early') {
        firstConfirm.resolve(receipt);
        await vi.waitFor(() => expect(accept).toHaveBeenCalledOnce());
        // The answer of the earlier person leaves the confirming record under that person.
        expect(store.pending(bulkScope)).toBeNull();
        expect(JSON.parse(sessionStorage.getItem(key)!)).toMatchObject({
          phase: 'confirming',
          preview: { previewId },
        });
        accept.mockClear();
      }
      session.set(lee);
      TestBed.tick();
      await flush();

      // The reopened dialog replays the kept preview, receives its job, and closes.
      const replay = reopen();
      await flush(replay);
      await vi.waitFor(() =>
        expect(store.pending(bulkScope)).toMatchObject({
          phase: 'accepted',
          displayId: 'UAT-014',
        }),
      );
      expect(edit.confirm).toHaveBeenCalledTimes(2);
      expect(edit.confirm.mock.calls[1]).toEqual(firstArgs);
      (replay.componentInstance as unknown as DialogInternals).close();
      await flush(replay);
      replay.destroy();

      // A second preview takes the scope and loses its answer.
      bulk.prepare.mockResolvedValue({ ok: true, value: secondPreview });
      edit.confirm.mockResolvedValueOnce({
        ok: false,
        message: 'The network failed before the server answered.',
        uncertain: true,
      });
      const second = reopen();
      await flush(second);
      const secondHost = second.nativeElement as HTMLElement;
      const secondInternals =
        second.componentInstance as unknown as DialogInternals;
      secondInternals.chooseField('programs');
      second.detectChanges();
      secondInternals.addChip({
        value: 'Math',
        chipInput: { clear: () => undefined },
      } as unknown as MatChipInputEvent);
      second.detectChanges();
      buttonIn(secondHost, 'Review')!.click();
      await settle(second);
      buttonIn(secondHost, 'Set attributes on 18 users')!.click();
      await settle(second);
      expect(secondHost.textContent).toContain(
        'Retry the confirmation to keep the same preview.',
      );
      expect(edit.confirm).toHaveBeenLastCalledWith(
        secondId,
        'b'.repeat(64),
        'grid',
      );
      secondInternals.close();
      await flush(second);
      second.destroy();

      // The obsolete first confirmation now answers accepted.
      if (order === 'late') {
        accept.mockClear();
        firstConfirm.resolve(receipt);
        await vi.waitFor(() => expect(accept).toHaveBeenCalledOnce());
        expect(accept.mock.calls[0]?.[2]).toMatchObject({ previewId });
      } else {
        firstConfirm.resolve(receipt);
      }
      await flush();

      // The newer uncertain confirmation keeps its preview, its digest, and its message.
      expect(store.pending(bulkScope)).toMatchObject({
        phase: 'uncertain',
        preview: { previewId: secondId, manifestDigest: 'b'.repeat(64) },
        message: 'The network failed before the server answered.',
      });
      expect(JSON.parse(sessionStorage.getItem(key)!)).toMatchObject({
        phase: 'uncertain',
        preview: { previewId: secondId, manifestDigest: 'b'.repeat(64) },
      });

      // A reopened dialog after the dismissal offers the retry of the newer preview.
      const dismissed = reopen();
      await flush(dismissed);
      const dismissedHost = dismissed.nativeElement as HTMLElement;
      expect(dismissedHost.textContent).toContain(
        'Retry the confirmation to keep the same preview.',
      );
      edit.confirm.mockResolvedValueOnce({
        ok: false,
        message: 'The network failed before the server answered.',
        uncertain: true,
      });
      buttonIn(dismissedHost, 'Set attributes on 18 users')!.click();
      await settle(dismissed);
      expect(edit.confirm).toHaveBeenLastCalledWith(
        secondId,
        'b'.repeat(64),
        'grid',
      );
      expect(dismissedHost.textContent).toContain(
        'Retry the confirmation to keep the same preview.',
      );
      (dismissed.componentInstance as unknown as DialogInternals).close();
      await flush(dismissed);
      dismissed.destroy();

      // A reload reads the newer confirmation from the tab and offers the same retry.
      TestBed.resetTestingModule();
      build(null, categories, '', session);
      await settle();
      expect(text()).toContain(
        'Retry the confirmation to keep the same preview.',
      );
      edit.confirm.mockResolvedValueOnce({
        ok: false,
        message: 'The network failed before the server answered.',
        uncertain: true,
      });
      submit().click();
      await settle();
      expect(edit.confirm).toHaveBeenLastCalledWith(
        secondId,
        'b'.repeat(64),
        'grid',
      );
      expect(bulk.prepare).toHaveBeenCalledTimes(2);
    },
  );

  describe('two attempts of one preview after a person handover', () => {
    const hint = 'Retry the confirmation to keep the same preview.';
    const refusal = {
      ok: false,
      message: 'Campus Commander refused the change.',
      uncertain: false,
    };
    const unknown = {
      ok: false,
      message: 'The network failed before the server answered.',
      uncertain: true,
    };

    /** Send one confirmation as Lee, hand the tab to Kim and back, and reopen the dialog. */
    async function twoAttempts() {
      edit.confirm.mockReset();
      const original = deferred<unknown>();
      const replay = deferred<unknown>();
      const runningJob = deferred<unknown>();
      edit.waitForJob.mockReturnValue(runningJob.promise);
      edit.confirm
        .mockReturnValueOnce(original.promise)
        .mockReturnValueOnce(replay.promise);
      const session = signal<typeof lee | null>(lee);
      build(null, categories, '', session);
      const closed = vi.fn();
      fixture.componentInstance.closed.subscribe(closed);
      await openProgramsReview();
      submit().click();
      await flush();
      expect(edit.confirm).toHaveBeenCalledTimes(1);
      const store = TestBed.inject(UserAttributeConfirmationStore);
      const key = `${USER_ATTRIBUTE_CONFIRMATION_PREFIX}${lee.identity.id}.${bulkScope}`;

      // Another person takes the tab over before the first answer arrives.
      session.set(kim);
      TestBed.tick();
      await flush();
      expect(closed).toHaveBeenCalledOnce();
      fixture.destroy();

      // The person returns and the reopened dialog replays the kept preview.
      session.set(lee);
      TestBed.tick();
      await flush();
      const reopened = reopen();
      await flush(reopened);
      expect(edit.confirm).toHaveBeenCalledTimes(2);
      expect(edit.confirm.mock.calls[1]).toEqual(edit.confirm.mock.calls[0]);
      const host = reopened.nativeElement as HTMLElement;
      const internals =
        reopened.componentInstance as unknown as DialogInternals;
      return {
        original,
        replay,
        session,
        store,
        key,
        reopened,
        host,
        internals,
      };
    }

    /** Drain microtasks of an answer that arrived after the dialog closed. */
    async function drain(): Promise<void> {
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
      TestBed.tick();
    }

    it.each([
      ['accepted', 'original first'],
      ['accepted', 'replay first'],
      ['uncertain', 'original first'],
      ['uncertain', 'replay first'],
    ] as const)(
      'keeps the replay %s when the original refusal arrives %s and the dialog closed',
      async (outcome, order) => {
        const { original, replay, session, store, key, reopened, internals } =
          await twoAttempts();
        const answer =
          outcome === 'accepted'
            ? receipt
            : {
                ok: false,
                message: 'The network failed before the server answered.',
                uncertain: true,
              };
        if (order === 'original first') {
          original.resolve(refusal);
          await flush(reopened);
          // A refusal of one request releases neither the replay nor the record.
          expect(store.pending(bulkScope)).toMatchObject({
            phase: 'confirming',
            preview: { previewId },
          });
          expect(JSON.parse(sessionStorage.getItem(key)!)).toMatchObject({
            phase: 'confirming',
          });
          internals.close();
          await flush(reopened);
          reopened.destroy();
          replay.resolve(answer);
          await drain();
        } else {
          replay.resolve(answer);
          await flush(reopened);
          expect(store.pending(bulkScope)).toMatchObject({
            phase: outcome,
            preview: { previewId },
          });
          internals.close();
          await flush(reopened);
          reopened.destroy();
          original.resolve(refusal);
          await drain();
        }
        expect(store.pending(bulkScope)).toMatchObject({
          phase: outcome,
          preview: { previewId },
        });
        expect(JSON.parse(sessionStorage.getItem(key)!)).toMatchObject({
          phase: outcome,
        });

        // Reload: an accepted job starts at Setup beside nothing; an unknown answer keeps Retry.
        TestBed.resetTestingModule();
        build(null, categories, '', session);
        await settle();
        if (outcome === 'accepted') {
          expect(button('Review')).toBeDefined();
          expect(text()).not.toContain('UAT-014');
          expect(text()).not.toContain(hint);
        } else {
          expect(text()).toContain(hint);
          expect(button('Review')).toBeUndefined();
        }
      },
    );

    it.each([
      [
        'replay accepts first, then the original fails',
        'replay',
        receipt,
        unknown,
      ],
      [
        'original accepts first, then the replay fails',
        'original',
        receipt,
        unknown,
      ],
      [
        'original fails first, then the replay accepts',
        'original',
        unknown,
        receipt,
      ],
      [
        'replay fails first, then the original accepts',
        'replay',
        unknown,
        receipt,
      ],
    ] as const)(
      'keeps progress when %s (open and after dismissal)',
      async (_, firstAttempt, firstAnswer, secondAnswer) => {
        for (const owner of ['open', 'escape'] as const) {
          TestBed.resetTestingModule();
          const {
            original,
            replay,
            session,
            store,
            key,
            reopened,
            host,
            internals,
          } = await twoAttempts();
          const first = firstAttempt === 'original' ? original : replay;
          const second = firstAttempt === 'original' ? replay : original;
          first.resolve(firstAnswer);
          await flush(reopened);
          if (firstAnswer === unknown) {
            expect(internals.step()).toBe('review');
            expect(host.textContent).toContain(hint);
          }
          if (owner === 'escape') {
            internals.close();
            await flush(reopened);
            reopened.destroy();
            second.resolve(secondAnswer);
            await drain();
          } else {
            second.resolve(secondAnswer);
            await flush(reopened);
            // The accepted receipt keeps the mounted dialog on progress.
            expect(internals.step()).toBe('progress');
            expect(host.textContent).toContain('UAT-014');
            expect(host.textContent).not.toContain(hint);
            internals.close();
            await flush(reopened);
            reopened.destroy();
            await drain();
          }
          expect(store.pending(bulkScope)).toMatchObject({
            phase: 'accepted',
            displayId: 'UAT-014',
            preview: { previewId },
          });
          expect(JSON.parse(sessionStorage.getItem(key)!)).toMatchObject({
            phase: 'accepted',
            displayId: 'UAT-014',
          });

          // Reload keeps the accepted receipt; a new dialog starts at Setup beside it.
          TestBed.resetTestingModule();
          build(null, categories, '', session);
          await settle();
          expect(button('Review')).toBeDefined();
          expect(text()).not.toContain('UAT-014');
          expect(text()).not.toContain(hint);
          expect(JSON.parse(sessionStorage.getItem(key)!)).toMatchObject({
            phase: 'accepted',
            displayId: 'UAT-014',
          });
          fixture.destroy();
        }
      },
    );

    it.each(['accepted', 'uncertain'] as const)(
      'keeps the replay %s when the original refusal arrives while another person holds the tab',
      async (outcome) => {
        const { original, replay, session, store, key, reopened } =
          await twoAttempts();
        replay.resolve(
          outcome === 'accepted'
            ? receipt
            : {
                ok: false,
                message: 'The network failed before the server answered.',
                uncertain: true,
              },
        );
        await flush(reopened);
        expect(store.pending(bulkScope)).toMatchObject({ phase: outcome });

        // Another person takes the tab over, and the original refusal answers while absent.
        session.set(kim);
        TestBed.tick();
        await flush();
        await flush(reopened);
        reopened.destroy();
        original.resolve(refusal);
        await drain();
        expect(store.pending(bulkScope)).toBeNull();
        expect(JSON.parse(sessionStorage.getItem(key)!)).toMatchObject({
          phase: outcome,
        });

        // The person returns: the stored answer is intact, also after a reload.
        session.set(lee);
        TestBed.tick();
        await flush();
        const returned = reopen();
        await flush(returned);
        const returnedHost = returned.nativeElement as HTMLElement;
        if (outcome === 'accepted') {
          expect(buttonIn(returnedHost, 'Review')).toBeDefined();
          expect(returnedHost.textContent).not.toContain(hint);
        } else {
          expect(returnedHost.textContent).toContain(hint);
        }
        (returned.componentInstance as unknown as DialogInternals).close();
        await flush(returned);
        returned.destroy();

        TestBed.resetTestingModule();
        build(null, categories, '', session);
        await settle();
        if (outcome === 'accepted') {
          expect(button('Review')).toBeDefined();
          expect(text()).not.toContain('UAT-014');
        } else {
          expect(text()).toContain(hint);
        }
      },
    );
  });
});
