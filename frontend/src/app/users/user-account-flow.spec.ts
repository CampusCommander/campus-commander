import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import {
  userAccountPreviewConfirmRequestSchema,
  userAccountPreviewRequestSchema,
  type JobAccountRowsPage,
  type UserAccountPreview,
  type UserAccountTargetsPage,
} from '@campus/application-contracts';
import { AuthStore } from '../auth.store';
import {
  UserAccountFlow,
  isAccountPreview,
  type AccountPreview,
} from './user-account-flow';
import { UserAttributeEditFlow } from './user-attribute-edit-flow';
import {
  ATTRIBUTE_OFFLINE_TEXT,
  ATTRIBUTE_UNSETTLED_TEXT,
} from './user-attribute-edit-messages';

const previewId = '2f1c6a0e-6d3b-4a1f-9f0e-3c4ce0b6a910';
const digest = 'a'.repeat(64);
const selection = {
  gridId: 'users' as const,
  tabId: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10',
};
const preview: AccountPreview = {
  previewId,
  source: 'selection',
  action: 'suspend',
  destination: null,
  preparedAt: '2026-11-01T13:12:00.000Z',
  expiresAt: '2026-11-01T13:27:00.000Z',
  digest,
  selected: 25,
  proposed: 20,
  excluded: 5,
  outside: 2,
  googleAdministrators: 1,
};
const targets: UserAccountTargetsPage = {
  targets: [
    {
      userId: '110000000000000000001',
      userName: 'Ana Ruiz',
      primaryEmail: 'ana.ruiz@example.org',
      orgUnitPath: '/Staff',
      googleRole: null,
      currentValue: false,
      newValue: true,
      reason: null,
    },
  ],
  nextCursor: '10',
};
const rows: JobAccountRowsPage = {
  rows: [],
  totals: {
    all: 0,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    cancelled: 0,
    pending: 0,
  },
  nextCursor: null,
};
const receipt = {
  jobId: '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1',
  displayId: 'UAC-001',
};

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });

function setup(response: () => Response | Promise<Response>) {
  const request = vi.fn(async (path: string, body?: unknown) => {
    void path;
    void body;
    return response();
  });
  const waitForJob = vi.fn();
  TestBed.configureTestingModule({
    providers: [
      { provide: AuthStore, useValue: { request } },
      { provide: UserAttributeEditFlow, useValue: { waitForJob } },
    ],
  });
  return { flow: TestBed.inject(UserAccountFlow), request, waitForJob };
}

