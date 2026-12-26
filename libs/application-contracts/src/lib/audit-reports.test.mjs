import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  AUDIT_REPORT_BEFORE_LABEL,
  AUDIT_REPORT_DATA_KEYS,
  AUDIT_REPORT_TYPES,
  auditReportFileSchema,
  auditReportItemSchema,
  auditReportJobItemsSchema,
  auditReportReceiptSchema,
  auditReportRowSchema,
  auditReportStartRequestSchema,
  auditReportValueSchema,
} from './audit-reports.ts';

/** One frozen index row of card 12 as the report jobConfig carries it. */
function reportItem(overrides = {}) {
  return {
    jobId: randomUUID(),
    executionId: randomUUID(),
    displayId: 'UPD-001',
    type: 'deviceUpdate',
    itemKey: 'device-001',
    batch: null,
    outcome: 'succeeded',
    recordedAt: '2026-12-19T10:00:00.000000Z',
    begunAt: '2026-12-19T09:59:00.000000Z',
    actorId: randomUUID(),
    ...overrides,
  };
}

/** One report row of the report file. */
function reportRow(overrides = {}) {
  return {
    displayId: 'UPD-001',
    type: 'deviceUpdate',
    actorId: randomUUID(),
    time: '2026-12-19T09:59:00.000000Z',
    outcome: 'succeeded',
    before: {
      label: 'Baseline at job creation',
      values: { annotatedLocation: { state: 'value', value: 'Room 11' } },
    },
    after: { annotatedLocation: { state: 'value', value: 'Room 12' } },
    ...overrides,
  };
}

test('a report item holds the ten frozen index fields of card 12', () => {
  const value = reportItem();
  assert.deepEqual(auditReportItemSchema.parse(value), value);
  assert.equal(
    auditReportItemSchema.safeParse(reportItem({ actorId: null })).success,
    true,
  );
  assert.equal(
    auditReportItemSchema.safeParse({ ...value, extra: true }).success,
    false,
  );
  assert.equal(
    auditReportItemSchema.safeParse(reportItem({ type: 'deviceExport' }))
      .success,
    false,
  );
  assert.equal(
    auditReportItemSchema.safeParse(reportItem({ type: 'userSchemaChange' }))
      .success,
    false,
  );
  assert.equal(
    auditReportItemSchema.safeParse(reportItem({ displayId: 'RPX-001' }))
      .success,
    false,
  );
  assert.equal(
    auditReportItemSchema.safeParse(reportItem({ batch: -1 })).success,
    false,
  );
  assert.equal(
    auditReportItemSchema.safeParse(reportItem({ outcome: 'pending' })).success,
    false,
  );
  const missing = reportItem();
  delete missing.begunAt;
  assert.equal(auditReportItemSchema.safeParse(missing).success, false);
});

test('a report item and a report row hold each outcome of an index row', () => {
  for (const outcome of [
    'succeeded',
    'failed',
    'unknown',
    'expired',
    'skipped',
    'cancelled',
  ]) {
    assert.equal(
      auditReportItemSchema.parse(reportItem({ outcome })).outcome,
      outcome,
    );
    assert.equal(
      auditReportRowSchema.parse(reportRow({ outcome })).outcome,
      outcome,
    );
  }
});

test('the report jobConfig data keys name the frozen rows of both report types', () => {
  assert.deepEqual(AUDIT_REPORT_DATA_KEYS, {
    deviceChangeReport: 'devices',
    userChangeReport: 'users',
  });
});

test('the report jobConfig items are keyed by row ordinal from zero', () => {
  const items = [{ 0: reportItem() }, { 1: reportItem() }];
  assert.deepEqual(auditReportJobItemsSchema.parse(items), items);
  assert.equal(
    auditReportJobItemsSchema.safeParse([{ 1: reportItem() }]).success,
    false,
  );
  assert.equal(
    auditReportJobItemsSchema.safeParse([{ '01': reportItem() }]).success,
    false,
  );
  assert.equal(
    auditReportJobItemsSchema.safeParse([{ 0: reportItem(), 1: reportItem() }])
      .success,
    false,
  );
  assert.equal(
    auditReportJobItemsSchema.safeParse([{ 0: reportItem({ type: 'x' }) }])
      .success,
    false,
  );
  assert.equal(auditReportJobItemsSchema.safeParse({}).success, false);
});

test('each value carries one state and a null value is an actual empty value', () => {
  for (const state of [
    { state: 'value', value: null },
    { state: 'value', value: 'Room 11' },
    { state: 'value', value: { nested: [1, true, null] } },
    { state: 'unavailable' },
    { state: 'notApplicable' },
  ])
    assert.deepEqual(auditReportValueSchema.parse(state), state);
  for (const refused of [
    { state: 'value' },
    { state: 'value', value: undefined },
    { state: 'unavailable', value: null },
    { state: 'notApplicable', value: null },
    { state: 'pending' },
    { state: 'value', value: null, extra: true },
  ])
    assert.equal(auditReportValueSchema.safeParse(refused).success, false);
});

