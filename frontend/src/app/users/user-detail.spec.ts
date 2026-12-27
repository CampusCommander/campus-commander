import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router, provideRouter } from '@angular/router';
import { beforeEach, vi } from 'vitest';
import type {
  JobAccountOutcome,
  JobDetail,
  JobStatus,
  UserAccountActionEntry,
  UserAccountPreview,
  UserAccountValue,
  UserAttributeCategories,
  UserAttributeField,
  UserDetail,
  UserRow,
  UserSyncState,
} from '@campus/application-contracts';
import {
  jobAccountRowsPageSchema,
  jobDetailSchema,
  userAccountFailureText,
  userAccountJobReceiptSchema,
  userAccountPreviewConfirmRequestSchema,
  userAccountPreviewRequestSchema,
  userAccountPreviewSchema,
  userPasswordResetRequestSchema,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import { UserDetailPage, readAge } from './user-detail';
import { UserPasswordResetDialog } from './user-password-reset-dialog';
import { UserAttributeEditFlow } from './user-attribute-edit-flow';
import { UserAttributeConfirmationStore } from './user-attribute-confirmation';
import {
  ACCOUNT_CONFIRMATION_PREFIX,
  UserAccountConfirmationStore,
} from './user-account-confirmation.store';
import { UsersStore } from './users.store';
import type { UserRead } from './users.store';

const user = (extra: Partial<UserDetail> = {}): UserDetail => ({
  userId: '110000000000000000001',
  primaryEmail: 'amara.okafor@example.org',
  orgUnitPath: '/Students/High School',
  givenName: 'Amara',
  familyName: 'Okafor',
  fullName: 'Amara Okafor',
  suspended: false,
  suspensionReason: null,
  archived: false,
  lastLoginTime: '2026-11-01T12:51:00.000Z',
  creationTime: '2023-08-14T12:00:00.000Z',
  twoStepEnrolled: true,
  isAdmin: false,
  isDelegatedAdmin: false,
  department: null,
  title: null,
  aliases: [],
  customSchemas: {
    Student: {
      student_id: '204518',
      grade_level: '10',
      graduation_year: '2029',
      homeroom: '214',
      programs: [{ value: 'Gifted' }, { value: 'Band' }],
    },
    Device: { take_home: true },
  },
  lastEntitySync: '2026-11-01T13:12:00.000Z',
  stale: false,
  removedAt: null,
  recordVersion: 1,
  ...extra,
});

const sync: UserSyncState = {
  customerId: 'C0123456',
  generation: 1,
  status: 'ready',
  observedAt: '2026-11-01T13:12:00.000Z',
  userCount: 2418,
  failure: null,
  startedAt: null,
  checkedAt: null,
  stale: false,
};

const categories: UserAttributeCategories = {
  categories: [
    {
      schemaId: 'schema-student',
      schemaName: 'Student',
      displayName: 'Student information',
      etag: '"student-etag"',
      fields: [
        {
          fieldId: 'Student.student_id',
          fieldName: 'student_id',
          displayName: 'Student ID',
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: null,
          holders: 4,
        },
        {
          fieldId: 'Student.programs',
          fieldName: 'programs',
          displayName: 'Programs',
          fieldType: 'STRING',
          multiValued: true,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: null,
          holders: 3,
        },
      ],
      holders: 4,
      readAt: '2026-11-01T13:12:00.000Z',
    },
    {
      schemaId: 'schema-staff',
      schemaName: 'Staff',
      displayName: 'Staff information',
      etag: '"staff-etag"',
      fields: [
        {
          fieldId: 'Staff.building',
          fieldName: 'building',
          displayName: 'Building',
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: null,
          holders: 0,
        },
      ],
      holders: 0,
      readAt: '2026-11-01T13:12:00.000Z',
    },
    {
      schemaId: 'schema-device',
      schemaName: 'Device',
      displayName: 'Device program',
      etag: '"device-etag"',
      fields: [
        {
          fieldId: 'Device.take_home',
          fieldName: 'take_home',
          displayName: 'Take-home approved',
          fieldType: 'BOOL',
          multiValued: false,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
          numericIndexingSpec: null,
          holders: 3,
        },
      ],
      holders: 3,
      readAt: '2026-11-01T13:12:00.000Z',
    },
  ],
  limits: {
    categories: 3,
    categoryLimit: 100,
    attributes: 4,
    attributeLimit: 100,
  },
  observedAt: '2026-11-01T13:12:00.000Z',
};

const nextRow: UserRow = {
  ...user(),
  userId: '110000000000000000002',
  primaryEmail: 'ania.reyes@example.org',
  fullName: 'Ania Reyes',
  stale: false,
};

/** The one writable field that the card form tests save. */
const gradeLevelField: UserAttributeField = {
  fieldId: 'Student.grade_level',
  fieldName: 'grade_level',
  displayName: 'Grade level',
  fieldType: 'INT64',
  multiValued: false,
  indexed: true,
  readAccessType: 'ALL_DOMAIN_USERS',
  numericIndexingSpec: null,
  holders: 1,
};
const writableCategories: UserAttributeCategories = {
  ...categories,
  categories: categories.categories.map((category) =>
    category.schemaName === 'Student'
      ? { ...category, fields: [...category.fields, gradeLevelField] }
      : category,
  ),
};

/** One edit-list preview of the card tests. */
const cardPreview = {
  previewId: '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a910',
  source: 'edit-list' as const,
  changes: null,
  attributeChanges: 1,
  selected: 1,
  eligible: 1,
  unchanged: 0,
  conflicts: 0,
  excluded: 0,
  oldestObservedAt: '2026-11-01T13:12:00.000Z',
  stale: false,
  preparedAt: '2026-11-01T13:12:00.000Z',
  expiresAt: '2026-11-01T13:22:00.000Z',
  manifestDigest: 'a'.repeat(64),
};

/** The receipt of one accepted card save. */
const cardReceipt = {
  ok: true as const,
  value: {
    jobId: '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1',
    displayId: 'UAT-015',
    status: 'accepted' as const,
    userCount: 1,
    changeCount: 1,
  },
};

/** A promise that the test releases. */
function held<T>() {
  let release: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** Creates the details page on the configured TestBed, as a navigation would (R4-A). */
async function mountPage(userId: string) {
  const fixture = TestBed.createComponent(UserDetailPage);
  fixture.componentRef.setInput('userId', userId);
  const element: HTMLElement = fixture.nativeElement;
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.textContent).not.toContain('Loading user details');
  });
  const button = (name: string) =>
    [...element.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === name,
    );
  const fact = (label: string) =>
    [...element.querySelectorAll('.facts-list > div')]
      .find((row) => row.querySelector('dt')?.textContent?.trim() === label)
      ?.querySelector('dd')
      ?.textContent?.replace(/\s+/g, ' ')
      .trim();
  return { element, button, fact, fixture };
}

async function setup(options: {
  detail?: UserDetail | null;
  /** The answer of the read, when the test needs a failure or a stale answer. */
  read?: UserRead;
  position?: { index: number; userId: string; scrollTop: number | null } | null;
  cursor?: { index: number; userId: string } | null;
  matching?: number;
  offline?: boolean;
  sync?: UserSyncState | null;
  syncLoaded?: boolean;
  statusError?: string;
  statusRetryable?: boolean;
  categories?: UserAttributeCategories | null;
  categoriesError?: string;
  categoriesRecovery?: boolean;
  next?: UserRow | null;
  /** Holds the neighbor answer, so a test can end the page first. */
  neighbor?: () => Promise<UserRow | null>;
  /** The `users:write` answer of the mocked AuthStore. */
  canWrite?: boolean;
  /** The coverage list of the asset actions. The default follows `canWrite`. */
  coverage?: string[];
  /** The grant list that `auth.can` answers. The default follows `canWrite`. */
  grants?: string[];
  /** The `audit:read` answer of the mocked AuthStore (card 16). */
  audit?: boolean;
  /** The mocked preview flow of the card form. */
  flow?: Record<string, unknown>;
  /** Answers the account action routes of the S4-F3 tests, after the audit route. */
  api?: (path: string, body?: unknown) => Response | Promise<Response>;
}) {
  const detail = options.detail === undefined ? user() : options.detail;
  const position =
    options.position === undefined
      ? {
          index: 0,
          userId: '110000000000000000001',
          scrollTop: 0,
        }
      : options.position;
  const cursor =
    options.cursor === undefined
      ? position && { index: position.index, userId: position.userId }
      : options.cursor;
  const read =
    options.read ??
    (detail === null
      ? { kind: 'missing' as const }
      : { kind: 'user' as const, user: detail });
  const store = {
    sync: signal(options.sync === undefined ? sync : options.sync),
    syncLoaded: signal(options.syncLoaded ?? true),
    statusError: signal(options.statusError ?? ''),
    statusRetryable: signal(options.statusRetryable ?? true),
    position: signal<{
      index: number;
      userId: string;
      scrollTop: number | null;
    } | null>(position),
    cursor: signal<{ index: number; userId: string } | null>(cursor),
    page: signal(
      options.matching === undefined
        ? null
        : { matching: options.matching, total: 2418, observedAt: null },
    ),
    categories: signal(
      options.categories === undefined ? categories : options.categories,
    ),
    categoriesError: signal(options.categoriesError ?? ''),
    categoriesRecovery: signal(options.categoriesRecovery ?? false),
    offline: signal(options.offline ?? false),
    user: vi.fn().mockResolvedValue(read),
    neighbor: vi.fn(
      options.neighbor ?? (() => Promise.resolve(options.next ?? null)),
    ),
    loadSync: vi.fn().mockResolvedValue(true),
    loadCategories: vi.fn().mockResolvedValue(undefined),
  };
  const request = vi.fn(async (path: string, body?: unknown) => {
    if (path.startsWith('/api/audit/records'))
      return Response.json({
        rows: [],
        matching: 0,
        nextCursor: null,
        observedAt: '2026-11-01T13:12:00.000Z',
      });
    if (options.api) return options.api(path, body);
    return Response.json({}, { status: 404 });
  });
  const session = signal({
    identity: {
      id: 'synthetic-user-detail',
      grants: [] as string[],
      assetCoverage: (
        options.coverage ?? (options.canWrite ? ['users:write'] : [])
      ).map((action) => ({ action, coverage: 'scoped' as const })),
    },
    expiresAt: '2026-11-20T12:00:00.000Z',
    csrfToken: 'a'.repeat(64),
  });
  const interruptedPrincipalId = signal<string | null>(null);
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: UsersStore, useValue: store },
      ...(options.flow
        ? [{ provide: UserAttributeEditFlow, useValue: options.flow }]
        : []),
      {
        provide: AuthStore,
        useValue: {
          session,
          interruptedPrincipalId,
          interrupted: signal(false),
          metadata: signal({ phase: 3 }),
          can: vi.fn((action: string) => {
            if (action === 'audit:read') return options.audit ?? false;
            if (action === 'users:write')
              return (
                options.grants?.includes('users:write') ??
                options.canWrite ??
                false
              );
            return false;
          }),
          request,
        },
      },
    ],
  });
  const router = TestBed.inject(Router);
  const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
  const mounted = await mountPage(detail?.userId ?? 'missing-user');
  return {
    store,
    navigate,
    request,
    session,
    interruptedPrincipalId,
    ...mounted,
  };
}

