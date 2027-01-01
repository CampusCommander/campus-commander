import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { after, before, test } from 'node:test';
import { readFileSync } from 'node:fs';
import esbuild from 'esbuild';
import { OrchestrationStartError } from '../orchestration/orchestration-start-error.ts';
import {
  JOB_RESULT_FILE_LIMITS,
  JOB_RESULTS_MAX_BYTES,
} from '@campus/application-contracts';

/**
 * The API start path of the job execution pattern (design 5.3 and 6.4, slice 5 scope item 6).
 *
 * G9  the order is authority and job row, then jobConfig, then the Kestra start
 * G10 jobConfig holds the exact design 5.3 key set and the row batch size
 * G17 the production registry holds no type, and an unregistered type writes nothing
 */

/** Compile the api sources for this test, as the route tests of this folder do. */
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
const { HttpException } = require('@nestjs/common');

const CUSTOMER = 'C0123456';
const ACTOR = '22222222-2222-4222-8222-222222222222';
const CORRELATION = '33333333-3333-4333-8333-333333333333';
const TYPE = 'deviceUpdate';
const WORKFLOW = 'job_execution';
const CREATED_ON = '2026-12-11T15:04:05.000Z';

let module;
let registry;
let root;
const roots = [];

before(async () => {
  [module, registry] = await Promise.all([
    import('../../app/jobs/job-start.ts'),
    import('../../app/jobs/job-workflows.ts'),
  ]);
});

after(async () => {
  for (const folder of roots)
    await rm(folder, { recursive: true, force: true });
});

/** A fresh job root, so one case never reads the files of another. */
async function jobRoot() {
  const folder = await mkdtemp(join(tmpdir(), 'cc-job-start-'));
  roots.push(folder);
  return folder;
}

/** A database double that records one `cc.create_job` call and answers or throws. */
function database(answer, events) {
  const calls = [];
  return {
    calls,
    connection: {
      async query(text, values) {
        calls.push({ text, values });
        events.push('create');
        const result =
          typeof answer === 'function' ? answer(values[3]) : answer;
        if (result instanceof Error) throw result;
        return { rows: [{ result }] };
      },
    },
  };
}

