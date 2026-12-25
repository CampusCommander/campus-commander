import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';
import esbuild from 'esbuild';
import {
  userAttributeJobReceiptSchema,
  userAttributePreviewSchema,
  userAttributeTargetsPageSchema,
} from '@campus/application-contracts';

/**
 * The value preview routes of B section 10, through the real users controller, the real users
 * service, and the real exception filter. The SQL doubles match the prepared text, so the route
 * test reads the same argument positions that migration 028 takes.
 */
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.ts') && url.includes('/api/src/')) {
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
    }
    return nextLoad(url, context);
  },
});

const require = createRequire(import.meta.url);
const { ForbiddenException, Module } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

const customer = 'C0123456';
const actor = '11111111-1111-4111-8111-111111111111';
const tabId = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const previewId = '22222222-2222-4222-8222-222222222222';
const jobId = '5c6d7e8f-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const correlationId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const at = new Date().toISOString();
const preparedAt = at;
const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
const digest = 'b'.repeat(64);
const etag = '"etag-1"';

const field = (overrides) => ({
  fieldId: 'fld-1',
  fieldName: 'Homeroom',
  displayName: 'Homeroom',
  fieldType: 'STRING',
  multiValued: false,
  indexed: true,
  readAccessType: 'ADMINS_AND_SELF',
  numericIndexingSpec: null,
  holders: 2,
  ...overrides,
});
const base = {
  customerId: customer,
  generation: 1,
  categories: [
    {
      schemaId: 'schem=StudentInfo',
      schemaName: 'StudentInfo',
      displayName: 'Student info',
      etag,
      holders: 2,
      readAt: at,
      fields: [
        field({}),
        field({
          fieldId: 'fld-2',
          fieldName: 'Programs',
          displayName: 'Programs',
          multiValued: true,
        }),
        field({
          fieldId: 'fld-3',
          fieldName: 'Grade',
          displayName: 'Grade',
          fieldType: 'INT64',
          numericIndexingSpec: { minValue: 0, maxValue: 12 },
        }),
      ],
    },
  ],
  limits: {
    categories: 1,
    categoryLimit: 100,
    attributes: 3,
    attributeLimit: 100,
  },
  observedAt: at,
};
const selectionPreview = {
  previewId,
  source: 'selection',
  changes: [
    {
      schemaName: 'StudentInfo',
      fieldName: 'Homeroom',
      mode: 'set',
      values: ['B12'],
    },
  ],
  attributeChanges: 1,
  selected: 2,
  eligible: 1,
  unchanged: 1,
  conflicts: 0,
  excluded: 0,
  oldestObservedAt: at,
  stale: false,
  preparedAt,
  expiresAt,
  manifestDigest: digest,
};
const editPreview = {
  ...selectionPreview,
  source: 'edit-list',
  changes: null,
  selected: 2,
  eligible: 1,
  unchanged: 0,
  conflicts: 1,
  excluded: 0,
};
const receipt = {
  jobId,
  displayId: 'UAT-101',
  status: 'accepted',
  userCount: 1,
  changeCount: 1,
};
const selectionRow = (id, homeroom) => ({
  user_id: id,
  primary_email: `${id}@example.org`,
  custom_schemas: { StudentInfo: { Homeroom: homeroom } },
  last_entity_sync: at,
});
const pageRow = (overrides) => ({
  ordinal: 0,
  userId: 'u1',
  userName: 'Alex Rivera',
  primaryEmail: 'u1@example.org',
  schemaName: 'StudentInfo',
  fieldName: 'Homeroom',
  currentValue: 'B11',
  newValue: 'B12',
  disposition: 'eligible',
  observedAt: at,
  ...overrides,
});

let app;
let origin;
let service;
let UserPreviewFiles;
let userCategoryJobId;
let previewFiles;
let previewRoot;
let checks;
let allowed;
let routeRespond;
let defaultRoute;
let readCalls;
let storedSelection;
let storedValues;
let userInventoryRows;
let jobSettings;
let jobCreates;
let jobLaunches;
let sqlTexts;
let transactionActive;
let realAuthorize;
let authorizeAudit;
let authorizeAction;
let authorizeCoverageAction;
const FULL_COVERAGE = [
  'devices:read',
  'devices:write',
  'devices:deprovision',
  'devices:bulk-actions',
  'devices:commands',
  'devices:wipe',
  'devices:status',
  'devices:export',
  'users:read',
  'users:schema-manage',
  'users:write',
  'users:bulk-actions',
  'users:reset-password',
  'users:export',
  'jobs:read',
  'jobs:manage',
];
let coverageActions;
let selectionAdditions;
let selectionExceptions;
/** The value preview body cap of card K23b, in wire bytes: 64 MiB. */
const PREVIEW_CAP = 67_108_864;

