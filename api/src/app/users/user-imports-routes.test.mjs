import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import esbuild from 'esbuild';
import {
  createCsvReader,
  createCsvWriter,
  userEditColumns,
  userEditHeaders,
  userImportJobOptionsSchema,
  USER_EDIT_LINE_MAX_BYTES,
  USER_IMPORT_CONFIRM_PHRASE,
  USER_IMPORT_NOT_RUN_TEXTS,
  USER_IMPORT_REJECTION_TEXTS,
} from '@campus/application-contracts';
import {
  batchPath,
  batchResultsPath,
  createJobFileStore,
  importNotRunPath,
  jobConfigPath,
  resultsPath,
  stepIndexPath,
  uploadPath,
} from '@campus/job-files';
import { JOB_WORKFLOWS } from '../jobs/job-workflows.ts';
import { OrchestrationStartError } from '../orchestration/orchestration-start-error.ts';

/**
 * The four user import validation routes and their helpers (card S5-B7), through the real
 * controller, service, request schemas, job option schema, AuthGuard, JobStart, and exception
 * filter. A real job file store holds the job files; SQL doubles answer each statement by its
 * text. The real statements and the full flow run in
 * `deployment/postgres/user-import-routes.integration.mjs`. No file under `docs/` changes here.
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
const { Module, ForbiddenException } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');
const { Reflector } = require('@nestjs/core');

const actor = '11111111-1111-4111-8111-111111111111';
const otherActor = '22222222-2222-4222-8222-222222222222';
const customer = 'C0123456';
const correlationId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const executionOne = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HOUR = 60 * 60 * 1000;
const at = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const MAX = 16 * 1024 * 1024;
const UPLOAD_MAX = 1 << 30;
const EMPTY_UUID = '00000000-0000-0000-0000-000000000000';
const session = {
  identity: {
    id: actor,
    displayName: 'Test person',
    permissions: [],
    permissionVersion: 7,
    grants: [],
    assetCoverage: [],
    scopeRevision: 1,
  },
  expiresAt: at(HOUR),
  csrfToken: 'a'.repeat(64),
};

const fieldOf = (number, displayName = `Field ${number}`) => ({
  fieldId: `fld-${number}`,
  fieldName: `Field${number}`,
  displayName,
  fieldType: 'STRING',
  multiValued: false,
  indexed: true,
  readAccessType: 'ADMINS_AND_SELF',
  numericIndexingSpec: null,
  holders: 1,
});
const categoryWith = (fields, schemaName = 'Student_Data') => ({
  schemaId: `sch-${schemaName}`,
  schemaName,
  displayName: schemaName,
  etag: 'etag-1',
  fields,
  holders: 1,
  readAt: null,
});
const CATEGORY = categoryWith([fieldOf(0, 'Room 1')]);
const NEW_CATEGORY = categoryWith([fieldOf(0, 'Room 1'), fieldOf(1, 'Bus 2')]);
const categoriesOf = (category = CATEGORY) => ({
  categories: [category],
  limits: null,
  observedAt: null,
});

const settled = (text, values, message) =>
  assert.ok(isDeepStrictEqual(text, values), message);
const filesIn = async (root) =>
  (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);

let world;
let app;
let origin;
let dir;
let activeStore;
let users;
let auth;
let service;
let files;
let statements;
let openedPaths;
let revalidateJobId;

const emptySummary = (changes = 0) => ({
  changes,
  attributeChanges: changes,
  attributeUsers: changes === 0 ? 0 : 1,
  moves: 0,
  reactivations: 0,
  suspensions: 0,
  googleAdministrators: 0,
  suspendedAdministrators: 0,
  suspendedNames: [],
});
const outputsOf = (over = {}) => ({
  counts: {
    rows: 1,
    unchanged: 0,
    noChangeNeeded: 0,
    proposed: 1,
    rejected: 0,
    ...(over.counts ?? {}),
  },
  refresh: {
    staleUsersRead: 0,
    oldestObservedAt: null,
    ...(over.refresh ?? {}),
  },
  summary: { ...emptySummary(), ...(over.summary ?? {}) },
  warnings: over.warnings ?? 0,
  refusal: over.refusal ?? null,
  source: {
    name: 'users.csv',
    sizeBytes: 32,
    mode: 'sync-changes',
    ...(over.source ?? {}),
  },
});
const jobOf = (over = {}) => ({
  jobId: over.jobId ?? randomUUID(),
  displayId: over.displayId ?? 'IMP-001',
  type: 'userImportValidate',
  requestedBy: over.requestedBy ?? actor,
  visible: true,
  action: 'sync-changes',
  execution:
    over.execution === null
      ? null
      : {
          executionId: over.executionId ?? executionOne,
          number: 1,
          status: over.status ?? 'completed',
          finishedAt: at(0),
          folder: over.jobId ?? executionOne,
          ...(over.execution ?? {}),
        },
  plan:
    over.plan === undefined
      ? {
          planId: over.executionId ?? executionOne,
          revision: 1,
          state: 'open',
          expiresAt: at(HOUR),
          changedBy: null,
          changedByDisplayName: null,
          changedAt: null,
        }
      : over.plan,
  applyJob: over.applyJob ?? null,
});

async function answer(text, values) {
  if (text.includes('cc.create_job(')) {
    world.createAttempts += 1;
    const attempt = world.createAttempts;
    if (world.beforeCreate) await world.beforeCreate({ attempt, values });
    if (world.createThrows) {
      world.onCreateThrow?.();
      throw world.createThrows;
    }
    const answer = {
      jobId: values[3],
      displayId: `IMP-${String(++world.sequence).padStart(3, '0')}`,
      batchSize: 500,
      createdAt: at(0),
      batchConcurrency: 2,
    };
    world.created.push({ values, answer });
    world.order.push('create-row');
    if (world.afterCreate) await world.afterCreate({ attempt, values, answer });
    return { rows: [{ result: answer }] };
  }
  if (text.includes('cc.abandon_job')) {
    if (world.abandonThrows) throw world.abandonThrows;
    world.abandoned.push(values[3]);
    return { rows: [{ result: { outcome: 'abandoned' } }] };
  }
  if (text.includes('cc.read_import_job')) {
    const call = { text, values };
    if (text.includes('cc.job_file_visible')) world.visibleReads.push(call);
    else world.reads.push(call);
    if (world.readThrows) throw world.readThrows;
    if (text.includes('cc.job_file_visible')) {
      if (world.visibleRow === null) return { rows: [] };
      return { rows: [world.visibleRow] };
    }
    return {
      rows: world.job === null ? [] : [{ result: world.job }],
    };
  }
  if (text.includes('cc.cancel_import_plan')) {
    world.cancelCalls.push({ text, values });
    if (world.cancelThrows) throw world.cancelThrows;
    return { rows: [{ result: world.cancelResult }] };
  }
  if (text.includes('FROM cc.jobs j WHERE j.customer_id=$1 AND j.job_id=$2')) {
    world.laterCalls.push(values);
    return { rows: world.laterRow === null ? [] : [world.laterRow] };
  }
  if (text.includes('FROM cc.application_principals p WHERE p.id=$1')) {
    world.peopleCalls.push(values);
    const person = world.people.get(values[0]);
    return { rows: person ? [person] : [] };
  }
  if (text.includes('cc.read_user_export_execution'))
    throw new Error('The user import route names an export read.');
  throw new Error(`The test answered no statement: ${text}`);
}

const database = {
  connection: {
    query: async (text, values = []) => {
      statements.push({ text, values });
      return await answer(text, values);
    },
  },
  transaction: async (run) => run(database.connection),
};

const authDouble = {
  authenticate: async () => session,
  recordDeniedRequest: async (correlation, actorId) => {
    world.denied.push({ correlation, actorId });
  },
  authorizeCoverage: async (_session, action, correlation) => {
    world.coverageChecks.push(action);
    world.order.push(`coverage ${action}`);
    if (!world.allowed.has(action))
      throw new ForbiddenException({ reason: 'forbidden' });
    return { action, coverage: 'all', correlation };
  },
};

const orchestration = {
  startJobExecution: async (input) => {
    world.order.push('orchestration');
    if (world.startFails === 'definite')
      throw new OrchestrationStartError(true);
    if (world.startFails === 'uncertain')
      throw new OrchestrationStartError(false);
    world.starts.push(input);
    return 'execution-1';
  },
};

const config = {
  auth: {
    get publicOrigin() {
      return origin;
    },
  },
};

before(async () => {
  const [
    controllerModule,
    serviceModule,
    executeModule,
    startModule,
    guardModule,
    securityModule,
    usersModule,
    authModule,
  ] = await Promise.all([
    import('./user-imports.controller.ts'),
    import('./user-imports.ts'),
    import('./user-import-execute.ts'),
    import('../jobs/job-start.ts'),
    import('../auth/auth.guard.ts'),
    import('../security.ts'),
    import('./users.service.ts'),
    import('../auth/auth.service.ts'),
  ]);
  const { UserImportsController } = controllerModule;
  const { UserImports } = serviceModule;
  const { UserImportExecute } = executeModule;
  revalidateJobId = serviceModule.userImportRevalidateJobId;
  const { JobStart } = startModule;
  const { AuthGuard } = guardModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { UsersService } = usersModule;
  const { AuthService } = authModule;

  files = {
    readJson: async (filePath, maxBytes) => {
      world.readJsonPaths.push(filePath);
      if (world.filesDown) throw new Error('The store is down.');
      return await activeStore.readJson(filePath, maxBytes);
    },
    openRead: async (filePath) => {
      openedPaths.push(filePath);
      world.openReads.push(filePath);
      if (world.filesDown) throw new Error('The store is down.');
      return await activeStore.openRead(filePath);
    },
    exists: async (filePath) => {
      if (world.existsAnswer !== null) return world.existsAnswer;
      return await activeStore.exists(filePath);
    },
    write: async (filePath, source, maxBytes) => {
      world.order.push('store-write');
      world.writeMaxBytes.push(maxBytes);
      world.writeStarts.push({
        path: filePath,
        created: world.created.length,
      });
      if (world.storageFault) throw new Error('The store is unavailable.');
      const cap =
        world.writeCap === null ? maxBytes : Math.min(maxBytes, world.writeCap);
      let firstByte = false;
      const observed = (async function* () {
        for await (const chunk of source) {
          if (!firstByte) {
            firstByte = true;
            world.order.push('first-byte');
            world.firstBytes.push({
              path: filePath,
              created: world.created.length,
            });
          }
          yield chunk;
        }
      })();
      return await activeStore.write(filePath, observed, cap);
    },
  };
  auth = {
    authorizeCoverage: authDouble.authorizeCoverage,
  };

  const jobStart = new JobStart({
    database,
    orchestration,
    location: '/tmp/unused',
    installerBatchConcurrency: null,
    workflows: JOB_WORKFLOWS,
    store: async () => activeStore,
  });
  service = new UserImports(database, files, jobStart, () => world.now);
  const authService = { authorizeCoverage: authDouble.authorizeCoverage };
  const guard = new AuthGuard(authDouble, new Reflector(), config);
  const usersProxy = {
    sync: (...args) => users.sync(...args),
    attributeCategories: (...args) => users.attributeCategories(...args),
  };
  const executeProxy = {
    execute: async (...args) => {
      world.executeCalls.push(args);
      return world.executeAnswer;
    },
  };
  Reflect.defineMetadata(
    'design:paramtypes',
    [UsersService, UserImports, UserImportExecute, AuthService],
    UserImportsController,
  );
  class UserImportRoutesModule {}
  Module({
    controllers: [UserImportsController],
    providers: [
      {
        provide: UsersService,
        useValue: usersProxy,
      },
      { provide: UserImports, useValue: service },
      { provide: UserImportExecute, useValue: executeProxy },
      { provide: AuthService, useValue: authService },
    ],
  })(UserImportRoutesModule);
  const moduleRef = await Test.createTestingModule({
    imports: [UserImportRoutesModule],
  })
    .overrideGuard(AuthGuard)
    .useValue(guard)
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use(securityHeaders);
  app.useGlobalFilters(new ApplicationExceptionFilter());
  await app.listen(0, '127.0.0.1');
  origin = `http://127.0.0.1:${app.getHttpServer().address().port}`;
});

after(async () => {
  await app?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = await mkdtemp(path.join(tmpdir(), 'cc-user-import-rt-'));
  activeStore = await createJobFileStore({ location: dir });
  statements = [];
  openedPaths = [];
  world = {
    allowed: new Set(['users:read', 'users:write', 'users:bulk-actions']),
    coverageChecks: [],
    order: [],
    denied: [],
    sequence: 0,
    created: [],
    abandoned: [],
    createAttempts: 0,
    createThrows: null,
    onCreateThrow: null,
    beforeCreate: null,
    afterCreate: null,
    abandonThrows: null,
    readThrows: null,
    cancelThrows: null,
    starts: [],
    startFails: null,
    storageFault: false,
    writeCap: null,
    writeMaxBytes: [],
    writeStarts: [],
    firstBytes: [],
    filesDown: false,
    existsAnswer: null,
    visibleReads: [],
    reads: [],
    cancelCalls: [],
    laterCalls: [],
    peopleCalls: [],
    executeCalls: [],
    executeAnswer: {
      plan: {
        planId: executionOne,
        revision: 2,
        state: 'executed',
        expiresAt: at(HOUR),
        changedBy: actor,
        changedAt: at(0),
      },
      receipt: {
        jobId: '77777777-7777-4777-8777-777777777777',
        displayId: 'CHG-001',
        action: 'apply-user-import',
        status: 'accepted',
        userCount: 1,
      },
      notRunCount: 2,
    },
    laterRow: null,
    readJsonPaths: [],
    openReads: [],
    visibleRow: null,
    job: jobOf(),
    cancelResult: {
      outcome: 'cancelled',
      plan: {
        planId: executionOne,
        revision: 2,
        state: 'cancelled',
        expiresAt: at(HOUR),
        changedBy: actor,
        changedAt: at(0),
      },
    },
    people: new Map([[actor, { id: actor, display_name: 'Test person' }]]),
    sync: {
      customerId: customer,
      generation: 1,
      status: 'ready',
      observedAt: null,
      userCount: 1,
      failure: null,
      startedAt: null,
      checkedAt: null,
      stale: false,
    },
    syncMode: 'ready',
    categories: categoriesOf(),
    now: Date.parse(at(0)),
  };
  users = {
    sync: async () => {
      world.order.push('sync');
      if (world.syncMode === 'die')
        throw new ForbiddenException({ reason: 'forbidden' });
      return world.syncMode === 'none' ? null : world.sync;
    },
    attributeCategories: async () => {
      world.order.push('categories');
      if (world.categoriesThrows) throw world.categoriesThrows;
      return world.categories;
    },
  };
});

async function request(
  url,
  { method = 'GET', body, headers: extra = {} } = {},
) {
  const response = await fetch(`${origin}${url}`, {
    method,
    headers: {
      origin,
      'x-csrf-token': session.csrfToken,
      ...extra,
    },
    ...(body === undefined ? {} : { body }),
  });
  const raw = Buffer.from(await response.arrayBuffer());
  const text = raw.toString('utf8');
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return {
    status: response.status,
    headers: response.headers,
    text,
    json,
    raw,
  };
}
const get = (url) => request(url);
const postJson = (url, body) =>
  request(url, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
const upload = (query, body) =>
  request(`/api/users/imports${query}`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'text/csv' },
  });
const cancel = (displayId, body) =>
  postJson(`/api/users/imports/${displayId}/cancel`, body);
const revalidate = (displayId, body = {}) =>
  postJson(`/api/users/imports/${displayId}/revalidate`, body);
const execute = (displayId, body) =>
  postJson(`/api/users/imports/${displayId}/execute`, body);
const report = (displayId, query = '') =>
  get(`/api/users/imports/${displayId}/report${query}`);
const download = (displayId) => get(`/api/users/imports/${displayId}/rejected`);

async function writeJson(relative, value) {
  await activeStore.writeJson(relative, value, MAX);
}
async function writeSourceRecords(relative, records) {
  const text =
    [
      '[',
      ...records.map(
        (record, index) => `${index === 0 ? '' : ','}${JSON.stringify(record)}`,
      ),
      ']',
    ].join('\n') + '\n';
  await activeStore.write(relative, [Buffer.from(text, 'utf8')], MAX);
}
const validatedRow = (row, over = {}) => ({
  row,
  read: false,
  userName: over.userName ?? `User ${row}`,
  primaryEmail: over.primaryEmail ?? `user${row}@example.org`,
  orgUnitPath: over.orgUnitPath ?? '/Students',
  googleRole: over.googleRole ?? null,
  changes: over.changes ?? [],
  warnings: over.warnings ?? [],
  observedAt: over.observedAt ?? at(0),
});
const refusedRow = (row, reasons = [], over = {}) => ({
  row,
  read: false,
  error: 'row-rejected',
  userName: over.userName ?? `Refused ${row}`,
  primaryEmail: over.primaryEmail ?? `refused${row}@example.org`,
  reasons:
    reasons.length > 0
      ? reasons
      : [
          {
            code: 'user-unknown',
            column: 'User ID',
            submittedValue: `ID-u${row}`,
            text: USER_IMPORT_REJECTION_TEXTS['user-unknown'],
          },
        ],
  observedAt: null,
});

const changeOf = (number, type = 'status') =>
  type === 'attribute'
    ? {
        type: 'attribute',
        attribute: `attr:Student_Data.Room${number}`,
        label: `Room ${number}`,
        currentValue: null,
        newValue: `value-${number}`,
      }
    : type === 'org-unit'
      ? {
          type: 'org-unit',
          currentValue: '/Students',
          newValue: `/Staff-${number}`,
        }
      : {
          type: 'status',
          currentValue: 'active',
          newValue: 'suspended',
        };

/** Seed a completed validation job with its files in the real store. */
async function seedJob({
  job = jobOf(),
  outputs = outputsOf(),
  index = { version: 1, batches: [] },
  batches = [],
  sourceRecords = [],
  uploadText = 'h\n',
  configOptions = null,
} = {}) {
  const jobId = job.jobId;
  const executionId = job.execution?.executionId ?? executionOne;
  await writeJson(jobConfigPath(jobId), {
    type: 'userImportValidate',
    jobId,
    customerId: customer,
    batchSize: 500,
    correlationId,
    options: configOptions ?? {
      mode: 'sync-changes',
      source: {
        type: 'csv',
        path: uploadPath(jobId),
        name: 'users.csv',
        sizeBytes: Buffer.byteLength(uploadText),
      },
      categories: [CATEGORY],
    },
    data: { users: [] },
  });
  await activeStore.write(
    uploadPath(jobId),
    [Buffer.from(uploadText, 'utf8')],
    MAX,
  );
  for (let number = 0; number < batches.length; number += 1)
    await writeJson(
      batchResultsPath(jobId, executionId, 'validateRows', number),
      batches[number],
    );
  await writeJson(stepIndexPath(jobId, executionId, 'validateRows'), index);
  if (sourceRecords.length > 0 || batches.length > 0)
    await writeSourceRecords(
      batchPath(jobId, executionId, 'readSource', 1),
      sourceRecords,
    );
  await writeJson(resultsPath(jobId, executionId), { outputs });
  return { job, jobId, executionId };
}