/** The orchestration double of one start. */
function orchestration(events, answer = 'kestra-execution') {
  const calls = [];
  return {
    calls,
    async startJobExecution(input) {
      events.push('start');
      calls.push(input);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

const session = { identity: { id: ACTOR, permissionVersion: 3 } };

/** The answer of `cc.create_job` for one job. */
function created(jobId, over = {}) {
  return {
    jobId,
    displayId: 'UPD-001',
    batchSize: 500,
    createdAt: CREATED_ON,
    batchConcurrency: 4,
    ...over,
  };
}

/** One start against a fresh root. */
async function start(over = {}) {
  const location = over.location ?? (await jobRoot());
  const events = [];
  const jobs = over.database ?? database((jobId) => created(jobId), events);
  const orchestrator = over.orchestration ?? orchestration(events);
  const service = new module.JobStart({
    database: jobs,
    orchestration: orchestrator,
    location,
    installerBatchConcurrency: over.installerBatchConcurrency ?? 6,
    workflows: over.workflows ?? new Map([[TYPE, WORKFLOW]]),
    ...(over.maximumJobConfigBytes === undefined
      ? {}
      : { maximumJobConfigBytes: over.maximumJobConfigBytes }),
  });
  const input = {
    session,
    customerId: CUSTOMER,
    type: over.type ?? TYPE,
    options: { location: 'PS101 - Room 12' },
    data: { devices: [{ 12345: { location: 'Room 11' } }] },
    targetCount: 1,
    targetOrgUnitPaths: ['/Schools/A'],
    correlationId: CORRELATION,
    ...over.input,
  };
  return { service, input, events, jobs, orchestrator, location };
}

/** The jobConfig of one job, or undefined when the file is absent. */
async function jobConfig(location, jobId) {
  try {
    const text = await readFile(
      join(location, 'jobs', jobId, 'jobConfig.json'),
      'utf8',
    );
    return { text, value: JSON.parse(text) };
  } catch (error) {
    assert.equal(error.code, 'ENOENT', error.message);
    return undefined;
  }
}

test('the production registry holds the sync, export, value, directory sync, and full sync types', () => {
  assert.deepEqual(
    [...registry.JOB_WORKFLOWS],
    [
      ['deviceSync', 'job_execution'],
      ['deviceExport', 'job_execution'],
      ['deviceImportValidate', 'job_execution'],
      ['deviceImportApply', 'job_execution'],
      ['userSync', 'job_execution'],
      ['orgUnitSync', 'job_execution'],
      ['userSchemaSync', 'job_execution'],
      ['userSchemaChange', 'job_execution'],
      ['userAttributeUpdate', 'job_execution_poll'],
      ['userAccountAction', 'job_execution_poll'],
      ['userExport', 'job_execution'],
      ['userImportValidate', 'job_execution'],
      ['userImportApply', 'job_execution_poll'],
      ['deviceUpdate', 'job_execution'],
      ['deviceStatus', 'job_execution'],
      ['deviceCommand', 'job_execution_poll'],
      ['deviceChangeReport', 'job_execution'],
      ['userChangeReport', 'job_execution'],
      ['deviceFullSync', 'job_execution'],
      ['userFullSync', 'job_execution'],
    ],
  );
});

test('S5-B5 workflow the user export workflow is job_execution', async () => {
  const { userExportWorkflows } = await import(
    '../users/user-export-workflows.ts'
  );
  assert.ok(
    isDeepStrictEqual(
      [...userExportWorkflows],
      [['userExport', 'job_execution']],
    ),
    'The user export workflow module holds one workflow.',
  );
  assert.equal(registry.JOB_WORKFLOWS.get('userExport'), 'job_execution');
});

test('S5-B8 workflow the user import validation and change workflows are registered', async () => {
  const { userImportWorkflows } = await import(
    '../users/user-import-workflows.ts'
  );
  assert.ok(
    isDeepStrictEqual(
      [...userImportWorkflows],
      [
        ['userImportValidate', 'job_execution'],
        ['userImportApply', 'job_execution_poll'],
      ],
    ),
    'The user import workflow module holds the validation and change workflows.',
  );
  assert.equal(
    registry.JOB_WORKFLOWS.get('userImportValidate'),
    'job_execution',
  );
  // The read-back waits in the poll loop (card S5-B8 scope 7).
  assert.equal(
    registry.JOB_WORKFLOWS.get('userImportApply'),
    'job_execution_poll',
  );
});

test('A8: JobStart.create uses a chosen job ID and otherwise generates one', async () => {
  const chosen = '44444444-4444-4444-8444-444444444444';
  const withId = await start({ input: { jobId: chosen } });
  const answer = await withId.service.start(withId.input);
  assert.equal(answer.jobId, chosen);
  assert.equal(withId.jobs.calls[0].values[3], chosen);
  const generated = await start();
  const other = await generated.service.start(generated.input);
  assert.match(
    other.jobId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
  assert.equal(generated.jobs.calls[0].values[3], other.jobId);
});

test('the registry is a list that one family module extends', async () => {
  const before = registry.JOB_WORKFLOWS.size;
  registry.defineJobWorkflows([['deviceImport', 'job_execution']]);
  assert.equal(registry.JOB_WORKFLOWS.get('deviceImport'), 'job_execution');
  // A second registration of the same type is a programming fault, not a silent override.
  assert.throws(
    () => registry.defineJobWorkflows([['deviceImport', 'job_execution']]),
    /registered twice/,
  );
  const { service, input } = await start({
    type: 'deviceImport',
    workflows: registry.JOB_WORKFLOWS,
  });
  // The start reads the extended list, so a family module needs one import line only.
  const answer = await service.start(input);
  assert.match(answer.jobId, /^[0-9a-f-]{36}$/);
  // This case is the only writer of the production list, so it leaves it as it found it.
  registry.JOB_WORKFLOWS.delete('deviceImport');
  assert.equal(registry.JOB_WORKFLOWS.size, before);
});

test('G17: the entity refresh, the Access follow-up, and the report start call JobStart.start', async () => {
  // Slice 7a makes the sync-by-ID path live, and slice 7b adds the Access follow-up that starts
  // one job of each full sync type. Audit card 14 starts the two report types through the launch
  // of the audit report service. Every other holder names the class for injection only. The
  // device write confirmation runs `create` inside its own transaction and `launch` after the
  // commit (slice 6a), so it does not call the start composition. The user export create runs
  // `create` in its transaction and `launch` after the commit (S5-B5), as the device export does.
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = [];
  const walk = async (folder) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith('.ts')) files.push(path);
    }
  };
  await walk(root);
  const callers = [];
  const starters = [];
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    if (!source.includes('JobStart')) continue;
    const relative = file.slice(root.length);
    if (relative.endsWith('jobs/job-start.ts')) continue;
    // The modules register the provider, and the confirmation switch holds its instance. The device
    // tree controller builds the directory sync from it without a direct start call. The start
    // itself runs through the directory sync and the two sync routes; every other holder only
    // names the class for injection.
    const isModule =
      relative.endsWith('jobs/jobs.module.ts') ||
      relative.endsWith('jobs/job-start.module.ts') ||
      relative.endsWith('devices/devices.module.ts') ||
      relative.endsWith('access/access.module.ts') ||
      relative.endsWith('devices/device-updates.controller.ts');
    const isCaller =
      relative.endsWith('entity-kit/entity-refresh.ts') ||
      relative.endsWith('jobs/directory-sync.ts') ||
      relative.endsWith('devices/devices.service.ts') ||
      relative.endsWith('devices/device-imports.ts') ||
      relative.endsWith('users/user-imports.ts') ||
      relative.endsWith('users/users.service.ts') ||
      relative.endsWith('audit/audit-reports.ts');
    assert.equal(
      /new JobStart|JobStart\.start|\.start\(/.test(source) &&
        !isModule &&
        !isCaller,
      false,
      `${relative} reaches the start path`,
    );
    callers.push(relative);
    if (/jobStart\.start\(/.test(source)) starters.push(relative);
  }
  assert.deepEqual(callers.sort(), [
    'app/access/access.module.ts',
    'app/audit/audit-reports.ts',
    'app/audit/audit.module.ts',
    'app/devices/device-exports.service.ts',
    'app/devices/device-exports.ts',
    'app/devices/device-import-execute.service.ts',
    'app/devices/device-import-execute.ts',
    'app/devices/device-imports.service.ts',
    'app/devices/device-imports.ts',
    'app/devices/device-updates.controller.ts',
    'app/devices/device-write-confirm.ts',
    'app/devices/devices.module.ts',
    'app/devices/devices.service.ts',
    'app/entity-kit/entity-refresh.ts',
    'app/jobs/directory-sync.ts',
    'app/jobs/job-start.module.ts',
    'app/jobs/jobs.module.ts',
    'app/users/user-account-previews.ts',
    'app/users/user-exports.ts',
    'app/users/user-import-execute.ts',
    'app/users/user-imports.ts',
    'app/users/users.module.ts',
    'app/users/users.service.ts',
  ]);
  assert.deepEqual(starters.sort(), [
    'app/devices/devices.service.ts',
    'app/entity-kit/entity-refresh.ts',
    'app/jobs/directory-sync.ts',
    'app/users/users.service.ts',
  ]);
});

test('no workflow of the production registry starts a password reset: 409 job-type-unavailable and no row', async () => {
  const { service, input, events, jobs, location } = await start({
    type: 'userPasswordReset',
    workflows: registry.JOB_WORKFLOWS,
  });
  await assert.rejects(service.start(input), (error) => {
    assert.ok(error instanceof HttpException);
    assert.equal(error.getStatus(), 409);
    assert.deepEqual(error.getResponse(), { reason: 'job-type-unavailable' });
    return true;
  });
  assert.equal(jobs.calls.length, 0, 'The start calls no job function.');
  assert.deepEqual(events, []);
  await assert.rejects(access(join(location, 'jobs')), { code: 'ENOENT' });
});

test('G17: an unregistered type answers 409 and writes nothing', async () => {
  const { service, input, events, jobs, location } = await start({
    type: 'deviceStatus',
  });
  await assert.rejects(service.start(input), (error) => {
    assert.ok(error instanceof HttpException);
    assert.equal(error.getStatus(), 409);
    assert.deepEqual(error.getResponse(), { reason: 'job-type-unavailable' });
    return true;
  });
  assert.equal(
    jobs.calls.length,
    0,
    'An unregistered type calls no job function.',
  );
  assert.deepEqual(events, []);
  await assert.rejects(access(join(location, 'jobs')), { code: 'ENOENT' });
});

test('G9: the job row lands before jobConfig, and jobConfig before the start', async () => {
  const { service, input, events, location } = await start({
    jobId: '11111111-1111-4111-8222-333333333333',
  });
  const answer = await service.start(input);
  const jobId = answer.jobId;
  assert.deepEqual(events, ['create', 'start']);
  const config = await jobConfig(location, jobId);
  assert.ok(config, 'The start wrote jobConfig.');
  // The file carries one JSON document and a trailing newline (design 5.1).
  assert.match(config.text, /\n$/);
  assert.equal(config.text.trimEnd().includes('\n'), false);
});

test('G10: jobConfig holds the exact design 5.3 key set and the row batch size', async () => {
  const { service, input, location } = await start({
    database: database((jobId) => created(jobId, { batchSize: 250 }), []),
  });
  const answer = await service.start(input);
  const { value } = await jobConfig(location, answer.jobId);
  assert.deepEqual(Object.keys(value).sort(), [
    'batchSize',
    'correlationId',
    'createdBy',
    'createdOn',
    'customerId',
    'data',
    'jobId',
    'options',
    'type',
  ]);
  assert.equal(value.type, TYPE);
  assert.equal(value.createdBy, ACTOR);
  assert.equal(value.createdOn, CREATED_ON);
  assert.deepEqual(value.options, { location: 'PS101 - Room 12' });
  assert.deepEqual(value.data, {
    devices: [{ 12345: { location: 'Room 11' } }],
  });
  assert.equal(value.jobId, answer.jobId);
  assert.equal(value.customerId, CUSTOMER);
  // The batch size is the row value, never a constant.
  assert.equal(value.batchSize, 250);
  assert.equal(value.correlationId, CORRELATION);
});

test('S5-B8 dataParts writes a byte-equal jobConfig and its measure equals the file size', async () => {
  const jobId = '11111111-1111-4111-8222-333333333334';
  const data = {
    users: [{ u1: { row: 2, changes: [] } }],
    recorded: { u1: '/Students' },
  };
  const plain = await start({
    database: database(() => created(jobId, { batchSize: 1000 }), []),
    input: { jobId, data },
  });
  await plain.service.start(plain.input);
  const expected = await jobConfig(plain.location, jobId);
  const dataParts = new TextEncoder().encode(JSON.stringify(data));
  const streamed = await start({
    database: database(() => created(jobId, { batchSize: 1000 }), []),
    input: { jobId, data, dataParts },
  });
  await streamed.service.start(streamed.input);
  const actual = await jobConfig(streamed.location, jobId);
  assert.equal(actual.text, expected.text);
  assert.ok(isDeepStrictEqual(actual.value.data, data));
  assert.equal(
    streamed.service.jobConfigBytes(streamed.input, CREATED_ON),
    Buffer.byteLength(actual.text, 'utf8'),
  );
});

test('R4: a supported jobConfig above 64 MiB writes under the shared contract cap', async () => {
  // A supported device confirmation can exceed the old 64 MiB cap: the preview permits long field
  // values and many targets. The writer now takes the shared batch input bound, and the worker
  // reads the same bound (review round 1 R4).
  const wide = 'x'.repeat(65 * 1024 * 1024);
  const { service, input, location } = await start({
    input: {
      data: { devices: [{ d1: { notes: { before: wide, requested: null } } }] },
    },
  });
  assert.equal(service.maximumJobConfigBytes, module.MAXIMUM_JOB_CONFIG_BYTES);
  assert.ok(service.maximumJobConfigBytes > 64 * 1024 * 1024);
  assert.ok(service.jobConfigBytes(input, CREATED_ON) > 64 * 1024 * 1024);
  const answer = await service.start(input);
  const { text, value } = await jobConfig(location, answer.jobId);
  assert.ok(Buffer.byteLength(text, 'utf8') > 64 * 1024 * 1024);
  assert.equal(value.data.devices[0].d1.notes.before.length, wide.length);
});

test('R4a: the capacity measure counts the newline that the store writes', async () => {
  // The store writes `JSON.stringify(value) + '\n'` (`writeJson`). The preflight must measure those
  // exact bytes: with the widest row values (a 36-character job ID, the batch size 1000, the
  // 24-character created time) the answer equals the file size (review round 2 R4a).
  const { service, input, location } = await start({
    database: database((jobId) => created(jobId, { batchSize: 1000 }), []),
  });
  const answer = await service.start(input);
  const { text } = await jobConfig(location, answer.jobId);
  assert.ok(text.endsWith('\n'), 'the store writes the newline');
  assert.equal(answer.jobId.length, 36);
  assert.equal(
    service.jobConfigBytes(input, CREATED_ON),
    Buffer.byteLength(text, 'utf8'),
  );
});

test('R4d: the results bound charges the admitted items against the string capacity', async () => {
  // Review round 4 R4d. The frame serializes the whole results document into one string, so the
  // start measures every admitted item against the string capacity of the runtime. A success
  // entry repeats its item and adds the observation stamp; a failure entry holds the bounded
  // reason strings only, so one item takes the larger of the two shapes.
  const items = [
    { d1: { notes: { before: null, requested: 'New note' } } },
    { d2: { notes: { before: 'Old', requested: 'Newer note' } } },
  ];
  const { service, input } = await start({
    input: { data: { devices: items }, targetCount: items.length },
  });
  assert.equal(module.MAXIMUM_JOB_RESULTS_BYTES, JOB_RESULTS_MAX_BYTES);
  assert.equal(JOB_RESULTS_MAX_BYTES, 2 ** 29 - 24);
  const encoded = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  const expected =
    JOB_RESULT_FILE_LIMITS.envelopeBytes +
    items.reduce(
      (sum, item) =>
        sum +
        Math.max(
          encoded(item) + JOB_RESULT_FILE_LIMITS.successMetadataBytes,
          JOB_RESULT_FILE_LIMITS.failureEntryBytes,
        ),
      0,
    );
  assert.equal(service.resultBytesUpperBound(input), expected);
  // A data object without an item array takes the widest failure entry for every admitted item.
  assert.equal(
    service.resultBytesUpperBound({
      ...input,
      data: {},
      targetCount: 1000,
    }),
    JOB_RESULT_FILE_LIMITS.envelopeBytes +
      1000 * JOB_RESULT_FILE_LIMITS.failureEntryBytes,
  );
  // The reviewer's refusal shape: 50,000 status items whose Google refusal carries the widest
  // reason stay below the capacity, because one failure entry holds the bounded strings only.
  const statusItems = Array.from({ length: 50_000 }, (_, index) => ({
    [`dev-${index}`]: { status: { before: 'ACTIVE' } },
  }));
  assert.ok(
    service.resultBytesUpperBound({
      ...input,
      data: { devices: statusItems },
      targetCount: statusItems.length,
    }) <= module.MAXIMUM_JOB_RESULTS_BYTES,
  );
});

test('a jobConfig above the configured cap answers 503 and starts nothing', async () => {
  // The cap is injectable, so the refusal path stays cheap to exercise. A confirmation checks the
  // same bytes before its commit and answers 413 instead (review round 1 R4).
  const { service, input, events } = await start({
    maximumJobConfigBytes: 256,
  });
  await assert.rejects(service.start(input), (error) => {
    assert.equal(error.getStatus(), 503);
    assert.deepEqual(error.getResponse(), { reason: 'job-store-unavailable' });
    return true;
  });
  assert.deepEqual(events, ['create']);
});

test('the start answers the job, its display ID, and the Kestra execution', async () => {
  const { service, input, jobs } = await start();
  const answer = await service.start(input);
  assert.equal(answer.jobId, jobs.calls[0].values[3]);
  assert.match(answer.jobId, /^[0-9a-f-]{36}$/);
  assert.equal(answer.displayId, 'UPD-001');
  assert.equal(answer.kestraExecutionId, 'kestra-execution');
});

test('the start passes the new job ID and the installer value to cc.create_job', async () => {
  const { service, input, jobs } = await start({
    installerBatchConcurrency: 7,
  });
  const answer = await service.start(input);
  assert.equal(jobs.calls.length, 1);
  const [call] = jobs.calls;
  assert.match(
    call.text,
    /cc\.create_job\(\$1,\$2,\$3,\$4,\$5,\$6,\$7,\$8,\$9,\$10,\$11\)/,
  );
  assert.deepEqual(call.values, [
    ACTOR,
    3,
    CUSTOMER,
    answer.jobId,
    TYPE,
    WORKFLOW,
    1,
    ['/Schools/A'],
    CORRELATION,
    7,
    null,
  ]);
});

test('the start passes the chosen action to cc.create_job and keeps it off jobConfig', async () => {
  const { service, input, jobs, location } = await start({
    input: { action: 'annotated-location' },
  });
  const answer = await service.start(input);
  assert.equal(jobs.calls[0].values[10], 'annotated-location');
  // The action is job metadata of the row, not job data of the file (design 5.3 key set).
  const { value } = await jobConfig(location, answer.jobId);
  assert.equal(Object.hasOwn(value, 'action'), false);
});

test('the start passes the row batch concurrency to the workflow start', async () => {
  const { service, input, orchestrator } = await start({
    database: database((jobId) => created(jobId, { batchConcurrency: 15 }), []),
  });
  const answer = await service.start(input);
  assert.deepEqual(orchestrator.calls, [
    {
      customerId: CUSTOMER,
      jobId: answer.jobId,
      correlationId: CORRELATION,
      batchConcurrency: 15,
      workflow: WORKFLOW,
    },
  ]);
});

test('a refused create answers 403 permission-changed and leaves no file', async () => {
  const refusal = Object.assign(new Error('refused'), {
    code: '22023',
    detail: 'permission-changed',
  });
  const { service, input, events, location } = await start({
    database: database(refusal, []),
  });
  await assert.rejects(service.start(input), (error) => {
    assert.equal(error.getStatus(), 403);
    assert.deepEqual(error.getResponse(), { reason: 'permission-changed' });
    return true;
  });
  assert.deepEqual(events, []);
  await assert.rejects(access(join(location, 'jobs')), { code: 'ENOENT' });
});

test('a changed connection answers the existing 409 connection-changed (R9)', async () => {
  const refusal = Object.assign(new Error('The Google connection changed.'), {
    code: 'P0001',
    detail: 'connection-changed',
  });
  const { service, input, events } = await start({
    database: database(refusal, []),
  });
  await assert.rejects(service.start(input), (error) => {
    assert.equal(error.getStatus(), 409);
    assert.deepEqual(error.getResponse(), { reason: 'connection-changed' });
    return true;
  });
  assert.deepEqual(events, []);
});

test('a type without a row answers 409 job-type-unavailable', async () => {
  const refusal = Object.assign(new Error('unavailable'), {
    code: '22023',
    detail: 'job-type-unavailable',
  });
  const { service, input, events } = await start({
    database: database(refusal, []),
  });
  await assert.rejects(service.start(input), (error) => {
    assert.equal(error.getStatus(), 409);
    assert.deepEqual(error.getResponse(), { reason: 'job-type-unavailable' });
    return true;
  });
  assert.deepEqual(events, []);
});

test('a failed jobConfig write answers 503 job-store-unavailable and starts nothing', async () => {
  const { service, input, events } = await start({
    location: join(tmpdir(), 'no-such-job-root-cc'),
  });
  await assert.rejects(service.start(input), (error) => {
    assert.equal(error.getStatus(), 503);
    assert.deepEqual(error.getResponse(), { reason: 'job-store-unavailable' });
    return true;
  });
  assert.deepEqual(events, ['create']);
});

test('a failed Kestra start answers 503 orchestration-unavailable', async () => {
  const failure = new Error('kestra down');
  const { service, input, jobs, location } = await start({
    database: database((jobId) => created(jobId), []),
    orchestration: orchestration([], failure),
  });
  await assert.rejects(service.start(input), (error) => {
    assert.equal(error.getStatus(), 503);
    assert.deepEqual(error.getResponse(), {
      reason: 'orchestration-unavailable',
    });
    return true;
  });
  // The job row and jobConfig stay, and the row holds no execution (open point 2).
  assert.equal(jobs.calls.length, 1);
  const jobId = jobs.calls[0].values[3];
  assert.ok(await jobConfig(location, jobId), 'The start wrote jobConfig.');
});

test('a definite orchestration refusal marks the row abandonable and keeps 503', async () => {
  const failure = new OrchestrationStartError(true);
  const { service, input, jobs } = await start({
    database: database((jobId) => created(jobId), []),
    orchestration: orchestration([], failure),
  });
  await assert.rejects(service.start(input), (error) => {
    assert.equal(error.getStatus(), 503);
    assert.deepEqual(error.getResponse(), {
      reason: 'orchestration-unavailable',
    });
    assert.equal(
      error instanceof module.DefiniteOrchestrationUnavailable,
      true,
    );
    return true;
  });
  assert.equal(jobs.calls.length, 1);
});

test('an uncertain orchestration answer keeps 503 without the definite marker', async () => {
  const failure = new OrchestrationStartError(false);
  const { service, input } = await start({
    database: database((jobId) => created(jobId), []),
    orchestration: orchestration([], failure),
  });
  await assert.rejects(service.start(input), (error) => {
    assert.equal(error.getStatus(), 503);
    assert.deepEqual(error.getResponse(), {
      reason: 'orchestration-unavailable',
    });
    assert.equal(
      error instanceof module.DefiniteOrchestrationUnavailable,
      false,
      'a timeout or a 5xx answer keeps the accepted row (owner answer 3)',
    );
    return true;
  });
});

test('a malformed target count answers 400 before any call', async () => {
  const { service, input, jobs } = await start({
    input: { targetCount: 0 },
  });
  await assert.rejects(service.start(input), (error) => {
    assert.equal(error.getStatus(), 400);
    return true;
  });
  assert.equal(jobs.calls.length, 0);
});