before(async () => {
  const [
    controllerModule,
    serviceModule,
    securityModule,
    guardModule,
    bodyModule,
    filesModule,
    plansModule,
    authzModule,
  ] = await Promise.all([
    import('./users.controller.ts'),
    import('./users.service.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('../request-body.ts'),
    import('./user-preview-files.ts'),
    import('./user-category-plans.ts'),
    import('../auth/authorize-action.ts'),
  ]);
  const { UsersController } = controllerModule;
  const { UsersService } = serviceModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { previewBodyParser, previewBodyError } = bodyModule;
  UserPreviewFiles = filesModule.UserPreviewFiles;
  userCategoryJobId = plansModule.userCategoryJobId;
  authorizeCoverageAction = authzModule.authorizeCoverage;
  class CacheService {}
  class DatabaseService {}
  class AuthService {}
  class GoogleConnectionService {}
  class OrchestrationService {}

  previewRoot = await mkdtemp(join(tmpdir(), 'cc-user-preview-routes-'));
  previewFiles = new UserPreviewFiles(previewRoot);
  checks = [];
  allowed = new Set(['users:write', 'users:bulk-actions']);
  readCalls = [];
  storedSelection = [selectionRow('u1', 'B11'), selectionRow('u2', 'B12')];
  storedValues = new Map([
    ['u1', { StudentInfo: { Homeroom: 'B11' } }],
    ['u2', { StudentInfo: { Homeroom: 'B11' } }],
  ]);
  jobSettings = { googleBatchLimit: 250 };
  jobCreates = [];
  jobLaunches = [];
  sqlTexts = [];
  defaultRoute = async (text, values) => {
    sqlTexts.push(text);
    if (text.includes('cc.entity_read_scope'))
      return {
        rows: [
          {
            customer_id: customer,
            generation: 1,
            coverage: 'all',
            scope_revision: 1,
            covers_domain: true,
          },
        ],
      };
    if (text.includes('cc.read_user_value_preview_base'))
      return { rows: [{ result: base }] };
    if (text.includes('cc.user_attribute_writer'))
      return { rows: [{ customer_id: customer, generation: 1 }] };
    if (text.includes('u.last_entity_sync')) return { rows: storedSelection };
    if (text.includes('SELECT user_id, full_name, org_unit_path'))
      return {
        rows: values[1].flatMap((userId) => {
          const row = userInventoryRows.get(userId);
          return row === undefined ? [] : [row];
        }),
      };
    if (
      text.includes('SELECT user_id,full_name FROM cc.users') &&
      text.includes('user_id=ANY')
    )
      return {
        rows: values[1].map((userId) => ({
          user_id: userId,
          full_name:
            userId === 'u1'
              ? 'Alex Rivera'
              : userId === 'u2'
                ? 'Bo Chen'
                : null,
        })),
      };
    if (text.includes('FROM cc.users u') && text.includes('u.full_name'))
      return {
        rows: values[1]
          .filter((userId) => storedValues.has(userId))
          .map((userId) => ({
            user_id: userId,
            primary_email: `${userId}@example.org`,
            full_name:
              userId === 'u1'
                ? 'Alex Rivera'
                : userId === 'u2'
                  ? 'Bo Chen'
                  : null,
            outside_write_scope: false,
          })),
      };
    if (text.includes('FROM cc.users u') && text.includes('u.custom_schemas'))
      return {
        rows: values[1]
          .filter((userId) => storedValues.has(userId))
          .map((userId) => ({
            user_id: userId,
            custom_schemas: storedValues.get(userId),
            outside_write_scope: false,
          })),
      };
    if (text.includes("clock_timestamp() AT TIME ZONE 'UTC'"))
      return { rows: [{ result: new Date().toISOString() }] };
    if (text.includes('SELECT (clock_timestamp()>='))
      return {
        rows: [
          {
            result: Date.now() >= Date.parse(String(values[0])),
          },
        ],
      };
    if (text.includes('FROM cc.jobs') && text.includes('SELECT 1 AS result'))
      return { rows: [] };
    if (text.includes('cc.job_settings'))
      return { rows: [{ result: jobSettings }] };
    if (text.includes('cc.begin_user_value_confirm')) {
      const summary = JSON.parse(String(values[5]));
      const result =
        summary.permissionVersion !== Number(values[1])
          ? { outcome: 'permission-changed' }
          : values[6] !== true
            ? { outcome: 'preview-changed' }
            : values[7] === true
              ? { outcome: 'preview-conflict' }
              : values[8] !== true
                ? { outcome: 'nothing-to-update' }
                : { outcome: 'ready', generation: 1 };
      return { rows: [{ result }] };
    }
    if (text.includes('cc.finish_user_value_confirm'))
      return {
        rows: [{ result: { outcome: 'finished', jobId: String(values[3]) } }],
      };
    if (text.includes('SELECT jsonb_build_object') && text.includes('cc.jobs'))
      return { rows: [] };
    return { rows: [] };
  };
  routeRespond = defaultRoute;
  // The service builds its Google reader itself. The test replaces it, so no request leaves.
  readCalls = [];

  const database = {
    connection: { query: (text, values) => routeRespond(text, values) },
    transaction: async (run) => {
      transactionActive = true;
      try {
        return await run({
          query: (text, values) => routeRespond(text, values),
        });
      } finally {
        transactionActive = false;
      }
    },
  };
  const cache = {
    async get(key) {
      return key.startsWith('cc:user-selection:')
        ? JSON.stringify({
            terms: [],
            additions: selectionAdditions,
            exceptions: selectionExceptions,
            changedAt: at,
          })
        : null;
    },
    async getMany(keys) {
      return keys.map(() => null);
    },
  };
  const orchestration = {};
  const auth = {
    async authorize(_session, action, resource, correlationId) {
      checks.push(action);
      if (realAuthorize)
        return authorizeAction(
          {
            phase: 3,
            audit: async (...entry) => authorizeAudit.push(entry),
          },
          _session,
          action,
          resource,
          correlationId,
        );
      if (!allowed.has(action))
        throw new ForbiddenException(
          'This action requires additional permission.',
        );
    },
    async authorizeCoverage(_session, action, correlationId) {
      checks.push(action);
      if (realAuthorize)
        return authorizeCoverageAction(
          {
            phase: 3,
            audit: async (...entry) => authorizeAudit.push(entry),
          },
          _session,
          action,
          correlationId,
        );
      if (!allowed.has(action))
        throw new ForbiddenException(
          'This action requires additional permission.',
        );
    },
  };
  const connection = {
    async userReadCredential() {
      return { customerId: customer, generation: 1, accessToken: 'x' };
    },
  };
  const jobStart = {
    async create(_client, input) {
      jobCreates.push({ input, inTransaction: transactionActive });
      return {
        jobId: input.jobId,
        displayId: 'UAT-101',
        batchConcurrency: null,
      };
    },
    async launch(creation, input) {
      jobLaunches.push({ creation, input, inTransaction: transactionActive });
      return {
        jobId: creation.jobId,
        displayId: creation.displayId,
        kestraExecutionId: 'execution-1',
      };
    },
  };

  Reflect.defineMetadata(
    'design:paramtypes',
    [UsersService, AuthService],
    UsersController,
  );
  Reflect.defineMetadata(
    'design:paramtypes',
    [
      DatabaseService,
      OrchestrationService,
      CacheService,
      AuthService,
      GoogleConnectionService,
    ],
    UsersService,
  );

  class UserPreviewRoutesModule {}
  Module({
    controllers: [UsersController],
    providers: [
      {
        provide: UsersService,
        useFactory: () => {
          service = new UsersService(
            database,
            orchestration,
            cache,
            auth,
            connection,
            jobStart,
            previewFiles,
          );
          return service;
        },
      },
      { provide: AuthService, useValue: auth },
    ],
  })(UserPreviewRoutesModule);

  const moduleRef = await Test.createTestingModule({
    imports: [UserPreviewRoutesModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        const request = context.switchToHttp().getRequest();
        request.session = {
          identity: {
            id: actor,
            displayName: 'Test person',
            permissions: [],
            permissionVersion: 1,
            grants: [],
            preferences: {},
            assetCoverage: coverageActions.map((action) => ({
              action,
              coverage: 'all',
            })),
            scopeRevision: 1,
          },
          expiresAt: '2027-01-01T00:00:00.000Z',
          csrfToken: 'a'.repeat(64),
        };
        request.correlationId = correlationId;
        return true;
      },
    })
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use(securityHeaders);
  app.use(previewBodyParser);
  app.use(previewBodyError);
  app.useGlobalFilters(new ApplicationExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  origin = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await app?.close();
  await rm(previewRoot, { recursive: true, force: true }).catch(
    () => undefined,
  );
});

beforeEach(async () => {
  routeRespond = defaultRoute;
  allowed = new Set(['users:write', 'users:bulk-actions']);
  realAuthorize = false;
  coverageActions = [...FULL_COVERAGE];
  selectionAdditions = ['u1', 'u2'];
  selectionExceptions = [];
  authorizeAudit = [];
  checks = [];
  readCalls = [];
  storedSelection = [selectionRow('u1', 'B11'), selectionRow('u2', 'B12')];
  storedValues = new Map([
    ['u1', { StudentInfo: { Homeroom: 'B11' } }],
    ['u2', { StudentInfo: { Homeroom: 'B11' } }],
  ]);
  userInventoryRows = new Map([
    [
      'u1',
      {
        user_id: 'u1',
        full_name: 'Alex Rivera',
        org_unit_path: '/Schools/A',
      },
    ],
    [
      'u2',
      {
        user_id: 'u2',
        full_name: 'Bo Chen',
        org_unit_path: '/Schools/B',
      },
    ],
  ]);
  jobSettings = { googleBatchLimit: 250 };
  jobCreates = [];
  jobLaunches = [];
  sqlTexts = [];
  transactionActive = false;
  await rm(previewRoot, { recursive: true, force: true });
  await mkdir(previewRoot, { mode: 0o700 });
  previewFiles = new UserPreviewFiles(previewRoot);
  service.previewFiles = previewFiles;
});

/** The preview folders under the file store root. */
async function previewFolders() {
  try {
    return await readdir(join(previewRoot, 'previews'));
  } catch {
    return [];
  }
}

/** Every SQL text that the old preview row path would use. */
function oldPreviewWrite(text) {
  return /cc\.(create|append|complete|read|confirm)_user_attribute_preview\b/.test(
    text,
  );
}

/** Write one value preview fixture through the real file store. */
async function seedValuePreview(overrides = {}) {
  const id = overrides.previewId ?? previewId;
  const targets = overrides.targets ?? [
    {
      ordinal: 0,
      userId: 'u1',
      userName: 'Alex Rivera',
      primaryEmail: 'u1@example.org',
      observedAt: at,
      disposition: 'eligible',
      rows: [
        {
          schemaName: 'StudentInfo',
          fieldName: 'Homeroom',
          currentValue: 'B11',
          newValue: 'B12',
          disposition: 'eligible',
        },
      ],
    },
    {
      ordinal: 1,
      userId: 'u2',
      userName: 'Bo Chen',
      primaryEmail: 'u2@example.org',
      observedAt: at,
      disposition: 'unchanged',
      rows: [
        {
          schemaName: 'StudentInfo',
          fieldName: 'Homeroom',
          currentValue: 'B12',
          newValue: 'B12',
          disposition: 'unchanged',
        },
      ],
    },
  ];
  const counts = { eligible: 0, unchanged: 0, conflict: 0, excluded: 0 };
  const rowCounts = { eligible: 0, unchanged: 0, conflict: 0, excluded: 0 };
  const changesSet = new Set();
  for (const target of targets) {
    counts[target.disposition] += 1;
    for (const row of target.rows) {
      rowCounts[row.disposition] += 1;
      if (row.disposition === 'eligible')
        changesSet.add(`${row.schemaName}\u0000${row.fieldName}`);
    }
  }
  const targetFiles = [];
  for (let index = 0; index < targets.length; index += 1000) {
    const chunk = targets.slice(index, index + 1000);
    const fileTargets = { eligible: 0, unchanged: 0, conflict: 0, excluded: 0 };
    const fileRows = { eligible: 0, unchanged: 0, conflict: 0, excluded: 0 };
    let rowTotal = 0;
    for (const target of chunk) {
      fileTargets[target.disposition] += 1;
      rowTotal += target.rows.length;
      for (const row of target.rows) fileRows[row.disposition] += 1;
    }
    targetFiles.push({
      ordinal: targetFiles.length,
      count: chunk.length,
      rows: rowTotal,
      dispositions: { targets: fileTargets, rows: fileRows },
    });
  }
  const source = overrides.source ?? 'selection';
  const changes =
    source === 'selection'
      ? (overrides.changes ?? selectionPreview.changes)
      : null;
  const summary = {
    previewId: id,
    customerId: customer,
    createdBy: overrides.createdBy ?? actor,
    permissionVersion: overrides.permissionVersion ?? 1,
    scopeRevision: overrides.scopeRevision ?? 1,
    generation: 1,
    source,
    changes,
    attributeChanges: rowCounts.eligible,
    selected: targets.length + (overrides.excluded ?? 0),
    eligible: counts.eligible,
    unchanged: counts.unchanged,
    conflicts: counts.conflict,
    excluded: counts.excluded + (overrides.excluded ?? 0),
    changeCount: changesSet.size,
    oldestObservedAt: overrides.oldestObservedAt ?? at,
    preparedAt: overrides.preparedAt ?? at,
    expiresAt: overrides.expiresAt ?? expiresAt,
    manifestDigest: overrides.digest ?? digest,
    fields: overrides.fields ?? [
      {
        schemaName: 'StudentInfo',
        fieldName: 'Homeroom',
        fieldType: 'STRING',
        multiValued: false,
      },
    ],
    etags: overrides.etags ?? [{ schemaName: 'StudentInfo', etag }],
    targetFiles,
  };
  for (const file of targetFiles)
    await previewFiles.writeTargets(
      id,
      file.ordinal,
      targets.slice(file.ordinal * 1000, (file.ordinal + 1) * 1000),
    );
  await previewFiles.writeSummary(id, summary);
  return summary;
}

async function post(path, payload) {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

async function get(path) {
  const response = await fetch(`${origin}${path}`);
  return { status: response.status, body: await response.json() };
}

/**
 * Post one preview body with its declared length. A body above the cap answers before the read
 * starts, so the writer can see the connection close under it after the answer.
 */
function declaredPost(path, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(`${origin}${path}`);
    let answered = false;
    const request = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
        },
      },
      (response) => {
        answered = true;
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => (text += chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode, body: text }),
        );
      },
    );
    request.on('error', (error) => {
      if (!answered) reject(error);
    });
    const encoded = Buffer.from(body);
    for (let index = 0; index < encoded.length; index += 1 << 20)
      request.write(encoded.subarray(index, index + (1 << 20)));
    request.end();
  });
}