describe('the user details page', () => {
  // A retained confirmation lives in the tab. One test never reads another test's record.
  beforeEach(() => sessionStorage.clear());

  it('shows the Account facts of the approved screen', async () => {
    const { element, fact } = await setup({});
    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      'Amara Okafor',
    );
    expect(element.querySelector('.subtitle')?.textContent?.trim()).toBe(
      'User details · /Students/High School',
    );
    expect(fact('Primary email')).toBe('amara.okafor@example.org');
    expect(fact('Status')).toBe('Active');
    expect(fact('2-step verification')).toBe('Enrolled');
    // The page shows the sign-in moment without a year, as the approved screen does.
    expect(fact('Last sign-in')).toMatch(
      /^[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M$/,
    );
    expect(fact('Created')).toBe('Aug 14, 2023');
  });

  it('starts focus at the heading of the page that replaced the skeleton (UI-09)', async () => {
    const { element } = await setup({});
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(element.querySelector('h1')),
    );
  });

  it('shows the Organization facts and Not set for an empty value', async () => {
    const { fact } = await setup({});
    expect(fact('Organization unit')).toBe('/Students/High School');
    expect(fact('Department')).toBe('Not set');
    expect(fact('Title')).toBe('Not set');
  });

  it('shows each category of the Custom attributes card', async () => {
    const { element } = await setup({});
    expect(
      [...element.querySelectorAll('.attr-section h3')].map((heading) =>
        heading.textContent?.trim(),
      ),
    ).toEqual(['Student information', 'Staff information', 'Device program']);
    const boxes = [...element.querySelectorAll('.annotation')].map((box) => [
      box.querySelector('dt')?.textContent?.trim(),
      box.querySelector('dd')?.textContent?.replace(/\s+/g, ' ').trim(),
    ]);
    expect(boxes).toEqual([
      ['Student ID', '204518'],
      ['Programs', 'GiftedBand'],
      ['Take-home approved', 'Yes'],
    ]);
    // A multi-valued attribute shows static chips (UM notes composition 1).
    expect(
      [...element.querySelectorAll('.annotation')]
        .find(
          (box) => box.querySelector('dt')?.textContent?.trim() === 'Programs',
        )
        ?.querySelectorAll('.value-chips li').length,
    ).toBe(2);
  });

  it('shows No values set for a category without a value', async () => {
    const { element } = await setup({});
    const staff = [...element.querySelectorAll('.attr-section')].find(
      (section) =>
        section.querySelector('h3')?.textContent?.trim() ===
        'Staff information',
    );
    expect(staff?.querySelector('.empty')?.textContent?.trim()).toBe(
      'No values set',
    );
    expect(staff?.querySelectorAll('.annotation').length).toBe(0);
  });

  it('shows a removed user with its removal time (A section 11)', async () => {
    const { element } = await setup({
      detail: user({ removedAt: '2026-11-01T13:12:00.000Z' }),
    });
    // A removed user keeps its record, names the moment, and shows the read age.
    expect(element.textContent).toContain('Google no longer returns this user');
    expect(element.textContent).toMatch(/since .+\d{1,2}:\d{2}\s[AP]M/);
    expect(element.textContent).toContain('Read from Google');
  });

  it('reads the next user of the filtered order', async () => {
    const { store, navigate, button } = await setup({
      position: { index: 0, userId: '110000000000000000001', scrollTop: 0 },
      matching: 3,
      next: nextRow,
    });
    button('Next user')!.click();
    await vi.waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(store.neighbor).toHaveBeenCalledWith(1);
    // Next user moves the cursor. The return anchor stays on the opening row (R3).
    expect(store.cursor()).toEqual({
      index: 1,
      userId: '110000000000000000002',
    });
    expect(store.position()).toEqual({
      index: 0,
      userId: '110000000000000000001',
      scrollTop: 0,
    });
    expect(navigate).toHaveBeenCalledWith(['/users', '110000000000000000002']);
  });

  it('drops a neighbor answer that lands after the page ended (R2)', async () => {
    const neighbor = held<UserRow | null>();
    const { navigate, button, fixture } = await setup({
      matching: 3,
      neighbor: () => neighbor.promise,
    });
    button('Next user')!.click();
    // Back to users, browser Back, or a shell link ends the page while the query runs.
    fixture.destroy();
    neighbor.release(nextRow);
    await Promise.resolve();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('drops the answer of an earlier Next user request (R2)', async () => {
    const first = held<UserRow | null>();
    const second = held<UserRow | null>();
    let calls = 0;
    const { navigate, button } = await setup({
      matching: 3,
      neighbor: () => {
        calls++;
        return calls === 1 ? first.promise : second.promise;
      },
    });
    button('Next user')!.click();
    button('Next user')!.click();
    first.release(nextRow);
    await Promise.resolve();
    // The first request belongs to a navigation that a later request replaced.
    expect(navigate).not.toHaveBeenCalled();
    second.release({
      ...nextRow,
      userId: '110000000000000000003',
      fullName: 'Ania Reyes',
    });
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
    expect(navigate).toHaveBeenCalledWith(['/users', '110000000000000000003']);
  });

  it('disables Next user on the last row of the order', async () => {
    const { button } = await setup({
      position: { index: 2, userId: '110000000000000000001', scrollTop: 0 },
      matching: 3,
    });
    expect(button('Next user')!.disabled).toBe(true);
  });

  it('disables Next user after a direct link', async () => {
    const { button } = await setup({ position: null, matching: 3 });
    expect(button('Next user')!.disabled).toBe(true);
  });

  it('offers Back to users beside Next user', async () => {
    const { element } = await setup({});
    const link = element.querySelector<HTMLAnchorElement>('a[href="/users"]');
    expect(link?.textContent?.trim()).toBe('Back to users');
  });

  it('shows User not found when the directory holds no such user', async () => {
    const { element } = await setup({ detail: null });
    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      'User not found',
    );
    expect(element.querySelector('a[href="/users"]')).not.toBeNull();
  });

  it('shows the offline card with the cached record kept out of reach', async () => {
    const { element } = await setup({
      detail: null,
      read: { kind: 'offline' },
    });
    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      'Cannot reach Campus Commander',
    );
  });

  it('names a failed details read with a Retry that reads again (R5)', async () => {
    const { element, store, fixture } = await setup({
      detail: null,
      read: { kind: 'failed' },
    });
    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      'User details are unavailable',
    );
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(
      'Campus Commander could not read this user from the directory.',
    );
    // The failed read is not shown as a missing user and holds no busy state.
    expect(element.textContent).not.toContain('User not found');
    expect(element.querySelector('.detail')?.getAttribute('aria-busy')).toBe(
      'false',
    );
    const retry = [...element.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.trim() === 'Retry',
    );
    retry?.click();
    await vi.waitFor(() => expect(store.user).toHaveBeenCalledTimes(2));
    fixture.detectChanges();
  });

  it('names denied access without a Retry that cannot help (R5)', async () => {
    const { element } = await setup({
      detail: null,
      read: { kind: 'denied' },
    });
    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      'You cannot read this user',
    );
    expect(element.textContent).toContain(
      'You do not have permission to read users for this customer.',
    );
    expect(
      [...element.querySelectorAll('button')].some(
        (candidate) => candidate.textContent?.trim() === 'Retry',
      ),
    ).toBe(false);
  });

  it('keeps a missing user for a missing-record answer alone (R5)', async () => {
    const { element } = await setup({ read: { kind: 'missing' } });
    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      'User not found',
    );
  });

  it('names the Google scope and the raw keys without the category read', async () => {
    const { element } = await setup({
      categories: null,
      categoriesError:
        'Custom attribute columns are unavailable. Add https://www.googleapis.com/auth/admin.directory.userschema.readonly to the delegation client in the Google Admin Console.',
      categoriesRecovery: true,
    });
    expect(element.textContent).toContain(
      'admin.directory.userschema.readonly',
    );
    expect(
      [...element.querySelectorAll('.attr-section h3')].map((heading) =>
        heading.textContent?.trim(),
      ),
    ).toEqual(['Student', 'Device']);
    expect(
      element.querySelector('a[href="/google-connection"]'),
    ).not.toBeNull();
  });

  it('asks for the Google connection when the customer holds none', async () => {
    const { element } = await setup({ sync: null });
    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      'Connect Google Workspace',
    );
    expect(
      element.querySelector('a[href="/google-connection"]'),
    ).not.toBeNull();
  });

  it('shows the status failure with a Retry', async () => {
    const { element, store } = await setup({
      statusError: 'User directory status is unavailable.',
    });
    expect(element.textContent).toContain('User directory status');
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(
      'User directory status is unavailable.',
    );
    [...element.querySelectorAll('button')]
      .find((candidate) => candidate.textContent?.trim() === 'Retry')
      ?.click();
    await vi.waitFor(() => expect(store.loadSync).toHaveBeenCalled());
  });

  it('shows no Edit button without users:write', async () => {
    const { button } = await setup({});
    expect(button('Edit')).toBeUndefined();
  });

  it('shows Edit with coverage of users:write and no grant (S2-F2)', async () => {
    const { button } = await setup({
      coverage: ['users:write'],
      grants: [],
    });
    expect(button('Edit')).toBeDefined();
  });

  it('hides Edit without coverage of users:write with its grant (S2-F2)', async () => {
    const { button } = await setup({
      coverage: [],
      grants: ['users:write'],
    });
    expect(button('Edit')).toBeUndefined();
  });

  it('returns focus to the Edit button when the form closes (UI-09)', async () => {
    const { fixture, button } = await setup({ canWrite: true });
    button('Edit')?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(
      fixture.nativeElement.querySelector('.attribute-form'),
    ).not.toBeNull();
    button('Cancel')?.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(document.activeElement?.textContent?.trim()).toBe('Edit');
    });
  });

  it('shows the saved line with the job link after one change (composition 13)', async () => {
    const oneChange = {
      prepare: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          previewId: '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a910',
          source: 'edit-list',
          changes: null,
          attributeChanges: 1,
          selected: 1,
          eligible: 1,
          unchanged: 0,
          conflicts: 0,
          excluded: 0,
          oldestObservedAt: '2026-11-01T13:12:00.000Z',
          stale: false,
          preparedAt: '2026-11-01T13:12:00.000Z',
          expiresAt: '2026-11-01T13:22:00.000Z',
          manifestDigest: 'a'.repeat(64),
        },
      }),
      readTargets: vi.fn(),
      confirm: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          jobId: '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1',
          displayId: 'UAT-015',
          status: 'accepted',
          userCount: 1,
          changeCount: 1,
        },
      }),
      waitForJob: vi.fn().mockResolvedValue({
        ok: true,
        value: { displayId: 'UAT-015', status: 'completed' },
      }),
    };
    const { fixture, element, button, store } = await setup({
      canWrite: true,
      categories: writableCategories,
      flow: oneChange,
    });
    button('Edit')?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const input = element.querySelector<HTMLInputElement>(
      '[data-attribute="attr:Student.grade_level"] input',
    );
    if (!input) throw new Error('No grade level field');
    input.value = '11';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    button('Save changes')?.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('Grade level saved to Google');
    });
    expect(element.textContent).toContain('Job');
    expect(
      element.querySelector('a[href="/jobs/UAT-015"]')?.textContent?.trim(),
    ).toBe('UAT-015');
    expect(oneChange.confirm).toHaveBeenCalledTimes(1);
    // The card reads the user again after the job settles.
    expect(store.user).toHaveBeenCalledTimes(2);
  });

  it('closes the open form when the route moves to the next user (R1-A)', async () => {
    const { fixture, element, store, button } = await setup({ canWrite: true });
    button('Edit')?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const building = element.querySelector<HTMLInputElement>(
      '[data-attribute="attr:Staff.building"] input',
    );
    if (!building) throw new Error('No Building field');
    building.value = 'Room 230';
    building.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    // The next record belongs to Ania. Her card must not inherit the open draft.
    const next = user({
      userId: '110000000000000000002',
      primaryEmail: 'ania.reyes@example.org',
      givenName: 'Ania',
      familyName: 'Reyes',
      fullName: 'Ania Reyes',
      customSchemas: { Student: {}, Device: {} },
    });
    store.user.mockResolvedValue({ kind: 'user', user: next });
    fixture.componentRef.setInput('userId', next.userId);
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('Ania Reyes');
    });
    expect(element.querySelector('.attribute-form')).toBeNull();
    expect(
      element.querySelector<HTMLInputElement>(
        '[data-attribute="attr:Staff.building"] input',
      ),
    ).toBeNull();
    expect(button('Edit')).toBeDefined();
  });

  it('keeps a pending save with its own user across Next user (R1-A)', async () => {
    const pending = held<{
      ok: true;
      value: {
        jobId: string;
        displayId: string;
        status: string;
        userCount: number;
        changeCount: number;
      };
    }>();
    const card = {
      prepare: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          previewId: '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a910',
          source: 'edit-list',
          changes: null,
          attributeChanges: 1,
          selected: 1,
          eligible: 1,
          unchanged: 0,
          conflicts: 0,
          excluded: 0,
          oldestObservedAt: '2026-11-01T13:12:00.000Z',
          stale: false,
          preparedAt: '2026-11-01T13:12:00.000Z',
          expiresAt: '2026-11-01T13:22:00.000Z',
          manifestDigest: 'a'.repeat(64),
        },
      }),
      readTargets: vi.fn(),
      confirm: vi.fn(() => pending.promise),
      waitForJob: vi.fn().mockResolvedValue({
        ok: true,
        value: { displayId: 'UAT-015', status: 'completed' },
      }),
    };
    const { fixture, element, store, button } = await setup({
      canWrite: true,
      flow: card,
    });
    button('Edit')?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const studentId = element.querySelector<HTMLInputElement>(
      '[data-attribute="attr:Student.student_id"] input',
    );
    if (!studentId) throw new Error('No Student ID field');
    studentId.value = '204519';
    studentId.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    button('Save changes')?.click();
    await vi.waitFor(() => expect(card.confirm).toHaveBeenCalled());
    const next = user({
      userId: '110000000000000000002',
      primaryEmail: 'ania.reyes@example.org',
      fullName: 'Ania Reyes',
      customSchemas: { Student: {}, Device: {} },
    });
    store.user.mockResolvedValue({ kind: 'user', user: next });
    fixture.componentRef.setInput('userId', next.userId);
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('Ania Reyes');
    });
    // The answer of the first save lands after the route moved. It changes nothing here.
    pending.release({
      ok: true,
      value: {
        jobId: '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1',
        displayId: 'UAT-015',
        status: 'accepted',
        userCount: 1,
        changeCount: 1,
      },
    });
    await vi.waitFor(() => expect(card.waitForJob).not.toHaveBeenCalled());
    expect(element.textContent).not.toContain('saved to Google');
    expect(element.querySelector('.attribute-form')).toBeNull();
    expect(store.user).toHaveBeenCalledTimes(2);
  });

  it('keeps a saved result off the next user card (R1-A)', async () => {
    const card = {
      prepare: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          previewId: '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a910',
          source: 'edit-list',
          changes: null,
          attributeChanges: 1,
          selected: 1,
          eligible: 1,
          unchanged: 0,
          conflicts: 0,
          excluded: 0,
          oldestObservedAt: '2026-11-01T13:12:00.000Z',
          stale: false,
          preparedAt: '2026-11-01T13:12:00.000Z',
          expiresAt: '2026-11-01T13:22:00.000Z',
          manifestDigest: 'a'.repeat(64),
        },
      }),
      readTargets: vi.fn(),
      confirm: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          jobId: '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1',
          displayId: 'UAT-015',
          status: 'accepted',
          userCount: 1,
          changeCount: 1,
        },
      }),
      waitForJob: vi.fn().mockResolvedValue({
        ok: true,
        value: { displayId: 'UAT-015', status: 'completed' },
      }),
    };
    const { fixture, element, store, button } = await setup({
      canWrite: true,
      flow: card,
    });
    button('Edit')?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const studentId = element.querySelector<HTMLInputElement>(
      '[data-attribute="attr:Student.student_id"] input',
    );
    if (!studentId) throw new Error('No Student ID field');
    studentId.value = '204519';
    studentId.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    button('Save changes')?.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('Student ID saved to Google');
    });
    const next = user({
      userId: '110000000000000000002',
      primaryEmail: 'ania.reyes@example.org',
      fullName: 'Ania Reyes',
      customSchemas: { Student: {}, Device: {} },
    });
    store.user.mockResolvedValue({ kind: 'user', user: next });
    fixture.componentRef.setInput('userId', next.userId);
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('Ania Reyes');
    });
    expect(element.querySelector('.saved-line')).toBeNull();
    expect(element.textContent).not.toContain('saved to Google');
  });

  it('keeps the heading and the save target aligned during a held next-user read (R2-A)', async () => {
    const heldRead = held<UserRead>();
    const card = {
      prepare: vi.fn().mockResolvedValue({ ok: true, value: cardPreview }),
      readTargets: vi.fn(),
      confirm: vi.fn().mockResolvedValue(cardReceipt),
      waitForJob: vi.fn().mockResolvedValue({
        ok: true,
        value: { displayId: 'UAT-015', status: 'completed' },
      }),
    };
    const { store, fixture, element, button } = await setup({
      canWrite: true,
      flow: card,
    });
    // The route moves to Ania while her record read stays open. Amara stays on screen.
    store.user.mockImplementation(() => heldRead.promise);
    const next = user({
      userId: '110000000000000000002',
      primaryEmail: 'ania.reyes@example.org',
      givenName: 'Ania',
      familyName: 'Reyes',
      fullName: 'Ania Reyes',
      customSchemas: { Student: {}, Device: {} },
    });
    fixture.componentRef.setInput('userId', next.userId);
    fixture.detectChanges();
    await vi.waitFor(() => expect(store.user).toHaveBeenCalledTimes(2));
    expect(element.querySelector('h1')?.textContent?.trim()).toBe(
      'Amara Okafor',
    );
    // The retained card offers no form, because its record is not the route's user.
    expect(button('Edit')).toBeUndefined();
    expect(element.querySelector('.attribute-form')).toBeNull();

    heldRead.release({ kind: 'user', user: next });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('Ania Reyes');
    });
    button('Edit')?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const studentId = element.querySelector<HTMLInputElement>(
      '[data-attribute="attr:Student.student_id"] input',
    );
    if (!studentId) throw new Error('No Student ID field');
    studentId.value = '204519';
    studentId.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    button('Save changes')?.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('Student ID saved to Google');
    });
    // The visible identity and the outgoing user ID agree.
    expect(element.querySelector('h1')?.textContent?.trim()).toBe('Ania Reyes');
    expect(card.prepare).toHaveBeenCalledWith([
      {
        userId: next.userId,
        attribute: 'attr:Student.student_id',
        mode: 'set',
        values: ['204519'],
        baselineValue: null,
      },
    ]);
  });

  it('refreshes the card when an accepted job settles after the polling cap (R2-C)', async () => {
    const card = {
      prepare: vi.fn().mockResolvedValue({ ok: true, value: cardPreview }),
      readTargets: vi.fn(),
      confirm: vi.fn().mockResolvedValue(cardReceipt),
      // The editor reached its 600-read budget without a terminal answer.
      waitForJob: vi.fn().mockResolvedValue({
        ok: false,
        message: 'The job is still running.',
      }),
      readJob: vi.fn().mockResolvedValue({
        ok: true,
        value: { displayId: 'UAT-015', status: 'completed' },
      }),
    };
    const { store, fixture, element, button } = await setup({
      canWrite: true,
      categories: writableCategories,
      flow: card,
    });
    // The settlement read answers the value that the job wrote.
    store.user.mockResolvedValue({
      kind: 'user',
      user: user({
        customSchemas: {
          Student: {
            student_id: '204518',
            grade_level: '11',
            graduation_year: '2029',
            homeroom: '214',
            programs: [{ value: 'Gifted' }, { value: 'Band' }],
          },
          Device: { take_home: true },
        },
      }),
    });
    button('Edit')?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const grade = element.querySelector<HTMLInputElement>(
      '[data-attribute="attr:Student.grade_level"] input',
    );
    if (!grade) throw new Error('No Grade level field');
    grade.value = '11';
    grade.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    button('Save changes')?.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('Grade level saved to Google');
    });
    // The continuation observed the same receipt after the cap and refreshed the card.
    expect(card.waitForJob).toHaveBeenCalledWith(
      'UAT-015',
      600,
      1000,
      expect.any(Function),
    );
    expect(card.readJob).toHaveBeenCalledWith('UAT-015');
    expect(store.user).toHaveBeenCalledTimes(2);
    const annotation = [...element.querySelectorAll('.annotation')].find(
      (box) => box.querySelector('dt')?.textContent?.trim() === 'Grade level',
    );
    expect(annotation?.querySelector('dd')?.textContent?.trim()).toBe('11');
  });

  it('releases the accepted receipt only after its job settles after the cap (R4-A)', async () => {
    const settlement = held<{
      ok: true;
      value: { displayId: string; status: string };
    }>();
    const card = {
      prepare: vi.fn().mockResolvedValue({ ok: true, value: cardPreview }),
      readTargets: vi.fn(),
      confirm: vi.fn().mockResolvedValue(cardReceipt),
      // The editor reached its 600-read budget without a terminal answer.
      waitForJob: vi.fn().mockResolvedValue({
        ok: false,
        message: 'The job is still running.',
      }),
      // The card's own continuation reads the receipt until the job answers.
      readJob: vi.fn(() => settlement.promise),
    };
    const { store, fixture, element, button } = await setup({
      canWrite: true,
      categories: writableCategories,
      flow: card,
    });
    store.user.mockResolvedValue({
      kind: 'user',
      user: user({
        customSchemas: {
          Student: {
            student_id: '204518',
            grade_level: '11',
            graduation_year: '2029',
            homeroom: '214',
            programs: [{ value: 'Gifted' }, { value: 'Band' }],
          },
          Device: { take_home: true },
        },
      }),
    });
    button('Edit')?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const grade = element.querySelector<HTMLInputElement>(
      '[data-attribute="attr:Student.grade_level"] input',
    );
    if (!grade) throw new Error('No Grade level field');
    grade.value = '11';
    grade.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    button('Save changes')?.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('The job is still running.');
    });
    // The cap handed observation over, and the receipt stays under recovery.
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    expect(confirmations.pending(user().userId)).toMatchObject({
      phase: 'accepted',
      displayId: 'UAT-015',
    });
    expect(card.readJob).toHaveBeenCalledWith('UAT-015');

    settlement.release({
      ok: true,
      value: { displayId: 'UAT-015', status: 'completed' },
    });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('Grade level saved to Google');
    });
    // Only the settled job released the receipt, and the card shows the new value.
    expect(confirmations.pending(user().userId)).toBeNull();
    expect(card.prepare).toHaveBeenCalledTimes(1);
    expect(store.user).toHaveBeenCalledTimes(2);
    const annotation = [...element.querySelectorAll('.annotation')].find(
      (box) => box.querySelector('dt')?.textContent?.trim() === 'Grade level',
    );
    expect(annotation?.querySelector('dd')?.textContent?.trim()).toBe('11');
  });

  it('recovers the accepted receipt on the next page after the cap (R4-A)', async () => {
    const card = {
      prepare: vi.fn().mockResolvedValue({ ok: true, value: cardPreview }),
      readTargets: vi.fn(),
      confirm: vi.fn().mockResolvedValue(cardReceipt),
      // The editor reaches its cap, and the next form observes the same job to its end.
      waitForJob: vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          message: 'The job is still running.',
        })
        .mockResolvedValue({
          ok: true,
          value: { displayId: 'UAT-015', status: 'completed' },
        }),
      // The departed card's continuation never answers.
      readJob: vi.fn(() => new Promise(() => undefined)),
    };
    const first = await setup({
      canWrite: true,
      categories: writableCategories,
      flow: card,
    });
    first.button('Edit')?.click();
    first.fixture.detectChanges();
    await first.fixture.whenStable();
    const grade = first.element.querySelector<HTMLInputElement>(
      '[data-attribute="attr:Student.grade_level"] input',
    );
    if (!grade) throw new Error('No Grade level field');
    grade.value = '11';
    grade.dispatchEvent(new Event('input'));
    first.fixture.detectChanges();
    first.button('Save changes')?.click();
    await vi.waitFor(() => {
      first.fixture.detectChanges();
      expect(first.element.textContent).toContain('The job is still running.');
    });
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    expect(confirmations.pending(user().userId)).toMatchObject({
      phase: 'accepted',
      displayId: 'UAT-015',
    });

    // The person leaves the details page before the job has any provider effect.
    first.fixture.destroy();
    first.store.user.mockResolvedValue({
      kind: 'user',
      user: user({
        customSchemas: {
          Student: {
            student_id: '204518',
            grade_level: '11',
            graduation_year: '2029',
            homeroom: '214',
            programs: [{ value: 'Gifted' }, { value: 'Band' }],
          },
          Device: { take_home: true },
        },
      }),
    });
    const second = await mountPage(user().userId);
    second.button('Edit')?.click();
    second.fixture.detectChanges();
    await second.fixture.whenStable();
    // The reopened form recovers the receipt instead of preparing a second preview.
    expect(second.element.querySelector('.attribute-form')).toBeNull();
    await vi.waitFor(() => {
      second.fixture.detectChanges();
      expect(second.element.textContent).toContain(
        'Grade level saved to Google',
      );
    });
    expect(card.prepare).toHaveBeenCalledTimes(1);
    expect(card.confirm).toHaveBeenCalledTimes(1);
    expect(card.waitForJob).toHaveBeenCalledTimes(2);
    expect(confirmations.pending(user().userId)).toBeNull();
    const annotation = [...second.element.querySelectorAll('.annotation')].find(
      (box) => box.querySelector('dt')?.textContent?.trim() === 'Grade level',
    );
    expect(annotation?.querySelector('dd')?.textContent?.trim()).toBe('11');
  });

  it('recovers an accepted receipt after a closed form and refreshes the card (R3-B)', async () => {
    const card = {
      prepare: vi.fn().mockResolvedValue({ ok: true, value: cardPreview }),
      readTargets: vi.fn(),
      confirm: vi.fn().mockResolvedValue(cardReceipt),
      waitForJob: vi.fn().mockResolvedValue({
        ok: true,
        value: { displayId: 'UAT-015', status: 'completed' },
      }),
      readJob: vi.fn(),
    };
    const { store, fixture, element, button } = await setup({
      canWrite: true,
      categories: writableCategories,
      flow: card,
    });
    // The editor that accepted this receipt died before its job settled (R3-B).
    const confirmations = TestBed.inject(UserAttributeConfirmationStore);
    const submittedBy = confirmations.begin(user().userId, cardPreview, [
      'Grade level',
    ]);
    confirmations.accept(
      submittedBy,
      user().userId,
      cardPreview,
      ['Grade level'],
      'UAT-015',
    );
    store.user.mockResolvedValue({
      kind: 'user',
      user: user({
        customSchemas: {
          Student: {
            student_id: '204518',
            grade_level: '11',
            graduation_year: '2029',
            homeroom: '214',
            programs: [{ value: 'Gifted' }, { value: 'Band' }],
          },
          Device: { take_home: true },
        },
      }),
    });
    button('Edit')?.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('Grade level saved to Google');
    });
    // The recovery observed the same receipt, then refreshed the matching card.
    expect(card.waitForJob).toHaveBeenCalledWith(
      'UAT-015',
      600,
      1000,
      expect.any(Function),
    );
    expect(card.prepare).not.toHaveBeenCalled();
    expect(store.user).toHaveBeenCalledTimes(2);
    const annotation = [...element.querySelectorAll('.annotation')].find(
      (box) => box.querySelector('dt')?.textContent?.trim() === 'Grade level',
    );
    expect(annotation?.querySelector('dd')?.textContent?.trim()).toBe('11');
  });

  it('names a job that needs review without claiming a failure (R1-F)', async () => {
    const card = {
      prepare: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          previewId: '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a910',
          source: 'edit-list',
          changes: null,
          attributeChanges: 1,
          selected: 1,
          eligible: 1,
          unchanged: 0,
          conflicts: 0,
          excluded: 0,
          oldestObservedAt: '2026-11-01T13:12:00.000Z',
          stale: false,
          preparedAt: '2026-11-01T13:12:00.000Z',
          expiresAt: '2026-11-01T13:22:00.000Z',
          manifestDigest: 'a'.repeat(64),
        },
      }),
      readTargets: vi.fn(),
      confirm: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          jobId: '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1',
          displayId: 'UAT-015',
          status: 'accepted',
          userCount: 1,
          changeCount: 1,
        },
      }),
      waitForJob: vi.fn().mockResolvedValue({
        ok: true,
        value: { displayId: 'UAT-015', status: 'needs-review' },
      }),
    };
    const { fixture, element, button } = await setup({
      canWrite: true,
      flow: card,
    });
    button('Edit')?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const studentId = element.querySelector<HTMLInputElement>(
      '[data-attribute="attr:Student.student_id"] input',
    );
    if (!studentId) throw new Error('No Student ID field');
    studentId.value = '204519';
    studentId.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    button('Save changes')?.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('The job needs review.');
    });
    // The unknown result keeps its job link and does not claim that Google saved nothing.
    expect(element.textContent).not.toContain('The values did not save.');
    expect(
      element.querySelector('a[href="/jobs/UAT-015"]')?.textContent?.trim(),
    ).toBe('UAT-015');
    expect(
      element.querySelector('.saved-line')?.classList.contains('is-warning'),
    ).toBe(true);
  });
});

