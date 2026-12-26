import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import esbuild from 'esbuild';
import { exportPath, jobConfigPath } from '@campus/job-files';

/**
 * The two user export routes (card S5-B5), through the real controller, service, request schema,
 * job option schema, permission check, and exception filter. SQL doubles answer each statement by
 * its text, and a cache, a file store, a job start seam, and the categories read are doubles. The
 * real statements run in `deployment/postgres/user-export-routes.integration.mjs`.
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
const {
  Module,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

const actor = '11111111-1111-4111-8111-111111111111';
const correlationId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const customer = 'C0123456';
const tabId = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const executionOne = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const executionTwo = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_LIMIT = 50_000;
const SELECTION_MS = 12 * 60 * 60 * 1000;
const CATEGORY = {
  schemaId: 'sch-Family',
  schemaName: 'Family',
  displayName: 'Family',
  etag: 'etag-1',
  fields: [
    {
      fieldId: 'fld-Contact',
      fieldName: 'Contact',
      displayName: 'Contact',
      fieldType: 'STRING',
      multiValued: false,
      indexed: true,
      readAccessType: 'ADMINS_AND_SELF',
      numericIndexingSpec: null,
      holders: 1,
    },
  ],
  holders: 1,
  readAt: null,
};
const CATEGORIES = { categories: [CATEGORY], limits: null, observedAt: null };

const userOf = (number) => String(10n ** 20n + BigInt(number));
const requestOf = (over = {}) => ({
  gridId: 'users',
  tabId,
  purpose: 'edit',
  sort: { field: 'fullName', direction: 'asc' },
  columns: [],
  ...over,
});
const reportRequest = (over = {}) =>
  requestOf({
    purpose: 'report',
    columns: ['fullName', 'attr:Family.Contact'],
    ...over,
  });

let world;
let app;
let origin;
let service;
let users;
let auth;
let UsersService;
let UserExports;
let AuthService;
let AuthGuard;
let UserExportsController;
let ApplicationExceptionFilter;
let DefiniteOrchestrationUnavailable;

/** The answer rows of the two SQL functions, by the statement text. */
function rowsOf(kind, text, values) {
  if (text.includes('cc.create_user_export_job')) {
    world.createCalls.push({ kind, text, values });
    if (world.createThrows) throw world.createThrows;
    return [{ result: world.createAnswer(values) }];
  }
  if (text.includes('cc.abandon_job')) {
    world.abandons.push({ values });
    if (world.abandonThrows) throw world.abandonThrows;
    return [{ result: true }];
  }
  if (text.includes('cc.read_user_export_execution')) {
    world.fileReads.push({ text, values });
    if (world.fileThrows) throw world.fileThrows;
    return world.fileAnswer === null || world.fileAnswer === undefined
      ? []
      : [{ result: world.fileAnswer }];
  }
  if (text.includes('SELECT u.user_id') && text.includes('LIMIT')) {
    world.idsReads += 1;
    world.idsLimit = values[values.length - 1];
    world.idsText = text;
    if (world.idsThrows) throw world.idsThrows;
    return world.ids.map((id) => ({ user_id: id }));
  }
  throw new Error(`No answer for ${text}`);
}

function defaultCreateAnswer(values) {
  return {
    outcome: 'created',
    receipt: {
      jobId: values[3],
      displayId: 'EXP-001',
      status: 'accepted',
      rows: world.ids.length - world.omittedCount,
      omittedCount: world.omittedCount,
    },
    users: world.kept ?? world.ids,
    recorded: world.recorded,
    batchSize: 1000,
    createdAt: world.createdAt,
    batchConcurrency: 4,
  };
}