/**
 * Post a preview body without a declared length, so the request streams in chunks. The parser's
 * own bounded read is the only size check.
 */
function chunkedPost(path, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(`${origin}${path}`);
    let answered = false;
    const request = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      },
      (response) => {
        answered = true;
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => (text += chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode, body: text }),
        );
      },
    );
    // The parser answers 413 at the cap and then closes the transfer under the writer. The
    // answer is the result, so a write error after it does not fail the test.
    request.on('error', (error) => {
      if (!answered) reject(error);
    });
    const encoded = Buffer.from(body);
    for (let index = 0; index < encoded.length; index += 1 << 20)
      request.write(encoded.subarray(index, index + (1 << 20)));
    request.end();
  });
}

const selectionBody = (changes) => ({
  gridId: 'users',
  tabId,
  changes: changes ?? [
    {
      schemaName: 'StudentInfo',
      fieldName: 'Homeroom',
      mode: 'set',
      values: ['B12'],
    },
  ],
});
const editBody = (edits) => ({
  edits: edits ?? [
    {
      userId: 'u1',
      attribute: 'attr:StudentInfo.Homeroom',
      mode: 'set',
      values: ['B12'],
      baselineValue: 'B11',
    },
  ],
});

/**
 * The largest supported edit list of card K23b: 2,000 edits on 400 users, five multi-value
 * attributes each, with 150 values of 100 characters in every requested list and baseline
 * (B section 3, E17). The compact body measures about 59 MiB.
 */
function largeEditBody() {
  const value = (prefix, index) =>
    `${prefix}${String(index).padStart(3, '0')}${'x'.repeat(96)}`;
  const baseline = Array.from({ length: 150 }, (_, index) => value('B', index));
  const requested = Array.from({ length: 150 }, (_, index) =>
    value('R', index),
  );
  const edits = Array.from({ length: 2000 }, (_, index) => ({
    userId: `user-${index % 400}`,
    attribute: `attr:StudentInfo.Field${Math.floor(index / 400)}`,
    mode: 'replace',
    values: requested,
    baselineValue: baseline,
  }));
  return { body: JSON.stringify({ edits }), baseline };
}

/**
 * Pad one compact JSON body with trailing spaces to an exact wire size. JSON.parse accepts
 * whitespace after the top-level value, so the body stays the same supported edit list.
 */
function paddedPreviewBody(body, size) {
  const bytes = Buffer.byteLength(body);
  assert.ok(bytes <= size, `body measured ${bytes} bytes`);
  return body + ' '.repeat(size - bytes);
}

/** The categories and stored-value answers of one large edit-list preview. */
function useLargePreviewMocks(baseline, users = 400) {
  const wide = {
    ...base,
    categories: [
      {
        ...base.categories[0],
        fields: [
          field({}),
          ...Array.from({ length: 5 }, (_, index) =>
            field({
              fieldId: `fld-${index + 10}`,
              fieldName: `Field${index}`,
              displayName: `Field${index}`,
              multiValued: true,
            }),
          ),
        ],
      },
    ],
    limits: { ...base.limits, attributes: 6 },
  };
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    if (text.includes('cc.read_user_value_preview_base'))
      return { rows: [{ result: wide }] };
    if (text.includes('FROM cc.users u') && text.includes('u.full_name'))
      return {
        rows: values[1].map((userId) => ({
          user_id: userId,
          primary_email: `${userId}@example.org`,
          full_name: null,
        })),
      };
    if (text.includes('FROM cc.users u') && text.includes('u.custom_schemas'))
      return {
        rows: values[1].map((userId) => ({
          user_id: userId,
          custom_schemas: {
            StudentInfo: {
              Field0: baseline,
              Field1: baseline,
              Field2: baseline,
              Field3: baseline,
              Field4: baseline,
            },
          },
        })),
      };
    return fallback(text, values);
  };
}

test('a session without users:write answers 403 from each value preview route', async () => {
  allowed = new Set();
  routeRespond = async () => {
    throw Object.assign(new Error('refused'), { code: '42501' });
  };
  const answers = [
    await post('/api/users/attribute-previews', selectionBody()),
    await post('/api/users/attribute-previews', editBody()),
    await get(`/api/users/attribute-previews/${previewId}`),
    await get(`/api/users/attribute-previews/${previewId}/targets`),
    await post(`/api/users/attribute-previews/${previewId}/confirm`, {
      manifestDigest: digest,
      acknowledged: true,
    }),
  ];
  for (const answer of answers) {
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.deepEqual(answer.body, { reason: 'forbidden' });
  }
});

test('a person without users:write coverage answers 403 from each value preview route and stores nothing', async () => {
  realAuthorize = true;
  allowed = new Set();
  coverageActions = FULL_COVERAGE.filter((action) => action !== 'users:write');

  // The create routes reach the district check of `users.service.ts` after the base read.
  const selection = await post(
    '/api/users/attribute-previews',
    selectionBody(),
  );
  assert.equal(selection.status, 403, JSON.stringify(selection.body));
  const edit = await post('/api/users/attribute-previews', editBody());
  assert.equal(edit.status, 403, JSON.stringify(edit.body));
  assert.deepEqual(checks, ['users:write', 'users:write']);
  assert.equal(authorizeAudit.length, 2);
  for (const [event, , actorId, detail] of authorizeAudit) {
    assert.equal(event, 'access-denied');
    assert.equal(actorId, actor);
    assert.equal(detail, 'users:write');
  }
  assert.deepEqual(await previewFolders(), []);

  // The read, targets, and confirm routes refuse at the SQL grant gate.
  routeRespond = async () => {
    throw Object.assign(new Error('refused'), { code: '42501' });
  };
  const refused = [
    await get(`/api/users/attribute-previews/${previewId}`),
    await get(`/api/users/attribute-previews/${previewId}/targets`),
    await post(`/api/users/attribute-previews/${previewId}/confirm`, {
      manifestDigest: digest,
      acknowledged: true,
    }),
  ];
  for (const answer of refused) {
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.deepEqual(answer.body, { reason: 'forbidden' });
  }
  assert.deepEqual(await previewFolders(), []);
  assert.equal(jobCreates.length, 0);
  assert.equal(jobLaunches.length, 0);
});

test('a selection preview without users:bulk-actions answers 403 and stores nothing', async () => {
  allowed = new Set(['users:write']);
  const answer = await post('/api/users/attribute-previews', selectionBody());
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(checks, ['users:write', 'users:bulk-actions']);
  assert.deepEqual(await previewFolders(), []);
});