describe('the read age', () => {
  it('counts minutes, hours, and days', () => {
    const now = Date.parse('2026-11-01T13:12:00.000Z');
    expect(readAge('2026-11-01T13:11:40.000Z', now)).toBe('just now');
    expect(readAge('2026-11-01T12:52:00.000Z', now)).toBe('20 min ago');
    expect(readAge('2026-11-01T11:12:00.000Z', now)).toBe('2 h ago');
    expect(readAge('2026-10-30T13:12:00.000Z', now)).toBe('2 d ago');
  });
});

it('G1: hides the Job history section on the user page without audit:read and sends no Audit request', async () => {
  const { element, request } = await setup({});
  expect(element.querySelector('app-entity-job-history')).toBeNull();
  expect(element.textContent).not.toContain('Job history');
  expect(
    request.mock.calls.some(([path]) =>
      String(path).startsWith('/api/audit/records'),
    ),
  ).toBe(false);
});

it('shows the Job history section on the user page for an audit:read holder and reads the user entity type', async () => {
  const { element, fixture, request } = await setup({ audit: true });
  expect(element.querySelector('app-entity-job-history')).not.toBeNull();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.textContent).toContain('Job history');
    expect(element.textContent).toContain('No jobs yet');
    expect(element.textContent).toContain(
      'This list shows Campus Commander jobs only. Other changes to this user are not listed.',
    );
  });
  const path = request.mock.calls
    .map(([candidate]) => String(candidate))
    .find((candidate) => candidate.startsWith('/api/audit/records'));
  expect(path).toBeDefined();
  const url = new URL(path!, 'http://example.test');
  expect(url.searchParams.get('source')).toBe('jobs');
  expect(url.searchParams.get('entityType')).toBe('user');
  expect(url.searchParams.get('entityId')).toBe('110000000000000000001');
});

