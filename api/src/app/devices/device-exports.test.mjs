import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { after, before, test } from 'node:test';
import esbuild from 'esbuild';
import { createJobFileStore, exportPath } from '@campus/job-files';

/**
 * The export routes on the job execution pattern (design sections 5.1, 5.7, 6.2 step 0, and 14
 * slice 9a). The suite runs the real controller, the real export service, and the real exception
 * filter against a fake database, cache, job file store, and launch seam, so every status, refusal,
 * and permission is the route's own answer. The start route creates the job through
 * `cc.create_export_job` and then writes jobConfig and starts the flow through the `JobStart` seam.
 * The file route reads the job and one execution through `cc.read_export_execution` and streams the
 * file of the job folder (decision F).
 *
 * `device-actions-route.test.mjs` compiles the TypeScript the same way, because Node's type
 * stripping does not transform the Nest decorators.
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
const {
  ForbiddenException,
  ConflictException,
  Module,
} = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

const customer = 'C0123456';
const otherCustomer = 'C0654321';
const actor = '11111111-1111-4111-8111-111111111111';
const jobId = '44444444-4444-4444-8444-444444444444';
const executionId = '55555555-5555-4555-8555-555555555555';
const earlierExecutionId = '66666666-6666-4666-8666-666666666666';
const tabId = '6f1c2f0e-4c1e-4b8e-9a51-2b7f0f6d8a10';
const selectionKey = `cc:device-selection:${actor}:devices:${tabId}`;
const HOUR = 60 * 60 * 1000;
/**
 * A fixture time relative to the clock of the run. The selection lifetime is 12 hours, so an
 * absolute date would make this suite pass today and refuse its own fixtures tomorrow.
 */
const at = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

const session = {
  identity: {
    id: actor,
    displayName: 'Test person',
    permissions: [],
    permissionVersion: 1,
    grants: [],
    preferences: {},
  },
  expiresAt: at(HOUR),
  csrfToken: 'a'.repeat(64),
};

const connected = { customerId: customer, generation: 3 };
const bytes = Buffer.from('Device ID,Serial number\r\nabc,SN-abc\r\n');

let app;
let origin;
/** The actions that the signed-in person holds in the current test. */
let allowed;
/** The person checks that the route ran, in the order of the routes. */
let checks;
/** The Redis answer of the current test. */
let selectionRaw;
/** The rows that the selection query answers, in grid order. */
let selectionRows;
/** The inventory rows that the recorded-values query answers, by device ID. */
let deviceRows;
/** The create-function answer of the current test. */
let createResult;
/** The export jobs that the file route may answer, by display ID. */
let jobs;
/** Whether the job file store answers its reads. */
let storeFails;
/** Whether the export file exists. */
let fileExists;
/** The read scope that `DevicesService.readScope` answers (S1 design 3.3, EC11). */
let readScopeAnswer;
/** The error that `DevicesService.readScope` raises, if any. */
let readScopeFails;
/** The answer of `DevicesService.sync`, or null for a missing connection. */
let syncAnswer;
/** The number of file reads of the current test. */
let reads;
/** Whether the launch seam refuses, and whether the refusal is definite. */
let startFails;
/** The recorded SQL statements and their values. */
let statements;
/** The recorded launches. */
let starts;
/** The recorded Drive exchanges. */
let driveCalls;
/** The subject that the Drive exchange answers. */
let driveSubjectAnswer;
/** The refusal that the Drive exchange raises, if any. */
let driveFails;
/** The kit symbols that A2 compares its statement against (S1 design 3.2, rule 2). */
let FULL_ACCESS;
let entitySelectionOrderedIdsSql;
let parseSelection;
let deviceDescriptor;
/** The route's coverage authorizer, whose answers the A1 guard varies. */
let auth;

before(async () => {
  const [
    controllerModule,
    serviceModule,
    devicesModule,
    authModule,
    guardModule,
    securityModule,
  ] = await Promise.all([
    import('./device-exports.controller.ts'),
    import('./device-exports.service.ts'),
    import('./devices.service.ts'),
    import('../auth/auth.service.ts'),
    import('../auth/auth.guard.ts'),
    import('../security.ts'),
  ]);
  const { DeviceExportsController } = controllerModule;
  const { DeviceExportsService } = serviceModule;
  const { DevicesService } = devicesModule;
  const { AuthService } = authModule;
  const { AuthGuard } = guardModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;

  const scopeModule = await import('../entity-kit/entity-scope.ts');
  const sqlModule = await import('../entity-kit/entity-sql.ts');
  const selectionModule = await import('../entity-kit/entity-selection.ts');
  const queryModule = await import('./device-query.ts');
  FULL_ACCESS = scopeModule.FULL_ACCESS;
  entitySelectionOrderedIdsSql = sqlModule.entitySelectionOrderedIdsSql;
  parseSelection = selectionModule.parseSelection;
  deviceDescriptor = queryModule.deviceDescriptor;

  checks = [];
  allowed = new Set();
  statements = [];
  starts = [];
  jobs = new Map();

  const cache = {
    get: async (key) => {
      assert.equal(key, selectionKey, 'The route reads its own selection key.');
      return selectionRaw;
    },
  };
  const database = {
    connection: {
      query: async (text, values = []) => {
        statements.push({ text, values });
        if (text.includes('cc.create_export_job')) {
          const recorded = Object.fromEntries(
            (Array.isArray(createResult?.devices)
              ? createResult.devices
              : []
            ).flatMap((id) => {
              const row = deviceRows.get(id);
              return row === undefined
                ? []
                : [
                    [
                      id,
                      {
                        orgUnitPath:
                          typeof row['org_unit_path'] === 'string'
                            ? row['org_unit_path']
                            : null,
                        serialNumber:
                          typeof row['serial_number'] === 'string'
                            ? row['serial_number']
                            : null,
                      },
                    ],
                  ];
            }),
          );
          return {
            rows: [
              {
                result:
                  createResult?.outcome === 'created'
                    ? { ...createResult, recorded }
                    : createResult,
              },
            ],
          };
        }
        if (text.includes('cc.read_export_execution')) {
          const [, , requestedCustomer, displayId, number] = values;
          const job = jobs.get(displayId);
          // The statement filters the customer itself, so a foreign job answers no row.
          if (!job || job.customerId !== requestedCustomer || !job.visible)
            return { rows: [{ result: null }] };
          const execution =
            number === null
              ? job.executions.at(-1)
              : job.executions.find((entry) => entry.number === number);
          return {
            rows: [
              {
                result: {
                  jobId: job.jobId,
                  visible: true,
                  folder: job.jobId,
                  execution: execution
                    ? {
                        number: execution.number,
                        executionId: execution.executionId,
                        status: execution.status,
                      }
                    : null,
                },
              },
            ],
          };
        }
        // The one selection query of the create route, in grid order.
        return {
          rows: selectionRows.map((device) => ({ device_id: device })),
        };
      },
    },
  };
  // The reads of the job file store. The job config names the download purpose, and the export file
  // holds the CSV bytes of decision F.
  const files = {
    readJson: async (path) => {
      assert.match(path, /jobConfig\.json$/, 'The route reads the job config.');
      if (storeFails) throw new Error('The job store is unavailable.');
      return { options: jobs.get('EXP-001')?.options ?? { purpose: 'edit' } };
    },
    exists: async (path) => {
      assert.match(path, /export\.csv$/, 'The route reads the export file.');
      if (storeFails) throw new Error('The job store is unavailable.');
      return fileExists;
    },
    size: async () => {
      if (storeFails) throw new Error('The job store is unavailable.');
      return bytes.length;
    },
    openRead: async (path) => {
      reads += 1;
      assert.match(path, /export\.csv$/);
      if (storeFails) throw new Error('The export file is missing.');
      return Readable.from([bytes]);
    },
  };
  // The launch seam of `JobStart`: the jobConfig write and the Kestra start. The production class
  // answers the two 503 reasons, so the double keeps the start reason.
  const launch = {
    launch: async (creation, input) => {
      if (startFails === 'definite') {
        const { DefiniteOrchestrationUnavailable } = await import(
          '../jobs/job-start.ts'
        );
        throw new DefiniteOrchestrationUnavailable();
      }
      if (startFails === 'uncertain') {
        const { ServiceUnavailableException } = require('@nestjs/common');
        throw new ServiceUnavailableException({
          reason: 'orchestration-unavailable',
        });
      }
      starts.push({ creation, input });
      return {
        jobId: creation.jobId,
        displayId: creation.displayId,
        kestraExecutionId: 'execution-1',
      };
    },
  };
  // The Drive exchange of the Sheet export. The production service answers a subject or the body
  // of a refused exchange; this double records each call.
  const drive = {
    sheetExportSubject: async (currentSession, cookie, current) => {
      driveCalls.push({ session: currentSession, cookie, current });
      if (driveFails) throw driveFails;
      return driveSubjectAnswer;
    },
  };
  const devices = {
    sync: async () => {
      // `cc.read_device_sync` refuses a caller without devices:read.
      if (!allowed.has('devices:read'))
        throw new ForbiddenException({ reason: 'forbidden' });
      return syncAnswer;
    },
    // The gated read of the route, which answers the caller's scope or null (S1 design 3.3).
    readScope: async () => {
      if (readScopeFails) throw readScopeFails;
      return readScopeAnswer;
    },
  };
  // The route reads the coverage of each export action, never a direct grant. No `authorize` method
  // exists, so a route that falls back to the district check fails this suite (S1 design 3.3).
  auth = {
    authorizeCoverage: async (_session, action) => {
      checks.push(action);
      if (!allowed.has(action))
        throw new ForbiddenException(
          'This action requires additional permission.',
        );
    },
  };

  // esbuild emits no decorator metadata, so the harness names the constructor tokens.
  Reflect.defineMetadata(
    'design:paramtypes',
    [DevicesService, DeviceExportsService, AuthService],
    DeviceExportsController,
  );

  class ExportRoutesModule {}
  Module({
    controllers: [DeviceExportsController],
    providers: [
      { provide: DevicesService, useValue: devices },
      {
        provide: DeviceExportsService,
        useValue: new DeviceExportsService(
          database,
          cache,
          files,
          launch,
          drive,
        ),
      },
      { provide: AuthService, useValue: auth },
    ],
  })(ExportRoutesModule);

  const moduleRef = await Test.createTestingModule({
    imports: [ExportRoutesModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        context.switchToHttp().getRequest().session = session;
        return true;
      },
    })
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use(securityHeaders);
  app.useGlobalFilters(new ApplicationExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  origin = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await app?.close();
});

/** Reset every stub to one granted person with a selection of two devices. */
function reset({
  actions = ['devices:read', 'devices:bulk-actions', 'devices:export'],
} = {}) {
  checks = [];
  allowed = new Set(actions);
  statements = [];
  starts = [];
  jobs = new Map();
  reads = 0;
  driveCalls = [];
  driveSubjectAnswer = 'person@example.org';
  driveFails = null;
  // A current selection: it stays inside the 12-hour lifetime of the run that reads it.
  selectionRaw = JSON.stringify({
    terms: [],
    groups: [],
    additions: ['d1', 'd2'],
    exceptions: [],
    changedAt: at(),
  });
  selectionRows = ['d1', 'd2'];
  deviceRows = new Map([
    [
      'd1',
      { device_id: 'd1', serial_number: 'SN-d1', org_unit_path: '/Schools/A' },
    ],
    [
      'd2',
      { device_id: 'd2', serial_number: 'SN-d2', org_unit_path: '/Schools/A' },
    ],
  ]);
  storeFails = false;
  fileExists = true;
  startFails = false;
  readScopeAnswer = FULL_ACCESS;
  readScopeFails = null;
  syncAnswer = connected;
  createResult = {
    outcome: 'created',
    receipt: {
      jobId,
      displayId: 'EXP-001',
      status: 'accepted',
      rows: 2,
      omittedCount: 0,
    },
    devices: ['d1', 'd2'],
    batchSize: 1000,
    createdAt: at(),
    batchConcurrency: 2,
  };
}

const editRequest = (extra = {}) => ({
  gridId: 'devices',
  tabId,
  purpose: 'edit',
  format: 'csv',
  sort: { field: 'serialNumber', direction: 'asc' },
  columns: [],
  ...extra,
});

const reportRequest = (extra = {}) =>
  editRequest({
    purpose: 'report',
    columns: ['serialNumber', 'status', 'model'],
    ...extra,
  });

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
  const body = response.headers
    .get('content-type')
    ?.includes('application/json')
    ? await response.json()
    : await response.arrayBuffer();
  return {
    status: response.status,
    headers: response.headers,
    body,
  };
}