test('a selection preview freezes its rows, counts, etag, and digest in files', async () => {
  const answer = await post('/api/users/attribute-previews', selectionBody());
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  const preview = userAttributePreviewSchema.parse(answer.body);
  assert.match(preview.previewId, /^[0-9a-f-]{36}$/);
  assert.equal(preview.source, 'selection');
  assert.equal(preview.selected, 2);
  assert.equal(preview.eligible, 1);
  assert.equal(preview.unchanged, 1);
  assert.equal(preview.conflicts, 0);
  assert.equal(preview.stale, false);
  assert.deepEqual(preview.changes, selectionPreview.changes);
  assert.equal(preview.attributeChanges, 1);
  assert.match(preview.manifestDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(checks, ['users:write', 'users:bulk-actions']);
  assert.equal(sqlTexts.some(oldPreviewWrite), false);
  const summary = await previewFiles.readSummary(preview.previewId);
  assert.equal(summary.previewId, preview.previewId);
  assert.equal(summary.createdBy, actor);
  assert.equal(summary.permissionVersion, 1);
  assert.equal(summary.customerId, customer);
  assert.equal(summary.generation, 1);
  assert.equal(summary.manifestDigest, preview.manifestDigest);
  assert.deepEqual(summary.etags, [{ schemaName: 'StudentInfo', etag }]);
  assert.equal(summary.targetFiles.length, 1);
  assert.equal(summary.targetFiles[0].count, 2);
  const targets = await previewFiles.readTargets(preview.previewId, 0);
  assert.deepEqual(
    targets.map((target) => [
      target.userId,
      target.ordinal,
      target.disposition,
      target.userName,
    ]),
    [
      ['u1', 0, 'eligible', 'Alex Rivera'],
      ['u2', 1, 'unchanged', 'Bo Chen'],
    ],
  );
  assert.deepEqual(
    targets[0].rows.map((row) => [
      row.fieldName,
      row.currentValue,
      row.newValue,
      row.disposition,
    ]),
    [['Homeroom', 'B11', 'B12', 'eligible']],
  );
});

test('an edit-list preview reads stored values with no Google call and freezes a Conflict', async () => {
  storedValues = new Map([
    ['u1', { StudentInfo: { Homeroom: 'B13' } }],
    ['u2', { StudentInfo: { Homeroom: 'B11' } }],
  ]);
  const answer = await post(
    '/api/users/attribute-previews',
    editBody([
      {
        userId: 'u1',
        attribute: 'attr:StudentInfo.Homeroom',
        mode: 'set',
        values: ['B12'],
        baselineValue: 'B11',
      },
      {
        userId: 'u2',
        attribute: 'attr:StudentInfo.Homeroom',
        mode: 'set',
        values: ['B12'],
        baselineValue: 'B11',
      },
    ]),
  );
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  const preview = userAttributePreviewSchema.parse(answer.body);
  assert.equal(preview.source, 'edit-list');
  assert.equal(preview.changes, null);
  assert.equal(preview.conflicts, 1);
  assert.equal(preview.eligible, 1);
  assert.equal(preview.selected, 2);
  assert.deepEqual(checks, ['users:write']);
  assert.equal(readCalls.length, 0);
  assert.equal(
    sqlTexts.some(
      (text) =>
        text.includes('FROM cc.users u') && text.includes('u.custom_schemas'),
    ),
    true,
  );
  assert.equal(sqlTexts.some(oldPreviewWrite), false);
  const targets = await previewFiles.readTargets(preview.previewId, 0);
  assert.deepEqual(
    targets.map((target) => [target.userId, target.disposition]),
    [
      ['u1', 'conflict'],
      ['u2', 'eligible'],
    ],
  );
});

test('an unknown edit user answers 422 user-not-found before any store', async () => {
  storedValues = new Map([['u1', { StudentInfo: { Homeroom: 'B11' } }]]);
  const answer = await post(
    '/api/users/attribute-previews',
    editBody([
      {
        userId: 'u1',
        attribute: 'attr:StudentInfo.Homeroom',
        mode: 'set',
        values: ['B12'],
        baselineValue: 'B11',
      },
      {
        userId: 'u9',
        attribute: 'attr:StudentInfo.Homeroom',
        mode: 'set',
        values: ['B12'],
        baselineValue: 'B11',
      },
    ]),
  );
  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'user-not-found', userIds: ['u9'] });
  assert.equal(sqlTexts.some(oldPreviewWrite), false);
  assert.deepEqual(await previewFolders(), []);
});

test('a stored user without custom schemas answers 422 user-not-found', async () => {
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    if (text.includes('FROM cc.users u') && text.includes('u.custom_schemas'))
      return { rows: [] };
    if (text.includes('u.custom_schemas')) return { rows: storedSelection };
    return fallback(text, values);
  };
  const answer = await post('/api/users/attribute-previews', editBody());
  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'user-not-found', userIds: ['u1'] });
  assert.equal(sqlTexts.some(oldPreviewWrite), false);
});

test('the value refusals of B section 8 answer 422 before the store', async () => {
  const cases = [
    [
      [
        {
          schemaName: 'StudentInfo',
          fieldName: 'Nope',
          mode: 'set',
          values: ['B12'],
        },
      ],
      'unknown-attribute',
    ],
    [
      [
        {
          schemaName: 'StudentInfo',
          fieldName: 'Programs',
          mode: 'set',
          values: ['Band'],
        },
      ],
      'invalid-mode',
    ],
    [
      [
        {
          schemaName: 'StudentInfo',
          fieldName: 'Grade',
          mode: 'set',
          values: [13],
        },
      ],
      'invalid-value',
    ],
    [
      [
        {
          schemaName: 'StudentInfo',
          fieldName: 'Homeroom',
          mode: 'add',
          values: ['B12'],
        },
      ],
      'invalid-mode',
    ],
  ];
  for (const [changes, reason] of cases) {
    const answer = await post(
      '/api/users/attribute-previews',
      selectionBody(changes),
    );
    assert.equal(
      answer.status,
      422,
      `${reason}: ${JSON.stringify(answer.body)}`,
    );
    assert.equal(answer.body.reason, reason);
  }
  const ranged = await post(
    '/api/users/attribute-previews',
    selectionBody([
      {
        schemaName: 'StudentInfo',
        fieldName: 'Grade',
        mode: 'set',
        values: [13],
      },
    ]),
  );
  assert.deepEqual(ranged.body, {
    reason: 'invalid-value',
    message: 'Grade holds a value from 0 to 12.',
  });
  assert.deepEqual(await previewFolders(), []);
});

test('the preview summary answers its creator and 404 or 410 otherwise', async () => {
  await seedValuePreview();
  const answer = await get(`/api/users/attribute-previews/${previewId}`);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const preview = userAttributePreviewSchema.parse(answer.body);
  assert.equal(preview.previewId, previewId);
  assert.equal(preview.stale, false);

  const otherId = '33333333-3333-4333-8333-333333333333';
  await seedValuePreview({
    previewId: otherId,
    createdBy: '99999999-9999-4999-8999-999999999999',
  });
  const other = await get(`/api/users/attribute-previews/${otherId}`);
  assert.equal(other.status, 404, JSON.stringify(other.body));
  assert.deepEqual(other.body, { reason: 'preview-not-found' });
  const otherPage = await get(
    `/api/users/attribute-previews/${otherId}/targets`,
  );
  assert.equal(otherPage.status, 404, JSON.stringify(otherPage.body));
  assert.deepEqual(otherPage.body, { reason: 'preview-not-found' });

  const expiredId = '44444444-4444-4444-8444-444444444444';
  const expiredAt = new Date(Date.now() - 60_000).toISOString();
  await seedValuePreview({ previewId: expiredId, expiresAt: expiredAt });
  const expired = await get(`/api/users/attribute-previews/${expiredId}`);
  assert.equal(expired.status, 410, JSON.stringify(expired.body));
  assert.deepEqual(expired.body, {
    reason: 'preview-expired',
    expiresAt: expiredAt,
  });
  const expiredPage = await get(
    `/api/users/attribute-previews/${expiredId}/targets`,
  );
  assert.equal(expiredPage.status, 410, JSON.stringify(expiredPage.body));
  assert.deepEqual(expiredPage.body, {
    reason: 'preview-expired',
    expiresAt: expiredAt,
  });

  const missing = await get(
    '/api/users/attribute-previews/55555555-5555-4555-8555-555555555555',
  );
  assert.equal(missing.status, 404, JSON.stringify(missing.body));
  assert.deepEqual(missing.body, { reason: 'preview-not-found' });
});

test('the targets page answers wire rows, parses the cursor, and filters', async () => {
  await seedValuePreview({
    targets: [
      {
        ordinal: 0,
        userId: 'u1',
        userName: 'Alex Rivera',
        primaryEmail: 'u1@example.org',
        observedAt: at,
        disposition: 'eligible',
        rows: [
          {
            schemaName: 'StudentInfo',
            fieldName: 'Programs',
            currentValue: [{ value: 'ELL' }, { value: 'Band' }],
            newValue: [{ value: 'ELL' }],
            disposition: 'unchanged',
          },
          {
            schemaName: 'StudentInfo',
            fieldName: 'Homeroom',
            currentValue: 'B11',
            newValue: 'B12',
            disposition: 'eligible',
          },
        ],
      },
      {
        ordinal: 1,
        userId: 'u2',
        userName: 'Bo Chen',
        primaryEmail: 'u2@example.org',
        observedAt: at,
        disposition: 'unchanged',
        rows: [
          {
            schemaName: 'StudentInfo',
            fieldName: 'Homeroom',
            currentValue: 'B12',
            newValue: 'B12',
            disposition: 'unchanged',
          },
        ],
      },
    ],
  });
  const first = await get(
    `/api/users/attribute-previews/${previewId}/targets?limit=2`,
  );
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const page = userAttributeTargetsPageSchema.parse(first.body);
  assert.equal(page.nextCursor, '0:StudentInfo.Programs');
  assert.deepEqual(page.targets, [
    {
      userId: 'u1',
      userName: 'Alex Rivera',
      primaryEmail: 'u1@example.org',
      attribute: 'attr:StudentInfo.Homeroom',
      currentValue: 'B11',
      newValue: 'B12',
      disposition: 'eligible',
      observedAt: at,
    },
    {
      userId: 'u1',
      userName: 'Alex Rivera',
      primaryEmail: 'u1@example.org',
      attribute: 'attr:StudentInfo.Programs',
      currentValue: ['ELL', 'Band'],
      newValue: ['ELL'],
      disposition: 'unchanged',
      observedAt: at,
    },
  ]);
  const second = await get(
    `/api/users/attribute-previews/${previewId}/targets?limit=2&cursor=0%3AStudentInfo.Programs`,
  );
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const next = userAttributeTargetsPageSchema.parse(second.body);
  assert.equal(next.nextCursor, null);
  assert.equal(next.targets.length, 1);
  assert.equal(next.targets[0].userId, 'u2');
  assert.equal(next.targets[0].attribute, 'attr:StudentInfo.Homeroom');

  const filtered = await get(
    `/api/users/attribute-previews/${previewId}/targets?limit=2&disposition=eligible`,
  );
  assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
  const filteredPage = userAttributeTargetsPageSchema.parse(filtered.body);
  assert.equal(filteredPage.nextCursor, null);
  assert.equal(filteredPage.targets.length, 1);
  assert.equal(filteredPage.targets[0].disposition, 'eligible');
  assert.equal(sqlTexts.some(oldPreviewWrite), false);
});