/** A small fake of the account action routes of the API for the page tests. */
class AccountApi {
  readonly entries: Record<string, UserAccountActionEntry[]> = {};
  readonly afterConfirm: Record<string, UserAccountActionEntry[]> = {};
  readonly onceActions: Record<string, (() => Response | Promise<Response>)[]> =
    {};
  readonly heldActions: Record<string, Promise<void>> = {};
  heldConfirm: Promise<void> | undefined;
  heldJob: Promise<void> | undefined;
  /** Result reads of a job that hold or fail on purpose. */
  readonly onceRows: (() => Response | Promise<Response>)[] = [];
  heldRows: Promise<void> | undefined;
  /** The rows call number from which the held answer waits (1 is the first). */
  holdRowsFrom = 0;
  /** Display IDs answered to the next confirms, then the fixed display ID. */
  readonly displayQueue: string[] = [];
  /** Per-job answers that differ from the action of the preview. */
  readonly jobOverrides: Record<
    string,
    {
      action?: string;
      status?: JobStatus;
      outcome?: JobAccountOutcome;
      hold?: Promise<void>;
      newValue?: UserAccountValue;
      rowUserId?: string | null;
      rowName?: string | null;
    }
  > = {};
  readonly onceConfirm: (() => Response | Promise<Response>)[] = [];
  readonly actionsCalls: string[] = [];
  readonly resetPosts: { path: string; body: unknown }[] = [];
  readonly resetReads: string[] = [];
  resetHandler:
    | ((
        method: 'POST' | 'GET',
        path: string,
        body?: unknown,
      ) => Response | Promise<Response>)
    | undefined;
  readonly prepareCalls: { path: string; body: unknown }[] = [];
  readonly confirmCalls: { path: string; body: unknown }[] = [];
  readonly jobCalls: string[] = [];
  readonly rowsCalls: string[] = [];
  readonly faults: unknown[] = [];
  action: AccountBulkActionValue = 'suspend';
  destination: string | null = null;
  targetUserId = '110000000000000000001';
  /** A controlled row that names another user, to prove the page never credits it. */
  rowUserId: string | null = null;
  rowName: string | null = null;
  previews = 0;
  outcomes: JobAccountOutcome[] = ['succeeded'];
  status: JobStatus = 'completed';
  readonly displayId = 'UAC-002';
  readonly jobId = '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1';
  private readonly jobs: Record<
    string,
    {
      action: AccountBulkActionValue;
      destination: string | null;
      outcome: JobAccountOutcome;
      status: JobStatus;
    }
  > = {};

  readonly request = async (path: string, body?: unknown) => {
    const url = new URL(path, 'https://campus.example.org');
    const pathname = url.pathname;
    const actions = /^\/api\/users\/([^/]+)\/account-actions$/.exec(pathname);
    if (actions) {
      const userId = decodeURIComponent(actions[1]);
      this.actionsCalls.push(userId);
      await this.heldActions[userId];
      const once = this.onceActions[userId]?.shift();
      if (once) return once();
      return Response.json({ actions: this.entries[userId] ?? [] });
    }
    if (pathname === '/api/users/account-org-units') {
      return Response.json({
        state: 'granted',
        scope:
          'https://www.googleapis.com/auth/admin.directory.orgunit.readonly',
        failure: null,
        orgUnits: [
          {
            orgUnitId: 'ou-students',
            name: 'Students',
            orgUnitPath: '/Students',
            parentOrgUnitId: null,
            writable: true,
          },
          {
            orgUnitId: 'ou-students-middle',
            name: 'Middle School',
            orgUnitPath: '/Students/Middle School',
            parentOrgUnitId: 'ou-students',
            writable: true,
          },
        ],
        observedAt: new Date(Date.now() - 60_000).toISOString(),
        stale: false,
        refreshJobId: null,
      });
    }
    if (pathname === '/api/users/account-previews') {
      this.prepareCalls.push({ path: pathname, body });
      try {
        const request = userAccountPreviewRequestSchema.parse(body);
        this.action = request.action as AccountBulkActionValue;
        this.destination = request.destination;
        if ('userId' in request) this.targetUserId = request.userId;
        this.previews += 1;
        return Response.json(this.preview());
      } catch (fault) {
        this.faults.push(fault);
        throw fault;
      }
    }
    if (pathname.endsWith('/confirm')) {
      this.confirmCalls.push({ path: pathname, body });
      await this.heldConfirm;
      const next = this.onceConfirm.shift();
      if (next) return next();
      try {
        userAccountPreviewConfirmRequestSchema.parse(body);
        if (this.afterConfirm[this.targetUserId])
          this.entries[this.targetUserId] =
            this.afterConfirm[this.targetUserId];
        const displayId = this.displayQueue.shift() ?? this.displayId;
        this.jobs[displayId] = {
          action: this.action,
          destination:
            this.action === 'move-org-unit' ? this.destination : null,
          outcome: this.outcomes[0]!,
          status: this.status,
        };
        return Response.json(
          userAccountJobReceiptSchema.parse({
            jobId: this.jobId,
            displayId,
          }),
        );
      } catch (fault) {
        this.faults.push(fault);
        throw fault;
      }
    }
    if (/^\/api\/jobs\/[^/]+\/account-rows$/.test(pathname)) {
      this.rowsCalls.push(pathname);
      const displayId = decodeURIComponent(pathname.split('/')[3] ?? '');
      const next = this.onceRows.shift();
      if (next) return next();
      if (this.heldRows && this.rowsCalls.length >= this.holdRowsFrom)
        await this.heldRows;
      return Response.json(this.rows(displayId));
    }
    if (pathname === '/api/users/password-resets') {
      this.resetPosts.push({ path: pathname, body });
      if (this.resetHandler) return this.resetHandler('POST', pathname, body);
      return Response.json({ outcome: 'done', reason: null, refusal: null });
    }
    if (/^\/api\/users\/password-resets\/[^/]+$/.test(pathname)) {
      this.resetReads.push(pathname);
      if (this.resetHandler) return this.resetHandler('GET', pathname);
      return Response.json({ outcome: 'running', reason: null, refusal: null });
    }
    if (/^\/api\/jobs\/[^/]+$/.test(pathname)) {
      this.jobCalls.push(pathname);
      const displayId = decodeURIComponent(pathname.split('/')[3] ?? '');
      const over = this.jobOverrides[displayId];
      await (over?.hold ?? this.heldJob);
      try {
        return Response.json(this.job(displayId));
      } catch (fault) {
        this.faults.push(fault);
        throw fault;
      }
    }
    return Response.json({}, { status: 404 });
  };

  private preview(): UserAccountPreview {
    return userAccountPreviewSchema.parse({
      previewId: `2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a9${String(this.previews).padStart(2, '0')}`,
      source: 'one-user',
      action: this.action,
      destination: this.action === 'move-org-unit' ? this.destination : null,
      preparedAt: '2026-11-01T13:12:00.000Z',
      expiresAt: '2026-11-01T13:22:00.000Z',
      digest: 'a'.repeat(64),
      selected: 1,
      proposed: 1,
      excluded: 0,
      outside: 0,
      googleAdministrators: 0,
    });
  }

  private job(displayId: string): JobDetail {
    const createdAt = '2026-11-01T13:11:00.000Z';
    const finishedAt = '2026-11-01T13:12:00.000Z';
    const meta = this.jobs[displayId] ?? {
      action: this.action,
      destination: this.action === 'move-org-unit' ? this.destination : null,
      outcome: this.outcomes[0] ?? ('succeeded' as const),
      status: this.status,
    };
    const over = this.jobOverrides[displayId];
    const outcome = over?.outcome ?? meta.outcome;
    const action = over?.action ?? jobActionOf(meta.action);
    const status = over?.status ?? meta.status;
    return jobDetailSchema.parse({
      jobId: this.jobId,
      displayId,
      revision: 2,
      action,
      status,
      entityType: 'user',
      scope: { kind: 'devices', deviceCount: 1 },
      requestedBy: {
        id: '4f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
        displayName: 'Lee Tran',
      },
      confirmedBy: {
        id: '4f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
        displayName: 'Lee Tran',
      },
      createdAt,
      startedAt: createdAt,
      finishedAt,
      progress: {
        total: 1,
        succeeded: outcome === 'succeeded' ? 1 : 0,
        failed: ['failed', 'unknown', 'cancelled'].includes(outcome) ? 1 : 0,
        unknown: 0,
        skipped: outcome === 'skipped' ? 1 : 0,
        expired: 0,
        cancelled: 0,
        pending: 0,
      },
      phase: null,
      exportSummary: null,
      importSummary: null,
      failure: null,
      cancelRequest: null,
      previewDisplayId: null,
      changes: null,
      commandType: null,
      statusAction: null,
      deprovisionReason: null,
      targetOrgUnitPaths: null,
      canCancel: false,
      correlationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      latestActivity: {
        at: finishedAt,
        failed: {
          count: outcome === 'failed' ? 1 : 0,
          operations: [],
        },
        unknown: { count: 0, operations: [] },
      },
      exportFile: null,
      importSource: null,
      plan: null,
      importDisplayId: null,
      planJobs: null,
      executionCounts: null,
    });
  }

  private rows(displayId: string) {
    const meta = this.jobs[displayId] ?? {
      action: this.action,
      destination: this.action === 'move-org-unit' ? this.destination : null,
      outcome: this.outcomes[0] ?? ('succeeded' as const),
      status: this.status,
    };
    const over = this.jobOverrides[displayId];
    const action = meta.action;
    const outcome = over?.outcome ?? meta.outcome;
    const currentValue =
      action === 'suspend'
        ? false
        : action === 'reactivate'
          ? true
          : action === 'move-org-unit'
            ? '/Students/High School'
            : null;
    const planned =
      action === 'suspend'
        ? true
        : action === 'reactivate'
          ? false
          : action === 'move-org-unit'
            ? (meta.destination ?? '/Students/Middle School')
            : null;
    const newValue = over?.newValue !== undefined ? over.newValue : planned;
    const rowUserId =
      over?.rowUserId !== undefined
        ? over.rowUserId
        : (this.rowUserId ?? this.targetUserId);
    const rowName =
      over?.rowName !== undefined
        ? over.rowName
        : (this.rowName ?? 'Amara Okafor');
    return jobAccountRowsPageSchema.parse({
      rows: [
        {
          operation: 1,
          userId: rowUserId,
          userName: rowName,
          primaryEmail: 'amara.okafor@example.org',
          currentValue,
          newValue,
          outcome,
          failureText:
            outcome === 'succeeded'
              ? null
              : outcome === 'unknown'
                ? userAccountFailureText('network-failure')
                : outcome === 'failed'
                  ? userAccountFailureText('request-failed')
                  : userAccountFailureText('interrupted'),
        },
      ],
      totals: {
        all: 1,
        succeeded: outcome === 'succeeded' ? 1 : 0,
        failed: outcome === 'failed' ? 1 : 0,
        unknown: outcome === 'unknown' ? 1 : 0,
        skipped: outcome === 'skipped' ? 1 : 0,
        cancelled: outcome === 'cancelled' ? 1 : 0,
        pending: 0,
      },
      nextCursor: null,
    });
  }
}

type AccountBulkActionValue =
  | 'suspend'
  | 'reactivate'
  | 'move-org-unit'
  | 'sign-out'
  | 'require-password-change';

function jobActionOf(action: AccountBulkActionValue): string {
  return action === 'suspend'
    ? 'suspend-users'
    : action === 'reactivate'
      ? 'reactivate-users'
      : action === 'move-org-unit'
        ? 'move-users'
        : action === 'sign-out'
          ? 'sign-out-users'
          : 'require-password-change';
}

const pageUser = (extra: Partial<UserDetail> = {}) => user(extra);
const nextPageUser = pageUser({
  userId: '110000000000000000002',
  primaryEmail: 'ania.reyes@example.org',
  givenName: 'Ania',
  familyName: 'Reyes',
  fullName: 'Ania Reyes',
});

const cleanText = (element: Element | null | undefined): string => {
  if (!element) return '';
  const parts: string[] = [];
  const walk = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  while (walk.nextNode())
    if (!walk.currentNode.parentElement?.closest('.material-symbols-outlined'))
      parts.push(walk.currentNode.textContent ?? '');
  return parts.join(' ').replace(/\s+/g, ' ').trim();
};

const menuItems = () => [
  ...document.querySelectorAll<HTMLButtonElement>(
    '.mat-mdc-menu-panel [mat-menu-item]',
  ),
];

async function openPageMenu(
  fixture: { detectChanges(): void; whenStable(): Promise<unknown> },
  element: HTMLElement,
) {
  const trigger = element.querySelector<HTMLButtonElement>(
    '.actions-menu button',
  );
  if (!trigger) throw new Error('No Actions button');
  trigger.click();
  fixture.detectChanges();
  await fixture.whenStable();
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(menuItems().length).toBeGreaterThan(0);
  });
  return menuItems();
}

async function pickMenu(
  fixture: { detectChanges(): void; whenStable(): Promise<unknown> },
  element: HTMLElement,
  label: string,
) {
  const items = await openPageMenu(fixture, element);
  const item = items.find((candidate) =>
    cleanText(candidate.querySelector('.refresh-menu-label')).startsWith(label),
  );
  if (!item) throw new Error(`No menu entry ${label}`);
  item.click();
  fixture.detectChanges();
  await fixture.whenStable();
}

function dialogControl(
  element: HTMLElement,
  name: string,
): HTMLButtonElement | undefined {
  return [
    ...element.querySelectorAll<HTMLButtonElement>(
      'app-user-account-user-dialog button, app-user-account-user-dialog a',
    ),
  ].find(
    (candidate) =>
      (candidate.getAttribute('aria-label') ?? cleanText(candidate)) === name,
  );
}

