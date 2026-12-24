import assert from 'node:assert/strict';
import test from 'node:test';
import {
  auditRecordActionRowSchema,
  auditRecordFilterSchema,
  auditRecordJobRowSchema,
  auditRecordPageSchema,
  auditRecordRowSchema,
} from './audit-records.ts';

const jobId = '0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0';
const executionId = '1a2b3c4d-5e6f-4081-92a3-b4c5d6e7f809';
const principalId = '2b3c4d5e-6f70-4192-a3b4-c5d6e7f80910';
const otherId = '3c4d5e6f-7081-42a3-b4c5-d6e7f8091011';
const correlationId = '4d5e6f70-8192-43b4-a5d6-e7f809101112';
const targetId = '5e6f7081-92a3-44c5-b6e7-f80910111213';
const at = '2026-12-19T10:42:00.123456Z';

const jobRow = {
  kind: 'job',
  id: executionId,
  at,
  jobId,
  displayId: 'UPD-001',
  type: 'deviceUpdate',
  number: 1,
  action: 'update-device-annotations',
  entityType: 'device',
  scope: { kind: 'devices', deviceCount: 3 },
  trigger: 'start',
  owner: { principalId, displayName: 'Review administrator' },
  schedule: null,
  status: 'completed-with-errors',
  succeeded: 2,
  failed: 1,
  unknown: 0,
  expired: 0,
  skipped: 0,
  cancelled: 0,
};

const actionRow = {
  kind: 'action',
  id: correlationId,
  at,
  event: 'role-changed',
  actor: { principalId, displayName: 'Review administrator' },
  targetId,
  targetLabel: 'Device operator',
  detail: null,
  correlationId,
};

const page = {
  rows: [jobRow, actionRow],
  matching: 2,
  nextCursor: null,
  observedAt: '2026-12-19T10:45:00.000Z',
};

test('the filter schema accepts every filter key and entityId alone', () => {
  assert.deepEqual(
    auditRecordFilterSchema.parse({
      source: 'all',
      entityType: 'userCategory',
      entityId: 'device-id',
      from: at,
      to: at,
      owner: [principalId],
      actionType: ['role-changed', 'login-succeeded'],
    }),
    {
      source: 'all',
      entityType: 'userCategory',
      entityId: 'device-id',
      from: at,
      to: at,
      owner: [principalId],
      actionType: ['role-changed', 'login-succeeded'],
    },
  );
  assert.deepEqual(auditRecordFilterSchema.parse({ entityId: '5CDHZNHYAH' }), {
    entityId: '5CDHZNHYAH',
  });
  assert.deepEqual(auditRecordFilterSchema.parse({}), {});
});

test('the filter schema refuses an unknown key and bad values', () => {
  for (const filter of [
    { unknown: true },
    { source: 'other' },
    { entityType: 'school' },
    { entityId: '' },
    { entityId: 'e'.repeat(201) },
    { from: '2026-12-19' },
    { to: 'yesterday' },
    { owner: [] },
    {
      owner: [
        principalId,
        principalId,
        ...Array.from({ length: 99 }, () => otherId),
      ],
    },
    { owner: ['not-a-uuid'] },
    { actionType: [] },
    { actionType: ['not-an-event'] },
    {
      actionType: Array.from({ length: 101 }, () => 'role-changed'),
    },
  ])
    assert.equal(auditRecordFilterSchema.safeParse(filter).success, false);
});

test('the job row schema accepts the row with and without the entity outcome', () => {
  assert.deepEqual(auditRecordJobRowSchema.parse(jobRow), jobRow);
  for (const entityType of ['device', 'user']) {
    assert.equal(
      auditRecordJobRowSchema.safeParse({ ...jobRow, entityType }).success,
      true,
    );
  }
  for (const schedule of [{ displayId: 'SCH-003' }, null]) {
    assert.equal(
      auditRecordJobRowSchema.safeParse({ ...jobRow, schedule }).success,
      true,
    );
  }
  for (const owner of [null, { principalId, displayName: 'Lee Tran' }]) {
    assert.equal(
      auditRecordJobRowSchema.safeParse({ ...jobRow, owner }).success,
      true,
    );
  }
  assert.equal(
    auditRecordJobRowSchema.safeParse({ ...jobRow, type: null }).success,
    true,
  );
  for (const entityOutcome of [
    'succeeded',
    'failed',
    'unknown',
    'expired',
    'skipped',
    'cancelled',
  ]) {
    const parsed = auditRecordJobRowSchema.parse({
      ...jobRow,
      entityOutcome,
    });
    assert.equal(parsed.entityOutcome, entityOutcome);
  }
  // A pending item holds no index row.
  assert.equal(
    auditRecordJobRowSchema.safeParse({ ...jobRow, entityOutcome: 'pending' })
      .success,
    false,
  );
});