test('G6: target pages equal the base pages for each filter and cursor on 2,500 targets in three files', async () => {
  const targets = Array.from({ length: 2_500 }, (_, index) => {
    const disposition =
      index % 3 === 0 ? 'eligible' : index % 3 === 1 ? 'unchanged' : 'conflict';
    const fieldName = index % 2 === 0 ? 'Homeroom' : 'Grade';
    return {
      ordinal: index,
      userId: `u-${String(index).padStart(4, '0')}`,
      userName: `User ${index}`,
      primaryEmail: `u-${index}@example.org`,
      observedAt: at,
      disposition,
      rows: [
        {
          schemaName: 'StudentInfo',
          fieldName,
          currentValue: 'A',
          newValue: disposition === 'eligible' ? 'B' : 'A',
          disposition,
        },
      ],
    };
  });
  const summary = await seedValuePreview({ targets });
  assert.deepEqual(
    summary.targetFiles.map((file) => [file.ordinal, file.count]),
    [
      [0, 1000],
      [1, 1000],
      [2, 500],
    ],
  );
  const wire = (target) => ({
    userId: target.userId,
    userName: target.userName,
    primaryEmail: target.primaryEmail,
    attribute: `attr:StudentInfo.${target.rows[0].fieldName}`,
    currentValue: target.rows[0].currentValue,
    newValue: target.rows[0].newValue,
    disposition: target.disposition,
    observedAt: target.observedAt,
  });
  for (const disposition of [null, 'eligible', 'unchanged', 'conflict']) {
    const seen = [];
    let cursor = null;
    let pages = 0;
    for (let guard = 0; guard < 20; guard += 1) {
      const query = new URLSearchParams({ limit: '400' });
      if (disposition !== null) query.set('disposition', disposition);
      if (cursor !== null) query.set('cursor', cursor);
      const answer = await get(
        `/api/users/attribute-previews/${previewId}/targets?${query}`,
      );
      assert.equal(
        answer.status,
        200,
        `${String(disposition)}: ${JSON.stringify(answer.body)}`,
      );
      const page = userAttributeTargetsPageSchema.parse(answer.body);
      seen.push(...page.targets);
      pages += 1;
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    assert.ok(pages > 1, `${String(disposition)} spans more than one page`);
    assert.equal(cursor, null);
    assert.deepEqual(
      seen,
      targets
        .filter(
          (target) =>
            disposition === null || target.disposition === disposition,
        )
        .map(wire),
      `${String(disposition)} rows`,
    );
  }
  assert.equal(sqlTexts.some(oldPreviewWrite), false);
});

test('the targets page refuses a bad cursor, a bad ID, and a bad limit', async () => {
  await seedValuePreview();
  const cursor = await get(
    `/api/users/attribute-previews/${previewId}/targets?cursor=nope`,
  );
  assert.equal(cursor.status, 422, JSON.stringify(cursor.body));
  assert.deepEqual(cursor.body, { reason: 'invalid-cursor' });
  const id = await get('/api/users/attribute-previews/abc/targets');
  assert.equal(id.status, 400, JSON.stringify(id.body));
  const limit = await get(
    `/api/users/attribute-previews/${previewId}/targets?limit=1001`,
  );
  assert.equal(limit.status, 400, JSON.stringify(limit.body));
  assert.equal(sqlTexts.length, 0);
});

test('a confirm answers the UAT receipt and a repeated confirm answers it again', async () => {
  await seedValuePreview();
  jobSettings = { googleBatchLimit: 25 };
  let begins = 0;
  let finishes = 0;
  let createdJobId;
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    if (text.includes('cc.begin_user_value_confirm')) {
      sqlTexts.push(text);
      begins += 1;
      return {
        rows: [
          {
            result:
              begins === 1
                ? { outcome: 'ready', generation: 1 }
                : {
                    outcome: 'existing',
                    jobId: createdJobId,
                    displayId: 'UAT-101',
                  },
          },
        ],
      };
    }
    if (text.includes('cc.finish_user_value_confirm')) {
      sqlTexts.push(text);
      finishes += 1;
      createdJobId = String(values[3]);
      return {
        rows: [{ result: { outcome: 'finished', jobId: createdJobId } }],
      };
    }
    return fallback(text, values);
  };
  const body = { manifestDigest: digest, acknowledged: true };
  const first = await post(
    `/api/users/attribute-previews/${previewId}/confirm`,
    body,
  );
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const receipt = userAttributeJobReceiptSchema.parse(first.body);
  assert.equal(receipt.status, 'accepted');
  assert.equal(receipt.userCount, 1);
  assert.equal(receipt.changeCount, 1);
  assert.equal(receipt.displayId, 'UAT-101');
  assert.equal(jobCreates.length, 1);
  assert.equal(jobCreates[0].inTransaction, true);
  assert.equal(jobLaunches.length, 1);
  assert.equal(jobLaunches[0].inTransaction, false);
  assert.equal(begins, 1);
  assert.equal(finishes, 1);
  const input = jobCreates[0].input;
  assert.equal(input.type, 'userAttributeUpdate');
  assert.equal(input.jobId, receipt.jobId);
  assert.equal(input.jobId, userCategoryJobId(previewId));
  assert.equal(input.targetCount, 1);
  assert.deepEqual(input.targetOrgUnitPaths, ['/Schools/A']);
  assert.deepEqual(input.options, {
    source: 'selection',
    changes: selectionPreview.changes,
    etags: [{ schemaName: 'StudentInfo', etag }],
    fields: [
      {
        schemaName: 'StudentInfo',
        fieldName: 'Homeroom',
        fieldType: 'STRING',
        multiValued: false,
      },
    ],
    roundSize: 25,
    rowCount: 1,
  });
  assert.deepEqual(input.data, {
    users: [
      {
        u1: {
          primaryEmail: 'u1@example.org',
          rows: [
            {
              schemaName: 'StudentInfo',
              fieldName: 'Homeroom',
              before: 'B11',
              requested: 'B12',
            },
          ],
        },
      },
    ],
    recorded: {
      u1: { name: 'Alex Rivera', orgUnitPath: '/Schools/A' },
    },
  });
  assert.equal(sqlTexts.some(oldPreviewWrite), false);
  const beginText = sqlTexts.find((text) =>
    text.includes('cc.begin_user_value_confirm'),
  );
  assert.ok(beginText);
  const confirmQueries = sqlTexts.filter((text) =>
    text.includes('cc.begin_user_value_confirm'),
  );
  assert.equal(confirmQueries.length, 1);

  const again = await post(
    `/api/users/attribute-previews/${previewId}/confirm`,
    body,
  );
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual(again.body, receipt);
  assert.equal(begins, 2);
  assert.equal(finishes, 1);
  assert.equal(jobCreates.length, 1);
  assert.equal(jobLaunches.length, 1);
});

test('a value job omits the recorded entry of a user without an inventory row', async () => {
  await seedValuePreview();
  userInventoryRows.delete('u1');
  const first = await post(
    `/api/users/attribute-previews/${previewId}/confirm`,
    { manifestDigest: digest, acknowledged: true },
  );
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.deepEqual(jobCreates[0].input.data, {
    users: [
      {
        u1: {
          primaryEmail: 'u1@example.org',
          rows: [
            {
              schemaName: 'StudentInfo',
              fieldName: 'Homeroom',
              before: 'B11',
              requested: 'B12',
            },
          ],
        },
      },
    ],
    recorded: {},
  });
  assert.equal(jobCreates[0].input.targetOrgUnitPaths, null);
});

test('a value job with a null recorded path beside a known path stores no path list', async () => {
  await seedValuePreview({
    targets: [
      {
        ordinal: 0,
        userId: 'u1',
        userName: 'Alex Rivera',
        primaryEmail: 'u1@example.org',
        observedAt: at,
        disposition: 'eligible',
        rows: [
          {
            schemaName: 'StudentInfo',
            fieldName: 'Homeroom',
            currentValue: 'B11',
            newValue: 'B12',
            disposition: 'eligible',
          },
        ],
      },
      {
        ordinal: 1,
        userId: 'u2',
        userName: 'Bo Chen',
        primaryEmail: 'u2@example.org',
        observedAt: at,
        disposition: 'eligible',
        rows: [
          {
            schemaName: 'StudentInfo',
            fieldName: 'Homeroom',
            currentValue: 'B12',
            newValue: 'B13',
            disposition: 'eligible',
          },
        ],
      },
    ],
  });
  userInventoryRows.get('u2').org_unit_path = null;
  const answer = await post(
    `/api/users/attribute-previews/${previewId}/confirm`,
    { manifestDigest: digest, acknowledged: true },
  );
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.deepEqual(jobCreates[0].input.data.recorded, {
    u1: { name: 'Alex Rivera', orgUnitPath: '/Schools/A' },
    u2: { name: 'Bo Chen', orgUnitPath: null },
  });
  assert.equal(jobCreates[0].input.targetOrgUnitPaths, null);
});