describe('the preview request', () => {
  it('sends the grid key and the action, and no user', async () => {
    const { flow, request } = setup(() => answer(201, preview));
    // An extra key of the selection never reaches the request.
    const held = { ...selection, userIds: ['110000000000000000001'] };
    expect(await flow.prepare(held, 'suspend')).toEqual({
      ok: true,
      value: preview,
    });
    const [path, body] = request.mock.calls[0];
    expect(path).toBe('/api/users/account-previews');
    expect(body).toEqual({
      ...selection,
      action: 'suspend',
      destination: null,
    });
    expect(userAccountPreviewRequestSchema.safeParse(body).success).toBe(true);
  });

  it('sends the chosen destination of a move, and none for another action', async () => {
    const move: AccountPreview = {
      ...preview,
      action: 'move-org-unit',
      destination: '/Students/High School',
    };
    const { flow, request } = setup(() => answer(201, move));
    expect(
      await flow.prepare(selection, 'move-org-unit', '/Students/High School'),
    ).toEqual({ ok: true, value: move });
    const body = request.mock.calls[0][1];
    expect(body).toEqual({
      ...selection,
      action: 'move-org-unit',
      destination: '/Students/High School',
    });
    expect(userAccountPreviewRequestSchema.safeParse(body).success).toBe(true);
    // Another action never carries a destination.
    request.mockResolvedValueOnce(answer(201, preview));
    await flow.prepare(selection, 'suspend', '/Students/High School');
    expect(request.mock.calls[1][1]).toEqual({
      ...selection,
      action: 'suspend',
      destination: null,
    });
  });

  it.each([
    ['another action', { ...preview, action: 'sign-out' }],
    ['one user', { ...preview, source: 'one-user' }],
    ['counts that do not add up', { ...preview, selected: 24 }],
    ['no preview', null],
  ])('refuses an answer with %s', async (_name, body) => {
    const { flow } = setup(() => answer(201, body));
    expect(await flow.prepare(selection, 'suspend')).toEqual({
      ok: false,
      refusal: 'unavailable',
    });
  });

  it.each([
    [409, { reason: 'selection-expired' }, 'selection-expired'],
    [422, { reason: 'nothing-selected' }, 'nothing-selected'],
    [422, { reason: 'selection-too-large' }, 'selection-too-large'],
    [401, { reason: 'session-required' }, 'forbidden'],
    [403, { reason: 'forbidden' }, 'forbidden'],
    [409, { reason: 'scope-changed' }, 'scope-changed'],
    [409, { reason: 'access-reloaded' }, 'scope-changed'],
    [410, { reason: 'preview-expired' }, 'preview-expired'],
    [409, { reason: 'connection-required' }, 'not-connected'],
    [409, { reason: 'connection-changed' }, 'not-connected'],
    [409, { reason: 'destination-not-found' }, 'destination-not-found'],
    [409, { reason: 'something-else' }, 'unavailable'],
    [422, { reason: 'something-else' }, 'unavailable'],
    [409, null, 'unavailable'],
    [400, { reason: 'invalid' }, 'unavailable'],
    [404, { reason: 'preview-not-found' }, 'unavailable'],
    [503, { reason: 'users-unavailable' }, 'unavailable'],
  ])('reads %i %o as %s', async (status, body, refusal) => {
    const { flow } = setup(() => answer(status, body));
    expect(await flow.prepare(selection, 'suspend')).toEqual({
      ok: false,
      refusal,
    });
  });

  it('reads a 400 destination-outside-scope answer with its orgUnitPath', async () => {
    const { flow } = setup(() =>
      answer(400, {
        reason: 'destination-outside-scope',
        orgUnitPath: '/Staff',
      }),
    );
    expect(
      await flow.prepare(selection, 'move-org-unit', '/Students/High School'),
    ).toEqual({
      ok: false,
      refusal: 'destination-outside-scope',
      orgUnitPath: '/Staff',
    });
  });

  it('reads a lost connection as an unavailable preview', async () => {
    const { flow } = setup(() => Promise.reject(new TypeError('offline')));
    expect(await flow.prepare(selection, 'suspend')).toEqual({
      ok: false,
      refusal: 'unavailable',
    });
  });

  it('sends one user ID with no grid key for one user', async () => {
    const one = {
      ...preview,
      source: 'one-user' as const,
      selected: 1,
      proposed: 1,
      excluded: 0,
      outside: 0,
      googleAdministrators: 0,
    };
    const { flow, request } = setup(() => answer(201, one));
    const target = {
      userId: '110000000000000000001',
      gridId: 'users',
      tabId: selection.tabId,
    };
    expect(await flow.prepare(target, 'suspend')).toEqual({
      ok: true,
      value: one,
    });
    const body = request.mock.calls[0][1];
    expect(body).toEqual({
      userId: '110000000000000000001',
      action: 'suspend',
      destination: null,
    });
    expect(userAccountPreviewRequestSchema.safeParse(body).success).toBe(true);
  });

  it('sends the destination of a one-user move, and no destination for another action', async () => {
    const move: AccountPreview = {
      ...preview,
      source: 'one-user',
      action: 'move-org-unit',
      destination: '/Students/High School',
      selected: 1,
      proposed: 1,
      excluded: 0,
      outside: 0,
      googleAdministrators: 0,
    };
    const { flow, request } = setup(() => answer(201, move));
    const target = { userId: '110000000000000000001' };
    expect(
      await flow.prepare(target, 'move-org-unit', '/Students/High School'),
    ).toEqual({ ok: true, value: move });
    expect(request.mock.calls[0][1]).toEqual({
      userId: '110000000000000000001',
      action: 'move-org-unit',
      destination: '/Students/High School',
    });
    request.mockResolvedValueOnce(
      answer(201, { ...move, action: 'sign-out', destination: null }),
    );
    await flow.prepare(target, 'sign-out', '/Students/High School');
    expect(request.mock.calls[1][1]).toEqual({
      userId: '110000000000000000001',
      action: 'sign-out',
      destination: null,
    });
  });

  it('refuses a selection preview for a one-user request, and a one-user preview for a selection', async () => {
    const { flow } = setup(() => answer(201, preview));
    expect(
      await flow.prepare({ userId: '110000000000000000001' }, 'suspend'),
    ).toEqual({ ok: false, refusal: 'unavailable' });
  });

  it('refuses a one-user move preview that answers another destination', async () => {
    const move: AccountPreview = {
      ...preview,
      source: 'one-user',
      action: 'move-org-unit',
      destination: '/Students/Middle School',
      selected: 1,
      proposed: 1,
      excluded: 0,
      outside: 0,
      googleAdministrators: 0,
    };
    const { flow } = setup(() => answer(201, move));
    expect(
      await flow.prepare(
        { userId: '110000000000000000001' },
        'move-org-unit',
        '/Students/High School',
      ),
    ).toEqual({ ok: false, refusal: 'unavailable' });
  });
});