test('the job row schema needs each of the six result counts', () => {
  assert.deepEqual(auditRecordJobRowSchema.parse(jobRow), jobRow);
  for (const name of [
    'succeeded',
    'failed',
    'unknown',
    'expired',
    'skipped',
    'cancelled',
  ]) {
    const { [name]: value, ...missing } = jobRow;
    assert.equal(typeof value, 'number', name);
    assert.equal(auditRecordJobRowSchema.safeParse(missing).success, false);
    assert.equal(
      auditRecordJobRowSchema.safeParse({ ...jobRow, [name]: -1 }).success,
      false,
      name,
    );
  }
});

test('the action row schema accepts the row with null actor, target, and detail', () => {
  assert.deepEqual(auditRecordActionRowSchema.parse(actionRow), actionRow);
  for (const row of [
    { ...actionRow, actor: null },
    { ...actionRow, targetId: null, targetLabel: null },
    { ...actionRow, detail: 'deleted' },
    { ...actionRow, detail: 'paused:permission-changed' },
  ])
    assert.equal(auditRecordActionRowSchema.safeParse(row).success, true);
  assert.equal(
    auditRecordActionRowSchema.safeParse({
      ...actionRow,
      event: 'not-an-event',
    }).success,
    false,
  );
});

test('the row union and the page schema accept a mixed page', () => {
  assert.deepEqual(auditRecordRowSchema.parse(jobRow), jobRow);
  assert.deepEqual(auditRecordRowSchema.parse(actionRow), actionRow);
  assert.deepEqual(auditRecordPageSchema.parse(page), page);
  for (const nextCursor of [null, 'abc', 'x'.repeat(1024)]) {
    assert.equal(
      auditRecordPageSchema.safeParse({ ...page, nextCursor }).success,
      true,
    );
  }
  for (const nextCursor of ['', 'x'.repeat(1025), 1]) {
    assert.equal(
      auditRecordPageSchema.safeParse({ ...page, nextCursor }).success,
      false,
    );
  }
  const manyRows = Array.from({ length: 101 }, (_, index) => ({
    ...jobRow,
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  }));
  assert.equal(
    auditRecordPageSchema.safeParse({ ...page, rows: manyRows }).success,
    false,
  );
});

test('each schema refuses an unknown key', () => {
  assert.equal(
    auditRecordFilterSchema.safeParse({ source: 'all', extra: 1 }).success,
    false,
  );
  assert.equal(
    auditRecordJobRowSchema.safeParse({ ...jobRow, extra: 1 }).success,
    false,
  );
  assert.equal(
    auditRecordActionRowSchema.safeParse({ ...actionRow, extra: 1 }).success,
    false,
  );
  assert.equal(
    auditRecordPageSchema.safeParse({ ...page, extra: 1 }).success,
    false,
  );
});

test('the job row schema refuses a bad row field', () => {
  for (const row of [
    { ...jobRow, kind: 'action' },
    { ...jobRow, at: '2026-12-19' },
    { ...jobRow, displayId: 'BAD-001' },
    { ...jobRow, number: 0 },
    { ...jobRow, action: 'other' },
    { ...jobRow, entityType: 'userCategory' },
    { ...jobRow, scope: { kind: 'devices', deviceCount: -1 } },
    { ...jobRow, trigger: 'other' },
    { ...jobRow, owner: { id: principalId, displayName: 'Lee' } },
    { ...jobRow, schedule: { displayId: 'BAD-001' } },
    { ...jobRow, status: 'other' },
    { ...jobRow, succeeded: -1 },
    { ...jobRow, failed: 1.5 },
  ])
    assert.equal(auditRecordJobRowSchema.safeParse(row).success, false);
});