const visibleRowFor = (job, executionRevision = 1, actorRevision = 1) => ({
  result: job,
  execution_scope_revision: executionRevision,
  actor_scope_revision: actorRevision,
});

// ---------------------------------------------------------------------------
// Coverage (guards 1 and 2)
// ---------------------------------------------------------------------------

test('S5-B7 coverage the upload checks the three actions in order and each one alone refuses 403', async () => {
  for (const missing of ['users:read', 'users:write', 'users:bulk-actions']) {
    world.coverageChecks = [];
    world.order = [];
    world.created = [];
    statements = [];
    world.allowed = new Set(
      ['users:read', 'users:write', 'users:bulk-actions'].filter(
        (action) => action !== missing,
      ),
    );
    const answer = await upload('?mode=sync-changes&name=users.csv', 'h\n');

    assert.equal(answer.status, 403, missing);
    const ordered = ['users:read', 'users:write', 'users:bulk-actions'].slice(
      0,
      ['users:read', 'users:write', 'users:bulk-actions'].indexOf(missing) + 1,
    );
    settled(world.coverageChecks, ordered, missing);
    settled(world.order[0], 'sync', 'The connection read stands first.');
    assert.equal(world.created.length, 0, missing);
    assert.equal(statements.length, 0, missing);
  }
  // A successful upload runs every check in order, after the connection read.
  world.order = [];
  world.allowed = new Set(['users:read', 'users:write', 'users:bulk-actions']);
  const accepted = await upload('?mode=sync-changes&name=users.csv', 'h\n');
  assert.equal(accepted.status, 201);
  const ordered = world.order.slice(0, 4);
  settled(
    ordered,
    [
      'sync',
      'coverage users:read',
      'coverage users:write',
      'coverage users:bulk-actions',
    ],
    'The upload checks the three actions in order.',
  );
});

test('S5-B7 coverage the cancel and the repeat each check the three actions alone in order', async () => {
  const body = {
    planId: '66666666-6666-4666-8666-666666666666',
    planRevision: 1,
  };
  for (const [name, call] of [
    ['cancel', () => cancel('IMP-001', body)],
    ['revalidate', () => revalidate('IMP-001')],
  ])
    for (const missing of ['users:read', 'users:write', 'users:bulk-actions']) {
      world.coverageChecks = [];
      world.order = [];
      world.reads = [];
      statements = [];
      world.allowed = new Set(
        ['users:read', 'users:write', 'users:bulk-actions'].filter(
          (action) => action !== missing,
        ),
      );
      const answer = await call();
      assert.equal(answer.status, 403, `${name} ${missing}`);
      const ordered = ['users:read', 'users:write', 'users:bulk-actions'].slice(
        0,
        ['users:read', 'users:write', 'users:bulk-actions'].indexOf(missing) +
          1,
      );
      settled(world.coverageChecks, ordered, `${name} ${missing}`);
      assert.equal(statements.length, 0, `${name} ${missing}`);
      assert.equal(world.reads.length, 0, `${name} ${missing}`);
    }
  const all = ['users:read', 'users:write', 'users:bulk-actions'];
  const expectedOrder = [
    'sync',
    'coverage users:read',
    'coverage users:write',
    'coverage users:bulk-actions',
  ];
  world.allowed = new Set(all);
  world.job = jobOf({ plan: null, execution: null });
  world.visibleRow = visibleRowFor(world.job);
  world.coverageChecks = [];
  world.order = [];
  const cancelled = await cancel('IMP-001', body);
  assert.equal(cancelled.status, 201, cancelled.text);
  settled(
    world.coverageChecks,
    all,
    'The cancel checks the three actions in order.',
  );
  settled(
    world.order.slice(0, 4),
    expectedOrder,
    'The cancel checks the three actions in order after the connection read.',
  );
  await seedRevalidate();
  world.allowed = new Set(all);
  world.coverageChecks = [];
  world.order = [];
  world.created = [];
  world.starts = [];
  world.createAttempts = 0;
  world.laterRow = null;
  const repeated = await revalidate('IMP-001');
  assert.equal(repeated.status, 201, repeated.text);
  settled(
    world.coverageChecks,
    all,
    'The repeat checks the three actions in order.',
  );
  settled(
    world.order.slice(0, 4),
    expectedOrder,
    'The repeat checks the three actions in order after the connection read.',
  );
});

test('S5-B8 execute route checks the three actions, parses the body, and answers 200 through the execute service', async () => {
  const all = ['users:read', 'users:write', 'users:bulk-actions'];
  const expectedOrder = [
    'sync',
    'coverage users:read',
    'coverage users:write',
    'coverage users:bulk-actions',
  ];
  for (const missing of all) {
    world.coverageChecks = [];
    world.order = [];
    world.executeCalls = [];
    world.allowed = new Set(all.filter((action) => action !== missing));
    const body = {
      planId: '55555555-5555-4555-8555-555555555555',
      planRevision: 1,
      typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
    };
    const refused = await execute('IMP-001', body);
    assert.equal(refused.status, 403, `${missing}: ${refused.text}`);
    settled(
      world.coverageChecks,
      all.slice(0, all.indexOf(missing) + 1),
      `execute ${missing}`,
    );
    assert.equal(world.executeCalls.length, 0, missing);
  }
  world.allowed = new Set(all);
  world.coverageChecks = [];
  world.order = [];
  world.executeCalls = [];
  const input = {
    planId: '55555555-5555-4555-8555-555555555555',
    planRevision: 1,
    typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
  };
  const answered = await execute('IMP-001', input);
  assert.equal(answered.status, 200, answered.text);
  assert.ok(isDeepStrictEqual(answered.json, world.executeAnswer));
  assert.equal(world.executeCalls.length, 1);
  assert.equal(world.executeCalls[0][2], 'IMP-001');
  assert.ok(isDeepStrictEqual(world.executeCalls[0][3], input));
  settled(
    world.coverageChecks,
    all,
    'The execute checks the three actions in order.',
  );
  settled(
    world.order.slice(0, 4),
    expectedOrder,
    'The execute checks the three actions after the connection read.',
  );
  world.executeCalls = [];
  const unknownKey = await execute('IMP-001', { ...input, extra: 1 });
  assert.equal(unknownKey.status, 400, unknownKey.text);
  assert.equal(world.executeCalls.length, 0);
  settled(world.coverageChecks, all, 'A refused body runs no coverage check.');
});

test('S5-B7 coverage the report and the file check users read alone', async () => {
  const uploadText = fileOf([
    userEditHeaders([CATEGORY]),
    templateRow(CATEGORY, {
      userId: 'u-2',
      name: 'User',
      primaryEmail: 'u2@example.org',
      currentStatus: 'ACTIVE',
      newStatus: 'SUSPENDED',
      orgUnitPath: '/Students',
      'Student_Data.Field0': 'Room A',
      checksum: '',
    }),
  ]);
  const seeded = await seedRows(
    [
      {
        kind: 'refused',
        row: 2,
        userId: 'u-2',
        reasons: [refusedReason()],
      },
    ],
    { job: jobOf({ plan: null }), perBatch: 1, uploadText },
  );
  world.job = seeded.job;
  world.visibleRow = visibleRowFor(seeded.job);
  for (const [name, call] of [
    ['report', () => report('IMP-001')],
    ['rejected', () => download('IMP-001')],
  ]) {
    world.coverageChecks = [];
    world.allowed = new Set();
    const answer = await call();
    assert.equal(answer.status, 403, name);
    settled(world.coverageChecks, ['users:read'], name);
  }
  world.coverageChecks = [];
  world.allowed = new Set(['users:read']);
  const answer = await report('IMP-001');
  assert.equal(answer.status, 200);
  settled(
    world.coverageChecks,
    ['users:read'],
    'The report checks users:read alone.',
  );
  world.coverageChecks = [];
  const fileAnswer = await download('IMP-001');
  assert.equal(fileAnswer.status, 200, fileAnswer.text);
  settled(
    world.coverageChecks,
    ['users:read'],
    'The rejected rows file checks users:read alone.',
  );
});

// ---------------------------------------------------------------------------
// Upload (guards 3 to 10)
// ---------------------------------------------------------------------------

test('S5-B7 upload the query check answers the fixed 400 before every SQL call and repeats no query value', async () => {
  const marker = 'PLANTED_QUERY_MARKER';
  for (const query of [
    `?mode=${marker}&name=users.csv`,
    `?mode=sync-changes&name=users.csv&${marker}=1`,
    '?mode=sync-changes',
    `?mode=sync-changes&name=${'a'.repeat(256)}`,
    `?mode=${'x'.repeat(64)}&name=users.csv`,
    '?mode=sync-changes&name=users.csv&unknown=1',
  ]) {
    world.order = [];
    statements = [];
    const answer = await upload(query, 'h\n');
    assert.equal(answer.status, 400, query);
    assert.equal(answer.json['code'], 'invalid-request', query);
    assert.equal(
      answer.json['message'],
      'The request is invalid. Check the values and retry.',
      query,
    );
    assert.equal(answer.text.includes(marker), false, query);
    assert.equal(answer.text.includes('a'.repeat(256)), false, query);
    settled(world.order, [], `${query}: no connection or coverage call runs.`);
    assert.equal(statements.length, 0, query);
    assert.equal(world.created.length, 0, query);
  }
});

test('S5-B7 upload the body type is text/csv alone and every other type fails before the route', async () => {
  world.order = [];
  statements = [];
  const asJson = await postJson(
    '/api/users/imports?mode=sync-changes&name=users.csv',
    { csv: 'h\n' },
  );
  assert.equal(asJson.status, 403);
  settled(world.order, [], 'The guard refuses a JSON body before the route.');
  assert.equal(statements.length, 0);
  const noType = await request(
    '/api/users/imports?mode=sync-changes&name=users.csv',
    { method: 'POST', body: 'h\n' },
  );
  assert.equal(noType.status, 403);
  settled(world.order, [], 'A body without text/csv is refused.');
  const accepted = await upload('?mode=sync-changes&name=users.csv', 'h\n');
  assert.equal(accepted.status, 201);
});