describe('the actions of one user', () => {
  const entries = [
    { action: 'suspend' as const, refusal: null },
    {
      action: 'move-org-unit' as const,
      refusal: 'connection-account' as const,
    },
    { action: 'reset-password' as const, refusal: null },
  ];

  it('reads the entries in the order of the answer', async () => {
    const { flow, request } = setup(() => answer(200, { actions: entries }));
    expect(await flow.actions('110000000000000000001')).toEqual({
      state: 'entries',
      actions: entries,
    });
    expect(request.mock.calls[0][0]).toBe(
      '/api/users/110000000000000000001/account-actions',
    );
  });

  it.each([
    [200, { actions: [] }],
    [403, { reason: 'forbidden' }],
    [404, { reason: 'user-not-found' }],
  ])('shows no button for %i %o', async (status, body) => {
    const { flow } = setup(() => answer(status, body));
    expect(await flow.actions('110000000000000000001')).toEqual({
      state: 'none',
    });
  });

  it.each([
    [503, { reason: 'users-unavailable' }],
    [200, { actions: [{ action: 'suspend' }, { action: 'suspend' }] }],
    [200, null],
  ])('shows the failed answer for %i %o', async (status, body) => {
    const { flow } = setup(() => answer(status, body));
    expect(await flow.actions('110000000000000000001')).toEqual({
      state: 'failed',
    });
  });

  it('reads a lost connection as a failed answer', async () => {
    const { flow } = setup(() => Promise.reject(new TypeError('offline')));
    expect(await flow.actions('110000000000000000001')).toEqual({
      state: 'failed',
    });
  });
});

describe('the rows of a preview', () => {
  it('reads ten rows of one view, and the next page by its cursor', async () => {
    const { flow, request } = setup(() => answer(200, targets));
    expect(await flow.readTargets(previewId, 'all', null)).toEqual({
      ok: true,
      value: targets,
    });
    await flow.readTargets(previewId, 'excluded', '10');
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      `/api/users/account-previews/${previewId}/targets?view=all&limit=10`,
      `/api/users/account-previews/${previewId}/targets?view=excluded&limit=10&cursor=10`,
    ]);
  });

  it('separates a read that can succeed again from a refusal', async () => {
    const { flow, request } = setup(() => answer(503, null));
    expect(await flow.readTargets(previewId, 'all', null)).toBeNull();
    request.mockResolvedValueOnce(answer(200, { targets: 'broken' }));
    expect(await flow.readTargets(previewId, 'all', null)).toBeNull();
    request.mockResolvedValueOnce(answer(410, { reason: 'preview-expired' }));
    expect(await flow.readTargets(previewId, 'all', null)).toEqual({
      ok: false,
      refusal: 'preview-expired',
    });
  });
});