/** One created export job whose executions the file route may answer. */
function finishedJob(extra = {}) {
  return {
    customerId: customer,
    jobId,
    visible: true,
    options: { purpose: 'edit', format: 'csv' },
    executions: [{ number: 1, executionId, status: 'completed' }],
    ...extra,
  };
}

const selectionStatement = () =>
  statements.find((statement) =>
    statement.text.includes('FROM cc.device_sync_state'),
  );
const createStatement = () =>
  statements.find((statement) =>
    statement.text.includes('cc.create_export_job'),
  );
const executionStatement = () =>
  statements.find((statement) =>
    statement.text.includes('cc.read_export_execution'),
  );

test('an edit export creates the job and launches it with the frozen selection', async () => {
  reset();
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, {
    jobId,
    displayId: 'EXP-001',
    status: 'accepted',
    rows: 2,
    omittedCount: 0,
  });
  assert.deepEqual(
    checks,
    ['devices:read', 'devices:bulk-actions', 'devices:export'],
    'The route checks the three export actions in order.',
  );
  const selection = selectionStatement();
  assert.ok(selection, 'The route resolves the selection.');
  assert.match(
    selection.text,
    /ORDER BY d\.serial_number ASC NULLS LAST,d\.device_id ASC LIMIT \$\d+$/,
    'The selection resolves in grid order with the device ID as the tie.',
  );
  assert.equal(
    selection.values.at(-1),
    50_001,
    'One query asks for one row above the limit.',
  );
  const create = createStatement();
  assert.ok(create, 'The route creates the job.');
  assert.equal(create.values[2], customer);
  assert.match(
    create.values[3],
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    'The route names the job ID of the row.',
  );
  assert.equal(create.values[4], 'edit');
  assert.equal(create.values[5], 'csv');
  assert.equal(create.values[6], 'serialNumber');
  assert.equal(create.values[7], 'asc');
  assert.deepEqual(create.values[8], [], 'An edit export names no column.');
  assert.deepEqual(
    JSON.parse(create.values[9]),
    ['d1', 'd2'],
    'The frozen scope keeps the order of the selection query.',
  );
  assert.match(
    create.values[10],
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    'The job carries the correlation ID of the request.',
  );
  assert.equal(create.values[11], null, 'A CSV export carries no subject.');
  assert.equal(create.values[12], null, 'The installer value stays unset.');
  assert.equal(starts.length, 1, 'The route launches one job.');
  assert.equal(starts[0].creation.jobId, jobId);
  assert.equal(starts[0].creation.batchSize, 1000);
  assert.equal(starts[0].creation.batchConcurrency, 2);
  assert.equal(starts[0].input.type, 'deviceExport');
  assert.equal(starts[0].input.customerId, customer);
  assert.equal(starts[0].input.action, null);
  assert.equal(starts[0].input.targetCount, 2);
  assert.equal(
    starts[0].input.correlationId,
    create.values[10],
    'The launch carries the correlation ID of the job.',
  );
  assert.deepEqual(starts[0].input.data, {
    devices: [{ d1: {} }, { d2: {} }],
    recorded: {
      d1: { orgUnitPath: '/Schools/A', serialNumber: 'SN-d1' },
      d2: { orgUnitPath: '/Schools/A', serialNumber: 'SN-d2' },
    },
  });
  assert.deepEqual(starts[0].input.options, {
    purpose: 'edit',
    format: 'csv',
    columns: [],
    sort: { field: 'serialNumber', direction: 'asc' },
    driveSubject: null,
  });
});

test('the job config holds the kept list of the create answer, not the selection', async () => {
  reset();
  // The coverage filter drops d1 from the selection: the job carries the kept list only, and the
  // receipt counts the one omitted device (guard G10).
  createResult = {
    ...createResult,
    receipt: { ...createResult.receipt, rows: 1, omittedCount: 1 },
    devices: ['d2'],
  };
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.omittedCount, 1);
  assert.deepEqual(starts[0].input.data, {
    devices: [{ d2: {} }],
    recorded: {
      d2: { orgUnitPath: '/Schools/A', serialNumber: 'SN-d2' },
    },
  });
  assert.equal(starts[0].input.targetCount, 1);
});

test('a report export sends its columns and sort to the create call and the job config', async () => {
  reset();
  const answer = await post(
    '/api/devices/exports',
    reportRequest({ sort: { field: 'model', direction: 'desc' } }),
  );
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.equal(createStatement().values[4], 'report');
  assert.deepEqual(createStatement().values[8], [
    'serialNumber',
    'status',
    'model',
  ]);
  assert.equal(createStatement().values[6], 'model');
  assert.equal(createStatement().values[7], 'desc');
  assert.deepEqual(starts[0].input.options.columns, [
    'serialNumber',
    'status',
    'model',
  ]);
});

test('a Sheet export runs the Drive exchange and stores its subject', async () => {
  reset();
  const answer = await post(
    '/api/devices/exports',
    editRequest({ format: 'sheet' }),
  );
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.equal(driveCalls.length, 1, 'The route runs one exchange.');
  assert.equal(
    driveCalls[0].cookie,
    undefined,
    'The request carries no cookie, so the exchange names no session.',
  );
  assert.deepEqual(driveCalls[0].current, connected);
  assert.equal(createStatement().values[5], 'sheet');
  assert.equal(
    createStatement().values[11],
    'person@example.org',
    'The job stores the verified subject of the exchange.',
  );
  assert.equal(starts.length, 1);
});

test('a CSV export reads no Drive exchange and names no subject', async () => {
  reset();
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.equal(driveCalls.length, 0, 'A CSV export opens no exchange.');
  assert.equal(createStatement().values[11], null);
});