test('S5-B7 upload the order is sync, the three checks, categories, the job row, the write, and the start', async () => {
  const answer = await upload('?mode=sync-changes&name=users.csv', 'h\n');
  assert.equal(answer.status, 201);
  settled(
    world.order,
    [
      'sync',
      'coverage users:read',
      'coverage users:write',
      'coverage users:bulk-actions',
      'categories',
      'create-row',
      'store-write',
      'first-byte',
      'orchestration',
    ],
    'The read order stands before the job row, and the job row before the first stored byte.',
  );
  assert.equal(world.created.length, 1, 'The job row exists.');
  assert.equal(world.writeStarts.length, 1);
  assert.equal(
    world.writeStarts[0].created,
    1,
    'The job row exists before the store call.',
  );
  assert.equal(
    world.firstBytes.length,
    1,
    'The first stored byte follows the job row.',
  );
  assert.equal(world.firstBytes[0].created, 1);
  assert.equal(statements.length, 1, 'One create_job call runs.');
  assert.equal(statements[0].text.includes('cc.create_job('), true);
});

test('S5-B7 upload a categories fault starts no job row and stores no file', async () => {
  world.categoriesThrows = new ForbiddenException({ reason: 'categories' });
  world.order = [];
  const answer = await upload('?mode=sync-changes&name=users.csv', 'h\n');
  assert.equal(answer.status, 403);
  assert.equal(world.created.length, 0);
  assert.equal(world.order.includes('store-write'), false);
  assert.equal(world.starts.length, 0);
  assert.equal(statements.length, 0);
});

test('S5-B7 upload a missing connection answers 409 connection-required and writes nothing', async () => {
  world.syncMode = 'none';
  world.order = [];
  const answer = await upload('?mode=sync-changes&name=users.csv', 'h\n');
  assert.equal(answer.status, 409);
  assert.equal(answer.json['reason'], 'connection-required');
  settled(world.order, ['sync'], 'The connection read refuses the upload.');
  assert.equal(world.created.length, 0);
  assert.equal(statements.length, 0);
  assert.equal(world.starts.length, 0);
  assert.equal(world.order.includes('store-write'), false);
  settled(await filesIn(dir), [], 'No file stands.');
});

test('S5-B7 upload a create refusal leaves no row, file, or start', async () => {
  world.createThrows = new ForbiddenException({ reason: 'forbidden' });
  world.order = [];
  const answer = await upload('?mode=sync-changes&name=users.csv', 'h\n');
  assert.equal(answer.status, 403);
  assert.equal(answer.json['reason'], 'forbidden');
  assert.equal(world.createAttempts, 1);
  assert.equal(world.created.length, 0);
  assert.equal(world.abandoned.length, 0);
  assert.equal(world.order.includes('store-write'), false);
  assert.equal(world.starts.length, 0);
  settled(await filesIn(dir), [], 'No file stands.');
});

test('S5-B7 upload an interrupted body abandons the row and leaves no upload or config', async () => {
  const body = {
    async *[Symbol.asyncIterator]() {
      yield Buffer.from('id,name\n');
      throw new Error('The client stopped halfway.');
    },
  };
  await assert.rejects(
    () =>
      service.upload(
        session,
        world.sync,
        { mode: 'sync-changes', name: 'users.csv' },
        world.categories,
        body,
        correlationId,
      ),
    (error) => {
      assert.equal(error.getStatus(), 503);
      assert.equal(error.getResponse().reason, 'storage-unavailable');
      return true;
    },
  );
  assert.equal(world.created.length, 1);
  const jobId = world.created[0].answer.jobId;
  settled(world.abandoned, [jobId], 'The interrupted upload abandons its row.');
  assert.equal(
    world.starts.length,
    0,
    'The interrupted upload starts nothing.',
  );
  const createAt = world.order.indexOf('create-row');
  const byteAt = world.order.indexOf('first-byte');
  assert.ok(
    createAt >= 0 && byteAt > createAt,
    'The job row stands before the first received byte.',
  );
  assert.equal(await activeStore.exists(uploadPath(jobId)), false);
  assert.equal(await activeStore.exists(jobConfigPath(jobId)), false);
  const remaining = await filesIn(dir);
  assert.equal(
    remaining.some((name) => name.includes(jobId)),
    false,
    'The refused job folder holds no file.',
  );
});

test('S5-B7 upload the store limit passes one byte below a lowered limit and refuses one byte above', async () => {
  world.writeCap = 64;
  const below = await upload(
    '?mode=sync-changes&name=users.csv',
    'a'.repeat(63),
  );
  assert.equal(below.status, 201, below.text);
  assert.equal(below.json.sizeBytes, 63);
  assert.equal(world.writeMaxBytes[0], UPLOAD_MAX);
  // The next upload is refused at one byte above the lowered cap.
  world.created = [];
  world.abandoned = [];
  world.writeMaxBytes = [];
  const above = await upload(
    '?mode=sync-changes&name=users.csv',
    'a'.repeat(65),
  );
  assert.equal(above.status, 503);
  assert.equal(above.json['reason'], 'storage-unavailable');
  assert.equal(world.created.length, 1);
  const refusedJobId = world.created[0].answer.jobId;
  assert.equal(world.writeMaxBytes[0], UPLOAD_MAX);
  settled(
    world.abandoned,
    [refusedJobId],
    'The store limit abandons the row it created.',
  );
  assert.equal(world.starts.length, 1, 'The refused upload starts nothing.');
  assert.equal(world.writeStarts.length, 2);
  assert.equal(
    statements.filter(({ text }) => text.includes('cc.create_job(')).length,
    2,
  );
  // The staging file is removed by the store, so the refused job folder holds no upload.csv.
  assert.equal(await activeStore.exists(uploadPath(refusedJobId)), false);
  assert.equal(await activeStore.exists(jobConfigPath(refusedJobId)), false);
  const files = await filesIn(dir);
  assert.equal(
    files.some((name) => name.includes(refusedJobId)),
    false,
    'The refused job folder holds no file.',
  );
});

test('S5-B7 upload a store fault removes the row, answers 503 storage-unavailable, and starts nothing', async () => {
  world.storageFault = true;
  const answer = await upload('?mode=sync-changes&name=users.csv', 'h\n');
  assert.equal(answer.status, 503);
  assert.equal(answer.json['reason'], 'storage-unavailable');
  assert.equal(world.created.length, 1);
  const jobId = world.created[0].answer.jobId;
  settled(world.abandoned, [jobId], 'The store fault abandons its own row.');
  assert.equal(world.starts.length, 0);
  assert.equal(await activeStore.exists(uploadPath(jobId)), false);
  assert.equal(await activeStore.exists(jobConfigPath(jobId)), false);
  const remaining = await filesIn(dir);
  assert.equal(
    remaining.some((name) => name.includes(jobId)),
    false,
    'The store fault leaves no file.',
  );
});

test('S5-B7 upload a definite start refusal removes the row and an uncertain fault keeps it', async () => {
  world.startFails = 'definite';
  const definite = await upload('?mode=sync-changes&name=users.csv', 'h\n');
  assert.equal(definite.status, 503);
  assert.equal(world.created.length, 1);
  const definiteId = world.created[0].answer.jobId;
  settled(
    world.abandoned,
    [definiteId],
    'The definite refusal abandons its own row.',
  );
  assert.equal(world.starts.length, 0);
  assert.equal(await activeStore.exists(jobConfigPath(definiteId)), true);
  // An uncertain refusal keeps the row and abandons nothing.
  world.created = [];
  world.abandoned = [];
  world.startFails = 'uncertain';
  const uncertain = await upload('?mode=sync-changes&name=users.csv', 'h\n');
  assert.equal(uncertain.status, 503);
  assert.equal(world.abandoned.length, 0);
  assert.equal(world.created.length, 1);
  assert.equal(world.starts.length, 0);
  assert.equal(
    await activeStore.exists(jobConfigPath(world.created[0].answer.jobId)),
    true,
  );
});

test('S5-B7 upload the mode is the action, no target OrgUnit stands, and the options pass their schema', async () => {
  for (const mode of ['sync-changes', 'sync-all-rows']) {
    world.created = [];
    world.starts = [];
    statements = [];
    const answer = await upload(
      `?mode=${mode}&name=users-2026-12-31.csv`,
      'h\n',
    );
    assert.equal(answer.status, 201, mode);
    const created = world.created[0].values;
    assert.equal(created[4], 'userImportValidate', 'The job type.');
    assert.equal(created[5], 'job_execution', 'The workflow.');
    assert.equal(created[6], null, 'No target count.');
    assert.equal(created[7], null, 'No target OrgUnit.');
    assert.equal(created[10], mode, 'The mode stands as the action.');
    const jobId = world.created[0].answer.jobId;
    const config = await activeStore.readJson(jobConfigPath(jobId), MAX);
    const parsed = userImportJobOptionsSchema.safeParse(config['options']);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error));
    assert.equal(parsed.data.mode, mode);
    settled(
      parsed.data.categories,
      [CATEGORY],
      'The categories of the upload are frozen in the options.',
    );
    assert.equal(parsed.data.source.type, 'csv');
    assert.equal(parsed.data.source.path, uploadPath(jobId));
    assert.equal(parsed.data.source.name, 'users-2026-12-31.csv');
    assert.equal(parsed.data.source.sizeBytes, 2);
    assert.equal(
      config['action'],
      undefined,
      'The action stays off jobConfig.',
    );
  }
});

// ---------------------------------------------------------------------------
// Source check (guard 32)
// ---------------------------------------------------------------------------

const forbiddenImportNames =
  /\bcc\.(?:users|lock_import_plan|execute_import_plan)\b/;

test('S5-B7 no user read: the user import service names no cc.users, no lock, and no execute', async () => {
  const source = await readFile(
    new URL('./user-imports.ts', import.meta.url),
    'utf8',
  );
  assert.equal(
    forbiddenImportNames.test(source),
    false,
    'The user import service names no cc.users, lock, or execute.',
  );
  // The planted line proves the search pattern catches each forbidden name.
  for (const line of [
    'SELECT * FROM cc.users',
    'SELECT cc.lock_import_plan(...)',
    'SELECT cc.execute_import_plan(...)',
  ])
    assert.equal(
      forbiddenImportNames.test(line),
      true,
      `The search catches ${line}.`,
    );
});

// ---------------------------------------------------------------------------
// Report fixtures and helpers
// ---------------------------------------------------------------------------

/** Build one validation job whose batch results and step index agree with the rows given. */
async function seedRows(
  rows,
  {
    job = jobOf(),
    outputs = null,
    perBatch = 10,
    summary = null,
    refresh = { staleUsersRead: 0, oldestObservedAt: null },
    warnings = null,
    sourceRecords = [],
    configOptions = null,
    uploadText = 'h\n',
  } = {},
) {
  const batchFiles = [];
  const batchCount = Math.max(1, Math.ceil(rows.length / perBatch));
  for (let batch = 0; batch < batchCount; batch += 1) {
    const inside = rows.slice(batch * perBatch, (batch + 1) * perBatch);
    const success = [];
    const failure = [];
    for (const entry of inside) {
      if (entry.kind !== 'refused')
        success.push({
          [entry.userId]: validatedRow(entry.row, {
            userName: entry.userName,
            changes: entry.changes ?? [],
            warnings: entry.warnings ?? [],
          }),
        });
      else
        failure.push({
          [entry.userId ?? `refused-${entry.row}`]: refusedRow(
            entry.row,
            entry.reasons ?? [],
            { userName: entry.userName, primaryEmail: entry.primaryEmail },
          ),
        });
    }
    batchFiles.push({ success, failure });
  }
  const index = {
    version: 1,
    batches: batchFiles.map((file, batch) => {
      const first = rows[batch * perBatch];
      return {
        firstRow: first ? first.row : null,
        changes: file.success.reduce(
          (sum, item) => sum + Object.values(item)[0].changes.length,
          0,
        ),
        rejected: file.failure.length,
        warnings: file.success.reduce(
          (sum, item) => sum + Object.values(item)[0].warnings.length,
          0,
        ),
      };
    }),
  };
  const proposed = rows.filter((entry) => entry.kind === 'valid').length;
  const rejected = rows.filter((entry) => entry.kind === 'refused').length;
  const unchanged = rows.filter((entry) => entry.kind === 'unchanged').length;
  const noChangeNeeded = rows.filter(
    (entry) => entry.kind === 'no-change',
  ).length;
  const changes = rows.reduce(
    (sum, entry) =>
      sum + (entry.kind === 'valid' ? (entry.changes?.length ?? 0) : 0),
    0,
  );
  const attributeChanges = rows.reduce(
    (sum, entry) =>
      sum +
      (entry.kind === 'valid'
        ? (entry.changes ?? []).filter((change) => change.type === 'attribute')
            .length
        : 0),
    0,
  );
  const attributeUsers = rows.filter(
    (entry) =>
      entry.kind === 'valid' &&
      (entry.changes ?? []).some((change) => change.type === 'attribute'),
  ).length;
  const moves = rows.reduce(
    (sum, entry) =>
      sum +
      (entry.kind === 'valid'
        ? (entry.changes ?? []).filter((change) => change.type === 'org-unit')
            .length
        : 0),
    0,
  );
  const reactivations = rows.reduce(
    (sum, entry) =>
      sum +
      (entry.kind === 'valid'
        ? (entry.changes ?? []).filter(
            (change) =>
              change.type === 'status' && change.newValue === 'active',
          ).length
        : 0),
    0,
  );
  const suspensions = rows.reduce(
    (sum, entry) =>
      sum +
      (entry.kind === 'valid'
        ? (entry.changes ?? []).filter(
            (change) =>
              change.type === 'status' && change.newValue === 'suspended',
          ).length
        : 0),
    0,
  );
  const computedOutputs = outputsOf({
    counts: {
      rows: rows.length,
      unchanged,
      noChangeNeeded,
      proposed,
      rejected,
    },
    summary: {
      ...emptySummary(changes),
      attributeChanges,
      attributeUsers,
      moves,
      reactivations,
      suspensions,
      ...(summary ?? {}),
    },
    refresh,
    warnings:
      warnings ??
      rows.reduce(
        (sum, entry) =>
          sum + (entry.kind === 'valid' ? (entry.warnings?.length ?? 0) : 0),
        0,
      ),
  });
  const seeded = await seedJob({
    job,
    outputs: outputs ?? computedOutputs,
    index,
    batches: batchFiles,
    sourceRecords,
    uploadText,
    configOptions,
  });
  return seeded;
}

const reportRowSchemaCheck = (response) => {
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.view !== undefined, true);
};

