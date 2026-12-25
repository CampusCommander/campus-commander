import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';
import esbuild from 'esbuild';
import {
  DEVICE_EDIT_TEMPLATE_HEADERS,
  createCsvWriter,
  deviceEditEscapeCell,
  deviceImportUnitRejectionText,
} from '@campus/application-contracts';
import {
  batchPath,
  batchResultsPath,
  createJobFileStore,
  jobConfigPath,
  resultsPath,
  stepIndexPath,
  uploadPath,
} from '@campus/job-files';
import { JOB_WORKFLOWS } from '../jobs/job-workflows.ts';
import { OrchestrationStartError } from '../orchestration/orchestration-start-error.ts';
import {
  quotedFormulas,
  readFile as readCsvFile,
  runningCells,
  splitFormulas,
} from '../../../../libs/application-contracts/src/lib/spreadsheet.fixture.mjs';

/**
 * The import routes and their job files (slice 9b, design sections 4, 6, 7, and 8). The suite runs
 * the real controller, the real import service, the real `JobStart`, the real `AuthGuard`, and the
 * real exception filter against a real job file store in a temporary directory and a fake
 * database and orchestration start.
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
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
  Module,
} = require('@nestjs/common');
const { Test } = require('@nestjs/testing');
const { Reflector } = require('@nestjs/core');

const customer = 'C0123456';
const otherCustomer = 'C0654321';
const actor = '11111111-1111-4111-8111-111111111111';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const MAX = 16 * 1024 * 1024;
const at = (offsetMs = 0) => new Date(Date.now() + offsetMs);

function assertBound(text, values) {
  const named = new Set();
  for (const match of text.matchAll(/\$(\d+)/g)) named.add(Number(match[1]));
  const highest = Math.max(0, ...named);
  assert.equal(
    values.length,
    highest,
    `The statement binds ${values.length} values for ${highest} parameters: ${text}`,
  );
  for (let index = 1; index <= highest; index += 1)
    assert.ok(named.has(index), `The statement skips parameter $${index}.`);
}

const session = {
  identity: {
    id: actor,
    displayName: 'Test person',
    permissions: [],
    permissionVersion: 7,
    grants: [],
    preferences: {},
  },
  expiresAt: at(HOUR).toISOString(),
  csrfToken: 'a'.repeat(64),
};

const csv = Buffer.from(
  'Device ID,Serial number\r\nabc,SN-abc\r\ndef,SN-def\r\n',
);
const uploadQuery = '/api/devices/imports?mode=sync-changes&name=devices.csv';

const templateHeader = DEVICE_EDIT_TEMPLATE_HEADERS.join(',');
const templateRow = (deviceId, serialNumber, overrides = {}) => {
  const cells = DEVICE_EDIT_TEMPLATE_HEADERS.map((_, index) => {
    if (index === 0) return deviceId;
    if (index === 1) return serialNumber;
    return '';
  });
  for (const [index, value] of Object.entries(overrides))
    cells[Number(index)] = value;
  return cells.join(',');
};
const uploadCsv =
  [
    templateHeader,
    templateRow('dev2', 'SN-2'),
    templateRow('dev3', 'SN-3'),
    templateRow('bad-4', 'SN-4', { 2: '\t=1+1' }),
    templateRow('dev5', 'SN-5'),
    templateRow('dev6', 'SN-6'),
  ].join('\r\n') + '\r\n';

let app;
let origin;
let dir;
let activeStore;
let importsService;
let openedStreams = [];
let statements;
let readJsonPaths;
let checks;
let allowed;
let grants;
let denied;
let created;
let abandoned;
let started;
let startFails;
let storageFault;
let createRefuses;
let writeCap;
let writeMaxBytes;
let headers;
let newJobs;
let applyExecutions;
let people;
let inventory;
let cancelNewResult;
let driveCalls;
let driveSource;
let driveFails;
let sequence;
let realAuthorize;
let authorizeAudit;
let authorizeAction;
let authorizeCoverage;

const statusGrant = (action) => ({
  action: action === 'deprovision' ? 'devices:deprovision' : 'devices:status',
  scope: { kind: 'platform' },
});

function answer(text, values) {
  if (text.includes('SELECT cc.create_job(')) {
    if (createRefuses)
      throw Object.assign(new Error('Job start authority is required.'), {
        code: '42501',
      });
    const displayId = `IMP-${String(++sequence).padStart(3, '0')}`;
    created.push({ jobId: values[3], displayId, values });
    return {
      rows: [
        {
          result: {
            jobId: values[3],
            displayId,
            batchSize: 1000,
            createdAt: at().toISOString(),
            batchConcurrency: 4,
          },
        },
      ],
    };
  }
  if (text.includes('cc.abandon_job')) {
    abandoned.push(values[3]);
    return { rows: [{ result: true }] };
  }
  if (text.includes('cc.read_import_job')) {
    const displayId = values[3];
    const job = newJobs.get(displayId);
    return { rows: job ? [{ result: job }] : [] };
  }
  if (
    text.includes(
      'SELECT execution_id,status FROM cc.job_executions WHERE job_id=$1 ORDER BY number DESC LIMIT 1',
    )
  ) {
    const row = applyExecutions.get(values[0]);
    return { rows: row ? [row] : [] };
  }
  if (text.includes('cc.cancel_import_plan'))
    return { rows: [{ result: cancelNewResult }] };
  if (
    text.includes('FROM cc.jobs j WHERE j.customer_id=$1 AND j.display_id=$2')
  ) {
    const displayId = values[1];
    const row = headers.get(displayId);
    if (!row || row.customerId !== values[0]) return { rows: [] };
    return { rows: [row] };
  }
  if (text.includes('FROM cc.devices')) {
    const wanted = new Set(values[1] ?? []);
    return {
      rows: inventory.filter((row) => wanted.has(row.device_id)),
    };
  }
  if (text.includes('cc.application_principals p WHERE p.id=$1')) {
    const person = people.get(values[0]);
    return { rows: person ? [person] : [] };
  }
  throw new Error(`The test answered no statement: ${text}`);
}

const database = {
  connection: {
    query: async (text, values = []) => {
      statements.push({ text, values });
      assertBound(text, values);
      return answer(text, values);
    },
  },
  transaction: async (run) => run(database.connection),
};

const files = {
  openRead: async (p) => {
    const stream = await activeStore.openRead(p);
    openedStreams.push({ path: p, stream });
    return stream;
  },
  readJson: (p, maxBytes) => {
    readJsonPaths.push(p);
    return activeStore.readJson(p, maxBytes);
  },
  exists: (p) => activeStore.exists(p),
  write: async (p, source, maxBytes) => {
    if (storageFault) throw new Error('The store is unavailable.');
    writeMaxBytes.push(maxBytes);
    return activeStore.write(
      p,
      source,
      writeCap === null ? maxBytes : Math.min(maxBytes, writeCap),
    );
  },
};

const orchestration = {
  startJobExecution: async (input) => {
    if (startFails === 'definite') throw new OrchestrationStartError(true);
    if (startFails === 'uncertain') throw new OrchestrationStartError(false);
    started.push(input);
    return 'execution-1';
  },
};

const drive = {
  importSource: async (currentSession, cookie, current, value) => {
    driveCalls.push({
      session: currentSession,
      cookie,
      current,
      request: value,
    });
    if (driveFails) throw driveFails;
    return driveSource;
  },
};

const devices = {
  sync: async () => {
    if (!allowed.has('devices:read'))
      throw new ForbiddenException({ reason: 'forbidden' });
    return { customerId: customer, generation: 3 };
  },
};

const auth = {
  authenticate: async () => session,
  recordDeniedRequest: async (correlationId, actorId) => {
    denied.push({ correlationId, actorId });
  },
  authorize: async (_session, action, resource, correlationId) => {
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
  authorizeCoverage: async (_session, action, correlationId) => {
    checks.push(action);
    if (realAuthorize)
      return authorizeCoverage(
        {
          phase: 3,
          audit: async (...entry) => authorizeAudit.push(entry),
        },
        _session,
        action,
        correlationId,
      );
    const entry = (_session.identity.assetCoverage ?? []).find(
      (candidate) =>
        candidate.action === action &&
        (candidate.coverage === 'all' || candidate.coverage === 'scoped'),
    );
    if (!entry)
      throw new ForbiddenException('This action requires asset coverage.');
    return entry;
  },
};

let appConfiguration;
let guard;
let controllerModule;
let serviceClass;
let startClass;
let executeClass;

before(async () => {
  const [
    controllerImport,
    serviceImport,
    executeImport,
    devicesImport,
    authImport,
    guardImport,
    securityImport,
    startImport,
    authzImport,
  ] = await Promise.all([
    import('./device-imports.controller.ts'),
    import('./device-imports.service.ts'),
    import('./device-import-execute.service.ts'),
    import('./devices.service.ts'),
    import('../auth/auth.service.ts'),
    import('../auth/auth.guard.ts'),
    import('../security.ts'),
    import('../jobs/job-start.ts'),
    import('../auth/authorize-action.ts'),
  ]);
  const { DeviceImportsController } = controllerImport;
  const { DeviceImportsService } = serviceImport;
  const { DeviceImportExecuteService } = executeImport;
  const { DevicesService } = devicesImport;
  const { AuthService } = authImport;
  const { AuthGuard } = guardImport;
  const { ApplicationExceptionFilter, securityHeaders } = securityImport;
  const { JobStart } = startImport;
  authorizeAction = authzImport.authorizeAction;
  authorizeCoverage = authzImport.authorizeCoverage;
  serviceClass = DeviceImportsService;
  startClass = JobStart;
  executeClass = DeviceImportExecuteService;
  controllerModule = DeviceImportsController;

  dir = await mkdtemp(path.join(tmpdir(), 'cc-import-'));
  activeStore = await createJobFileStore({ location: dir });
  const jobStart = new JobStart({
    database,
    orchestration,
    location: '/tmp/unused',
    installerBatchConcurrency: null,
    workflows: JOB_WORKFLOWS,
    store: async () => activeStore,
  });
  const executeService = new DeviceImportExecuteService(
    database,
    jobStart,
    files,
  );

  appConfiguration = {
    auth: {
      get publicOrigin() {
        return origin;
      },
    },
  };
  guard = new AuthGuard(auth, new Reflector(), appConfiguration);

  Reflect.defineMetadata(
    'design:paramtypes',
    [
      DevicesService,
      DeviceImportsService,
      DeviceImportExecuteService,
      AuthService,
    ],
    DeviceImportsController,
  );

  class ImportRoutesModule {}
  Module({
    controllers: [DeviceImportsController],
    providers: [
      { provide: DevicesService, useValue: devices },
      {
        provide: DeviceImportsService,
        useFactory: () =>
          new DeviceImportsService(database, files, jobStart, drive),
      },
      { provide: DeviceImportExecuteService, useValue: executeService },
      { provide: AuthService, useValue: auth },
    ],
  })(ImportRoutesModule);

  const moduleRef = await Test.createTestingModule({
    imports: [ImportRoutesModule],
  })
    .overrideGuard(AuthGuard)
    .useValue(guard)
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use(securityHeaders);
  app.useGlobalFilters(new ApplicationExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  origin = `http://127.0.0.1:${address.port}`;
  importsService = app.get(serviceClass);
});

after(async () => {
  await app?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function reset(options = {}) {
  const {
    actions = ['devices:read', 'devices:write', 'devices:bulk-actions'],
    statusActions = ['disable', 'reenable', 'deprovision'],
  } = options;
  checks = [];
  allowed = new Set(actions);
  grants = statusActions.map(statusGrant);
  session.identity.grants = grants;
  const coverageActions = new Set([
    ...actions,
    ...statusActions.map((status) =>
      status === 'deprovision' ? 'devices:deprovision' : 'devices:status',
    ),
  ]);
  session.identity.assetCoverage = [...coverageActions].map((action) => ({
    action,
    coverage: 'all',
  }));
  realAuthorize = false;
  authorizeAudit = [];
  denied = [];
  statements = [];
  readJsonPaths = [];
  created = [];
  abandoned = [];
  started = [];
  startFails = null;
  storageFault = false;
  createRefuses = false;
  writeCap = null;
  writeMaxBytes = [];
  headers = new Map();
  newJobs = new Map();
  applyExecutions = new Map();
  inventory = [];
  people = new Map([[actor, { id: actor, display_name: 'Test person' }]]);
  cancelNewResult = {
    outcome: 'cancelled',
    plan: {
      planId: '66666666-6666-4666-8666-666666666666',
      revision: 2,
      state: 'cancelled',
      expiresAt: at(HOUR).toISOString(),
      changedBy: actor,
      changedAt: at().toISOString(),
    },
  };
  driveCalls = [];
  driveSource = {
    subject: 'person@example.org',
    sourceType: 'drive-sheet',
    name: 'devices-for-editing',
    sizeBytes: 0,
    tabTitle: 'Devices',
  };
  driveFails = null;
  sequence = 0;
  openedStreams = [];
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = await mkdtemp(path.join(tmpdir(), 'cc-import-'));
  activeStore = await createJobFileStore({ location: dir });
}

beforeEach(async () => {
  if (!activeStore) {
    dir = await mkdtemp(path.join(tmpdir(), 'cc-import-'));
    activeStore = await createJobFileStore({ location: dir });
  }
  await reset();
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
  const text = await response.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A CSV answer stays text.
  }
  return { status: response.status, headers: response.headers, body: parsed };
}

const post = (url, payload, headers = {}) =>
  request(url, {
    method: 'POST',
    body: JSON.stringify(payload),
    headers: { 'content-type': 'application/json', ...headers },
  });

const upload = (url, body) =>
  request(url, {
    method: 'POST',
    body,
    headers: { 'content-type': 'text/csv' },
  });
/** Overwrite a job file that an earlier fixture step wrote. */
async function writeJsonReplace(relative, value) {
  await rm(path.join(dir, 'jobs', relative), { force: true });
  await writeJson(relative, value);
}