test('G11: two concurrent confirms create one job through the derived job ID', async () => {
  await seedValuePreview();
  jobSettings = { googleBatchLimit: 25 };
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    if (text.includes('cc.begin_user_value_confirm')) {
      const jobId = String(values[4]);
      return {
        rows: [
          {
            result: jobCreates.some((entry) => entry.input.jobId === jobId)
              ? { outcome: 'existing', jobId, displayId: 'UAT-101' }
              : { outcome: 'ready', generation: 1 },
          },
        ],
      };
    }
    if (text.includes('cc.finish_user_value_confirm'))
      return {
        rows: [
          {
            result: { outcome: 'finished', jobId: String(values[3]) },
          },
        ],
      };
    return fallback(text, values);
  };
  const originalTransaction = service.database.transaction;
  let tail = Promise.resolve();
  service.database.transaction = (run) => {
    const next = tail.then(() => originalTransaction(run));
    tail = next.catch(() => undefined);
    return next;
  };
  try {
    const body = { manifestDigest: digest, acknowledged: true };
    const [first, second] = await Promise.all([
      post(`/api/users/attribute-previews/${previewId}/confirm`, body),
      post(`/api/users/attribute-previews/${previewId}/confirm`, body),
    ]);
    assert.deepEqual(
      [first.status, second.status].sort(),
      [200, 201],
      `${JSON.stringify(first.body)} ${JSON.stringify(second.body)}`,
    );
    assert.deepEqual(first.body, second.body);
    assert.equal(jobCreates.length, 1);
    assert.equal(jobCreates[0].input.jobId, userCategoryJobId(previewId));
    assert.equal(jobCreates[0].input.jobId, first.body.jobId);
  } finally {
    service.database.transaction = originalTransaction;
    routeRespond = fallback;
  }
});

test('a confirm maps the frozen failures of B section 13', async () => {
  const cases = [
    ['category-changed', 409, { reason: 'category-changed' }],
    ['preview-conflict', 409, { reason: 'preview-conflict' }],
    ['preview-changed', 409, { reason: 'preview-changed' }],
    ['connection-changed', 409, { reason: 'connection-changed' }],
    ['permission-changed', 409, { reason: 'permission-changed' }],
    ['nothing-to-update', 422, { reason: 'nothing-to-update' }],
    ['preview-expired', 410, { reason: 'preview-expired', expiresAt }],
  ];
  for (const [outcome, status, body] of cases) {
    const id = randomUUID();
    const targets =
      outcome === 'preview-conflict'
        ? [
            {
              ordinal: 0,
              userId: 'u1',
              userName: 'Alex Rivera',
              primaryEmail: 'u1@example.org',
              observedAt: at,
              disposition: 'conflict',
              rows: [
                {
                  schemaName: 'StudentInfo',
                  fieldName: 'Homeroom',
                  currentValue: 'B13',
                  newValue: 'B12',
                  disposition: 'conflict',
                },
              ],
            },
          ]
        : outcome === 'nothing-to-update'
          ? [
              {
                ordinal: 0,
                userId: 'u1',
                userName: 'Alex Rivera',
                primaryEmail: 'u1@example.org',
                observedAt: at,
                disposition: 'unchanged',
                rows: [
                  {
                    schemaName: 'StudentInfo',
                    fieldName: 'Homeroom',
                    currentValue: 'B12',
                    newValue: 'B12',
                    disposition: 'unchanged',
                  },
                ],
              },
            ]
          : undefined;
    await seedValuePreview({
      previewId: id,
      targets,
      permissionVersion: outcome === 'permission-changed' ? 2 : undefined,
    });
    const fallback = routeRespond;
    if (
      outcome === 'category-changed' ||
      outcome === 'connection-changed' ||
      outcome === 'preview-expired'
    ) {
      routeRespond = async (text, values) => {
        if (text.includes('cc.begin_user_value_confirm'))
          return {
            rows: [
              {
                result:
                  outcome === 'preview-expired'
                    ? { outcome, expiresAt }
                    : { outcome },
              },
            ],
          };
        return fallback(text, values);
      };
    }
    const answer = await post(`/api/users/attribute-previews/${id}/confirm`, {
      manifestDigest: outcome === 'preview-changed' ? '0'.repeat(64) : digest,
      acknowledged: true,
    });
    routeRespond = fallback;
    assert.equal(
      answer.status,
      status,
      `${outcome}: ${JSON.stringify(answer.body)}`,
    );
    assert.deepEqual(answer.body, body, outcome);
    assert.equal(jobCreates.length, 0, `${outcome} created a job`);
    assert.equal(jobLaunches.length, 0, `${outcome} launched a job`);
  }
});

test('a selection confirm without users:bulk-actions answers 403 and creates no job', async () => {
  await seedValuePreview();
  allowed = new Set(['users:write']);
  let begins = 0;
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    if (text.includes('cc.begin_user_value_confirm')) begins += 1;
    return fallback(text, values);
  };
  const answer = await post(
    `/api/users/attribute-previews/${previewId}/confirm`,
    { manifestDigest: digest, acknowledged: true },
  );
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(checks, ['users:write', 'users:bulk-actions']);
  assert.equal(begins, 0);
  assert.equal(jobCreates.length, 0);
});

test('an edit-list confirm needs users:write alone and answers its receipt', async () => {
  await seedValuePreview({ source: 'edit-list', targets: undefined });
  allowed = new Set(['users:write']);
  const answer = await post(
    `/api/users/attribute-previews/${previewId}/confirm`,
    { manifestDigest: digest, acknowledged: true },
  );
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  const receipt = userAttributeJobReceiptSchema.parse(answer.body);
  assert.equal(receipt.userCount, 1);
  assert.equal(receipt.changeCount, 1);
  assert.deepEqual(checks, ['users:write']);
  assert.equal(jobCreates[0].input.options.source, 'edit-list');
  assert.deepEqual(jobCreates[0].input.options.changes, []);
});

test('a confirm body outside the contract answers 400', async () => {
  const cases = [
    {},
    { manifestDigest: digest },
    { manifestDigest: digest, acknowledged: false },
    { manifestDigest: 'abc', acknowledged: true },
  ];
  for (const body of cases) {
    const answer = await post(
      `/api/users/attribute-previews/${previewId}/confirm`,
      body,
    );
    assert.equal(answer.status, 400, JSON.stringify(answer.body));
  }
});

test('a preview body outside the contract answers 400', async () => {
  const cases = [
    {},
    { gridId: 'users', tabId, changes: [] },
    { edits: [] },
    { edits: [{ userId: 'u1' }] },
    { ...selectionBody(), edits: editBody().edits },
    {
      edits: [
        {
          userId: 'u1',
          attribute: 'StudentInfo.Homeroom',
          mode: 'set',
          values: ['B12'],
          baselineValue: 'B11',
        },
      ],
    },
  ];
  for (const body of cases) {
    const answer = await post('/api/users/attribute-previews', body);
    assert.equal(answer.status, 400, JSON.stringify(answer.body));
  }
});

test('a supported 2,500-edit body parses through the API body cap', async () => {
  // E17: 2,500 edits on 500 users, five attributes each, one-character values.
  const wide = {
    ...base,
    categories: [
      {
        ...base.categories[0],
        fields: [
          field({}),
          ...Array.from({ length: 5 }, (_, index) =>
            field({
              fieldId: `fld-${index + 10}`,
              fieldName: `Field${index}`,
              displayName: `Field${index}`,
            }),
          ),
        ],
      },
    ],
  };
  const edits = Array.from({ length: 2500 }, (_, index) => ({
    userId: `user-${index % 500}`,
    attribute: `attr:StudentInfo.Field${Math.floor(index / 500)}`,
    mode: 'set',
    values: ['x'],
    baselineValue: 'y',
  }));
  const body = JSON.stringify(editBody(edits));
  assert.ok(body.length > 98304, `body measured ${body.length} bytes`);
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    if (text.includes('cc.read_user_value_preview_base'))
      return { rows: [{ result: wide }] };
    if (text.includes('FROM cc.users u') && text.includes('u.full_name'))
      return {
        rows: Array.from({ length: 500 }, (_, index) => ({
          user_id: `user-${index}`,
          primary_email: `user-${index}@example.org`,
          full_name: null,
        })),
      };
    if (text.includes('FROM cc.users u') && text.includes('u.custom_schemas'))
      return {
        rows: Array.from({ length: 500 }, (_, index) => ({
          user_id: `user-${index}`,
          custom_schemas: {
            StudentInfo: {
              Field0: 'y',
              Field1: 'y',
              Field2: 'y',
              Field3: 'y',
              Field4: 'y',
            },
          },
        })),
      };
    return fallback(text, values);
  };
  const response = await fetch(`${origin}/api/users/attribute-previews`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  assert.equal(response.status, 201, await response.text());
});

test('a text value outside the rule answers 422 with its label from either source', async () => {
  const values = ['', '   ', 'x'.repeat(501), '\u{1f600}'.repeat(501)];
  for (const value of values) {
    const selection = await post(
      '/api/users/attribute-previews',
      selectionBody([
        {
          schemaName: 'StudentInfo',
          fieldName: 'Homeroom',
          mode: 'set',
          values: [value],
        },
      ]),
    );
    assert.equal(selection.status, 422, JSON.stringify(selection.body));
    assert.deepEqual(selection.body, {
      reason: 'invalid-value',
      message: 'Homeroom holds 1 to 500 characters.',
    });
    const edit = await post(
      '/api/users/attribute-previews',
      editBody([
        {
          userId: 'u1',
          attribute: 'attr:StudentInfo.Homeroom',
          mode: 'set',
          values: [value],
          baselineValue: 'B11',
        },
      ]),
    );
    assert.equal(edit.status, 422, JSON.stringify(edit.body));
    assert.deepEqual(edit.body, {
      reason: 'invalid-value',
      message: 'Homeroom holds 1 to 500 characters.',
    });
  }
  assert.deepEqual(await previewFolders(), []);
});

