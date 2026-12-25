import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  auditRecordFilterSchema,
  auditRecordPageSchema,
  auditRecordPersonSchema,
} from '@campus/application-contracts';
import {
  auditFiltersOf,
  auditPeopleQuerySchema,
  auditPeopleSchema,
  auditRecordsQuerySchema,
  AuditRecordsService,
  decodeAuditCursor,
  encodeAuditCursor,
  mapAuditPage,
  translateAuditError,
} from './audit-records.ts';

const ACTOR = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const JOB_ID = '33333333-3333-4333-8333-333333333333';
const EXECUTION_ID = '44444444-4444-4444-8444-444444444444';
const EVENT_ID = '55555555-5555-4555-8555-555555555555';
const CORRELATION_ID = '66666666-6666-4666-8666-666666666666';
const ROLE_ID = '77777777-7777-4777-8777-777777777777';
const AT = '2026-12-19T12:00:00.123456Z';
const TO = '2026-12-19T23:59:59.999999Z';

const sessionOf = (id = ACTOR, permissionVersion = 7) => ({
  identity: { id, permissionVersion },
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

const sqlJobRow = (overrides = {}) => ({
  kind: 'job',
  id: EXECUTION_ID,
  at: AT,
  jobId: JOB_ID,
  displayId: 'REF-013',
  type: 'deviceUpdate',
  number: 1,
  jobKind: 'device-update',
  jobAction: 'annotated-location',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 3 },
  trigger: 'start',
  owner: { principalId: ACTOR, displayName: 'Audit Tester' },
  schedule: null,
  status: 'completed-with-errors',
  succeeded: 2,
  failed: 1,
  unknown: 0,
  expired: 0,
  skipped: 0,
  cancelled: 0,
  ...overrides,
});

const sqlActionRow = (overrides = {}) => ({
  kind: 'action',
  id: EVENT_ID,
  at: AT,
  event: 'role-changed',
  actor: { principalId: ACTOR, displayName: 'Audit Tester' },
  targetId: ROLE_ID,
  targetLabel: 'Audit role',
  detail: null,
  correlationId: CORRELATION_ID,
  ...overrides,
});

const sqlPage = (overrides = {}) => ({
  rows: [sqlJobRow(), sqlActionRow()],
  matching: 2,
  nextCursor: { at: AT, kind: 'action', id: EVENT_ID },
  observedAt: '2026-12-19T12:00:01.123456Z',
  ...overrides,
});

const isZodError = (error) => error?.name === 'ZodError';

const isBadCursor = (error) => {
  assert.ok(error instanceof BadRequestException);
  assert.deepEqual(error.getResponse(), { reason: 'invalid-cursor' });
  return true;
};

test('the query schema parses the filters, repeated values, cursor, and limit', () => {
  const parsed = auditRecordsQuerySchema.parse({
    source: 'all',
    entityType: 'userCategory',
    entityId: 'audit-device-1',
    from: AT,
    to: TO,
    owner: `${ACTOR},${OTHER}`,
    actionType: ['role-changed', 'login-denied'],
    cursor: 'abc',
    limit: '25',
  });
  assert.deepEqual(parsed, {
    source: 'all',
    entityType: 'userCategory',
    entityId: 'audit-device-1',
    from: AT,
    to: TO,
    owner: [ACTOR, OTHER],
    actionType: ['role-changed', 'login-denied'],
    cursor: 'abc',
    limit: 25,
  });
  assert.deepEqual(
    auditRecordsQuerySchema.parse({
      owner: [ACTOR, OTHER],
      actionType: 'role-changed,login-denied',
      limit: 100,
    }),
    {
      owner: [ACTOR, OTHER],
      actionType: ['role-changed', 'login-denied'],
      limit: 100,
    },
  );
  assert.deepEqual(auditRecordsQuerySchema.parse({}), {});
  assert.deepEqual(
    auditRecordsQuerySchema.parse({ owner: ACTOR, actionType: 'login-denied' }),
    { owner: [ACTOR], actionType: ['login-denied'] },
  );
});

test('the query schema refuses unknown keys and out-of-contract values', () => {
  const invalid = [
    { bogus: true },
    { source: 'other' },
    { source: ['jobs', 'actions'] },
    { entityType: 'other' },
    { entityId: '' },
    { entityId: 'e'.repeat(201) },
    { from: 'yesterday' },
    { from: '2026-12-19' },
    { to: '2026-12-19T00:00:00' },
    { owner: '' },
    { owner: ['not-a-uuid'] },
    { owner: Array.from({ length: 101 }, () => ACTOR) },
    { actionType: [] },
    { actionType: 'not-an-event' },
    {
      actionType: Array.from({ length: 101 }, () => 'login-succeeded'),
    },
    { cursor: '' },
    { cursor: 'c'.repeat(1025) },
    { limit: '0' },
    { limit: '101' },
    { limit: 'abc' },
    { limit: ['1', '2'] },
  ];
  for (const input of invalid)
    assert.throws(
      () => auditRecordsQuerySchema.parse(input),
      isZodError,
      JSON.stringify(input),
    );
  const peopleInvalid = [
    { bogus: true },
    { query: 'a'.repeat(201) },
    { limit: '0' },
    { limit: '101' },
    { limit: 'x' },
  ];
  for (const input of peopleInvalid)
    assert.throws(
      () => auditPeopleQuerySchema.parse(input),
      isZodError,
      JSON.stringify(input),
    );
  assert.deepEqual(auditPeopleQuerySchema.parse({}), {});
  assert.deepEqual(
    auditPeopleQuerySchema.parse({ query: 'Maya', limit: '20' }),
    {
      query: 'Maya',
      limit: 20,
    },
  );
});

test('the filter of the query drops cursor and limit and parses with the card 10 contract', () => {
  const input = auditRecordsQuerySchema.parse({
    source: 'jobs',
    entityType: 'device',
    entityId: 'audit-device-1',
    from: AT,
    to: TO,
    owner: [ACTOR],
    actionType: ['role-changed'],
    cursor: 'abc',
    limit: '10',
  });
  const filter = auditFiltersOf(input);
  assert.deepEqual(filter, {
    source: 'jobs',
    entityType: 'device',
    entityId: 'audit-device-1',
    from: AT,
    to: TO,
    owner: [ACTOR],
    actionType: ['role-changed'],
  });
  assert.equal('cursor' in filter, false);
  assert.equal('limit' in filter, false);
  assert.deepEqual(auditRecordFilterSchema.parse(filter), filter);
});

test('the cursor round trip keeps every field and encodes to URL-safe base64', () => {
  const cursors = [
    { at: AT, kind: 'job', id: EXECUTION_ID },
    { at: '2026-12-19T12:00:00.000001+00:00', kind: 'action', id: EVENT_ID },
  ];
  for (const cursor of cursors) {
    const encoded = encodeAuditCursor(cursor);
    assert.match(encoded, /^[A-Za-z0-9_-]+$/);
    assert.ok(encoded.length >= 1 && encoded.length <= 1024);
    assert.deepEqual(decodeAuditCursor(encoded), cursor);
    assert.deepEqual(
      JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')),
      cursor,
    );
  }
  assert.equal(decodeAuditCursor(undefined), null);
});

test('a cursor that fails to decode or match the SQL cursor shape answers 400 invalid-cursor', () => {
  const valid = { at: AT, kind: 'job', id: EXECUTION_ID };
  const encodeRaw = (value) =>
    Buffer.from(
      typeof value === 'string' ? value : JSON.stringify(value),
    ).toString('base64url');
  const bad = [
    '',
    'not base64!',
    'abc',
    `${encodeRaw(valid)}=`,
    encodeRaw('not json'),
    encodeRaw([]),
    encodeRaw({ at: AT, kind: 'job' }),
    encodeRaw({ ...valid, extra: true }),
    encodeRaw({ ...valid, kind: 'other' }),
    encodeRaw({ ...valid, at: 'yesterday' }),
    encodeRaw({ ...valid, id: 'not-a-uuid' }),
  ];
  for (const cursor of bad)
    assert.throws(() => decodeAuditCursor(cursor), isBadCursor, cursor);
});

test('the error map answers 403 for 42501 and 400 for 22023 and keeps other faults', () => {
  const denial = Object.assign(new Error('Audit read authority is required.'), {
    code: '42501',
  });
  assert.throws(
    () => translateAuditError(denial),
    (error) => {
      assert.ok(error instanceof ForbiddenException);
      assert.deepEqual(error.getResponse(), { reason: 'forbidden' });
      return true;
    },
  );
  const invalid = Object.assign(new Error('The audit filter is invalid.'), {
    code: '22023',
  });
  assert.throws(
    () => translateAuditError(invalid),
    (error) => {
      assert.ok(error instanceof BadRequestException);
      assert.deepEqual(error.getResponse(), { reason: 'invalid-audit-filter' });
      return true;
    },
  );
  const fault = Object.assign(new Error('connection lost'), { code: '08006' });
  assert.throws(
    () => translateAuditError(fault),
    (error) => error === fault,
  );
  const existing = new BadRequestException({ reason: 'invalid-cursor' });
  assert.throws(
    () => translateAuditError(existing),
    (error) => error === existing,
  );
});

test('the page mapping derives the public job action with actionOf and keeps the entity outcome only when present', () => {
  const page = mapAuditPage(
    sqlPage({
      rows: [
        sqlJobRow(),
        sqlJobRow({
          id: OTHER,
          jobKind: 'device-command',
          jobAction: 'reboot',
          type: 'deviceCommand',
          entityOutcome: 'failed',
        }),
        sqlJobRow({
          id: CORRELATION_ID,
          jobKind: 'user-schema-change',
          jobAction: 'create-category',
          entityType: 'user',
          type: 'userSchemaChange',
        }),
        sqlJobRow({
          id: ROLE_ID,
          jobKind: 'device-export',
          jobAction: null,
          type: 'deviceExport',
        }),
        sqlActionRow(),
      ],
      matching: 5,
      nextCursor: null,
    }),
  );
  assert.deepEqual(
    page.rows.map((row) => (row.kind === 'job' ? row.action : row.kind)),
    [
      'update-device-annotations',
      'reboot-devices',
      'create-category',
      'export-devices',
      'action',
    ],
  );
  for (const row of page.rows) {
    if (row.kind !== 'job') continue;
    assert.equal('jobKind' in row, false);
    assert.equal('jobAction' in row, false);
  }
  assert.equal(page.rows[0].entityOutcome, undefined);
  assert.equal(page.rows[1].entityOutcome, 'failed');
  assert.equal(page.rows[4].event, 'role-changed');
});

test('the page mapping keeps each of the six result counts and each entity outcome', () => {
  // Each count has its own value, so no count can stand in for another one.
  const counts = {
    succeeded: 1,
    failed: 2,
    unknown: 3,
    expired: 4,
    skipped: 5,
    cancelled: 6,
  };
  const outcomes = Object.keys(counts);
  const page = mapAuditPage(
    sqlPage({
      rows: outcomes.map((entityOutcome) =>
        sqlJobRow({ ...counts, entityOutcome }),
      ),
      matching: outcomes.length,
      nextCursor: null,
    }),
  );
  assert.deepEqual(
    page.rows.map((row) => row.entityOutcome),
    outcomes,
  );
  for (const row of page.rows)
    assert.deepEqual(
      Object.fromEntries(outcomes.map((name) => [name, row[name]])),
      counts,
    );
});

test('the records read calls cc.read_audit_records with the actor, version, filters, cursor, and limit', async () => {
  const cursor = { at: AT, kind: 'action', id: EVENT_ID };
  const encoded = encodeAuditCursor(cursor);
  const database = databaseOf([
    { rows: [{ result: sqlPage({ nextCursor: cursor }) }] },
  ]);
  const service = new AuditRecordsService(database);
  const input = auditRecordsQuerySchema.parse({
    source: 'all',
    from: '2026-12-19T00:00:00Z',
    to: '2026-12-19T23:59:59Z',
    owner: ACTOR,
    actionType: 'role-changed,login-denied',
    cursor: encoded,
    limit: '25',
  });
  const page = await service.records(sessionOf(), input);
  assert.equal(database.calls.length, 1);
  assert.match(
    database.calls[0].text,
    /SELECT cc\.read_audit_records\(\$1::uuid,\$2::integer,\$3::jsonb,\$4::jsonb,\$5::integer\) AS result/,
  );
  assert.equal(database.calls[0].values[0], ACTOR);
  assert.equal(database.calls[0].values[1], 7);
  assert.deepEqual(JSON.parse(database.calls[0].values[2]), {
    source: 'all',
    from: '2026-12-19T00:00:00Z',
    to: '2026-12-19T23:59:59Z',
    owner: [ACTOR],
    actionType: ['role-changed', 'login-denied'],
  });
  assert.deepEqual(JSON.parse(database.calls[0].values[3]), cursor);
  assert.equal(database.calls[0].values[4], 25);
  assert.deepEqual(auditRecordPageSchema.parse(page), page);
  assert.equal(page.matching, 2);
  assert.equal(page.rows.length, 2);
  assert.equal(page.nextCursor, encoded);
  const job = page.rows.find((row) => row.kind === 'job');
  assert.equal(job.action, 'update-device-annotations');
  assert.equal(job.entityType, 'device');
  assert.deepEqual(job.owner, {
    principalId: ACTOR,
    displayName: 'Audit Tester',
  });
  const action = page.rows.find((row) => row.kind === 'action');
  assert.deepEqual(action, {
    kind: 'action',
    id: EVENT_ID,
    at: AT,
    event: 'role-changed',
    actor: { principalId: ACTOR, displayName: 'Audit Tester' },
    targetId: ROLE_ID,
    targetLabel: 'Audit role',
    detail: null,
    correlationId: CORRELATION_ID,
  });
});

test('the records read passes a null cursor and a null limit when the query omits them', async () => {
  const database = databaseOf([
    { rows: [{ result: sqlPage({ nextCursor: null }) }] },
  ]);
  const service = new AuditRecordsService(database);
  const page = await service.records(
    sessionOf(),
    auditRecordsQuerySchema.parse({}),
  );
  assert.equal(database.calls.length, 1);
  assert.deepEqual(JSON.parse(database.calls[0].values[2]), {});
  assert.equal(database.calls[0].values[3], null);
  assert.equal(database.calls[0].values[4], null);
  assert.equal(page.nextCursor, null);
});

test('the records read refuses a bad cursor before it calls the database', async () => {
  const database = databaseOf([]);
  const service = new AuditRecordsService(database);
  await assert.rejects(
    () =>
      service.records(
        sessionOf(),
        auditRecordsQuerySchema.parse({ cursor: 'not-a-cursor' }),
      ),
    isBadCursor,
  );
  assert.equal(database.calls.length, 0);
});

test('the records read maps a database refusal and keeps other faults', async () => {
  const cases = [
    ['42501', ForbiddenException, { reason: 'forbidden' }],
    ['22023', BadRequestException, { reason: 'invalid-audit-filter' }],
  ];
  for (const [code, Type, response] of cases) {
    const refusal = Object.assign(new Error('database refusal'), { code });
    const database = databaseOf([refusal]);
    const service = new AuditRecordsService(database);
    await assert.rejects(
      () => service.records(sessionOf(), auditRecordsQuerySchema.parse({})),
      (error) => {
        assert.ok(error instanceof Type);
        assert.deepEqual(error.getResponse(), response);
        return true;
      },
    );
  }
  const fault = Object.assign(new Error('connection reset'), { code: '08006' });
  const database = databaseOf([fault]);
  const service = new AuditRecordsService(database);
  await assert.rejects(
    () => service.records(sessionOf(), auditRecordsQuerySchema.parse({})),
    (error) => error === fault,
  );
});

test('the records read parses the page with the card 10 contract before the reply', async () => {
  const database = databaseOf([
    {
      rows: [
        { result: sqlPage({ rows: [sqlJobRow({ status: 'not-a-status' })] }) },
      ],
    },
  ]);
  const service = new AuditRecordsService(database);
  await assert.rejects(
    () => service.records(sessionOf(), auditRecordsQuerySchema.parse({})),
    isZodError,
  );
});

test('the people read gates through cc.audit_reader first and answers both owners and actors', async () => {
  const database = databaseOf([
    { rows: [{ customer_id: 'C0auditrecords' }] },
    {
      rows: [
        { id: ACTOR, display_name: 'Maya Chen' },
        { id: OTHER, display_name: 'System Ops' },
      ],
    },
  ]);
  const service = new AuditRecordsService(database);
  const answer = await service.people(
    sessionOf(),
    auditPeopleQuerySchema.parse({ query: 'Ma', limit: '20' }),
  );
  assert.equal(database.calls.length, 2);
  assert.match(
    database.calls[0].text,
    /SELECT r\.customer_id FROM cc\.audit_reader\(\$1,\$2\) r/,
  );
  assert.deepEqual(database.calls[0].values, [ACTOR, 7]);
  assert.match(database.calls[1].text, /cc\.job_executions/);
  assert.match(database.calls[1].text, /cc\.security_events/);
  assert.match(database.calls[1].text, /cc\.application_principals/);
  assert.deepEqual(database.calls[1].values, ['C0auditrecords', 'Ma', 20]);
  assert.deepEqual(answer, {
    people: [
      { principalId: ACTOR, displayName: 'Maya Chen' },
      { principalId: OTHER, displayName: 'System Ops' },
    ],
  });
  assert.equal(auditPeopleSchema.safeParse(answer).success, true);
  for (const person of answer.people)
    assert.equal(auditRecordPersonSchema.safeParse(person).success, true);
});

test('the people read defaults the query to empty and the limit to 100 without a connection customer', async () => {
  const database = databaseOf([
    { rows: [{ customer_id: null }] },
    { rows: [] },
  ]);
  const service = new AuditRecordsService(database);
  const answer = await service.people(
    sessionOf(),
    auditPeopleQuerySchema.parse({}),
  );
  assert.deepEqual(database.calls[1].values, [null, '', 100]);
  assert.deepEqual(answer, { people: [] });
});

test('a refused people read stops before the people query', async () => {
  const denial = Object.assign(new Error('Audit read authority is required.'), {
    code: '42501',
  });
  const database = databaseOf([denial]);
  const service = new AuditRecordsService(database);
  await assert.rejects(
    () => service.people(sessionOf(), auditPeopleQuerySchema.parse({})),
    (error) => {
      assert.ok(error instanceof ForbiddenException);
      assert.deepEqual(error.getResponse(), { reason: 'forbidden' });
      return true;
    },
  );
  assert.equal(database.calls.length, 1);
});