before(async () => {
  const [
    controller,
    exportsModule,
    usersModule,
    security,
    guard,
    authModule,
    action,
  ] = await Promise.all([
    import('./user-exports.controller.ts'),
    import('./user-exports.ts'),
    import('./users.service.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('../auth/auth.service.ts'),
    import('../auth/authorize-action.ts'),
    import('../jobs/job-start.ts'),
  ]);
  ({ DefiniteOrchestrationUnavailable } = await import('../jobs/job-start.ts'));
  ({ UserExportsController } = controller);
  UserExports = exportsModule.UserExports;
  ({ UsersService } = usersModule);
  ({ ApplicationExceptionFilter } = security);
  ({ AuthGuard } = guard);
  ({ AuthService } = authModule);
  const { authorizeCoverage } = action;
  users = {
    sync: async () => {
      world.order.push('sync');
      world.syncs += 1;
      if (world.syncThrows) throw world.syncThrows;
      return world.sync;
    },
    readScope: async () => {
      world.order.push('scope');
      world.scopes += 1;
      if (world.scopeThrows) throw world.scopeThrows;
      return world.scope;
    },
    attributeCategories: async () => {
      world.order.push('categories');
      world.categoriesReads += 1;
      world.categoriesDuringTx = world.tx.begin;
      if (world.categoriesThrows) throw world.categoriesThrows;
      return world.categories;
    },
  };
  auth = {
    authorizeCoverage: (session, actionName, correlation) => {
      world.coverageChecks.push(actionName);
      world.order.push(`coverage ${actionName}`);
      return authorizeCoverage(
        {
          phase: 3,
          audit: async (_event, _correlation, _actor, denied) =>
            void world.denials.push(denied),
        },
        session,
        actionName,
        correlation,
      );
    },
  };
  const database = {
    connection: {
      query: async (text, values) => ({
        rows: rowsOf('connection', text, values ?? []),
      }),
    },
    transaction: async (run) => {
      world.tx.begin += 1;
      world.order.push('begin');
      try {
        const answer = await run({
          query: async (text, values) => ({
            rows: rowsOf('transaction', text, values ?? []),
          }),
        });
        world.tx.commit += 1;
        world.order.push('commit');
        return answer;
      } catch (error) {
        world.tx.rollback += 1;
        world.order.push('rollback');
        throw error;
      }
    },
  };
  const cache = {
    get: async (key) => {
      world.order.push('selection');
      world.selectionKeys.push(key);
      return world.selection;
    },
  };
  const files = {
    readJson: async (path, maxBytes) => {
      world.fileCalls.push(['readJson', path, maxBytes]);
      if (world.filesDown) throw new Error('The store is down.');
      return world.config;
    },
    exists: async (path) => {
      world.fileCalls.push(['exists', path]);
      if (world.filesDown) throw new Error('The store is down.');
      return world.fileExists;
    },
    size: async (path) => {
      world.fileCalls.push(['size', path]);
      if (world.filesDown) throw new Error('The store is down.');
      return world.size;
    },
    openRead: async (path) => {
      world.fileCalls.push(['openRead', path]);
      if (world.filesDown) throw new Error('The store is down.');
      return (async function* () {
        yield Buffer.from(world.body);
      })();
    },
  };
  const launch = {
    launch: async (creation, input) => {
      world.launched.push({ creation, input });
      world.order.push('launch');
      if (world.launchThrows) throw world.launchThrows;
      return {
        jobId: creation.jobId,
        displayId: creation.displayId,
        kestraExecutionId: 'exec-1',
      };
    },
  };
  service = new UserExports(database, cache, files, launch, users, 12);
  Reflect.defineMetadata(
    'design:paramtypes',
    [UsersService, UserExports, AuthService],
    UserExportsController,
  );
  class UserExportRoutesModule {}
  Module({
    controllers: [UserExportsController],
    providers: [
      { provide: UsersService, useValue: users },
      { provide: UserExports, useValue: service },
      { provide: AuthService, useValue: auth },
    ],
  })(UserExportRoutesModule);
  const moduleRef = await Test.createTestingModule({
    imports: [UserExportRoutesModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        const request = context.switchToHttp().getRequest();
        request.correlationId = correlationId;
        request.session = {
          identity: {
            id: world.sessionActor,
            permissionVersion: 1,
            scopeRevision: 1,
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
  const log = (line) => {
    world.logs.push(String(line));
    if (process.env.DEBUG_RT) console.error(String(line));
  };
  app.useGlobalFilters(
    new ApplicationExceptionFilter({ error: log, warn: log }),
  );
  await app.listen(0, '127.0.0.1');
  origin = `http://127.0.0.1:${app.getHttpServer().address().port}`;
});

after(async () => {
  await app?.close();
});

beforeEach(() => {
  world = {
    sessionActor: actor,
    coverage: {
      'users:read': 'all',
      'users:bulk-actions': 'all',
      'users:export': 'all',
    },
    scope: { coverage: 'all' },
    sync: {
      customerId: customer,
      generation: 1,
      status: 'ready',
      observedAt: null,
      userCount: 3,
      failure: null,
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
    syncThrows: null,
    scopeThrows: null,
    categories: CATEGORIES,
    categoriesReads: 0,
    categoriesThrows: null,
    categoriesDuringTx: null,
    selection: null,
    selectionKeys: [],
    ids: [userOf(1), userOf(2), userOf(3)],
    idsReads: 0,
    idsLimit: null,
    idsText: '',
    idsThrows: null,
    kept: null,
    recorded: { [userOf(1)]: { orgUnitPath: '/Schools/A' } },
    omittedCount: 0,
    createdAt: new Date().toISOString(),
    createCalls: [],
    createThrows: null,
    createAnswer: defaultCreateAnswer,
    abandons: [],
    abandonThrows: null,
    launched: [],
    launchThrows: null,
    tx: { begin: 0, commit: 0, rollback: 0 },
    order: [],
    coverageChecks: [],
    denials: [],
    syncs: 0,
    scopes: 0,
    fileReads: [],
    fileAnswer: {
      jobId: '33333333-3333-4333-8333-333333333333',
      visible: true,
      folder: 'folder-1',
      execution: { number: 1, executionId: executionOne, status: 'completed' },
    },
    fileThrows: null,
    fileCalls: [],
    fileExists: true,
    size: 5,
    body: 'csv\n1',
    config: { options: { purpose: 'edit' } },
    filesDown: false,
    logs: [],
  };
});

/** One request to the test server. */
async function call(method, path, { body } = {}) {
  const response = await fetch(`${origin}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, text, json };
}

const post = (body) => call('POST', '/api/users/exports', { body });
const download = (displayId, query = '') =>
  call('GET', `/api/users/exports/${displayId}/file${query}`);
const selectionOf = (
  additions = [userOf(1)],
  changedAt = new Date().toISOString(),
) =>
  JSON.stringify({
    terms: [],
    additions,
    exceptions: [],
    changedAt,
  });

/** No row, no publication, no job file, and no start. */
function assertNothingStarted() {
  assert.equal(world.createCalls.length, 0, 'No export row is created.');
  assert.equal(world.tx.begin, 0, 'No transaction opens.');
  assert.equal(world.launched.length, 0, 'No job starts.');
  assert.equal(world.fileCalls.length, 0, 'No job file is written or read.');
}

// ---------------------------------------------------------------------------
// Coverage checks (guards 1 and 2)
// ---------------------------------------------------------------------------

test('S5-B5 coverage the create route checks the three actions alone and in order', async () => {
  world.selection = selectionOf();
  const ok = await post(requestOf());
  assert.equal(ok.status, 201, ok.text);
  assert.equal(world.syncs, 1, 'The connection read runs once.');
  assert.ok(
    isDeepStrictEqual(world.coverageChecks, [
      'users:read',
      'users:bulk-actions',
      'users:export',
    ]),
    'The create route checks the three actions in order.',
  );

  for (const [index, refused] of [
    'users:read',
    'users:bulk-actions',
    'users:export',
  ].entries()) {
    world.coverageChecks = [];
    world.denials = [];
    world.order = [];
    world.idsReads = 0;
    world.selectionKeys = [];
    world.categoriesReads = 0;
    world.createCalls = [];
    world.launched = [];
    world.tx = { begin: 0, commit: 0, rollback: 0 };
    world.fileCalls = [];
    world.abandons = [];
    delete world.coverage[refused];
    const answer = await post(requestOf());
    assert.equal(answer.status, 403, `${refused}: ${answer.text}`);
    assert.ok(
      isDeepStrictEqual(
        world.coverageChecks,
        ['users:read', 'users:bulk-actions', 'users:export'].slice(
          0,
          index + 1,
        ),
      ),
      `The checks stop at ${refused}.`,
    );
    assert.ok(
      isDeepStrictEqual(world.denials, [refused]),
      `The refusal of ${refused} audits that action.`,
    );
    assert.equal(world.selectionKeys.length, 0, 'The selection is not read.');
    assert.equal(world.idsReads, 0, 'The selection statement does not run.');
    assert.equal(world.categoriesReads, 0, 'The categories are not read.');
    assertNothingStarted();
    world.coverage[refused] = 'all';
  }

  // The connection read refuses a person without User Read before the coverage checks.
  world.coverageChecks = [];
  world.syncs = 0;
  world.createCalls = [];
  world.launched = [];
  world.tx = { begin: 0, commit: 0, rollback: 0 };
  world.fileCalls = [];
  world.abandons = [];
  world.syncThrows = new ForbiddenException({ reason: 'forbidden' });
  const refused = await post(requestOf());
  assert.equal(refused.status, 403, refused.text);
  assert.equal(world.syncs, 1, 'The connection read runs once.');
  assert.ok(
    isDeepStrictEqual(world.coverageChecks, []),
    'No coverage check runs after a connection refusal.',
  );
  assertNothingStarted();
});

test('S5-B5 coverage the file route checks users:read', async () => {
  const ok = await download('EXP-001');
  assert.equal(ok.status, 200, ok.text);
  assert.ok(
    isDeepStrictEqual(world.coverageChecks, ['users:read']),
    'The file route checks users:read alone.',
  );
  assert.ok(
    isDeepStrictEqual(world.order, ['sync', 'coverage users:read']),
    'The connection read and the coverage check run in order.',
  );
  assert.equal(world.fileReads.length, 1, 'The file statement runs once.');

  world.coverageChecks = [];
  world.denials = [];
  world.fileReads = [];
  delete world.coverage['users:read'];
  const refused = await download('EXP-001');
  assert.equal(refused.status, 403, refused.text);
  assert.ok(
    isDeepStrictEqual(world.coverageChecks, ['users:read']),
    'The file route checks users:read.',
  );
  assert.ok(
    isDeepStrictEqual(world.denials, ['users:read']),
    'The refusal audits users:read.',
  );
  assert.equal(world.fileReads.length, 0, 'No file statement runs.');
  // An unknown ID answers the same refusal, so the refusal shows nothing.
  const unknown = await download('EXP-999');
  assert.equal(unknown.status, refused.status);
  assert.ok(
    isDeepStrictEqual(unknown.json, refused.json),
    'The refusal is equal for a real and an unknown ID.',
  );
  assert.equal(
    world.fileReads.length,
    0,
    'No file statement runs for an unknown ID.',
  );
});

// ---------------------------------------------------------------------------
// Refusals start nothing (guards 3 to 7)
// ---------------------------------------------------------------------------

test('S5-B5 refusals start nothing a bad body answers the fixed 400', async () => {
  const invalid = [
    { ...requestOf(), unknown: 1 },
    { ...requestOf(), gridId: 'devices' },
    { ...requestOf(), tabId: 'not-a-uuid' },
    { ...requestOf(), purpose: 'schedule' },
    requestOf({ purpose: 'report', columns: [] }),
    requestOf({ purpose: 'edit', columns: ['fullName'] }),
    reportRequest({ columns: ['fullName', 'fullName'] }),
    reportRequest({ columns: Array.from({ length: 111 }, (_, i) => `c${i}`) }),
    { ...requestOf(), sort: { field: 'noSuchField', direction: 'asc' } },
    { ...requestOf(), sort: { field: 'fullName', direction: 'up' } },
  ];
  for (const body of invalid) {
    world.order = [];
    const answer = await post(body);
    assert.equal(answer.status, 400, JSON.stringify(body));
    assert.equal(answer.json['code'], 'invalid-request');
    assert.equal(
      answer.json['message'],
      'The request is invalid. Check the values and retry.',
    );
    assert.equal(answer.json['correlationId'], correlationId);
    assert.ok(
      isDeepStrictEqual(world.order, []),
      'The body check runs before the connection read and every call.',
    );
    assertNothingStarted();
  }
});

test('S5-B5 refusals start nothing a missing connection answers connection-required', async () => {
  world.sync = null;
  const answer = await post(requestOf());
  assert.equal(answer.status, 409, answer.text);
  assert.equal(answer.json['reason'], 'connection-required');
  assert.ok(
    isDeepStrictEqual(world.coverageChecks, []),
    'No coverage check runs.',
  );
  assertNothingStarted();

  world.sync = {
    customerId: customer,
    generation: 1,
    status: 'ready',
    observedAt: null,
    userCount: 3,
    failure: null,
    startedAt: null,
    checkedAt: null,
    stale: false,
  };
  world.scope = null;
  const noScope = await post(requestOf());
  assert.equal(noScope.status, 409, noScope.text);
  assert.equal(noScope.json['reason'], 'connection-required');
  assert.equal(world.selectionKeys.length, 0, 'The selection is not read.');
  assertNothingStarted();
});

test('S5-B5 refusals start nothing an expired selection answers selection-expired with expiredAt', async () => {
  const changedAt = new Date(
    Date.now() - (SELECTION_MS + 60_000),
  ).toISOString();
  world.selection = selectionOf([userOf(1)], changedAt);
  const expiredAt = new Date(
    Date.parse(changedAt) + SELECTION_MS,
  ).toISOString();
  const answer = await post(requestOf());
  assert.equal(answer.status, 409, answer.text);
  assert.ok(
    isDeepStrictEqual(answer.json, { reason: 'selection-expired', expiredAt }),
    'The answer names the expiry of the selection.',
  );
  assert.equal(world.idsReads, 0, 'The selection statement does not run.');
  assert.equal(world.categoriesReads, 0, 'The categories are not read.');
  assertNothingStarted();
});

test('S5-B5 refusals start nothing an empty selection answers nothing-selected', async () => {
  world.selection = selectionOf([]);
  const answer = await post(requestOf());
  assert.equal(answer.status, 422, answer.text);
  assert.equal(answer.json['reason'], 'nothing-selected');
  assert.equal(world.idsReads, 0, 'The selection statement does not run.');
  assert.equal(world.categoriesReads, 0, 'The categories are not read.');
  assertNothingStarted();
});

test('S5-B5 refusals start nothing the limit of 50,000 with 50,001 users', async () => {
  world.selection = selectionOf();
  world.ids = Array.from({ length: USER_LIMIT + 1 }, (_, i) => userOf(i + 1));
  const answer = await post(requestOf());
  assert.equal(answer.status, 422, answer.text);
  assert.equal(answer.json['reason'], 'selection-too-large');
  assert.equal(world.idsReads, 1, 'One selection statement runs.');
  assert.equal(
    world.idsLimit,
    USER_LIMIT + 1,
    'One row above the limit is asked for.',
  );
  assert.equal(world.categoriesReads, 0, 'The categories are not read.');
  assertNothingStarted();

  // Exactly the limit passes to the create function.
  world.ids = Array.from({ length: USER_LIMIT }, (_, i) => userOf(i + 1));
  const atLimit = await post(requestOf());
  assert.equal(atLimit.status, 201, atLimit.text);
  assert.equal(
    world.createCalls[0].values[4],
    JSON.stringify(world.ids),
    'The create function receives the frozen list in grid order.',
  );
});

test('S5-B5 refusals start nothing a selection that reads no user answers nothing-selected', async () => {
  world.selection = selectionOf([userOf(1)]);
  world.ids = [];
  const answer = await post(requestOf());
  assert.equal(answer.status, 422, answer.text);
  assert.equal(answer.json['reason'], 'nothing-selected');
  assert.equal(world.idsReads, 1, 'One selection statement runs.');
  assert.equal(world.categoriesReads, 0, 'The categories are not read.');
  assertNothingStarted();
});

test('S5-B5 refusals start nothing a report column without an attribute answers category-changed', async () => {
  world.selection = selectionOf();
  world.categories = { categories: [], limits: null, observedAt: null };
  const answer = await post(reportRequest());
  assert.equal(answer.status, 409, answer.text);
  assert.equal(answer.json['reason'], 'category-changed');
  assert.equal(
    world.categoriesReads,
    1,
    'The categories read runs before the options.',
  );
  assertNothingStarted();
});

test('S5-B5 refusals start nothing zero exported rows roll back the transaction', async () => {
  world.selection = selectionOf();
  world.omittedCount = 3;
  world.ids = [userOf(1)];
  world.createAnswer = () => ({
    outcome: 'created',
    receipt: {
      jobId: world.createCalls.at(-1).values[3],
      displayId: 'EXP-001',
      status: 'accepted',
      rows: 0,
      omittedCount: 3,
    },
    users: [],
    recorded: {},
    batchSize: 1000,
    createdAt: world.createdAt,
    batchConcurrency: 4,
  });
  const none = await post(requestOf());
  assert.equal(none.status, 422, none.text);
  assert.equal(none.json['reason'], 'nothing-to-export');
  assert.equal(world.tx.begin, 1);
  assert.equal(world.tx.rollback, 1, 'The transaction rolls back at 0 rows.');
  assert.equal(
    world.tx.commit,
    0,
    'The transaction does not commit at 0 rows.',
  );
  assert.equal(world.launched.length, 0, 'No job starts.');
  assert.equal(world.fileCalls.length, 0, 'No job file is written.');

  world.tx = { begin: 0, commit: 0, rollback: 0 };
  world.createCalls = [];
  world.omittedCount = 0;
  world.createAnswer = () => ({
    outcome: 'created',
    receipt: {
      jobId: world.createCalls.at(-1).values[3],
      displayId: 'EXP-001',
      status: 'accepted',
      rows: 0,
      omittedCount: 0,
    },
    users: [],
    recorded: {},
    batchSize: 1000,
    createdAt: world.createdAt,
    batchConcurrency: 4,
  });
  const empty = await post(requestOf());
  assert.equal(empty.status, 422, empty.text);
  assert.equal(empty.json['reason'], 'nothing-selected');
  assert.equal(world.tx.rollback, 1, 'The transaction rolls back at 0 rows.');
  assert.equal(
    world.tx.commit,
    0,
    'The transaction does not commit at 0 rows.',
  );
  assert.equal(world.launched.length, 0, 'No job starts.');
  assert.equal(world.fileCalls.length, 0, 'No job file is written.');
});

// ---------------------------------------------------------------------------
// Create path (guards 8 to 10)
// ---------------------------------------------------------------------------

test('S5-B5 create the categories read runs before the transaction', async () => {
  world.selection = selectionOf();
  const answer = await post(reportRequest());
  assert.equal(answer.status, 201, answer.text);
  assert.equal(world.categoriesReads, 1, 'The categories are read once.');
  assert.equal(
    world.categoriesDuringTx,
    0,
    'The category read holds no transaction.',
  );
  const categoriesAt = world.order.indexOf('categories');
  const beginAt = world.order.indexOf('begin');
  assert.ok(
    categoriesAt >= 0 && beginAt > categoriesAt,
    'Categories run before BEGIN.',
  );
  assert.ok(
    isDeepStrictEqual(world.order, [
      'sync',
      'coverage users:read',
      'coverage users:bulk-actions',
      'coverage users:export',
      'scope',
      'selection',
      'categories',
      'begin',
      'commit',
      'launch',
    ]),
    'The whole create order is the documented order.',
  );
});

test('S5-B5 create passes the installer value and the options to the job', async () => {
  world.selection = selectionOf();
  world.ids = [userOf(3), userOf(1), userOf(2)];
  world.kept = [userOf(2), userOf(3), userOf(1)];
  world.recorded = {
    [userOf(2)]: { orgUnitPath: '/Schools/B' },
    [userOf(3)]: { orgUnitPath: '/Schools/A' },
    [userOf(1)]: { orgUnitPath: '/Schools/A' },
  };
  const body = reportRequest({
    sort: { field: 'primaryEmail', direction: 'desc' },
  });
  const answer = await post(body);
  assert.equal(answer.status, 201, answer.text);
  const receipt = {
    jobId: world.createCalls[0].values[3],
    displayId: 'EXP-001',
    status: 'accepted',
    rows: 3,
    omittedCount: 0,
  };
  assert.ok(
    isDeepStrictEqual(answer.json, receipt),
    'The route answers the receipt of the function.',
  );
  const values = world.createCalls[0].values;
  assert.equal(values[0], actor, 'The actor is the session identity.');
  assert.equal(values[1], 1, 'The permission version is the session version.');
  assert.equal(values[2], customer, 'The customer is the connection customer.');
  assert.match(values[3], /^[0-9a-f-]{36}$/, 'The job ID is a generated UUID.');
  assert.equal(
    values[4],
    JSON.stringify(world.ids),
    'The function receives the ordered IDs of the selection statement.',
  );
  assert.equal(
    values[5],
    correlationId,
    'The correlation is the request correlation.',
  );
  assert.equal(
    values[6],
    12,
    'The installer value is the configuration value.',
  );
  assert.notEqual(values[6], null, 'The installer value is not NULL.');
  assert.equal(
    world.createCalls[0].text,
    'SELECT cc.create_user_export_job($1::uuid,$2::integer,$3::text,$4::uuid,$5::jsonb,$6::uuid,$7::integer) AS result',
    'The route calls the user export create function.',
  );
  assert.equal(world.launched.length, 1, 'One job starts.');
  const { creation, input } = world.launched[0];
  assert.ok(
    isDeepStrictEqual(creation, {
      jobId: receipt.jobId,
      displayId: 'EXP-001',
      batchSize: 1000,
      createdAt: world.createdAt,
      batchConcurrency: 4,
    }),
    'The start seam gets the row values of the function.',
  );
  assert.ok(
    isDeepStrictEqual(input, {
      session: {
        identity: {
          id: actor,
          permissionVersion: 1,
          scopeRevision: 1,
          grants: [],
          assetCoverage: [
            { action: 'users:read', coverage: 'all' },
            { action: 'users:bulk-actions', coverage: 'all' },
            { action: 'users:export', coverage: 'all' },
          ],
        },
      },
      customerId: customer,
      type: 'userExport',
      options: {
        purpose: 'report',
        columns: ['fullName', 'attr:Family.Contact'],
        categories: [CATEGORY],
      },
      data: {
        users: [userOf(2), userOf(3), userOf(1)].map((id) => ({ [id]: {} })),
        recorded: world.recorded,
      },
      targetCount: 3,
      action: null,
      targetOrgUnitPaths: null,
      correlationId,
    }),
    'The start input holds the function list and the validated options.',
  );
  // The selection sort orders the user list; it is not part of the job options.
  assert.equal('sort' in input.options, false);
});

test('S5-B5 create the function refusals map to their answers', async () => {
  world.selection = selectionOf();
  const cases = [
    ['forbidden', { outcome: 'forbidden' }, 403, { reason: 'forbidden' }],
    [
      'connection-changed',
      { outcome: 'connection-changed' },
      409,
      { reason: 'connection-changed' },
    ],
    [
      'forbidden sqlstate',
      Object.assign(new Error('denied'), { code: '42501' }),
      403,
      { reason: 'forbidden' },
    ],
    [
      'connection changed sqlstate',
      Object.assign(new Error('changed'), {
        code: 'P0001',
        detail: 'connection-changed',
      }),
      409,
      { reason: 'connection-changed' },
    ],
    [
      'unknown fault',
      new Error('boom'),
      503,
      { reason: 'job-store-unavailable' },
    ],
    [
      'malformed receipt',
      { outcome: 'created', receipt: { jobId: 'nope' } },
      503,
      { reason: 'job-store-unavailable' },
    ],
    [
      'malformed users',
      {
        outcome: 'created',
        receipt: {
          jobId: '33333333-3333-4333-8333-333333333333',
          displayId: 'EXP-001',
          status: 'accepted',
          rows: 1,
          omittedCount: 0,
        },
        users: 'not-a-list',
        recorded: {},
        batchSize: 1000,
        createdAt: new Date().toISOString(),
        batchConcurrency: 4,
      },
      503,
      { reason: 'job-store-unavailable' },
    ],
  ];
  for (const [label, thrown, status, body] of cases) {
    world.createCalls = [];
    world.createThrows = null;
    world.createAnswer = defaultCreateAnswer;
    world.tx = { begin: 0, commit: 0, rollback: 0 };
    world.launched = [];
    if (thrown instanceof Error) world.createThrows = thrown;
    else world.createAnswer = () => thrown;
    const answer = await post(requestOf());
    assert.equal(answer.status, status, `${label}: ${answer.text}`);
    assert.ok(
      isDeepStrictEqual(answer.json, body),
      `${label}: the refusal body.`,
    );
    assert.equal(world.launched.length, 0, `${label}: no job starts.`);
    assert.equal(world.tx.begin, 1, `${label}: one transaction runs.`);
    assert.equal(world.tx.rollback, 1, `${label}: the transaction rolls back.`);
    assert.equal(
      world.tx.commit,
      0,
      `${label}: the transaction does not commit.`,
    );
  }
});

test('S5-B5 create cc.abandon_job runs after a definite refusal alone', async () => {
  world.selection = selectionOf();
  world.launchThrows = new ServiceUnavailableException({
    reason: 'orchestration-unavailable',
  });
  const uncertain = await post(requestOf());
  assert.equal(uncertain.status, 503, uncertain.text);
  assert.equal(world.abandons.length, 0, 'An uncertain start keeps the job.');

  world.abandons = [];
  world.tx = { begin: 0, commit: 0, rollback: 0 };
  world.createCalls = [];
  world.launchThrows = new DefiniteOrchestrationUnavailable();
  const definite = await post(requestOf());
  assert.equal(definite.status, 503, definite.text);
  assert.ok(
    isDeepStrictEqual(definite.json, { reason: 'orchestration-unavailable' }),
    'The definite refusal answers orchestration-unavailable.',
  );
  assert.equal(
    world.abandons.length,
    1,
    'A definite refusal abandons the job once.',
  );
  const jobId = world.createCalls[0].values[3];
  assert.ok(
    isDeepStrictEqual(world.abandons[0].values, [actor, 1, customer, jobId]),
    'The abandon names the created job.',
  );
  assert.equal(
    world.tx.commit,
    1,
    'The create transaction committed before the start.',
  );

  // A refused workflow type also keeps the job.
  world.abandons = [];
  world.tx = { begin: 0, commit: 0, rollback: 0 };
  world.createCalls = [];
  world.launchThrows = new ConflictException({
    reason: 'job-type-unavailable',
  });
  const noFlow = await post(requestOf());
  assert.equal(noFlow.status, 409, noFlow.text);
  assert.equal(world.abandons.length, 0, 'A missing flow keeps the job.');

  // A failed abandon keeps the original start answer.
  world.abandons = [];
  world.tx = { begin: 0, commit: 0, rollback: 0 };
  world.createCalls = [];
  world.launchThrows = new DefiniteOrchestrationUnavailable();
  world.abandonThrows = new Error('abandon failed');
  const both = await post(requestOf());
  assert.equal(both.status, 503, both.text);
  assert.ok(
    isDeepStrictEqual(both.json, { reason: 'orchestration-unavailable' }),
    'The start answer survives a failed abandon.',
  );
  assert.equal(world.abandons.length, 1, 'One abandon call runs.');
});

// ---------------------------------------------------------------------------
// File route (guards 11 to 14)
// ---------------------------------------------------------------------------

test('S5-B5 file the EXP form names no export for another display ID', async () => {
  for (const displayId of [
    'DEV-001',
    'exp-001',
    'EXP-1',
    'EXP-12',
    'EXP-abc',
    'EXP-001x',
    'ABC-001',
  ]) {
    world.fileReads = [];
    const answer = await download(displayId);
    assert.equal(answer.status, 404, displayId);
    assert.equal(answer.json['reason'], 'job-not-found', displayId);
    assert.equal(
      world.fileReads.length,
      0,
      `${displayId}: no file statement runs.`,
    );
  }
  world.fileReads = [];
  const ok = await download('EXP-001');
  assert.equal(ok.status, 200, ok.text);
  assert.equal(world.fileReads.length, 1);
});

test('S5-B5 file the execution query takes only a positive number', async () => {
  for (const query of [
    '?execution=abc',
    '?execution=0',
    '?execution=',
    '?execution=007',
    '?execution=-1',
    '?execution=1.5',
    '?execution=1234567890',
  ]) {
    world.fileReads = [];
    world.coverageChecks = [];
    const answer = await download('EXP-001', query);
    assert.equal(answer.status, 400, query);
    assert.equal(answer.json['reason'], 'invalid-export', query);
    assert.ok(
      isDeepStrictEqual(world.coverageChecks, []),
      `${query}: the query check runs before the connection read.`,
    );
    assert.equal(
      world.fileReads.length,
      0,
      `${query}: no file statement runs.`,
    );
  }
  const answer = await download('EXP-001', '?execution=2');
  assert.equal(answer.status, 200, answer.text);
  assert.equal(world.fileReads.length, 1);
  assert.equal(
    world.fileReads[0].values[4],
    2,
    'The execution number reaches the statement.',
  );
  assert.ok(
    isDeepStrictEqual(world.fileReads[0].values.slice(0, 4), [
      actor,
      1,
      customer,
      'EXP-001',
    ]),
    'The statement gets the actor, version, customer, and display ID.',
  );
});

test('S5-B5 file the name comes from the stored purpose', async () => {
  world.config = { options: { purpose: 'edit' } };
  const edit = await download('EXP-001');
  assert.equal(edit.status, 200, edit.text);
  assert.equal(
    edit.headers.get('content-disposition'),
    'attachment; filename="users-for-editing-EXP-001.csv"',
  );
  world.config = { options: { purpose: 'report' } };
  const report = await download('EXP-001');
  assert.equal(report.status, 200, report.text);
  assert.equal(
    report.headers.get('content-disposition'),
    'attachment; filename="user-report-EXP-001.csv"',
  );
  assert.equal(edit.text, world.body, 'The body is the file bytes.');
  world.config = { options: { purpose: 'schedule' } };
  const bad = await download('EXP-001');
  assert.equal(bad.status, 503, bad.text);
  assert.equal(bad.json['reason'], 'storage-unavailable');
});

test('S5-B5 file the download sets no-store', async () => {
  const answer = await download('EXP-001');
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.headers.get('cache-control'), 'no-store');
  assert.equal(answer.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(answer.headers.get('content-length'), '5');
  assert.equal(answer.headers.get('x-accel-buffering'), 'no');
  assert.equal(answer.text, world.body);
});

test('S5-B5 file the rule and the execution read run in one statement', async () => {
  const ok = await download('EXP-001');
  assert.equal(ok.status, 200, ok.text);
  const { text } = world.fileReads[0];
  assert.match(
    text,
    /cc\.read_user_export_execution\(\$1::uuid,\$2::integer,\$3::text,\$4::text,\$5::integer\)/,
  );
  assert.match(text, /cc\.job_file_visible\(/);
  assert.match(text, /answer\.result#>>'\{execution,executionId\}'\)::uuid/);
  assert.equal(world.fileCalls[0][0], 'readJson');
  assert.equal(
    world.fileCalls[0][1],
    jobConfigPath(world.fileAnswer.jobId),
    'The purpose is read from the jobConfig of the job.',
  );
  assert.equal(
    world.fileCalls[1][1],
    exportPath(world.fileAnswer.jobId, world.fileAnswer.execution.executionId),
    'The export file path uses the execution ID of the answer.',
  );
  assert.ok(
    isDeepStrictEqual(
      world.fileCalls.map(([name]) => name),
      ['readJson', 'exists', 'size', 'openRead'],
    ),
    'The file checks exist before the stream opens.',
  );
});

test('S5-B5 file the answers hide an invisible job and a missing file', async () => {
  // NULL answers 404, equal to a hidden job and to another customer's ID.
  world.fileAnswer = null;
  const missing = await download('EXP-001');
  assert.equal(missing.status, 404, missing.text);
  assert.equal(missing.json['reason'], 'job-not-found');
  world.fileAnswer = {
    jobId: '33333333-3333-4333-8333-333333333333',
    visible: false,
    folder: 'folder-1',
    execution: { number: 1, executionId: executionOne, status: 'completed' },
  };
  const hidden = await download('EXP-001');
  assert.equal(hidden.status, 404, hidden.text);
  assert.ok(
    isDeepStrictEqual(hidden.json, missing.json),
    'A hidden job answers the same as an unknown ID.',
  );
  assert.equal(
    world.fileCalls.length,
    0,
    'No file is read for an invisible job.',
  );

  world.fileAnswer = {
    jobId: '33333333-3333-4333-8333-333333333333',
    visible: true,
    folder: 'folder-1',
    execution: null,
  };
  const notReady = await download('EXP-001');
  assert.equal(notReady.status, 409, notReady.text);
  assert.equal(notReady.json['reason'], 'export-not-ready');
  assert.equal(
    world.fileCalls.length,
    0,
    'No file is read without an execution.',
  );

  world.fileAnswer = {
    jobId: '33333333-3333-4333-8333-333333333333',
    visible: true,
    folder: 'folder-1',
    execution: { number: 1, executionId: executionOne, status: 'running' },
  };
  world.fileExists = false;
  const noFile = await download('EXP-001');
  assert.equal(noFile.status, 409, noFile.text);
  assert.equal(noFile.json['reason'], 'export-not-ready');
  assert.ok(
    isDeepStrictEqual(
      world.fileCalls.map(([name]) => name),
      ['readJson', 'exists'],
    ),
    'A missing file never opens a stream.',
  );

  // A repeated execution reads its own file and keeps its name.
  world.fileExists = true;
  world.fileAnswer.execution = {
    number: 2,
    executionId: executionTwo,
    status: 'completed',
  };
  const second = await download('EXP-001', '?execution=2');
  assert.equal(second.status, 200, second.text);
  const open = world.fileCalls.filter(([name]) => name === 'exists');
  assert.equal(
    open[open.length - 1][1],
    exportPath(world.fileAnswer.jobId, executionTwo),
    'The execution query names the file of that execution.',
  );
  assert.equal(
    second.headers.get('content-disposition'),
    'attachment; filename="users-for-editing-EXP-001.csv"',
  );
});

test('S5-B5 file a storage fault answers storage-unavailable', async () => {
  for (const setup of [
    () => {
      world.fileThrows = new Error('database down');
    },
    () => {
      world.fileThrows = null;
      world.filesDown = true;
    },
  ]) {
    world.fileCalls = [];
    world.fileThrows = null;
    world.filesDown = false;
    setup();
    const answer = await download('EXP-001');
    assert.equal(answer.status, 503, answer.text);
    assert.equal(answer.json['reason'], 'storage-unavailable');
  }
  // An unknown job answers 404 before the file store runs, also when the store is down.
  world.fileThrows = null;
  world.filesDown = true;
  world.fileAnswer = null;
  const missing = await download('EXP-001');
  assert.equal(missing.status, 404, missing.text);
});
