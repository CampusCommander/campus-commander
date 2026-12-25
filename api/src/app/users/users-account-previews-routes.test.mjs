import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import {
  USER_ACCOUNT_CONFIRM_PHRASES,
  USER_ACCOUNT_PREVIEW_ACTIONS,
  userAccountJobItemSchema,
  userAccountPreviewSchema,
} from '@campus/application-contracts';
import { createJobFileStore, jobConfigPath } from '@campus/job-files';

/**
 * The preview and confirm routes of the account actions (Users S4-B4), through the real controller,
 * service, permission check, exception filter, `JobStart`, and file stores. One SQL double answers
 * each statement by its text and evaluates the scope clauses that the statement holds. The real
 * statements run in `deployment/postgres/user-attribute-preview-routes.integration.mjs`.
 */
registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('.ts') || !url.includes('/api/src/'))
      return nextLoad(url, context);
    const file = fileURLToPath(url);
    const { code } = esbuild.transformSync(readFileSync(file, 'utf8'), {
      loader: 'ts',
      format: 'esm',
      target: 'node22',
      tsconfigRaw: {
        compilerOptions: {
          experimentalDecorators: true,
          useDefineForClassFields: false,
        },
      },
      sourcefile: file,
    });
    return { format: 'module', shortCircuit: true, source: code };
  },
});

const require = createRequire(import.meta.url);
const { Module } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

const actor = '11111111-1111-4111-8111-111111111111';
const otherPerson = '22222222-2222-4222-8222-222222222222';
const correlationId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const customer = 'C0123456';
const key = { gridId: 'users', tabId: '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10' };
const MINUTE = 60_000;
const openActions = USER_ACCOUNT_PREVIEW_ACTIONS.filter(
  (action) => action !== 'sign-out',
);
/** The table of card item 1: a state with an effect, a state without one, and the values. */
const rules = {
  suspend: {
    effect: { suspended: false },
    none: { suspended: true },
    reason: 'already-suspended',
    values: [false, true],
    phrase: 'SUSPEND',
  },
  reactivate: {
    effect: { suspended: true },
    none: { suspended: false },
    reason: 'already-active',
    values: [true, false],
    phrase: null,
  },
  'move-org-unit': {
    destination: '/B',
    effect: { org_unit_path: '/A' },
    none: { org_unit_path: '/B' },
    reason: 'already-in-org-unit',
    values: ['/A', '/B'],
    phrase: null,
  },
  'require-password-change': { effect: {}, values: [null, null], phrase: null },
};

let app;
let service;
let origin;
let root;
let world;
let UserPreviewFiles;
let userCategoryJobId;
let accountPreviewDigest;

const sqlError = (code) => Object.assign(new Error('refused'), { code });

/** Add one cached user with its facts of `cc.user_protection`. */
function person(id, { role = null, connection, unprotected, ...row } = {}) {
  world.users.set(id, {
    row: {
      user_id: id,
      full_name: `Person ${id}`,
      primary_email: `${id}@example.org`,
      org_unit_path: '/A',
      suspended: false,
      ...row,
    },
    facts: unprotected
      ? null
      : {
          user_id: id,
          connection_account: connection === true,
          google_role: role,
          campus_commander_account: false,
        },
  });
  return id;
}

/** Store the selection of the grid tab. */
function select(additions, stored = {}) {
  world.selection = JSON.stringify({
    terms: [],
    additions,
    exceptions: [],
    changedAt: new Date().toISOString(),
    ...stored,
  });
}

/** Each scope clause of the text holds for the path. `TRUE` holds no clause. */
const inScope = (clause, values, path) =>
  clause !== 'FALSE' &&
  [...clause.matchAll(/s\.action=\$(\d+)/g)].every(([, at]) =>
    (world.scope[values[at - 1]] ?? []).includes(path),
  );
const clauseOf = (text, name) =>
  new RegExp(`\\(((?:(?! AS ).)*)\\) AS ${name}`, 's').exec(text)[1];