test('a refused Sheet exchange answers 409 with its cause and creates no job', async () => {
  reset();
  driveFails = new (require('@nestjs/common').ConflictException)({
    reason: 'drive-unavailable',
    cause: 'delegation',
  });
  const answer = await post(
    '/api/devices/exports',
    editRequest({ format: 'sheet' }),
  );
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, {
    reason: 'drive-unavailable',
    cause: 'delegation',
  });
  assert.equal(
    selectionStatement(),
    undefined,
    'The refusal reads no selection and writes no job.',
  );
  assert.equal(createStatement(), undefined);
  assert.equal(starts.length, 0);
});

test('a descending battery sort resolves in the grid order of that column', async () => {
  reset();
  const answer = await post(
    '/api/devices/exports',
    editRequest({ sort: { field: 'battery', direction: 'desc' } }),
  );
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.match(
    selectionStatement().text,
    /END DESC NULLS LAST,d\.device_id DESC LIMIT \$\d+$/,
    'The battery order and the device ID tie follow the descending sort.',
  );
});

test('a person without devices:export receives 403 and creates no job', async () => {
  reset({ actions: ['devices:read', 'devices:bulk-actions'] });
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(checks, [
    'devices:read',
    'devices:bulk-actions',
    'devices:export',
  ]);
  assert.equal(statements.length, 0, 'The refusal reads no selection.');
  assert.equal(starts.length, 0);
});

test('a person without devices:bulk-actions receives 403 before devices:export', async () => {
  reset({ actions: ['devices:read', 'devices:export'] });
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(checks, ['devices:read', 'devices:bulk-actions']);
  assert.equal(starts.length, 0);
});

test('a person without devices:read receives 403 before any action check', async () => {
  reset({ actions: ['devices:bulk-actions', 'devices:export'] });
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(checks, [], 'The read refusal precedes every action check.');
});

test('a missing connection answers connection-required', async () => {
  reset();
  syncAnswer = null;
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'connection-required' });
});

test('an expired selection answers 409 and starts nothing', async () => {
  reset();
  selectionRaw = JSON.stringify({
    terms: [],
    groups: [],
    additions: ['d1'],
    exceptions: [],
    changedAt: at(-13 * HOUR),
  });
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.reason, 'selection-expired');
  assert.equal(typeof answer.body.expiredAt, 'string');
  assert.equal(statements.length, 0, 'An expired selection reads no device.');
  assert.equal(starts.length, 0);
});

test('a selection without any chosen device answers 422', async () => {
  reset();
  selectionRaw = JSON.stringify({
    terms: [],
    groups: [],
    additions: [],
    exceptions: [],
  });
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'nothing-selected' });
  assert.equal(starts.length, 0);
});

test('a selection of 50,001 devices answers 422 for both purposes', async () => {
  reset();
  selectionRows = Array.from({ length: 50_001 }, (_, index) => `d${index}`);
  for (const payload of [editRequest(), reportRequest()]) {
    const answer = await post('/api/devices/exports', payload);
    assert.equal(answer.status, 422, JSON.stringify(answer.body));
    assert.deepEqual(answer.body, { reason: 'selection-too-large' });
  }
  assert.equal(
    createStatement(),
    undefined,
    'The refused scope creates no job.',
  );
  assert.equal(starts.length, 0);
});

test('a selection of 50,000 devices creates the job at the limit', async () => {
  reset();
  selectionRows = Array.from({ length: 50_000 }, (_, index) => `d${index}`);
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.equal(JSON.parse(createStatement().values[9]).length, 50_000);
});

test('a selection that resolves to no device still creates the job', async () => {
  reset();
  selectionRows = [];
  createResult = {
    outcome: 'created',
    receipt: { jobId, displayId: 'EXP-003', status: 'accepted', rows: 0 },
    devices: [],
    batchSize: 1000,
    createdAt: at(),
    batchConcurrency: 2,
  };
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.equal(answer.body.rows, 0);
  assert.deepEqual(
    JSON.parse(createStatement().values[9]),
    [],
    'An empty scope writes the header row only.',
  );
  assert.equal(
    starts[0].input.targetCount,
    null,
    'An empty kept list names no target count.',
  );
  assert.deepEqual(starts[0].input.data, { devices: [], recorded: {} });
});

test('a kept device without an inventory row gets no recorded entry', async () => {
  reset();
  deviceRows.delete('d2');
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.deepEqual(starts[0].input.data, {
    devices: [{ d1: {} }, { d2: {} }],
    recorded: {
      d1: { orgUnitPath: '/Schools/A', serialNumber: 'SN-d1' },
    },
  });
});

test('an inventory move and serial change after confirmation keep the recorded values', async () => {
  reset();
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  deviceRows.set('d1', {
    device_id: 'd1',
    serial_number: 'SN-NEW',
    org_unit_path: '/Schools/New',
  });
  assert.deepEqual(starts[0].input.data.recorded.d1, {
    orgUnitPath: '/Schools/A',
    serialNumber: 'SN-d1',
  });
});

test('an invalid body answers 400 before any person check', async () => {
  reset();
  const answer = await post(
    '/api/devices/exports',
    editRequest({ purpose: 'report', columns: [] }),
  );
  assert.equal(answer.status, 400, JSON.stringify(answer.body));
  assert.equal(answer.body.reason, 'invalid-export');
  assert.deepEqual(checks, [], 'A bad body reaches no person check.');
  assert.equal(starts.length, 0);
});

test('a report that names one column twice answers 400', async () => {
  reset();
  const answer = await post(
    '/api/devices/exports',
    reportRequest({ columns: ['status', 'status'] }),
  );
  assert.equal(answer.status, 400, JSON.stringify(answer.body));
  assert.equal(answer.body.reason, 'invalid-export');
  assert.deepEqual(checks, [], 'A repeated column reaches no person check.');
  assert.equal(starts.length, 0);
});

test('a create function that refuses the person answers 403', async () => {
  reset();
  createResult = { outcome: 'forbidden' };
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(starts.length, 0, 'A refused job starts no flow.');
});

test('a connection that changed answers 409', async () => {
  reset();
  createResult = { outcome: 'connection-changed' };
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'connection-changed' });
  assert.equal(starts.length, 0);
});

test('a definite launch refusal answers 503 and removes the accepted job', async () => {
  reset();
  startFails = 'definite';
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 503, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'orchestration-unavailable' });
  assert.ok(createStatement(), 'The route created the row before the start.');
  const abandon = statements.find((statement) =>
    statement.text.includes('cc.abandon_job'),
  );
  assert.ok(abandon, 'A definite refusal removes the row (owner answer 3).');
  assert.equal(abandon.values[2], customer);
  assert.equal(
    abandon.values[3],
    createStatement().values[3],
    'The removal names the row that the create call wrote.',
  );
  assert.equal(starts.length, 0, 'The launch recorded no run.');
});

test('an uncertain launch answer keeps the accepted job row', async () => {
  reset();
  startFails = 'uncertain';
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 503, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'orchestration-unavailable' });
  assert.ok(createStatement(), 'The job row stands for the job page.');
  assert.equal(
    statements.some((statement) => statement.text.includes('cc.abandon_job')),
    false,
    'A start that may have run keeps its job.',
  );
  assert.equal(starts.length, 0, 'The launch recorded no run.');
});

test('a download streams the export file with the job name and size', async () => {
  reset();
  jobs.set('EXP-001', finishedJob());
  const answer = await get('/api/devices/exports/EXP-001/file');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(
    answer.headers.get('content-disposition'),
    'attachment; filename="devices-for-editing-EXP-001.csv"',
  );
  assert.equal(answer.headers.get('content-length'), String(bytes.length));
  assert.deepEqual(Buffer.from(answer.body), bytes);
  assert.equal(reads, 1, 'A ready file opens its store entry.');
  const read = executionStatement();
  assert.equal(read.values[2], customer);
  assert.equal(read.values[3], 'EXP-001');
  assert.equal(read.values[4], null, 'No query names the latest execution.');
});

test('a report download keeps the purpose name of its job config', async () => {
  reset();
  jobs.set(
    'EXP-001',
    finishedJob({ options: { purpose: 'report', format: 'csv' } }),
  );
  const answer = await get('/api/devices/exports/EXP-001/file');
  assert.equal(
    answer.headers.get('content-disposition'),
    'attachment; filename="device-report-EXP-001.csv"',
  );
});

test('the execution query reads an earlier execution of the job', async () => {
  reset();
  jobs.set(
    'EXP-001',
    finishedJob({
      executions: [
        { number: 1, executionId: earlierExecutionId, status: 'failed' },
        { number: 2, executionId, status: 'completed' },
      ],
    }),
  );
  const answer = await get('/api/devices/exports/EXP-001/file?execution=1');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(executionStatement().values[4], 1);
  assert.match(
    await (async () =>
      statements.find((one) => one.text.includes('cc.read_export_execution'))
        .values[3])(),
    /EXP-001/,
  );
});

test('another execution value answers invalid-export before any read', async () => {
  reset();
  jobs.set('EXP-001', finishedJob());
  for (const value of ['0', 'abc', '1.5', '-1']) {
    const answer = await get(
      `/api/devices/exports/EXP-001/file?execution=${value}`,
    );
    assert.equal(answer.status, 400, value);
    assert.equal(answer.body.reason, 'invalid-export');
  }
  assert.equal(
    statements.filter((one) => one.text.includes('cc.read_export_execution'))
      .length,
    0,
    'A refused query reads no execution.',
  );
});