test('S5-B7 report an ID without the IMP form answers 404 job-not-found before any SQL call', async () => {
  for (const displayId of [
    'EXP-001',
    '11111111-1111-4111-8111-111111111111',
    'IMP-1',
    'IMP-01',
    'IMP-001x',
    'imp-001',
    'IMP-',
  ]) {
    world.visibleReads = [];
    statements = [];
    const answer = await report(displayId);
    assert.equal(answer.status, 404, displayId);
    assert.equal(answer.json['reason'], 'job-not-found', displayId);
    assert.equal(world.visibleReads.length, 0, displayId);
    assert.equal(statements.length, 0, displayId);
  }
  // Three digits are the shortest valid form.
  world.visibleRow = null;
  const valid = await report('IMP-1234');
  assert.equal(valid.status, 404);
  assert.equal(world.visibleReads.length, 1);
});

test('S5-B7 report the scope compare is the requester alone, skips the state executed, and refuses a NULL revision', async () => {
  const seeded = await seedRows(
    [
      {
        kind: 'valid',
        row: 2,
        userId: 'u-2',
        changes: [changeOf(1)],
      },
    ],
    {
      job: jobOf({
        plan: {
          planId: executionOne,
          revision: 1,
          state: 'open',
          expiresAt: at(HOUR),
          changedBy: null,
          changedByDisplayName: null,
          changedAt: null,
        },
      }),
    },
  );
  world.visibleRow = visibleRowFor(seeded.job, 1, 2);
  const changed = await report('IMP-001');
  assert.equal(changed.status, 409);
  assert.equal(changed.json['reason'], 'scope-changed');
  // A NULL execution revision or NULL actor revision refuses the requester on both routes.
  world.visibleRow = visibleRowFor(seeded.job, null, 1);
  let nullAnswer = await report('IMP-001');
  assert.equal(nullAnswer.status, 409);
  assert.equal(nullAnswer.json['reason'], 'scope-changed');
  nullAnswer = await download('IMP-001');
  assert.equal(nullAnswer.status, 409);
  assert.equal(nullAnswer.json['reason'], 'scope-changed');
  world.visibleRow = visibleRowFor(seeded.job, 1, null);
  nullAnswer = await report('IMP-001');
  assert.equal(nullAnswer.status, 409);
  assert.equal(nullAnswer.json['reason'], 'scope-changed');
  nullAnswer = await download('IMP-001');
  assert.equal(nullAnswer.status, 409);
  assert.equal(nullAnswer.json['reason'], 'scope-changed');
  // A person who is not the requester does not compare, and reads the report.
  world.visibleRow = visibleRowFor(
    { ...seeded.job, requestedBy: otherActor },
    1,
    2,
  );
  const notRequester = await report('IMP-001');
  assert.equal(notRequester.status, 200, notRequester.text);
  // Another requester with an executed plan reads without the compare.
  world.visibleRow = visibleRowFor(
    {
      ...seeded.job,
      plan: {
        planId: executionOne,
        revision: 2,
        state: 'executed',
        expiresAt: at(HOUR),
        changedBy: actor,
        changedByDisplayName: null,
        changedAt: at(0),
      },
    },
    1,
    2,
  );
  const executed = await report('IMP-001');
  assert.equal(executed.status, 200, executed.text);
  // Equal revisions pass the compare as requester.
  world.visibleRow = visibleRowFor(seeded.job, 4, 4);
  assert.equal((await report('IMP-001')).status, 200);
});

test('S5-B7 report report-not-ready answers 409 with the job status before any file read', async () => {
  for (const status of [
    'accepted',
    'queued',
    'running',
    'failed',
    'cancelled',
  ]) {
    world.visibleRow = visibleRowFor(
      jobOf({ status, execution: status === 'accepted' ? null : undefined }),
      1,
      1,
    );
    world.readJsonPaths = [];
    const answer = await report('IMP-001');
    assert.equal(answer.status, 409, status);
    assert.equal(answer.json['reason'], 'report-not-ready', status);
    assert.equal(answer.json['status'], status, status);
    assert.equal(world.readJsonPaths.length, 0, status);
    if (status === 'accepted') {
      const fileAnswer = await download('IMP-001');
      assert.equal(fileAnswer.status, 409);
      assert.equal(fileAnswer.json['reason'], 'report-not-ready');
      assert.equal(fileAnswer.json['status'], 'accepted');
      assert.equal(world.readJsonPaths.length, 0);
    }
  }
  // A completed execution without a plan row is reportable only with a plan; a null execution
  // of a completed plan never reports ready.
  world.visibleRow = visibleRowFor(
    jobOf({ status: 'completed-with-errors' }),
    1,
    1,
  );
  await seedRows([{ kind: 'no-change', row: 2, userId: 'u-2' }], {
    job: world.visibleRow.result,
    outputs: outputsOf({
      counts: {
        proposed: 0,
        rejected: 0,
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 1,
      },
    }),
  });
  const ready = await report('IMP-001');
  assert.equal(ready.status, 200, ready.text);
});

test('S5-B7 report a missing or wrong job file answers 503 and never a guess', async () => {
  const rows = [
    {
      kind: 'valid',
      row: 2,
      userId: 'u-2',
      changes: [changeOf(1)],
    },
  ];
  // Wrong results schema.
  const badResults = await seedRows(rows);
  world.visibleRow = visibleRowFor(badResults.job);
  await rm(
    path.join(
      dir,
      'jobs',
      resultsPath(badResults.jobId, badResults.executionId),
    ),
    { force: true },
  );
  let answer = await report('IMP-001');
  assert.equal(answer.status, 503);
  assert.equal(answer.json['reason'], 'job-store-unavailable');
  // Wrong step index file.
  const badIndex = await seedRows(rows);
  world.visibleRow = visibleRowFor(badIndex.job);
  await rm(
    path.join(dir, 'jobs', resultsPath(badIndex.jobId, badIndex.executionId)),
    { force: true },
  );
  await writeJson(resultsPath(badIndex.jobId, badIndex.executionId), {
    outputs: outputsOf({
      counts: {
        proposed: 1,
        rejected: 0,
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 0,
      },
    }),
  });
  await rm(
    path.join(
      dir,
      'jobs',
      stepIndexPath(badIndex.jobId, badIndex.executionId, 'validateRows'),
    ),
    { force: true },
  );
  answer = await report('IMP-001');
  assert.equal(answer.status, 503);
  assert.equal(answer.json['reason'], 'job-store-unavailable');
  // Wrong batch file schema.
  const badBatch = await seedRows(rows);
  world.visibleRow = visibleRowFor(badBatch.job);
  await rm(
    path.join(
      dir,
      'jobs',
      batchResultsPath(badBatch.jobId, badBatch.executionId, 'validateRows', 0),
    ),
    { force: true },
  );
  await writeJson(
    batchResultsPath(badBatch.jobId, badBatch.executionId, 'validateRows', 0),
    { success: 'wrong', failure: [] },
  );
  answer = await report('IMP-001');
  assert.equal(answer.status, 503);
  assert.equal(answer.json['reason'], 'job-store-unavailable');
});

test('S5-B7 report and file refuse incomplete results and a missing or wrong upload before success', async () => {
  const headers = userEditHeaders([CATEGORY]);
  const uploadText = fileOf([
    headers,
    templateRow(CATEGORY, {
      userId: 'u-2',
      name: 'User 2',
      primaryEmail: 'u2@example.org',
      currentStatus: 'ACTIVE',
      newStatus: 'SUSPENDED',
      orgUnitPath: '/Students',
      'Student_Data.Field0': 'Room A',
      checksum: '',
    }),
    templateRow(CATEGORY, {
      userId: 'u-3',
      name: 'User 3',
      primaryEmail: 'u3@example.org',
      currentStatus: 'ACTIVE',
      newStatus: 'SUSPENDED',
      orgUnitPath: '/Students',
      'Student_Data.Field0': 'Room A',
      checksum: '',
    }),
  ]);
  const sourceRejected = {
    k: 'rejected',
    row: 3,
    deviceIdCell: 'ID-u-3',
    reasons: [
      {
        code: 'user-unknown',
        column: 'User ID',
        submittedValue: 'ID-u-3',
        reason: USER_IMPORT_REJECTION_TEXTS['user-unknown'],
      },
    ],
  };
  const rejectedOutputs = outputsOf({
    counts: {
      rows: 1,
      unchanged: 0,
      noChangeNeeded: 0,
      proposed: 0,
      rejected: 1,
    },
    summary: emptySummary(),
    warnings: 0,
  });
  // A matching source entry gives one report row and one CSV row.
  const matched = await seedRows([], {
    job: jobOf({ plan: null }),
    outputs: rejectedOutputs,
    sourceRecords: [sourceRejected],
    uploadText,
  });
  world.visibleRow = visibleRowFor(matched.job);
  const matchedReport = await report('IMP-001', '?view=rejected');
  reportRowSchemaCheck(matchedReport);
  assert.equal(matchedReport.json.total, 1);
  assert.equal(matchedReport.json.rows.length, 1);
  const matchedFile = await downloadText();
  const matchedRecords = csvRecords(matchedFile.text);
  assert.equal(matchedRecords.length, 2);
  assert.equal(matchedRecords[1][matchedRecords[1].length - 2], '\t3');
  assert.equal(
    matchedRecords[1][matchedRecords[1].length - 1],
    USER_IMPORT_REJECTION_TEXTS['user-unknown'],
  );
  // The same outputs with an empty source give 503 on the report and fail the transfer.
  const missingSource = await seedRows([], {
    job: jobOf({ plan: null }),
    outputs: rejectedOutputs,
    sourceRecords: [],
    uploadText,
  });
  world.visibleRow = visibleRowFor(missingSource.job);
  const noRows = await report('IMP-001', '?view=rejected');
  assert.equal(noRows.status, 503);
  assert.equal(noRows.json['reason'], 'job-store-unavailable');
  let transferCompleted = false;
  let transferStatus = 0;
  await new Promise((resolve) => {
    let finished = false;
    const done = (completed) => {
      if (finished) return;
      finished = true;
      transferCompleted = completed;
      resolve();
    };
    const outgoing = httpRequest(
      `${origin}/api/users/imports/IMP-001/rejected`,
      {
        method: 'GET',
        agent: false,
        headers: {
          origin,
          'x-csrf-token': session.csrfToken,
        },
      },
      (incoming) => {
        transferStatus = incoming.statusCode ?? 0;
        incoming.resume();
        incoming.on('end', () => done(true));
        incoming.on('error', () => done(false));
        incoming.on('close', () => {
          if (!incoming.complete) done(false);
        });
      },
    );
    outgoing.on('error', () => done(false));
    outgoing.end();
  });
  assert.equal(
    transferCompleted,
    false,
    `The inconsistent transfer must not complete with ${transferStatus}.`,
  );
  // Declared warnings with an empty source give 503 on the warnings view.
  const warned = await seedRows([], {
    job: jobOf({ plan: null }),
    outputs: outputsOf({
      counts: {
        rows: 0,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 0,
      },
      warnings: 11,
    }),
    sourceRecords: [],
  });
  world.visibleRow = visibleRowFor(warned.job);
  const noWarnings = await report('IMP-001', '?view=warnings');
  assert.equal(noWarnings.status, 503);
  assert.equal(noWarnings.json['reason'], 'job-store-unavailable');
  // A missing upload, a wrong header, a missing source file, and a missing batch file answer
  // 503 before the download commits its headers.
  const missingUpload = await seedRows(
    [{ kind: 'refused', row: 2, userId: 'u-2', reasons: [refusedReason()] }],
    { job: jobOf({ plan: null }), perBatch: 1, uploadText },
  );
  world.visibleRow = visibleRowFor(missingUpload.job);
  await rm(path.join(dir, 'jobs', uploadPath(missingUpload.jobId)), {
    force: true,
  });
  let answer = await download('IMP-001');
  assert.equal(answer.status, 503);
  assert.equal(answer.json['reason'], 'job-store-unavailable');
  const wrongHeader = await seedRows(
    [{ kind: 'refused', row: 2, userId: 'u-2', reasons: [refusedReason()] }],
    { job: jobOf({ plan: null }), perBatch: 1, uploadText: 'h\n' },
  );
  world.visibleRow = visibleRowFor(wrongHeader.job);
  answer = await download('IMP-001');
  assert.equal(answer.status, 503);
  assert.equal(answer.json['reason'], 'job-store-unavailable');
  const missingSourceFile = await seedRows(
    [{ kind: 'refused', row: 2, userId: 'u-2', reasons: [refusedReason()] }],
    { job: jobOf({ plan: null }), perBatch: 1, uploadText },
  );
  world.visibleRow = visibleRowFor(missingSourceFile.job);
  await rm(
    path.join(
      dir,
      'jobs',
      batchPath(
        missingSourceFile.jobId,
        missingSourceFile.executionId,
        'readSource',
        1,
      ),
    ),
    { force: true },
  );
  answer = await download('IMP-001');
  assert.equal(answer.status, 503);
  assert.equal(answer.json['reason'], 'job-store-unavailable');
  const missingBatchFile = await seedRows(
    [{ kind: 'refused', row: 2, userId: 'u-2', reasons: [refusedReason()] }],
    { job: jobOf({ plan: null }), perBatch: 1, uploadText },
  );
  world.visibleRow = visibleRowFor(missingBatchFile.job);
  await rm(
    path.join(
      dir,
      'jobs',
      batchResultsPath(
        missingBatchFile.jobId,
        missingBatchFile.executionId,
        'validateRows',
        0,
      ),
    ),
    { force: true },
  );
  answer = await download('IMP-001');
  assert.equal(answer.status, 503);
  assert.equal(answer.json['reason'], 'job-store-unavailable');
  // A missing validateRows batch in a later page also fails before the download starts.
  const laterBatch = await seedRows(
    [
      { kind: 'refused', row: 2, userId: 'u-2', reasons: [refusedReason()] },
      { kind: 'refused', row: 3, userId: 'u-3', reasons: [refusedReason()] },
    ],
    { job: jobOf({ plan: null }), perBatch: 1, uploadText },
  );
  world.visibleRow = visibleRowFor(laterBatch.job);
  await rm(
    path.join(
      dir,
      'jobs',
      batchResultsPath(
        laterBatch.jobId,
        laterBatch.executionId,
        'validateRows',
        0,
      ),
    ),
    { force: true },
  );
  answer = await download('IMP-001');
  assert.equal(answer.status, 503);
  assert.equal(answer.json['reason'], 'job-store-unavailable');
});