test('an Add beyond the final list bound answers 422 with its label', async () => {
  const programs = Array.from({ length: 150 }, (_, index) => ({
    value: `P${index}`,
  }));
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    if (text.includes('u.custom_schemas'))
      return {
        rows: [
          {
            user_id: 'u1',
            primary_email: 'u1@example.org',
            custom_schemas: { StudentInfo: { Programs: programs } },
            last_entity_sync: at,
          },
        ],
      };
    return fallback(text, values);
  };
  const answer = await post(
    '/api/users/attribute-previews',
    selectionBody([
      {
        schemaName: 'StudentInfo',
        fieldName: 'Programs',
        mode: 'add',
        values: ['New'],
      },
    ]),
  );
  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, {
    reason: 'invalid-value',
    message: 'Programs holds at most 150 values.',
  });
  assert.deepEqual(await previewFolders(), []);
});

test('both documented list shapes are accepted from either source', async () => {
  // B section 3: 150 values of 100 characters, or 50 values of 500 characters (25,000 characters).
  const wide = Array.from(
    { length: 50 },
    (_, index) => `${String(index).padStart(4, '0')}${'x'.repeat(496)}`,
  );
  const selection = await post(
    '/api/users/attribute-previews',
    selectionBody([
      {
        schemaName: 'StudentInfo',
        fieldName: 'Programs',
        mode: 'replace',
        values: wide,
      },
    ]),
  );
  assert.equal(selection.status, 201, JSON.stringify(selection.body));
  storedValues.set('u1', { StudentInfo: { Programs: wide } });
  const edit = await post(
    '/api/users/attribute-previews',
    editBody([
      {
        userId: 'u1',
        attribute: 'attr:StudentInfo.Programs',
        mode: 'replace',
        values: wide,
        baselineValue: wide,
      },
    ]),
  );
  assert.equal(edit.status, 201, JSON.stringify(edit.body));
});

test('an Add that reaches the supported final list is accepted from either source', async () => {
  const many = Array.from({ length: 149 }, (_, index) => ({
    value: `P${index}`,
  }));
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    if (text.includes('u.custom_schemas'))
      return {
        rows: ['u1', 'u2'].map((id) => ({
          user_id: id,
          primary_email: `${id}@example.org`,
          custom_schemas: { StudentInfo: { Programs: many } },
          last_entity_sync: at,
        })),
      };
    return fallback(text, values);
  };
  const selection = await post(
    '/api/users/attribute-previews',
    selectionBody([
      {
        schemaName: 'StudentInfo',
        fieldName: 'Programs',
        mode: 'add',
        values: ['New'],
      },
    ]),
  );
  assert.equal(selection.status, 201, JSON.stringify(selection.body));
  storedValues.set('u1', { StudentInfo: { Programs: many } });
  const edit = await post(
    '/api/users/attribute-previews',
    editBody([
      {
        userId: 'u1',
        attribute: 'attr:StudentInfo.Programs',
        mode: 'add',
        values: ['New'],
        baselineValue: many.map((entry) => entry.value),
      },
    ]),
  );
  assert.equal(edit.status, 201, JSON.stringify(edit.body));
});

test('a supported multi-value edit list of 600 edits passes the body cap', async () => {
  // The review reproduction: 600 edits on 300 users, two multi-value attributes each, with a
  // requested list and a baseline of 30 distinct 500-character values.
  const list = (seed) =>
    Array.from(
      { length: 30 },
      (_, index) =>
        `${seed}${String(index).padStart(2, '0')}${'x'.repeat(497)}`,
    );
  const baseline = list('B');
  const requested = list('R');
  const wide = {
    ...base,
    categories: [
      {
        ...base.categories[0],
        fields: [
          field({}),
          field({
            fieldId: 'fld-2',
            fieldName: 'Programs',
            displayName: 'Programs',
            multiValued: true,
          }),
          field({
            fieldId: 'fld-4',
            fieldName: 'Activities',
            displayName: 'Activities',
            multiValued: true,
          }),
        ],
      },
    ],
    limits: { ...base.limits, attributes: 3 },
  };
  const edits = Array.from({ length: 600 }, (_, index) => ({
    userId: `user-${Math.floor(index / 2)}`,
    attribute: `attr:StudentInfo.${index % 2 === 0 ? 'Programs' : 'Activities'}`,
    mode: 'replace',
    values: requested,
    baselineValue: baseline,
  }));
  const body = JSON.stringify({ edits });
  assert.ok(
    Buffer.byteLength(body) >= 18_000_000,
    `body measured ${Buffer.byteLength(body)} bytes`,
  );
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    if (text.includes('cc.read_user_value_preview_base'))
      return { rows: [{ result: wide }] };
    if (text.includes('FROM cc.users u') && text.includes('u.full_name'))
      return {
        rows: values[1].map((userId) => ({
          user_id: userId,
          primary_email: `${userId}@example.org`,
          full_name: null,
        })),
      };
    if (text.includes('FROM cc.users u') && text.includes('u.custom_schemas'))
      return {
        rows: values[1].map((userId) => ({
          user_id: userId,
          custom_schemas: {
            StudentInfo: { Programs: baseline, Activities: baseline },
          },
        })),
      };
    return fallback(text, values);
  };
  const response = await fetch(`${origin}/api/users/attribute-previews`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  assert.equal(response.status, 201, await response.text());
});

test('an edit list of 2,000 edits with 150 values of 100 characters passes the body cap', async () => {
  // Acceptance 2 of card K23b: the largest supported edit list measures about 59 MiB.
  const { body, baseline } = largeEditBody();
  useLargePreviewMocks(baseline);
  const bytes = Buffer.byteLength(body);
  assert.ok(bytes > 58 * 1024 * 1024, `body measured ${bytes} bytes`);
  assert.ok(bytes < 60 * 1024 * 1024, `body measured ${bytes} bytes`);
  const answer = await declaredPost('/api/users/attribute-previews', body);
  assert.equal(answer.status, 201, answer.body);
});

test('a declared body of exactly 64 MiB passes the body cap', async () => {
  const { body, baseline } = largeEditBody();
  useLargePreviewMocks(baseline);
  const exact = paddedPreviewBody(body, PREVIEW_CAP);
  assert.equal(Buffer.byteLength(exact), PREVIEW_CAP);
  const answer = await declaredPost('/api/users/attribute-previews', exact);
  assert.equal(answer.status, 201, answer.body);
});

test('a chunked body of exactly 64 MiB passes the body cap', async () => {
  const { body, baseline } = largeEditBody();
  useLargePreviewMocks(baseline);
  const exact = paddedPreviewBody(body, PREVIEW_CAP);
  const answer = await chunkedPost('/api/users/attribute-previews', exact);
  assert.equal(answer.status, 201, answer.body);
});

test('a declared body of 64 MiB and one byte answers 413 before the controller', async () => {
  const { body, baseline } = largeEditBody();
  useLargePreviewMocks(baseline);
  const over = paddedPreviewBody(body, PREVIEW_CAP + 1);
  let reads = 0;
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    reads += 1;
    return fallback(text, values);
  };
  const answer = await declaredPost('/api/users/attribute-previews', over);
  assert.equal(answer.status, 413);
  const refused = JSON.parse(answer.body);
  assert.equal(refused.code, 'payload-too-large');
  assert.equal(refused.message, 'The request exceeds the size limit.');
  assert.equal(typeof refused.correlationId, 'string');
  assert.equal(reads, 0);
});

test('a chunked body of 64 MiB and one byte answers 413 before the controller', async () => {
  const { body, baseline } = largeEditBody();
  useLargePreviewMocks(baseline);
  const over = paddedPreviewBody(body, PREVIEW_CAP + 1);
  let reads = 0;
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    reads += 1;
    return fallback(text, values);
  };
  const answer = await chunkedPost('/api/users/attribute-previews', over);
  assert.equal(answer.status, 413);
  const refused = JSON.parse(answer.body);
  assert.equal(refused.code, 'payload-too-large');
  assert.equal(refused.message, 'The request exceeds the size limit.');
  assert.equal(reads, 0);
});