test('a report row holds the seven fields and the job-creation baseline label', () => {
  const value = reportRow();
  const parsed = auditReportRowSchema.parse(value);
  assert.deepEqual(parsed, value);
  assert.equal(parsed.before.label, 'Baseline at job creation');
  assert.equal(AUDIT_REPORT_BEFORE_LABEL, 'Baseline at job creation');
  assert.equal(
    auditReportRowSchema.safeParse(reportRow({ actorId: null })).success,
    true,
  );
  assert.equal(
    auditReportRowSchema.safeParse({
      ...value,
      before: { ...value.before, label: 'Current value' },
    }).success,
    false,
  );
  assert.equal(
    auditReportRowSchema.safeParse({ ...value, extra: true }).success,
    false,
  );
  assert.equal(
    auditReportRowSchema.safeParse({
      ...value,
      after: { annotatedLocation: { state: 'missing' } },
    }).success,
    false,
  );
  const missing = reportRow();
  delete missing.time;
  assert.equal(auditReportRowSchema.safeParse(missing).success, false);
});

test('the report file holds one row per item', () => {
  const rows = [reportRow(), reportRow({ displayId: 'UPD-002' })];
  assert.deepEqual(auditReportFileSchema.parse({ rows }), { rows });
  assert.deepEqual(auditReportFileSchema.parse({ rows: [] }), { rows: [] });
  assert.equal(
    auditReportFileSchema.safeParse({ rows, jobId: randomUUID() }).success,
    false,
  );
  assert.equal(auditReportFileSchema.safeParse(rows).success, false);
  assert.equal(auditReportFileSchema.safeParse({ rows: {} }).success, false);
});

test('the report item and row admit both account action types and their UAC display IDs', () => {
  assert.deepEqual(AUDIT_REPORT_TYPES, [
    'deviceUpdate',
    'deviceStatus',
    'deviceCommand',
    'deviceImportApply',
    'userAttributeUpdate',
    'userAccountAction',
    'userPasswordReset',
    'userImportApply',
  ]);
  for (const type of ['userAccountAction', 'userPasswordReset']) {
    const item = reportItem({
      displayId: 'UAC-001',
      type,
      itemKey: 'user-1',
    });
    assert.deepEqual(auditReportItemSchema.parse(item), item);
    const row = reportRow({
      displayId: 'UAC-001',
      type,
      before: {
        label: 'Baseline at job creation',
        values: { suspended: { state: 'value', value: false } },
      },
      after: { suspended: { state: 'value', value: true } },
    });
    assert.deepEqual(auditReportRowSchema.parse(row), row);
  }
  assert.equal(
    auditReportItemSchema.safeParse(
      reportItem({ displayId: 'UAC-01', type: 'userAccountAction' }),
    ).success,
    false,
  );
  assert.equal(
    auditReportItemSchema.safeParse(reportItem({ type: 'userUnknownAction' }))
      .success,
    false,
  );
});

test('the report start request names one device or one user with a bounded entity id', () => {
  for (const request of [
    { entityType: 'device', entityId: 'device-001' },
    { entityType: 'user', entityId: 'u'.repeat(200) },
  ])
    assert.deepEqual(auditReportStartRequestSchema.parse(request), request);
  for (const refused of [
    {},
    { entityType: 'device' },
    { entityId: 'device-001' },
    { entityType: 'userCategory', entityId: 'device-001' },
    { entityType: 'device', entityId: '' },
    { entityType: 'device', entityId: 'd'.repeat(201) },
    { entityType: 'device', entityId: null },
    { entityType: 'device', entityId: 7 },
    { entityType: 'device', entityId: ['d1', 'd2'] },
    { entityType: 'device', entityId: 'd1', extra: true },
    { entityType: 'device', entityId: 'd1', entity: 'x' },
  ])
    assert.equal(
      auditReportStartRequestSchema.safeParse(refused).success,
      false,
      JSON.stringify(refused),
    );
});

test('the report receipt holds the job id and the RPT display id', () => {
  const receipt = { jobId: randomUUID(), displayId: 'RPT-001' };
  assert.deepEqual(auditReportReceiptSchema.parse(receipt), receipt);
  assert.equal(
    auditReportReceiptSchema.safeParse({
      jobId: randomUUID(),
      displayId: 'RPT-1234',
    }).success,
    true,
  );
  for (const refused of [
    { jobId: receipt.jobId },
    { displayId: receipt.displayId },
    { ...receipt, displayId: 'RPX-001' },
    { ...receipt, jobId: 'not-a-uuid' },
    { ...receipt, extra: true },
  ])
    assert.equal(
      auditReportReceiptSchema.safeParse(refused).success,
      false,
      JSON.stringify(refused),
    );
});