test('S5-B7 report the 51 rows of state 13 give 14 changes on 10 users with pages of 10 and 4 and 8 rejected rows', async () => {
  const rows = [];
  let row = 2;
  // 30 unchanged rows with no changes.
  for (let index = 0; index < 30; index += 1) {
    rows.push({
      kind: 'unchanged',
      row: row,
      userId: `unchanged-${row}`,
      changes: [],
    });
    row += 1;
  }
  // 3 no-change rows.
  for (let index = 0; index < 3; index += 1) {
    rows.push({
      kind: 'no-change',
      row: row,
      userId: `nochange-${row}`,
      changes: [],
    });
    row += 1;
  }
  // 10 proposed users with 14 changes; user 9 straddles the first page of 10 entries.
  const amounts = [1, 1, 1, 1, 1, 2, 1, 1, 2, 3];
  for (let index = 0; index < amounts.length; index += 1) {
    const userId = `proposed-${index + 1}`;
    rows.push({
      kind: 'valid',
      row,
      userId,
      changes: Array.from({ length: amounts[index] }, (_, offset) =>
        changeOf(index * 10 + offset + 1, 'attribute'),
      ),
    });
    row += 1;
  }
  // 8 rejected rows.
  for (let index = 0; index < 8; index += 1) {
    rows.push({
      kind: 'refused',
      row,
      userId: `refused-${index + 1}`,
      reasons: [
        {
          code: 'user-unknown',
          column: 'User ID',
          submittedValue: `ID-${row}`,
          text: USER_IMPORT_REJECTION_TEXTS['user-unknown'],
        },
        {
          code: 'org-unit-unknown',
          column: 'Organization unit',
          submittedValue: '/Nowhere',
          text: 'The organization unit is unknown.',
        },
      ],
    });
    row += 1;
  }
  const seeded = await seedRows(rows, {
    perBatch: 10,
    summary: { attributeUsers: 10 },
  });
  world.visibleRow = visibleRowFor(seeded.job);
  const first = await report('IMP-001', '?view=proposed&page=0');
  reportRowSchemaCheck(first);
  assert.equal(first.json.total, 14);
  assert.equal(first.json.pageCount, 2);
  assert.equal(first.json.page, 0);
  assert.equal(first.json.rows.length, 9);
  assert.equal(
    first.json.rows.reduce((sum, entry) => sum + entry.changes.length, 0),
    10,
  );
  assert.equal(first.json.rows.at(-1).userId, 'proposed-9');
  assert.equal(first.json.rows.at(-1).changes.length, 1);
  assert.equal(first.json.counts.rows, 51);
  assert.equal(first.json.counts.proposed, 10);
  assert.equal(first.json.counts.rejected, 8);
  assert.equal(first.json.plan.planId, executionOne);
  assert.equal(first.json.plan.state, 'open');
  assert.equal(first.json.plan.changedBy, null);
  const second = await report('IMP-001', '?view=proposed&page=1');
  reportRowSchemaCheck(second);
  assert.equal(second.json.rows.length, 2);
  assert.equal(second.json.rows[0].userId, 'proposed-9');
  assert.equal(second.json.rows[0].row, first.json.rows.at(-1).row);
  assert.equal(second.json.rows[0].changes.length, 1);
  assert.equal(
    second.json.rows.reduce((sum, entry) => sum + entry.changes.length, 0),
    4,
  );
  const past = await report('IMP-001', '?view=proposed&page=99');
  assert.equal(
    past.json.page,
    1,
    'A page past the last page answers the last page.',
  );
  assert.equal(past.json.rows.length, 2);
  // All rejected rows stand on one page.
  const rejected = await report('IMP-001', '?view=rejected&page=0');
  reportRowSchemaCheck(rejected);
  assert.equal(rejected.json.total, 8);
  assert.equal(rejected.json.pageCount, 1);
  assert.equal(rejected.json.rows.length, 8);
  assert.equal(
    rejected.json.rows.every((entry) => entry.reasons.length === 2),
    true,
  );
  // The joined proposed pages hold the change entries of the job files by our own count.
  const changesFromJobFiles = [];
  for (let batch = 0; batch < Math.ceil(rows.length / 10); batch += 1) {
    const file = JSON.parse(
      await readFile(
        path.join(
          dir,
          'jobs',
          batchResultsPath(
            seeded.jobId,
            seeded.executionId,
            'validateRows',
            batch,
          ),
        ),
        'utf8',
      ),
    );
    for (const item of file.success) {
      const value = Object.values(item)[0];
      for (const change of value.changes)
        changesFromJobFiles.push(`${value.row}:${JSON.stringify(change)}`);
    }
  }
  const joined = [
    ...first.json.rows.flatMap((entry) =>
      entry.changes.map((change) => `${entry.row}:${JSON.stringify(change)}`),
    ),
    ...second.json.rows.flatMap((entry) =>
      entry.changes.map((change) => `${entry.row}:${JSON.stringify(change)}`),
    ),
  ];
  assert.ok(isDeepStrictEqual(joined, changesFromJobFiles));
});

test('S5-B7 report rejected and warnings pages hold ten entries each and not-run is empty without a row file', async () => {
  const rows = [];
  for (let index = 0; index < 12; index += 1)
    rows.push({
      kind: 'refused',
      row: index + 2,
      userId: `r-${index}`,
      reasons: [
        {
          code: 'user-unknown',
          column: 'User ID',
          submittedValue: `ID-${index}`,
          text: USER_IMPORT_REJECTION_TEXTS['user-unknown'],
        },
        {
          code: 'org-unit-unknown',
          column: 'Organization unit',
          submittedValue: '/Nowhere',
          text: 'The organization unit is unknown.',
        },
      ],
    });
  const seeded = await seedRows(rows, {
    job: jobOf({ plan: null }),
  });
  world.visibleRow = visibleRowFor(seeded.job);
  const page0 = await report('IMP-001', '?view=rejected&page=0');
  reportRowSchemaCheck(page0);
  assert.equal(page0.json.total, 12);
  assert.equal(page0.json.pageCount, 2);
  assert.equal(page0.json.rows.length, 10);
  const page1 = await report('IMP-001', '?view=rejected&page=1');
  assert.equal(page1.json.rows.length, 2);
  // Warnings paginate by warning.
  const warningRows = [];
  for (let index = 0; index < 11; index += 1)
    warningRows.push({
      k: 'warning',
      row: null,
      deviceId: null,
      warning: `Warning ${index + 1}`,
    });
  const warned = await seedRows([], {
    job: jobOf({ plan: null }),
    outputs: outputsOf({
      counts: {
        rows: 0,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 0,
      },
      warnings: 11,
    }),
    sourceRecords: warningRows,
  });
  world.visibleRow = visibleRowFor(warned.job);
  const warnings0 = await report('IMP-001', '?view=warnings&page=0');
  reportRowSchemaCheck(warnings0);
  assert.equal(warnings0.json.total, 11);
  assert.equal(warnings0.json.pageCount, 2);
  assert.equal(warnings0.json.rows.length, 10);
  assert.equal(warnings0.json.rows[0].warnings.length, 1);
  const warnings1 = await report('IMP-001', '?view=warnings&page=1');
  assert.equal(warnings1.json.rows.length, 1);
  // not-run answers an empty page and opens no step index or source file.
  world.readJsonPaths = [];
  world.openReads = [];
  const notRun = await report('IMP-001', '?view=not-run');
  reportRowSchemaCheck(notRun);
  assert.equal(notRun.json.total, 0);
  assert.equal(notRun.json.pageCount, 1);
  assert.equal(notRun.json.rows.length, 0);
  assert.equal(notRun.json.page, 0);
  assert.equal(
    world.readJsonPaths.some(
      (filePath) =>
        filePath.includes('validateRows') || filePath.includes('batch1.json'),
    ),
    false,
  );
  assert.equal(world.openReads.length, 0);
});

test('S5-B8 report not-run pages by row over its own batches alone and stays empty without an executed plan', async () => {
  const applyJobId = '77777777-7777-4777-8777-777777777777';
  const rows = [
    { kind: 'valid', row: 2, userId: 'u-2', changes: [changeOf(1)] },
    {
      kind: 'valid',
      row: 3,
      userId: 'u-3',
      changes: [changeOf(2, 'attribute')],
    },
    { kind: 'valid', row: 4, userId: 'u-4', changes: [changeOf(3)] },
  ];
  const seeded = await seedRows(rows, {
    perBatch: 2,
    job: jobOf({
      plan: {
        planId: executionOne,
        revision: 2,
        state: 'executed',
        expiresAt: at(HOUR),
        changedBy: actor,
        changedByDisplayName: null,
        changedAt: at(0),
      },
      applyJob: { jobId: applyJobId, displayId: 'CHG-001', targetCount: 1 },
    }),
  });
  await writeJson(importNotRunPath(applyJobId), {
    version: 1,
    rows: [
      { batch: 0, row: 2, reason: 'no-change-needed' },
      { batch: 0, row: 3, reason: 'changed-after-validation' },
    ],
  });
  world.visibleRow = visibleRowFor(seeded.job);
  world.readJsonPaths = [];
  world.openReads = [];
  const answer = await report('IMP-001', '?view=not-run');
  reportRowSchemaCheck(answer);
  assert.equal(answer.json.total, 2);
  assert.equal(answer.json.pageCount, 1);
  assert.equal(answer.json.rows.length, 2);
  assert.equal(answer.json.rows[0].userId, 'u-2');
  assert.equal(answer.json.rows[0].row, 2);
  assert.ok(
    isDeepStrictEqual(answer.json.rows[0].notRun, {
      reason: 'no-change-needed',
      text: USER_IMPORT_NOT_RUN_TEXTS['no-change-needed'],
    }),
  );
  assert.ok(isDeepStrictEqual(answer.json.rows[0].changes, [changeOf(1)]));
  assert.equal(answer.json.rows[1].userId, 'u-3');
  assert.ok(
    isDeepStrictEqual(answer.json.rows[1].notRun, {
      reason: 'changed-after-validation',
      text: USER_IMPORT_NOT_RUN_TEXTS['changed-after-validation'],
    }),
  );
  assert.ok(
    isDeepStrictEqual(answer.json.rows[1].changes, [changeOf(2, 'attribute')]),
  );
  assert.ok(
    world.readJsonPaths.includes(
      batchResultsPath(seeded.jobId, seeded.executionId, 'validateRows', 0),
    ),
  );
  assert.equal(
    world.readJsonPaths.includes(
      batchResultsPath(seeded.jobId, seeded.executionId, 'validateRows', 1),
    ),
    false,
  );

  const openJob = jobOf({
    plan: {
      planId: executionOne,
      revision: 1,
      state: 'open',
      expiresAt: at(HOUR),
      changedBy: null,
      changedByDisplayName: null,
      changedAt: null,
    },
    applyJob: { jobId: applyJobId, displayId: 'CHG-001', targetCount: 1 },
  });
  const openSeeded = await seedRows(rows, { perBatch: 2, job: openJob });
  world.visibleRow = visibleRowFor(openSeeded.job);
  world.readJsonPaths = [];
  world.openReads = [];
  const empty = await report('IMP-001', '?view=not-run');
  assert.equal(empty.status, 200, empty.text);
  assert.equal(empty.json.total, 0);
  assert.equal(empty.json.rows.length, 0);
  assert.equal(
    [...world.readJsonPaths, ...world.openReads].some(
      (filePath) =>
        filePath.includes('importNotRun') || filePath.includes('validateRows'),
    ),
    false,
  );
  assert.equal(world.openReads.length, 0);
});

test('S5-B7 report closes each source reader on an early page and on a read error', async () => {
  const warningRows = [];
  for (let index = 0; index < 11; index += 1)
    warningRows.push({
      k: 'warning',
      row: null,
      deviceId: null,
      warning: `Warning ${index + 1}`,
    });
  const warned = await seedRows([], {
    job: jobOf({ plan: null }),
    outputs: outputsOf({
      counts: {
        rows: 0,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 0,
      },
      warnings: 11,
    }),
    sourceRecords: warningRows,
  });
  world.visibleRow = visibleRowFor(warned.job);
  const openRead = files.openRead;
  let opens = 0;
  let closes = 0;
  files.openRead = async (filePath) => {
    const stream = await openRead(filePath);
    if (!filePath.includes('batch1.json')) return stream;
    opens += 1;
    return (async function* () {
      try {
        yield* stream;
      } finally {
        closes += 1;
      }
    })();
  };
  try {
    const page = await report('IMP-001', '?view=warnings&page=0');
    assert.equal(page.status, 200, page.text);
    assert.equal(page.json.rows.length, 10);
    assert.equal(opens, 1);
    assert.equal(closes, 1, 'An early page closes the source reader.');
    const brokenBatch = path.join(
      dir,
      'jobs',
      batchPath(warned.jobId, warned.executionId, 'readSource', 1),
    );
    await chmod(brokenBatch, 0o644);
    await writeFile(brokenBatch, '{broken', 'utf8');
    opens = 0;
    closes = 0;
    const broken = await report('IMP-001', '?view=warnings&page=0');
    assert.equal(broken.status, 503, broken.text);
    assert.equal(opens, 1);
    assert.equal(closes, 1, 'A read error closes the source reader.');
  } finally {
    files.openRead = openRead;
  }
});

test('S5-B7 report the plan is null without a proposed row and no person read runs', async () => {
  const seeded = await seedRows(
    [
      {
        kind: 'refused',
        row: 2,
        userId: 'r-2',
        reasons: [
          {
            code: 'user-unknown',
            column: 'User ID',
            submittedValue: 'ID-2',
            text: USER_IMPORT_REJECTION_TEXTS['user-unknown'],
          },
        ],
      },
    ],
    {
      job: jobOf({
        plan: {
          planId: executionOne,
          revision: 1,
          state: 'open',
          expiresAt: at(HOUR),
          changedBy: actor,
          changedByDisplayName: null,
          changedAt: at(0),
        },
      }),
    },
  );
  world.visibleRow = visibleRowFor(seeded.job);
  world.peopleCalls = [];
  const answer = await report('IMP-001', '?view=rejected');
  reportRowSchemaCheck(answer);
  assert.equal(answer.json.plan, null);
  assert.equal(world.peopleCalls.length, 0);
});