test('a job without an execution answers export-not-ready', async () => {
  reset();
  jobs.set('EXP-001', finishedJob({ executions: [] }));
  const answer = await get('/api/devices/exports/EXP-001/file');
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'export-not-ready' });
  assert.equal(reads, 0);
});

test('a missing export file answers export-not-ready', async () => {
  reset();
  jobs.set('EXP-001', finishedJob());
  fileExists = false;
  const answer = await get('/api/devices/exports/EXP-001/file');
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'export-not-ready' });
  assert.equal(reads, 0);
});

test("another customer's file answers 404", async () => {
  reset();
  jobs.set('EXP-001', finishedJob({ customerId: otherCustomer }));
  const answer = await get('/api/devices/exports/EXP-001/file');
  assert.equal(answer.status, 404, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'job-not-found' });
  const statement = executionStatement();
  assert.ok(statement, 'The route looks the job up.');
  assert.equal(
    statement.values[2],
    customer,
    'The route binds the connected customer, never a customer of the request.',
  );
  assert.equal(statement.values[3], 'EXP-001');
});

test('a job that the person cannot see answers 404', async () => {
  reset();
  jobs.set('EXP-001', finishedJob({ visible: false }));
  const answer = await get('/api/devices/exports/EXP-001/file');
  assert.equal(answer.status, 404, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'job-not-found' });
});

test('a display ID of another job kind answers 404 without a query', async () => {
  reset();
  for (const displayId of ['UPD-001', 'IMP-001', 'EXP-1', 'exp-001']) {
    const answer = await get(`/api/devices/exports/${displayId}/file`);
    assert.equal(
      answer.status,
      404,
      `${displayId}: ${JSON.stringify(answer.body)}`,
    );
  }
  assert.equal(statements.length, 0, 'A malformed display ID reads no job.');
});

test('a person without devices:read answers 403 on the file route', async () => {
  reset({ actions: ['devices:bulk-actions', 'devices:export'] });
  jobs.set('EXP-001', finishedJob());
  const answer = await get('/api/devices/exports/EXP-001/file');
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(checks, [], 'The read refusal precedes every action check.');
  assert.equal(statements.length, 0);
});

test('an unavailable store answers 503 without a download header', async () => {
  reset();
  storeFails = true;
  jobs.set('EXP-001', finishedJob());
  const answer = await get('/api/devices/exports/EXP-001/file');
  assert.equal(answer.status, 503, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'storage-unavailable' });
  assert.equal(answer.headers.get('content-disposition'), null);
});

test('A1 the route checks the coverage of the three actions in order and no grant', async () => {
  // Preconditions: a person with coverage of all three actions and a current selection.
  reset();
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.deepEqual(
    checks,
    ['devices:read', 'devices:bulk-actions', 'devices:export'],
    'The route checks the three export actions in that order.',
  );
  // The fake holds no `authorize` method, so a route that fell back to the district grant check
  // throws here instead of answering.
  assert.equal(
    Object.hasOwn(auth, 'authorize'),
    false,
    'The route holds no district grant check.',
  );
  // A refusal of either later action answers 403 before any selection or create statement.
  for (const missing of ['devices:bulk-actions', 'devices:export']) {
    reset({
      actions: [
        'devices:read',
        'devices:bulk-actions',
        'devices:export',
      ].filter((action) => action !== missing),
    });
    const refused = await post('/api/devices/exports', editRequest());
    assert.equal(
      refused.status,
      403,
      `${missing}: ${JSON.stringify(refused.body)}`,
    );
    assert.equal(statements.length, 0, `${missing} reads no selection.`);
    assert.equal(starts.length, 0, `${missing} starts no flow.`);
  }
  // The file route checks the read action alone, so a person without the bulk action downloads.
  reset({ actions: ['devices:read'] });
  jobs.set('EXP-001', finishedJob());
  const download = await get('/api/devices/exports/EXP-001/file');
  assert.equal(download.status, 200, JSON.stringify(download.body));
  assert.deepEqual(
    checks,
    ['devices:read'],
    'The file route checks devices:read only.',
  );
});

test('A2 the selection reads under the caller scope and never widens', async () => {
  // Preconditions: one scoped member with the three actions, then FULL_ACCESS, and two selected rows.
  const scoped = {
    coverage: 'scoped',
    principalId: actor,
    actions: ['devices:read', 'devices:bulk-actions', 'devices:export'],
    revision: 4,
    coversDomain: false,
  };
  const sort = { field: 'serialNumber', direction: 'asc' };
  reset();
  readScopeAnswer = scoped;
  const scopedAnswer = await post('/api/devices/exports', editRequest());
  assert.equal(scopedAnswer.status, 201, JSON.stringify(scopedAnswer.body));
  const scopedSelection = selectionStatement();
  assert.ok(scopedSelection, 'A scoped export resolves its selection.');
  assert.match(
    scopedSelection.text,
    /cc\.access_scope_paths/,
    'The scoped selection holds the scope clause.',
  );
  assert.ok(
    scopedSelection.values.includes(actor),
    'The scoped clause binds the principal ID.',
  );
  assert.ok(
    scopedSelection.values.includes('devices:read'),
    'The scoped clause binds the read action.',
  );

  // With FULL_ACCESS the selection is the kit statement, with the same text and values.
  reset();
  const fullAnswer = await post('/api/devices/exports', editRequest());
  assert.equal(fullAnswer.status, 201, JSON.stringify(fullAnswer.body));
  const { state } = parseSelection(deviceDescriptor, selectionRaw);
  const expected = entitySelectionOrderedIdsSql(
    deviceDescriptor,
    FULL_ACCESS,
    customer,
    state,
    sort,
    50_001,
  );
  const fullSelection = selectionStatement();
  assert.equal(fullSelection.text, expected.text);
  assert.deepEqual(fullSelection.values, expected.values);
});

test('A3 a read scope of null answers 409 before any selection statement', async () => {
  // Preconditions: all three actions, a current selection, and a gated read without a row.
  reset();
  readScopeAnswer = null;
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'connection-required' });
  assert.equal(
    statements.length,
    0,
    'A null scope reads no selection and creates no job.',
  );
  assert.equal(starts.length, 0);
});

test('A3 a refused read scope answers its own error and writes nothing', async () => {
  reset();
  readScopeFails = new ForbiddenException({
    reason: 'permission-version',
    detail: 'permission-version',
  });
  const answer = await post('/api/devices/exports', editRequest());
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.reason, 'permission-version');
  assert.equal(statements.length, 0, 'A refused scope reads no selection.');
  assert.equal(starts.length, 0);
});

test('A4 the route answers the omitted count of the function receipt', async () => {
  // Preconditions: a function receipt that names a left-out count, then one without the key.
  reset();
  createResult = {
    outcome: 'created',
    receipt: {
      jobId,
      displayId: 'EXP-001',
      status: 'accepted',
      rows: 40,
      omittedCount: 12,
    },
    devices: ['d1'],
    batchSize: 1000,
    createdAt: at(),
    batchConcurrency: 2,
  };
  const counted = await post('/api/devices/exports', editRequest());
  assert.equal(counted.status, 201, JSON.stringify(counted.body));
  assert.equal(counted.body.rows, 40);
  assert.equal(
    counted.body.omittedCount,
    12,
    'The route answers the count of the receipt.',
  );

  reset();
  createResult = {
    outcome: 'created',
    receipt: { jobId, displayId: 'EXP-001', status: 'accepted', rows: 2 },
    devices: ['d1', 'd2'],
    batchSize: 1000,
    createdAt: at(),
    batchConcurrency: 2,
  };
  const legacy = await post('/api/devices/exports', editRequest());
  assert.equal(legacy.status, 201, JSON.stringify(legacy.body));
  assert.equal(
    legacy.body.omittedCount,
    0,
    'A receipt without the key answers 0 through the schema default.',
  );
});

test('the production file adapter sizes a stored export under the store root', async (t) => {
  const { exportFiles } = await import('./device-exports.ts');
  const location = await realpath(
    await mkdtemp(join(tmpdir(), 'device-export-store-')),
  );
  t.after(() => rm(location, { recursive: true, force: true }));
  const store = await createJobFileStore({ location });
  const path = exportPath(jobId, executionId);
  const descriptor = await store.write(path, bytes, 1024 * 1024);
  const files = exportFiles(location, () => createJobFileStore({ location }));
  assert.equal(
    await files.size(path),
    descriptor.sizeBytes,
    'The adapter stats the same root that the store writes.',
  );
  assert.equal(await files.exists(path), true);
  const chunks = [];
  for await (const chunk of await files.openRead(path)) chunks.push(chunk);
  assert.deepEqual(
    Buffer.concat(chunks),
    bytes,
    'The adapter opens the same bytes.',
  );
});

const scheduleBodyForTest = {
  frequency: 'daily',
  runTime: '09:00',
  timeZone: 'America/New_York',
  startDate: '2026-12-01',
};

const scheduleFixtureNow = Date.now();

