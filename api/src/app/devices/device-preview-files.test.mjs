import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEVICE_UPDATE_FIELD_LIMITS } from '@campus/application-contracts';
import {
  UserPreviewFiles,
  UserPreviewFileExistsError,
} from '../users/user-preview-files.ts';
import {
  DEVICE_PREVIEW_TARGET_FILE_MAX_BYTES,
  DEVICE_PREVIEW_TARGETS_PER_FILE,
  DevicePreviewFiles,
  devicePreviewJobId,
  targetFileCounts,
} from './device-preview-files.ts';
import { previewFreezeSummary } from './device-updates.ts';
import { userCategoryJobId } from '../users/user-category-plans.ts';

/**
 * The stateless device preview files of slice 6c1 (Rulings 1 and 2, guards G5 and G6). The store
 * is the slice 8a store; this file proves the layout, the write order, write-once, and the page
 * parity of the file pages with the released SQL page.
 */

const previewId = '33333333-3333-4333-8333-333333333333';
const otherPreviewId = '88888888-8888-4888-8888-888888888888';
const actor = '11111111-1111-4111-8111-111111111111';
const customer = 'C0123456';
const digest = 'a'.repeat(64);
const order = [
  'annotatedLocation',
  'annotatedAssetId',
  'annotatedUser',
  'notes',
  'orgUnitPath',
];

async function root() {
  return mkdtemp(join(tmpdir(), 'cc-device-preview-files-'));
}

function updateTargets(count) {
  const dispositions = ['eligible', 'unchanged', 'excluded', 'conflict'];
  return Array.from({ length: count }, (_, index) => {
    const first = dispositions[index % 4];
    const second = dispositions[(index + 1) % 4];
    const fields = [
      {
        field: 'annotatedLocation',
        requestedValue: `Room ${index}`,
        observedValue: 'Room 0',
        baselineValue: 'Room 0',
        disposition: first,
      },
      {
        field: 'notes',
        requestedValue: `Note ${index}`,
        observedValue: null,
        baselineValue: null,
        disposition: second,
      },
    ];
    const disposition = fields.some((field) => field.disposition === 'eligible')
      ? 'eligible'
      : fields.some((field) => field.disposition === 'conflict')
        ? 'conflict'
        : fields.some((field) => field.disposition === 'unchanged')
          ? 'unchanged'
          : 'excluded';
    return {
      ordinal: index,
      deviceId: `d${String(index).padStart(4, '0')}`,
      serialNumber: `SN-${index}`,
      orgUnitPath: '/School A',
      observedAt: '2026-12-12T09:00:00.000Z',
      disposition,
      exclusionReason: disposition === 'excluded' ? 'device-active' : null,
      fields,
    };
  });
}

function actionTargets(count) {
  return Array.from({ length: count }, (_, index) => ({
    ordinal: index,
    deviceId: `d${String(index).padStart(4, '0')}`,
    serialNumber: `SN-${index}`,
    orgUnitPath: '/School A',
    observedStatus: 'ACTIVE',
    observedAt: '2026-12-12T09:00:00.000Z',
    disposition: index % 3 === 0 ? 'excluded' : 'eligible',
    exclusionReason: index % 3 === 0 ? 'device-active' : null,
  }));
}

function updateSummary(targets, extra = {}) {
  return previewFreezeSummary({
    action: 'annotated-location',
    actionVersion: 3,
    deprovisionReason: null,
    changes: [{ field: 'annotatedLocation', mode: 'replace', value: 'Room' }],
    targets,
    outsideAccessCount: 0,
    digest,
    displayId: 'PV-001',
    preparedAt: '2026-12-12T09:55:00.000Z',
    expiresAt: '2026-12-12T10:10:00.000Z',
    createdBy: actor,
    permissionVersion: 1,
    customerId: customer,
    generation: 1,
    scopeRevision: 1,
    refreshJobId: null,
    ...extra,
  });
}