test('S5-B7 report a page opens no upload.csv and opens at most five files together or thirteen apart', async () => {
  // Ten rejected rows in one batch: results, step index, source batch1, one validate file.
  const togetherRows = Array.from({ length: 10 }, (_, index) => ({
    kind: 'refused',
    row: index + 2,
    userId: `t-${index}`,
    reasons: [
      {
        code: 'user-unknown',
        column: 'User ID',
        submittedValue: `ID-${index}`,
        text: USER_IMPORT_REJECTION_TEXTS['user-unknown'],
      },
    ],
  }));
  const together = await seedRows(togetherRows, {
    job: jobOf({ plan: null }),
    perBatch: 10,
  });
  world.visibleRow = visibleRowFor(together.job);
  world.readJsonPaths = [];
  world.openReads = [];
  const togetherAnswer = await report('IMP-001', '?view=rejected&page=0');
  reportRowSchemaCheck(togetherAnswer);
  assert.equal(togetherAnswer.json.rows.length, 10);
  const filesOpened = [...world.readJsonPaths, ...world.openReads];
  assert.equal(
    filesOpened.some((filePath) => filePath.endsWith('/upload.csv')),
    false,
  );
  assert.ok(
    filesOpened.length <= 5,
    `The together page opened ${filesOpened.length} files.`,
  );
  // Ten rejected rows each in its own batch: results, index, source, ten validate files = 13.
  const apartRows = Array.from({ length: 10 }, (_, index) => ({
    kind: 'refused',
    row: 2 + index,
    userId: `a-${index}`,
    reasons: [
      {
        code: 'user-unknown',
        column: 'User ID',
        submittedValue: `ID-${index}`,
        text: USER_IMPORT_REJECTION_TEXTS['user-unknown'],
      },
    ],
  }));
  const apart = await seedRows(apartRows, {
    job: jobOf({ plan: null }),
    perBatch: 1,
  });
  world.visibleRow = visibleRowFor(apart.job);
  world.readJsonPaths = [];
  world.openReads = [];
  const apartAnswer = await report('IMP-001', '?view=rejected&page=0');
  reportRowSchemaCheck(apartAnswer);
  assert.equal(apartAnswer.json.rows.length, 10);
  const apartFiles = [...world.readJsonPaths, ...world.openReads];
  assert.equal(
    apartFiles.some((filePath) => filePath.endsWith('/upload.csv')),
    false,
  );
  assert.ok(
    apartFiles.length <= 13,
    `The apart page opened ${apartFiles.length} files.`,
  );
});

test('S5-B7 report 50,000 rows with mixed source and validation rejections join every page to the job files', async () => {
  const perBatch = 500;
  const batchCount = 100;
  const batchFiles = [];
  const batches = [];
  for (let batch = 0; batch < batchCount; batch += 1) {
    const first = 2 + batch * perBatch;
    const success = [];
    const failure = [];
    success.push({
      [`valid-${batch}`]: validatedRow(first, {
        userName: `Valid ${batch}`,
        changes: [changeOf(batch + 1)],
      }),
    });
    failure.push({
      [`refused-${batch}`]: refusedRow(first + 1, [
        {
          code: 'user-unknown',
          column: 'User ID',
          submittedValue: `ID-${first + 1}`,
          text: USER_IMPORT_REJECTION_TEXTS['user-unknown'],
        },
      ]),
    });
    success.push({
      [`warned-${batch}`]: validatedRow(first + 3, {
        userName: `Warned ${batch}`,
        warnings: [`Warning ${batch}`],
      }),
    });
    for (let offset = 0; offset < perBatch; offset += 1) {
      if (offset === 0 || offset === 1 || offset === 3) continue;
      if (offset === 2 && batch < 20) continue;
      const row = first + offset;
      success.push({
        [`unchanged-${row}`]: validatedRow(row, { userName: `User ${row}` }),
      });
    }
    batchFiles.push({ success, failure });
    batches.push({
      firstRow: first,
      changes: 1,
      rejected: 1,
      warnings: 1,
    });
  }
  const sourceRecords = [];
  for (let batch = 0; batch < 20; batch += 1)
    sourceRecords.push({
      k: 'rejected',
      row: 2 + batch * perBatch + 2,
      deviceIdCell: `ID-source-${batch}`,
      reasons: [
        {
          code: 'user-unknown',
          column: 'User ID',
          submittedValue: `ID-source-${batch}`,
          reason: USER_IMPORT_REJECTION_TEXTS['user-unknown'],
        },
      ],
    });
  for (let index = 0; index < 3; index += 1)
    sourceRecords.push({
      k: 'warning',
      row: null,
      deviceId: null,
      warning: `Source warning ${index + 1}`,
    });
  const summary = {
    ...emptySummary(100),
    attributeChanges: 0,
    attributeUsers: 0,
    suspensions: 100,
  };
  const job = jobOf();
  const seeded = await seedJob({
    job,
    outputs: outputsOf({
      counts: {
        rows: 50_000,
        unchanged: 49_780,
        noChangeNeeded: 0,
        proposed: 100,
        rejected: 120,
      },
      summary,
      warnings: 103,
    }),
    index: { version: 1, batches },
    batches: batchFiles,
    sourceRecords,
  });
  world.visibleRow = visibleRowFor(seeded.job);
  world.readJsonPaths = [];
  world.openReads = [];
  const pagesOf = async (view) => {
    const all = [];
    let total = null;
    let pageCount = null;
    for (let page = 0; ; page += 1) {
      const answer = await report('IMP-001', `?view=${view}&page=${page}`);
      reportRowSchemaCheck(answer);
      if (total === null) {
        total = answer.json.total;
        pageCount = answer.json.pageCount;
      }
      all.push(...answer.json.rows);
      if (page >= pageCount - 1) break;
    }
    return { total, pageCount, rows: all };
  };
  const proposed = await pagesOf('proposed');
  assert.equal(proposed.total, 100);
  assert.equal(proposed.pageCount, 10);
  assert.equal(
    proposed.rows.reduce((sum, row) => sum + row.changes.length, 0),
    100,
  );
  const rejected = await pagesOf('rejected');
  assert.equal(rejected.total, 120);
  assert.equal(rejected.pageCount, 12);
  assert.equal(rejected.rows.length, 120);
  const warnings = await pagesOf('warnings');
  assert.equal(warnings.total, 103);
  assert.equal(warnings.pageCount, 11);
  assert.equal(warnings.rows.length, 103);
  const opened = [...world.readJsonPaths, ...world.openReads];
  assert.equal(
    opened.some((filePath) => filePath.endsWith('/upload.csv')),
    false,
  );
  // Our own count from the job files.
  const changesFromFiles = [];
  const rejectedFromFiles = [];
  const warningsFromFiles = [];
  for (let batch = 0; batch < batchCount; batch += 1) {
    const file = JSON.parse(
      await readFile(
        path.join(
          dir,
          'jobs',
          batchResultsPath(
            seeded.jobId,
            seeded.executionId,
            'validateRows',
            batch,
          ),
        ),
        'utf8',
      ),
    );
    for (const item of file.success) {
      const value = Object.values(item)[0];
      for (const change of value.changes)
        changesFromFiles.push(`${value.row}:${JSON.stringify(change)}`);
      for (const warning of value.warnings)
        warningsFromFiles.push(`${value.row}:${warning}`);
    }
    for (const item of file.failure) {
      const value = Object.values(item)[0];
      rejectedFromFiles.push(value.row);
    }
  }
  for (const record of sourceRecords) {
    if (record.k === 'rejected') rejectedFromFiles.push(record.row);
    if (record.k === 'warning')
      warningsFromFiles.push(`null:${record.warning}`);
  }
  changesFromFiles.sort();
  rejectedFromFiles.sort((a, b) => a - b);
  warningsFromFiles.sort();
  const joinedChanges = proposed.rows
    .flatMap((row) =>
      row.changes.map((change) => `${row.row}:${JSON.stringify(change)}`),
    )
    .sort();
  assert.ok(isDeepStrictEqual(joinedChanges, changesFromFiles));
  const joinedRejected = rejected.rows
    .map((row) => row.row)
    .sort((a, b) => a - b);
  assert.ok(isDeepStrictEqual(joinedRejected, rejectedFromFiles));
  const joinedWarnings = warnings.rows
    .flatMap((row) => row.warnings.map((warning) => `${row.row}:${warning}`))
    .sort();
  assert.ok(isDeepStrictEqual(joinedWarnings, warningsFromFiles));
  // Page 11 of rejected holds the last ten validation files and opens no earlier batch.
  world.readJsonPaths = [];
  world.openReads = [];
  const late = await report('IMP-001', '?view=rejected&page=11');
  reportRowSchemaCheck(late);
  assert.equal(late.json.rows.length, 10);
  const lateFiles = [...world.readJsonPaths, ...world.openReads];
  assert.equal(
    lateFiles.some((filePath) => filePath.endsWith('/upload.csv')),
    false,
  );
  assert.ok(
    lateFiles.length <= 13,
    `The late page opened ${lateFiles.length} files.`,
  );
  assert.equal(
    lateFiles.includes(
      batchResultsPath(seeded.jobId, seeded.executionId, 'validateRows', 0),
    ),
    false,
    'A late page skips the earlier batches.',
  );
  assert.equal(
    lateFiles.includes(
      batchResultsPath(seeded.jobId, seeded.executionId, 'validateRows', 99),
    ),
    true,
  );
});

test('S5-B7 report an invalid query answers the fixed 400 and repeats no value', async () => {
  const marker = 'PLANTED_VIEW_MARKER';
  for (const query of [
    `?view=${marker}`,
    '?view=proposed&page=-1',
    '?view=proposed&page=abc',
    '?view=proposed&unknown=1',
  ]) {
    const answer = await report('IMP-001', query);
    assert.equal(answer.status, 400, query);
    assert.equal(answer.json['code'], 'invalid-request', query);
    assert.equal(answer.text.includes(marker), false, query);
  }
});

// ---------------------------------------------------------------------------
// Rejected rows file (guards 19 to 23)
// ---------------------------------------------------------------------------

const fileOf = (rows) => {
  const writer = createCsvWriter();
  return writer.start() + rows.map((row) => writer.row(row)).join('');
};
const csvRecords = (text) => {
  const reader = createCsvReader();
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
  return [...reader.push(clean), ...reader.end()].map((record) => record.cells);
};
const templateRow = (category, cells) =>
  userEditColumns([category]).map(({ key }) => cells[key] ?? '');

const refusedReason = (text = USER_IMPORT_REJECTION_TEXTS['user-unknown']) => ({
  code: 'user-unknown',
  column: 'User ID',
  submittedValue: 'ID-2',
  text,
});

/** Seed a job whose upload and rejected rows the file route returns under the given category. */
async function seedFile({
  category = CATEGORY,
  cellRows,
  reasons,
  sourceRecords = [],
  configMode = 'sync-changes',
} = {}) {
  const job = jobOf({ plan: null });
  const headers = userEditHeaders([category]);
  const dataRows = cellRows.map((cells) => templateRow(category, cells));
  const uploadText = fileOf([headers, ...dataRows]);
  const entries = reasons.map((rowReasons, index) => ({
    kind: 'refused',
    row: index + 2,
    userId: `u-${index + 2}`,
    reasons: rowReasons,
  }));
  const seeded = await seedRows(entries, {
    job,
    perBatch: Math.max(1, entries.length),
    uploadText,
    sourceRecords,
    configOptions: {
      mode: configMode,
      source: {
        type: 'csv',
        path: uploadPath(job.jobId),
        name: 'users.csv',
        sizeBytes: Buffer.byteLength(uploadText),
      },
      categories: [category],
    },
  });
  world.visibleRow = visibleRowFor(seeded.job);
  return seeded;
}

const downloadText = async (displayId = 'IMP-001') => {
  const answer = await download(displayId);
  assert.equal(answer.status, 200, answer.text);
  return answer;
};

test('S5-B7 file the headers come from the categories without a guard and the cells take the guard of each column', async () => {
  const job = jobOf({ plan: null });
  const headers = userEditHeaders([CATEGORY]);
  assert.ok(headers.some((header) => /\d/.test(header)));
  const cells = {
    userId: 'u-2',
    name: '=1+1',
    primaryEmail: 'Room;',
    currentStatus: 'ACTIVE',
    newStatus: 'SUSPENDED',
    orgUnitPath: '/Students',
    'Student_Data.Field0': 'Room A',
    checksum: '123',
  };
  const uploadText = fileOf([headers, templateRow(CATEGORY, cells)]);
  const seeded = await seedRows(
    [
      {
        kind: 'refused',
        row: 2,
        userId: 'u-2',
        reasons: [refusedReason('=FORMULA')],
      },
    ],
    {
      job,
      perBatch: 1,
      uploadText,
      configOptions: {
        mode: 'sync-changes',
        source: {
          type: 'csv',
          path: uploadPath(job.jobId),
          name: 'users.csv',
          sizeBytes: Buffer.byteLength(uploadText),
        },
        categories: [CATEGORY],
      },
    },
  );
  world.visibleRow = visibleRowFor(seeded.job);
  const answer = await downloadText();
  const records = csvRecords(answer.text);
  assert.equal(records.length, 2);
  settled(
    records[0],
    [...headers, 'Row', 'Reason'],
    'The header holds the category headers and no guard.',
  );
  assert.equal(
    records[0].some((cell) => cell.startsWith('\t')),
    false,
  );
  const row = records[1];
  const columnOf = Object.fromEntries(
    userEditColumns([CATEGORY]).map(({ key }, index) => [key, index]),
  );
  assert.equal(row[columnOf['name']], '\t=1+1');
  assert.equal(row[columnOf['primaryEmail']], '[read only]');
  assert.equal(row[columnOf['Student_Data.Field0']], 'Room A');
  // Row and Reason take the guard too.
  assert.equal(row[row.length - 2], '\t2');
  assert.equal(row[row.length - 1], '\t=FORMULA');
  // createCsvReader reads the header and the row back with the guarded cells.
  const reader = createCsvReader();
  const parsed = [
    ...reader.push(
      answer.text.startsWith('\uFEFF') ? answer.text.slice(1) : answer.text,
    ),
    ...reader.end(),
  ];
  assert.equal(parsed.length, 2);
  assert.ok(isDeepStrictEqual(parsed[0].cells, records[0]));
  assert.ok(isDeepStrictEqual(parsed[1].cells, records[1]));
});