const scheduleAnswerForTest = (displayId) => ({
  scheduleId: '77777777-7777-4777-8777-777777777777',
  displayId: 'SCH-001',
  frequency: 'daily',
  weekdays: null,
  weekInterval: null,
  monthEdge: null,
  monthWeekday: null,
  monthWeekdayPosition: null,
  runTime: '09:00',
  timeZone: 'America/New_York',
  startDate: '2026-12-01',
  endDate: null,
  enabled: true,
  pausedReason: null,
  lastSkip: null,
  createdAt: new Date(scheduleFixtureNow - 1000).toISOString(),
  changedAt: new Date(scheduleFixtureNow - 1000).toISOString(),
  nextRunAt: new Date(scheduleFixtureNow + HOUR).toISOString(),
  system: false,
  status: 'active',
  job: {
    displayId,
    action: 'export-devices',
    entityType: 'device',
    targetCount: 2,
  },
  createdBy: { id: actor, displayName: 'Test person' },
  changedBy: null,
  pausedBy: null,
  pausedAt: null,
  lastRun: null,
  canManage: false,
});

/** One direct service harness for a scheduled export without the HTTP fixture. */
async function exportHarness(options = {}) {
  const { DeviceExports, scheduledExportJobId } = await import(
    './device-exports.ts'
  );
  const order = [];
  const steps = [];
  const statements = [];
  const scheduleCalls = [];
  const writes = [];
  const discards = [];
  const reads = [];
  const configs = new Map();
  const createdRows = new Map();
  const driveCalls = [];
  let launches = 0;
  let cacheReads = 0;
  let failSchedule = options.createScheduleError;
  // Review R10: an in-process advisory lock queue models the transaction-scoped lock of
  // PostgreSQL, so the concurrent held-upload regression runs deterministically in this suite.
  const lockTails = new Map();
  const acquireLock = async (key) => {
    const waitFor = lockTails.get(key) ?? Promise.resolve();
    let releaseOwn;
    const own = new Promise((resolve) => {
      releaseOwn = resolve;
    });
    lockTails.set(
      key,
      waitFor.then(() => own),
    );
    await waitFor;
    return releaseOwn;
  };
  const selected = options.selection ?? ['d1', 'd2'];
  const matches = options.matches ?? selected;
  const inventoryRow = (deviceId) =>
    options.inventoryRow?.(deviceId) ?? {
      device_id: deviceId,
      serial_number: `SN-${deviceId}`,
      org_unit_path: '/Schools/A',
    };
  const create = options.create ?? {
    outcome: 'created',
    receipt: {
      jobId: '44444444-4444-4444-8444-444444444444',
      displayId: 'EXP-001',
      status: 'accepted',
      rows: selected.length,
      omittedCount: 0,
    },
    devices: selected,
    batchSize: 1000,
    createdAt: at(),
    batchConcurrency: 2,
  };
  const stored = options.stored ?? null;
  const scheduleId = '77777777-7777-4777-8777-777777777777';
  const uploadedFlow = {
    id: `schedule-${scheduleId}`,
    document: { id: `schedule-${scheduleId}` },
    jobId: create.receipt.jobId,
    customerId: customer,
  };
  const query = async (text, values = [], transaction) => {
    statements.push({ text, values });
    if (text.includes('pg_advisory_xact_lock')) {
      order.push('sql:lock');
      const release = await acquireLock(values[0]);
      transaction?.releases.push(release);
      return { rows: [] };
    }
    if (text.includes('job_id = ANY')) {
      order.push('sql:committed');
      const ids = values[0];
      const rows = [];
      for (const id of ids) {
        if (createdRows.has(id)) rows.push({ job_id: id });
      }
      const matched =
        stored && (stored.jobId ? ids.includes(stored.jobId) : true)
          ? (stored.jobId ?? ids[options.storedAttempt ?? 0])
          : undefined;
      if (matched && !rows.some((row) => row.job_id === matched))
        rows.push({ job_id: matched });
      return { rows };
    }
    if (text.includes('FROM cc.jobs')) {
      order.push('sql:storedExport');
      const row = createdRows.get(values[0]) ?? stored;
      return {
        rows: row ? [{ display_id: row.displayId, rows: row.rows }] : [],
      };
    }
    if (text.includes('cc.create_export_job')) {
      order.push('sql:createExport');
      if (options.createError) throw options.createError;
      const base = options.createFor
        ? options.createFor(selected.slice(), values[3])
        : create;
      const result =
        base?.outcome === 'created'
          ? {
              ...base,
              recorded: Object.fromEntries(
                (Array.isArray(base.devices) ? base.devices : []).flatMap(
                  (deviceId) => {
                    const row = inventoryRow(deviceId);
                    return row === null || row === undefined
                      ? []
                      : [
                          [
                            deviceId,
                            {
                              orgUnitPath:
                                typeof row['org_unit_path'] === 'string'
                                  ? row['org_unit_path']
                                  : null,
                              serialNumber:
                                typeof row['serial_number'] === 'string'
                                  ? row['serial_number']
                                  : null,
                            },
                          ],
                        ];
                  },
                ),
              ),
            }
          : base;
      if (options.rememberCreated && transaction)
        transaction.pendingCreated = {
          jobId: values[3],
          row: {
            displayId: result.receipt.displayId,
            rows: result.receipt.rows,
          },
        };
      return { rows: [{ result }] };
    }
    if (text.includes('SET LOCAL idle_in_transaction_session_timeout = 0')) {
      order.push('sql:setLocal');
      return { rows: [{ result: null }] };
    }
    order.push('sql:selection');
    return {
      rows: matches.map((device) => ({ device_id: device })),
    };
  };
  const database = {
    connection: { query: (text, values = []) => query(text, values) },
    async transaction(run) {
      steps.push('begin');
      order.push('begin');
      const transaction = { pendingCreated: null, releases: [] };
      const client = {
        query: (text, values = []) => query(text, values, transaction),
      };
      try {
        const value = await run(client);
        if (options.commitError) {
          const error = options.commitError;
          options.commitError = null;
          order.push('commit-failed');
          throw error;
        }
        if (transaction.pendingCreated) {
          createdRows.set(
            transaction.pendingCreated.jobId,
            transaction.pendingCreated.row,
          );
          transaction.pendingCreated = null;
        }
        steps.push('commit');
        order.push('commit');
        return value;
      } catch (error) {
        transaction.pendingCreated = null;
        steps.push('rollback');
        order.push('rollback');
        throw error;
      } finally {
        for (const release of transaction.releases) release();
      }
    },
  };
  const cache = {
    async get() {
      cacheReads += 1;
      if (options.cacheFails) throw new Error('cache down');
      const changedAt =
        typeof options.changedAt === 'function'
          ? options.changedAt()
          : (options.changedAt ?? at());
      return (
        options.selectionRaw ??
        JSON.stringify({
          terms: [],
          groups: [],
          additions: selected,
          exceptions: [],
          changedAt,
        })
      );
    },
  };
  const deps = options.scheduleDeps ?? {
    schedules: {
      async createOnClient(client, request) {
        scheduleCalls.push({ client, request });
        order.push('createOnClient');
        if (options.createScheduleErrorBefore)
          throw options.createScheduleError;
        await request.afterInsert?.();
        await options.afterJobConfig?.();
        if (failSchedule) {
          const error = failSchedule;
          failSchedule = undefined;
          throw error;
        }
        return { scheduleId, uploadedFlow };
      },
      async discardUploaded(flow) {
        if (flow === undefined) return;
        discards.push(flow);
        order.push('discardUploaded');
      },
      translate(error) {
        if (typeof error?.getStatus === 'function') throw error;
        const { ServiceUnavailableException } = require('@nestjs/common');
        throw new ServiceUnavailableException({
          error: 'schedule-store-unavailable',
        });
      },
    },
    jobStart: {
      async writeConfig(creation, input) {
        const config = {
          type: input.type,
          createdBy: input.session.identity.id,
          createdOn: creation.createdAt,
          options: input.options,
          data: input.data,
          jobId: creation.jobId,
          customerId: input.customerId,
          batchSize: creation.batchSize,
          correlationId: input.correlationId,
        };
        configs.set(creation.jobId, config);
        writes.push({ creation, input, config });
        order.push('writeConfig');
      },
    },
  };
  const read = {
    async readByJob(sessionArg, customerId, displayId) {
      reads.push({ session: sessionArg, customerId, displayId });
      return options.readAnswer
        ? options.readAnswer(displayId)
        : scheduleAnswerForTest(displayId);
    },
  };
  const files = {
    async readJson(path) {
      const id = path.split('/')[0];
      if (configs.has(id)) return configs.get(id);
      if (stored)
        return { options: { omittedCount: stored.omittedCount ?? 0 } };
      throw new Error('No file read here.');
    },
    async exists(path) {
      const id = path.split('/')[0];
      if (options.orphanConfigIds?.includes(id)) return true;
      return configs.has(id);
    },
    async size() {
      return 0;
    },
    async openRead() {
      throw new Error('No file read here.');
    },
  };
  const launch = {
    async writeConfig(creation, input) {
      writes.push({ creation, input });
      order.push('launch.writeConfig');
    },
    async launch() {
      launches += 1;
      order.push('launch.launch');
    },
  };
  const drive = {
    async sheetExportSubject() {
      driveCalls.push('sheetExportSubject');
      if (options.driveError) throw options.driveError;
      return 'person@example.org';
    },
  };
  const service = new DeviceExports(database, cache, files, launch, drive, {
    schedule: deps,
    reads: read,
  });
  return {
    service,
    order,
    steps,
    statements,
    scheduleCalls,
    writes,
    discards,
    reads,
    configs,
    files,
    driveCalls,
    launches: () => launches,
    cacheReads: () => cacheReads,
    scheduledExportJobId,
  };
}