test('an edit list with escaped JSON values passes the body cap', async () => {
  // A quote and a backslash take a two-byte JSON escape, and a supplementary code point takes
  // four UTF-8 bytes. The cap counts the wire bytes of each supported value.
  const escaped = `"${'\\'.repeat(2)}${'\u{1f600}'.repeat(3)}${'x'.repeat(494)}`;
  const escapedOther = `${escaped.slice(0, -1)}y`;
  const edits = Array.from({ length: 2 }, (_, index) => ({
    userId: `u${index + 1}`,
    attribute: 'attr:StudentInfo.Programs',
    mode: 'replace',
    values: [escaped, escapedOther],
    baselineValue: [escaped],
  }));
  const body = JSON.stringify({ edits });
  assert.ok(body.includes('\\"') && body.includes('\\\\'));
  storedValues.set('u1', { StudentInfo: { Programs: [escaped] } });
  storedValues.set('u2', { StudentInfo: { Programs: [escaped] } });
  const response = await fetch(`${origin}/api/users/attribute-previews`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  assert.equal(response.status, 201, await response.text());
});

test('a selection preview marks a row outside write scope as excluded and drops every mode', async () => {
  storedSelection = [
    { ...selectionRow('u1', 'B11'), outside_write_scope: false },
    { ...selectionRow('u2', 'B12'), outside_write_scope: true },
  ];
  const answer = await post('/api/users/attribute-previews', selectionBody());
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  const preview = userAttributePreviewSchema.parse(answer.body);
  assert.equal(preview.selected, 2);
  assert.equal(preview.eligible, 1);
  assert.equal(preview.unchanged, 0);
  assert.equal(preview.conflicts, 0);
  assert.equal(preview.excluded, 1);
  assert.equal(preview.attributeChanges, 1);
  const targets = await previewFiles.readTargets(preview.previewId, 0);
  assert.deepEqual(
    targets.map((target) => [target.userId, target.disposition]),
    [
      ['u1', 'eligible'],
      ['u2', 'excluded'],
    ],
  );
  assert.deepEqual(
    targets[1].rows.map((row) => [
      row.fieldName,
      row.currentValue,
      row.newValue,
      row.disposition,
    ]),
    [['Homeroom', 'B12', null, 'excluded']],
  );
});

test('a scoped selection preview counts explicit IDs outside the read scope and skips exceptions', async () => {
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    if (text.includes('cc.entity_read_scope'))
      return {
        rows: [
          {
            customer_id: customer,
            generation: 1,
            coverage: 'scoped',
            scope_revision: 1,
            covers_domain: false,
          },
        ],
      };
    return fallback(text, values);
  };
  selectionAdditions = ['u1', 'u2', 'u9'];
  const answer = await post('/api/users/attribute-previews', selectionBody());
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  const preview = userAttributePreviewSchema.parse(answer.body);
  assert.equal(preview.selected, 3);
  assert.equal(preview.eligible, 1);
  assert.equal(preview.unchanged, 1);
  assert.equal(preview.excluded, 1);
  assert.equal(JSON.stringify(answer.body).includes('u9'), false);
  const summary = await previewFiles.readSummary(preview.previewId);
  assert.equal(summary.selected, 3);
  assert.equal(summary.excluded, 1);
  const targets = await previewFiles.readTargets(preview.previewId, 0);
  assert.deepEqual(
    targets.map((target) => target.userId),
    ['u1', 'u2'],
  );

  selectionExceptions = ['u9'];
  const excepted = await post('/api/users/attribute-previews', selectionBody());
  assert.equal(excepted.status, 201, JSON.stringify(excepted.body));
  const exceptedPreview = userAttributePreviewSchema.parse(excepted.body);
  assert.equal(exceptedPreview.selected, 2);
  assert.equal(exceptedPreview.excluded, 0);
  assert.equal(exceptedPreview.eligible, 1);
  assert.equal(exceptedPreview.unchanged, 1);
});

test('a scoped edit preview counts unknown, outside, and lost IDs without naming them', async () => {
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    if (text.includes('cc.entity_read_scope'))
      return {
        rows: [
          {
            customer_id: customer,
            generation: 1,
            coverage: 'scoped',
            scope_revision: 1,
            covers_domain: false,
          },
        ],
      };
    if (text.includes('FROM cc.users u') && text.includes('u.full_name'))
      return {
        rows: values[1]
          .filter((userId) => ['u1', 'u2'].includes(userId))
          .map((userId) => ({
            user_id: userId,
            primary_email: `${userId}@example.org`,
            full_name: userId === 'u1' ? 'Alex Rivera' : 'Bo Chen',
            outside_write_scope: false,
          })),
      };
    if (text.includes('FROM cc.users u') && text.includes('u.custom_schemas'))
      // u2 disappears between the two edit reads, as a concurrent delete does.
      return {
        rows: ['u1'].map((userId) => ({
          user_id: userId,
          custom_schemas: storedValues.get(userId),
          outside_write_scope: false,
        })),
      };
    return fallback(text, values);
  };
  const edit = (userId) => ({
    userId,
    attribute: 'attr:StudentInfo.Homeroom',
    mode: 'set',
    values: ['B12'],
    baselineValue: 'B11',
  });
  const answer = await post(
    '/api/users/attribute-previews',
    editBody([edit('u1'), edit('u2'), edit('u9')]),
  );
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  const preview = userAttributePreviewSchema.parse(answer.body);
  assert.equal(preview.selected, 3);
  assert.equal(preview.eligible, 1);
  assert.equal(preview.unchanged, 0);
  assert.equal(preview.conflicts, 0);
  assert.equal(preview.excluded, 2);
  assert.equal(preview.attributeChanges, 1);
  const wire = JSON.stringify(answer.body);
  assert.equal(wire.includes('u2'), false);
  assert.equal(wire.includes('u9'), false);
  assert.equal(wire.includes('Bo Chen'), false);
  const summary = await previewFiles.readSummary(preview.previewId);
  assert.equal(summary.selected, 3);
  assert.equal(summary.excluded, 2);
  const targets = await previewFiles.readTargets(preview.previewId, 0);
  assert.deepEqual(
    targets.map((target) => target.userId),
    ['u1'],
  );
});

test('a scoped edit preview with only outside IDs answers a preview and no nothing-selected', async () => {
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    if (text.includes('cc.entity_read_scope'))
      return {
        rows: [
          {
            customer_id: customer,
            generation: 1,
            coverage: 'scoped',
            scope_revision: 1,
            covers_domain: false,
          },
        ],
      };
    if (text.includes('FROM cc.users u')) return { rows: [] };
    return fallback(text, values);
  };
  const answer = await post(
    '/api/users/attribute-previews',
    editBody([
      {
        userId: 'u9',
        attribute: 'attr:StudentInfo.Homeroom',
        mode: 'set',
        values: ['B12'],
        baselineValue: 'B11',
      },
    ]),
  );
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  const preview = userAttributePreviewSchema.parse(answer.body);
  assert.equal(preview.selected, 1);
  assert.equal(preview.excluded, 1);
  assert.equal(preview.eligible, 0);
  assert.equal(preview.unchanged, 0);
  assert.equal(preview.conflicts, 0);
  assert.equal(JSON.stringify(answer.body).includes('u9'), false);
});

test('a stored preview with another scope revision answers 409 before expiry and reads no target file', async () => {
  const id = '66666666-6666-4666-8666-666666666666';
  const expiredAt = new Date(Date.now() - 60_000).toISOString();
  await seedValuePreview({
    previewId: id,
    scopeRevision: 2,
    expiresAt: expiredAt,
  });
  const summary = await get(`/api/users/attribute-previews/${id}`);
  assert.equal(summary.status, 409, JSON.stringify(summary.body));
  assert.deepEqual(summary.body, { reason: 'scope-changed' });

  let reads = 0;
  const original = previewFiles.readJson.bind(previewFiles);
  previewFiles.readJson = async (...args) => {
    if (String(args[1]).startsWith('targets')) reads += 1;
    return original(...args);
  };
  try {
    const page = await get(`/api/users/attribute-previews/${id}/targets`);
    assert.equal(page.status, 409, JSON.stringify(page.body));
    assert.deepEqual(page.body, { reason: 'scope-changed' });
    assert.equal(reads, 0);
  } finally {
    previewFiles.readJson = original;
  }

  // The confirm route skips the local scope compare; the SQL function answers scope-changed.
  const confirmId = '88888888-8888-4888-8888-888888888888';
  await seedValuePreview({ previewId: confirmId, scopeRevision: 2 });
  let begins = 0;
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    if (text.includes('cc.begin_user_value_confirm')) {
      begins += 1;
      return { rows: [{ result: { outcome: 'scope-changed' } }] };
    }
    return fallback(text, values);
  };
  try {
    const confirm = await post(
      `/api/users/attribute-previews/${confirmId}/confirm`,
      {
        manifestDigest: digest,
        acknowledged: true,
      },
    );
    assert.equal(confirm.status, 409, JSON.stringify(confirm.body));
    assert.deepEqual(confirm.body, { reason: 'scope-changed' });
    assert.equal(begins, 1);
  } finally {
    routeRespond = fallback;
  }

  // The owner check comes before the scope revision.
  const otherId = '77777777-7777-4777-8777-777777777777';
  await seedValuePreview({
    previewId: otherId,
    createdBy: '99999999-9999-4999-8999-999999999999',
    scopeRevision: 2,
    expiresAt: expiredAt,
  });
  const other = await get(`/api/users/attribute-previews/${otherId}`);
  assert.equal(other.status, 404, JSON.stringify(other.body));
  assert.deepEqual(other.body, { reason: 'preview-not-found' });
});

test('a person without users:read coverage answers 403 at the read gate after the write gate', async () => {
  const fallback = routeRespond;
  routeRespond = async (text, values) => {
    if (text.includes('cc.entity_read_scope')) {
      sqlTexts.push(text);
      throw Object.assign(new Error('User read authority is required.'), {
        code: '42501',
      });
    }
    return fallback(text, values);
  };
  for (const body of [selectionBody(), editBody()]) {
    sqlTexts.length = 0;
    const answer = await post('/api/users/attribute-previews', body);
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.deepEqual(answer.body, { reason: 'forbidden' });
    const writerAt = sqlTexts.findIndex((text) =>
      text.includes('cc.user_attribute_writer'),
    );
    const readAt = sqlTexts.findIndex((text) =>
      text.includes('cc.entity_read_scope'),
    );
    assert.ok(writerAt >= 0, 'the write gate runs first');
    assert.ok(readAt > writerAt, 'the read gate follows the write gate');
    assert.deepEqual(await previewFolders(), []);
  }
});