test('S5-B7 file the final header counts Row and Reason within both line limits', async () => {
  const schemaName = 'S'.repeat(150);
  const fields = Array.from({ length: 100 }, (_, index) =>
    fieldOf(index, 'D'.repeat(200)),
  ).map((field, index) => ({
    ...field,
    fieldName: `Field${String(index).padStart(4, '0')}`,
  }));
  const wide = categoryWith(fields, schemaName);
  const columns = userEditColumns([wide]);
  const attributeColumns = columns.filter(
    ({ attribute }) => attribute !== null,
  );
  assert.equal(attributeColumns.length, 100);
  const cells = {
    userId: 'u-2',
    name: 'User',
    primaryEmail: 'u2@example.org',
    currentStatus: 'ACTIVE',
    newStatus: 'SUSPENDED',
    orgUnitPath: '/Students',
    checksum: '',
  };
  for (const { key } of attributeColumns) cells[key] = 'v';
  const headers = userEditHeaders([wide]);
  const uploadText = fileOf([headers, templateRow(wide, cells)]);
  const job = jobOf({ plan: null });
  const seeded = await seedRows(
    [{ kind: 'refused', row: 2, userId: 'u-2', reasons: [refusedReason()] }],
    {
      job,
      perBatch: 1,
      uploadText,
      configOptions: {
        mode: 'sync-changes',
        source: {
          type: 'csv',
          path: uploadPath(job.jobId),
          name: 'users.csv',
          sizeBytes: Buffer.byteLength(uploadText),
        },
        categories: [wide],
      },
    },
  );
  world.visibleRow = visibleRowFor(seeded.job);
  const answer = await downloadText();
  const records = csvRecords(answer.text);
  assert.equal(records.length, 2);
  const headerLine = answer.text
    .split('\n')
    .map((line) => line.replace(/^\uFEFF/, ''))[0];
  assert.equal(records[0].length, columns.length + 2);
  assert.equal(records[0].at(-2), 'Row');
  assert.equal(records[0].at(-1), 'Reason');
  // The first line is the encoded header line: count both limits on it.
  let unitLength = 0;
  for (let at = 0; at < records[0].length; at += 1) {
    unitLength += records[0][at].length;
    if (at > 0) unitLength += 1;
  }
  assert.ok(unitLength <= 32_758, `The header line has ${unitLength} units.`);
  assert.ok(
    Buffer.byteLength(headerLine, 'utf8') <= USER_EDIT_LINE_MAX_BYTES,
    'The header line fits the byte limit.',
  );
  // The frozen keys stay, no header takes a guard, and the header cells come from the
  // categories alone.
  for (const { key } of attributeColumns)
    assert.equal(
      records[0].some((header) => header.endsWith(`[${key}]`)),
      true,
      `The header keeps the key ${key}.`,
    );
  assert.equal(
    records[0].some((header) => header.startsWith('\t')),
    false,
  );
});

test('S5-B7 file a line above the limit loses its longest attribute cell and then its longest other cell', async () => {
  const fieldNames = ['Room', 'Major', 'Year', 'Grade', 'Campus'];
  const bigCategory = categoryWith(
    fieldNames.map((displayName, index) => fieldOf(index, displayName)),
    'Student_Data',
  );
  const headers = userEditHeaders([bigCategory]);
  const attrKeys = userEditColumns([bigCategory])
    .filter(({ attribute }) => attribute !== null)
    .map(({ key }) => key);
  // One attribute cell is the longest; after its removal the line fits.
  const cells = {
    userId: 'u-2',
    name: 'User',
    primaryEmail: 'u2@example.org',
    currentStatus: 'ACTIVE',
    newStatus: 'SUSPENDED',
    orgUnitPath: '/Students',
    checksum: '',
  };
  cells[attrKeys[0]] = 'a'.repeat(16_000);
  for (let index = 1; index < attrKeys.length; index += 1)
    cells[attrKeys[index]] = 'b'.repeat(4_500);
  const job = jobOf({ plan: null });
  const uploadText = fileOf([headers, templateRow(bigCategory, cells)]);
  const seeded = await seedRows(
    [{ kind: 'refused', row: 2, userId: 'u-2', reasons: [refusedReason()] }],
    {
      job,
      perBatch: 1,
      uploadText,
      configOptions: {
        mode: 'sync-changes',
        source: {
          type: 'csv',
          path: uploadPath(job.jobId),
          name: 'users.csv',
          sizeBytes: Buffer.byteLength(uploadText),
        },
        categories: [bigCategory],
      },
    },
  );
  world.visibleRow = visibleRowFor(seeded.job);
  const answer = await downloadText();
  const records = csvRecords(answer.text);
  assert.equal(records.length, 2);
  const columnOf = Object.fromEntries(
    userEditColumns([bigCategory]).map(({ key }, index) => [key, index]),
  );
  assert.equal(records[1][columnOf[attrKeys[0]]], '[read only]');
  for (let index = 1; index < attrKeys.length; index += 1)
    assert.equal(records[1][columnOf[attrKeys[index]]], 'b'.repeat(4_500));
  // No output line is above either CSV line limit, and createCsvReader reads each line back.
  for (const line of answer.text.split('\n'))
    assert.ok(
      Buffer.byteLength(line) <= USER_EDIT_LINE_MAX_BYTES,
      'Each line fits the byte limit.',
    );
  const readBack = createCsvReader();
  const asked = [
    ...readBack.push(
      answer.text.startsWith('\uFEFF') ? answer.text.slice(1) : answer.text,
    ),
    ...readBack.end(),
  ];
  assert.equal(asked.length, 2);
  assert.ok(isDeepStrictEqual(asked[0].cells, records[0]));
  assert.ok(isDeepStrictEqual(asked[1].cells, records[1]));
  // With short attributes, the longest fixed cell leaves.
  const fixedCells = {
    userId: 'x'.repeat(16_000),
    name: 'n'.repeat(14_000),
    primaryEmail: 'e'.repeat(2_000),
    currentStatus: 'active',
    newStatus: 'suspended',
    orgUnitPath: 'o'.repeat(2_000),
    checksum: '',
  };
  for (const key of attrKeys) fixedCells[key] = 'v';
  const jobTwo = jobOf({ plan: null });
  const uploadTwo = fileOf([headers, templateRow(bigCategory, fixedCells)]);
  const seededTwo = await seedRows(
    [{ kind: 'refused', row: 2, userId: 'u-2', reasons: [refusedReason()] }],
    {
      job: jobTwo,
      perBatch: 1,
      uploadText: uploadTwo,
      configOptions: {
        mode: 'sync-changes',
        source: {
          type: 'csv',
          path: uploadPath(jobTwo.jobId),
          name: 'users.csv',
          sizeBytes: Buffer.byteLength(uploadTwo),
        },
        categories: [bigCategory],
      },
    },
  );
  world.visibleRow = visibleRowFor(seededTwo.job);
  const answerTwo = await downloadText();
  const recordsTwo = csvRecords(answerTwo.text);
  assert.equal(recordsTwo.length, 2);
  const fixedColumns = Object.fromEntries(
    userEditColumns([bigCategory]).map(({ key }, index) => [key, index]),
  );
  assert.equal(recordsTwo[1][fixedColumns['userId']], '[read only]');
  assert.equal(recordsTwo[1][fixedColumns['name']], 'n'.repeat(14_000));
});