test('a scheduled export creates one job with its schedule in one transaction, answers the schedule, and starts no execution', async () => {
  const harness = await exportHarness();
  const input = { ...editRequest(), schedule: scheduleBodyForTest };
  const result = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '88888888-8888-4888-8888-888888888888',
  );
  assert.equal(result.existing, false);
  assert.deepEqual(result.receipt, {
    jobId: '44444444-4444-4444-8444-444444444444',
    displayId: 'EXP-001',
    status: 'accepted',
    rows: 2,
    omittedCount: 0,
    schedule: scheduleAnswerForTest('EXP-001'),
  });
  assert.equal(harness.launches(), 0);
  assert.deepEqual(harness.steps, ['begin', 'commit']);
  assert.equal(harness.scheduleCalls.length, 1);
  assert.equal(harness.scheduleCalls[0].request.session.identity.id, actor);
  assert.equal(harness.scheduleCalls[0].request.customerId, customer);
  assert.equal(harness.scheduleCalls[0].request.displayId, 'EXP-001');
  assert.equal(harness.scheduleCalls[0].request.rule.frequency, 'daily');
  assert.equal(
    harness.scheduleCalls[0].request.rule.timeZone,
    'America/New_York',
  );
  assert.deepEqual(harness.writes.length, 1);
  assert.equal(
    harness.writes[0].creation.jobId,
    '44444444-4444-4444-8444-444444444444',
  );
  assert.equal(harness.writes[0].creation.displayId, 'EXP-001');
  assert.deepEqual(harness.writes[0].input.data, {
    devices: [{ d1: {} }, { d2: {} }],
    recorded: {
      d1: { orgUnitPath: '/Schools/A', serialNumber: 'SN-d1' },
      d2: { orgUnitPath: '/Schools/A', serialNumber: 'SN-d2' },
    },
  });
  assert.equal(harness.reads.length, 1);
  assert.equal(harness.reads[0].displayId, 'EXP-001');
  assert.equal(harness.discards.length, 0);
  assert.deepEqual(harness.order, [
    'sql:committed',
    'sql:selection',
    'begin',
    'sql:lock',
    'sql:committed',
    'sql:createExport',
    'sql:setLocal',
    'createOnClient',
    'writeConfig',
    'commit',
  ]);
  const create = harness.statements.find((entry) =>
    entry.text.includes('cc.create_export_job'),
  );
  assert.equal(
    create.values[0],
    actor,
    'The requester is the confirming person.',
  );
  assert.equal(create.values[2], customer);
  assert.equal(
    harness.statements.some((entry) => entry.text.includes('job_executions')),
    false,
  );
});

test('a repeated scheduled export answers the stored job and schedule, creates no schedule, and starts no execution', async () => {
  const changedAt = at(-5000);
  const harness = await exportHarness({
    changedAt,
    stored: { displayId: 'EXP-007', rows: 2, omittedCount: 0 },
  });
  const input = { ...editRequest(), schedule: scheduleBodyForTest };
  const expectedJobId = harness.scheduledExportJobId(actor, customer, input);
  const result = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '88888888-8888-4888-8888-888888888888',
  );
  assert.equal(result.existing, true);
  assert.deepEqual(result.receipt, {
    jobId: expectedJobId,
    displayId: 'EXP-007',
    status: 'accepted',
    rows: 2,
    omittedCount: 0,
    schedule: scheduleAnswerForTest('EXP-007'),
  });
  assert.equal(harness.scheduleCalls.length, 0);
  assert.equal(harness.writes.length, 0);
  assert.equal(harness.launches(), 0);
  assert.deepEqual(harness.steps, []);
  assert.deepEqual(harness.order, ['sql:committed', 'sql:storedExport']);
  assert.equal(harness.cacheReads(), 0);
  assert.equal(harness.reads.length, 1);
  const stored = harness.statements.find((entry) =>
    entry.text.includes('WHERE job_id=$1::uuid'),
  );
  assert.equal(stored.values[0], expectedJobId);
  assert.equal(
    harness.scheduledExportJobId(actor, customer, {
      ...editRequest(),
      schedule: { ...scheduleBodyForTest, runTime: '10:00' },
    }),
    expectedJobId,
    'The schedule body is outside the repeat identity.',
  );
  assert.notEqual(
    harness.scheduledExportJobId(
      actor,
      customer,
      editRequest({ format: 'sheet' }),
    ),
    expectedJobId,
  );
});

test('a Kestra fault during a scheduled export rolls back its job and schedule without a launch', async () => {
  const { ServiceUnavailableException } = require('@nestjs/common');
  const harness = await exportHarness({
    createScheduleError: new ServiceUnavailableException({
      error: 'orchestration-unavailable',
    }),
  });
  const input = { ...editRequest(), schedule: scheduleBodyForTest };
  await assert.rejects(
    harness.service.request(
      session,
      connected,
      FULL_ACCESS,
      input,
      '88888888-8888-4888-8888-888888888888',
    ),
    (error) => {
      assert.equal(error.getStatus(), 503);
      assert.deepEqual(error.getResponse(), {
        error: 'orchestration-unavailable',
      });
      return true;
    },
  );
  assert.deepEqual(harness.steps, ['begin', 'rollback']);
  assert.equal(harness.launches(), 0);
  assert.equal(harness.discards.length, 0);
  assert.equal(harness.writes.length, 1);
  assert.equal(harness.reads.length, 0);
});

test('a commit fault after a scheduled export upload discards the schedule flow once and answers 503', async () => {
  const harness = await exportHarness({
    commitError: new Error('commit failed'),
  });
  const input = { ...editRequest(), schedule: scheduleBodyForTest };
  await assert.rejects(
    harness.service.request(
      session,
      connected,
      FULL_ACCESS,
      input,
      '88888888-8888-4888-8888-888888888888',
    ),
    (error) => {
      assert.equal(error.getStatus(), 503);
      assert.deepEqual(error.getResponse(), {
        error: 'schedule-store-unavailable',
      });
      return true;
    },
  );
  assert.deepEqual(harness.steps, ['begin', 'rollback']);
  assert.equal(harness.discards.length, 1);
  assert.equal(
    harness.discards[0].id,
    'schedule-77777777-7777-4777-8777-777777777777',
  );
  assert.equal(harness.launches(), 0);
  assert.equal(harness.reads.length, 0);
});

test('a null export schedule is refused with 400 before any SQL call', async () => {
  const harness = await exportHarness();
  await assert.rejects(
    harness.service.request(
      session,
      connected,
      FULL_ACCESS,
      { ...editRequest(), schedule: null },
      '88888888-8888-4888-8888-888888888888',
    ),
    (error) => {
      assert.equal(error.getStatus(), 400);
      assert.deepEqual(error.getResponse(), { error: 'invalid-schedule' });
      return true;
    },
  );
  assert.deepEqual(harness.statements, []);
  assert.deepEqual(harness.steps, []);
  assert.equal(harness.scheduleCalls.length, 0);
  assert.equal(harness.writes.length, 0);
  assert.equal(harness.reads.length, 0);
});

test('a run-now export keeps its path, answers no schedule key, and launches once', async () => {
  const harness = await exportHarness();
  const result = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    editRequest(),
    '88888888-8888-4888-8888-888888888888',
  );
  assert.equal(result.existing, false);
  assert.deepEqual(result.receipt, {
    jobId: '44444444-4444-4444-8444-444444444444',
    displayId: 'EXP-001',
    status: 'accepted',
    rows: 2,
    omittedCount: 0,
  });
  assert.equal(Object.hasOwn(result.receipt, 'schedule'), false);
  assert.equal(harness.launches(), 1);
  assert.equal(harness.scheduleCalls.length, 0);
  assert.equal(harness.discards.length, 0);
  // Review R10: a fresh run-now export serializes its confirmation identity and rechecks
  // committed candidates before it creates its row, then commits the row before the launch.
  assert.deepEqual(harness.steps, ['begin', 'commit']);
  assert.deepEqual(harness.order, [
    'sql:committed',
    'sql:selection',
    'begin',
    'sql:lock',
    'sql:committed',
    'sql:createExport',
    'commit',
    'launch.launch',
  ]);
  assert.equal(
    harness.statements.some((entry) => entry.text.includes('SET LOCAL')),
    false,
  );
  assert.equal(harness.reads.length, 0);
});

const createdExportResult = (devices, id, overrides = {}) => {
  const kept = overrides.devices ?? devices;
  return {
    outcome: 'created',
    receipt: {
      jobId: id,
      displayId: 'EXP-001',
      status: 'accepted',
      rows: kept.length,
      omittedCount: 0,
      ...overrides.receipt,
    },
    devices: kept,
    batchSize: 1000,
    createdAt: at(),
    batchConcurrency: 2,
  };
};