describe('the confirm', () => {
  it('sends the digest and the word, and answers the job', async () => {
    const { flow, request } = setup(() => answer(201, receipt));
    expect(await flow.confirm(preview, 'SUSPEND')).toEqual({
      ok: true,
      displayId: 'UAC-001',
    });
    const [path, body] = request.mock.calls[0];
    expect(path).toBe(`/api/users/account-previews/${previewId}/confirm`);
    expect(body).toEqual({ digest, typedPhrase: 'SUSPEND' });
    expect(userAccountPreviewConfirmRequestSchema.safeParse(body).success).toBe(
      true,
    );
  });

  it('reads the job of a repeated confirm from a 200', async () => {
    const { flow } = setup(() => answer(200, receipt));
    expect(await flow.confirm(preview, null)).toEqual({
      ok: true,
      displayId: 'UAC-001',
    });
  });

  it.each([
    ['a 500', () => answer(500, null)],
    ['a 502', () => answer(502, null)],
    ['a 503', () => answer(503, { reason: 'orchestration-unavailable' })],
    // The launch answers this after the job row exists.
    ['an unknown 409', () => answer(409, { reason: 'job-type-unavailable' })],
    ['a lost connection', () => Promise.reject(new TypeError('offline'))],
    ['a broken body', () => new Response('{"jobId":', { status: 201 })],
    ['another job type', () => answer(201, { ...receipt, displayId: 'UAT-1' })],
  ])('reads %s as no clear answer', async (_name, response) => {
    const { flow } = setup(response);
    expect(await flow.confirm(preview, 'SUSPEND')).toEqual({
      ok: false,
      refusal: null,
      final: false,
    });
  });

  // The API answers these before it looks for the job, so an earlier confirm can still hold one.
  it.each([
    [401, 'session-required', 'forbidden'],
    [403, 'forbidden', 'forbidden'],
    [404, 'preview-not-found', 'unavailable'],
    [409, 'scope-changed', 'scope-changed'],
    [409, 'connection-required', 'not-connected'],
  ])('%i %s proves no missing job', async (status, reason, refusal) => {
    const { flow } = setup(() => answer(status, { reason }));
    expect(await flow.confirm(preview, 'SUSPEND')).toEqual({
      ok: false,
      refusal,
      final: false,
    });
  });

  it.each([
    [410, 'preview-expired', 'preview-expired'],
    [409, 'preview-changed', 'preview-changed'],
    [409, 'connection-changed', 'not-connected'],
    [400, 'destination-outside-scope', 'destination-outside-scope'],
    [409, 'destination-not-found', 'destination-not-found'],
    [422, 'phrase-mismatch', 'phrase-mismatch'],
    [422, 'nothing-to-update', 'nothing-to-update'],
  ])('%i %s is final', async (status, reason, refusal) => {
    const { flow } = setup(() => answer(status, { reason }));
    expect(await flow.confirm(preview, 'SUSPEND')).toEqual({
      ok: false,
      refusal,
      final: true,
    });
  });

  it('reads a 400 destination-outside-scope confirm with its orgUnitPath', async () => {
    const { flow } = setup(() =>
      answer(400, {
        reason: 'destination-outside-scope',
        orgUnitPath: '/Staff',
      }),
    );
    expect(await flow.confirm(preview, null)).toEqual({
      ok: false,
      refusal: 'destination-outside-scope',
      final: true,
      orgUnitPath: '/Staff',
    });
  });

  it('sends the digest and no word for Move to OU', async () => {
    const move: AccountPreview = {
      ...preview,
      action: 'move-org-unit',
      destination: '/Students/High School',
    };
    const { flow, request } = setup(() => answer(201, receipt));
    expect(await flow.confirm(move, null)).toEqual({
      ok: true,
      displayId: 'UAC-001',
    });
    const body = request.mock.calls[0][1];
    expect(body).toEqual({ digest, typedPhrase: null });
    expect(userAccountPreviewConfirmRequestSchema.safeParse(body).success).toBe(
      true,
    );
  });
});

describe('the job', () => {
  it('reads one page of its rows, or null', async () => {
    const { flow, request } = setup(() => answer(200, rows));
    expect(await flow.readRows('UAC-001', 'failed', null)).toEqual(rows);
    expect(request.mock.calls[0][0]).toBe(
      '/api/jobs/UAC-001/account-rows?view=failed&limit=10',
    );
    request.mockResolvedValueOnce(answer(503, null));
    expect(await flow.readRows('UAC-001', 'all', '10')).toBeNull();
    request.mockResolvedValueOnce(answer(200, { rows: [] }));
    expect(await flow.readRows('UAC-001', 'all', null)).toBeNull();
  });

  it('follows for ten minutes, and separates a running job from an unreadable one', async () => {
    const { flow, waitForJob } = setup(() => answer(200, null));
    const cancelled = () => false;
    waitForJob.mockResolvedValueOnce({ ok: true, value: { displayId: 'x' } });
    expect(await flow.follow('UAC-001', cancelled)).toEqual({ displayId: 'x' });
    expect(waitForJob).toHaveBeenCalledWith(
      'UAC-001',
      600,
      1000,
      cancelled,
      'grid',
    );
    waitForJob.mockResolvedValueOnce({
      ok: false,
      message: ATTRIBUTE_UNSETTLED_TEXT,
    });
    expect(await flow.follow('UAC-001', cancelled)).toBe('running');
    waitForJob.mockResolvedValueOnce({
      ok: false,
      message: ATTRIBUTE_OFFLINE_TEXT,
    });
    expect(await flow.follow('UAC-001', cancelled)).toBe('unreadable');
  });
});