test('S5-B7 file keeps no-store, the attachment name, and the scope compare', async () => {
  const seeded = await seedFile({
    cellRows: [
      {
        userId: 'u-2',
        name: 'User',
        primaryEmail: 'u2@example.org',
        currentStatus: 'ACTIVE',
        newStatus: 'SUSPENDED',
        orgUnitPath: '/Students',
        'Student_Data.Field0': 'Room A',
        checksum: '',
      },
    ],
    reasons: [[refusedReason()]],
  });
  const response = await downloadText();
  assert.equal(response.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(
    response.headers.get('content-disposition'),
    'attachment; filename="user-import-IMP-001-rejected.csv"',
  );
  assert.equal(response.headers.get('cache-control'), 'no-store');
  // The requester compares the scope revision on the file too.
  world.visibleRow = visibleRowFor(seeded.job, 1, 2);
  let answer = await download('IMP-001');
  assert.equal(answer.status, 409);
  assert.equal(answer.json['reason'], 'scope-changed');
  // A non-requester reads without the compare.
  world.visibleRow = visibleRowFor(
    { ...seeded.job, requestedBy: otherActor },
    1,
    2,
  );
  answer = await download('IMP-001');
  assert.equal(answer.status, 200);
  // An executed plan answers without the compare for its requester.
  world.visibleRow = visibleRowFor(
    {
      ...seeded.job,
      plan: {
        planId: executionOne,
        revision: 2,
        state: 'executed',
        expiresAt: at(HOUR),
        changedBy: actor,
        changedByDisplayName: null,
        changedAt: at(0),
      },
    },
    1,
    2,
  );
  answer = await download('IMP-001');
  assert.equal(answer.status, 200);
  // A running job answers 409 report-not-ready on the file route too.
  world.visibleRow = visibleRowFor(
    {
      ...seeded.job,
      execution: { ...seeded.job.execution, status: 'running' },
    },
    1,
    1,
  );
  answer = await download('IMP-001');
  assert.equal(answer.status, 409);
  assert.equal(answer.json['reason'], 'report-not-ready');
});

// ---------------------------------------------------------------------------
// Cancel (guards 24 and 25)
// ---------------------------------------------------------------------------

const planStored = (over = {}) => ({
  planId: '66666666-6666-4666-8666-666666666666',
  revision: 1,
  state: 'open',
  expiresAt: at(HOUR),
  changedBy: null,
  changedAt: null,
  ...over,
});

test('S5-B7 cancel sends the zero plan ID without a proposed row and the request plan ID otherwise', async () => {
  const body = {
    planId: '77777777-7777-4777-8777-777777777777',
    planRevision: 1,
  };
  world.job = jobOf({ status: 'completed' });
  world.cancelResult = {
    outcome: 'cancelled',
    plan: planStored({
      state: 'cancelled',
      revision: 2,
      changedBy: actor,
      changedAt: at(0),
    }),
  };
  // A completed validation with zero proposed rows.
  await seedJob({
    job: world.job,
    outputs: outputsOf({
      counts: {
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 1,
        proposed: 0,
        rejected: 0,
      },
    }),
  });
  let answer = await cancel('IMP-001', body);
  assert.equal(answer.status, 201, answer.text);
  assert.equal(world.cancelCalls.length, 1);
  settled(
    world.cancelCalls[0].values,
    [actor, 7, customer, world.job.jobId, EMPTY_UUID, 1],
    'The cancel of a plan with no proposed row sends the zero plan ID.',
  );
  assert.equal(
    world.cancelCalls[0].text.includes("'userImportValidate'"),
    true,
  );
  // A validation with proposed rows sends the request plan ID.
  world.cancelCalls = [];
  const withPlan = jobOf({ status: 'completed' });
  world.job = withPlan;
  await seedJob({
    job: withPlan,
    outputs: outputsOf({
      counts: {
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 1,
        rejected: 0,
      },
    }),
  });
  answer = await cancel('IMP-001', body);
  assert.equal(answer.status, 201, answer.text);
  assert.equal(world.cancelCalls[0].values[4], body.planId);
  assert.equal(world.cancelCalls[0].values[5], 1);
});

test('S5-B7 cancel maps each outcome of the function and refuses an unknown, a device and another person job', async () => {
  const body = {
    planId: '77777777-7777-4777-8777-777777777777',
    planRevision: 1,
  };
  const plan = planStored({ changedBy: actor, changedAt: at(0) });
  const { job: seededJob } = await seedRevalidate();
  // Unknown display ID, wrong prefix, and another person's job answer 404 job-not-found.
  world.job = null;
  let answer = await cancel('IMP-001', body);
  assert.equal(answer.status, 404);
  assert.equal(answer.json['reason'], 'job-not-found');
  const before = statements.length;
  answer = await cancel('EXP-001', body);
  assert.equal(answer.status, 404);
  assert.equal(answer.json['reason'], 'job-not-found');
  assert.equal(
    statements.length,
    before,
    'A displayed ID of another form names no validation job.',
  );
  world.job = jobOf({ requestedBy: otherActor });
  answer = await cancel('IMP-001', body);
  assert.equal(answer.status, 404);
  assert.equal(answer.json['reason'], 'job-not-found');
  // A device job answers 404 through the function answer null.
  world.job = null;
  // Each outcome with its answer.
  const outcomes = [
    {
      result: { outcome: 'not-found' },
      status: 404,
      reason: 'job-not-found',
    },
    {
      result: { outcome: 'forbidden' },
      status: 403,
      reason: 'forbidden',
    },
    {
      result: { outcome: 'conflict', plan: null },
      status: 409,
      reason: 'plan-conflict',
    },
    {
      result: { outcome: 'conflict', plan: planStored({ revision: 2 }) },
      status: 409,
      reason: 'plan-conflict',
    },
    {
      result: { outcome: 'expired', plan },
      status: 410,
      reason: 'plan-expired',
    },
    {
      result: {
        outcome: 'cancelled',
        plan: planStored({
          state: 'cancelled',
          revision: 2,
          changedBy: actor,
          changedAt: at(0),
        }),
      },
      status: 201,
    },
  ];
  for (const outcome of outcomes) {
    world.job = seededJob;
    world.cancelResult = outcome.result;
    answer = await cancel('IMP-001', body);
    assert.equal(answer.status, outcome.status, JSON.stringify(outcome.result));
    if (outcome.reason !== undefined) {
      assert.equal(answer.json['reason'], outcome.reason);
    }
    if (outcome.result.plan) {
      assert.ok(
        answer.json.plan,
        'A cancelled, conflict, or expired plan answers its plan.',
      );
      assert.equal(answer.json.plan.planId, outcome.result.plan.planId);
    }
    if (outcome.result.outcome === 'cancelled') {
      assert.equal(answer.json.plan.state, 'cancelled');
      assert.equal(answer.json.plan.revision, 2);
    }
  }
  // A cancelled plan answered again answers the same plan.
  world.job = seededJob;
  world.cancelResult = outcomes.at(-1).result;
  const first = await cancel('IMP-001', body);
  const second = await cancel('IMP-001', body);
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.ok(isDeepStrictEqual(second.json.plan, first.json.plan));
  // A missing execution (not finished) sends the request plan ID and no results read.
  world.job = jobOf({ execution: null, status: 'accepted' });
  world.cancelCalls = [];
  world.cancelResult = { outcome: 'not-found' };
  answer = await cancel('IMP-001', body);
  assert.equal(answer.status, 404);
  assert.equal(world.cancelCalls[0].values[5], 1);
});

// ---------------------------------------------------------------------------
// Validate again (guards 26 to 31)
// ---------------------------------------------------------------------------

const jobConfigOf = (jobId, options) => ({
  type: 'userImportValidate',
  jobId,
  customerId: customer,
  batchSize: 500,
  correlationId,
  options,
  data: { users: [] },
});

/** Seed one completed job whose stored upload supports a repeated validation. */
async function seedRevalidate({
  job = jobOf({ status: 'completed' }),
  mode = 'sync-changes',
  name = 'stored-upload.csv',
  uploadText = 'h\n',
} = {}) {
  const options = {
    mode,
    source: {
      type: 'csv',
      path: uploadPath(job.jobId),
      name,
      sizeBytes: Buffer.byteLength(uploadText),
    },
    categories: [CATEGORY],
  };
  await seedJob({
    job,
    outputs: outputsOf({
      counts: {
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 1,
        proposed: 0,
        rejected: 0,
      },
    }),
    configOptions: options,
    uploadText,
  });
  world.job = job;
  return { job, options };
}

test('S5-B7 validate again refuses a non-requester, a wrong ID form, and a running execution with no start', async () => {
  const seeded = await seedRevalidate();
  // A person who sees the job but is not its requester gets 404.
  world.job = { ...seeded.job, requestedBy: otherActor };
  world.order = [];
  world.createAttempts = 0;
  let answer = await revalidate('IMP-001');
  assert.equal(answer.status, 404);
  assert.equal(answer.json['reason'], 'job-not-found');
  assert.equal(world.order.includes('categories'), false);
  assert.equal(world.createAttempts, 0);
  assert.equal(world.starts.length, 0);
  // A device ID and an ID of another form answer 404 before categories or start.
  world.job = null;
  answer = await revalidate('IMP-001');
  assert.equal(answer.status, 404);
  const statementsBefore = statements.length;
  answer = await revalidate('EXP-001');
  assert.equal(answer.status, 404);
  assert.equal(statements.length, statementsBefore);
  // A not-ended execution answers 409 validation-running and starts nothing.
  for (const status of ['accepted', 'queued', 'running']) {
    world.job = jobOf({
      status,
      execution: status === 'accepted' ? null : undefined,
    });
    world.order = [];
    world.createAttempts = 0;
    answer = await revalidate('IMP-001');
    assert.equal(answer.status, 409, status);
    assert.equal(answer.json['reason'], 'validation-running', status);
    assert.equal(world.order.includes('categories'), false, status);
    assert.equal(world.createAttempts, 0, status);
    assert.equal(world.starts.length, 0, status);
  }
});

test('S5-B7 validate again an ended execution in each plan state starts one named job with the categories of now', async () => {
  const planStates = [
    null,
    {
      planId: executionOne,
      revision: 1,
      state: 'open',
      expiresAt: at(HOUR),
      changedBy: null,
      changedByDisplayName: null,
      changedAt: null,
    },
    {
      planId: executionOne,
      revision: 2,
      state: 'cancelled',
      expiresAt: at(HOUR),
      changedBy: actor,
      changedByDisplayName: null,
      changedAt: at(0),
    },
    {
      planId: executionOne,
      revision: 2,
      state: 'executed',
      expiresAt: at(HOUR),
      changedBy: actor,
      changedByDisplayName: null,
      changedAt: at(0),
    },
  ];
  for (const status of [
    'completed',
    'completed-with-errors',
    'failed',
    'cancelled',
  ])
    for (const plan of planStates) {
      const job = jobOf({ status, plan });
      const { options } = await seedRevalidate({
        job,
        mode: 'sync-all-rows',
        name: 'stored-upload.csv',
        uploadText: 'h\nrow\n',
      });
      world.categories = categoriesOf(NEW_CATEGORY);
      world.laterRow = null;
      world.order = [];
      world.created = [];
      world.starts = [];
      world.createAttempts = 0;
      const answer = await revalidate('IMP-001');
      assert.equal(
        answer.status,
        201,
        `${status} ${plan?.state ?? 'null'}: ${answer.text}`,
      );
      const derived = revalidateJobId(job.jobId);
      // The helper matches an independent UUIDv5 case for a fixed job ID below.
      assert.equal(answer.json.jobId, derived);
      assert.equal(answer.json.status, 'accepted');
      assert.equal(answer.json.mode, 'sync-all-rows');
      assert.equal(answer.json.name, 'stored-upload.csv');
      assert.equal(answer.json.sizeBytes, 6);
      assert.equal(
        world.created.length,
        1,
        `${status} ${plan?.state ?? 'null'}`,
      );
      const values = world.created[0].values;
      assert.equal(
        values[3],
        derived,
        'The new job takes the version 5 UUID of the named job.',
      );
      assert.equal(values[4], 'userImportValidate');
      assert.equal(values[5], 'job_execution');
      assert.equal(values[6], null, 'No target count.');
      assert.equal(values[7], null, 'No target OrgUnit.');
      assert.equal(
        values[10],
        'sync-all-rows',
        'The stored mode stands as the action.',
      );
      const config = await activeStore.readJson(jobConfigPath(derived), MAX);
      const parsed = userImportJobOptionsSchema.safeParse(config['options']);
      assert.equal(parsed.success, true, JSON.stringify(parsed.error));
      assert.equal(parsed.data.mode, 'sync-all-rows');
      assert.equal(
        parsed.data.source.path,
        options.source.path,
        'The stored path is used.',
      );
      assert.equal(parsed.data.source.name, 'stored-upload.csv');
      assert.equal(parsed.data.source.sizeBytes, 6);
      settled(
        parsed.data.categories,
        [NEW_CATEGORY],
        'The categories of now stand in the new options.',
      );
      // The repeated job writes no upload of its own.
      assert.equal(await activeStore.exists(uploadPath(derived)), false);
      // The categories read follows the existing-job check and the upload check.
      const categoryAt = world.order.indexOf('categories');
      assert.ok(categoryAt >= 0, 'The categories read runs before the start.');
      assert.equal(world.starts.length, 1);
    }
  // An independent known UUIDv5 case for guard 28.
  assert.equal(
    revalidateJobId('11111111-1111-4111-8111-111111111111'),
    '11ef0654-3db3-58ed-9b21-cc9db7b39679',
  );
  const knownJob = jobOf({
    jobId: '11111111-1111-4111-8111-111111111111',
    status: 'completed',
  });
  await seedRevalidate({
    job: knownJob,
    mode: 'sync-changes',
    name: 'known.csv',
    uploadText: 'h\n',
  });
  world.categories = categoriesOf(CATEGORY);
  world.laterRow = null;
  world.created = [];
  world.starts = [];
  world.createAttempts = 0;
  const knownAnswer = await revalidate('IMP-001');
  assert.equal(knownAnswer.status, 201, knownAnswer.text);
  assert.equal(
    knownAnswer.json.jobId,
    '11ef0654-3db3-58ed-9b21-cc9db7b39679',
    'The repeated job ID is an independent known UUIDv5 case.',
  );
});

test('S5-B7 validate again returns the stored receipt when a later job exists and no second job starts', async () => {
  const { job } = await seedRevalidate({
    mode: 'sync-changes',
    name: 'stored.csv',
  });
  const derived = revalidateJobId(job.jobId);
  world.laterRow = {
    job_id: derived,
    display_id: 'IMP-009',
    type: 'userImportValidate',
    deleted: false,
  };
  const storedOptions = {
    mode: 'sync-all-rows',
    source: {
      type: 'csv',
      path: uploadPath(job.jobId),
      name: 'stored.csv',
      sizeBytes: 7,
    },
    categories: [CATEGORY],
  };
  await activeStore.writeJson(
    jobConfigPath(derived),
    jobConfigOf(derived, storedOptions),
    MAX,
  );
  world.order = [];
  world.createAttempts = 0;
  world.starts = [];
  const answer = await revalidate('IMP-001');
  assert.equal(answer.status, 201, answer.text);
  assert.equal(answer.json.jobId, derived);
  assert.equal(answer.json.displayId, 'IMP-009');
  assert.equal(answer.json.mode, 'sync-all-rows');
  assert.equal(answer.json.name, 'stored.csv');
  assert.equal(answer.json.sizeBytes, 7);
  assert.equal(world.createAttempts, 0);
  assert.equal(world.starts.length, 0);
  assert.equal(world.order.includes('categories'), false);
});

test('S5-B7 validate again answers source-expired for a missing upload and for a removed later job', async () => {
  const seeded = await seedRevalidate();
  // A later job that a refused start removed answers 410 source-expired.
  world.laterRow = {
    job_id: revalidateJobId(seeded.job.jobId),
    display_id: 'IMP-009',
    type: 'userImportValidate',
    deleted: true,
  };
  world.order = [];
  world.createAttempts = 0;
  let answer = await revalidate('IMP-001');
  assert.equal(answer.status, 410);
  assert.equal(answer.json['reason'], 'source-expired');
  assert.equal(world.order.includes('categories'), false);
  assert.equal(world.createAttempts, 0);
  assert.equal(world.starts.length, 0);
  // A missing upload.csv answers 410 source-expired without a categories read or a start.
  world.laterRow = null;
  await rm(path.join(dir, 'jobs', uploadPath(seeded.job.jobId)));
  world.order = [];
  world.createAttempts = 0;
  world.starts = [];
  answer = await revalidate('IMP-001');
  assert.equal(answer.status, 410);
  assert.equal(answer.json['reason'], 'source-expired');
  assert.equal(world.order.includes('categories'), false);
  assert.equal(world.createAttempts, 0);
  assert.equal(world.starts.length, 0);
});

test('S5-B7 validate again a lost insert race reads the stored receipt and starts no second job', async () => {
  const { job } = await seedRevalidate();
  const derived = revalidateJobId(job.jobId);
  const racedOptions = {
    mode: 'sync-all-rows',
    source: {
      type: 'csv',
      path: uploadPath(job.jobId),
      name: 'raced.csv',
      sizeBytes: 11,
    },
    categories: [CATEGORY],
  };
  await activeStore.writeJson(
    jobConfigPath(derived),
    jobConfigOf(derived, racedOptions),
    MAX,
  );
  world.createThrows = Object.assign(new Error('duplicate key'), {
    code: '23505',
  });
  world.onCreateThrow = () => {
    world.laterRow = {
      job_id: derived,
      display_id: 'IMP-009',
      type: 'userImportValidate',
      deleted: false,
    };
  };
  world.starts = [];
  world.order = [];
  const answer = await revalidate('IMP-001');
  assert.equal(answer.status, 201, answer.text);
  assert.equal(answer.json.jobId, derived);
  assert.equal(answer.json.displayId, 'IMP-009');
  assert.equal(answer.json.mode, 'sync-all-rows');
  assert.equal(answer.json.name, 'raced.csv');
  assert.equal(answer.json.sizeBytes, 11);
  assert.equal(world.createAttempts, 1, 'The lost insert ran once.');
  assert.equal(world.starts.length, 0, 'The lost race starts no second job.');
});

test('S5-B7 validate again concurrent repeats wait for the first config in both orderings', async () => {
  const waitFor = async (ready) => {
    for (let turn = 0; turn < 400; turn += 1) {
      if (ready()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('The wait condition did not arrive.');
  };
  const run = async (ordering) => {
    const { job } = await seedRevalidate({
      mode: 'sync-all-rows',
      name: 'stored.csv',
      uploadText: 'h\n',
    });
    const derived = revalidateJobId(job.jobId);
    const originalWriteJson = activeStore.writeJson;
    let releaseConfig;
    const configGate = new Promise((resolve) => {
      releaseConfig = resolve;
    });
    let configWaitingResolve;
    const configWaiting = new Promise((resolve) => {
      configWaitingResolve = resolve;
    });
    activeStore.writeJson = async (relative, value, max) => {
      if (relative === jobConfigPath(derived)) {
        configWaitingResolve();
        await configGate;
      }
      return await originalWriteJson.call(activeStore, relative, value, max);
    };
    try {
      world.created = [];
      world.starts = [];
      world.createAttempts = 0;
      world.readJsonPaths = [];
      world.order = [];
      world.laterRow = null;
      let firstCreatedResolve;
      const firstCreated = new Promise((resolve) => {
        firstCreatedResolve = resolve;
      });
      world.afterCreate = async ({ answer }) => {
        world.laterRow = {
          job_id: answer.jobId,
          display_id: answer.displayId,
          type: 'userImportValidate',
          deleted: false,
        };
        firstCreatedResolve();
      };
      let secondArrivedResolve;
      const secondArrived = new Promise((resolve) => {
        secondArrivedResolve = resolve;
      });
      if (ordering === 'race') {
        world.beforeCreate = async ({ attempt }) => {
          if (attempt === 1) await secondArrived;
          else {
            secondArrivedResolve();
            await firstCreated;
            throw Object.assign(new Error('duplicate key'), { code: '23505' });
          }
        };
      }
      let first;
      let second;
      if (ordering === 'existing') {
        first = revalidate('IMP-001');
        await configWaiting;
        assert.equal(world.created.length, 1);
        second = revalidate('IMP-001');
      } else {
        first = revalidate('IMP-001');
        second = revalidate('IMP-001');
      }
      await waitFor(() => world.readJsonPaths.includes(jobConfigPath(derived)));
      releaseConfig();
      const [firstAnswer, secondAnswer] = await Promise.all([first, second]);
      assert.equal(firstAnswer.status, 201, firstAnswer.text);
      assert.equal(secondAnswer.status, 201, secondAnswer.text);
      const expected = {
        jobId: derived,
        displayId: firstAnswer.json.displayId,
        status: 'accepted',
        mode: 'sync-all-rows',
        name: 'stored.csv',
        sizeBytes: 2,
      };
      assert.ok(
        isDeepStrictEqual(
          firstAnswer.json,
          expected,
          `${ordering}: the first receipt is complete.`,
        ),
      );
      assert.ok(
        isDeepStrictEqual(
          secondAnswer.json,
          expected,
          `${ordering}: the second receipt is equal and complete.`,
        ),
      );
      assert.equal(world.created.length, 1, `${ordering}: one job row.`);
      assert.equal(world.starts.length, 1, `${ordering}: one start.`);
      assert.equal(
        world.createAttempts,
        ordering === 'race' ? 2 : 1,
        `${ordering}: the insert attempts.`,
      );
    } finally {
      activeStore.writeJson = originalWriteJson;
      world.beforeCreate = null;
      world.afterCreate = null;
    }
  };
  await run('existing');
  await run('race');
  // An alive later job whose config never appears still answers after the wait, not 503 before
  // the first wait turn.
  const { job } = await seedRevalidate({
    mode: 'sync-changes',
    name: 'never.csv',
    uploadText: 'h\n',
  });
  const derived = revalidateJobId(job.jobId);
  world.laterRow = {
    job_id: derived,
    display_id: 'IMP-009',
    type: 'userImportValidate',
    deleted: false,
  };
  world.readJsonPaths = [];
  const waiting = revalidate('IMP-001');
  await waitFor(
    () => world.readJsonPaths.includes(jobConfigPath(derived)) >= 1,
  );
  // The row turns deleted while the request waits: 410 source-expired.
  world.laterRow = { ...world.laterRow, deleted: true };
  const expired = await waiting;
  assert.equal(expired.status, 410, expired.text);
  assert.equal(expired.json['reason'], 'source-expired');
});