function actionSummary(targets, action = 'reenable') {
  return previewFreezeSummary({
    action,
    actionVersion: 1,
    deprovisionReason: null,
    changes: null,
    targets,
    outsideAccessCount: 0,
    digest,
    displayId: 'PV-001',
    preparedAt: '2026-12-12T09:55:00.000Z',
    expiresAt: '2026-12-12T10:10:00.000Z',
    createdBy: actor,
    permissionVersion: 1,
    customerId: customer,
    generation: 1,
    scopeRevision: 1,
    refreshJobId: null,
  });
}

/** The released SQL update page over the same target array. */
function referenceUpdatePage(targets, { disposition, cursor, limit }) {
  const pageSize = Math.min(Math.max(limit ?? 100, 1), 1000);
  let ordinal = -1;
  let position = -1;
  if (cursor) {
    const parts = cursor.split(':').map(Number);
    if (
      parts.length === 2 &&
      parts.every((part) => Number.isInteger(part) && part >= 0)
    ) {
      [ordinal, position] = parts;
    }
  }
  const rows = [];
  let nextCursor = null;
  for (const target of [...targets].sort((a, b) => a.ordinal - b.ordinal)) {
    const fields = [...target.fields].sort(
      (a, b) => order.indexOf(a.field) - order.indexOf(b.field),
    );
    for (const field of fields) {
      const fieldPosition = order.indexOf(field.field) + 1;
      if (disposition !== undefined && field.disposition !== disposition)
        continue;
      if (target.ordinal < ordinal) continue;
      if (target.ordinal === ordinal && fieldPosition <= position) continue;
      const record = {
        ordinal: target.ordinal,
        deviceId: target.deviceId,
        serialNumber: target.serialNumber,
        orgUnitPath: target.orgUnitPath,
        field: field.field,
        requestedValue: field.requestedValue,
        observedValue: field.observedValue,
        baselineValue: field.baselineValue,
        disposition: field.disposition,
        exclusionReason: target.exclusionReason,
      };
      if (rows.length === pageSize) {
        const previous = rows[rows.length - 1];
        nextCursor = `${previous.ordinal}:${order.indexOf(previous.field) + 1}`;
        return { rows, nextCursor };
      }
      rows.push(record);
    }
  }
  return { rows, nextCursor };
}

/** The released SQL action page over the same target array. */
function referenceActionPage(targets, { disposition, cursor, limit }) {
  const pageSize = Math.min(Math.max(limit ?? 100, 1), 1000);
  const parsed = Number(cursor ?? -1);
  const after = Number.isInteger(parsed) && parsed >= -1 ? parsed : -1;
  const rows = [];
  let nextCursor = null;
  for (const target of [...targets].sort((a, b) => a.ordinal - b.ordinal)) {
    if (disposition !== undefined && target.disposition !== disposition)
      continue;
    if (target.ordinal <= after) continue;
    if (rows.length === pageSize) {
      const previous = rows[rows.length - 1];
      nextCursor = String(previous.ordinal);
      return { rows, nextCursor };
    }
    rows.push(target);
  }
  return { rows, nextCursor };
}

test('a preview writes its target files in order and then its summary', async () => {
  const location = await root();
  try {
    const store = new UserPreviewFiles(location);
    const previews = new DevicePreviewFiles(store);
    const targets = updateTargets(2500);
    const written = await previews.write(
      previewId,
      targets,
      updateSummary(targets),
    );
    const files = (await readdir(join(location, 'previews', previewId))).sort();
    assert.deepEqual(files, [
      'summary.json',
      'targets0.json',
      'targets1.json',
      'targets2.json',
    ]);
    assert.equal(DEVICE_PREVIEW_TARGETS_PER_FILE, 1000);
    assert.equal(written.targetFiles.length, 3);
    assert.deepEqual(
      written.targetFiles.map((file) => file.count),
      [1000, 1000, 500],
    );
    assert.deepEqual((await store.readTargets(previewId, 0)).length, 1000);
    assert.equal((await store.readTargets(previewId, 1)).length, 1000);
    assert.equal((await store.readTargets(previewId, 2)).length, 500);
    assert.equal(await store.readTargets(previewId, 3), null);
    assert.deepEqual(await previews.summary(previewId), written);
    assert.deepEqual(await previews.summary(otherPreviewId), null);
  } finally {
    await rm(location, { recursive: true, force: true });
  }
});