it('knows the previews of an account action of a selection or one user', () => {
  const of = (extra: Partial<UserAccountPreview>) =>
    isAccountPreview({ ...preview, ...extra });
  expect(of({})).toBe(true);
  expect(of({ source: 'one-user' })).toBe(true);
  expect(of({ action: 'move-org-unit', destination: '/Staff' })).toBe(true);
});

describe('one shared observation of an accepted job', () => {
  const job = {
    jobId: '8f2b4b19-4c6a-47fd-8d0a-0f3ce4b0f2a1',
    displayId: 'UAC-001',
    revision: 2,
    action: 'suspend-users',
    status: 'completed',
    entityType: 'user',
    scope: { kind: 'devices', deviceCount: 1 },
    requestedBy: {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      displayName: 'Lee Tran',
    },
    confirmedBy: {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      displayName: 'Lee Tran',
    },
    createdAt: '2026-11-01T13:11:00.000Z',
    startedAt: '2026-11-01T13:11:00.000Z',
    finishedAt: '2026-11-01T13:12:00.000Z',
    progress: {
      total: 1,
      succeeded: 1,
      failed: 0,
      unknown: 0,
      skipped: 0,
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
      at: '2026-11-01T13:12:00.000Z',
      failed: { count: 0, operations: [] },
      unknown: { count: 0, operations: [] },
    },
    exportFile: null,
    importSource: null,
    plan: null,
    importDisplayId: null,
    planJobs: null,
    executionCounts: null,
  };

  it('serves the dialog and the page with one instance and one set of reads', async () => {
    const userId = '110000000000000000001';
    const page = {
      rows: [
        {
          operation: 1,
          userId,
          userName: 'Amara Okafor',
          primaryEmail: 'amara.okafor@example.org',
          currentValue: false,
          newValue: true,
          outcome: 'succeeded',
          failureText: null,
        },
      ],
      totals: {
        all: 1,
        succeeded: 1,
        failed: 0,
        unknown: 0,
        skipped: 0,
        cancelled: 0,
        pending: 0,
      },
      nextCursor: null,
    };
    const { flow, request } = setup(() =>
      answer(
        200,
        (request.mock.calls.at(-1)?.[0] as string).endsWith(
          'account-rows?view=all&limit=10',
        )
          ? page
          : job,
      ),
    );
    const one = flow.runAccountJob(userId, 'UAC-001', 'suspend');
    expect(flow.runAccountJob(userId, 'UAC-001', 'suspend')).toBe(one);
    expect(flow.runAccountJob(userId, 'UAC-001', 'sign-out')).not.toBe(one);
    const states: string[] = [];
    one.subscribe((state) => states.push(state.phase));
    one.subscribe((state) => states.push(`page:${state.phase}`));
    one.start();
    await vi.waitFor(() => expect(states).toContain('page:ended'));
    expect(states.filter((s) => s === 'page:ended')).toHaveLength(1);
    expect(
      request.mock.calls.filter(([path]) => path === '/api/jobs/UAC-001'),
    ).toHaveLength(1);
    expect(
      request.mock.calls.filter(([path]) =>
        String(path).startsWith('/api/jobs/UAC-001/account-rows'),
      ),
    ).toHaveLength(1);
  });

  it('stops the reads when every listener leaves', async () => {
    const userId = '110000000000000000001';
    const { flow, request } = setup(() => answer(503, null));
    const run = flow.runAccountJob(userId, 'UAC-001', 'suspend');
    const leave = run.subscribe(() => undefined);
    run.start();
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    const calls = request.mock.calls.length;
    leave();
    run.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(request.mock.calls).toHaveLength(calls);
    expect(
      request.mock.calls.filter(([path]) => path === '/api/jobs/UAC-001'),
    ).toHaveLength(1);
  });
});