async function waitDialog(
  fixture: { detectChanges(): void },
  element: HTMLElement,
) {
  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(
      element.querySelector('app-user-account-user-dialog'),
    ).not.toBeNull();
  });
}

function accountActionLabels() {
  return [
    { action: 'suspend', refusal: null },
    { action: 'move-org-unit', refusal: null },
    { action: 'sign-out', refusal: null },
    { action: 'require-password-change', refusal: null },
    { action: 'reset-password', refusal: null },
  ] satisfies UserAccountActionEntry[];
}

describe('the Account actions menu and card (S4-F3)', () => {
  beforeEach(() => sessionStorage.clear());
  afterEach(() => sessionStorage.clear());

  it('shows the entries in the order of the answer, with Reset password last', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    const { fixture, element, store } = await setup({ api: api.request });
    expect(store.user).toHaveBeenCalled();
    expect(api.actionsCalls).toEqual(['110000000000000000001']);
    const items = await openPageMenu(fixture, element);
    expect(items).toHaveLength(5);
    expect(
      items.map((item) =>
        item.querySelector('.refresh-menu-label')?.textContent?.trim(),
      ),
    ).toEqual([
      'Suspend',
      'Move to OU',
      'Sign out',
      'Require password change',
      'Reset password',
    ]);
    expect(
      items[3].querySelector('.refresh-menu-support')?.textContent?.trim(),
    ).toBe('Keeps the password until the next sign-in');
    expect(
      items[4].querySelector('.refresh-menu-support')?.textContent?.trim(),
    ).toBe('Replaces the password now');
    for (const item of items) expect(item.disabled).toBe(false);
  });

  it('shows no Reset password entry when the answer does not hold it', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels().filter(
      (entry) => entry.action !== 'reset-password',
    );
    const { fixture, element } = await setup({ api: api.request });
    const items = await openPageMenu(fixture, element);
    expect(items).toHaveLength(4);
    expect(
      items.map((item) =>
        item.querySelector('.refresh-menu-label')?.textContent?.trim(),
      ),
    ).toEqual(['Suspend', 'Move to OU', 'Sign out', 'Require password change']);
  });

  it('shows Reactivate for a suspended user from the answer alone', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = [
      { action: 'reactivate', refusal: null },
      { action: 'reset-password', refusal: null },
    ];
    const { fixture, element } = await setup({
      detail: user({ suspended: true, suspensionReason: 'ADMIN' }),
      api: api.request,
    });
    const items = await openPageMenu(fixture, element);
    expect(items).toHaveLength(2);
    expect(
      items.map((item) =>
        item.querySelector('.refresh-menu-label')?.textContent?.trim(),
      ),
    ).toEqual(['Reactivate', 'Reset password']);
    expect(
      items[1].querySelector('.refresh-menu-support')?.textContent?.trim(),
    ).toBe('Replaces the password now');
    for (const item of items) expect(item.disabled).toBe(false);
  });

  it('renders an unavailable connection account entry disabled with its reason, from the answer alone', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = [
      { action: 'suspend', refusal: 'connection-account' },
      { action: 'move-org-unit', refusal: 'connection-account' },
      { action: 'sign-out', refusal: 'connection-account' },
      { action: 'require-password-change', refusal: 'connection-account' },
      { action: 'reset-password', refusal: 'connection-account' },
    ];
    const { fixture, element } = await setup({ api: api.request });
    const items = await openPageMenu(fixture, element);
    expect(items).toHaveLength(5);
    for (const item of items) {
      expect(item.disabled).toBe(true);
      expect(
        item.querySelector('.refresh-menu-support')?.textContent?.trim(),
      ).toBe('Used for the Google connection');
    }
  });

  it.each([
    ['google-administrator', 'Not available for Google administrators'],
    ['campus-commander-account', 'Only for full platform administrators'],
  ] as const)(
    'renders the Reset password entry disabled with the %s reason',
    async (refusal, reason) => {
      const api = new AccountApi();
      api.entries['110000000000000000001'] = accountActionLabels().map(
        (entry) =>
          entry.action === 'reset-password'
            ? { action: 'reset-password' as const, refusal }
            : entry,
      );
      const { fixture, element } = await setup({ api: api.request });
      const items = await openPageMenu(fixture, element);
      expect(items).toHaveLength(5);
      expect(items[4].disabled).toBe(true);
      expect(
        items[4].querySelector('.refresh-menu-label')?.textContent?.trim(),
      ).toBe('Reset password');
      expect(
        items[4].querySelector('.refresh-menu-support')?.textContent?.trim(),
      ).toBe(reason);
      for (const item of items.slice(0, 4)) expect(item.disabled).toBe(false);
    },
  );

  it('holds no permission or protection rule of its own', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    const { fixture, element } = await setup({
      detail: user({ isAdmin: true, isDelegatedAdmin: true }),
      api: api.request,
    });
    const items = await openPageMenu(fixture, element);
    expect(items).toHaveLength(5);
    for (const item of items) expect(item.disabled).toBe(false);
  });

  it.each([
    ['an empty list', [], 200],
    ['403', null, 403],
    ['404', null, 404],
  ] as const)('shows no button for %s', async (_, entries, status) => {
    const api = new AccountApi();
    if (entries) api.entries['110000000000000000001'] = [...entries];
    else
      api.onceActions['110000000000000000001'] = [
        () => Response.json({ reason: 'forbidden' }, { status }),
      ];
    const { fixture, element } = await setup({ api: api.request });
    await vi.waitFor(() => expect(api.actionsCalls).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();
    expect(element.querySelector('.actions-menu')).toBeNull();
    expect(element.querySelector('.actions-status')).toBeNull();
  });

  it('shows the drafted text and Retry for another failure, and Retry reads again', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    api.onceActions['110000000000000000001'] = [
      () => Response.json({ reason: 'users-unavailable' }, { status: 503 }),
    ];
    const { fixture, element } = await setup({ api: api.request });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('.actions-status')?.textContent).toContain(
        'The account actions did not load.',
      );
    });
    expect(element.querySelector('.actions-menu')).toBeNull();
    const retry = element.querySelector<HTMLButtonElement>(
      '.actions-status button',
    );
    expect(retry?.textContent?.trim()).toBe('Retry');
    retry!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('.actions-menu')).not.toBeNull();
    });
    expect(api.actionsCalls).toHaveLength(2);
  });

  it('reads the list with each read of the record, the answer of an earlier user changes nothing', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    api.entries['110000000000000000002'] = [
      { action: 'sign-out', refusal: null },
    ];
    let release: () => void = () => undefined;
    api.heldActions['110000000000000000001'] = new Promise(
      (resolve) => (release = resolve),
    );
    const { fixture, element, store } = await setup({ api: api.request });
    // The route moves to Ania while the answer for Amara stays open.
    store.user.mockResolvedValue({ kind: 'user', user: nextPageUser });
    fixture.componentRef.setInput('userId', nextPageUser.userId);
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('Ania Reyes');
    });
    await vi.waitFor(() =>
      expect(api.actionsCalls).toContain('110000000000000000002'),
    );
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('.actions-menu')).not.toBeNull();
    });
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();
    const items = await openPageMenu(fixture, element);
    expect(
      items.map((item) =>
        item.querySelector('.refresh-menu-label')?.textContent?.trim(),
      ),
    ).toEqual(['Sign out']);
  });

  it('shows the Admin role row and never the raw suspension reason (UX-7)', async () => {
    const { fixture, element, fact } = await setup({
      detail: user({
        suspended: true,
        suspensionReason: 'ADMIN',
        isAdmin: true,
      }),
    });
    expect(fact('Status')).toBe('Suspended');
    expect(fact('Suspension reason')).toBe('Suspended by an administrator');
    expect(fact('Admin role')).toBe('Super admin');
    expect(element.textContent).not.toContain('ADMIN');
    const labels = [...element.querySelectorAll('.facts-list dt')].map((dt) =>
      dt.textContent?.trim(),
    );
    expect(labels.indexOf('Admin role')).toBe(
      labels.indexOf('Suspension reason') + 1,
    );
    expect(labels.indexOf('Suspension reason')).toBe(
      labels.indexOf('Status') + 1,
    );
    fixture.detectChanges();
  });

  it('shows Delegated admin and no Admin role row otherwise', async () => {
    const delegated = await setup({
      detail: user({ isDelegatedAdmin: true }),
    });
    expect(delegated.fact('Admin role')).toBe('Delegated admin');
    TestBed.resetTestingModule();
    const plain = await setup({});
    expect(plain.fact('Admin role')).toBeUndefined();
  });

  it.each([
    ['USER_REQUEST', 'Suspended by Google'],
    ['something-else', 'Suspended by Google'],
  ])('shows %s as %s and never the raw value', async (reason, expected) => {
    const { element, fact } = await setup({
      detail: user({ suspended: true, suspensionReason: reason }),
    });
    expect(fact('Suspension reason')).toBe(expected);
    expect(element.textContent).not.toContain(reason);
  });

  it.each([null, '', '   '])(
    'shows no suspension reason row for %o',
    async (reason) => {
      const { fact } = await setup({
        detail: user({ suspended: true, suspensionReason: reason }),
      });
      expect(fact('Suspension reason')).toBeUndefined();
    },
  );

  it('opens the Suspend dialog for the user on screen, and Cancel returns focus to Actions', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    const { fixture, element } = await setup({ api: api.request });
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    const dialog = element.querySelector('app-user-account-user-dialog')!;
    expect(cleanText(dialog.querySelector('h2'))).toBe('Suspend user');
    expect(cleanText(dialog.querySelector('#account-sub'))).toBe(
      'Amara Okafor · amara.okafor@example.org',
    );
    dialogControl(element, 'Cancel')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        element.querySelector('.actions-menu button'),
      ),
    );
  });

  it('closes the dialog on a route change, during a confirm too, and the late answer changes nothing on the next user', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    api.entries['110000000000000000002'] = [
      { action: 'sign-out', refusal: null },
    ];
    let release: () => void = () => undefined;
    api.heldConfirm = new Promise((resolve) => (release = resolve));
    const { fixture, element, store } = await setup({ api: api.request });
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    dialogControl(element, 'Suspend user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => expect(api.confirmCalls).toHaveLength(1));

    store.user.mockResolvedValue({ kind: 'user', user: nextPageUser });
    fixture.componentRef.setInput('userId', nextPageUser.userId);
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('Ania Reyes');
    });
    expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    const beforeRelease = api.jobCalls.length;
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    fixture.detectChanges();
    expect(api.jobCalls).toHaveLength(beforeRelease);
    expect(element.querySelector('.account .saved-line')).toBeNull();
    expect(element.textContent).not.toContain('Status saved to Google');
    expect(element.textContent).not.toContain('Job UAC-002');
  });

  it('closes the dialog when another person takes the tab over during a confirm, and the former person finds the unclear confirm', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    let release: () => void = () => undefined;
    api.heldConfirm = new Promise((resolve) => (release = resolve));
    api.onceConfirm.push(() =>
      Response.json({ reason: 'orchestration-unavailable' }, { status: 503 }),
    );
    const { fixture, element, session } = await setup({ api: api.request });
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    dialogControl(element, 'Suspend user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => expect(api.confirmCalls).toHaveLength(1));

    session.set({
      identity: { id: 'kim-ode', grants: [], assetCoverage: [] },
      expiresAt: '2026-11-20T12:00:00.000Z',
      csrfToken: 'a'.repeat(64),
    });
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    release();
    const storedKey = `${ACCOUNT_CONFIRMATION_PREFIX}synthetic-user-detail.user.${encodeURIComponent('110000000000000000001')}`;
    await vi.waitFor(() =>
      expect(sessionStorage.getItem(storedKey)).not.toBeNull(),
    );
    fixture.detectChanges();
    expect(element.querySelector('.account .saved-line')).toBeNull();
    expect(element.textContent).not.toContain('Status saved to Google');

    session.set({
      identity: { id: 'synthetic-user-detail', grants: [], assetCoverage: [] },
      expiresAt: '2026-11-20T12:00:00.000Z',
      csrfToken: 'a'.repeat(64),
    });
    fixture.detectChanges();
    await vi.waitFor(() =>
      expect(
        TestBed.inject(UserAccountConfirmationStore).pendingFor(
          '110000000000000000001',
        )?.phase,
      ).toBe('unclear'),
    );
    await vi.waitFor(() =>
      expect(element.querySelector('.actions-menu')).not.toBeNull(),
    );
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        cleanText(
          element.querySelector('app-user-account-user-dialog .action-note'),
        ),
      ).toBe(
        'Campus Commander did not confirm the job. The job may have started. Retry the confirmation to keep the same preview.',
      );
    });
    dialogControl(element, 'Retry')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('app-user-account-user-dialog .result-step'),
      ).not.toBeNull();
    });
    expect(api.prepareCalls).toHaveLength(1);
    expect(api.confirmCalls).toHaveLength(2);
    expect(api.confirmCalls[1].path).toBe(api.confirmCalls[0].path);
    expect(api.confirmCalls[1].body).toEqual(api.confirmCalls[0].body);
  });

  it('closes the dialog and stops the job reads when another person takes the tab during the job', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    let release: () => void = () => undefined;
    api.heldJob = new Promise((resolve) => (release = resolve));
    const { fixture, element, session } = await setup({ api: api.request });
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    dialogControl(element, 'Suspend user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('app-user-account-user-dialog mat-progress-bar'),
      ).not.toBeNull();
    });
    dialogControl(element, 'Close')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    await vi.waitFor(() =>
      expect(
        element.querySelector('.account .saved-line')?.textContent,
      ).toContain('The job is still running.'),
    );
    await vi.waitFor(() =>
      expect(api.jobCalls.length).toBeGreaterThanOrEqual(1),
    );
    const reads = api.jobCalls.length;
    session.set({
      identity: { id: 'kim-ode', grants: [], assetCoverage: [] },
      expiresAt: '2026-11-20T12:00:00.000Z',
      csrfToken: 'a'.repeat(64),
    });
    fixture.detectChanges();
    release();
    await new Promise((resolve) => setTimeout(resolve, 40));
    fixture.detectChanges();
    expect(api.jobCalls.length).toBeLessThanOrEqual(reads);
    expect(api.rowsCalls).toEqual([]);
    expect(element.querySelector('.account .saved-line')).toBeNull();
    expect(element.textContent).not.toContain('The job is still running.');
  });

  it.each([
    {
      outcome: 'succeeded',
      status: 'completed',
      line: 'Amara Okafor is suspended.',
      note: null,
      saved: 'Status saved to Google',
      tone: null,
      after: 'Suspended',
    },
    {
      outcome: 'failed',
      status: 'completed',
      line: 'Amara Okafor was not changed.',
      note: 'Google refused the change.',
      saved: 'The change did not save.',
      tone: 'is-error',
      after: 'Active',
    },
    {
      outcome: 'skipped',
      status: 'completed',
      line: 'Amara Okafor was not changed.',
      note: 'The job stopped before it wrote this user.',
      saved: 'The change did not save.',
      tone: 'is-error',
      after: 'Active',
    },
    {
      outcome: 'cancelled',
      status: 'completed',
      line: 'Amara Okafor was not changed.',
      note: 'The job stopped before it wrote this user.',
      saved: 'The change did not save.',
      tone: 'is-error',
      after: 'Active',
    },
    {
      outcome: 'unknown',
      status: 'needs-review',
      line: 'The result is not confirmed.',
      note: 'The network failed before Google answered.',
      saved: 'The job needs review.',
      tone: 'is-warning',
      after: 'Active',
    },
  ] as {
    outcome: JobAccountOutcome;
    status: JobStatus;
    line: string;
    note: string | null;
    saved: string;
    tone: 'is-error' | 'is-warning' | null;
    after: string;
  }[])(
    'shows the $outcome result, reads the record again, and shows the saved line of the right user',
    async (item) => {
      const api = new AccountApi();
      api.entries['110000000000000000001'] = [
        { action: 'suspend', refusal: null },
      ];
      api.afterConfirm['110000000000000000001'] = [
        { action: 'reactivate', refusal: null },
      ];
      api.outcomes = [item.outcome];
      api.status = item.status;
      const { fixture, element, store, fact } = await setup({
        api: api.request,
      });
      expect(api.actionsCalls).toEqual(['110000000000000000001']);
      const after = user({
        suspended: item.outcome === 'succeeded',
        suspensionReason: item.outcome === 'succeeded' ? 'ADMIN' : null,
      });
      store.user.mockResolvedValue({ kind: 'user', user: after });
      await pickMenu(fixture, element, 'Suspend');
      await waitDialog(fixture, element);
      dialogControl(element, 'Suspend user')!.click();
      fixture.detectChanges();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(
          element.querySelector('app-user-account-user-dialog .result-step'),
        ).not.toBeNull();
      });
      expect(
        cleanText(
          element.querySelector('app-user-account-user-dialog .result-line'),
        ),
      ).toBe(item.line);
      expect(
        cleanText(
          element.querySelector('app-user-account-user-dialog .result-note'),
        ),
      ).toBe(item.note ?? '');
      const block = element.querySelector(
        'app-user-account-user-dialog .result-block',
      )!;
      expect(block.classList.contains('is-error')).toBe(
        item.tone === 'is-error',
      );
      expect(block.classList.contains('is-warning')).toBe(
        item.tone === 'is-warning',
      );
      expect(api.rowsCalls).toHaveLength(1);
      expect(store.user).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(
          cleanText(element.querySelector('.account .saved-line')),
        ).toContain(`${item.saved} · Job UAC-002`);
      });
      expect(fact('Status')).toBe(item.after);
      const savedLine = element.querySelector('.account .saved-line')!;
      expect(savedLine.querySelector('a')?.getAttribute('href')).toBe(
        '/jobs/UAC-002',
      );
      if (item.tone) expect(savedLine.classList.contains(item.tone)).toBe(true);
      expect(api.actionsCalls).toHaveLength(2);

      dialogControl(element, 'Done')!.click();
      fixture.detectChanges();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(
          element.querySelector('app-user-account-user-dialog'),
        ).toBeNull();
      });
      await vi.waitFor(() => expect(api.actionsCalls).toHaveLength(3));
      expect(element.querySelector('.account .saved-line')).not.toBeNull();
    },
  );

  it('shows the new value only after Google confirmed it, and reads the record again', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = [
      { action: 'suspend', refusal: null },
    ];
    let release: () => void = () => undefined;
    api.heldJob = new Promise((resolve) => (release = resolve));
    const { fixture, element, store, fact } = await setup({
      api: api.request,
    });
    store.user.mockResolvedValue({
      kind: 'user',
      user: user({ suspended: true, suspensionReason: 'ADMIN' }),
    });
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    dialogControl(element, 'Suspend user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('app-user-account-user-dialog mat-progress-bar'),
      ).not.toBeNull();
    });
    expect(fact('Status')).toBe('Active');
    expect(element.querySelector('.account .saved-line')).toBeNull();
    expect(store.user).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('app-user-account-user-dialog .result-step'),
      ).not.toBeNull();
    });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fact('Status')).toBe('Suspended');
    });
    expect(fact('Suspension reason')).toBe('Suspended by an administrator');
    expect(store.user).toHaveBeenCalledTimes(2);
    expect(
      element.querySelector('.account .saved-line')?.textContent,
    ).toContain('Status saved to Google');
  });

  it('follows the job after Close and then shows its outcome on the card', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = [
      { action: 'suspend', refusal: null },
    ];
    api.afterConfirm['110000000000000000001'] = [
      { action: 'reactivate', refusal: null },
    ];
    let release: () => void = () => undefined;
    api.heldJob = new Promise((resolve) => (release = resolve));
    const { fixture, element, store, fact } = await setup({
      api: api.request,
    });
    store.user.mockResolvedValue({
      kind: 'user',
      user: user({ suspended: true, suspensionReason: 'ADMIN' }),
    });
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    dialogControl(element, 'Suspend user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('app-user-account-user-dialog mat-progress-bar'),
      ).not.toBeNull();
    });
    dialogControl(element, 'Close')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        cleanText(element.querySelector('.account .saved-line')),
      ).toContain('The job is still running. · Job UAC-002');
    });
    expect(fact('Status')).toBe('Active');
    release();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        cleanText(element.querySelector('.account .saved-line')),
      ).toContain('Status saved to Google · Job UAC-002');
    });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fact('Status')).toBe('Suspended');
    });
    expect(api.rowsCalls).toHaveLength(1);
    expect(store.user).toHaveBeenCalledTimes(2);
  });

  it('clears the saved line with the next action and with a route change', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = [
      { action: 'suspend', refusal: null },
    ];
    api.afterConfirm['110000000000000000001'] = [
      { action: 'reactivate', refusal: null },
    ];
    api.entries['110000000000000000002'] = [
      { action: 'sign-out', refusal: null },
    ];
    const { fixture, element, store } = await setup({ api: api.request });
    store.user.mockResolvedValue({
      kind: 'user',
      user: user({ suspended: true, suspensionReason: 'ADMIN' }),
    });
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    dialogControl(element, 'Suspend user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('app-user-account-user-dialog .result-step'),
      ).not.toBeNull();
    });
    await vi.waitFor(() =>
      expect(element.querySelector('.account .saved-line')).not.toBeNull(),
    );
    dialogControl(element, 'Done')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    await vi.waitFor(() => expect(api.actionsCalls).toHaveLength(3));
    expect(element.querySelector('.account .saved-line')).not.toBeNull();

    await pickMenu(fixture, element, 'Reactivate');
    await waitDialog(fixture, element);
    expect(element.querySelector('.account .saved-line')).toBeNull();
    dialogControl(element, 'Cancel')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    expect(element.querySelector('.account .saved-line')).toBeNull();

    // A result again, then a route change removes the line of the former user.
    await vi.waitFor(() => expect(api.actionsCalls).toHaveLength(4));
    await pickMenu(fixture, element, 'Reactivate');
    await waitDialog(fixture, element);
    dialogControl(element, 'Reactivate user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('app-user-account-user-dialog .result-step'),
      ).not.toBeNull();
    });
    await vi.waitFor(() =>
      expect(element.querySelector('.account .saved-line')).not.toBeNull(),
    );
    dialogControl(element, 'Done')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    expect(element.querySelector('.account .saved-line')).not.toBeNull();
    store.user.mockResolvedValue({ kind: 'user', user: nextPageUser });
    fixture.componentRef.setInput('userId', nextPageUser.userId);
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('Ania Reyes');
    });
    expect(element.querySelector('.account .saved-line')).toBeNull();
  });

  it('never treats the row of another user as the saved result after the dialog closes', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = [
      { action: 'suspend', refusal: null },
    ];
    api.rowUserId = '110000000000000000099';
    api.rowName = 'Other Person';
    let release: () => void = () => undefined;
    api.heldJob = new Promise((resolve) => (release = resolve));
    const { fixture, element, fact } = await setup({ api: api.request });
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    dialogControl(element, 'Suspend user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('app-user-account-user-dialog mat-progress-bar'),
      ).not.toBeNull();
    });
    dialogControl(element, 'Close')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    release();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        cleanText(element.querySelector('.account .saved-line')),
      ).toContain('The job needs review.');
    });
    expect(element.textContent).not.toContain('Other Person');
    expect(
      cleanText(element.querySelector('.account .saved-line')),
    ).not.toContain('Status saved to Google');
    expect(fact('Status')).toBe('Active');
  });

  it('ignores an older record answer that lands after a newer one', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = [
      { action: 'suspend', refusal: null },
    ];
    api.afterConfirm['110000000000000000001'] = [
      { action: 'reactivate', refusal: null },
    ];
    const { fixture, element, store, fact } = await setup({
      api: api.request,
    });
    let releaseOlder: () => void = () => undefined;
    let detailCall = 0;
    store.user.mockImplementation(async () => {
      detailCall += 1;
      if (detailCall === 1)
        return new Promise((resolve) => {
          releaseOlder = () =>
            resolve({
              kind: 'user',
              user: user({ suspended: true, suspensionReason: 'ADMIN' }),
            });
        });
      return { kind: 'user', user: user({ suspended: false }) };
    });

    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    dialogControl(element, 'Suspend user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('app-user-account-user-dialog .result-step'),
      ).not.toBeNull();
    });
    await vi.waitFor(() => expect(api.actionsCalls).toHaveLength(2));
    dialogControl(element, 'Done')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    await vi.waitFor(() => expect(api.actionsCalls).toHaveLength(3));
    expect(fact('Status')).toBe('Active');

    await pickMenu(fixture, element, 'Reactivate');
    await waitDialog(fixture, element);
    dialogControl(element, 'Reactivate user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('app-user-account-user-dialog .result-step'),
      ).not.toBeNull();
    });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(detailCall).toBe(2);
    });
    expect(fact('Status')).toBe('Active');

    releaseOlder();
    await new Promise((resolve) => setTimeout(resolve, 20));
    fixture.detectChanges();
    expect(fact('Status')).toBe('Active');
    expect(
      element.querySelector('section.account')?.textContent ?? '',
    ).not.toContain('Suspension reason');
  });

  it('closes the dialog when the record read fails after a result, and Retry never rearms the action', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = [
      { action: 'suspend', refusal: null },
    ];
    const { fixture, element, store, fact } = await setup({
      api: api.request,
    });
    store.user.mockResolvedValueOnce({ kind: 'failed' });
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    dialogControl(element, 'Suspend user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.textContent).toContain('User details are unavailable');
    });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    expect(element.querySelector('section.account')).toBeNull();

    store.user.mockResolvedValue({
      kind: 'user',
      user: user({ suspended: true, suspensionReason: 'ADMIN' }),
    });
    [...element.querySelectorAll('button')]
      .find((candidate) => cleanText(candidate) === 'Retry')!
      .click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fact('Status')).toBe('Suspended');
    });
    expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    expect(cleanText(element.querySelector('.account .saved-line'))).toContain(
      'Status saved to Google · Job UAC-002',
    );
    expect(api.prepareCalls).toHaveLength(1);
    expect(api.confirmCalls).toHaveLength(1);
  });

  it('never marks the card saved when the job action does not match, after Close', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = [
      { action: 'suspend', refusal: null },
    ];
    api.jobOverrides['UAC-002'] = { action: 'sign-out-users' };
    let release: () => void = () => undefined;
    api.heldJob = new Promise((resolve) => (release = resolve));
    const { fixture, element, fact } = await setup({ api: api.request });
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    dialogControl(element, 'Suspend user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('app-user-account-user-dialog mat-progress-bar'),
      ).not.toBeNull();
    });
    dialogControl(element, 'Close')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    release();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        cleanText(element.querySelector('.account .saved-line')),
      ).toContain('The job needs review. · Job UAC-002');
    });
    expect(element.textContent).not.toContain('Status saved to Google');
    expect(fact('Status')).toBe('Active');
    expect(api.rowsCalls).toEqual([]);
  });

  it('never marks a Move saved when the row names another organization unit', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = [
      { action: 'move-org-unit', refusal: null },
    ];
    api.jobOverrides['UAC-002'] = { newValue: '/Students' };
    let release: () => void = () => undefined;
    api.heldJob = new Promise((resolve) => (release = resolve));
    const { fixture, element, fact } = await setup({ api: api.request });
    await pickMenu(fixture, element, 'Move to OU');
    await waitDialog(fixture, element);
    const unit = await vi.waitFor(() => {
      fixture.detectChanges();
      const found = element.querySelector<HTMLElement>(
        '[role="treeitem"][data-ou-id="ou-students-middle"]',
      );
      expect(found).not.toBeNull();
      return found!;
    });
    unit.click();
    fixture.detectChanges();
    dialogControl(element, 'Move user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('app-user-account-user-dialog mat-progress-bar'),
      ).not.toBeNull();
    });
    expect(api.prepareCalls[0].body).toEqual({
      userId: '110000000000000000001',
      action: 'move-org-unit',
      destination: '/Students/Middle School',
    });
    dialogControl(element, 'Close')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    release();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        cleanText(element.querySelector('.account .saved-line')),
      ).toContain('The job needs review. · Job UAC-002');
    });
    expect(element.textContent).not.toContain(
      'Organization unit saved to Google',
    );
    expect(fact('Organization unit')).toBe('/Students/High School');
    expect(api.rowsCalls).toHaveLength(1);
  });

  it('names the running job when Close precedes the accepted receipt, then shows its outcome', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = [
      { action: 'suspend', refusal: null },
    ];
    api.afterConfirm['110000000000000000001'] = [
      { action: 'reactivate', refusal: null },
    ];
    let releaseConfirm: () => void = () => undefined;
    api.heldConfirm = new Promise((resolve) => (releaseConfirm = resolve));
    let releaseJob: () => void = () => undefined;
    api.heldJob = new Promise((resolve) => (releaseJob = resolve));
    const { fixture, element, store, fact } = await setup({
      api: api.request,
    });
    store.user.mockResolvedValue({
      kind: 'user',
      user: user({ suspended: true, suspensionReason: 'ADMIN' }),
    });
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    dialogControl(element, 'Suspend user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => expect(api.confirmCalls).toHaveLength(1));
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        cleanText(
          element.querySelector('app-user-account-user-dialog .step h3'),
        ),
      ).toBe('Creating the job…');
    });
    dialogControl(element, 'Close')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    releaseConfirm();
    await vi.waitFor(() => expect(api.jobCalls).toHaveLength(1));
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        cleanText(element.querySelector('.account .saved-line')),
      ).toContain('The job is still running. · Job UAC-002');
    });
    expect(
      element.querySelector('.account .saved-line a')?.getAttribute('href'),
    ).toBe('/jobs/UAC-002');
    expect(fact('Status')).toBe('Active');
    expect(api.jobCalls).toHaveLength(1);
    releaseJob();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        cleanText(element.querySelector('.account .saved-line')),
      ).toContain('Status saved to Google · Job UAC-002');
    });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fact('Status')).toBe('Suspended');
    });
    expect(api.jobCalls).toHaveLength(1);
    expect(api.rowsCalls).toHaveLength(1);
    expect(store.user).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      outcome: 'succeeded' as const,
      saved: 'Status saved to Google',
      after: 'Suspended' as const,
    },
    {
      outcome: 'failed' as const,
      saved: 'The change did not save.',
      after: 'Active' as const,
    },
    {
      outcome: 'unknown' as const,
      saved: 'The job needs review.',
      after: 'Active' as const,
    },
  ])(
    'keeps the real $outcome result when Close lands during a result Retry',
    async (item) => {
      const api = new AccountApi();
      api.entries['110000000000000000001'] = [
        { action: 'suspend', refusal: null },
      ];
      api.afterConfirm['110000000000000000001'] = [
        { action: 'reactivate', refusal: null },
      ];
      api.outcomes = [item.outcome];
      api.status = item.outcome === 'unknown' ? 'needs-review' : 'completed';
      api.onceRows.push(() =>
        Response.json({ reason: 'job-results-unavailable' }, { status: 503 }),
      );
      let releaseRows: () => void = () => undefined;
      api.heldRows = new Promise((resolve) => (releaseRows = resolve));
      api.holdRowsFrom = 2;
      const { fixture, element, store, fact } = await setup({
        api: api.request,
      });
      store.user.mockResolvedValue({
        kind: 'user',
        user: user(
          item.outcome === 'succeeded'
            ? { suspended: true, suspensionReason: 'ADMIN' }
            : {},
        ),
      });
      await pickMenu(fixture, element, 'Suspend');
      await waitDialog(fixture, element);
      dialogControl(element, 'Suspend user')!.click();
      fixture.detectChanges();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(
          cleanText(
            element.querySelector('app-user-account-user-dialog .action-note'),
          ),
        ).toBe('Campus Commander could not read the results. Retry.');
      });
      expect(api.rowsCalls).toHaveLength(1);
      dialogControl(element, 'Retry')!.click();
      fixture.detectChanges();
      await vi.waitFor(() => expect(api.rowsCalls).toHaveLength(2));
      dialogControl(element, 'Close')!.click();
      fixture.detectChanges();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(
          element.querySelector('app-user-account-user-dialog'),
        ).toBeNull();
      });
      releaseRows();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(
          cleanText(element.querySelector('.account .saved-line')),
        ).toContain(`${item.saved} · Job UAC-002`);
      });
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(fact('Status')).toBe(item.after);
      });
      expect(api.rowsCalls).toHaveLength(2);
      expect(api.jobCalls).toHaveLength(1);
      expect(store.user).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps a genuine unreadable result as needs review when Close lands before Retry', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = [
      { action: 'suspend', refusal: null },
    ];
    api.onceRows.push(() =>
      Response.json({ reason: 'job-results-unavailable' }, { status: 503 }),
    );
    const { fixture, element, fact } = await setup({ api: api.request });
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    dialogControl(element, 'Suspend user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        cleanText(
          element.querySelector('app-user-account-user-dialog .action-note'),
        ),
      ).toBe('Campus Commander could not read the results. Retry.');
    });
    dialogControl(element, 'Close')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        cleanText(element.querySelector('.account .saved-line')),
      ).toContain('The job needs review. · Job UAC-002');
    });
    expect(fact('Status')).toBe('Active');
    expect(api.rowsCalls).toHaveLength(1);
    expect(api.jobCalls).toHaveLength(1);
  });

  it.each([
    { open: false, retryBeforeFinish: false },
    { open: true, retryBeforeFinish: false },
    { open: true, retryBeforeFinish: true },
  ])(
    'keeps the newer result and never rearms Suspend after an older failed refresh (open=$open, retryBeforeFinish=$retryBeforeFinish)',
    async (variant) => {
      const api = new AccountApi();
      const userId = '110000000000000000001';
      api.entries[userId] = [
        { action: 'sign-out', refusal: null },
        { action: 'suspend', refusal: null },
      ];
      api.afterConfirm[userId] = api.entries[userId];
      api.displayQueue.push('UAC-002', 'UAC-003');
      let release002: () => void = () => undefined;
      let release003: () => void = () => undefined;
      api.jobOverrides['UAC-002'] = {
        hold: new Promise((resolve) => (release002 = resolve)),
        outcome: 'succeeded',
      };
      api.jobOverrides['UAC-003'] = {
        hold: new Promise((resolve) => (release003 = resolve)),
        outcome: 'succeeded',
      };
      const { fixture, element, store, fact } = await setup({
        api: api.request,
      });
      store.user.mockResolvedValue({ kind: 'failed' });

      await pickMenu(fixture, element, 'Sign out');
      await waitDialog(fixture, element);
      dialogControl(element, 'Sign out user')!.click();
      fixture.detectChanges();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(
          element.querySelector(
            'app-user-account-user-dialog mat-progress-bar',
          ),
        ).not.toBeNull();
      });
      await vi.waitFor(() =>
        expect(
          api.jobCalls.filter((path) => path === '/api/jobs/UAC-002'),
        ).toHaveLength(1),
      );
      dialogControl(element, 'Close')!.click();
      fixture.detectChanges();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(
          element.querySelector('app-user-account-user-dialog'),
        ).toBeNull();
      });
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(
          cleanText(element.querySelector('.account .saved-line')),
        ).toContain('The job is still running. · Job UAC-002');
      });

      await pickMenu(fixture, element, 'Suspend');
      await waitDialog(fixture, element);
      dialogControl(element, 'Suspend user')!.click();
      fixture.detectChanges();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(
          cleanText(
            element.querySelector('app-user-account-user-dialog #account-sub'),
          ),
        ).toContain('Job UAC-003 · Running');
      });
      await vi.waitFor(() =>
        expect(
          api.jobCalls.filter((path) => path === '/api/jobs/UAC-003'),
        ).toHaveLength(1),
      );
      if (!variant.open) {
        dialogControl(element, 'Close')!.click();
        fixture.detectChanges();
        await vi.waitFor(() => {
          fixture.detectChanges();
          expect(
            element.querySelector('app-user-account-user-dialog'),
          ).toBeNull();
        });
      }

      release002();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(element.textContent).toContain('User details are unavailable');
      });
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(
          element.querySelector('app-user-account-user-dialog'),
        ).toBeNull();
      });
      expect(
        api.jobCalls.filter((path) => path === '/api/jobs/UAC-002'),
      ).toHaveLength(1);
      expect(
        api.jobCalls.filter((path) => path === '/api/jobs/UAC-003'),
      ).toHaveLength(1);

      if (variant.retryBeforeFinish) {
        store.user.mockResolvedValue({
          kind: 'user',
          user: user({ suspended: false }),
        });
        [...element.querySelectorAll('button')]
          .find((candidate) => cleanText(candidate) === 'Retry')!
          .click();
        fixture.detectChanges();
        await vi.waitFor(() => {
          fixture.detectChanges();
          expect(
            cleanText(element.querySelector('.account .saved-line')),
          ).toContain('The job is still running. · Job UAC-003');
        });
        expect(
          element.querySelector('app-user-account-user-dialog'),
        ).toBeNull();
        expect(element.textContent).not.toContain('Suspend user');
        expect(fact('Status')).toBe('Active');

        store.user.mockResolvedValue({
          kind: 'user',
          user: user({ suspended: true, suspensionReason: 'ADMIN' }),
        });
        release003();
        await vi.waitFor(() => {
          fixture.detectChanges();
          expect(
            cleanText(element.querySelector('.account .saved-line')),
          ).toContain('Status saved to Google · Job UAC-003');
        });
        await vi.waitFor(() => {
          fixture.detectChanges();
          expect(fact('Status')).toBe('Suspended');
        });
      } else {
        release003();
        await vi.waitFor(() => expect(store.user).toHaveBeenCalledTimes(3));
        store.user.mockResolvedValue({
          kind: 'user',
          user: user({ suspended: true, suspensionReason: 'ADMIN' }),
        });
        [...element.querySelectorAll('button')]
          .find((candidate) => cleanText(candidate) === 'Retry')!
          .click();
        fixture.detectChanges();
        await vi.waitFor(() => {
          fixture.detectChanges();
          expect(
            cleanText(element.querySelector('.account .saved-line')),
          ).toContain('Status saved to Google · Job UAC-003');
        });
        await vi.waitFor(() => {
          fixture.detectChanges();
          expect(fact('Status')).toBe('Suspended');
        });
      }

      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
      expect(element.textContent).not.toContain('Suspend user');
      expect(api.prepareCalls).toHaveLength(2);
      expect(api.confirmCalls).toHaveLength(2);
      expect(
        api.jobCalls.filter((path) => path === '/api/jobs/UAC-002'),
      ).toHaveLength(1);
      expect(
        api.jobCalls.filter((path) => path === '/api/jobs/UAC-003'),
      ).toHaveLength(1);
      expect(api.rowsCalls).toHaveLength(2);
    },
  );

  it('keeps one job read after Close while another action opens and cancels', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = [
      { action: 'suspend', refusal: null },
      { action: 'sign-out', refusal: null },
    ];
    let release: () => void = () => undefined;
    api.heldJob = new Promise((resolve) => (release = resolve));
    const { fixture, element, store, fact } = await setup({
      api: api.request,
    });
    store.user.mockResolvedValue({
      kind: 'user',
      user: user({ suspended: true, suspensionReason: 'ADMIN' }),
    });
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    dialogControl(element, 'Suspend user')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        element.querySelector('app-user-account-user-dialog mat-progress-bar'),
      ).not.toBeNull();
    });
    expect(api.jobCalls).toHaveLength(1);
    dialogControl(element, 'Close')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        cleanText(element.querySelector('.account .saved-line')),
      ).toContain('The job is still running.');
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(api.jobCalls).toHaveLength(1);

    await pickMenu(fixture, element, 'Sign out');
    await waitDialog(fixture, element);
    dialogControl(element, 'Cancel')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    });
    expect(api.jobCalls).toHaveLength(1);
    release();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fact('Status')).toBe('Suspended');
    });
    expect(api.jobCalls).toHaveLength(1);
    expect(api.rowsCalls).toHaveLength(1);
    expect(element.querySelector('.account .saved-line')).toBeNull();
  });

  it('clears the former person record and Actions while the new person detail is held, then shows the missing answer', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    const { fixture, element, store, session } = await setup({
      api: api.request,
      detail: user({ isAdmin: true }),
    });
    // An open prompt of the former person also closes at the change of person.
    await pickMenu(fixture, element, 'Suspend');
    await waitDialog(fixture, element);
    expect(element.textContent).toContain('Super admin');
    expect(element.textContent).toContain('204518');
    // The new person's detail read is held, and the new Actions answer is a 404.
    const detail = held<UserRead>();
    store.user.mockImplementationOnce(() => detail.promise);
    api.onceActions['110000000000000000001'] = [
      () => Response.json({ reason: 'user-not-found' }, { status: 404 }),
    ];
    session.set({
      identity: { id: 'kim-ode', grants: [], assetCoverage: [] },
      expiresAt: '2026-11-20T12:00:00.000Z',
      csrfToken: 'a'.repeat(64),
    });
    fixture.detectChanges();
    await vi.waitFor(() => expect(api.actionsCalls).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    fixture.detectChanges();
    // Sync is ready, and the detail read is still pending: no prior record or menu renders.
    expect(store.sync()).not.toBeNull();
    expect(store.syncLoaded()).toBe(true);
    expect(cleanText(element.querySelector('h1'))).toBe('');
    expect(element.textContent).toContain('Loading user details');
    expect(element.textContent).not.toContain('Amara Okafor');
    expect(element.textContent).not.toContain('amara.okafor@example.org');
    expect(element.textContent).not.toContain('Super admin');
    expect(element.textContent).not.toContain('204518');
    expect(element.textContent).not.toContain('Suspend user');
    expect(element.querySelector('.account')).toBeNull();
    expect(element.querySelector('.actions-menu')).toBeNull();
    expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    // The new person's detail read answers 404.
    detail.release({ kind: 'missing' });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(cleanText(element.querySelector('h1'))).toBe('User not found');
    });
    expect(element.textContent).not.toContain('Amara Okafor');
    expect(element.textContent).not.toContain('Super admin');
    expect(element.querySelector('.account')).toBeNull();
    expect(element.querySelector('.actions-menu')).toBeNull();
    expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
    expect(store.user).toHaveBeenCalledTimes(2);
    expect(api.actionsCalls).toHaveLength(2);
  });

  it('shows no prior record or Actions while both the new detail and Actions reads are held', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    const { fixture, element, store, session } = await setup({
      api: api.request,
      detail: user({ isAdmin: true }),
    });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(element.querySelector('.actions-menu button')).not.toBeNull();
    });
    const detail = held<UserRead>();
    store.user.mockImplementationOnce(() => detail.promise);
    const actions = held<undefined>();
    api.heldActions['110000000000000000001'] = actions.promise;
    api.onceActions['110000000000000000001'] = [
      () => Response.json({ reason: 'user-not-found' }, { status: 404 }),
    ];
    session.set({
      identity: { id: 'kim-ode', grants: [], assetCoverage: [] },
      expiresAt: '2026-11-20T12:00:00.000Z',
      csrfToken: 'a'.repeat(64),
    });
    fixture.detectChanges();
    await vi.waitFor(() => expect(api.actionsCalls).toHaveLength(2));
    fixture.detectChanges();
    expect(element.textContent).toContain('Loading user details');
    expect(element.textContent).not.toContain('Amara Okafor');
    expect(element.textContent).not.toContain('Super admin');
    expect(element.textContent).not.toContain('204518');
    expect(element.querySelector('.account')).toBeNull();
    expect(element.querySelector('.actions-menu')).toBeNull();
    // The new Actions answer arrives first and still leaves no menu while the detail is held.
    actions.release(undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    fixture.detectChanges();
    expect(element.textContent).toContain('Loading user details');
    expect(element.querySelector('.actions-menu')).toBeNull();
    expect(element.textContent).not.toContain(
      'The account actions did not load.',
    );
    detail.release({ kind: 'missing' });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(cleanText(element.querySelector('h1'))).toBe('User not found');
    });
    expect(element.querySelector('.actions-menu')).toBeNull();
    expect(element.querySelector('.account')).toBeNull();
    expect(store.user).toHaveBeenCalledTimes(2);
    expect(api.actionsCalls).toHaveLength(2);
  });

  it.each([
    {
      name: 'an empty list',
      status: 200,
      body: { actions: [] },
      failed: false,
    },
    {
      name: '403',
      status: 403,
      body: { reason: 'forbidden' },
      failed: false,
    },
    {
      name: 'a 503',
      status: 503,
      body: { reason: 'unavailable' },
      failed: true,
    },
  ])(
    'shows the fresh detail without the former Actions while the new person Actions list is held, then shows $name',
    async (variant) => {
      const api = new AccountApi();
      api.entries['110000000000000000001'] = accountActionLabels();
      const { fixture, element, store, session, fact } = await setup({
        api: api.request,
        detail: user({ isAdmin: true }),
      });
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(element.querySelector('.actions-menu button')).not.toBeNull();
      });
      // The replacement detail is ready, and the replacement Actions list is held.
      store.user.mockResolvedValueOnce({
        kind: 'user',
        user: user({ suspended: true, suspensionReason: 'ADMIN' }),
      });
      const actions = held<undefined>();
      api.heldActions['110000000000000000001'] = actions.promise;
      api.onceActions['110000000000000000001'] = [
        () => Response.json(variant.body, { status: variant.status }),
      ];
      session.set({
        identity: { id: 'kim-ode', grants: [], assetCoverage: [] },
        expiresAt: '2026-11-20T12:00:00.000Z',
        csrfToken: 'a'.repeat(64),
      });
      fixture.detectChanges();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(fact('Status')).toBe('Suspended');
      });
      // The new record is on screen while its Actions list is pending: no former menu.
      expect(element.textContent).not.toContain('Super admin');
      expect(element.querySelector('.actions-menu')).toBeNull();
      expect(element.textContent).not.toContain(
        'The account actions did not load.',
      );
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
      expect(api.actionsCalls).toHaveLength(2);
      actions.release(undefined);
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(
          element.textContent?.includes('The account actions did not load.'),
        ).toBe(variant.failed);
      });
      expect(element.querySelector('.actions-menu')).toBeNull();
      expect(fact('Status')).toBe('Suspended');
      expect(element.querySelector('app-user-account-user-dialog')).toBeNull();
      if (variant.failed) {
        expect(
          [...element.querySelectorAll('button')].some(
            (candidate) => cleanText(candidate) === 'Retry',
          ),
        ).toBe(true);
      } else {
        expect(
          [...element.querySelectorAll('button')].some(
            (candidate) => cleanText(candidate) === 'Retry',
          ),
        ).toBe(false);
      }
      expect(store.user).toHaveBeenCalledTimes(2);
      expect(api.actionsCalls).toHaveLength(2);
    },
  );
});