test('a repeated scheduled export after the selection changes answers the stored job and schedule', async () => {
  const selection = ['d1', 'd2'];
  let changedAt = at();
  const input = { ...editRequest(), schedule: scheduleBodyForTest };
  const harness = await exportHarness({
    selection,
    rememberCreated: true,
    changedAt: () => changedAt,
    createFor: (devices, id) => createdExportResult(devices, id),
  });
  const first = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '88888888-8888-4888-8888-888888888888',
  );
  assert.equal(first.existing, false);
  assert.equal(harness.scheduleCalls.length, 1);
  selection.splice(0, selection.length, 'd3', 'd4');
  changedAt = at(1000);
  const replay = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '99999999-9999-4999-8999-999999999999',
  );
  assert.equal(replay.existing, true);
  assert.equal(replay.receipt.jobId, first.receipt.jobId);
  assert.equal(replay.receipt.rows, 2);
  assert.equal(replay.receipt.omittedCount, 0);
  assert.deepEqual(replay.receipt.schedule, first.receipt.schedule);
  assert.equal(
    harness.scheduleCalls.length,
    1,
    'A changed selection creates no second schedule.',
  );
  assert.equal(
    harness.statements.filter((entry) =>
      entry.text.includes('FROM cc.device_sync_state'),
    ).length,
    1,
    'Replay reads no selection.',
  );
  assert.equal(harness.cacheReads(), 1);
  assert.equal(
    harness.statements.filter((entry) =>
      entry.text.includes('cc.create_export_job'),
    ).length,
    1,
  );
  assert.equal(
    harness.order.filter((name) => name === 'createOnClient').length,
    1,
  );
  assert.equal(harness.writes.length, 1);
});

test('a repeated scheduled export keeps the original receipt counts when matching inventory shrinks', async () => {
  const selection = ['d1', 'd2'];
  const matches = ['d1', 'd2'];
  const input = { ...editRequest(), schedule: scheduleBodyForTest };
  const harness = await exportHarness({
    selection,
    matches,
    rememberCreated: true,
    changedAt: at(),
    createFor: (devices, id) =>
      createdExportResult(devices, id, {
        devices: ['d2'],
        receipt: { omittedCount: 1 },
      }),
  });
  const first = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '88888888-8888-4888-8888-888888888888',
  );
  assert.equal(first.receipt.rows, 1);
  assert.equal(first.receipt.omittedCount, 1);
  assert.equal(
    harness.writes[0].input.options.omittedCount,
    1,
    'The jobConfig retains the omitted count of the receipt.',
  );
  matches.splice(0, matches.length, 'd2');
  const replay = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '99999999-9999-4999-8999-999999999999',
  );
  assert.equal(replay.existing, true);
  assert.equal(replay.receipt.jobId, first.receipt.jobId);
  assert.equal(replay.receipt.rows, 1);
  assert.equal(
    replay.receipt.omittedCount,
    1,
    'Replay reports the omitted count of the first receipt.',
  );
  assert.deepEqual(replay.receipt.schedule, first.receipt.schedule);
  assert.equal(
    harness.statements.filter((entry) =>
      entry.text.includes('FROM cc.device_sync_state'),
    ).length,
    1,
  );
  assert.equal(harness.cacheReads(), 1);
});

test('a repeated scheduled export recovers its committed receipt before the selection size refusal', async () => {
  const selection = ['d1'];
  const matches = ['d1'];
  const input = { ...reportRequest(), schedule: scheduleBodyForTest };
  const harness = await exportHarness({
    selection,
    matches,
    rememberCreated: true,
    changedAt: at(),
    createFor: (devices, id) => createdExportResult(devices, id),
  });
  const first = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '88888888-8888-4888-8888-888888888888',
  );
  assert.equal(first.receipt.rows, 1);
  matches.length = 0;
  for (let i = 0; i < 50_001; i += 1) matches.push(`d${i + 1}`);
  const replay = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '99999999-9999-4999-8999-999999999999',
  );
  assert.equal(replay.existing, true);
  assert.equal(replay.receipt.jobId, first.receipt.jobId);
  assert.deepEqual(replay.receipt.schedule, first.receipt.schedule);
  assert.equal(
    harness.statements.filter((entry) =>
      entry.text.includes('FROM cc.device_sync_state'),
    ).length,
    1,
    'Replay refuses no committed receipt through the size gate.',
  );
  assert.equal(harness.cacheReads(), 1);
});

test('a repeated scheduled Sheet export recovers its committed receipt before the next exchange', async () => {
  const selection = ['d1'];
  const input = {
    ...editRequest({ format: 'sheet' }),
    schedule: scheduleBodyForTest,
  };
  const options = {
    selection,
    rememberCreated: true,
    changedAt: at(),
    createFor: (devices, id) => createdExportResult(devices, id),
  };
  const harness = await exportHarness(options);
  const first = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '88888888-8888-4888-8888-888888888888',
  );
  assert.equal(first.existing, false);
  assert.equal(harness.driveCalls.length, 1);
  options.driveError = new ConflictException({ reason: 'drive-unavailable' });
  const replay = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '99999999-9999-4999-8999-999999999999',
  );
  assert.equal(replay.existing, true);
  assert.equal(replay.receipt.jobId, first.receipt.jobId);
  assert.deepEqual(replay.receipt.schedule, first.receipt.schedule);
  assert.equal(
    harness.driveCalls.length,
    1,
    'Replay skips the Sheet exchange.',
  );
  assert.equal(
    harness.statements.filter((entry) =>
      entry.text.includes('FROM cc.device_sync_state'),
    ).length,
    1,
  );
  assert.equal(harness.cacheReads(), 1);
});

test('a scheduled export retry after a rollback uses a new job ID, writes its matching target and metadata, and keeps the orphan jobConfig', async () => {
  const selection = ['d1', 'd2'];
  const changedAt = at();
  const { ServiceUnavailableException } = require('@nestjs/common');
  const created = [];
  const harness = await exportHarness({
    selection,
    changedAt,
    createScheduleError: new ServiceUnavailableException({
      error: 'orchestration-unavailable',
    }),
    createFor: (devices, id) => {
      const result = createdExportResult(devices, id);
      created.push(result);
      return result;
    },
  });
  const input = { ...editRequest(), schedule: scheduleBodyForTest };
  await assert.rejects(
    harness.service.request(
      session,
      connected,
      FULL_ACCESS,
      input,
      '88888888-8888-4888-8888-888888888888',
    ),
    (error) => {
      assert.equal(error.getStatus(), 503);
      assert.deepEqual(error.getResponse(), {
        error: 'orchestration-unavailable',
      });
      return true;
    },
  );
  assert.deepEqual(harness.steps, ['begin', 'rollback']);
  const firstCreate = harness.statements.find((entry) =>
    entry.text.includes('cc.create_export_job'),
  );
  const rolledBackId = firstCreate.values[3];
  const orphan = harness.configs.get(rolledBackId);
  assert.ok(orphan);
  assert.deepEqual(orphan.data, {
    devices: [{ d1: {} }, { d2: {} }],
    recorded: {
      d1: { orgUnitPath: '/Schools/A', serialNumber: 'SN-d1' },
      d2: { orgUnitPath: '/Schools/A', serialNumber: 'SN-d2' },
    },
  });
  selection.splice(0, selection.length, 'd3');
  const second = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '99999999-9999-4999-8999-999999999999',
  );
  assert.equal(second.existing, false);
  assert.deepEqual(harness.steps, ['begin', 'rollback', 'begin', 'commit']);
  const secondCreate = harness.statements.filter((entry) =>
    entry.text.includes('cc.create_export_job'),
  )[1];
  const committedId = secondCreate.values[3];
  assert.notEqual(
    committedId,
    rolledBackId,
    'The retry creates a new job ID after the rollback.',
  );
  assert.equal(second.receipt.jobId, committedId);
  assert.equal(
    await harness.files.exists(`${rolledBackId}/jobConfig.json`),
    true,
    'The former file stays as an orphan.',
  );
  assert.equal(harness.configs.get(rolledBackId), orphan);
  const config = harness.configs.get(committedId);
  assert.ok(config);
  assert.equal(config.jobId, committedId);
  assert.equal(config.customerId, customer);
  assert.equal(config.createdBy, actor);
  assert.equal(config.type, 'deviceExport');
  assert.equal(config.options.purpose, 'edit');
  assert.equal(config.correlationId, secondCreate.values[10]);
  assert.notEqual(config.correlationId, orphan.correlationId);
  assert.equal(config.createdOn, created.at(-1).createdAt);
  assert.equal(config.batchSize, 1000);
  assert.deepEqual(config.data, {
    devices: [{ d3: {} }],
    recorded: {
      d3: { orgUnitPath: '/Schools/A', serialNumber: 'SN-d3' },
    },
  });
  assert.deepEqual(orphan.data.devices, [{ d1: {} }, { d2: {} }]);
  assert.equal(harness.scheduleCalls.length, 2);
});