test('a second write of one preview path refuses and keeps the first files', async () => {
  const location = await root();
  try {
    const previews = new DevicePreviewFiles(new UserPreviewFiles(location));
    const targets = updateTargets(10);
    const first = await previews.write(
      previewId,
      targets,
      updateSummary(targets),
    );
    await assert.rejects(
      () => previews.write(previewId, targets, updateSummary(targets)),
      (error) => error.code === 'PREVIEW_FILE_EXISTS',
    );
    assert.deepEqual(await previews.summary(previewId), first);
  } finally {
    await rm(location, { recursive: true, force: true });
  }
});

test('a failed second target write leaves no summary and the preview does not exist', async () => {
  const location = await root();
  try {
    const store = new UserPreviewFiles(location);
    let targetWrites = 0;
    let summaryWrites = 0;
    const fault = {
      writeJson: (id, name, value, maximumBytes) => {
        targetWrites += 1;
        if (targetWrites === 2) throw new Error('The disk is full.');
        return store.writeJson(id, name, value, maximumBytes);
      },
      readJson: (id, name, maximumBytes) =>
        store.readJson(id, name, maximumBytes),
      writeSummary: (id, value) => {
        summaryWrites += 1;
        return store.writeSummary(id, value);
      },
      readSummary: (id) => store.readSummary(id),
    };
    const previews = new DevicePreviewFiles(fault);
    const targets = updateTargets(1500);
    await assert.rejects(
      () => previews.write(previewId, targets, updateSummary(targets)),
      /disk is full/,
    );
    assert.equal(summaryWrites, 0);
    assert.equal(await store.readSummary(previewId), null);
    assert.deepEqual(
      (await readdir(join(location, 'previews', previewId))).sort(),
      ['targets0.json'],
    );
    assert.equal(await previews.summary(previewId), null);
    await assert.rejects(
      () =>
        new DevicePreviewFiles(store).write(
          previewId,
          targets,
          updateSummary(targets),
        ),
      (error) => error instanceof UserPreviewFileExistsError,
    );
  } finally {
    await rm(location, { recursive: true, force: true });
  }
});

test('a filtered update page reads only the files whose counts hold the disposition', async () => {
  const location = await root();
  try {
    const store = new UserPreviewFiles(location);
    const reads = [];
    const tracked = {
      writeSummary: (id, value) => store.writeSummary(id, value),
      readSummary: (id) => store.readSummary(id),
      writeJson: (id, name, value, maximumBytes) =>
        store.writeJson(id, name, value, maximumBytes),
      readJson: async (id, name, maximumBytes) => {
        const match = /^targets(\d+)\.json$/.exec(name);
        if (match) reads.push(Number(match[1]));
        return store.readJson(id, name, maximumBytes);
      },
    };
    const previews = new DevicePreviewFiles(tracked);
    const targets = Array.from({ length: 2500 }, (_, index) => ({
      ordinal: index,
      deviceId: `d${String(index).padStart(4, '0')}`,
      serialNumber: `SN-${index}`,
      orgUnitPath: '/School A',
      observedAt: '2026-12-12T09:00:00.000Z',
      disposition: index >= 1000 && index < 1006 ? 'conflict' : 'eligible',
      exclusionReason: null,
      fields: [
        {
          field: 'notes',
          requestedValue: `Note ${index}`,
          observedValue: null,
          baselineValue: null,
          disposition: index >= 1000 && index < 1006 ? 'conflict' : 'eligible',
        },
      ],
    }));
    const summary = await previews.write(
      previewId,
      targets,
      updateSummary(targets),
    );
    assert.deepEqual(
      summary.targetFiles.map((file) => file.conflicts),
      [0, 6, 0],
    );
    const page = await previews.updatePage(previewId, summary, {
      disposition: 'conflict',
      limit: 100,
    });
    assert.equal(page.rows.length, 6);
    assert.deepEqual(
      reads,
      [1],
      'The two files with no conflict row stay unread.',
    );
  } finally {
    await rm(location, { recursive: true, force: true });
  }
});