describe('the Reset password dialog of one user (S4-F4)', () => {
  beforeEach(() => sessionStorage.clear());
  afterEach(() => sessionStorage.clear());

  const resetDialogOf = (element: HTMLElement) =>
    element.querySelector<HTMLElement>('app-user-password-reset-dialog');
  const typedValue = (label: string) =>
    `${label} ${crypto.randomUUID().slice(0, 8)}`;
  const resetDialogComponent = <T>(fixture: ComponentFixture<T>) => {
    const found = fixture.debugElement.query(
      By.directive(UserPasswordResetDialog),
    );
    return found
      ? (found.componentInstance as unknown as { secret(): string })
      : null;
  };
  const resetControl = (element: HTMLElement, name: string) => {
    const dialog = resetDialogOf(element);
    if (!dialog) throw new Error('No reset dialog');
    return [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
      (candidate) =>
        (candidate.getAttribute('aria-label') ?? cleanText(candidate)) === name,
    );
  };
  const chooseTyped = (
    fixture: { detectChanges(): void },
    element: HTMLElement,
  ) => {
    const dialog = resetDialogOf(element)!;
    const radio = [...dialog.querySelectorAll('mat-radio-button')]
      .find((candidate) => cleanText(candidate) === 'Enter a password')!
      .querySelector<HTMLInputElement>('input[type="radio"]')!;
    radio.click();
    fixture.detectChanges();
  };
  const passwordInput = (element: HTMLElement) =>
    resetDialogOf(element)?.querySelector<HTMLInputElement>(
      'input[matinput]',
    ) ?? null;
  const fillSecret = (
    fixture: { detectChanges(): void },
    element: HTMLElement,
    value: string,
  ) => {
    const input = passwordInput(element)!;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
  };

  it('opens Reset password last in the Actions menu and closes it back to Actions', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    const { fixture, element } = await setup({ api: api.request });
    await pickMenu(fixture, element, 'Reset password');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(resetDialogOf(element)).not.toBeNull();
    });
    const dialog = resetDialogOf(element)!;
    expect(cleanText(dialog.querySelector('h2'))).toBe('Reset password');
    expect(cleanText(dialog.querySelector('.export-sub'))).toBe(
      'Amara Okafor · amara.okafor@example.org',
    );
    expect(dialog.querySelector('a') === null).toBe(true);
    expect(api.resetPosts.length).toBe(0);
    resetControl(element, 'Cancel')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(resetDialogOf(element) === null).toBe(true);
    });
    expect(api.resetPosts.length).toBe(0);
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        element.querySelector('.actions-menu button'),
      ),
    );
    expect(api.actionsCalls).toHaveLength(2);
  });

  it('sends the typed password and shows Done in the page dialog', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    const { fixture, element } = await setup({ api: api.request });
    await pickMenu(fixture, element, 'Reset password');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(resetDialogOf(element)).not.toBeNull();
    });
    chooseTyped(fixture, element);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(passwordInput(element)).not.toBeNull();
    });
    const typed = typedValue('Typed');
    fillSecret(fixture, element, typed);
    resetControl(element, 'Reset password')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(
        cleanText(resetDialogOf(element)?.querySelector('.secret dd')) ===
          typed,
      ).toBe(true);
    });
    expect(api.resetPosts.length).toBe(1);
    const body = userPasswordResetRequestSchema.parse(api.resetPosts[0].body);
    expect(body.userId).toBe('110000000000000000001');
    expect(body['password'] === typed).toBe(true);
    expect(body.changeAtNextSignIn).toBe(true);
    const dialog = resetDialogOf(element)!;
    expect(dialog.querySelector('a') === null).toBe(true);
    expect(dialog.innerHTML.includes('UAC-002')).toBe(false);
    resetControl(element, 'Done')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(resetDialogOf(element) === null).toBe(true);
    });
    expect(element.innerHTML.includes(typed)).toBe(false);
    expect(sessionStorage.length).toBe(0);
    expect(localStorage.length).toBe(0);
  });

  it('ignores a late done for a closed attempt after reopening the dialog', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    const postHeld = held<Response>();
    api.resetHandler = (method) =>
      method === 'POST'
        ? postHeld.promise
        : Response.json({ outcome: 'running', reason: null, refusal: null });
    const { fixture, element } = await setup({ api: api.request });
    await pickMenu(fixture, element, 'Reset password');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(resetDialogOf(element)).not.toBeNull();
    });
    resetControl(element, 'Reset password')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => expect(api.resetPosts.length).toBe(1));
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(cleanText(resetDialogOf(element)?.querySelector('.wait'))).toBe(
        'Saving to Google…',
      );
    });
    resetControl(element, 'Close')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(resetDialogOf(element) === null).toBe(true);
    });
    await pickMenu(fixture, element, 'Reset password');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(resetDialogOf(element)).not.toBeNull();
    });
    postHeld.release(
      Response.json({ outcome: 'done', reason: null, refusal: null }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    fixture.detectChanges();
    const reopened = resetDialogOf(element)!;
    expect(reopened.querySelector('.secret') === null).toBe(true);
    expect(reopened.querySelector('.result-line') === null).toBe(true);
    expect(cleanText(reopened.querySelector('h2'))).toBe('Reset password');
    expect(sessionStorage.length).toBe(0);
    expect(api.resetPosts.length).toBe(1);
  });

  it('closes and clears the reset dialog on a route change during the request', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    api.entries['110000000000000000002'] = [
      { action: 'suspend', refusal: null },
    ];
    const postHeld = held<Response>();
    api.resetHandler = (method) =>
      method === 'POST'
        ? postHeld.promise
        : Response.json({ outcome: 'running', reason: null, refusal: null });
    const { fixture, element, store } = await setup({ api: api.request });
    await pickMenu(fixture, element, 'Reset password');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(resetDialogOf(element)).not.toBeNull();
    });
    chooseTyped(fixture, element);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(passwordInput(element)).not.toBeNull();
    });
    const typed = typedValue('Route Change');
    fillSecret(fixture, element, typed);
    resetControl(element, 'Reset password')!.click();
    fixture.detectChanges();
    await vi.waitFor(() => expect(api.resetPosts.length).toBe(1));
    const oldDialog = resetDialogComponent(fixture);
    expect(
      oldDialog !== null && oldDialog.secret().length === typed.length,
    ).toBe(true);
    store.user.mockResolvedValue({ kind: 'user', user: nextPageUser });
    fixture.componentRef.setInput('userId', nextPageUser.userId);
    fixture.detectChanges();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect((element.textContent ?? '').includes('Ania Reyes')).toBe(true);
    });
    expect(resetDialogOf(element) === null).toBe(true);
    expect(oldDialog !== null && oldDialog.secret() === '').toBe(true);
    expect(element.innerHTML.includes(typed)).toBe(false);
    expect(sessionStorage.length).toBe(0);
    postHeld.release(
      Response.json({ outcome: 'done', reason: null, refusal: null }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    fixture.detectChanges();
    expect(
      (element.textContent ?? '').includes('Google accepted the new password.'),
    ).toBe(false);
    expect(element.innerHTML.includes(typed)).toBe(false);
    expect(oldDialog !== null && oldDialog.secret() === '').toBe(true);
    expect(resetDialogOf(element) === null).toBe(true);
  });

  it('clears the former person record, Actions, and reset dialog before held reads on a person takeover', async () => {
    const api = new AccountApi();
    api.entries['110000000000000000001'] = accountActionLabels();
    const { fixture, element, store, session } = await setup({
      api: api.request,
      detail: user({ isAdmin: true }),
    });
    await pickMenu(fixture, element, 'Reset password');
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(resetDialogOf(element)).not.toBeNull();
    });
    chooseTyped(fixture, element);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(passwordInput(element)).not.toBeNull();
    });
    const typed = typedValue('Takeover Hold');
    fillSecret(fixture, element, typed);
    const oldDialog = resetDialogComponent(fixture);
    expect(oldDialog !== null && oldDialog.secret() === typed).toBe(true);
    const detail = held<UserRead>();
    store.user.mockImplementationOnce(() => detail.promise);
    const actions = held<undefined>();
    api.heldActions['110000000000000000001'] = actions.promise;
    session.set({
      identity: { id: 'kim-ode', grants: [], assetCoverage: [] },
      expiresAt: '2026-11-20T12:00:00.000Z',
      csrfToken: 'a'.repeat(64),
    });
    fixture.detectChanges();
    await vi.waitFor(() => expect(api.actionsCalls).toHaveLength(2));
    fixture.detectChanges();
    expect((element.textContent ?? '').includes('Loading user details')).toBe(
      true,
    );
    expect((element.textContent ?? '').includes('Amara Okafor')).toBe(false);
    expect((element.textContent ?? '').includes('Super admin')).toBe(false);
    expect((element.textContent ?? '').includes('204518')).toBe(false);
    expect(element.querySelector('.account') === null).toBe(true);
    expect(element.querySelector('.actions-menu') === null).toBe(true);
    expect(resetDialogOf(element) === null).toBe(true);
    expect(oldDialog !== null && oldDialog.secret() === '').toBe(true);
    expect(element.innerHTML.includes(typed)).toBe(false);
    expect(sessionStorage.length).toBe(0);
    actions.release(undefined);
    detail.release({ kind: 'missing' });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(cleanText(element.querySelector('h1'))).toBe('User not found');
    });
    expect(element.innerHTML.includes(typed)).toBe(false);
    expect(oldDialog !== null && oldDialog.secret() === '').toBe(true);
    expect(resetDialogOf(element) === null).toBe(true);
  });
});