test('an export replay after a rollback recovery finds the committed later-attempt job before the selection size refusal', async () => {
  const { ServiceUnavailableException } = require('@nestjs/common');
  const selection = ['d1'];
  const matches = ['d1'];
  const input = { ...reportRequest(), schedule: scheduleBodyForTest };
  const harness = await exportHarness({
    selection,
    matches,
    rememberCreated: true,
    changedAt: at(),
    createScheduleError: new ServiceUnavailableException({
      error: 'orchestration-unavailable',
    }),
    createFor: (devices, id) => createdExportResult(devices, id),
  });
  await assert.rejects(
    harness.service.request(
      session,
      connected,
      FULL_ACCESS,
      input,
      '88888888-8888-4888-8888-888888888888',
    ),
    (error) => {
      assert.equal(error.getStatus(), 503);
      return true;
    },
  );
  const second = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '99999999-9999-4999-8999-999999999999',
  );
  assert.equal(second.existing, false);
  const baseJobId = harness.scheduledExportJobId(actor, customer, input);
  assert.notEqual(second.receipt.jobId, baseJobId);
  matches.length = 0;
  for (let i = 0; i < 50_001; i += 1) matches.push(`d${i + 1}`);
  const replay = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '77777777-7777-4777-8777-777777777777',
  );
  assert.equal(replay.existing, true);
  assert.equal(replay.receipt.jobId, second.receipt.jobId);
  assert.equal(replay.receipt.rows, second.receipt.rows);
  assert.deepEqual(replay.receipt.schedule, second.receipt.schedule);
  assert.equal(
    harness.statements.filter((entry) =>
      entry.text.includes('FROM cc.device_sync_state'),
    ).length,
    2,
    'The replay performs no selection query after the committed recovery.',
  );
  assert.equal(harness.cacheReads(), 2);
  assert.equal(
    harness.statements.filter((entry) =>
      entry.text.includes('cc.create_export_job'),
    ).length,
    2,
  );
  assert.equal(harness.scheduleCalls.length, 2);
  assert.equal(harness.launches(), 0);
});

test('an export replay after a rollback recovery finds the committed later-attempt Sheet job before the next exchange', async () => {
  const {
    ConflictException,
    ServiceUnavailableException,
  } = require('@nestjs/common');
  const selection = ['d1'];
  const input = {
    ...editRequest({ format: 'sheet' }),
    schedule: scheduleBodyForTest,
  };
  const options = {
    selection,
    rememberCreated: true,
    changedAt: at(),
    createScheduleError: new ServiceUnavailableException({
      error: 'orchestration-unavailable',
    }),
    createFor: (devices, id) => createdExportResult(devices, id),
  };
  const harness = await exportHarness(options);
  await assert.rejects(
    harness.service.request(
      session,
      connected,
      FULL_ACCESS,
      input,
      '88888888-8888-4888-8888-888888888888',
    ),
    (error) => {
      assert.equal(error.getStatus(), 503);
      return true;
    },
  );
  const second = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '99999999-9999-4999-8999-999999999999',
  );
  assert.equal(second.existing, false);
  assert.equal(harness.driveCalls.length, 2);
  options.driveError = new ConflictException({ reason: 'drive-unavailable' });
  const replay = await harness.service.request(
    session,
    connected,
    FULL_ACCESS,
    input,
    '77777777-7777-4777-8777-777777777777',
  );
  assert.equal(replay.existing, true);
  assert.equal(replay.receipt.jobId, second.receipt.jobId);
  assert.deepEqual(replay.receipt.schedule, second.receipt.schedule);
  assert.equal(
    harness.driveCalls.length,
    2,
    'The replay skips the Sheet exchange and recovers the committed receipt.',
  );
  assert.equal(
    harness.statements.filter((entry) =>
      entry.text.includes('FROM cc.device_sync_state'),
    ).length,
    2,
  );
  assert.equal(harness.cacheReads(), 2);
  assert.equal(harness.scheduleCalls.length, 2);
  assert.equal(harness.launches(), 0);
});

for (const purpose of ['edit', 'report']) {
  test(`a keyless replay of a scheduled ${purpose} export answers the stored job and schedule without a run-now launch`, async () => {
    const baseInput = purpose === 'edit' ? editRequest() : reportRequest();
    const input = { ...baseInput, schedule: scheduleBodyForTest };
    const harness = await exportHarness({
      selection: ['d1', 'd2'],
      rememberCreated: true,
      changedAt: at(),
      createFor: (devices, id) => createdExportResult(devices, id),
    });
    const first = await harness.service.request(
      session,
      connected,
      FULL_ACCESS,
      input,
      '88888888-8888-4888-8888-888888888888',
    );
    assert.equal(first.existing, false);
    const { schedule: _omitted, ...keyless } = input;
    const replay = await harness.service.request(
      session,
      connected,
      FULL_ACCESS,
      keyless,
      '99999999-9999-4999-8999-999999999999',
    );
    assert.equal(replay.existing, true);
    assert.equal(replay.receipt.jobId, first.receipt.jobId);
    assert.equal(replay.receipt.displayId, first.receipt.displayId);
    assert.deepEqual(replay.receipt.schedule, first.receipt.schedule);
    assert.equal(harness.launches(), 0);
    assert.equal(harness.scheduleCalls.length, 1);
    assert.equal(harness.writes.length, 1);
    assert.equal(
      harness.statements.filter((entry) =>
        entry.text.includes('FROM cc.device_sync_state'),
      ).length,
      1,
      'The keyless replay reads no selection.',
    );
    assert.equal(harness.cacheReads(), 1);
    assert.equal(
      harness.statements.filter((entry) =>
        entry.text.includes('cc.create_export_job'),
      ).length,
      1,
    );
  });
}

const waitForCondition = async (condition, message, attempts = 500) => {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.ok(condition(), message);
};

for (const purpose of ['edit', 'report']) {
  test(`a keyless ${purpose} export repeat during a held scheduled upload waits for the identity lock and answers the stored job and schedule without a launch`, async () => {
    let releaseSchedule;
    const scheduleGate = new Promise((resolve) => {
      releaseSchedule = resolve;
    });
    let enterSchedule;
    const scheduleEntered = new Promise((resolve) => {
      enterSchedule = resolve;
    });
    let held = false;
    const baseInput = purpose === 'edit' ? editRequest() : reportRequest();
    const input = { ...baseInput, schedule: scheduleBodyForTest };
    const harness = await exportHarness({
      selection: ['d1', 'd2'],
      rememberCreated: true,
      changedAt: at(),
      createFor: (devices, id) => createdExportResult(devices, id),
      afterJobConfig: async () => {
        if (held) return;
        held = true;
        enterSchedule();
        await scheduleGate;
      },
    });
    const baseJobId = harness.scheduledExportJobId(actor, customer, input);
    let first;
    let second;
    let firstPromise;
    let secondPromise;
    try {
      firstPromise = harness.service
        .request(
          session,
          connected,
          FULL_ACCESS,
          input,
          '88888888-8888-4888-8888-888888888888',
        )
        .then((answer) => {
          first = answer;
          return answer;
        });
      await scheduleEntered;
      const { schedule: _omitted, ...keyless } = input;
      secondPromise = harness.service
        .request(
          session,
          connected,
          FULL_ACCESS,
          keyless,
          '99999999-9999-4999-8999-999999999999',
        )
        .then((answer) => {
          second = answer;
          return answer;
        });
      await waitForCondition(
        () => harness.order.filter((name) => name === 'sql:lock').length === 2,
        'The keyless repeat reaches the confirmation identity lock.',
      );
      assert.equal(
        harness.statements.filter((entry) =>
          entry.text.includes('cc.create_export_job'),
        ).length,
        1,
        'The waiting keyless repeat creates no job while the first transaction is held.',
      );
      assert.equal(harness.launches(), 0);
      assert.equal(harness.writes.length, 1);
      assert.equal(harness.scheduleCalls.length, 1);
      assert.equal(harness.discards.length, 0);
      releaseSchedule();
      await Promise.all([firstPromise, secondPromise]);
      assert.ok(first, 'The first scheduled confirmation answered.');
      assert.ok(second, 'The keyless repeat answered.');
      assert.equal(first.existing, false);
      assert.equal(second.existing, true);
      assert.equal(first.receipt.jobId, baseJobId);
      assert.equal(second.receipt.jobId, first.receipt.jobId);
      assert.equal(second.receipt.displayId, first.receipt.displayId);
      assert.deepEqual(second.receipt.schedule, first.receipt.schedule);
      assert.equal(harness.launches(), 0, 'The replay launches no execution.');
      assert.equal(harness.scheduleCalls.length, 1);
      assert.equal(harness.writes.length, 1);
      assert.equal(
        harness.statements.filter((entry) =>
          entry.text.includes('cc.create_export_job'),
        ).length,
        1,
        'The pair creates one export job.',
      );
      assert.equal(
        harness.statements.filter((entry) =>
          entry.text.includes('SET LOCAL idle_in_transaction_session_timeout'),
        ).length,
        1,
        'Only the scheduled transaction writes the schedule and jobConfig.',
      );
      assert.deepEqual(harness.steps, ['begin', 'begin', 'commit', 'commit']);
    } finally {
      releaseSchedule();
      await Promise.allSettled([firstPromise, secondPromise]);
    }
  });
}
