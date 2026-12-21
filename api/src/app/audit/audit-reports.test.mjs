import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AUDIT_REPORT_DATA_KEYS,
  auditReportJobItemsSchema,
  auditReportReceiptSchema,
  auditReportStartRequestSchema,
} from '@campus/application-contracts';
import { reportPath } from '@campus/job-files';
import {
  AuditReportsService,
  auditReportFileName,
  auditReportJobType,
  buildAuditReportJobItems,
  reportExecutionNumber,
  translateReportError,
} from './audit-reports.ts';

const ACTOR = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const JOB_ID = '33333333-3333-4333-8333-333333333333';
const EXECUTION_ID = '44444444-4444-4444-8444-444444444444';
const CORRELATION_ID = '55555555-5555-4555-8555-555555555555';
const DISPLAY_ID = 'RPT-017';

const isZodError = (error) => error?.name === 'ZodError';

const sessionOf = (id = ACTOR, permissionVersion = 7) => ({
  identity: { id, permissionVersion },
  csrfToken: 'a'.repeat(64),
});

const databaseOf = (answers) => {
  const calls = [];
  return {
    calls,
    connection: {
      query: async (text, values) => {
        calls.push({ text, values });
        const answer = answers[calls.length - 1];
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
  };
};

/** One frozen index row of the entity history read. */
const historyRow = (overrides = {}) => ({
  jobId: randomUUID(),
  executionId: randomUUID(),
  displayId: 'UPD-001',
  type: 'deviceUpdate',
  itemKey: 'device-001',
  batch: null,
  outcome: 'succeeded',
  recordedAt: '2026-12-19T10:00:00.000000Z',
  begunAt: '2026-12-19T09:59:00.000000Z',
  actorId: ACTOR,
  ...overrides,
});

const launchOf = (
  answer = {
    jobId: JOB_ID,
    displayId: DISPLAY_ID,
    kestraExecutionId: 'kestra-1',
  },
) => ({
  inputs: [],
  async start(input) {
    this.inputs.push(input);
    return answer;
  },
});

const filesOf = ({ exists = true, size = 17, readError = null } = {}) => {
  const calls = [];
  const stream = (async function* () {
    yield Buffer.from('report');
  })();
  return {
    calls,
    stream,
    exists: async (path) => {
      calls.push(['exists', path]);
      return typeof exists === 'function' ? exists(path) : exists;
    },
    size: async (path) => {
      calls.push(['size', path]);
      return size;
    },
    openRead: async (path) => {
      calls.push(['openRead', path]);
      if (readError) throw readError;
      return stream;
    },
  };
};

const neverLaunch = {
  calls: 0,
  async start() {
    this.calls += 1;
    throw new Error('The job start is not expected.');
  },
};

const startService = ({
  rows,
  customer = 'C0auditreport',
  launch,
  files,
} = {}) => {
  const database = databaseOf([
    { rows: [{ result: rows }] },
    { rows: [{ customer_id: customer }] },
  ]);
  const service = new AuditReportsService({
    database,
    launch: launch ?? neverLaunch,
    location: '/nonexistent',
    files: files ?? filesOf(),
  });
  return { database, service };
};

test('the report start body parses one device or user request and refuses any other shape', () => {
  const device = { entityType: 'device', entityId: 'device-001' };
  assert.deepEqual(auditReportStartRequestSchema.parse(device), device);
  const user = { entityType: 'user', entityId: 'u'.repeat(200) };
  assert.deepEqual(auditReportStartRequestSchema.parse(user), user);
  for (const refused of [
    {},
    { entityType: 'device' },
    { entityId: 'device-001' },
    { entityType: 'device', entityId: '' },
    { entityType: 'device', entityId: 'd'.repeat(201) },
    { entityType: 'userCategory', entityId: 'device-001' },
    { entityType: 'device', entityId: null },
    { entityType: 'device', entityId: ['d1'] },
    { entityType: 'device', entityId: 'd1', extra: true },
  ])
    assert.throws(
      () => auditReportStartRequestSchema.parse(refused),
      isZodError,
      JSON.stringify(refused),
    );
});

test('the report job item build keys each frozen history row by its ordinal', () => {
  const rows = [
    historyRow({ itemKey: 'device-001' }),
    historyRow({ displayId: 'UPD-002', outcome: 'failed', batch: 4 }),
  ];
  const items = buildAuditReportJobItems(rows);
  assert.deepEqual(items, [{ 0: rows[0] }, { 1: rows[1] }]);
  assert.equal(auditReportJobItemsSchema.safeParse(items).success, true);
  assert.throws(
    () => buildAuditReportJobItems([{ ...rows[0], extra: true }]),
    isZodError,
  );
  assert.throws(
    () => buildAuditReportJobItems([{ ...rows[0], type: 'deviceExport' }]),
    isZodError,
  );
  assert.equal(auditReportJobType('device'), 'deviceChangeReport');
  assert.equal(auditReportJobType('user'), 'userChangeReport');
  assert.equal(AUDIT_REPORT_DATA_KEYS.deviceChangeReport, 'devices');
  assert.equal(AUDIT_REPORT_DATA_KEYS.userChangeReport, 'users');
});

test('the start reads the entity history and starts a device report job with one item per row', async () => {
  const rows = [
    historyRow({
      itemKey: 'device-001',
      recordedAt: '2026-12-19T10:02:00.000000Z',
      begunAt: '2026-12-19T10:01:30.000000Z',
      actorId: null,
    }),
    historyRow({
      jobId: OTHER,
      displayId: 'UPD-002',
      itemKey: 'device-001',
      batch: 3,
      outcome: 'failed',
      recordedAt: '2026-12-19T10:00:00.000000Z',
      begunAt: '2026-12-19T09:59:00.000000Z',
    }),
  ];
  const launch = launchOf();
  const { database, service } = startService({ rows, launch });
  const session = sessionOf();
  const receipt = await service.start(
    session,
    { entityType: 'device', entityId: 'device-001' },
    CORRELATION_ID,
  );
  assert.deepEqual(receipt, { jobId: JOB_ID, displayId: DISPLAY_ID });
  assert.deepEqual(auditReportReceiptSchema.parse(receipt), receipt);
  assert.equal(database.calls.length, 2);
  assert.match(
    database.calls[0].text,
    /SELECT cc\.read_entity_history\(\$1::uuid,\$2::integer,\$3::text,\$4::text\) AS result/,
  );
  assert.deepEqual(database.calls[0].values, [
    ACTOR,
    7,
    'device',
    'device-001',
  ]);
  assert.match(
    database.calls[1].text,
    /SELECT r\.customer_id FROM cc\.audit_reader\(\$1,\$2\) r/,
  );
  assert.deepEqual(database.calls[1].values, [ACTOR, 7]);
  assert.equal(launch.inputs.length, 1);
  const input = launch.inputs[0];
  assert.equal(input.session, session);
  assert.equal(input.customerId, 'C0auditreport');
  assert.equal(input.type, 'deviceChangeReport');
  assert.equal(input.targetCount, 2);
  assert.equal(input.action, null);
  assert.equal(input.targetOrgUnitPaths, null);
  assert.equal(input.correlationId, CORRELATION_ID);
  assert.deepEqual(input.options, {
    entityType: 'device',
    entityId: 'device-001',
  });
  assert.deepEqual(input.data, { devices: buildAuditReportJobItems(rows) });
});

test('the start of a user report uses userChangeReport and the users data key', async () => {
  const rows = [
    historyRow({
      type: 'userAttributeUpdate',
      displayId: 'UAT-004',
      itemKey: 'user-001',
    }),
  ];
  const launch = launchOf();
  const { service } = startService({ rows, launch });
  const session = sessionOf();
  const receipt = await service.start(
    session,
    { entityType: 'user', entityId: 'user-001' },
    CORRELATION_ID,
  );
  assert.deepEqual(receipt, { jobId: JOB_ID, displayId: DISPLAY_ID });
  const input = launch.inputs[0];
  assert.equal(input.type, 'userChangeReport');
  assert.equal(input.targetCount, 1);
  assert.deepEqual(input.data, { users: buildAuditReportJobItems(rows) });
});

test('zero rows answer 409 no-history and start no job', async () => {
  const { database, service } = startService({ rows: [] });
  await assert.rejects(
    () =>
      service.start(
        sessionOf(),
        { entityType: 'device', entityId: 'device-without-history' },
        CORRELATION_ID,
      ),
    (error) => {
      assert.ok(error instanceof ConflictException);
      assert.deepEqual(error.getResponse(), { reason: 'no-history' });
      return true;
    },
  );
  assert.equal(database.calls.length, 1);
});

test('a malformed history row refuses before the connection read and the start', async () => {
  const { database, service } = startService({
    rows: [{ ...historyRow(), displayId: 'RPX-001' }],
  });
  await assert.rejects(
    () =>
      service.start(
        sessionOf(),
        { entityType: 'device', entityId: 'device-001' },
        CORRELATION_ID,
      ),
    isZodError,
  );
  assert.equal(database.calls.length, 1);
});

test('a missing connection after a non-empty history answers 409 connection-required', async () => {
  const launch = launchOf();
  const database = databaseOf([
    { rows: [{ result: [historyRow()] }] },
    { rows: [] },
  ]);
  const service = new AuditReportsService({
    database,
    launch,
    location: '/nonexistent',
    files: filesOf(),
  });
  await assert.rejects(
    () =>
      service.start(
        sessionOf(),
        { entityType: 'device', entityId: 'device-001' },
        CORRELATION_ID,
      ),
    (error) => {
      assert.ok(error instanceof ConflictException);
      assert.deepEqual(error.getResponse(), { reason: 'connection-required' });
      return true;
    },
  );
  assert.equal(launch.inputs.length, 0);
});

test('the report reads map 42501 to 403 forbidden and 22023 to 400 invalid-report', async () => {
  for (const code of ['42501']) {
    const denial = Object.assign(
      new Error('Audit read authority is required.'),
      {
        code,
      },
    );
    const database = databaseOf([denial]);
    const service = new AuditReportsService({
      database,
      launch: neverLaunch,
      location: '/nonexistent',
      files: filesOf(),
    });
    await assert.rejects(
      () =>
        service.start(
          sessionOf(),
          { entityType: 'device', entityId: 'device-001' },
          CORRELATION_ID,
        ),
      (error) => {
        assert.ok(error instanceof ForbiddenException);
        assert.deepEqual(error.getResponse(), { reason: 'forbidden' });
        return true;
      },
    );
    assert.equal(database.calls.length, 1);

    const fileDatabase = databaseOf([denial]);
    const fileService = new AuditReportsService({
      database: fileDatabase,
      launch: neverLaunch,
      location: '/nonexistent',
      files: filesOf(),
    });
    await assert.rejects(
      () => fileService.file(sessionOf(), DISPLAY_ID, undefined),
      (error) => {
        assert.ok(error instanceof ForbiddenException);
        assert.deepEqual(error.getResponse(), { reason: 'forbidden' });
        return true;
      },
    );
    assert.equal(fileDatabase.calls.length, 1);
  }
  const invalid = Object.assign(
    new Error('The entity history request is invalid.'),
    {
      code: '22023',
    },
  );
  assert.throws(
    () => translateReportError(invalid),
    (error) => {
      assert.ok(error instanceof BadRequestException);
      assert.deepEqual(error.getResponse(), { reason: 'invalid-report' });
      return true;
    },
  );
  const fault = Object.assign(new Error('connection reset'), { code: '08006' });
  assert.throws(
    () => translateReportError(fault),
    (error) => error === fault,
  );
  const existing = new BadRequestException({ reason: 'invalid-report' });
  assert.throws(
    () => translateReportError(existing),
    (error) => error === existing,
  );
  // A 42501 from the report execution read itself answers the same 403.
  const executionDenial = Object.assign(
    new Error('Audit read authority is required.'),
    {
      code: '42501',
    },
  );
  const database = databaseOf([
    { rows: [{ customer_id: 'C0auditreport' }] },
    executionDenial,
  ]);
  const service = new AuditReportsService({
    database,
    launch: neverLaunch,
    location: '/nonexistent',
    files: filesOf(),
  });
  await assert.rejects(
    () => service.file(sessionOf(), DISPLAY_ID, undefined),
    (error) => {
      assert.ok(error instanceof ForbiddenException);
      assert.deepEqual(error.getResponse(), { reason: 'forbidden' });
      return true;
    },
  );
});

test('a start refusal maps as translateCreate does', async () => {
  const cases = [
    [
      Object.assign(new Error('refused'), { code: '42501' }),
      ForbiddenException,
      { reason: 'forbidden' },
    ],
    [
      Object.assign(new Error('refused'), {
        code: '22023',
        detail: 'permission-changed',
      }),
      ForbiddenException,
      { reason: 'permission-changed' },
    ],
    [
      Object.assign(new Error('refused'), {
        code: '22023',
        detail: 'job-type-unavailable',
      }),
      ConflictException,
      { reason: 'job-type-unavailable' },
    ],
    [
      Object.assign(new Error('refused'), {
        code: 'P0001',
        detail: 'connection-changed',
      }),
      ConflictException,
      { reason: 'connection-changed' },
    ],
    [
      Object.assign(new Error('refused'), {
        code: 'P0001',
        detail: 'device-sync-running',
      }),
      ConflictException,
      { reason: 'device-sync-running' },
    ],
    [
      Object.assign(new Error('refused'), { code: '08006' }),
      ServiceUnavailableException,
      { reason: 'job-store-unavailable' },
    ],
  ];
  for (const [failure, Type, response] of cases) {
    const database = databaseOf([
      { rows: [{ result: [historyRow()] }] },
      { rows: [{ customer_id: 'C0auditreport' }] },
    ]);
    const service = new AuditReportsService({
      database,
      launch: {
        async start() {
          throw failure;
        },
      },
      location: '/nonexistent',
      files: filesOf(),
    });
    await assert.rejects(
      () =>
        service.start(
          sessionOf(),
          { entityType: 'device', entityId: 'device-001' },
          CORRELATION_ID,
        ),
      (error) => {
        assert.ok(error instanceof Type, `expected ${Type.name}`);
        assert.deepEqual(error.getResponse(), response);
        return true;
      },
    );
  }
});

test('the file route reads the report execution and answers the report file of the named execution', async () => {
  const files = filesOf({ exists: true, size: 23 });
  const database = databaseOf([
    { rows: [{ customer_id: 'C0auditreport' }] },
    {
      rows: [
        {
          result: {
            jobId: JOB_ID,
            visible: true,
            folder: JOB_ID,
            execution: {
              number: 2,
              executionId: EXECUTION_ID,
              status: 'completed',
            },
          },
        },
      ],
    },
  ]);
  const service = new AuditReportsService({
    database,
    launch: neverLaunch,
    location: '/nonexistent',
    files,
  });
  const file = await service.file(sessionOf(), DISPLAY_ID, 2);
  assert.equal(database.calls.length, 2);
  assert.match(
    database.calls[0].text,
    /SELECT r\.customer_id FROM cc\.audit_reader\(\$1,\$2\) r/,
  );
  assert.deepEqual(database.calls[0].values, [ACTOR, 7]);
  assert.match(
    database.calls[1].text,
    /SELECT cc\.read_report_execution\(\$1::uuid,\$2::integer,\$3::text,\$4::text,\$5::integer\) AS result/,
  );
  assert.deepEqual(database.calls[1].values, [
    ACTOR,
    7,
    'C0auditreport',
    DISPLAY_ID,
    2,
  ]);
  const path = reportPath(JOB_ID, EXECUTION_ID);
  assert.deepEqual(files.calls, [
    ['exists', path],
    ['size', path],
    ['openRead', path],
  ]);
  assert.equal(file.name, auditReportFileName(DISPLAY_ID));
  assert.equal(file.name, `change-report-${DISPLAY_ID}.json`);
  assert.equal(file.sizeBytes, 23);
  assert.equal(file.stream, files.stream);
});

test('the file route passes a null execution number when the query omits the execution', async () => {
  const files = filesOf();
  const database = databaseOf([
    { rows: [{ customer_id: 'C0auditreport' }] },
    {
      rows: [
        {
          result: {
            jobId: JOB_ID,
            visible: true,
            folder: JOB_ID,
            execution: {
              number: 1,
              executionId: EXECUTION_ID,
              status: 'completed',
            },
          },
        },
      ],
    },
  ]);
  const service = new AuditReportsService({
    database,
    launch: neverLaunch,
    location: '/nonexistent',
    files,
  });
  const file = await service.file(sessionOf(), DISPLAY_ID, undefined);
  assert.deepEqual(database.calls[1].values, [
    ACTOR,
    7,
    'C0auditreport',
    DISPLAY_ID,
    null,
  ]);
  assert.equal(file.sizeBytes, 17);
});

test('the file route answers 404 for a malformed display id, a missing job, another kind, and a missing file', async () => {
  for (const displayId of ['EXP-001', 'RPT-001x', '', 'rpt-001']) {
    const database = databaseOf([]);
    const files = filesOf();
    const service = new AuditReportsService({
      database,
      launch: neverLaunch,
      location: '/nonexistent',
      files,
    });
    await assert.rejects(
      () => service.file(sessionOf(), displayId, undefined),
      (error) => {
        assert.ok(error instanceof NotFoundException);
        assert.deepEqual(error.getResponse(), { reason: 'job-not-found' });
        return true;
      },
    );
    assert.equal(database.calls.length, 0);
    assert.deepEqual(files.calls, []);
  }

  const cases = [
    [
      'export job',
      [
        { rows: [{ customer_id: 'C0auditreport' }] },
        { rows: [{ result: null }] },
      ],
      { reason: 'job-not-found' },
      2,
    ],
    ['no connection', [{ rows: [] }], { reason: 'job-not-found' }, 1],
    [
      'no execution',
      [
        { rows: [{ customer_id: 'C0auditreport' }] },
        {
          rows: [
            {
              result: {
                jobId: JOB_ID,
                visible: true,
                folder: JOB_ID,
                execution: null,
              },
            },
          ],
        },
      ],
      { reason: 'report-not-found' },
      2,
    ],
    [
      'missing report file',
      [
        { rows: [{ customer_id: 'C0auditreport' }] },
        {
          rows: [
            {
              result: {
                jobId: JOB_ID,
                visible: true,
                folder: JOB_ID,
                execution: {
                  number: 1,
                  executionId: EXECUTION_ID,
                  status: 'completed',
                },
              },
            },
          ],
        },
      ],
      { reason: 'report-not-found' },
      2,
    ],
  ];
  for (const [label, answers, response, callCount] of cases) {
    const database = databaseOf(answers);
    const files = filesOf({ exists: label !== 'missing report file' });
    const service = new AuditReportsService({
      database,
      launch: neverLaunch,
      location: '/nonexistent',
      files,
    });
    await assert.rejects(
      () => service.file(sessionOf(), DISPLAY_ID, undefined),
      (error) => {
        assert.ok(error instanceof NotFoundException, label);
        assert.deepEqual(error.getResponse(), response, label);
        return true;
      },
      label,
    );
    assert.equal(database.calls.length, callCount, label);
  }
});

test('a store fault on the report file answers 503 storage-unavailable', async () => {
  const fault = new Error('the store root is unavailable');
  const database = databaseOf([
    { rows: [{ customer_id: 'C0auditreport' }] },
    {
      rows: [
        {
          result: {
            jobId: JOB_ID,
            visible: true,
            folder: JOB_ID,
            execution: {
              number: 1,
              executionId: EXECUTION_ID,
              status: 'completed',
            },
          },
        },
      ],
    },
  ]);
  const service = new AuditReportsService({
    database,
    launch: neverLaunch,
    location: '/nonexistent',
    files: filesOf({ readError: fault }),
  });
  await assert.rejects(
    () => service.file(sessionOf(), DISPLAY_ID, undefined),
    (error) => {
      assert.ok(error instanceof ServiceUnavailableException);
      assert.deepEqual(error.getResponse(), { reason: 'storage-unavailable' });
      return true;
    },
  );
});

test('the optional execution query takes one positive execution number', () => {
  assert.equal(reportExecutionNumber(undefined), undefined);
  assert.equal(reportExecutionNumber('1'), 1);
  assert.equal(reportExecutionNumber('42'), 42);
  assert.equal(reportExecutionNumber('999999999'), 999999999);
  for (const refused of [
    '',
    '0',
    '01',
    '1.5',
    'abc',
    '-1',
    '1234567890',
    ['1'],
    ['1', '2'],
    1,
    null,
  ])
    assert.throws(
      () => reportExecutionNumber(refused),
      (error) => {
        assert.ok(error instanceof BadRequestException);
        assert.deepEqual(error.getResponse(), { reason: 'invalid-report' });
        return true;
      },
      JSON.stringify(refused),
    );
});