/** The rows of one statement. A job row joins `pending` until its transaction commits. */
function rowsOf(text, values, pending) {
  world.statements.push(text);
  for (const [part, forced] of Object.entries(world.forced))
    if (text.includes(part)) {
      if (forced instanceof Error) throw forced;
      return forced;
    }
  const jobOf = (id) => pending.get(id) ?? world.jobs.get(id);
  if (text.includes('cc.user_attribute_writer')) {
    if (!world.coverage['users:write']) throw sqlError('42501');
    return [world.connection];
  }
  if (text.includes('cc.entity_read_scope'))
    return [
      {
        ...world.connection,
        coverage: world.coverage['users:read'],
        scope_revision: world.revision,
        covers_domain: false,
      },
    ];
  if (text.includes(' AS inside'))
    return [
      {
        inside: inScope(clauseOf(text, 'inside'), values, values[1]),
        live: world.units.includes(values[1]),
      },
    ];
  // The user of the action list: active, in the scope, and with both rights over the path.
  if (text.includes('cc.full_platform_administrator'))
    return [
      {
        suspended: false,
        writable: true,
        resettable: true,
        full_administrator: false,
      },
    ];
  if (text.includes(' AS writable')) {
    const where = text.slice(text.indexOf('WHERE u.customer_id'));
    const ids = (pattern) => values[pattern.exec(where)?.[1] - 1] ?? [];
    const additions = new Set(ids(/\(u\.user_id=ANY\(\$(\d+)/));
    const exceptions = new Set(ids(/NOT u\.user_id=ANY\(\$(\d+)/));
    return [...world.users.values()]
      .map(({ row }) => row)
      .filter(
        (row) =>
          additions.has(row.user_id) &&
          !exceptions.has(row.user_id) &&
          inScope(where, values, row.org_unit_path),
      )
      .slice(0, values.at(-1))
      .map((row) => ({
        ...row,
        writable: inScope(
          clauseOf(text, 'writable'),
          values,
          row.org_unit_path,
        ),
      }));
  }
  if (text.includes('cc.user_protection')) {
    const ids = JSON.parse(values[2]).map(({ userId }) => userId);
    world.protectionCalls.push(ids.length);
    return world.protection(ids);
  }
  if (text.includes(' AS now'))
    return [{ now: new Date(world.now).toISOString() }];
  if (text.includes(' AS open'))
    return [
      {
        open:
          world.now < Date.parse(values[0]) || jobOf(values[1]) !== undefined,
      },
    ];
  if (text.includes('cc.begin_user_account_confirm')) {
    const preview = JSON.parse(values[5]);
    const [digestMatches, hasProposed, phrase] = values.slice(6);
    world.begins.push({ ...preview, digestMatches, hasProposed, phrase });
    const job = jobOf(values[4]);
    const expected =
      preview.source === 'selection'
        ? (USER_ACCOUNT_CONFIRM_PHRASES[preview.action] ?? null)
        : null;
    const outcome = job
      ? 'existing'
      : !digestMatches
        ? 'preview-changed'
        : phrase !== expected
          ? 'phrase-mismatch'
          : hasProposed
            ? 'ready'
            : 'nothing-to-update';
    return [{ result: { outcome, ...job } }];
  }
  if (text.includes('cc.job_settings'))
    return [{ result: { googleBatchLimit: 100 } }];
  if (text.includes('cc.create_job')) {
    const [, , , jobId, type, , count, paths, , , action] = values;
    const displayId = `UAC-10${world.jobs.size + 1}`;
    pending.set(jobId, { jobId, displayId });
    world.created.push({ type, count, paths, action });
    return [
      {
        result: {
          jobId,
          displayId,
          batchSize: 100,
          createdAt: new Date().toISOString(),
          batchConcurrency: 1,
        },
      },
    ];
  }
  if (text.includes('cc.finish_user_account_confirm'))
    return [{ result: { outcome: 'finished', jobId: values[3] } }];
  if (text.includes('AS "displayId"'))
    return [jobOf(values[0])].filter((job) => job !== undefined);
  if (text.includes('SELECT u.user_id,u.full_name,u.org_unit_path'))
    return values[1].map((id) => world.users.get(id).row);
  throw new Error(`No answer for ${text}`);
}

before(async () => {
  const [
    { UsersController },
    { UsersService },
    { ApplicationExceptionFilter },
    { AuthGuard },
    { AuthService },
    { authorizeCoverage },
    { JobStart },
    files,
    plans,
    accounts,
  ] = await Promise.all([
    import('./users.controller.ts'),
    import('./users.service.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('../auth/auth.service.ts'),
    import('../auth/authorize-action.ts'),
    import('../jobs/job-start.ts'),
    import('./user-preview-files.ts'),
    import('./user-category-plans.ts'),
    import('./user-account-previews.ts'),
  ]);
  ({ UserPreviewFiles } = files);
  ({ userCategoryJobId } = plans);
  ({ accountPreviewDigest } = accounts);
  const database = {
    connection: {
      query: async (text, values) => ({
        rows: rowsOf(text, values, new Map()),
      }),
    },
    transaction: async (run) => {
      const pending = new Map();
      const result = await run({
        query: async (text, values) => ({
          rows: rowsOf(text, values, pending),
        }),
      });
      for (const [id, job] of pending) world.jobs.set(id, job);
      return result;
    },
  };
  const cache = {
    get: async () => {
      world.selectionReads += 1;
      return world.selection;
    },
  };
  const auth = {
    authorizeCoverage: (session, action, correlation) =>
      authorizeCoverage(
        {
          phase: 3,
          audit: async (_event, _correlation, _actor, denied) =>
            void world.denials.push(denied),
        },
        session,
        action,
        correlation,
      ),
  };
  const jobStart = new JobStart({
    database,
    orchestration: {
      startJobExecution: async (input) => {
        world.starts.push(input);
        if (world.startFails) throw new Error('The engine is down.');
        return 'execution-1';
      },
    },
    location: '/unused',
    installerBatchConcurrency: null,
    store: () => createJobFileStore({ location: root }),
  });
  service = new UsersService(database, {}, cache, auth, {}, jobStart);
  Reflect.defineMetadata(
    'design:paramtypes',
    [UsersService, AuthService],
    UsersController,
  );
  class AccountRoutesModule {}
  Module({
    controllers: [UsersController],
    providers: [
      { provide: UsersService, useValue: service },
      { provide: AuthService, useValue: auth },
    ],
  })(AccountRoutesModule);
  const moduleRef = await Test.createTestingModule({
    imports: [AccountRoutesModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        const request = context.switchToHttp().getRequest();
        request.correlationId = correlationId;
        request.session = {
          identity: {
            id: world.actor,
            permissionVersion: 1,
            scopeRevision: world.revision,
            grants: [],
            assetCoverage: Object.entries(world.coverage).map(
              ([action, coverage]) => ({ action, coverage }),
            ),
          },
        };
        return true;
      },
    })
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  const log = (line) => world.logs.push(String(line));
  app.useGlobalFilters(
    new ApplicationExceptionFilter({ error: log, warn: log }),
  );
  await app.listen(0, '127.0.0.1');
  origin = `http://127.0.0.1:${app.getHttpServer().address().port}`;
});

after(async () => {
  await app?.close();
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cc-account-routes-'));
  service.previewFiles = new UserPreviewFiles(root);
  world = {
    actor,
    revision: 1,
    coverage: {
      'users:read': 'all',
      'users:write': 'all',
      'users:bulk-actions': 'all',
    },
    scope: {},
    connection: { customer_id: customer, generation: 1 },
    units: ['/A', '/B', '/C'],
    users: new Map(),
    protection: (ids) =>
      ids
        .map((id) => world.users.get(id).facts)
        .filter((facts) => facts !== null),
    now: Date.now(),
    selection: null,
    selectionReads: 0,
    forced: {},
    jobs: new Map(),
    created: [],
    begins: [],
    starts: [],
    startFails: false,
    protectionCalls: [],
    statements: [],
    denials: [],
    logs: [],
  };
});

afterEach(async () => {
  for (const line of world.logs)
    assert.doesNotMatch(line, /example\.org|Person |"\/A|SUSPEND/);
  await rm(root, { recursive: true, force: true });
});

async function call(method, path, body) {
  const response = await fetch(`${origin}/api/users/account-previews${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}
const requestOf = (action, source = key) => ({
  ...source,
  action,
  destination: rules[action]?.destination ?? null,
});
const preview = (action, source, more) =>
  call('POST', '', { ...requestOf(action, source), ...more });
/** One accepted preview. */
async function prepared(action, source) {
  const { status, body } = await preview(action, source);
  assert.equal(status, 201, JSON.stringify(body));
  return userAccountPreviewSchema.parse(body);
}
const rowsOfPreview = async ({ previewId }, query = '?limit=1000') =>
  (await call('GET', `/${previewId}/targets${query}`)).body.targets;
const confirm = ({ previewId, digest }, typedPhrase = null, more = {}) =>
  call('POST', `/${previewId}/confirm`, { digest, typedPhrase, ...more });
const refused = ({ status, body }) => [status, body.reason];
const folders = async (name) => await readdir(join(root, name)).catch(() => []);
const jobFile = async (jobId) =>
  JSON.parse(await readFile(join(root, 'jobs', jobConfigPath(jobId)), 'utf8'));
/** No job row, no job file, and no start. */
async function assertNoJob(message) {
  assert.equal(world.jobs.size, 0, message);
  assert.deepEqual(await folders('jobs'), [], message);
  assert.deepEqual(world.starts, [], message);
}
/** Change one stored file of a preview in place. */
async function rewrite({ previewId }, name, change) {
  const path = join(root, 'previews', previewId, name);
  const value = JSON.parse(await readFile(path, 'utf8'));
  change(value);
  await writeFile(path, JSON.stringify(value));
}
/** Give the person the access of a scoped collection. */
function scopeTo(paths) {
  for (const [action, held] of Object.entries(paths)) {
    world.coverage[action] = 'scoped';
    world.scope[action] = held;
  }
}

test('check 1: each body outside the contract answers 400 and reads nothing', async () => {
  const one = { userId: 'u1' };
  const cases = {
    'no source': { action: 'suspend', destination: null },
    'both sources': { ...requestOf('suspend'), ...one },
    'an edit list': { rows: [one], action: 'suspend', destination: null },
    'a user list': { userIds: ['u1'], action: 'suspend', destination: null },
    'a reset of one user': requestOf('reset-password', one),
    'a reset of a selection': requestOf('reset-password'),
    'an unknown action': requestOf('delete', one),
    'a destination for Suspend': {
      ...requestOf('suspend', one),
      destination: '/B',
    },
    'a move without a destination': {
      ...requestOf('move-org-unit', one),
      destination: null,
    },
    'an extra key': { ...requestOf('suspend', one), schedule: null },
  };
  for (const [name, body] of Object.entries(cases))
    assert.equal((await call('POST', '', body)).status, 400, name);
  assert.deepEqual(world.statements, []);
  assert.equal(world.selectionReads, 0);
  assert.deepEqual(await folders('previews'), []);
});

test('check 2: each action needs users:write, and a selection needs users:bulk-actions', async () => {
  for (const action of USER_ACCOUNT_PREVIEW_ACTIONS)
    for (const [missing, source, status] of [
      ['users:write', key, 403],
      ['users:write', { userId: 'u1' }, 403],
      ['users:bulk-actions', key, 403],
      ['users:bulk-actions', { userId: 'u1' }, null],
    ]) {
      person('u1', rules[action]?.effect);
      select(['u1']);
      const { [missing]: held, ...rest } = world.coverage;
      world.coverage = rest;
      const answer = await preview(action, source);
      world.coverage[missing] = held;
      assert.equal(
        answer.status,
        status ?? (action === 'sign-out' ? 409 : 201),
        `${action} without ${missing}`,
      );
    }
});

test('check 3: Sign out answers 403 without the permission, else 409, and reads no selection', async () => {
  person('u1');
  select(['u1']);
  for (const source of [key, { userId: 'u1' }]) {
    assert.deepEqual(refused(await preview('sign-out', source)), [
      409,
      'job-type-unavailable',
    ]);
    delete world.coverage['users:write'];
    assert.equal((await preview('sign-out', source)).status, 403);
    world.coverage['users:write'] = 'all';
  }
  assert.equal(world.selectionReads, 0);
  assert.deepEqual(world.statements, []);
  assert.deepEqual(await folders('previews'), []);
});

test('checks 4 to 8: each refusal has its status and body and leaves no preview file', async () => {
  person('u1');
  person('u2', { unprotected: true });
  select(['u1']);
  const none = { customer_id: null, generation: null };
  const old = Date.now() - 13 * 60 * MINUTE;
  const expired = { changedAt: new Date(old).toISOString() };
  const cases = [
    [
      'no connection',
      () => (world.connection = none),
      ['suspend'],
      409,
      { reason: 'connection-required' },
    ],
    [
      'a destination outside the scope',
      () => scopeTo({ 'users:write': ['/A'] }),
      ['move-org-unit'],
      400,
      { reason: 'destination-outside-scope', orgUnitPath: '/B' },
    ],
    [
      'a destination without a live row',
      () => (world.units = ['/A']),
      ['move-org-unit'],
      409,
      { reason: 'destination-not-found' },
    ],
    [
      'no selection',
      () => (world.selection = null),
      ['suspend'],
      422,
      { reason: 'nothing-selected' },
    ],
    [
      'an exception alone',
      () => select(['u1'], { exceptions: ['u1'] }),
      ['suspend'],
      422,
      { reason: 'nothing-selected' },
    ],
    [
      'an expired selection',
      () => select(['u1'], expired),
      ['suspend'],
      409,
      {
        reason: 'selection-expired',
        expiredAt: new Date(old + 12 * 60 * MINUTE).toISOString(),
      },
    ],
    [
      '100,001 users',
      () => select(Array.from({ length: 100_001 }, (_, i) => `x${i}`)),
      ['suspend'],
      422,
      { reason: 'selection-too-large', limit: 100_000 },
    ],
    [
      'an unknown user',
      () => undefined,
      ['suspend', { userId: 'x' }],
      404,
      { reason: 'user-not-found' },
    ],
    [
      'a user without a protection row',
      () => undefined,
      ['suspend', { userId: 'u2' }],
      404,
      { reason: 'user-not-found' },
    ],
  ];
  const start = { ...world, coverage: { ...world.coverage } };
  for (const [name, arrange, request, status, body] of cases) {
    Object.assign(world, start, { coverage: { ...start.coverage }, scope: {} });
    arrange();
    assert.deepEqual(await preview(...request), { status, body }, name);
  }
  assert.deepEqual(await folders('previews'), []);
  Object.assign(world, start, { coverage: { ...start.coverage }, scope: {} });
  select(Array.from({ length: 100_000 }, (_, i) => `x${i}`));
  assert.equal((await prepared('suspend')).outside, 100_000);
});

test('the first failed check gives the answer when two checks fail', async () => {
  const move = requestOf('move-org-unit');
  const noWrite = () => delete world.coverage['users:write'];
  const noConnection = () =>
    (world.connection = { customer_id: null, generation: null });
  const outside = () => scopeTo({ 'users:write': ['/A'] });
  const noUnit = () => (world.units = ['/A']);
  const cases = [
    ['1 and 2', { ...move, destination: null }, [noWrite], 400, undefined],
    ['2 and 3', requestOf('sign-out'), [noWrite], 403, undefined],
    [
      '3 and 4',
      requestOf('sign-out'),
      [noConnection],
      409,
      'job-type-unavailable',
    ],
    ['4 and 5', move, [noConnection, outside], 409, 'connection-required'],
    ['5 and 6', move, [outside, noUnit], 400, 'destination-outside-scope'],
    ['6 and 7', move, [noUnit], 409, 'destination-not-found'],
    [
      '6 and 8',
      requestOf('move-org-unit', { userId: 'x' }),
      [noUnit],
      409,
      'destination-not-found',
    ],
  ];
  const { connection, units, coverage } = world;
  for (const [name, body, causes, status, reason] of cases) {
    Object.assign(world, {
      connection,
      units,
      coverage: { ...coverage },
      scope: {},
    });
    for (const cause of causes) cause();
    assert.deepEqual(
      refused(await call('POST', '', body)),
      [status, reason],
      `checks ${name}`,
    );
  }
  assert.deepEqual(await folders('previews'), []);
});

test('the rules of each open action hold for a selection', async () => {
  for (const action of openActions) {
    const { effect, none, reason, values, phrase } = rules[action];
    world.users.clear();
    world.jobs.clear();
    // The person may write /C, but holds no bulk right there.
    scopeTo({
      'users:write': ['/A', '/B', '/C'],
      'users:bulk-actions': ['/A', '/B'],
    });
    person('admin', { ...effect, role: 'delegated' });
    person('connection', { ...effect, connection: true });
    person('far', { ...effect, org_unit_path: '/C' });
    if (none) person('none', { ...none, role: 'super' });
    person('plain', effect);
    person('unseen', { ...effect, unprotected: true });
    select([...world.users.keys(), 'plain']);
    const summary = await prepared(action);
    const administrator = action === 'reactivate' ? null : 'delegated';
    assert.deepEqual(
      {
        source: summary.source,
        selected: summary.selected,
        proposed: summary.proposed,
        excluded: summary.excluded,
        outside: summary.outside,
        googleAdministrators: summary.googleAdministrators,
      },
      {
        source: 'selection',
        selected: none ? 6 : 5,
        proposed: 2,
        excluded: none ? 4 : 3,
        outside: 1,
        googleAdministrators: administrator ? 1 : 0,
      },
      action,
    );
    const rows = await rowsOfPreview(summary);
    const facts = Object.fromEntries(
      rows.map((row) => [
        row.userId,
        [row.reason, row.googleRole, row.currentValue, row.newValue],
      ]),
    );
    const [before, next] = values;
    assert.deepEqual(
      facts,
      {
        admin: [null, administrator, before, next],
        connection: ['connection-account', null, before, null],
        far: [
          'outside-write-scope',
          null,
          action === 'move-org-unit' ? '/C' : before,
          null,
        ],
        ...(none
          ? {
              none: [
                reason,
                action === 'reactivate' ? null : 'super',
                next,
                null,
              ],
            }
          : {}),
        plain: [null, null, before, next],
      },
      action,
    );
    const first = await confirm(summary, phrase);
    assert.equal(first.status, 201, action);
    assert.deepEqual(
      await confirm(summary, phrase),
      { status: 200, body: first.body },
      action,
    );
    const { data } = await jobFile(first.body.jobId);
    assert.deepEqual(
      data.users.flatMap((item) => Object.keys(item)),
      ['admin', 'plain'],
      action,
    );
  }
});

test('the rules of each open action hold for one user', async () => {
  for (const action of openActions) {
    const { effect, none, reason, values } = rules[action];
    world.jobs.clear();
    // One user needs users:write alone. The bulk right covers no path here.
    scopeTo({ 'users:write': ['/A', '/B'], 'users:bulk-actions': [] });
    person('plain', effect);
    person('admin', { ...effect, role: 'super' });
    person('connection', { ...effect, connection: true });
    person('far', { ...effect, org_unit_path: '/C' });
    const counts = async (userId) => {
      const summary = await prepared(action, { userId });
      const [row] = await rowsOfPreview(summary);
      assert.equal(summary.source, 'one-user');
      assert.deepEqual([summary.selected, summary.outside], [1, 0]);
      return [summary.proposed, summary.googleAdministrators, row.reason];
    };
    assert.deepEqual(await counts('plain'), [1, 0, null], action);
    assert.deepEqual(
      await counts('admin'),
      [1, action === 'reactivate' ? 0 : 1, null],
      action,
    );
    assert.deepEqual(await counts('connection'), [0, 0, 'connection-account']);
    assert.deepEqual(await counts('far'), [0, 0, 'outside-write-scope']);
    if (none) {
      person('none', none);
      assert.deepEqual(await counts('none'), [0, 0, reason], action);
    }
    const summary = await prepared(action, { userId: 'plain' });
    assert.deepEqual(refused(await confirm(summary, 'SUSPEND')), [
      422,
      'phrase-mismatch',
    ]);
    const first = await confirm(summary);
    assert.equal(first.status, 201, action);
    assert.deepEqual(await confirm(summary), { ...first, status: 200 });
    const { options, data } = await jobFile(first.body.jobId);
    assert.deepEqual(options, { source: 'one-user', action, roundSize: 100 });
    assert.deepEqual(data.users, [
      {
        plain: {
          primaryEmail: 'plain@example.org',
          action,
          before: values[0],
          after: values[1],
        },
      },
    ]);
  }
});

test('the first matching reason excludes a user, and the suspended flag alone decides', async () => {
  scopeTo({ 'users:write': ['/A', '/B'], 'users:bulk-actions': ['/A', '/B'] });
  const outside = { org_unit_path: '/C' };
  const reasonFor = async (action, facts) => {
    person('u1', facts);
    return (await rowsOfPreview(await prepared(action, { userId: 'u1' })))[0]
      .reason;
  };
  for (const action of openActions) {
    const { none, reason } = rules[action];
    assert.equal(
      await reasonFor(action, { ...none, ...outside, connection: true }),
      'outside-write-scope',
      action,
    );
    assert.equal(
      await reasonFor(action, { ...none, connection: true }),
      'connection-account',
      action,
    );
    if (none) assert.equal(await reasonFor(action, none), reason, action);
  }
  // An archived user and a suspension reason change neither answer.
  const status = { archived: true, suspension_reason: 'ADMIN' };
  assert.equal(await reasonFor('suspend', status), null);
  assert.equal(await reasonFor('reactivate', status), 'already-active');
  // Paths compare exactly.
  assert.equal(await reasonFor('move-org-unit', { org_unit_path: '/A' }), null);
  world.units.push('/a');
  world.scope['users:write'].push('/a');
  const { body } = await preview(
    'move-org-unit',
    { userId: 'u1' },
    { destination: '/a' },
  );
  assert.equal(body.proposed, 1);
});

test('the counts equal states 03, 07, and 09 of the approved screens', async () => {
  const seen = ['/Students', '/Staff/High School'];
  scopeTo({
    'users:read': seen,
    'users:write': seen,
    'users:bulk-actions': seen,
  });
  const at = { org_unit_path: '/Students' };
  person('adam', { ...at, suspended: true, role: 'delegated' });
  person('bianca', { ...at, suspended: true });
  person('alan', { ...at, connection: true, role: 'super' });
  person('aaron', { ...at, role: 'delegated' });
  for (let i = 0; i < 19; i += 1) person(`student${i}`, at);
  person('left1', { org_unit_path: '/Alumni' });
  person('left2', { org_unit_path: '/Alumni' });
  select([...world.users.keys()]);
  const counts = ({ selected, proposed, excluded, outside, ...rest }) => [
    selected,
    proposed,
    excluded,
    outside,
    rest.googleAdministrators,
  ];
  const suspend = await prepared('suspend');
  assert.deepEqual(counts(suspend), [25, 20, 5, 2, 1]);
  const rows = await rowsOfPreview(suspend);
  assert.equal(rows.length, 23);
  assert.doesNotMatch(JSON.stringify(rows), /left|Alumni/);
  // An excluded administrator keeps the role in the row and leaves the count.
  assert.deepEqual(
    rows
      .filter((row) => row.googleRole)
      .map((row) => [row.userId, row.googleRole, row.reason]),
    [
      ['adam', 'delegated', 'already-suspended'],
      ['alan', 'super', 'connection-account'],
      ['aaron', 'delegated', null],
    ],
  );
  assert.deepEqual(
    counts(await prepared('require-password-change')),
    [25, 22, 3, 2, 2],
  );
  world.users.clear();
  world.units = seen;
  for (let i = 0; i < 4; i += 1) person(`mover${i}`, at);
  for (let i = 0; i < 2; i += 1)
    person(`settled${i}`, { org_unit_path: '/Staff/High School' });
  select([...world.users.keys()]);
  const { body: move } = await preview('move-org-unit', key, {
    destination: '/Staff/High School',
  });
  assert.deepEqual(counts(move), [6, 4, 2, 0, 0]);
});

test('a protection answer without the user counts the user as unseen, and an error stops the preview', async () => {
  person('u1');
  person('u2');
  const stranger = { ...world.users.get('u2').facts, user_id: 'stranger' };
  const { protection } = world;
  for (const action of openActions) {
    person('u1', rules[action].effect);
    person('u2', rules[action].effect);
    for (const [name, answer] of [
      ['no row', () => []],
      ['a row of another user', () => [stranger]],
    ]) {
      world.protection = answer;
      select(['u1']);
      const summary = await prepared(action);
      assert.deepEqual(
        [summary.proposed, summary.excluded, summary.outside],
        [0, 1, 1],
        `${action}: ${name}`,
      );
      assert.deepEqual(await rowsOfPreview(summary), []);
      assert.deepEqual(refused(await preview(action, { userId: 'u1' })), [
        404,
        'user-not-found',
      ]);
    }
    world.protection = (ids) => protection(ids.filter((id) => id !== 'u1'));
    select(['u1', 'u2']);
    const mixed = await prepared(action);
    assert.deepEqual([mixed.proposed, mixed.outside], [1, 1], action);
    assert.doesNotMatch(JSON.stringify(await rowsOfPreview(mixed)), /u1/);
  }
  const kept = await folders('previews');
  for (const code of ['42501', '22023', undefined])
    for (const source of [key, { userId: 'u1' }]) {
      world.forced = { 'cc.user_protection': sqlError(code) };
      assert.deepEqual(refused(await preview('suspend', source)), [
        503,
        'user-preview-unavailable',
      ]);
    }
  assert.deepEqual(await folders('previews'), kept);
});

test('a selection of 2,500 users makes three protection calls and pages each frozen row', async () => {
  for (let i = 0; i < 2500; i += 1)
    person(`u${String(i).padStart(4, '0')}`, {
      suspended: i % 5 === 0,
      connection: i === 2499,
    });
  select([...world.users.keys()]);
  const summary = await prepared('suspend');
  assert.deepEqual(world.protectionCalls, [1000, 1000, 500]);
  assert.deepEqual((await folders(`previews/${summary.previewId}`)).sort(), [
    'summary.json',
    'targets0.json',
    'targets1.json',
    'targets2.json',
  ]);
  const all = [...world.users.keys()];
  const excluded = all.filter((_, i) => i % 5 === 0 || i === 2499);
  const expected = {
    all,
    excluded,
    proposed: all.filter((id) => !excluded.includes(id)),
  };
  assert.deepEqual([summary.proposed, summary.excluded], [1999, 501]);
  for (const [view, ids] of Object.entries(expected))
    for (const limit of [400, 1000]) {
      const read = [];
      let cursor = null;
      do {
        const { body } = await call(
          'GET',
          `/${summary.previewId}/targets?view=${view}&limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`,
        );
        assert.ok(body.targets.length <= limit);
        read.push(...body.targets.map((row) => row.userId));
        cursor = body.nextCursor;
      } while (cursor !== null);
      assert.deepEqual(read, ids, `${view} by ${limit}`);
    }
  assert.equal((await rowsOfPreview(summary, '')).length, 100);
  for (const query of [
    'view=unseen',
    'view=',
    'cursor=-1',
    'cursor=0:1',
    'cursor=123456',
    'cursor=',
    'limit=0',
    'limit=1001',
    'disposition=proposed',
  ])
    assert.equal(
      (await call('GET', `/${summary.previewId}/targets?${query}`)).status,
      400,
      query,
    );
});

test('the summary holds its creator, access, connection, counts, and an expiry on the database clock', async () => {
  person('u1');
  select(['u1']);
  world.now = Date.now() - 5 * MINUTE;
  world.revision = 7;
  const summary = await prepared('suspend');
  const stored = JSON.parse(
    await readFile(
      join(root, 'previews', summary.previewId, 'summary.json'),
      'utf8',
    ),
  );
  assert.deepEqual(stored, {
    kind: 'user-account-preview',
    createdBy: actor,
    permissionVersion: 1,
    scopeRevision: 7,
    customerId: customer,
    generation: 1,
    preview: summary,
    files: [{ proposed: 1, excluded: 0 }],
  });
  assert.equal(Date.parse(summary.preparedAt), world.now);
  assert.equal(Date.parse(summary.expiresAt), world.now + 15 * MINUTE);
  assert.deepEqual(await call('GET', `/${summary.previewId}`), {
    status: 200,
    body: summary,
  });
});

test('each check of the two reads runs in its order and before a target file opens', async () => {
  person('u1');
  const summary = await prepared('suspend', { userId: 'u1' });
  // A read that opens this file answers 503.
  await rm(join(root, 'previews', summary.previewId, 'targets0.json'));
  const reads = async (id = summary.previewId) => {
    const answers = [
      await call('GET', `/${id}`),
      await call('GET', `/${id}/targets`),
    ];
    assert.deepEqual(answers[0], answers[1]);
    return refused(answers[0]);
  };
  const expired = Date.parse(summary.expiresAt);
  world.now = expired;
  assert.deepEqual(await reads(), [410, 'preview-expired']);
  world.revision = 2;
  assert.deepEqual(await reads(), [409, 'scope-changed']);
  world.connection = { customer_id: 'C7654321', generation: 1 };
  assert.deepEqual(await reads(), [404, 'preview-not-found']);
  world.connection = { customer_id: customer, generation: 1 };
  world.actor = otherPerson;
  assert.deepEqual(await reads(), [404, 'preview-not-found']);
  world.actor = actor;
  assert.deepEqual(await reads('33333333-3333-4333-8333-333333333333'), [
    404,
    'preview-not-found',
  ]);
  delete world.coverage['users:write'];
  assert.equal((await reads())[0], 403);
  world.coverage['users:write'] = 'all';
  world.revision = 1;
  // A preview with a job stays readable after its expiry.
  const jobId = userCategoryJobId(summary.previewId);
  world.jobs.set(jobId, { jobId, displayId: 'UAC-101' });
  assert.equal((await call('GET', `/${summary.previewId}`)).status, 200);
  assert.equal((await call('GET', '/not-a-preview')).status, 400);
});

test('a category plan and a value preview give the 404 of a missing preview', async () => {
  person('u1');
  const summary = await prepared('suspend', { userId: 'u1' });
  const path = join(root, 'previews', summary.previewId, 'summary.json');
  const { kind: _kind, ...other } = JSON.parse(await readFile(path, 'utf8'));
  for (const stored of [other, { ...other, kind: 'category-plan' }]) {
    await writeFile(path, JSON.stringify(stored));
    for (const answer of [
      await call('GET', `/${summary.previewId}`),
      await call('GET', `/${summary.previewId}/targets`),
      await confirm(summary),
    ])
      assert.deepEqual(answer, {
        status: 404,
        body: { reason: 'preview-not-found' },
      });
  }
  await assertNoJob();
});

test('a confirm of another person or another customer answers 404 before each permission', async () => {
  person('u1');
  const summary = await prepared('suspend', { userId: 'u1' });
  const missing = { status: 404, body: { reason: 'preview-not-found' } };
  world.connection = { customer_id: 'C7654321', generation: 1 };
  assert.deepEqual(await confirm(summary), missing);
  world.connection = { customer_id: customer, generation: 1 };
  world.actor = otherPerson;
  world.coverage = {};
  assert.deepEqual(await confirm(summary), missing);
  world.actor = actor;
  assert.equal((await confirm(summary)).status, 403);
  assert.deepEqual(world.begins, []);
  await assertNoJob();
});

test('a confirm of a selection needs users:bulk-actions', async () => {
  person('u1');
  select(['u1']);
  const summary = await prepared('suspend');
  delete world.coverage['users:bulk-actions'];
  assert.equal((await confirm(summary, 'SUSPEND')).status, 403);
  assert.deepEqual(world.begins, []);
  await assertNoJob();
});

test('each outcome of begin has its status and body, and a refusal leaves no job', async () => {
  person('u1');
  const summary = await prepared('move-org-unit', { userId: 'u1' });
  const { expiresAt } = summary;
  const table = {
    'not-found': [404, { reason: 'preview-not-found' }],
    forbidden: [403, { reason: 'forbidden' }],
    'scope-changed': [409, { reason: 'scope-changed' }],
    'preview-expired': [410, { reason: 'preview-expired', expiresAt }],
    'preview-changed': [409, { reason: 'preview-changed' }],
    'phrase-mismatch': [422, { reason: 'phrase-mismatch' }],
    'nothing-to-update': [422, { reason: 'nothing-to-update' }],
    'connection-changed': [409, { reason: 'connection-changed' }],
    'destination-outside-scope': [
      400,
      { reason: 'destination-outside-scope', orgUnitPath: '/B' },
    ],
    'destination-not-found': [409, { reason: 'destination-not-found' }],
    'category-changed': [503, { reason: 'user-preview-unavailable' }],
  };
  for (const [outcome, [status, body]] of Object.entries(table)) {
    world.forced = {
      'cc.begin_user_account_confirm': [{ result: { outcome } }],
    };
    assert.deepEqual(await confirm(summary), { status, body }, outcome);
    await assertNoJob(outcome);
  }
  world.forced = {};
  assert.equal((await confirm(summary)).status, 201);
  assert.equal(world.starts.length, 1);
});

test('begin takes the preview, the digest answer, and the trimmed phrase of the request', async () => {
  person('u1');
  select(['u1']);
  const summary = await prepared('suspend');
  const other = await prepared('require-password-change');
  const cases = [
    [null, 'phrase-mismatch', null],
    ['', 'phrase-mismatch', ''],
    ['suspend', 'phrase-mismatch', 'suspend'],
    ['SIGN OUT', 'phrase-mismatch', 'SIGN OUT'],
  ];
  for (const [phrase, reason, sent] of cases) {
    assert.deepEqual(refused(await confirm(summary, phrase)), [422, reason]);
    assert.equal(world.begins.at(-1).phrase, sent);
  }
  for (const digest of [other.digest, 'a'.repeat(64)]) {
    assert.deepEqual(refused(await confirm(summary, 'SUSPEND', { digest })), [
      409,
      'preview-changed',
    ]);
  }
  for (const body of [{ digest: 'x' }, { typedPhrase: 1 }, { extra: true }])
    assert.equal((await confirm(summary, 'SUSPEND', body)).status, 400);
  await assertNoJob();
  assert.equal((await confirm(summary, '  SUSPEND ')).status, 201);
  assert.deepEqual(world.begins.at(-1), {
    createdBy: actor,
    permissionVersion: 1,
    scopeRevision: 1,
    source: 'selection',
    action: 'suspend',
    destination: null,
    expiresAt: summary.expiresAt,
    digestMatches: true,
    hasProposed: true,
    phrase: 'SUSPEND',
  });
  // An empty text for an action without a phrase stays a text.
  assert.equal((await confirm(other, ' ')).status, 422);
  assert.equal(world.begins.at(-1).phrase, '');
});

test('the digest covers the source, the action, the destination, the reason, and both values', async () => {
  person('u1');
  select(['u1']);
  const summary = await prepared('move-org-unit');
  const [row] = await rowsOfPreview(summary);
  const digests = [
    [summary, row],
    [{ ...summary, source: 'one-user' }, row],
    [{ ...summary, action: 'suspend' }, row],
    [{ ...summary, destination: '/C' }, row],
    [summary, { ...row, reason: 'connection-account' }],
    [summary, { ...row, currentValue: '/C' }],
    [summary, { ...row, newValue: '/C' }],
  ].map(([request, changed]) => accountPreviewDigest(request, [changed]));
  assert.equal(digests[0], summary.digest);
  assert.equal(new Set(digests).size, digests.length);
  // A stored file that differs from the digest never becomes a job.
  await rewrite(summary, 'targets0.json', ([stored]) => {
    stored.newValue = '/C';
  });
  assert.deepEqual(refused(await confirm(summary)), [
    503,
    'user-preview-unavailable',
  ]);
  // Begin takes the access lock, so the API reads and tests each target file before it.
  assert.deepEqual(world.begins, []);
  const moved = await prepared('move-org-unit');
  await rewrite(moved, 'summary.json', (stored) => {
    stored.preview.destination = '/C';
  });
  assert.equal((await confirm(moved)).status, 503);
  await assertNoJob();
});

test('SQLSTATE 42501 answers 403 at each step of the confirm and leaves no job', async () => {
  person('u1');
  const summary = await prepared('suspend', { userId: 'u1' });
  for (const step of [
    'cc.user_attribute_writer',
    'cc.begin_user_account_confirm',
    'cc.create_job',
    'cc.finish_user_account_confirm',
  ]) {
    world.forced = { [step]: sqlError('42501') };
    assert.deepEqual(refused(await confirm(summary)), [403, 'forbidden'], step);
    await assertNoJob(step);
  }
  world.forced = {
    'cc.finish_user_account_confirm': [{ result: { outcome: 'other' } }],
  };
  assert.equal((await confirm(summary)).status, 503);
  await assertNoJob();
});

test('SQLSTATE 23505 answers the job that exists, or 503 for an abandoned job', async () => {
  person('u1');
  const summary = await prepared('suspend', { userId: 'u1' });
  const jobId = userCategoryJobId(summary.previewId);
  world.forced = {
    'cc.begin_user_account_confirm': [{ result: { outcome: 'ready' } }],
    'cc.create_job': sqlError('23505'),
  };
  assert.deepEqual(refused(await confirm(summary)), [
    503,
    'user-preview-unavailable',
  ]);
  world.jobs.set(jobId, { jobId, displayId: 'UAC-107' });
  assert.deepEqual(await confirm(summary), {
    status: 200,
    body: { jobId, displayId: 'UAC-107' },
  });
  assert.deepEqual(await folders('jobs'), []);
  assert.deepEqual(world.starts, []);
});

test('the job holds each proposed user once, with the path and the name of the confirm time', async () => {
  person('u1', { org_unit_path: '/A' });
  person('u2', { org_unit_path: '/C' });
  person('u3', { org_unit_path: '/B' });
  person('u4', { unprotected: true });
  select(['u1', 'u2', 'u1', 'u3', 'u4', 'x', 'x']);
  const summary = await prepared('move-org-unit');
  assert.deepEqual(
    [summary.selected, summary.proposed, summary.outside],
    [5, 2, 2],
  );
  // The user moved and changed the name after the preview.
  person('u1', { org_unit_path: '/D', full_name: 'New name' });
  const { status, body } = await confirm(summary);
  assert.equal(status, 201);
  assert.deepEqual(world.created, [
    {
      type: 'userAccountAction',
      count: 2,
      paths: ['/D', '/B', '/C'],
      action: 'move-org-unit',
    },
  ]);
  const { type, options, data } = await jobFile(body.jobId);
  assert.equal(type, 'userAccountAction');
  assert.deepEqual(options, {
    source: 'selection',
    action: 'move-org-unit',
    roundSize: 100,
  });
  for (const item of data.users) userAccountJobItemSchema.parse(item);
  const entry = (id, before) => ({
    [id]: {
      primaryEmail: `${id}@example.org`,
      action: 'move-org-unit',
      before,
      after: '/B',
    },
  });
  assert.deepEqual(data, {
    users: [entry('u1', '/A'), entry('u2', '/C')],
    recorded: {
      u1: { orgUnitPath: '/D', name: 'New name' },
      u2: { orgUnitPath: '/C', name: 'Person u2' },
    },
  });
  assert.equal(body.jobId, userCategoryJobId(summary.previewId));
  assert.deepEqual(
    world.starts.map((start) => start.jobId),
    [body.jobId],
  );
});

test('the action list without users:read answers 403, records the denial, and reads nothing', async () => {
  person('u1');
  delete world.coverage['users:read'];
  const response = await fetch(`${origin}/api/users/u1/account-actions`);
  assert.equal(response.status, 403);
  assert.deepEqual(world.denials, ['users:read']);
  assert.deepEqual(world.statements, []);
});

test('the action list gives 404 for a protection answer without the user, and 503 for an error', async () => {
  person('u1');
  const read = async () => {
    const response = await fetch(`${origin}/api/users/u1/account-actions`);
    return { status: response.status, body: await response.json() };
  };
  const { status, body } = await read();
  assert.equal(status, 200);
  assert.equal(body.actions.length, 5);
  const stranger = { ...world.users.get('u1').facts, user_id: 'stranger' };
  for (const answer of [[], [stranger]]) {
    world.protection = () => answer;
    assert.deepEqual(await read(), {
      status: 404,
      body: { reason: 'user-not-found' },
    });
  }
  world.forced = { 'cc.user_protection': sqlError('42501') };
  assert.deepEqual(refused(await read()), [503, 'user-preview-unavailable']);
});

test('a failed start answers 503, keeps the job, and never abandons it', async () => {
  person('u1');
  const summary = await prepared('suspend', { userId: 'u1' });
  world.startFails = true;
  assert.equal((await confirm(summary)).status, 503);
  assert.equal(world.jobs.size, 1);
  assert.ok(!world.statements.some((text) => text.includes('cc.abandon_job')));
  const [job] = world.jobs.values();
  assert.deepEqual(await confirm(summary), { status: 200, body: job });
  assert.equal(world.starts.length, 1);
});