test('G6: every update page and cursor equals the released SQL page for 2,500 targets', async () => {
  const location = await root();
  try {
    const previews = new DevicePreviewFiles(new UserPreviewFiles(location));
    const targets = updateTargets(2500);
    const summary = await previews.write(
      previewId,
      targets,
      updateSummary(targets),
    );
    assert.equal(summary.targetFiles.length, 3);
    for (const disposition of [
      undefined,
      'eligible',
      'unchanged',
      'excluded',
      'conflict',
    ]) {
      let cursor;
      let pages = 0;
      for (;;) {
        const expected = referenceUpdatePage(targets, {
          disposition,
          cursor,
          limit: 137,
        });
        const actual = await previews.updatePage(previewId, summary, {
          disposition,
          cursor,
          limit: 137,
        });
        assert.deepEqual(
          actual,
          expected,
          `update page ${pages} of ${disposition ?? 'all'} at ${cursor ?? 'start'}`,
        );
        pages += 1;
        if (actual.nextCursor === null) break;
        cursor = actual.nextCursor;
        assert.ok(pages < 100, 'The cursor pages terminate.');
      }
    }
    assert.deepEqual(
      targetFileCounts(targets).map((file) => file.count),
      [1000, 1000, 500],
    );
  } finally {
    await rm(location, { recursive: true, force: true });
  }
});

test('G6: every status page and cursor equals the released SQL page for 2,500 targets', async () => {
  const location = await root();
  try {
    const previews = new DevicePreviewFiles(new UserPreviewFiles(location));
    const targets = actionTargets(2500);
    const summary = await previews.write(
      previewId,
      targets,
      actionSummary(targets),
    );
    assert.equal(summary.targetFiles.length, 3);
    for (const disposition of [undefined, 'eligible', 'excluded']) {
      let cursor;
      let pages = 0;
      for (;;) {
        const expected = referenceActionPage(targets, {
          disposition,
          cursor,
          limit: 137,
        });
        const actual = await previews.actionPage(previewId, summary, {
          disposition,
          cursor,
          limit: 137,
        });
        assert.deepEqual(
          actual,
          expected,
          `action page ${pages} of ${disposition ?? 'all'} at ${cursor ?? 'start'}`,
        );
        pages += 1;
        if (actual.nextCursor === null) break;
        cursor = actual.nextCursor;
        assert.ok(pages < 100, 'The cursor pages terminate.');
      }
    }
    assert.deepEqual(
      await previews.actionPage(previewId, summary, {
        disposition: 'conflict',
      }),
      { rows: [], nextCursor: null },
    );
  } finally {
    await rm(location, { recursive: true, force: true });
  }
});