async function listFiles(directory = dir) {
  const entries = await readdir(directory, { recursive: true });
  return entries.filter((entry) => entry.includes('.'));
}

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

/** The proposed change lines of one `validateRows` batch file. */
const proposedLinesOf = (document) =>
  document.success.reduce(
    (total, item) =>
      total +
      Object.values(item).reduce(
        (sum, value) =>
          sum + (Array.isArray(value.lines) ? value.lines.length : 0),
        0,
      ),
    0,
  );

/** Write the `validateRows` index beside its batchResults files. */
async function writeValidateRowsIndex(seeded, proposedLines) {
  await writeJsonReplace(
    stepIndexPath(seeded.jobId, seeded.executionId, 'validateRows'),
    { version: 1, proposedLines },
  );
}

async function settleStreams() {
  for (let round = 0; round < 20; round += 1) {
    if (
      openedStreams.every(
        ({ stream }) => stream.destroyed === true && stream.closed === true,
      )
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const retainedStreams = () =>
  openedStreams
    .filter(({ stream }) => stream.destroyed !== true || stream.closed !== true)
    .map(({ path: opened }) => opened);

async function cleanupOpenedStreams() {
  for (const { stream } of openedStreams)
    if (!stream.destroyed) stream.destroy();
  await settleStreams();
}

const plan = (overrides = {}) => ({
  planId: '66666666-6666-4666-8666-666666666666',
  revision: 1,
  state: 'open',
  expiresAt: at(HOUR).toISOString(),
  changedBy: null,
  changedByDisplayName: null,
  changedAt: null,
  ...overrides,
});

async function seedNew({
  jobId = '44444444-4444-4444-8444-444444444444',
  displayId = 'IMP-500',
  executionId = '55555555-5555-4555-8555-555555555555',
  status = 'completed',
  action = 'sync-changes',
  mode = 'sync-changes',
  sourceType = 'csv',
  sourcePath = null,
  planValue = plan(),
  jobVisible = true,
  customerId = customer,
  config = true,
} = {}) {
  const source = {
    type: sourceType,
    name: 'devices.csv',
    sizeBytes: 2048,
    path: sourcePath ?? uploadPath(jobId),
  };
  if (config)
    await writeJson(jobConfigPath(jobId), {
      type: 'deviceImportValidate',
      jobId,
      customerId,
      options: {
        mode,
        source,
        statusPermissions: ['disable', 'reenable', 'deprovision'],
      },
      data: { devices: [] },
    });
  headers.set(displayId, {
    customerId,
    job_id: jobId,
    display_id: displayId,
    type: 'deviceImportValidate',
    action,
    status,
    visible: jobVisible,
  });
  newJobs.set(displayId, {
    jobId,
    displayId,
    visible: true,
    action,
    execution:
      status === 'accepted'
        ? null
        : { executionId, status, finishedAt: at().toISOString() },
    plan: planValue,
  });
  return { jobId, displayId, executionId };
}

const counts = {
  rows: 4,
  unchanged: 1,
  noChangeNeeded: 0,
  proposed: 2,
  rejected: 1,
};
const observedAt = at(-HOUR).toISOString();
const outputs = {
  counts,
  refresh: { staleDevicesRead: 2, oldestObservedAt: observedAt },
  changes: {
    fieldChanges: 1,
    fieldChangeDevices: 1,
    disable: 1,
    reenable: 0,
    deprovision: [],
  },
  warnings: 2,
  refusal: null,
  source: { name: 'devices.csv', sizeBytes: 2048, mode: 'sync-changes' },
};
const sourceEntry = {
  rows: 4,
  unchanged: 1,
  candidates: 0,
  rejected: 1,
  rejectedReasons: 2,
  warnings: 1,
  records: '',
};
const validateBatch = {
  success: [
    {
      dev2: {
        row: 2,
        lines: [
          {
            changeType: 'field',
            field: 'notes',
            mode: 'replace',
            currentValue: 'old',
            newValue: 'new',
          },
        ],
        warnings: [],
        serialNumber: 'SN-2',
        orgUnitPath: '/School A',
      },
    },
    {
      dev3: {
        row: 3,
        lines: [
          {
            changeType: 'status',
            action: 'disable',
            reason: null,
            currentValue: 'ACTIVE',
            newValue: 'DISABLED',
          },
        ],
        warnings: ['A change was ignored.'],
        serialNumber: 'SN-3',
        orgUnitPath: '/School A',
      },
    },
  ],
  failure: [
    {
      dev5: {
        error: 'row-rejected',
        row: 5,
        reasons: [
          {
            column: 'Model',
            submittedValue: 'X',
            reason: 'The model is unknown.',
          },
        ],
      },
    },
  ],
};

async function seedCompleted(options = {}) {
  const seeded = await seedNew(options);
  await activeStore.write(
    uploadPath(seeded.jobId),
    Buffer.from(uploadCsv),
    MAX,
  );
  await writeJson(resultsPath(seeded.jobId, seeded.executionId), { outputs });
  const recordsPath = batchPath(
    seeded.jobId,
    seeded.executionId,
    'readSource',
    0,
  );
  await writeSourceRecords(recordsPath, [
    {
      k: 'warning',
      row: null,
      deviceId: null,
      warning: 'A header column was ignored.',
    },
    {
      k: 'rejected',
      row: 4,
      deviceIdCell: 'bad-4',
      reasons: [
        {
          column: 'Device ID',
          submittedValue: 'bad-4',
          reason: 'Device ID must identify one device.',
        },
        {
          column: 'Device ID',
          submittedValue: 'bad-4',
          reason: 'The Device ID is unknown.',
        },
      ],
    },
  ]);
  await writeJson(
    batchResultsPath(seeded.jobId, seeded.executionId, 'readSource', 0),
    {
      success: [{ 'upload.csv': { ...sourceEntry, records: recordsPath } }],
      failure: [],
    },
  );
  await writeJson(
    batchResultsPath(seeded.jobId, seeded.executionId, 'validateRows', 0),
    validateBatch,
  );
  await writeValidateRowsIndex(seeded, [proposedLinesOf(validateBatch)]);
  return seeded;
}

/** A completed job with enough source warnings and rejections that a page leaves the stream. */
async function seedStreamingReport() {
  const seeded = await seedCompleted();
  const recordsPath = batchPath(
    seeded.jobId,
    seeded.executionId,
    'readSource',
    0,
  );
  await rm(path.join(dir, 'jobs', recordsPath), { force: true });
  const records = [];
  for (let index = 0; index < 25; index += 1) {
    records.push({
      k: 'warning',
      row: index + 2,
      deviceId: `warn-${index}`,
      warning: `source warning ${index}`,
    });
  }
  for (let index = 0; index < 25; index += 1) {
    records.push({
      k: 'rejected',
      row: index + 2,
      deviceIdCell: `bad-${index}`,
      reasons: [
        {
          column: 'Device ID',
          submittedValue: `bad-${index}`,
          reason: `rejection ${index}`,
        },
      ],
    });
  }
  await writeSourceRecords(recordsPath, records);
  await writeJsonReplace(
    batchResultsPath(seeded.jobId, seeded.executionId, 'readSource', 0),
    {
      success: [
        {
          'upload.csv': {
            ...sourceEntry,
            rows: 27,
            unchanged: 0,
            candidates: 0,
            rejected: 25,
            rejectedReasons: 25,
            warnings: 25,
            records: recordsPath,
          },
        },
      ],
      failure: [],
    },
  );
  await writeJsonReplace(
    batchResultsPath(seeded.jobId, seeded.executionId, 'validateRows', 0),
    { success: [], failure: [] },
  );
  await writeValidateRowsIndex(seeded, [0]);
  await writeJsonReplace(resultsPath(seeded.jobId, seeded.executionId), {
    outputs: {
      ...outputs,
      counts: {
        rows: 27,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 2,
        rejected: 25,
      },
      warnings: 25,
    },
  });
  return seeded;
}

/** A typeless import header: a job row with no execution-model type. */
function seedTypeless(displayId = 'IMP-001') {
  headers.set(displayId, {
    customerId: customer,
    job_id: '44444444-4444-4444-8444-444444444444',
    display_id: displayId,
    type: null,
    action: null,
    status: 'completed',
    visible: true,
  });
}

// ---------------------------------------------------------------------------
// Upload and Drive starts
// ---------------------------------------------------------------------------

test('an upload writes upload.csv once and stores its path and empty data in jobConfig', async () => {
  const answer = await upload(uploadQuery, csv);
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.equal(answer.body.status, 'accepted');
  assert.equal(answer.body.sizeBytes, csv.length);
  assert.equal(answer.body.name, 'devices.csv');
  assert.deepEqual(checks, [
    'devices:read',
    'devices:write',
    'devices:bulk-actions',
  ]);
  assert.equal(created.length, 1);
  assert.equal(created[0].values[4], 'deviceImportValidate');
  assert.equal(created[0].values[5], 'job_execution');
  assert.equal(created[0].values[7], null);
  assert.equal(created[0].values[10], 'sync-changes');
  assert.equal(writeMaxBytes[0], 1 << 30, 'The upload cap is 1 GiB.');
  const jobId = answer.body.jobId;
  assert.deepEqual(
    await readFile(path.join(dir, 'jobs', uploadPath(jobId))),
    csv,
  );
  const config = await activeStore.readJson(jobConfigPath(jobId), MAX);
  assert.equal(config.type, 'deviceImportValidate');
  assert.deepEqual(config.data, { devices: [] });
  assert.equal(config.options.mode, 'sync-changes');
  assert.equal(config.options.source.type, 'csv');
  assert.equal(config.options.source.path, uploadPath(jobId));
  assert.equal(config.options.source.name, 'devices.csv');
  assert.equal(config.options.source.sizeBytes, csv.length);
  assert.deepEqual(config.options.statusPermissions, [
    'disable',
    'reenable',
    'deprovision',
  ]);
  assert.equal(started.length, 1);
  assert.equal(started[0].workflow, 'job_execution');
  assert.equal(started[0].jobId, jobId);
});

test('G7: an upload at the cap passes and one byte more refuses without a file', async () => {
  writeCap = 64;
  const exact = Buffer.alloc(64, 'a');
  const passed = await upload(uploadQuery, exact);
  assert.equal(passed.status, 201, JSON.stringify(passed.body));
  assert.equal(passed.body.sizeBytes, 64);

  await reset();
  writeCap = 64;
  const refused = await upload(uploadQuery, Buffer.alloc(65, 'a'));
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.deepEqual(refused.body, { reason: 'storage-unavailable' });
  assert.equal(created.length, 1);
  const filesNow = await listFiles();
  assert.equal(
    filesNow.some((file) => file.endsWith('upload.csv')),
    false,
    'A refused over-cap body leaves no upload file.',
  );
  assert.equal(
    abandoned.length,
    1,
    'The accepted row is removed after the store fault.',
  );
  assert.equal(started.length, 0);
});

test('G8: authority runs before the body is stored', async () => {
  await reset({ actions: ['devices:read', 'devices:write'] });
  const answer = await upload(uploadQuery, csv);
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(checks, [
    'devices:read',
    'devices:write',
    'devices:bulk-actions',
  ]);
  assert.equal(created.length, 0);
  assert.equal(started.length, 0);
  assert.deepEqual(await listFiles(), []);
});

test('G8: an admission refusal writes no upload file before the body streams', async () => {
  await reset();
  createRefuses = true;
  const answer = await upload(uploadQuery, csv);
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'forbidden' });
  assert.equal(created.length, 0);
  assert.equal(started.length, 0);
  assert.deepEqual(await listFiles(), []);
});

test('upload validation and guard refusals write no file', async () => {
  for (const url of [
    '/api/devices/imports?name=devices.csv',
    '/api/devices/imports?mode=wrong&name=devices.csv',
    '/api/devices/imports?mode=sync-changes',
    '/api/devices/imports?mode=sync-changes&name=devices.csv&extra=1',
  ]) {
    const answer = await upload(url, csv);
    assert.equal(answer.status, 400, `${url}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.reason, 'invalid-import');
  }
  const json = await post(uploadQuery, {});
  assert.equal(json.status, 403, JSON.stringify(json.body));
  assert.equal(denied.length, 1);
  const noOrigin = await fetch(`${origin}${uploadQuery}`, {
    method: 'POST',
    headers: { 'x-csrf-token': session.csrfToken, 'content-type': 'text/csv' },
    body: csv,
  });
  assert.equal(noOrigin.status, 403);
  assert.equal(created.length, 0);
  assert.deepEqual(await listFiles(), []);
});

test('the upload hands the store each chunk while the body is still sending', async () => {
  const probe = {
    bodyEnded: false,
    firstChunkBeforeBodyEnd: null,
    firstChunk: Promise.withResolvers(),
  };
  const first = Buffer.from(templateHeader + '\r\n');
  const second = Buffer.from(templateRow('dev2', 'SN-2') + '\r\n');
  const originalWrite = files.write;
  files.write = async (p, source, maxBytes) => {
    const wrapped = (async function* () {
      let firstSeen = false;
      for await (const chunk of source) {
        if (!firstSeen) {
          firstSeen = true;
          probe.firstChunkBeforeBodyEnd = !probe.bodyEnded;
          probe.firstChunk.resolve();
        }
        yield chunk;
      }
    })();
    return originalWrite(p, wrapped, maxBytes);
  };
  try {
    const body = (async function* () {
      yield first;
      const deadline = setTimeout(() => probe.firstChunk.resolve(), 2000);
      await probe.firstChunk.promise;
      clearTimeout(deadline);
      probe.bodyEnded = true;
      yield second;
    })();
    const response = await fetch(`${origin}${uploadQuery}`, {
      method: 'POST',
      headers: {
        origin,
        'x-csrf-token': session.csrfToken,
        'content-type': 'text/csv',
      },
      body,
      duplex: 'half',
    });
    const parsed = await response.json();
    assert.equal(response.status, 201, JSON.stringify(parsed));
    assert.equal(probe.firstChunkBeforeBodyEnd, true);
    assert.equal(probe.bodyEnded, true);
    assert.equal(parsed.sizeBytes, first.length + second.length);
  } finally {
    files.write = originalWrite;
  }
});

test('a storage fault answers 503 and leaves no job row', async () => {
  storageFault = true;
  const answer = await upload(uploadQuery, csv);
  assert.equal(answer.status, 503, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'storage-unavailable' });
  assert.equal(created.length, 1);
  assert.equal(abandoned.length, 1);
  assert.equal(started.length, 0);
  const rows = statements.filter(({ text }) => text.includes('cc.create_job'));
  assert.equal(rows.length, 1);
});

test('G9: Kestra down answers 503 and abandons the row; an uncertain start keeps it', async () => {
  startFails = 'definite';
  const refused = await upload(uploadQuery, csv);
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.deepEqual(refused.body, { reason: 'orchestration-unavailable' });
  assert.equal(abandoned.length, 1);
  assert.equal(abandoned[0], created[0].jobId);
  assert.equal(
    (await listFiles()).some((file) => file.endsWith('jobConfig.json')),
    true,
  );

  await reset();
  startFails = 'uncertain';
  const uncertain = await upload(uploadQuery, csv);
  assert.equal(uncertain.status, 503, JSON.stringify(uncertain.body));
  assert.deepEqual(uncertain.body, { reason: 'orchestration-unavailable' });
  assert.equal(
    abandoned.length,
    0,
    'An uncertain start keeps its accepted row.',
  );
  assert.equal(
    (await listFiles()).filter((file) => file.endsWith('upload.csv')).length,
    1,
  );
});

test('a Drive import stores the Drive source facts in jobConfig and starts the validation job', async () => {
  const answer = await post('/api/devices/imports/drive', {
    mode: 'sync-changes',
    fileId: 'fixture-file',
    tabId: 0,
  });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.equal(answer.body.sourceType, 'drive-sheet');
  assert.equal(answer.body.tabTitle, 'Devices');
  assert.deepEqual(checks, [
    'devices:read',
    'devices:write',
    'devices:bulk-actions',
  ]);
  assert.equal(driveCalls.length, 1);
  assert.equal(driveCalls[0].request.fileId, 'fixture-file');
  const jobId = answer.body.jobId;
  const config = await activeStore.readJson(jobConfigPath(jobId), MAX);
  assert.equal(config.type, 'deviceImportValidate');
  assert.deepEqual(config.data, { devices: [] });
  assert.deepEqual(config.options.source, {
    type: 'drive-sheet',
    name: 'devices-for-editing',
    sizeBytes: 0,
    fileId: 'fixture-file',
    tabId: 0,
    tabTitle: 'Devices',
    driveSubject: 'person@example.org',
  });
  assert.equal(started.length, 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].values[7], null);
});

test('Drive checks permissions before reading Drive and propagates each refusal', async () => {
  await reset({ actions: ['devices:read', 'devices:write'] });
  const deniedAnswer = await post('/api/devices/imports/drive', {
    mode: 'sync-changes',
    fileId: 'fixture-file',
    tabId: 0,
  });
  assert.equal(deniedAnswer.status, 403);
  assert.equal(driveCalls.length, 0);
  assert.equal(created.length, 0);

  await reset();
  const invalid = await post('/api/devices/imports/drive', {
    mode: 'sync-changes',
    fileId: 'bad$file',
    tabId: 0,
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(checks, []);
  assert.equal(driveCalls.length, 0);

  const refusals = [
    [new NotFoundException({ reason: 'drive-file-unavailable' }), 404],
    [
      new ConflictException({ reason: 'drive-unavailable', cause: 'setup' }),
      409,
    ],
    [new UnprocessableEntityException({ reason: 'wrong-file-type' }), 422],
    [new UnprocessableEntityException({ reason: 'source-too-large' }), 422],
  ];
  for (const [error, status] of refusals) {
    await reset();
    driveFails = error;
    const answer = await post('/api/devices/imports/drive', {
      mode: 'sync-changes',
      fileId: 'fixture-file',
      tabId: 0,
    });
    assert.equal(answer.status, status, JSON.stringify(answer.body));
    assert.equal(created.length, 0);
    assert.equal(started.length, 0);
  }
});

// ---------------------------------------------------------------------------
// New-model report and rejected file
// ---------------------------------------------------------------------------

test('G13: the new-model report views, counts, refresh, and changes equal the step files', async () => {
  const seeded = await seedCompleted();

  const proposed = await request(
    `/api/devices/imports/IMP-500/report?view=proposed`,
  );
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  assert.deepEqual(proposed.body.counts, counts);
  assert.deepEqual(proposed.body.refresh, outputs.refresh);
  assert.deepEqual(proposed.body.changes, outputs.changes);
  assert.equal(proposed.body.total, 2);
  assert.equal(proposed.body.page, 0);
  assert.equal(proposed.body.pageCount, 1);
  assert.deepEqual(
    proposed.body.lines.map((line) => [
      line.row,
      line.deviceId,
      line.serialNumber,
    ]),
    [
      [2, 'dev2', 'SN-2'],
      [3, 'dev3', 'SN-3'],
    ],
  );
  assert.equal(proposed.body.lines[0].change.type, 'field');
  assert.equal(proposed.body.lines[1].change.type, 'status');
  assert.equal(proposed.body.plan.state, 'open');
  assert.equal(proposed.body.plan.revision, 1);
  assert.equal(serialQueries(seeded.jobId).length, 0);

  const rejected = await request(
    `/api/devices/imports/IMP-500/report?view=rejected`,
  );
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.total, 3);
  assert.deepEqual(
    rejected.body.lines.map((line) => [
      line.row,
      line.deviceId,
      line.serialNumber,
    ]),
    [
      [4, 'bad-4', 'SN-4'],
      [4, 'bad-4', 'SN-4'],
      [5, 'dev5', 'SN-5'],
    ],
  );

  const warnings = await request(
    `/api/devices/imports/IMP-500/report?view=warnings`,
  );
  assert.equal(warnings.status, 200, JSON.stringify(warnings.body));
  assert.equal(warnings.body.total, 2);
  assert.deepEqual(
    warnings.body.lines.map((line) => [line.row, line.deviceId, line.reason]),
    [
      [null, null, 'A header column was ignored.'],
      [3, 'dev3', 'A change was ignored.'],
    ],
  );

  const failed = await request(
    `/api/devices/imports/IMP-500/report?view=failed`,
  );
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  assert.equal(failed.body.total, 0);
  assert.deepEqual(failed.body.lines, []);

  const pastEnd = await request(
    `/api/devices/imports/IMP-500/report?view=proposed&page=5`,
  );
  assert.equal(pastEnd.status, 200);
  assert.equal(pastEnd.body.page, 0);
});

test('S2-B6: the report views show the validated serial after the inventory serial and path change with no cc.devices query', async () => {
  const seeded = await seedExecutedReport({ status: 'running' });
  const validated = await activeStore.readJson(
    batchResultsPath(seeded.jobId, seeded.executionId, 'validateRows', 0),
    MAX,
  );
  const validatedById = Object.fromEntries(
    validated.success.map((entry) => Object.entries(entry)[0]),
  );
  assert.equal(validatedById.dev2.serialNumber, 'SN-dev2');
  assert.equal(validatedById.dev2.orgUnitPath, '/School A');
  inventory = [
    {
      device_id: 'dev2',
      serial_number: 'SN-CHANGED-2',
      org_unit_path: '/School B',
    },
    {
      device_id: 'dev3',
      serial_number: 'SN-CHANGED-3',
      org_unit_path: '/School B',
    },
    {
      device_id: 'dev6',
      serial_number: 'SN-CHANGED-6',
      org_unit_path: '/School B',
    },
  ];
  const proposed = await request(
    '/api/devices/imports/IMP-500/report?view=proposed',
  );
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  assert.deepEqual(
    proposed.body.lines.map((line) => [line.deviceId, line.serialNumber]),
    [
      ['dev2', 'SN-dev2'],
      ['dev3', 'SN-dev3'],
      ['dev6', 'SN-dev6'],
      ['dev6', 'SN-dev6'],
      ['dev8', 'SN-dev8'],
    ],
  );
  const failed = await request(
    '/api/devices/imports/IMP-500/report?view=failed',
  );
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  assert.deepEqual(
    failed.body.lines.map((line) => [line.deviceId, line.serialNumber]),
    [
      ['dev2', 'SN-dev2'],
      ['dev6', 'SN-dev6'],
    ],
  );
  const validatedAfter = await activeStore.readJson(
    batchResultsPath(seeded.jobId, seeded.executionId, 'validateRows', 0),
    MAX,
  );
  assert.equal(validatedAfter.success.length, validated.success.length);
  assert.deepEqual(
    validatedAfter.success
      .map((entry) => Object.values(entry)[0])
      .map((entry) => [entry.serialNumber, entry.orgUnitPath]),
    [
      ['SN-dev2', '/School A'],
      ['SN-dev3', '/School A'],
      ['SN-dev6', '/School A'],
      ['SN-dev8', '/School A'],
    ],
  );
  assert.equal(validatedById.dev2.orgUnitPath, '/School A');
  for (const body of [proposed.body, failed.body]) {
    const text = JSON.stringify(body);
    assert.equal(text.includes('SN-CHANGED'), false, text);
    assert.equal(text.includes('/School B'), false, text);
  }
  assert.equal(
    statements.filter(({ text }) => text.includes('cc.devices')).length,
    0,
  );
});

/** A completed validation whose plan is executed by one CHG job with three items. */
async function seedExecutedReport({ status = 'running' } = {}) {
  const seeded = await seedCompleted();
  const applyJobId = '77777777-7777-4777-8777-777777777777';
  const applyExecutionId = '88888888-8888-4888-8888-888888888888';
  const applyDisplayId = 'CHG-001';
  const validateRows = {
    success: [
      {
        dev2: {
          row: 2,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'old',
              newValue: 'new',
            },
          ],
          warnings: [],
          serialNumber: 'SN-dev2',
          orgUnitPath: '/School A',
        },
      },
      {
        dev3: {
          row: 3,
          lines: [
            {
              changeType: 'status',
              action: 'disable',
              reason: null,
              currentValue: 'ACTIVE',
              newValue: 'DISABLED',
            },
          ],
          warnings: [],
          serialNumber: 'SN-dev3',
          orgUnitPath: '/School A',
        },
      },
      {
        dev6: {
          row: 6,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'a',
              newValue: 'b',
            },
            {
              changeType: 'status',
              action: 'disable',
              reason: null,
              currentValue: 'ACTIVE',
              newValue: 'DISABLED',
            },
          ],
          warnings: [],
          serialNumber: 'SN-dev6',
          orgUnitPath: '/School A',
        },
      },
      {
        dev8: {
          row: 8,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'same',
              newValue: 'same',
            },
          ],
          warnings: [],
          serialNumber: 'SN-dev8',
          orgUnitPath: '/School A',
        },
      },
    ],
    failure: [],
  };
  await writeJsonReplace(
    batchResultsPath(seeded.jobId, seeded.executionId, 'validateRows', 0),
    validateRows,
  );
  await writeValidateRowsIndex(seeded, [5]);
  await writeJsonReplace(resultsPath(seeded.jobId, seeded.executionId), {
    outputs: {
      ...outputs,
      counts: {
        rows: 4,
        unchanged: 0,
        noChangeNeeded: 1,
        proposed: 3,
        rejected: 0,
      },
      changes: {
        fieldChanges: 3,
        fieldChangeDevices: 3,
        disable: 2,
        reenable: 0,
        deprovision: [],
      },
    },
  });
  const job = newJobs.get(seeded.displayId);
  job.plan = plan({
    state: 'executed',
    revision: 2,
    changedBy: actor,
    changedByDisplayName: 'Test person',
    changedAt: at().toISOString(),
  });
  job.applyJob = {
    jobId: applyJobId,
    displayId: applyDisplayId,
    targetCount: 3,
  };
  applyExecutions.set(applyJobId, {
    execution_id: applyExecutionId,
    status,
  });
  await writeJson(jobConfigPath(applyJobId), {
    type: 'deviceImportApply',
    jobId: applyJobId,
    customerId: customer,
    options: {
      roundSize: 50,
      import: {
        jobId: seeded.jobId,
        displayId: seeded.displayId,
        planId: plan().planId,
      },
      notRun: { dev8: { notes: 'no-change-needed' } },
    },
    data: { devices: [{ dev2: {} }, { dev3: {} }, { dev6: {} }] },
    batchSize: 1,
  });
  await writeJson(
    batchResultsPath(applyJobId, applyExecutionId, 'verifyApiData', 0),
    {
      success: [],
      failure: [
        {
          dev2: {
            error: 'unknown',
            googleStatus: null,
            googleReason: null,
            parts: { fields: 'unknown' },
            observedAt,
          },
        },
      ],
    },
  );
  await writeJson(
    batchResultsPath(applyJobId, applyExecutionId, 'verifyApiData', 2),
    {
      success: [],
      failure: [
        {
          dev6: {
            error: 'not-found',
            googleStatus: 404,
            googleReason: 'Not found',
            parts: { fields: 'succeeded', status: 'not-found' },
            applied: { notes: 'b' },
            observedAt,
          },
        },
      ],
    },
  );
  return { ...seeded, applyJobId, applyExecutionId, applyDisplayId };
}

test('G16 and G17: the report and counts of an executed plan read notRun, operation numbers, and outcomes', async () => {
  const seeded = await seedExecutedReport({ status: 'running' });
  const proposed = await request(
    '/api/devices/imports/IMP-500/report?view=proposed',
  );
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  assert.equal(proposed.body.total, 5);
  assert.equal(proposed.body.plan.state, 'executed');
  assert.deepEqual(
    proposed.body.lines.map((line) => [
      line.deviceId,
      line.change.type,
      line.notRun?.reason ?? null,
      line.jobDisplayId,
      line.operationNumber,
      line.outcome,
    ]),
    [
      ['dev2', 'field', null, 'CHG-001', 1, 'unknown'],
      ['dev3', 'status', null, 'CHG-001', 2, 'pending'],
      ['dev6', 'field', null, 'CHG-001', 3, 'succeeded'],
      ['dev6', 'status', null, 'CHG-001', 3, 'failed'],
      ['dev8', 'field', 'no-change-needed', null, null, null],
    ],
  );
  assert.deepEqual(proposed.body.lines[4].notRun, {
    reason: 'no-change-needed',
    text: 'Value already matches',
  });

  const failed = await request(
    '/api/devices/imports/IMP-500/report?view=failed',
  );
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  assert.equal(failed.body.total, 2);
  assert.deepEqual(
    failed.body.lines.map((line) => [
      line.deviceId,
      line.change.type,
      line.outcome,
      line.operationNumber,
    ]),
    [
      ['dev2', 'field', 'unknown', 1],
      ['dev6', 'status', 'failed', 3],
    ],
  );

  const { importApplyExecutionCounts } = await import('./device-imports.ts');
  const running = await importApplyExecutionCounts(
    database.connection,
    activeStore,
    seeded.jobId,
    seeded.executionId,
    { jobId: seeded.applyJobId, displayId: seeded.applyDisplayId },
  );
  assert.deepEqual(running, {
    succeeded: 1,
    failed: 1,
    unknown: 1,
    skipped: 0,
    expired: 0,
    cancelled: 0,
    pending: 1,
    notRun: 1,
  });
  assert.equal(
    Object.values(running).reduce((sum, count) => sum + count, 0),
    5,
  );

  applyExecutions.set(seeded.applyJobId, {
    execution_id: seeded.applyExecutionId,
    status: 'completed',
  });
  const done = await request(
    '/api/devices/imports/IMP-500/report?view=proposed',
  );
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.lines[1].outcome, 'skipped');
  const finishedFailed = await request(
    '/api/devices/imports/IMP-500/report?view=failed',
  );
  assert.equal(finishedFailed.body.total, 2);
  const finished = await importApplyExecutionCounts(
    database.connection,
    activeStore,
    seeded.jobId,
    seeded.executionId,
    { jobId: seeded.applyJobId, displayId: seeded.applyDisplayId },
  );
  assert.deepEqual(finished, {
    succeeded: 1,
    failed: 1,
    unknown: 1,
    skipped: 1,
    expired: 0,
    cancelled: 0,
    pending: 0,
    notRun: 1,
  });
});

test('a skipped verify entry answers skipped in the report and counts, each part by its own code, and the Failed view omits it', async () => {
  const seeded = await seedExecutedReport({ status: 'running' });
  await writeJsonReplace(
    batchResultsPath(
      seeded.applyJobId,
      seeded.applyExecutionId,
      'verifyApiData',
      0,
    ),
    {
      success: [],
      failure: [
        {
          dev2: {
            error: 'skipped',
            reason: 'permission-changed',
            observedAt,
          },
        },
      ],
    },
  );
  await writeJsonReplace(
    batchResultsPath(
      seeded.applyJobId,
      seeded.applyExecutionId,
      'verifyApiData',
      2,
    ),
    {
      success: [],
      failure: [
        {
          dev6: {
            error: 'permission-changed',
            googleStatus: null,
            googleReason: null,
            parts: { fields: 'skipped', status: 'succeeded' },
            observedAt,
          },
        },
      ],
    },
  );
  const proposed = await request(
    '/api/devices/imports/IMP-500/report?view=proposed',
  );
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  assert.deepEqual(
    proposed.body.lines.map((line) => [
      line.deviceId,
      line.change.type,
      line.outcome,
    ]),
    [
      ['dev2', 'field', 'skipped'],
      ['dev3', 'status', 'pending'],
      ['dev6', 'field', 'skipped'],
      ['dev6', 'status', 'succeeded'],
      ['dev8', 'field', null],
    ],
  );
  const failed = await request(
    '/api/devices/imports/IMP-500/report?view=failed',
  );
  assert.equal(failed.status, 200, JSON.stringify(failed.body));
  assert.equal(failed.body.total, 0);
  assert.deepEqual(failed.body.lines, []);
  const { importApplyExecutionCounts } = await import('./device-imports.ts');
  assert.deepEqual(
    await importApplyExecutionCounts(
      database.connection,
      activeStore,
      seeded.jobId,
      seeded.executionId,
      { jobId: seeded.applyJobId, displayId: seeded.applyDisplayId },
    ),
    {
      succeeded: 1,
      failed: 0,
      unknown: 0,
      skipped: 2,
      expired: 0,
      cancelled: 0,
      pending: 1,
      notRun: 1,
    },
  );
});

test('R9: source and comparison warnings merge in row order across a page boundary', async () => {
  const seeded = await seedCompleted();
  const recordsPath = batchPath(
    seeded.jobId,
    seeded.executionId,
    'readSource',
    0,
  );
  await rm(path.join(dir, 'jobs', recordsPath), { force: true });
  const sourceWarnings = [
    { row: null, deviceId: null, warning: 'header warning' },
    { row: 2, deviceId: 'src-2', warning: 'source warning 2' },
    { row: 5, deviceId: 'src-5', warning: 'source warning 5' },
    { row: 8, deviceId: 'src-8', warning: 'source warning 8' },
    { row: 11, deviceId: 'src-11', warning: 'source warning 11' },
    { row: 14, deviceId: 'src-14', warning: 'source warning 14' },
  ];
  await writeSourceRecords(
    recordsPath,
    sourceWarnings.map((warning) => ({ k: 'warning', ...warning })),
  );
  await writeJsonReplace(
    batchResultsPath(seeded.jobId, seeded.executionId, 'readSource', 0),
    {
      success: [
        {
          'upload.csv': {
            ...sourceEntry,
            rows: 14,
            candidates: 12,
            warnings: sourceWarnings.length,
            records: recordsPath,
          },
        },
      ],
      failure: [],
    },
  );
  const compareRows = [3, 4, 6, 9, 12, 13];
  await writeJsonReplace(
    batchResultsPath(seeded.jobId, seeded.executionId, 'validateRows', 0),
    {
      success: compareRows.map((row) => ({
        [`dev-${row}`]: {
          row,
          lines: [],
          warnings: [`comparison warning ${row}`],
          serialNumber: null,
          orgUnitPath: null,
        },
      })),
      failure: [],
    },
  );
  await writeValidateRowsIndex(seeded, [0]);
  await writeJsonReplace(resultsPath(seeded.jobId, seeded.executionId), {
    outputs: {
      ...outputs,
      warnings: sourceWarnings.length + compareRows.length,
    },
  });
  const page0 = await request(
    '/api/devices/imports/IMP-500/report?view=warnings&page=0',
  );
  assert.equal(page0.status, 200, JSON.stringify(page0.body));
  assert.equal(page0.body.total, 12);
  assert.equal(page0.body.pageCount, 2);
  assert.deepEqual(
    page0.body.lines.map((line) => [line.row, line.deviceId, line.reason]),
    [
      [null, null, 'header warning'],
      [2, 'src-2', 'source warning 2'],
      [3, 'dev-3', 'comparison warning 3'],
      [4, 'dev-4', 'comparison warning 4'],
      [5, 'src-5', 'source warning 5'],
      [6, 'dev-6', 'comparison warning 6'],
      [8, 'src-8', 'source warning 8'],
      [9, 'dev-9', 'comparison warning 9'],
      [11, 'src-11', 'source warning 11'],
      [12, 'dev-12', 'comparison warning 12'],
    ],
  );
  const page1 = await request(
    '/api/devices/imports/IMP-500/report?view=warnings&page=1',
  );
  assert.equal(page1.status, 200, JSON.stringify(page1.body));
  assert.equal(page1.body.page, 1);
  assert.deepEqual(
    page1.body.lines.map((line) => [line.row, line.deviceId, line.reason]),
    [
      [13, 'dev-13', 'comparison warning 13'],
      [14, 'src-14', 'source warning 14'],
    ],
  );
});

test('the rejected view sorts parse and compare rejections by source row', async () => {
  const seeded = await seedCompleted();
  await writeJsonReplace(
    batchResultsPath(seeded.jobId, seeded.executionId, 'validateRows', 0),
    {
      success: validateBatch.success,
      failure: [
        {
          dev2: {
            error: 'row-rejected',
            row: 2,
            reasons: [
              {
                column: 'Status',
                submittedValue: 'BAD',
                reason: 'The status is unknown.',
              },
            ],
          },
        },
        { dev5: validateBatch.failure[0].dev5 },
      ],
    },
  );
  await writeValidateRowsIndex(seeded, [
    proposedLinesOf({ success: validateBatch.success }),
  ]);
  const answer = await request(
    '/api/devices/imports/IMP-500/report?view=rejected',
  );
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(
    answer.body.lines.map((line) => line.row),
    [2, 4, 4, 5],
  );
});

test('a report before the job completes answers 409 report-not-ready', async () => {
  await seedNew({ status: 'running' });
  for (const view of ['proposed', 'rejected', 'warnings', 'failed']) {
    const answer = await request(
      `/api/devices/imports/IMP-500/report?view=${view}`,
    );
    assert.equal(answer.status, 409, JSON.stringify(answer.body));
    assert.equal(answer.body.reason, 'report-not-ready');
  }
});

test('a completed job without a proposed row answers a null plan', async () => {
  const zeroCounts = {
    rows: 1,
    unchanged: 0,
    noChangeNeeded: 0,
    proposed: 0,
    rejected: 1,
  };
  const seeded = await seedCompleted({ planValue: plan() });
  await writeJsonReplace(resultsPath(seeded.jobId, seeded.executionId), {
    outputs: { ...outputs, counts: zeroCounts },
  });
  const answer = await request(
    '/api/devices/imports/IMP-500/report?view=proposed',
  );
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.plan, null);
});

test('R13: repeated partial report pages close every source reader', async () => {
  await seedStreamingReport();
  const current = { customerId: customer };
  try {
    for (const view of ['warnings', 'rejected']) {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        openedStreams = [];
        const answer = await importsService.report(
          session,
          current,
          'IMP-500',
          { view, page: 0 },
        );
        assert.equal(answer.lines.length, 10);
        assert.deepEqual(
          answer.lines.map((line) => line.row),
          [2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
          `${view} keeps the source-row order`,
        );
        await settleStreams();
        assert.deepEqual(
          retainedStreams(),
          [],
          `${view} report keeps no retained source reader after call ${attempt + 1}`,
        );
      }
    }
  } finally {
    await cleanupOpenedStreams();
  }
});

test('R13: an interrupted rejected download closes every source reader', async () => {
  await seedStreamingReport();
  try {
    openedStreams = [];
    const file = await importsService.rejected(
      session,
      { customerId: customer },
      'IMP-500',
    );
    const iterator = file.chunks[Symbol.asyncIterator]();
    const first = await iterator.next();
    const second = await iterator.next();
    const third = await iterator.next();
    assert.equal(first.done, false);
    assert.equal(second.done, false);
    assert.equal(third.done, false);
    assert.ok(third.value.length > 0);
    await iterator.return();
    await settleStreams();
    assert.deepEqual(
      retainedStreams(),
      [],
      'An interrupted rejected download retains no source reader',
    );
  } finally {
    await cleanupOpenedStreams();
  }
});

test('G14: the new rejected file streams the same bytes as the old download', async () => {
  await seedCompleted();
  const response = await fetch(
    `${origin}/api/devices/imports/IMP-500/rejected`,
    {
      headers: { origin, 'x-csrf-token': session.csrfToken },
    },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(
    response.headers.get('content-disposition'),
    'attachment; filename="device-import-IMP-500-rejected.csv"',
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  const writer = createCsvWriter();
  const headerCells = [...DEVICE_EDIT_TEMPLATE_HEADERS, 'Row', 'Reason'];
  const row4 = DEVICE_EDIT_TEMPLATE_HEADERS.map((_, index) =>
    index === 0 ? 'bad-4' : index === 1 ? 'SN-4' : index === 2 ? '=1+1' : '',
  );
  const row5 = DEVICE_EDIT_TEMPLATE_HEADERS.map((_, index) =>
    index === 0 ? 'dev5' : index === 1 ? 'SN-5' : '',
  );
  const expected =
    writer.start() +
    writer.row(headerCells) +
    writer.row(
      [
        ...row4,
        '4',
        'Device ID must identify one device.; The Device ID is unknown.',
      ].map((cell) => deviceEditEscapeCell(cell)),
    ) +
    writer.row(
      [...row5, '5', 'The model is unknown.'].map((cell) =>
        deviceEditEscapeCell(cell),
      ),
    );
  assert.equal(bytes.toString('utf8'), expected);
  assert.match(bytes.toString('utf8'), /\t=1\+1/);
});

const importRowOf = (cells) =>
  DEVICE_EDIT_TEMPLATE_HEADERS.map((_, index) => cells[index] ?? '');
const importFileOf = (rows) => {
  const writer = createCsvWriter();
  return writer.start() + rows.map((row) => writer.row(row)).join('');
};
/** The rejected file of a completed job. Its upload holds these rows, and each one has a reason. */
const rejectedFile = async (rows, reasons) => {
  const { jobId, executionId } = await seedCompleted();
  const replace = async (file, write) => {
    await rm(path.join(dir, 'jobs', file), { force: true });
    await write(file);
  };
  await replace(uploadPath(jobId), (file) =>
    activeStore.write(
      file,
      Buffer.from(importFileOf([DEVICE_EDIT_TEMPLATE_HEADERS, ...rows])),
      MAX,
    ),
  );
  await replace(batchPath(jobId, executionId, 'readSource', 0), (file) =>
    writeSourceRecords(
      file,
      reasons.map((reason, index) => ({
        k: 'rejected',
        row: index + 2,
        deviceIdCell: 'dev3',
        reasons: [
          {
            column: 'Organization unit',
            submittedValue: rows[index][8],
            reason,
          },
        ],
      })),
    ),
  );
  const response = await fetch(
    `${origin}/api/devices/imports/IMP-500/rejected`,
    { headers: { origin, 'x-csrf-token': session.csrfToken } },
  );
  assert.equal(response.status, 200);
  return Buffer.from(await response.arrayBuffer()).toString('utf8');
};

test('the rejected file holds no later line that can name another device', async () => {
  const planted = '/Nope\ndevice-other,,,DISABLED,\nBack in cart 4';
  const kept = importRowOf({ 0: 'dev3', 7: 'Loaner\nBack in cart 4' });
  const unknown = 'The unit is unknown.';
  // Each cell of the first row holds the planted line, and the reason repeats the unit.
  const file = await rejectedFile(
    [Array(DEVICE_EDIT_TEMPLATE_HEADERS.length).fill(planted), kept],
    [deviceImportUnitRejectionText(planted), unknown],
  );
  const token = '[read only]';
  assert.equal(
    file,
    importFileOf([
      [...DEVICE_EDIT_TEMPLATE_HEADERS, 'Row', 'Reason'],
      [...DEVICE_EDIT_TEMPLATE_HEADERS.map(() => token), '2', token],
      [...kept, '3', unknown],
    ]),
  );
});

for (const [name, first, next, cell = '[read only]'] of [
  ['on a later line', 'x\n=HYPERLINK(A2&A3)\ny', 'none'],
  ...splitFormulas,
  ...quotedFormulas.map((row) => [...row, deviceEditEscapeCell(row[1])]),
])
  test(`Excel runs no formula ${name} in the file of the rejected rows`, async () => {
    const file = await rejectedFile(
      [importRowOf({ 0: 'dev3', 5: first, 6: next })],
      ['The unit is unknown.'],
    );
    assert.deepEqual(runningCells(file.slice(1)), []);
    const [, row] = readCsvFile(file);
    assert.deepEqual(row.slice(5, 7), [cell, next]);
  });

test('a rejected file keeps a formula cell quoted and needs devices:read and visibility', async () => {
  await seedCompleted();
  await reset({ actions: ['devices:write', 'devices:bulk-actions'] });
  await seedCompleted();
  const denied = await request('/api/devices/imports/IMP-500/rejected');
  assert.equal(denied.status, 403);
  await reset();
  headers.set('IMP-501', {
    customerId: customer,
    job_id: '44444444-4444-4444-8444-444444444444',
    display_id: 'IMP-501',
    type: 'deviceImportValidate',
    action: 'sync-changes',
    status: 'completed',
    visible: false,
  });
  const invisible = await request('/api/devices/imports/IMP-501/rejected');
  assert.equal(invisible.status, 404);
  assert.equal(invisible.body.reason, 'job-not-found');
});

// ---------------------------------------------------------------------------
// Plan cancel and revalidate
// ---------------------------------------------------------------------------

test('G15: a new-model plan cancels to revision 2 and answers conflict and expiry', async () => {
  await seedCompleted();
  const cancelled = await post('/api/devices/imports/IMP-500/cancel', {
    planId: '66666666-6666-4666-8666-666666666666',
    planRevision: 1,
  });
  assert.equal(cancelled.status, 201, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.plan.revision, 2);
  assert.equal(cancelled.body.plan.state, 'cancelled');
  assert.deepEqual(cancelled.body.plan.changedBy, {
    id: actor,
    displayName: 'Test person',
  });
  cancelNewResult = {
    outcome: 'conflict',
    plan: { ...cancelNewResult.plan, revision: 2 },
  };
  const conflict = await post('/api/devices/imports/IMP-500/cancel', {
    planId: '66666666-6666-4666-8666-666666666666',
    planRevision: 1,
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.reason, 'plan-conflict');

  cancelNewResult = {
    outcome: 'expired',
    plan: {
      ...cancelNewResult.plan,
      state: 'open',
      expiresAt: at(-HOUR).toISOString(),
    },
  };
  const expired = await post('/api/devices/imports/IMP-500/cancel', {
    planId: '66666666-6666-4666-8666-666666666666',
    planRevision: 1,
  });
  assert.equal(expired.status, 410);
  assert.equal(expired.body.reason, 'plan-expired');

  cancelNewResult = { outcome: 'forbidden' };
  const forbidden = await post('/api/devices/imports/IMP-500/cancel', {
    planId: '66666666-6666-4666-8666-666666666666',
    planRevision: 1,
  });
  assert.equal(forbidden.status, 403);
});

test('R5: accepted, running, and zero-proposal jobs refuse cancel without a plan', async () => {
  const planId = '66666666-6666-4666-8666-666666666666';
  cancelNewResult = { outcome: 'conflict' };
  await seedNew({ status: 'accepted', planValue: null });
  const accepted = await post('/api/devices/imports/IMP-500/cancel', {
    planId,
    planRevision: 1,
  });
  assert.equal(accepted.status, 409, JSON.stringify(accepted.body));
  assert.equal(accepted.body.reason, 'plan-conflict');
  assert.equal(accepted.body.plan, null);
  assert.equal(
    statements.some(({ text }) => text.includes('cc.cancel_import_plan')),
    true,
  );

  await seedNew({
    jobId: '44444444-4444-4444-8444-444444444445',
    displayId: 'IMP-501',
    executionId: '55555555-5555-4555-8555-555555555556',
    status: 'running',
    planValue: null,
  });
  const running = await post('/api/devices/imports/IMP-501/cancel', {
    planId,
    planRevision: 1,
  });
  assert.equal(running.status, 409, JSON.stringify(running.body));
  assert.equal(running.body.reason, 'plan-conflict');
  assert.equal(running.body.plan, null);

  const seeded = await seedCompleted({
    jobId: '44444444-4444-4444-8444-444444444446',
    displayId: 'IMP-502',
    executionId: '55555555-5555-4555-8555-555555555557',
    status: 'completed-with-errors',
    planValue: null,
  });
  await writeJsonReplace(resultsPath(seeded.jobId, seeded.executionId), {
    outputs: {
      ...outputs,
      counts: {
        rows: 1,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 1,
      },
    },
  });
  statements.length = 0;
  const zero = await post('/api/devices/imports/IMP-502/cancel', {
    planId,
    planRevision: 1,
  });
  assert.equal(zero.status, 409, JSON.stringify(zero.body));
  assert.equal(zero.body.reason, 'plan-conflict');
  assert.equal(zero.body.plan, null);
  const cancelStatement = statements.find(({ text }) =>
    text.includes('cc.cancel_import_plan'),
  );
  assert.ok(cancelStatement !== undefined);
  assert.equal(
    cancelStatement.values[4],
    '00000000-0000-0000-0000-000000000000',
  );
});

test('G17: revalidate names the old source path and the requester current status permissions', async () => {
  const seeded = await seedCompleted();
  await reset({ statusActions: [] });
  headers.set('IMP-500', {
    customerId: customer,
    job_id: seeded.jobId,
    display_id: 'IMP-500',
    type: 'deviceImportValidate',
    action: 'sync-changes',
    status: 'completed',
    visible: true,
  });
  newJobs.set('IMP-500', {
    jobId: seeded.jobId,
    displayId: 'IMP-500',
    visible: true,
    action: 'sync-changes',
    execution: {
      executionId: seeded.executionId,
      status: 'completed',
      finishedAt: at().toISOString(),
    },
    plan: null,
  });
  await activeStore.write(
    uploadPath(seeded.jobId),
    Buffer.from(uploadCsv),
    MAX,
  );
  await writeJson(jobConfigPath(seeded.jobId), {
    type: 'deviceImportValidate',
    jobId: seeded.jobId,
    customerId: customer,
    options: {
      mode: 'sync-changes',
      source: {
        type: 'csv',
        path: uploadPath(seeded.jobId),
        name: 'devices.csv',
        sizeBytes: 1234,
      },
      statusPermissions: ['disable', 'reenable', 'deprovision'],
    },
    data: { devices: [] },
  });
  const answer = await post('/api/devices/imports/IMP-500/revalidate', {});
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.equal(answer.body.name, 'devices.csv');
  assert.equal(answer.body.sizeBytes, 1234);
  assert.equal(created.length, 1);
  assert.equal(created[0].values[7], null);
  const newJobId = answer.body.jobId;
  assert.notEqual(newJobId, seeded.jobId);
  const config = await activeStore.readJson(jobConfigPath(newJobId), MAX);
  assert.equal(config.options.source.path, uploadPath(seeded.jobId));
  assert.deepEqual(config.options.statusPermissions, []);
});

test('G17: revalidate of a typeless job answers 404 job-not-found and a missing upload answers 410 source-expired', async () => {
  await seedTypeless();
  const typeless = await post('/api/devices/imports/IMP-001/revalidate', {});
  assert.equal(typeless.status, 404);
  assert.deepEqual(typeless.body, { reason: 'job-not-found' });
  assert.equal(created.length, 0);

  await reset();
  await seedNew();
  const gone = await post('/api/devices/imports/IMP-500/revalidate', {});
  assert.equal(gone.status, 410);
  assert.deepEqual(gone.body, { reason: 'source-expired' });
});

// ---------------------------------------------------------------------------
// Coexistence and interim Execute
// ---------------------------------------------------------------------------

test('G5: a typeless import row answers 404 job-not-found on the report, the rejected download, the plan cancel, and the revalidate', async () => {
  await seedTypeless();
  const reportAnswer = await request(
    '/api/devices/imports/IMP-001/report?view=proposed',
  );
  assert.equal(reportAnswer.status, 404);
  assert.deepEqual(reportAnswer.body, { reason: 'job-not-found' });
  assert.equal(
    statements.some(({ text }) => /FROM cc\.jobs j\s+JOIN cc\./.test(text)),
    false,
    'A typeless report reads no old-model detail join.',
  );

  const file = await request('/api/devices/imports/IMP-001/rejected');
  assert.equal(file.status, 404);
  assert.deepEqual(file.body, { reason: 'job-not-found' });

  const cancel = await post('/api/devices/imports/IMP-001/cancel', {
    planId: '66666666-6666-4666-8666-666666666666',
    planRevision: 1,
  });
  assert.equal(cancel.status, 404);
  assert.deepEqual(cancel.body, { reason: 'job-not-found' });

  const revalidate = await post('/api/devices/imports/IMP-001/revalidate', {});
  assert.equal(revalidate.status, 404);
  assert.deepEqual(revalidate.body, { reason: 'job-not-found' });
  assert.equal(
    statements.some(({ text }) => text.includes('cancel_import_plan')),
    false,
    'A typeless row reaches no plan function.',
  );
});

test('Execute of a new-model IMP job reads its plan outputs and answers 503 when results.json is missing', async () => {
  await reset({
    actions: [
      'devices:read',
      'devices:write',
      'devices:bulk-actions',
      'devices:status',
      'devices:deprovision',
    ],
  });
  await seedNew();
  const answer = await post('/api/devices/imports/IMP-500/execute', {
    planId: '66666666-6666-4666-8666-666666666666',
    planRevision: 1,
    typedPhrase: null,
  });
  assert.equal(answer.status, 503, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'job-store-unavailable' });
});

// ---------------------------------------------------------------------------
// Visibility and permissions
// ---------------------------------------------------------------------------

test('another customer, an invisible job, and a foreign display prefix read 404', async () => {
  await seedCompleted({ customerId: otherCustomer, jobVisible: true });
  const foreign = await request(
    '/api/devices/imports/IMP-500/report?view=proposed',
  );
  assert.equal(foreign.status, 404);
  assert.deepEqual(foreign.body, { reason: 'job-not-found' });

  await reset();
  await seedCompleted({ jobVisible: false });
  const invisible = await request(
    '/api/devices/imports/IMP-500/report?view=proposed',
  );
  assert.equal(invisible.status, 404);

  await reset();
  const before = statements.length;
  const wrongPrefix = await request(
    '/api/devices/imports/EXP-001/report?view=proposed',
  );
  assert.equal(wrongPrefix.status, 404);
  assert.equal(
    statements.length,
    before,
    'A foreign display prefix reads no job.',
  );
});

test('the report, rejected file, cancel, and revalidate ask the import permissions', async () => {
  await seedCompleted();
  for (const actions of [
    ['devices:write', 'devices:bulk-actions'],
    ['devices:read', 'devices:bulk-actions'],
    ['devices:read', 'devices:write'],
  ]) {
    await reset({ actions });
    await seedCompleted();
    const reportAnswer = await request(
      '/api/devices/imports/IMP-500/report?view=proposed',
    );
    assert.equal(reportAnswer.status, 403, JSON.stringify(reportAnswer.body));
    const cancelAnswer = await post('/api/devices/imports/IMP-500/cancel', {
      planId: '66666666-6666-4666-8666-666666666666',
      planRevision: 1,
    });
    assert.equal(cancelAnswer.status, 403, JSON.stringify(cancelAnswer.body));
    const revalidateAnswer = await post(
      '/api/devices/imports/IMP-500/revalidate',
      {},
    );
    assert.equal(
      revalidateAnswer.status,
      403,
      JSON.stringify(revalidateAnswer.body),
    );
  }
});

const scopedCoverage = [
  'devices:read',
  'devices:write',
  'devices:bulk-actions',
  'devices:commands',
  'devices:wipe',
  'devices:status',
  'devices:deprovision',
  'devices:export',
  'users:read',
  'users:write',
  'users:bulk-actions',
  'users:reset-password',
  'users:export',
  'users:schema-manage',
  'jobs:read',
  'jobs:manage',
].map((action) => ({ action, coverage: 'scoped' }));

test('a scoped person with every asset action and no grant passes each import route', async () => {
  await reset();
  realAuthorize = true;
  session.identity.grants = [];
  session.identity.assetCoverage = scopedCoverage;
  await seedCompleted();
  checks = [];
  authorizeAudit = [];
  const answers = [
    await upload(uploadQuery, csv),
    await post('/api/devices/imports/drive', {
      mode: 'sync-changes',
      fileId: 'fixture-file',
      tabId: 0,
    }),
    await request('/api/devices/imports/IMP-500/report?view=proposed'),
    await request('/api/devices/imports/IMP-500/rejected'),
    await post('/api/devices/imports/IMP-500/cancel', {
      planId: '66666666-6666-4666-8666-666666666666',
      planRevision: 1,
    }),
    await post('/api/devices/imports/IMP-500/revalidate', {}),
  ];
  assert.deepEqual(
    answers.map((answer) => answer.status),
    [201, 201, 200, 200, 201, 201],
    JSON.stringify(answers.map((answer) => answer.body)),
  );
  const three = ['devices:read', 'devices:write', 'devices:bulk-actions'];
  assert.deepEqual(checks, [
    ...three,
    ...three,
    ...three,
    'devices:read',
    ...three,
    ...three,
  ]);
  assert.equal(authorizeAudit.length, 0);
});

test('a scoped person without one import action gets 403 with one access-denied row from each import route', async () => {
  const three = ['devices:read', 'devices:write', 'devices:bulk-actions'];
  const routeCalls = [
    {
      name: 'upload',
      actions: three,
      call: () => upload(uploadQuery, csv),
      seed: seedCompleted,
    },
    {
      name: 'drive',
      actions: three,
      call: () =>
        post('/api/devices/imports/drive', {
          mode: 'sync-changes',
          fileId: 'fixture-file',
          tabId: 0,
        }),
      seed: seedCompleted,
    },
    {
      name: 'report',
      actions: three,
      call: () => request('/api/devices/imports/IMP-500/report?view=proposed'),
      seed: seedCompleted,
    },
    {
      name: 'cancel',
      actions: three,
      call: () =>
        post('/api/devices/imports/IMP-500/cancel', {
          planId: '66666666-6666-4666-8666-666666666666',
          planRevision: 1,
        }),
      seed: seedCompleted,
    },
    {
      name: 'revalidate',
      actions: three,
      call: () => post('/api/devices/imports/IMP-500/revalidate', {}),
      seed: seedCompleted,
    },
    {
      name: 'execute',
      actions: three,
      call: () =>
        post('/api/devices/imports/IMP-500/execute', {
          planId: '66666666-6666-4666-8666-666666666666',
          planRevision: 1,
          typedPhrase: null,
        }),
      seed: seedNew,
    },
    {
      name: 'execute status action',
      actions: ['devices:status', 'devices:deprovision'],
      call: () =>
        post('/api/devices/imports/IMP-500/execute', {
          planId: '66666666-6666-4666-8666-666666666666',
          planRevision: 1,
          typedPhrase: null,
        }),
      seed: seedNew,
      needsThree: true,
      sequence: [
        'devices:read',
        'devices:write',
        'devices:bulk-actions',
        'devices:status',
        'devices:status',
        'devices:deprovision',
      ],
    },
    {
      name: 'rejected',
      actions: ['devices:read'],
      call: () => request('/api/devices/imports/IMP-500/rejected'),
      seed: seedCompleted,
    },
  ];
  for (const route of routeCalls) {
    for (const missing of route.actions) {
      await reset();
      realAuthorize = true;
      session.identity.grants = [];
      session.identity.assetCoverage = scopedCoverage.filter(
        (entry) => entry.action !== missing,
      );
      await route.seed();
      checks = [];
      authorizeAudit = [];
      created = [];
      abandoned = [];
      started = [];
      driveCalls.length = 0;
      statements = [];
      writeMaxBytes = [];
      const answer = await route.call();
      assert.equal(
        answer.status,
        403,
        `${route.name} missing ${missing}: ${JSON.stringify(answer.body)}`,
      );
      const correlationId = answer.headers.get('x-correlation-id');
      const expectedChecks = route.sequence ?? route.actions;
      const cut = expectedChecks.indexOf(missing);
      assert.deepEqual(
        checks,
        expectedChecks.slice(0, cut + 1),
        `${route.name} missing ${missing}: action order.`,
      );
      assert.deepEqual(
        authorizeAudit,
        [['access-denied', correlationId, actor, missing]],
        `${route.name} missing ${missing}: one audit row names the action.`,
      );
      assert.equal(created.length, 0, `${route.name}: no new job row.`);
      assert.equal(started.length, 0, `${route.name}: no start.`);
      assert.equal(abandoned.length, 0, `${route.name}: no abandoned job row.`);
      assert.equal(driveCalls.length, 0, `${route.name}: no Drive read.`);
      assert.equal(writeMaxBytes.length, 0, `${route.name}: no file write.`);
      if (!route.needsThree)
        assert.equal(
          statements.length,
          0,
          `${route.name}: no statement ran after the refusal.`,
        );
    }
  }
});

test('a session with all import grants and no coverage gets 403 and writes nothing', async () => {
  await reset();
  realAuthorize = true;
  session.identity.grants = [
    { action: 'devices:read', scope: { kind: 'platform' } },
    { action: 'devices:write', scope: { kind: 'platform' } },
    { action: 'devices:bulk-actions', scope: { kind: 'platform' } },
  ];
  session.identity.assetCoverage = [];
  await seedCompleted();
  checks = [];
  authorizeAudit = [];
  created = [];
  started = [];
  abandoned = [];
  writeMaxBytes = [];
  statements = [];
  driveCalls.length = 0;
  const answers = [
    await upload(uploadQuery, csv),
    await post('/api/devices/imports/drive', {
      mode: 'sync-changes',
      fileId: 'fixture-file',
      tabId: 0,
    }),
  ];
  for (const answer of answers) {
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.equal(created.length, 0);
    assert.equal(started.length, 0);
    assert.equal(abandoned.length, 0);
    assert.equal(driveCalls.length, 0);
    assert.equal(writeMaxBytes.length, 0);
  }
  assert.equal(statements.length, 0);
  assert.deepEqual(
    authorizeAudit.map((entry) => entry[3]),
    ['devices:read', 'devices:read'],
  );
});

test('a scoped person with no grant passes Execute coverage of the recorded status actions', async () => {
  await reset();
  realAuthorize = true;
  session.identity.grants = [];
  session.identity.assetCoverage = scopedCoverage;
  await seedNew();
  checks = [];
  authorizeAudit = [];
  const answer = await post('/api/devices/imports/IMP-500/execute', {
    planId: '66666666-6666-4666-8666-666666666666',
    planRevision: 1,
    typedPhrase: null,
  });
  assert.equal(answer.status, 503, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { reason: 'job-store-unavailable' });
  assert.deepEqual(checks, [
    'devices:read',
    'devices:write',
    'devices:bulk-actions',
    'devices:status',
    'devices:status',
    'devices:deprovision',
  ]);
  assert.equal(authorizeAudit.length, 0);
});

function serialQueries(jobId) {
  return statements.filter(
    ({ text, values }) =>
      text.includes('SELECT device_id,left(serial_number,256)') &&
      values.length === 2 &&
      jobId.length > 0,
  );
}

test('G13: the new-model report pins the counts, refresh, change summary, and all four views', async () => {
  const expiresAt = at(HOUR).toISOString();
  const plan = {
    planId: '66666666-6666-4666-8666-666666666666',
    revision: 1,
    state: 'open',
    expiresAt,
    changedBy: null,
    changedAt: null,
  };
  await seedCompleted({
    planValue: { ...plan, changedByDisplayName: null },
  });
  const base = {
    column: null,
    submittedValue: null,
    reason: null,
    notRun: null,
    jobDisplayId: null,
    operationNumber: null,
    outcome: null,
  };
  const expected = {
    proposed: {
      total: 2,
      lines: [
        {
          ...base,
          row: 2,
          deviceId: 'dev2',
          serialNumber: 'SN-2',
          change: {
            type: 'field',
            field: 'notes',
            operation: 'replace',
            currentValue: 'old',
            newValue: 'new',
          },
        },
        {
          ...base,
          row: 3,
          deviceId: 'dev3',
          serialNumber: 'SN-3',
          change: {
            type: 'status',
            action: 'disable',
            reason: null,
            currentValue: 'ACTIVE',
            newValue: 'DISABLED',
          },
        },
      ],
    },
    failed: { total: 0, lines: [] },
    rejected: {
      total: 3,
      lines: [
        {
          ...base,
          row: 4,
          deviceId: 'bad-4',
          serialNumber: 'SN-4',
          change: null,
          column: 'Device ID',
          submittedValue: 'bad-4',
          reason: 'Device ID must identify one device.',
        },
        {
          ...base,
          row: 4,
          deviceId: 'bad-4',
          serialNumber: 'SN-4',
          change: null,
          column: 'Device ID',
          submittedValue: 'bad-4',
          reason: 'The Device ID is unknown.',
        },
        {
          ...base,
          row: 5,
          deviceId: 'dev5',
          serialNumber: 'SN-5',
          change: null,
          column: 'Model',
          submittedValue: 'X',
          reason: 'The model is unknown.',
        },
      ],
    },
    warnings: {
      total: 2,
      lines: [
        {
          ...base,
          row: null,
          deviceId: null,
          serialNumber: null,
          change: null,
          reason: 'A header column was ignored.',
        },
        {
          ...base,
          row: 3,
          deviceId: 'dev3',
          serialNumber: null,
          change: null,
          reason: 'A change was ignored.',
        },
      ],
    },
  };
  for (const view of ['proposed', 'failed', 'rejected', 'warnings']) {
    const answer = await request(
      `/api/devices/imports/IMP-500/report?view=${view}`,
    );
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.view, view);
    assert.equal(answer.body.page, 0);
    assert.equal(answer.body.pageCount, 1);
    assert.equal(answer.body.total, expected[view].total);
    assert.deepEqual(answer.body.lines, expected[view].lines, view);
    assert.deepEqual(answer.body.counts, {
      rows: 4,
      unchanged: 1,
      noChangeNeeded: 0,
      proposed: 2,
      rejected: 1,
    });
    assert.deepEqual(answer.body.refresh, {
      staleDevicesRead: 2,
      oldestObservedAt: observedAt,
    });
    assert.deepEqual(answer.body.changes, {
      fieldChanges: 1,
      fieldChangeDevices: 1,
      disable: 1,
      reenable: 0,
      deprovision: [],
    });
    assert.deepEqual(answer.body.plan, plan);
  }
});

test('a proposed report page reads only the batches named by the validateRows index', async () => {
  const seeded = await seedNew();
  const changeLine = (value) => ({
    changeType: 'field',
    field: 'notes',
    mode: 'replace',
    currentValue: 'old',
    newValue: value,
  });
  const batches = [
    {
      success: [
        {
          'dev-a': {
            row: 2,
            lines: [changeLine('a1'), changeLine('a2')],
            warnings: [],
            serialNumber: null,
            orgUnitPath: null,
          },
        },
        {
          'dev-b': {
            row: 3,
            lines: [changeLine('b1'), changeLine('b2'), changeLine('b3')],
            warnings: [],
            serialNumber: null,
            orgUnitPath: null,
          },
        },
      ],
      failure: [],
    },
    {
      success: [
        {
          'dev-c': {
            row: 4,
            lines: [
              changeLine('c1'),
              changeLine('c2'),
              changeLine('c3'),
              changeLine('c4'),
            ],
            warnings: [],
            serialNumber: null,
            orgUnitPath: null,
          },
        },
        {
          'dev-d': {
            row: 5,
            lines: [changeLine('d1'), changeLine('d2'), changeLine('d3')],
            warnings: [],
            serialNumber: null,
            orgUnitPath: null,
          },
        },
      ],
      failure: [],
    },
  ];
  await writeJson(resultsPath(seeded.jobId, seeded.executionId), {
    outputs: {
      ...outputs,
      counts: {
        rows: 4,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 4,
        rejected: 0,
      },
      changes: {
        fieldChanges: 12,
        fieldChangeDevices: 4,
        disable: 0,
        reenable: 0,
        deprovision: [],
      },
      warnings: 0,
    },
  });
  const proposedLines = [];
  for (const [batch, document] of batches.entries()) {
    await writeJson(
      batchResultsPath(seeded.jobId, seeded.executionId, 'validateRows', batch),
      document,
    );
    proposedLines.push(proposedLinesOf(document));
  }
  await writeJsonReplace(
    stepIndexPath(seeded.jobId, seeded.executionId, 'validateRows'),
    { version: 1, proposedLines },
  );
  readJsonPaths = [];
  const page = await request(
    '/api/devices/imports/IMP-500/report?view=proposed&page=1',
  );
  assert.equal(page.status, 200, JSON.stringify(page.body));
  assert.equal(page.body.total, 12);
  assert.equal(page.body.pageCount, 2);
  assert.equal(page.body.page, 1);
  assert.deepEqual(
    page.body.lines.map((entry) => [
      entry.row,
      entry.deviceId,
      entry.change.newValue,
    ]),
    [
      [5, 'dev-d', 'd2'],
      [5, 'dev-d', 'd3'],
    ],
  );
  assert.equal(
    readJsonPaths.some((path) =>
      path.endsWith('/validateRows/batchResults0.json'),
    ),
    false,
    'A page past the first batch reads no earlier batch.',
  );
  assert.equal(
    readJsonPaths.some((path) =>
      path.endsWith('/validateRows/batchResults1.json'),
    ),
    true,
    'The page reads the batch named by the index.',
  );
  assert.equal(
    readJsonPaths.some((path) => path.endsWith('/validateRows/index.json')),
    true,
    'The page reads the validateRows index.',
  );
});

test('G19: a report page at 50,000 rows answers under 1,000 ms at p95', async () => {
  const seeded = await seedNew();
  const outputs50k = {
    ...outputs,
    counts: {
      rows: 50_000,
      unchanged: 0,
      noChangeNeeded: 0,
      proposed: 50_000,
      rejected: 0,
    },
    refresh: { staleDevicesRead: 50_000, oldestObservedAt: observedAt },
    changes: {
      fieldChanges: 50_000,
      fieldChangeDevices: 50_000,
      disable: 0,
      reenable: 0,
      deprovision: [],
    },
    warnings: 0,
  };
  await writeJson(resultsPath(seeded.jobId, seeded.executionId), {
    outputs: outputs50k,
  });
  for (let batch = 0; batch < 50; batch += 1) {
    const success = [];
    for (let index = 0; index < 1000; index += 1) {
      const offset = batch * 1000 + index;
      success.push({
        [`dev-${offset}`]: {
          row: offset + 2,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'old',
              newValue: 'new',
            },
          ],
          warnings: [],
          serialNumber: null,
          orgUnitPath: null,
        },
      });
    }
    await writeJson(
      batchResultsPath(seeded.jobId, seeded.executionId, 'validateRows', batch),
      { success, failure: [] },
    );
  }
  await writeValidateRowsIndex(
    seeded,
    Array.from({ length: 50 }, () => 1000),
  );
  const warmUp = await request(
    '/api/devices/imports/IMP-500/report?view=proposed&page=4999',
  );
  assert.equal(warmUp.status, 200, JSON.stringify(warmUp.body));
  const timings = [];
  for (let run = 0; run < 20; run += 1) {
    const startedAt = performance.now();
    const answer = await request(
      '/api/devices/imports/IMP-500/report?view=proposed&page=4999',
    );
    timings.push(performance.now() - startedAt);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.total, 50_000);
    assert.equal(answer.body.page, 4999);
    assert.equal(answer.body.lines.length, 10);
    assert.equal(answer.body.lines[0].row, 49_992);
  }
  timings.sort((left, right) => left - right);
  const p95 = timings[Math.ceil(timings.length * 0.95) - 1];
  if (process.env['CC_G19_TIMING'] !== undefined)
    console.log(`G19 p95 ${p95.toFixed(3)} ms over ${timings.length} requests`);
  assert.ok(p95 < 1000, `The 50,000-row report page p95 is ${p95} ms.`);
});

test('G19 executed plan: a report page at 50,000 rows through CHG facts answers under 1,000 ms at p95', async () => {
  const seeded = await seedNew();
  const applyJobId = '77777777-7777-4777-8777-777777777777';
  const applyExecutionId = '88888888-8888-4888-8888-888888888888';
  const applyDisplayId = 'CHG-900';
  const outputs50k = {
    ...outputs,
    counts: {
      rows: 50_000,
      unchanged: 0,
      noChangeNeeded: 0,
      proposed: 50_000,
      rejected: 0,
    },
    refresh: { staleDevicesRead: 50_000, oldestObservedAt: observedAt },
    changes: {
      fieldChanges: 50_000,
      fieldChangeDevices: 50_000,
      disable: 0,
      reenable: 0,
      deprovision: [],
    },
    warnings: 0,
  };
  await writeJson(resultsPath(seeded.jobId, seeded.executionId), {
    outputs: outputs50k,
  });
  for (let batch = 0; batch < 50; batch += 1) {
    const success = [];
    for (let index = 0; index < 1000; index += 1) {
      const offset = batch * 1000 + index;
      success.push({
        [`dev-${offset}`]: {
          row: offset + 2,
          lines: [
            {
              changeType: 'field',
              field: 'notes',
              mode: 'replace',
              currentValue: 'old',
              newValue: 'new',
            },
          ],
          warnings: [],
          serialNumber: null,
          orgUnitPath: null,
        },
      });
    }
    await writeJson(
      batchResultsPath(seeded.jobId, seeded.executionId, 'validateRows', batch),
      { success, failure: [] },
    );
  }
  await writeValidateRowsIndex(
    seeded,
    Array.from({ length: 50 }, () => 1000),
  );
  const job = newJobs.get(seeded.displayId);
  job.plan = plan({
    state: 'executed',
    revision: 2,
    changedBy: actor,
    changedByDisplayName: 'Test person',
    changedAt: at().toISOString(),
  });
  job.applyJob = {
    jobId: applyJobId,
    displayId: applyDisplayId,
    targetCount: 50_000,
  };
  applyExecutions.set(applyJobId, {
    execution_id: applyExecutionId,
    status: 'completed',
  });
  const devices = [];
  for (let offset = 0; offset < 50_000; offset += 1)
    devices.push({ [`dev-${offset}`]: {} });
  await writeJson(jobConfigPath(applyJobId), {
    type: 'deviceImportApply',
    jobId: applyJobId,
    customerId: customer,
    options: {
      roundSize: 1000,
      import: {
        jobId: seeded.jobId,
        displayId: seeded.displayId,
        planId: plan().planId,
      },
      notRun: {
        'dev-49996': { notes: 'changed-after-validation' },
        'dev-49997': { notes: 'no-change-needed' },
      },
    },
    data: { devices },
    batchSize: 1000,
  });
  await writeJson(
    batchResultsPath(applyJobId, applyExecutionId, 'verifyApiData', 49),
    {
      success: [
        { 'dev-49990': { notes: 'new', observedAt } },
        { 'dev-49991': { notes: 'new', observedAt } },
      ],
      failure: [
        {
          'dev-49992': {
            error: 'unknown',
            googleStatus: null,
            googleReason: null,
            parts: { fields: 'unknown' },
          },
        },
        {
          'dev-49993': {
            error: 'rejected',
            googleStatus: 400,
            googleReason: 'bad',
            parts: { fields: 'rejected' },
          },
        },
        {
          'dev-49994': {
            error: 'cancelled',
            googleStatus: null,
            googleReason: null,
            parts: { fields: 'cancelled' },
          },
        },
        {
          'dev-49995': {
            error: 'rejected',
            googleStatus: 400,
            googleReason: 'bad',
            parts: { fields: 'succeeded', status: 'rejected' },
            applied: { notes: 'new' },
            observedAt,
          },
        },
      ],
    },
  );
  readJsonPaths = [];
  const warmUp = await request(
    '/api/devices/imports/IMP-500/report?view=proposed&page=4999',
  );
  assert.equal(warmUp.status, 200, JSON.stringify(warmUp.body));
  assert.equal(warmUp.body.plan.state, 'executed');
  assert.equal(
    readJsonPaths.some(
      (entry) =>
        entry.includes(applyJobId) && entry.endsWith('/jobConfig.json'),
    ),
    true,
    'The report reads the CHG jobConfig of the executed plan.',
  );
  assert.equal(
    readJsonPaths.some(
      (entry) =>
        entry.includes(applyExecutionId) &&
        entry.endsWith('/verifyApiData/batchResults49.json'),
    ),
    true,
    'The report reads the verify batch of the page through the plan execution.',
  );
  const timings = [];
  for (let run = 0; run < 20; run += 1) {
    const startedAt = performance.now();
    const answer = await request(
      '/api/devices/imports/IMP-500/report?view=proposed&page=4999',
    );
    timings.push(performance.now() - startedAt);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.total, 50_000);
    assert.equal(answer.body.page, 4999);
    assert.equal(answer.body.lines.length, 10);
    assert.deepEqual(
      answer.body.lines.map((line) => [
        line.deviceId,
        line.row,
        line.notRun?.reason ?? null,
        line.jobDisplayId,
        line.operationNumber,
        line.outcome,
      ]),
      [
        ['dev-49990', 49_992, null, 'CHG-900', 49_991, 'succeeded'],
        ['dev-49991', 49_993, null, 'CHG-900', 49_992, 'succeeded'],
        ['dev-49992', 49_994, null, 'CHG-900', 49_993, 'unknown'],
        ['dev-49993', 49_995, null, 'CHG-900', 49_994, 'failed'],
        ['dev-49994', 49_996, null, 'CHG-900', 49_995, 'cancelled'],
        ['dev-49995', 49_997, null, 'CHG-900', 49_996, 'succeeded'],
        ['dev-49996', 49_998, 'changed-after-validation', null, null, null],
        ['dev-49997', 49_999, 'no-change-needed', null, null, null],
        ['dev-49998', 50_000, null, 'CHG-900', 49_999, 'skipped'],
        ['dev-49999', 50_001, null, 'CHG-900', 50_000, 'skipped'],
      ],
    );
  }
  timings.sort((left, right) => left - right);
  const p95 = timings[Math.ceil(timings.length * 0.95) - 1];
  if (process.env['CC_G19_TIMING'] !== undefined)
    console.log(
      `G19 executed p95 ${p95.toFixed(3)} ms over ${timings.length} requests`,
    );
  assert.ok(
    p95 < 1000,
    `The 50,000-row executed-plan report page p95 is ${p95} ms.`,
  );
});