test('the derived job ID is the slice 8a version 5 UUID for the preview ID', () => {
  const one = devicePreviewJobId(previewId);
  assert.equal(one, userCategoryJobId(previewId));
  assert.match(
    one,
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.equal(devicePreviewJobId(previewId), one);
  assert.notEqual(devicePreviewJobId(otherPreviewId), one);
  assert.throws(() => devicePreviewJobId('not-a-uuid'), /plan UUID/);
});

test('the target file cap holds a 1,000-target chunk at every accepted bound', () => {
  // A control character serializes to `\u0001`: six bytes per UTF-16 code unit.
  const wide = (units) => '\u0001'.repeat(units);
  const target = {
    ordinal: 99999,
    deviceId: wide(128),
    serialNumber: wide(256),
    orgUnitPath: wide(4096),
    observedAt: '2026-12-12T09:00:00.000Z',
    disposition: 'unchanged',
    exclusionReason: wide(64),
    fields: order.map((field) => ({
      field,
      requestedValue: wide(
        field === 'orgUnitPath' ? 4096 : DEVICE_UPDATE_FIELD_LIMITS[field],
      ),
      observedValue: wide(4096),
      baselineValue: wide(4096),
      disposition: 'unchanged',
    })),
  };
  const bytes = Buffer.byteLength(JSON.stringify(target), 'utf8');
  assert.ok(
    DEVICE_PREVIEW_TARGETS_PER_FILE * (bytes + 1) + 1 <=
      DEVICE_PREVIEW_TARGET_FILE_MAX_BYTES,
    'Repeated observed and baseline values, escaped UTF-8, metadata, commas, and the newline fit.',
  );
});

test('target files write and read with the shared device target cap', async () => {
  const location = await root();
  try {
    const store = new UserPreviewFiles(location);
    const bounds = [];
    const tracked = {
      writeSummary: (id, value) => store.writeSummary(id, value),
      readSummary: (id) => store.readSummary(id),
      writeJson: (id, name, value, maximumBytes) => {
        bounds.push(['write', name, maximumBytes]);
        return store.writeJson(id, name, value, maximumBytes);
      },
      readJson: (id, name, maximumBytes) => {
        bounds.push(['read', name, maximumBytes]);
        return store.readJson(id, name, maximumBytes);
      },
    };
    const previews = new DevicePreviewFiles(tracked);
    const targets = updateTargets(2);
    const summary = await previews.write(
      previewId,
      targets,
      updateSummary(targets),
    );
    await previews.updatePage(previewId, summary, {});
    await previews.eligible(previewId, summary);
    assert.deepEqual(bounds, [
      ['write', 'targets0.json', DEVICE_PREVIEW_TARGET_FILE_MAX_BYTES],
      ['read', 'targets0.json', DEVICE_PREVIEW_TARGET_FILE_MAX_BYTES],
      ['read', 'targets0.json', DEVICE_PREVIEW_TARGET_FILE_MAX_BYTES],
    ]);
  } finally {
    await rm(location, { recursive: true, force: true });
  }
});

test('the eligible targets carry the recorded serial number, path, and observed value', async () => {
  const location = await root();
  try {
    const previews = new DevicePreviewFiles(new UserPreviewFiles(location));
    const updates = updateTargets(1);
    const update = await previews.write(
      previewId,
      updates,
      updateSummary(updates),
    );
    assert.deepEqual(await previews.eligible(previewId, update), {
      targets: [
        {
          ordinal: 0,
          deviceId: 'd0000',
          serialNumber: 'SN-0',
          orgUnitPath: '/School A',
          observedValue: null,
        },
      ],
      fields: [
        {
          ordinal: 0,
          field: 'annotatedLocation',
          baselineValue: 'Room 0',
          requestedValue: 'Room 0',
        },
      ],
    });

    const actions = actionTargets(2);
    const action = await previews.write(
      otherPreviewId,
      actions,
      actionSummary(actions, 'reenable'),
    );
    assert.deepEqual(await previews.eligible(otherPreviewId, action), {
      targets: [
        {
          ordinal: 1,
          deviceId: 'd0001',
          serialNumber: 'SN-1',
          orgUnitPath: '/School A',
          observedValue: 'ACTIVE',
        },
      ],
      fields: [],
    });
  } finally {
    await rm(location, { recursive: true, force: true });
  }
});

test('a 1,000-target chunk above the shared default writes and reads through the real store', async () => {
  const location = await root();
  try {
    const store = new UserPreviewFiles(location);
    const previews = new DevicePreviewFiles(store);
    const targets = Array.from({ length: 1000 }, (_, index) => ({
      ordinal: index,
      deviceId: `d${String(index).padStart(4, '0')}`,
      serialNumber: `SN-${index}`,
      orgUnitPath: '/School A',
      observedAt: '2026-12-12T09:00:00.000Z',
      disposition: 'eligible',
      exclusionReason: null,
      fields: [
        {
          field: 'notes',
          requestedValue: '😎'.repeat(400),
          observedValue: '😀'.repeat(400),
          baselineValue: '😀'.repeat(400),
          disposition: 'eligible',
        },
      ],
    }));
    const summary = await previews.write(
      previewId,
      targets,
      updateSummary(targets),
    );
    const file = join(location, 'previews', previewId, 'targets0.json');
    assert.ok(
      (await stat(file)).size > 4 * 1024 * 1024,
      'The chunk exceeds the shared store default of 4 MiB.',
    );
    assert.equal(
      (await previews.updatePage(previewId, summary, { limit: 10 })).rows
        .length,
      10,
    );
    assert.equal(
      (await previews.eligible(previewId, summary)).targets.length,
      1000,
    );
  } finally {
    await rm(location, { recursive: true, force: true });
  }
});
