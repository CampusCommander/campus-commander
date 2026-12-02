/**
 * The validation job against a fake store, reader, and database (design section 6, W2). The Drive
 * read of design section 7 runs the real Google client over the fake transport, which serves tests
 * only. `device-import-mock.test.mjs` covers the reads against admin-sdk-mock.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  CSV_BYTE_ORDER_MARK,
  DEVICE_EDIT_TEMPLATE_COLUMNS,
  DEVICE_EDIT_TEMPLATE_HEADERS,
  DEVICE_IMPORT_ROW_LIMIT,
  DEVICE_IMPORT_REJECTION_TEXTS,
  deviceEditFieldChange,
  deviceEditRowChecksum,
  deviceEditStatusCellIntent,
  deviceImportDuplicateTagWarning,
  deviceImportExportOnlyStatusWarning,
  deviceImportPermissionRejectionText,
  deviceImportRefusalText,
  deviceImportUnitRejectionText,
} from '@campus/application-contracts';
import {
  GOOGLE_DRIVE_SOURCE_BYTES,
  GoogleConnectionError,
  GoogleDriveClient,
  GoogleDriveError,
} from '@campus/google-connection';
import {
  fakeDrive,
  googleError,
  sheetAnswer,
  streamAnswer,
  valuesAnswer,
} from '../../libs/google-connection/src/lib/drive-fake.mjs';
import {
  DEVICE_IMPORT_BATCH_SIZE,
  DEVICE_IMPORT_LINE_BATCH,
  DEVICE_IMPORT_LINE_BYTES,
  DEVICE_IMPORT_MALFORMED_CHECKSUM_WARNING,
  DEVICE_IMPORT_SOURCE_SCHEMA_VERSION,
  DeviceImportJobs,
  deviceImportRequestSchema,
} from './device-import.ts';
import { handleDeviceImportDispatch } from './dispatch.ts';

const customerId = 'C0123456';
const jobId = randomUUID();
const leaseId = randomUUID();
const correlationId = randomUUID();
const request = { customerId, jobId, leaseId, correlationId };
const signal = new AbortController().signal;
const secret = 's'.repeat(32);
const artifactId = 'artifact-1';
const stamp = '2026-10-29T12:00:00.000Z';

/** The index of each template column. The file keeps template order. */
const column = (key) =>
  DEVICE_EDIT_TEMPLATE_COLUMNS.findIndex((entry) => entry.key === key);

/** One row of ten cells, built by column key. */
function cellsOf(fields = {}) {
  const cells = DEVICE_EDIT_TEMPLATE_COLUMNS.map(() => '');
  for (const [key, value] of Object.entries(fields))
    cells[column(key)] = value ?? '';
  return cells;
}

/** The failure codes that `cc.job_failure_known` accepts, as the migration lists them. */
const JOB_FAILURES = new Set([
  'credential-rejected',
  'delegation-not-authorized',
  'api-not-enabled',
  'policy-restricted',
  'network-failure',
  'scope-mismatch',
  'permission-denied',
  'quota',
  'provider-unavailable',
  'invalid-response',
  'wrong-customer',
  'request-failed',
  'key-unavailable',
  'interrupted',
  'orchestration-unavailable',
  'permission-changed',
  'connection-changed',
  'storage-unavailable',
  'inventory-unavailable',
  'export-too-large',
  'drive-unavailable',
  'sheet-write-failed',
]);

/** One CSV file with its header row. */
function csvText(rows, headers = DEVICE_EDIT_TEMPLATE_HEADERS) {
  const quote = (cell) =>
    /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
  return `${[headers, ...rows]
    .map((cells) => cells.map(quote).join(','))
    .join('\r\n')}\r\n`;
}

/** The checksum of one row, as the export writes it. */
function checksumOf(fields) {
  return deviceEditRowChecksum({
    deviceId: fields.deviceId,
    status: fields.status ?? '',
    annotatedAssetId: fields.annotatedAssetId ?? '',
    annotatedLocation: fields.annotatedLocation ?? '',
    annotatedUser: fields.annotatedUser ?? '',
    notes: fields.notes ?? '',
    orgUnitPath: fields.orgUnitPath ?? '',
  });
}

/** One stored device row of `cc.devices`. */
function device(deviceId, overrides = {}) {
  return {
    device_id: deviceId,
    status: 'ACTIVE',
    asset_tag: null,
    annotated_location: null,
    annotated_user: null,
    notes: null,
    org_unit_path: '/Schools/North',
    last_entity_sync: new Date('2026-09-01T00:00:00.000Z'),
    removed_at: null,
    ...overrides,
  };
}

/** The stale mark of the design: a read more than 24 hours ago (ac/entity-cache.ts). */
const stale = () => new Date('2026-09-01T00:00:00.000Z');
const fresh = () => new Date();

/** Timers whose callbacks the test fires by hand. */
function fakeTimers() {
  const intervals = new Map();
  let sequence = 0;
  return {
    setInterval(callback) {
      sequence += 1;
      intervals.set(sequence, callback);
      return sequence;
    },
    clearInterval(handle) {
      intervals.delete(handle);
    },
    async fire() {
      for (const callback of [...intervals.values()]) await callback();
    },
    get active() {
      return intervals.size;
    },
  };
}

/**
 * A store that serves the uploaded file in byte chunks that break pairs and quoted cells. It also
 * stages a Drive source, publishes it, and removes it, as the artifact store does.
 */
function fakeStore(text, options = {}) {
  const calls = [];
  const bytes = options.bytes ?? Buffer.from(text ?? '', 'utf8');
  let chunks = 0;
  const size = options.chunkSize ?? 7;
  const stages = new Map();
  let sequence = 0;
  return {
    calls,
    /** The stage manifests that the job asked for. */
    manifests: [],
    /** The artifacts that the job published. */
    published: [],
    /** The artifacts that the job removed. */
    removed: [],
    /** The staged bytes of one artifact, or undefined. */
    staged(artifactId) {
      return stages.get(artifactId)?.bytes;
    },
    get chunks() {
      return chunks;
    },
    get totalChunks() {
      return Math.ceil(bytes.length / size);
    },
    async stageStream(manifest, source) {
      this.manifests.push(manifest);
      options.events?.push('stage');
      const parts = [];
      try {
        for await (const chunk of source) parts.push(Buffer.from(chunk));
        if (options.stageFailure) throw new Error('The stage failed.');
      } catch (error) {
        options.events?.push('stage-failed');
        // `createArtifactStore` replaces every stage fault with one error
        // (`deployment/storage/index.mjs`), so a test can serve that boundary.
        throw options.sanitizeStage === true
          ? new Error('Artifact stageStream failed.')
          : error;
      }
      sequence += 1;
      const artifactId = options.stageId ?? `stage-${sequence}`;
      const data = Buffer.concat(parts);
      stages.set(artifactId, {
        bytes: data,
        attemptId: `attempt-${sequence}`,
        published: false,
      });
      options.events?.push('staged');
      return {
        artifactId,
        attemptId: `attempt-${sequence}`,
        schemaVersion: manifest.schemaVersion,
        sizeBytes: data.length,
        sha256: '0'.repeat(64),
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      };
    },
    async publish(descriptor) {
      const stage = stages.get(descriptor.artifactId);
      if (stage === undefined) throw new Error('The artifact is not staged.');
      stage.published = true;
      this.published.push(descriptor.artifactId);
      options.events?.push('publish');
    },
    async remove(descriptor) {
      this.removed.push(descriptor.artifactId);
      stages.delete(descriptor.artifactId);
      options.events?.push('remove');
      return true;
    },
    async *openRead(id) {
      calls.push(id);
      options.events?.push('open');
      const stage = stages.get(id);
      if (stage !== undefined && !stage.published)
        throw new Error('The artifact is not ready.');
      const data = stage === undefined ? bytes : stage.bytes;
      if (stage === undefined && options.readFailure)
        throw new Error('The artifact read failed.');
      for (let start = 0; start < data.length; start += size) {
        chunks += 1;
        options.events?.push('chunk');
        await options.onChunk?.(chunks);
        yield data.subarray(start, start + size);
      }
    },
  };
}

/** One Google device observation, in the shape that `deviceStates` answers. */
function observation(deviceId, overrides = {}) {
  return {
    deviceId,
    status: 'ACTIVE',
    serialNumber: `serial-${deviceId}`,
    model: 'Chromebook 300e',
    assetTag: null,
    orgUnitPath: '/Schools/North',
    lastContact: '2026-10-20T00:00:00.000Z',
    annotatedLocation: null,
    annotatedUser: null,
    notes: null,
    ...overrides,
  };
}

/** A reader that answers the states and the tree of one test. */
function fakeReader(options = {}) {
  const calls = { states: [], tree: [] };
  return {
    calls,
    async deviceStates(_credential, id, deviceIds, signal) {
      calls.states.push([...deviceIds]);
      options.events?.push('deviceStates');
      if (options.deviceStates)
        return options.deviceStates(
          [...deviceIds],
          calls.states.length,
          signal,
        );
      return deviceIds.map((deviceId) => {
        const state = (options.states ?? []).find(
          (entry) => entry.deviceId === deviceId,
        );
        return (
          state ?? { deviceId, status: 'found', device: observation(deviceId) }
        );
      });
    },
    async readOrgUnitTree() {
      calls.tree.push(1);
      options.events?.push('readOrgUnitTree');
      if (options.treeFailure) throw new Error('The tree read failed.');
      return options.tree ?? [{ orgUnitPath: '/Schools/North', name: 'North' }];
    },
  };
}

/**
 * A database that answers the import functions and the device reads, and records every call. The
 * `upsert_devices` answer changes the stored row, as the real function does, so the compare pass
 * reads the fresh values.
 */
function fakeDatabase(options = {}) {
  const calls = {
    claim: [],
    renew: [],
    lines: [],
    lineAttempts: [],
    finish: [],
    lookup: [],
    compare: [],
    tags: [],
    upsert: [],
    removed: [],
    removeStamps: [],
    source: [],
    transactions: 0,
    order: [],
  };
  const devices = options.devices ?? new Map();
  const job = { status: null, cancelRequested: false, attempt: 0 };
  const lease = { fenced: false };
  const events = options.events ?? [];
  let lineCount = 0;
  /** The source artifact that a Drive read linked to the job (design section 7, step 7). */
  let linkedArtifact =
    options.sourceArtifactId !== undefined
      ? options.sourceArtifactId
      : options.missingArtifact
        ? null
        : artifactId;

  const database = {
    calls,
    get status() {
      return job.status;
    },
    get lineCount() {
      return lineCount;
    },
    /** Another connection stores the cancel request (design section 5). */
    requestCancel() {
      job.cancelRequested = true;
    },
    async query(sql, values) {
      const name = /cc\.([a-z_]+)\(/.exec(sql)?.[1];
      if (name === 'claim_device_import_job') {
        calls.claim.push(values);
        if (options.claim) {
          const answer = options.claim(values);
          // A claim sets the attempt of the job, and clears the report of the one before it.
          if (answer.outcome === 'claimed') {
            job.attempt = answer.attempt;
            lineCount = 0;
          }
          return { rows: [{ result: answer }] };
        }
        if (job.status !== null || job.cancelRequested)
          return {
            rows: [{ result: { outcome: 'done', attempt: job.attempt } }],
          };
        // Every claim opens a new attempt and clears the report of the one before it.
        job.attempt += 1;
        lineCount = 0;
        return {
          rows: [
            {
              result: {
                outcome: 'claimed',
                attempt: job.attempt,
                displayId: options.displayId ?? 'IMP-001',
                mode: options.mode ?? 'sync-changes',
                sourceArtifactId: linkedArtifact,
                sourceType: options.sourceType ?? 'csv',
                sourceName: options.sourceName ?? 'devices.csv',
                sourceFileId: options.sourceFileId ?? null,
                sourceTabId: options.sourceTabId ?? null,
                sourceTabTitle: options.sourceTabTitle ?? null,
                driveSubject: options.driveSubject ?? null,
                generation: options.noCredential ? null : 1,
                credentialId: options.noCredential ? null : randomUUID(),
                envelope: options.noCredential
                  ? null
                  : { ciphertext: 'cipher' },
                statusPermissions: options.statusPermissions ?? [
                  'disable',
                  'reenable',
                  'deprovision',
                ],
              },
            },
          ],
        };
      }
      if (name === 'renew_device_import_job') {
        const [attempt, phase, done, total] = values.slice(3, 7);
        calls.renew.push({ attempt, phase, done, total });
        let outcome;
        if (options.renew) outcome = options.renew(phase, done, total);
        else if (lease.fenced || attempt !== job.attempt) outcome = 'fenced';
        else if (job.status !== null || job.cancelRequested) outcome = 'done';
        else outcome = 'renewed';
        if (outcome === 'done') job.cancelRequested = true;
        if (outcome === 'fenced') lease.fenced = true;
        return { rows: [{ result: { outcome } }] };
      }
      if (name === 'store_device_import_lines') {
        const attempt = values[3];
        const lines = JSON.parse(values[4]);
        calls.lines.push(lines);
        calls.lineAttempts.push(attempt);
        calls.order.push('lines');
        events.push('lines');
        if (options.linesFenced || attempt !== job.attempt)
          return { rows: [{ result: { outcome: 'fenced' } }] };
        lineCount += lines.length;
        if (job.status !== null || job.cancelRequested)
          return { rows: [{ result: { outcome: 'done' } }] };
        return { rows: [{ result: { outcome: 'stored' } }] };
      }
      if (name === 'store_device_import_source') {
        const attempt = values[3];
        const storedId = values[4];
        const sizeBytes = values[5];
        calls.source.push({ attempt, artifactId: storedId, sizeBytes });
        calls.order.push('source');
        events.push('source');
        if (options.storeSource)
          return { rows: [{ result: options.storeSource(values) }] };
        if (lease.fenced || attempt !== job.attempt)
          return { rows: [{ result: { outcome: 'fenced' } }] };
        if (job.status !== null || job.cancelRequested)
          return { rows: [{ result: { outcome: 'done' } }] };
        linkedArtifact = storedId;
        return {
          rows: [
            {
              result: {
                outcome: 'stored',
                artifactId: storedId,
                sizeBytes,
              },
            },
          ],
        };
      }
      if (name === 'finish_device_import_job') {
        const attempt = values[3];
        const counts = values[4] === null ? null : JSON.parse(values[4]);
        const failure = values[5] ?? null;
        const refusal = values[6] ?? null;
        const refusalText = values[7] ?? null;
        calls.finish.push({ attempt, counts, failure, refusal, refusalText });
        // `cc.finish_device_import_job` refuses a code that `cc.job_failure_known` misses.
        if (failure !== null && !JOB_FAILURES.has(failure))
          throw new Error('The import finish is invalid.');
        if (options.finish)
          return { rows: [{ result: options.finish(values) }] };
        if (job.status !== null)
          return {
            rows: [{ result: { outcome: 'finished', status: job.status } }],
          };
        if (lease.fenced || attempt !== job.attempt)
          return { rows: [{ result: { outcome: 'fenced' } }] };
        if (job.cancelRequested) {
          job.status = 'cancelled';
          return {
            rows: [{ result: { outcome: 'finished', status: 'cancelled' } }],
          };
        }
        if (failure !== null) {
          job.status = 'failed';
          return {
            rows: [{ result: { outcome: 'finished', status: 'failed' } }],
          };
        }
        if (counts === null)
          throw new Error(
            'The import finish requires the counts or a failure.',
          );
        if (
          counts.rows !==
          counts.unchanged +
            counts.noChangeNeeded +
            counts.proposed +
            counts.rejected
        )
          throw new Error('The import counts are invalid.');
        const status =
          counts.proposed === 0 && counts.rejected > 0
            ? 'completed-with-errors'
            : 'completed';
        job.status = status;
        return {
          rows: [
            {
              result: {
                outcome: 'finished',
                status,
                plan:
                  counts.proposed > 0
                    ? {
                        planId: randomUUID(),
                        revision: 1,
                        state: 'open',
                        expiresAt: '2026-10-29T13:00:00.000Z',
                      }
                    : null,
              },
            },
          ],
        };
      }
      if (sql.includes('clock_timestamp')) {
        if (options.stampFailure) throw new Error('The clock read failed.');
        events.push('stamp');
        return { rows: [{ result: new Date(stamp) }] };
      }
      if (name === 'upsert_devices') {
        const observed = JSON.parse(values[1]);
        calls.upsert.push({ devices: observed, syncedAt: values[2] });
        for (const entry of observed) {
          const row = devices.get(entry.deviceId);
          if (row === undefined) continue;
          row.status = entry.status;
          row.asset_tag = entry.assetTag;
          row.annotated_location = entry.annotatedLocation;
          row.annotated_user = entry.annotatedUser;
          row.notes = entry.notes;
          row.org_unit_path = entry.orgUnitPath;
          row.last_entity_sync = new Date(values[2]);
        }
        return { rows: [{ result: observed.length }] };
      }
      if (name === 'soft_delete_devices') {
        const removed = JSON.parse(values[1]);
        calls.removed.push(removed);
        calls.removeStamps.push(values[2]);
        // A 404 that a newer presence observation predates stores no removal.
        const accepted = removed.filter(
          (deviceId) => !(options.refuseRemovals ?? []).includes(deviceId),
        );
        for (const deviceId of accepted) {
          const row = devices.get(deviceId);
          if (row !== undefined) row.removed_at = new Date(stamp);
        }
        return { rows: [{ result: accepted }] };
      }
      if (sql.includes('asset_tag=ANY')) {
        const [tagCustomer, tags] = values;
        assert.equal(tagCustomer, customerId);
        calls.tags.push(tags);
        return {
          rows: [...devices.values()].filter(
            (row) => row.asset_tag !== null && tags.includes(row.asset_tag),
          ),
        };
      }
      if (sql.includes('annotated_location')) {
        calls.compare.push(values[1]);
        return {
          rows: values[1].flatMap((id) => {
            const row = devices.get(id);
            return row === undefined ? [] : [row];
          }),
        };
      }
      if (sql.includes('FROM cc.devices')) {
        if (options.lookupFailure) throw new Error('The lookup failed.');
        calls.lookup.push(values[1]);
        calls.order.push('lookup');
        options.afterLookup?.(devices);
        return {
          rows: values[1].flatMap((id) => {
            const row = devices.get(id);
            return row === undefined
              ? []
              : [
                  {
                    device_id: row.device_id,
                    removed_at: row.removed_at,
                    last_entity_sync: row.last_entity_sync,
                  },
                ];
          }),
        };
      }
      throw new Error(`Unexpected call: ${sql}`);
    },
    async transaction(run) {
      calls.transactions += 1;
      return run({ query: (sql, values) => database.query(sql, values) });
    },
  };
  return database;
}

/** One validation run over the given file and fixtures. */
function harness(options = {}) {
  const events = options.events ?? [];
  const devices =
    options.devices instanceof Map
      ? options.devices
      : new Map((options.devices ?? []).map((row) => [row.device_id, row]));
  const database = fakeDatabase({
    devices,
    events,
    mode: options.mode,
    sourceArtifactId: options.sourceArtifactId,
    sourceType: options.sourceType,
    sourceName: options.sourceName,
    sourceFileId: options.sourceFileId,
    sourceTabId: options.sourceTabId,
    driveSubject: options.driveSubject,
    ...(options.database ?? {}),
  });
  const text =
    options.text ??
    csvText([cellsOf({ deviceId: 'dev-a', orgUnitPath: '/Schools/North' })]);
  const store = fakeStore(text, { events, ...(options.store ?? {}) });
  const reader = fakeReader({ events, ...(options.reader ?? {}) });
  const timers = options.timers ?? fakeTimers();
  const jobs = new DeviceImportJobs(
    database,
    store,
    reader,
    { open: () => options.credential ?? { serviceAccount: {}, subject: '' } },
    {
      batchSize: options.batchSize ?? DEVICE_IMPORT_BATCH_SIZE,
      timers,
      drive: options.drive,
    },
  );
  return {
    database,
    store,
    reader,
    timers,
    events,
    run: (extra = {}) => jobs.run({ ...request, ...extra }, signal),
  };
}

test('a validation stores the counts, the changes, and the plan', async () => {
  const unchangedRow = {
    deviceId: 'dev-a',
    status: 'ACTIVE',
    notes: 'note',
    orgUnitPath: '/Schools/North',
  };
  const text = csvText([
    cellsOf({ ...unchangedRow, checksum: await checksumOf(unchangedRow) }),
    cellsOf({
      deviceId: 'dev-b',
      status: 'DISABLED',
      notes: 'a new note',
      orgUnitPath: '/Schools/North',
    }),
    cellsOf({
      deviceId: 'dev-c',
      notes: 'same',
      orgUnitPath: '/Schools/North',
    }),
  ]);
  const harnessed = harness({
    text,
    devices: [
      device('dev-a', { notes: 'note', last_entity_sync: fresh() }),
      device('dev-b', { notes: 'old', last_entity_sync: stale() }),
      device('dev-c', {
        notes: 'same',
        last_entity_sync: new Date('2026-09-15T00:00:00.000Z'),
      }),
    ],
    reader: {
      states: [
        {
          deviceId: 'dev-b',
          status: 'found',
          device: observation('dev-b', { notes: 'old' }),
        },
        {
          deviceId: 'dev-c',
          status: 'found',
          device: observation('dev-c', { notes: 'same' }),
        },
      ],
    },
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.status, 'completed');
  assert.equal(answer.displayId, 'IMP-001');
  assert.deepEqual(answer.counts, {
    rows: 3,
    unchanged: 1,
    noChangeNeeded: 1,
    proposed: 1,
    rejected: 0,
    candidateRows: 2,
    staleDevicesRead: 2,
    oldestObservedAt: stamp,
  });
  assert.equal(answer.plan?.state, 'open');
  assert.equal(answer.plan?.revision, 1);
  assert.equal(answer.plan?.expiresAt, '2026-10-29T13:00:00.000Z');
  // Only the stale candidate devices reach Google (design section 6, step 8).
  assert.deepEqual(harnessed.reader.calls.states, [['dev-b', 'dev-c']]);
  // One tree read serves the whole job (design section 6, step 13).
  assert.equal(harnessed.reader.calls.tree.length, 1);
  assert.deepEqual(harnessed.database.calls.lines.flat(), [
    {
      kind: 'change',
      sourceRow: 3,
      deviceId: 'dev-b',
      changeType: 'field',
      field: 'notes',
      mode: 'replace',
      currentValue: 'old',
      newValue: 'a new note',
    },
    {
      kind: 'change',
      sourceRow: 3,
      deviceId: 'dev-b',
      changeType: 'status',
      action: 'disable',
      reason: null,
      currentValue: 'ACTIVE',
      newValue: 'DISABLED',
    },
  ]);
  // The phases of design section 6: header-check, refresh, compare, and report.
  assert.deepEqual(
    harnessed.database.calls.renew.map((call) => call.phase),
    ['header-check', 'refresh', 'refresh', 'compare', 'compare', 'report'],
  );
  assert.deepEqual(
    harnessed.database.calls.renew.map((call) => [call.done, call.total]),
    [
      [3, null],
      [0, 2],
      [2, 2],
      [0, 2],
      [2, 2],
      [2, 2],
    ],
  );
  assert.equal(harnessed.timers.active, 0, 'The tick stops after the finish.');
});

test('every refresh read keeps its stamp before the Google call', async () => {
  const text = csvText([
    cellsOf({ deviceId: 'dev-a', orgUnitPath: '/Schools/North' }),
    cellsOf({ deviceId: 'dev-b', orgUnitPath: '/Schools/North' }),
  ]);
  const events = [];
  const harnessed = harness({
    text,
    events,
    batchSize: 1,
    devices: [
      device('dev-a', { last_entity_sync: stale() }),
      device('dev-b', { last_entity_sync: stale() }),
    ],
  });

  await harnessed.run();

  // Postgres stamps the read time before each Google call (design section 6, step 9). The tree
  // read is one call for the job, so only the refresh reads carry a stamp.
  assert.deepEqual(
    events.filter((event) => event === 'stamp' || event === 'deviceStates'),
    ['stamp', 'deviceStates', 'stamp', 'deviceStates'],
  );
  for (const [index, event] of events.entries())
    if (event === 'deviceStates') assert.equal(events[index - 1], 'stamp');
});

test('a failed device rejects only its own rows', async () => {
  const text = csvText([
    cellsOf({ deviceId: 'dev-a', notes: 'one', orgUnitPath: '/Schools/North' }),
    cellsOf({ deviceId: 'dev-b', notes: 'two', orgUnitPath: '/Schools/North' }),
  ]);
  const harnessed = harness({
    text,
    devices: [device('dev-a'), device('dev-b')],
    reader: {
      deviceStates: (ids) =>
        ids.map((deviceId) =>
          deviceId === 'dev-a'
            ? {
                deviceId,
                status: 'failed',
                failure: { code: 'provider-unavailable' },
              }
            : { deviceId, status: 'found', device: observation(deviceId) },
        ),
    },
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.proposed, 1);
  assert.equal(answer.counts.rejected, 1);
  assert.equal(answer.status, 'completed');
  const lines = harnessed.database.calls.lines.flat();
  const rejected = lines.filter((line) => line.kind === 'rejection');
  assert.deepEqual(
    rejected.map((line) => [line.sourceRow, line.reason]),
    [[2, 'Current values unavailable.']],
  );
  // The rejected row's line carries the ten template cells of its row.
  assert.equal(rejected[0].templateCells.length, 10);
  assert.equal(rejected[0].templateCells[column('deviceId')], 'dev-a');
  // The stored values of the failed device stay: no read is written for it.
  assert.deepEqual(
    harnessed.database.calls.upsert.flatMap((call) =>
      call.devices.map((entry) => entry.deviceId),
    ),
    ['dev-b'],
  );
  assert.deepEqual(
    lines
      .filter((line) => line.kind === 'change')
      .map((line) => [line.deviceId, line.field]),
    [['dev-b', 'notes']],
  );
});

test('a token failure rejects its batch and later batches continue', async () => {
  const text = csvText([
    cellsOf({ deviceId: 'dev-a', notes: 'one', orgUnitPath: '/Schools/North' }),
    cellsOf({ deviceId: 'dev-b', notes: 'two', orgUnitPath: '/Schools/North' }),
    cellsOf({
      deviceId: 'dev-c',
      notes: 'three',
      orgUnitPath: '/Schools/North',
    }),
  ]);
  const harnessed = harness({
    text,
    batchSize: 1,
    devices: [device('dev-a'), device('dev-b'), device('dev-c')],
    reader: {
      deviceStates: (ids, call) => {
        if (call === 1) throw new Error('credential-rejected');
        return ids.map((deviceId) => ({
          deviceId,
          status: 'found',
          device: observation(deviceId),
        }));
      },
    },
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.rejected, 1);
  assert.equal(answer.counts.proposed, 2);
  // Every stale device was sent, including the batch whose read threw.
  assert.equal(answer.counts.staleDevicesRead, 3);
  assert.equal(harnessed.reader.calls.states.length, 3);
  assert.deepEqual(
    harnessed.database.calls.lines
      .flat()
      .filter((line) => line.kind === 'rejection')
      .map((line) => line.sourceRow),
    [2],
  );
  assert.deepEqual(
    harnessed.database.calls.lines
      .flat()
      .filter((line) => line.kind === 'change')
      .map((line) => line.deviceId),
    ['dev-b', 'dev-c'],
  );
});

test('the refresh stores the found and the missing devices in one transaction', async () => {
  const text = csvText([
    cellsOf({ deviceId: 'dev-a', notes: 'one', orgUnitPath: '/Schools/North' }),
    cellsOf({ deviceId: 'dev-b', notes: 'two', orgUnitPath: '/Schools/North' }),
  ]);
  const harnessed = harness({
    text,
    devices: [device('dev-a'), device('dev-b')],
    reader: {
      deviceStates: (ids) =>
        ids.map((deviceId) =>
          deviceId === 'dev-b'
            ? { deviceId, status: 'missing' }
            : {
                deviceId,
                status: 'found',
                device: observation(deviceId, { notes: 'two' }),
              },
        ),
    },
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(harnessed.database.calls.transactions, 1);
  assert.deepEqual(harnessed.database.calls.removed, [['dev-b']]);
  assert.deepEqual(
    harnessed.database.calls.upsert.map((call) => call.syncedAt),
    [stamp],
  );
  assert.deepEqual(
    harnessed.database.calls.upsert[0].devices.map((entry) => entry.deviceId),
    ['dev-a'],
  );
  // A device that Google no longer returns rejects its rows (design section 6, step 11).
  assert.deepEqual(
    harnessed.database.calls.lines
      .flat()
      .filter((line) => line.kind === 'rejection')
      .map((line) => [line.sourceRow, line.reason]),
    [[3, 'Google no longer returns this device.']],
  );
});

test('a removal that a newer presence observation predates rejects no row as removed', async () => {
  const text = csvText([
    cellsOf({ deviceId: 'dev-a', notes: 'one', orgUnitPath: '/Schools/North' }),
    cellsOf({ deviceId: 'dev-b', notes: 'two', orgUnitPath: '/Schools/North' }),
  ]);
  const harnessed = harness({
    text,
    devices: [device('dev-a'), device('dev-b')],
    database: { refuseRemovals: ['dev-b'] },
    reader: {
      deviceStates: (ids) =>
        ids.map((deviceId) =>
          deviceId === 'dev-b'
            ? { deviceId, status: 'missing' }
            : {
                deviceId,
                status: 'found',
                device: observation(deviceId, { notes: 'two' }),
              },
        ),
    },
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  // The 404 reaches the store with the read stamp that the refresh took before the Google call.
  assert.deepEqual(harnessed.database.calls.removed, [['dev-b']]);
  assert.deepEqual(harnessed.database.calls.removeStamps, [stamp]);
  // The store refused it because a newer presence observation exists, so no row is rejected.
  assert.deepEqual(
    harnessed.database.calls.lines
      .flat()
      .filter((line) => line.kind === 'rejection')
      .map((line) => [line.sourceRow, line.reason]),
    [],
  );
  assert.equal(answer.counts.rejected, 0);
});

test('only stale devices are read', async () => {
  const text = csvText([
    cellsOf({ deviceId: 'dev-fresh', orgUnitPath: '/Schools/North' }),
    cellsOf({ deviceId: 'dev-stale', orgUnitPath: '/Schools/North' }),
  ]);
  const harnessed = harness({
    text,
    devices: [
      device('dev-fresh', { last_entity_sync: fresh() }),
      device('dev-stale', { last_entity_sync: stale() }),
    ],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.staleDevicesRead, 1);
  assert.deepEqual(harnessed.reader.calls.states, [['dev-stale']]);
});

test('a refused file fails the job with its code and the module text', async () => {
  const ragged = csvText([['dev-a'], ['dev-b']]).replace(
    'dev-b\r\n',
    'dev-b,extra\r\n',
  );
  const harnessed = harness({ text: ragged, devices: [device('dev-a')] });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.failure, 'invalid-response');
  assert.equal(answer.refusal, 'ragged-record');
  assert.deepEqual(harnessed.database.calls.finish, [
    {
      attempt: 1,
      counts: null,
      failure: 'invalid-response',
      refusal: 'ragged-record',
      refusalText: deviceImportRefusalText('ragged-record'),
    },
  ]);
  assert.equal(harnessed.database.calls.lines.length, 0);
  assert.equal(harnessed.database.calls.transactions, 0);
});

test('a store read fault fails the job with storage-unavailable', async () => {
  const harnessed = harness({
    store: { readFailure: true },
    devices: [device('dev-a')],
  });

  const answer = await harnessed.run();

  // A store read fault is a storage failure, not a file refusal (design section 6).
  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.failure, 'storage-unavailable');
  assert.equal(harnessed.database.calls.lines.length, 0);
});

test('a file that is not UTF-8 is refused as unreadable', async () => {
  const harnessed = harness({
    // A header of well-formed bytes, then a sequence that no UTF-8 decoder accepts.
    store: { bytes: Buffer.from([0x44, 0x65, 0x76, 0x2c, 0xff, 0xfe, 0x0a]) },
    devices: [device('dev-a')],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.failure, 'invalid-response');
  assert.equal(answer.refusal, 'unreadable-file');
  assert.deepEqual(harnessed.database.calls.finish, [
    {
      attempt: 1,
      counts: null,
      failure: 'invalid-response',
      refusal: 'unreadable-file',
      refusalText: deviceImportRefusalText('unreadable-file'),
    },
  ]);
  assert.equal(harnessed.database.calls.lines.length, 0);
});

test('Sync changes refuses a file without the Checksum column, and Sync all rows accepts it', async () => {
  const headers = DEVICE_EDIT_TEMPLATE_HEADERS.filter(
    (header) => header !== 'Checksum',
  );
  const text = csvText(
    [
      cellsOf({
        deviceId: 'dev-a',
        notes: 'one',
        orgUnitPath: '/Schools/North',
      }).filter((_cell, index) => column('checksum') !== index),
    ],
    headers,
  );
  const refused = harness({ text, devices: [device('dev-a')] });

  const answer = await refused.run();

  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.refusal, 'header-refused');
  assert.match(answer.failure, /invalid-response/);
  assert.match(refused.database.calls.finish[0].refusalText, /Checksum column/);
  assert.match(refused.database.calls.finish[0].refusalText, /Sync all rows/);

  const accepted = harness({
    text,
    mode: 'sync-all-rows',
    devices: [device('dev-a')],
  });
  const second = await accepted.run();
  assert.equal(second.outcome, 'completed');
  assert.equal(second.counts.candidateRows, 1);
  assert.equal(second.counts.unchanged, 0);
});

test('a cancel keeps no report and no plan', async () => {
  const timers = fakeTimers();
  const text = csvText([
    cellsOf({ deviceId: 'dev-a', notes: 'one', orgUnitPath: '/Schools/North' }),
  ]);
  // The renew reads a stored cancel request and answers `done` (design section 6, step 1).
  const harnessed = harness({
    text,
    timers,
    devices: [device('dev-a')],
    database: { renew: () => 'done' },
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'cancelled');
  assert.deepEqual(harnessed.database.calls.finish, [
    {
      attempt: 1,
      counts: null,
      failure: null,
      refusal: null,
      refusalText: null,
    },
  ]);
  assert.equal(harnessed.database.calls.lines.length, 0);
  assert.equal(harnessed.timers.active, 0);
});

test('the row limit refuses a file above 50,000 rows', async () => {
  const rows = Array.from(
    { length: DEVICE_IMPORT_ROW_LIMIT + 1 },
    (_value, index) =>
      cellsOf({
        deviceId: `dev-${index}`,
        orgUnitPath: '/Schools/North',
      }),
  );
  const harnessed = harness({
    text: csvText(rows),
    batchSize: 10_000,
    devices: [],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.refusal, 'too-many-rows');
  assert.equal(answer.failure, 'invalid-response');
  assert.equal(harnessed.database.lineCount, 0);
});

test('the report closes a call at 1,000 lines', async () => {
  // The tenth column carries the device ID, so an empty ID rejects each row.
  const rows = Array.from({ length: 1_200 }, () =>
    cellsOf({ orgUnitPath: '/Schools/North' }),
  );
  const harnessed = harness({ text: csvText(rows), devices: [] });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.status, 'completed-with-errors');
  assert.equal(answer.counts.rejected, 1_200);
  assert.equal(answer.counts.proposed, 0);
  assert.deepEqual(
    harnessed.database.calls.lines.map((batch) => batch.length),
    [DEVICE_IMPORT_LINE_BATCH, 200],
  );
  assert.equal(answer.plan, null);
});

test('a busy claim, a fenced lease, and an ended job write nothing', async () => {
  const busy = harness({
    database: { claim: () => ({ outcome: 'busy' }) },
    devices: [device('dev-a')],
  });
  assert.deepEqual(await busy.run(), { outcome: 'busy' });
  assert.equal(busy.database.calls.finish.length, 0);
  assert.equal(busy.database.calls.lines.length, 0);

  const fenced = harness({
    database: { renew: () => 'fenced' },
    devices: [device('dev-a')],
  });
  assert.deepEqual(await fenced.run(), { outcome: 'fenced' });
  assert.equal(fenced.database.calls.finish.length, 0);
  assert.equal(fenced.database.calls.lines.length, 0);

  // An ended job repeats its stored answer. The finish writes nothing (migration 017).
  const ended = harness({
    database: {
      claim: () => ({ outcome: 'done', attempt: 0 }),
      finish: () => ({ outcome: 'finished', status: 'completed' }),
    },
    devices: [device('dev-a')],
  });
  assert.deepEqual(await ended.run(), { outcome: 'done' });
  assert.deepEqual(ended.database.calls.finish, [
    {
      attempt: 0,
      counts: null,
      failure: null,
      refusal: null,
      refusalText: null,
    },
  ]);
});

test('a file of rejected rows stores each call before the next one fills', async () => {
  // Every row but the last holds no Device ID, so pass 1 writes one rejection line per row.
  const rows = Array.from({ length: 2_499 }, () =>
    cellsOf({ orgUnitPath: '/Schools/North' }),
  );
  rows.push(cellsOf({ deviceId: 'dev-a', orgUnitPath: '/Schools/North' }));
  const harnessed = harness({
    text: csvText(rows),
    devices: [device('dev-a', { last_entity_sync: fresh() })],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.rejected, 2_499);
  assert.equal(answer.counts.noChangeNeeded, 1);
  assert.deepEqual(
    harnessed.database.calls.lines.map((batch) => batch.length),
    [1_000, 1_000, 499],
  );
  // The first two calls land during pass 1, before the inventory lookup.
  assert.deepEqual(harnessed.database.calls.order, [
    'lines',
    'lines',
    'lookup',
    'lines',
  ]);
});

test('a report call closes before a maximum row of cells crosses the store limit', async () => {
  // Nine cells of 16,384 supplementary characters: the largest legal rejection line (design
  // section 6, steps 4 and 19). Sixty rows hold more than the 32 MiB that the store accepts, so the
  // buffer closes a call before the next row joins it.
  const cell = '\u{1f600}'.repeat(16_384);
  const rows = Array.from({ length: 60 }, () =>
    cellsOf({
      status: cell,
      annotatedAssetId: cell,
      annotatedLocation: cell,
      annotatedUser: cell,
      notes: cell,
      orgUnitPath: cell,
      checksum: cell,
    }),
  );
  const harnessed = harness({
    text: csvText(rows),
    devices: [],
    store: { chunkSize: 65_536 },
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed', JSON.stringify(answer));
  assert.equal(answer.counts.rejected, 60);
  assert.ok(
    harnessed.database.calls.lines.length > 1,
    'The byte limit closes the call before 1,000 lines.',
  );
  for (const batch of harnessed.database.calls.lines) {
    // The stored document adds a jsonb container header and one entry per key and value. This
    // allowance covers it, and `cc.store_device_import_lines` measures the stored size.
    const stored =
      Buffer.byteLength(JSON.stringify(batch), 'utf8') +
      256 * batch.length +
      4_096;
    assert.ok(
      stored <= 32 * 1024 * 1024,
      'A call stays under the document limit of cc.store_device_import_lines.',
    );
  }
  const rejectedRows = new Set(
    harnessed.database.calls.lines
      .flat()
      .filter((line) => line.kind === 'rejection')
      .map((line) => line.sourceRow),
  );
  assert.equal(rejectedRows.size, 60, 'Every row is rejected once.');
});

test('a store fault fails the job with storage-unavailable', async () => {
  const harnessed = harness({
    devices: [device('dev-a')],
    database: { stampFailure: true },
  });

  const answer = await harnessed.run();

  // A storage fault fails the job, and the job header accepts the code (section 6).
  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.failure, 'storage-unavailable');
  assert.deepEqual(
    harnessed.database.calls.finish.map((call) => call.failure),
    ['storage-unavailable'],
  );
});

test('the failure request ends a lost run with interrupted', async () => {
  const harnessed = harness({ devices: [device('dev-a')] });

  const answer = await harnessed.run({ failure: 'interrupted' });

  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.failure, 'interrupted');
  assert.deepEqual(harnessed.database.calls.finish, [
    {
      attempt: 1,
      counts: null,
      failure: 'interrupted',
      refusal: null,
      refusalText: null,
    },
  ]);
  assert.equal(harnessed.store.calls.length, 0);
});

test('the request refuses a failure code of another job', () => {
  const parsed = deviceImportRequestSchema.safeParse({
    ...request,
    failure: 'storage-unavailable',
  });
  assert.equal(parsed.success, false);
});

test('a missing artifact or credential fails the job', async () => {
  const noArtifact = harness({
    database: { missingArtifact: true },
    devices: [device('dev-a')],
  });
  const first = await noArtifact.run();
  assert.equal(first.outcome, 'failed');
  assert.equal(first.failure, 'storage-unavailable');
  assert.equal(noArtifact.store.calls.length, 0);

  const noCredential = harness({
    database: { noCredential: true },
    devices: [device('dev-a')],
  });
  const second = await noCredential.run();
  assert.equal(second.outcome, 'failed');
  assert.equal(second.failure, 'key-unavailable');
  assert.equal(noCredential.store.calls.length, 0);
});

test('a lookup failure fails the job with inventory-unavailable', async () => {
  const harnessed = harness({
    database: { lookupFailure: true },
    devices: [device('dev-a')],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.failure, 'inventory-unavailable');
  assert.equal(harnessed.database.calls.lines.length, 0);
});

test('an unknown and a removed device each reject their row', async () => {
  const text = csvText([
    cellsOf({ deviceId: 'dev-unknown', orgUnitPath: '/Schools/North' }),
    cellsOf({ deviceId: 'dev-removed', orgUnitPath: '/Schools/North' }),
  ]);
  const harnessed = harness({
    text,
    devices: [
      device('dev-removed', {
        removed_at: new Date('2026-10-01T00:00:00.000Z'),
      }),
    ],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.status, 'completed-with-errors');
  assert.equal(answer.counts.rejected, 2);
  assert.deepEqual(
    harnessed.database.calls.lines
      .flat()
      .map((line) => [line.sourceRow, line.reason]),
    [
      [
        2,
        'Campus Commander holds no device with this ID. Import never creates devices.',
      ],
      [3, 'Google no longer returns this device.'],
    ],
  );
  assert.equal(harnessed.reader.calls.states.length, 0);
});

test('a missing, a malformed, and a duplicated device ID each reject their row', async () => {
  const text = csvText([
    cellsOf({ deviceId: 'dev-a', notes: 'one', orgUnitPath: '/Schools/North' }),
    cellsOf({
      deviceId: 'dev a!',
      notes: 'two',
      orgUnitPath: '/Schools/North',
    }),
    cellsOf({
      deviceId: 'dev-a',
      notes: 'three',
      orgUnitPath: '/Schools/North',
    }),
    cellsOf({ deviceId: '', notes: 'four', orgUnitPath: '/Schools/North' }),
  ]);
  const harnessed = harness({ text, devices: [device('dev-a')] });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.status, 'completed-with-errors');
  assert.equal(answer.counts.unchanged, 0);
  // Both occurrences of `dev-a` reject, so no row proposes a change (design section 6, step 5).
  assert.equal(answer.counts.rejected, 4);
  assert.equal(answer.counts.proposed, 0);
  assert.equal(answer.plan, null);
  assert.deepEqual(
    harnessed.database.calls.lines
      .flat()
      .filter((line) => line.kind === 'rejection')
      .map((line) => [line.sourceRow, line.reason])
      .sort((left, right) => left[0] - right[0]),
    [
      [2, 'Another row uses this Device ID.'],
      [
        3,
        'The Device ID holds 1 to 128 letters, digits, hyphens, or underscores.',
      ],
      [4, 'Another row uses this Device ID.'],
      [5, 'The row holds no Device ID.'],
    ],
  );
  assert.equal(
    harnessed.database.calls.lines
      .flat()
      .filter((line) => line.kind === 'change').length,
    0,
  );
});

test('a duplicated Device ID rejects the earlier unchanged row as well', async () => {
  const exported = {
    deviceId: 'dev-a',
    notes: 'one',
    orgUnitPath: '/Schools/North',
  };
  const text = csvText([
    cellsOf({ ...exported, checksum: await checksumOf(exported) }),
    cellsOf({
      deviceId: 'dev-a',
      notes: 'two',
      orgUnitPath: '/Schools/North',
    }),
  ]);
  const harnessed = harness({
    text,
    devices: [device('dev-a', { notes: 'one' })],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.status, 'completed-with-errors');
  assert.equal(answer.counts.unchanged, 0);
  assert.equal(answer.counts.rejected, 2);
  assert.equal(answer.counts.proposed, 0);
  assert.equal(answer.plan, null);
  assert.deepEqual(
    harnessed.database.calls.lines
      .flat()
      .map((line) => [line.kind, line.sourceRow, line.reason ?? null])
      .sort((left, right) => left[1] - right[1]),
    [
      ['rejection', 2, 'Another row uses this Device ID.'],
      ['rejection', 3, 'Another row uses this Device ID.'],
    ],
  );
  // The deferred line of the earlier row still carries its ten cells.
  assert.equal(
    harnessed.database.calls.lines.flat().find((line) => line.sourceRow === 2)
      .templateCells.length,
    10,
  );
});

test('a duplicated Device ID rejects every occurrence in Sync all rows', async () => {
  const text = csvText([
    cellsOf({ deviceId: 'dev-a', notes: 'one', orgUnitPath: '/Schools/North' }),
    cellsOf({ deviceId: 'dev-a', notes: 'two', orgUnitPath: '/Schools/North' }),
  ]);
  const harnessed = harness({
    text,
    mode: 'sync-all-rows',
    devices: [device('dev-a')],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.rejected, 2);
  assert.equal(answer.counts.proposed, 0);
  assert.equal(answer.plan, null);
  assert.equal(harnessed.reader.calls.states.length, 0);
});

test('a status code without its permission rejects its row', async () => {
  const text = csvText([
    cellsOf({
      deviceId: 'dev-a',
      status: 'DEPROVISION:RETIRING_DEVICE',
      orgUnitPath: '/Schools/North',
    }),
  ]);
  const harnessed = harness({
    text,
    database: { statusPermissions: ['disable'] },
    devices: [device('dev-a')],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.rejected, 1);
  assert.equal(harnessed.reader.calls.states.length, 0);
  assert.deepEqual(
    harnessed.database.calls.lines.flat().map((line) => line.reason),
    [deviceImportPermissionRejectionText('deprovision')],
  );
});

test('an unknown unit rejects its row, and a failed tree read rejects every unit change', async () => {
  const text = csvText([
    cellsOf({ deviceId: 'dev-a', orgUnitPath: '/Schools/Nowhere' }),
    cellsOf({ deviceId: 'dev-b', orgUnitPath: '/Schools/North' }),
  ]);
  const unknown = harness({
    text,
    devices: [device('dev-a'), device('dev-b')],
  });

  const first = await unknown.run();

  assert.equal(first.outcome, 'completed');
  assert.equal(first.counts.rejected, 1);
  assert.deepEqual(
    unknown.database.calls.lines
      .flat()
      .filter((line) => line.kind === 'rejection')
      .map((line) => [line.sourceRow, line.reason]),
    [[2, deviceImportUnitRejectionText('/Schools/Nowhere')]],
  );

  const failed = harness({
    text,
    devices: [device('dev-a'), device('dev-b')],
    reader: { treeFailure: true },
  });

  const second = await failed.run();

  assert.equal(second.outcome, 'completed');
  assert.equal(second.counts.rejected, 2);
  assert.deepEqual(
    failed.database.calls.lines
      .flat()
      .filter((line) => line.kind === 'rejection')
      .map((line) => line.sourceRow)
      .sort((left, right) => left - right),
    [2, 3],
  );
});

test('the warnings never block a change', async () => {
  const headers = [...DEVICE_EDIT_TEMPLATE_HEADERS, 'Room'];
  const text = csvText(
    [
      [...cellsOf({ deviceId: 'dev-a' }), 'B12'],
      [
        ...cellsOf({
          deviceId: 'dev-b',
          checksum: '0.bad',
          status: 'INACTIVE',
          annotatedAssetId: 'SHARED',
          orgUnitPath: '/Schools/North',
        }),
        'B13',
      ],
    ],
    headers,
  );
  const harnessed = harness({
    text,
    devices: [
      device('dev-a', { asset_tag: 'TAKEN', last_entity_sync: fresh() }),
      device('dev-b', { last_entity_sync: fresh() }),
      device('dev-other', { asset_tag: 'SHARED', last_entity_sync: fresh() }),
    ],
    reader: {
      states: [
        {
          deviceId: 'dev-a',
          status: 'found',
          device: observation('dev-a', { assetTag: 'TAKEN' }),
        },
      ],
    },
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.proposed, 1);
  const warnings = harnessed.database.calls.lines
    .flat()
    .filter((line) => line.kind === 'warning')
    .map((line) => line.warning);
  assert.deepEqual(warnings, [
    'The column "Room" is unknown. It stays out of every write.',
    DEVICE_IMPORT_MALFORMED_CHECKSUM_WARNING,
    deviceImportExportOnlyStatusWarning('INACTIVE', 'ACTIVE'),
    deviceImportDuplicateTagWarning('SHARED'),
  ]);
  assert.deepEqual(
    harnessed.database.calls.lines
      .flat()
      .filter((line) => line.kind === 'change')
      .map((line) => [line.deviceId, line.field, line.newValue]),
    [['dev-b', 'annotatedAssetId', 'SHARED']],
  );
});

test('a row that only warns needs no change', async () => {
  const text = csvText([
    cellsOf({
      deviceId: 'dev-a',
      status: 'INACTIVE',
      orgUnitPath: '/Schools/North',
    }),
  ]);
  const harnessed = harness({ text, devices: [device('dev-a')] });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.noChangeNeeded, 1);
  assert.equal(answer.counts.proposed, 0);
  assert.equal(answer.plan, null);
});

test('a field value past its limit rejects its row', async () => {
  const long = 'n'.repeat(4097);
  const text = csvText([
    cellsOf({ deviceId: 'dev-a', notes: long, orgUnitPath: '/Schools/North' }),
  ]);
  const harnessed = harness({ text, devices: [device('dev-a')] });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.rejected, 1);
  assert.match(
    harnessed.database.calls.lines.flat()[0].reason,
    /Notes holds 1 to 500 characters\./,
  );
});

test('a row that changes a field and deprovisions rejects on the Status column', async () => {
  const text = csvText([
    cellsOf({
      deviceId: 'dev-a',
      annotatedAssetId: 'AT-NEW',
      status: 'DEPROVISION:RETIRING_DEVICE',
    }),
    cellsOf({ deviceId: 'dev-b', notes: 'a new note' }),
  ]);
  const harnessed = harness({
    text,
    devices: [
      device('dev-a', { last_entity_sync: fresh() }),
      device('dev-b', { last_entity_sync: fresh() }),
    ],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.rejected, 1);
  assert.equal(answer.counts.proposed, 1);
  assert.equal(answer.plan?.state, 'open');
  const lines = harnessed.database.calls.lines.flat();
  assert.deepEqual(
    lines
      .filter((line) => line.kind === 'rejection')
      .map((line) => [
        line.sourceRow,
        line.column,
        line.submittedValue,
        line.reason,
      ]),
    [
      [
        2,
        DEVICE_EDIT_TEMPLATE_COLUMNS[column('status')].header,
        'DEPROVISION:RETIRING_DEVICE',
        DEVICE_IMPORT_REJECTION_TEXTS['deprovision-with-field-changes'],
      ],
    ],
  );
  // The rejected row holds no field change in the plan, and the other row keeps its own.
  assert.deepEqual(
    lines
      .filter((line) => line.kind === 'change')
      .map((line) => [line.deviceId, line.field, line.newValue]),
    [['dev-b', 'notes', 'a new note']],
  );
});

test('a clear of a held value with a Deprovision code rejects its row', async () => {
  const text = csvText([
    cellsOf({
      deviceId: 'dev-a',
      annotatedLocation: '[clear]',
      status: 'DEPROVISION:RETIRING_DEVICE',
    }),
  ]);
  const harnessed = harness({
    text,
    devices: [
      device('dev-a', {
        annotated_location: 'Building A',
        last_entity_sync: fresh(),
      }),
    ],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.rejected, 1);
  assert.equal(answer.counts.proposed, 0);
  assert.equal(answer.plan, null);
  const lines = harnessed.database.calls.lines.flat();
  assert.deepEqual(
    lines.filter((line) => line.kind === 'change'),
    [],
    'The rejected row adds no change line.',
  );
  assert.deepEqual(
    lines
      .filter((line) => line.kind === 'rejection')
      .map((line) => [line.column, line.submittedValue, line.reason]),
    [
      [
        DEVICE_EDIT_TEMPLATE_COLUMNS[column('status')].header,
        'DEPROVISION:RETIRING_DEVICE',
        DEVICE_IMPORT_REJECTION_TEXTS['deprovision-with-field-changes'],
      ],
    ],
  );
});

test('an echoed export row with a Deprovision code keeps one status change', async () => {
  const echoed = {
    deviceId: 'dev-a',
    annotatedAssetId: 'AT-1',
    annotatedLocation: 'Building A',
    annotatedUser: 'jdoe@example.org',
    notes: 'note',
    orgUnitPath: '/Schools/North',
  };
  const text = csvText([
    cellsOf({ ...echoed, status: 'DEPROVISION:RETIRING_DEVICE' }),
  ]);
  const harnessed = harness({
    text,
    devices: [
      device('dev-a', {
        status: 'ACTIVE',
        asset_tag: 'AT-1',
        annotated_location: 'Building A',
        annotated_user: 'jdoe@example.org',
        notes: 'note',
        last_entity_sync: fresh(),
      }),
    ],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.proposed, 1);
  assert.equal(answer.counts.rejected, 0);
  assert.equal(answer.plan?.state, 'open');
  // A cell that equals the fresh value adds no field line, so the row keeps its Deprovision.
  assert.deepEqual(harnessed.database.calls.lines.flat(), [
    {
      kind: 'change',
      sourceRow: 2,
      deviceId: 'dev-a',
      changeType: 'status',
      action: 'deprovision',
      reason: 'DEPROVISION_REASON_RETIRING_DEVICE',
      currentValue: 'ACTIVE',
      newValue: 'DEPROVISIONED',
    },
  ]);
});

test('a Disable and a Re-enable row keep their field changes', async () => {
  const text = csvText([
    cellsOf({ deviceId: 'dev-a', notes: 'new a', status: 'ACTIVE' }),
    cellsOf({ deviceId: 'dev-b', notes: 'new b', status: 'DISABLED' }),
  ]);
  const harnessed = harness({
    text,
    devices: [
      device('dev-a', { status: 'DISABLED', last_entity_sync: fresh() }),
      device('dev-b', { status: 'ACTIVE', last_entity_sync: fresh() }),
    ],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.proposed, 2);
  assert.equal(answer.counts.rejected, 0);
  assert.deepEqual(
    harnessed.database.calls.lines
      .flat()
      .filter((line) => line.kind === 'change')
      .map((line) => [
        line.deviceId,
        line.changeType === 'status' ? line.action : line.field,
        line.newValue,
      ]),
    [
      ['dev-a', 'notes', 'new a'],
      ['dev-a', 'reenable', 'ACTIVE'],
      ['dev-b', 'notes', 'new b'],
      ['dev-b', 'disable', 'DISABLED'],
    ],
  );
});

test('a Deprovision code on a deprovisioned device keeps its field change alone', async () => {
  const text = csvText([
    cellsOf({
      deviceId: 'dev-a',
      notes: 'a new note',
      status: 'DEPROVISION:RETIRING_DEVICE',
    }),
  ]);
  const harnessed = harness({
    text,
    devices: [
      device('dev-a', {
        status: 'DEPROVISIONED',
        last_entity_sync: fresh(),
      }),
    ],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.proposed, 1);
  assert.equal(answer.counts.rejected, 0);
  assert.deepEqual(
    harnessed.database.calls.lines
      .flat()
      .map((line) => [
        line.kind,
        line.changeType ?? null,
        line.field ?? line.action ?? null,
        line.newValue ?? null,
      ]),
    [['change', 'field', 'notes', 'a new note']],
  );
});

test('an invalid field cell rejects its row before the compare pass', async () => {
  // The header pass checks every field cell before a row becomes a compare candidate, so a row
  // that holds an invalid field cell never reaches the Deprovision and field-changes check. This
  // test pins the answer of the built pipeline: the field reason alone, and no change line.
  const long = 'n'.repeat(501);
  const text = csvText([
    cellsOf({
      deviceId: 'dev-a',
      annotatedLocation: '[clear]',
      notes: long,
      status: 'DEPROVISION:RETIRING_DEVICE',
    }),
  ]);
  const harnessed = harness({
    text,
    devices: [
      device('dev-a', {
        annotated_location: 'Building A',
        last_entity_sync: fresh(),
      }),
    ],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.rejected, 1);
  const lines = harnessed.database.calls.lines.flat();
  assert.deepEqual(
    lines
      .filter((line) => line.kind === 'rejection')
      .map((line) => [line.column, line.reason]),
    [
      [
        DEVICE_EDIT_TEMPLATE_COLUMNS[column('notes')].header,
        deviceEditFieldChange('notes', long).reason,
      ],
    ],
  );
  assert.deepEqual(
    lines.filter((line) => line.kind === 'change'),
    [],
    'The rejected row adds no change line.',
  );
});

test('the compare pass keeps the field reason beside the Deprovision rejection', () => {
  // Pass 1 rejects an invalid field cell before the compare pass, so the import pipeline never
  // reaches this state. This test reaches compareRow alone, where the branch lives: the row
  // keeps its Notes reason, gains the Status reason, and adds no change line.
  const long = 'n'.repeat(501);
  const row = {
    sourceRow: 2,
    deviceId: 'dev-a',
    deviceIdCell: 'dev-a',
    cells: cellsOf({
      annotatedLocation: '[clear]',
      notes: long,
      status: 'DEPROVISION:RETIRING_DEVICE',
    }),
  };
  const stored = device('dev-a', {
    annotated_location: 'Building A',
    last_entity_sync: fresh(),
  });

  const answer = DeviceImportJobs.prototype.compareRow.call(null, row, stored);

  assert.deepEqual(answer.reasons, [
    {
      column: DEVICE_EDIT_TEMPLATE_COLUMNS[column('notes')].header,
      submittedValue: long,
      reason: deviceEditFieldChange('notes', long).reason,
    },
    {
      column: DEVICE_EDIT_TEMPLATE_COLUMNS[column('status')].header,
      submittedValue: 'DEPROVISION:RETIRING_DEVICE',
      reason: DEVICE_IMPORT_REJECTION_TEXTS['deprovision-with-field-changes'],
    },
  ]);
  assert.deepEqual(answer.lines, []);
});

test('a stored cancel aborts a pending provider read', async () => {
  const timers = fakeTimers();
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  let readerSignal = null;
  const harnessed = harness({
    timers,
    devices: [device('dev-a')],
    reader: {
      deviceStates(_ids, _index, received) {
        readerSignal = received;
        entered();
        return new Promise((_resolve, reject) => {
          received.addEventListener(
            'abort',
            () => reject(new Error('The read aborted.')),
            { once: true },
          );
        });
      },
    },
  });

  const running = harnessed.run();
  await started;
  // The person cancels while the provider read waits. The tick that reads the cancel stops it.
  harnessed.database.requestCancel();
  await timers.fire();

  assert.equal(
    readerSignal.aborted,
    true,
    'The stored cancel aborts the reader signal.',
  );
  const answer = await running;
  assert.equal(answer.outcome, 'cancelled');
  assert.equal(signal.aborted, false, 'A cancel is not a worker stop.');
  assert.deepEqual(harnessed.database.calls.finish, [
    {
      attempt: 1,
      counts: null,
      failure: null,
      refusal: null,
      refusalText: null,
    },
  ]);
  assert.equal(harnessed.timers.active, 0);
});

test('a stored cancel stops the deferred second-pass scan', async () => {
  const timers = fakeTimers();
  // Every device is unknown, so pass 1 defers every rejection line to the second pass.
  const rows = Array.from({ length: 2_501 }, (_value, index) =>
    cellsOf({ deviceId: `dev-${index}`, orgUnitPath: '/Schools/North' }),
  );
  let cancelled = false;
  let compareChunks = 0;
  const harnessed = harness({
    text: csvText(rows),
    timers,
    devices: [],
    store: {
      chunkSize: 64,
      onChunk: async () => {
        if (cancelled) return;
        const compared = harnessed.database.calls.renew.some(
          (call) => call.phase === 'compare',
        );
        if (!compared) return;
        compareChunks += 1;
        if (compareChunks < 4) return;
        cancelled = true;
        harnessed.database.requestCancel();
        await timers.fire();
      },
    },
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'cancelled');
  assert.equal(cancelled, true, 'The cancel landed during the second pass.');
  // The scan stops at its next chunk, so it reads only a sliver of the second pass.
  const secondPass = harnessed.store.chunks - harnessed.store.totalChunks;
  assert.ok(
    secondPass <= 8,
    `The scan read ${secondPass} chunks of the second pass.`,
  );
  assert.ok(
    harnessed.database.lineCount < 2_501,
    'The scan stops before it stores every row.',
  );
});

test('a deferred rejection stream stores each call during the scan', async () => {
  // The first branch of design section 6, step 19: an unknown device defers its line to pass 2.
  const rows = Array.from({ length: 2_101 }, (_value, index) =>
    cellsOf({ deviceId: `dev-${index}`, orgUnitPath: '/Schools/North' }),
  );
  const events = [];
  const harnessed = harness({
    text: csvText(rows),
    devices: [],
    events,
    store: { chunkSize: 1024 },
  });

  const answer = await harnessed.run();

  assert.equal(answer.counts.rejected, 2_101);
  assert.deepEqual(
    harnessed.database.calls.lines.map((batch) => batch.length),
    [1_000, 1_000, 101],
  );
  const firstLine = events.indexOf('lines');
  assert.ok(
    firstLine !== -1 && firstLine < events.lastIndexOf('chunk'),
    'The first call lands during the scan, not after it.',
  );
});

test('a rejected field cell flushes its call during pass 1', async () => {
  // The second branch: a cell past its limit rejects in pass 1, which closes its call there.
  const long = 'n'.repeat(501);
  const rows = Array.from({ length: 2_101 }, () =>
    cellsOf({ orgUnitPath: '/Schools/North', notes: long }),
  );
  const events = [];
  const harnessed = harness({
    text: csvText(rows),
    devices: [],
    events,
    batchSize: 1_000,
    store: { chunkSize: 1024 },
  });

  const answer = await harnessed.run();

  assert.equal(answer.counts.rejected, 2_101);
  // Each row decides two reasons: a missing Device ID and the long Notes cell.
  assert.equal(harnessed.database.calls.lines.flat().length, 4_202);
  assert.deepEqual(
    harnessed.database.calls.lines.map((batch) => batch.length),
    [1_000, 1_000, 1_000, 1_000, 202],
  );
  assert.ok(
    events.indexOf('lines') < events.lastIndexOf('chunk'),
    'The first call lands during the header check.',
  );
});

test('a device removed after the lookup flushes its call during the compare', async () => {
  // The third branch: the compare finds no stored row for the device.
  const devices = Array.from({ length: 2_101 }, (_value, index) =>
    device(`dev-${index}`, { last_entity_sync: fresh() }),
  );
  const events = [];
  const harnessed = harness({
    text: csvText(
      devices.map((row) =>
        cellsOf({
          deviceId: row.device_id,
          notes: 'changed',
          orgUnitPath: '/Schools/North',
        }),
      ),
    ),
    devices,
    events,
    store: { chunkSize: 1024 },
    database: {
      afterLookup: (map) => map.clear(),
    },
  });

  const answer = await harnessed.run();

  assert.equal(answer.counts.rejected, 2_101);
  assert.deepEqual(
    harnessed.database.calls.lines.map((batch) => batch.length),
    [1_000, 1_000, 101],
  );
  assert.ok(
    events.indexOf('lines') < events.lastIndexOf('chunk'),
    'The first call lands during the compare.',
  );
});

test('a rejected row keeps every reason that its cells decide', async () => {
  const text = csvText([
    cellsOf({
      deviceId: 'dev-a',
      orgUnitPath: '/Schools/Missing',
      notes: 'n'.repeat(501),
      status: 'garbage',
    }),
  ]);
  const harnessed = harness({ text, devices: [device('dev-a')] });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.rejected, 1);
  const rejections = harnessed.database.calls.lines
    .flat()
    .filter((line) => line.kind === 'rejection');
  assert.deepEqual(
    rejections.map((line) => [line.column, line.reason]).sort(),
    [
      [
        DEVICE_EDIT_TEMPLATE_COLUMNS[column('orgUnitPath')].header,
        deviceImportUnitRejectionText('/Schools/Missing'),
      ],
      [
        DEVICE_EDIT_TEMPLATE_COLUMNS[column('status')].header,
        deviceEditStatusCellIntent('garbage').reason,
      ],
      [
        DEVICE_EDIT_TEMPLATE_COLUMNS[column('notes')].header,
        deviceEditFieldChange('notes', 'n'.repeat(501)).reason,
      ],
    ].sort(),
  );
  // One rejected row stores one set of cells, on its first line.
  assert.equal(rejections[0].templateCells?.length, 10);
  assert.equal(rejections[1].templateCells, null);
  assert.equal(answer.counts.proposed, 0);
  assert.equal(answer.plan, null);
});

test('a source row names the spreadsheet row of its record', async () => {
  const quote = (cell) =>
    /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
  const row = (fields) => cellsOf(fields);
  // Row 1 is the header, row 2 spans two lines inside a quoted cell, row 3 is blank, and row 4 is
  // the second record (technical design, "Source row number").
  const text =
    [
      DEVICE_EDIT_TEMPLATE_HEADERS,
      row({ deviceId: 'dev-a', notes: 'two\nlines' }),
      [],
      row({ deviceId: 'dev-b', notes: 'changed' }),
    ]
      .map((cells) => cells.map(quote).join(','))
      .join('\r\n') + '\r\n';
  const harnessed = harness({
    text,
    devices: [
      device('dev-a', { notes: 'before', last_entity_sync: fresh() }),
      device('dev-b', { notes: 'before', last_entity_sync: fresh() }),
    ],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(answer.counts.rows, 2);
  assert.deepEqual(
    harnessed.database.calls.lines
      .flat()
      .filter((line) => line.kind === 'change')
      .map((line) => [line.sourceRow, line.deviceId]),
    [
      [2, 'dev-a'],
      [4, 'dev-b'],
    ],
  );
});

test('a blank record that spans lines holds its spreadsheet row', async () => {
  // The reader drops a blank record, but the row it holds stays in the numbering of the records
  // after it (technical design, "Source row number"). A quoted cell in the blank record moves the
  // physical line without moving the row.
  const quote = (cell) =>
    /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
  for (const recordEnd of ['\n', '\r\n']) {
    for (const blankBreak of ['\n', '\r\n']) {
      const rows = [
        DEVICE_EDIT_TEMPLATE_HEADERS,
        cellsOf({ deviceId: 'dev-a', notes: 'one\ntwo' }),
        ['', ` ${blankBreak} `, '', '', '', '', '', '', '', ''],
        cellsOf({ deviceId: 'dev-b', notes: 'n'.repeat(501), checksum: 'bad' }),
        cellsOf({ deviceId: 'dev-c', notes: 'valid', checksum: 'bad' }),
      ];
      const text = `${rows.map((cells) => cells.map(quote).join(',')).join(recordEnd)}${recordEnd}`;
      const harnessed = harness({
        text,
        devices: [
          device('dev-a', { notes: 'before', last_entity_sync: fresh() }),
          device('dev-b', { notes: 'before', last_entity_sync: fresh() }),
          device('dev-c', { notes: 'before', last_entity_sync: fresh() }),
        ],
      });

      const answer = await harnessed.run();
      const at = `record end ${JSON.stringify(recordEnd)}, blank cell ${JSON.stringify(blankBreak)}`;

      assert.equal(answer.outcome, 'completed', at);
      // The blank record stays out of every data count (technical design, section 9.2).
      assert.equal(answer.counts.rows, 3, at);
      assert.equal(answer.counts.rejected, 1, at);
      assert.equal(answer.counts.proposed, 2, at);
      const lines = harnessed.database.calls.lines.flat();
      assert.deepEqual(
        lines
          .filter((line) => line.kind === 'warning')
          .map((line) => [line.sourceRow, line.warning]),
        [
          [4, DEVICE_IMPORT_MALFORMED_CHECKSUM_WARNING],
          [5, DEVICE_IMPORT_MALFORMED_CHECKSUM_WARNING],
        ],
        at,
      );
      assert.deepEqual(
        lines
          .filter((line) => line.kind === 'rejection')
          .map((line) => [line.sourceRow, line.deviceId]),
        [[4, 'dev-b']],
        at,
      );
      assert.deepEqual(
        lines
          .filter((line) => line.kind === 'change')
          .map((line) => [line.sourceRow, line.deviceId]),
        [
          [2, 'dev-a'],
          [5, 'dev-c'],
        ],
        at,
      );
    }
  }
});

test('the unit check compares NFC and case on both sides', async () => {
  const text = csvText([
    cellsOf({
      deviceId: 'dev-a',
      notes: 'changed',
      orgUnitPath: '/Cafe\u0301',
    }),
    cellsOf({
      deviceId: 'dev-b',
      notes: 'changed',
      orgUnitPath: '/CAF\u00c9',
    }),
    cellsOf({
      deviceId: 'dev-c',
      notes: 'changed',
      orgUnitPath: '/Cafe\u0301/Missing',
    }),
  ]);
  const harnessed = harness({
    text,
    devices: [
      device('dev-a', { notes: 'before', last_entity_sync: fresh() }),
      device('dev-b', { notes: 'before', last_entity_sync: fresh() }),
      device('dev-c', { notes: 'before', last_entity_sync: fresh() }),
    ],
    reader: { tree: [{ orgUnitPath: '/Caf\u00e9', name: 'Cafe' }] },
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  // A decomposed path and a path in another case both name the stored unit.
  assert.equal(answer.counts.proposed, 2);
  assert.equal(answer.counts.rejected, 1);
  assert.deepEqual(
    harnessed.database.calls.lines
      .flat()
      .filter((line) => line.kind === 'rejection')
      .map((line) => line.reason),
    [deviceImportUnitRejectionText('/Cafe\u0301/Missing')],
  );
});

test('the claim attempt reaches the renew, line, and finish calls', async () => {
  const claimed = {
    outcome: 'claimed',
    attempt: 7,
    displayId: 'IMP-001',
    mode: 'sync-changes',
    sourceArtifactId: artifactId,
    generation: 1,
    credentialId: randomUUID(),
    envelope: { ciphertext: 'cipher' },
    statusPermissions: ['disable', 'reenable', 'deprovision'],
  };
  const harnessed = harness({
    text: csvText([
      cellsOf({
        deviceId: 'dev-a',
        notes: 'changed',
        orgUnitPath: '/Schools/North',
      }),
    ]),
    devices: [device('dev-a', { notes: 'before', last_entity_sync: fresh() })],
    database: { claim: () => claimed },
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.deepEqual(
    [...new Set(harnessed.database.calls.renew.map((call) => call.attempt))],
    [7],
  );
  assert.deepEqual([...new Set(harnessed.database.calls.lineAttempts)], [7]);
  assert.deepEqual(
    harnessed.database.calls.finish.map((call) => call.attempt),
    [7],
  );
});

const SHEET_FILE_ID = 'fixture-sheet';
const CSV_FILE_ID = 'fixture-csv';
const DRIVE_SUBJECT = 'person@example.org';

/** The refusal text of a Drive source, which names the file that Drive answered. */
const driveSourceText = (name) =>
  deviceImportRefusalText('drive-source-unavailable', undefined, name);

/**
 * One Sheet for the Drive read (design section 7, steps 2 and 3): `spreadsheets.get` answers the
 * tab metadata, and each values request answers its slice of one thousand rows. The fake transport
 * serves tests only.
 */
function sheetDrive(rows, options = {}) {
  const transport = fakeDrive((call) => {
    if (options.fault !== undefined) {
      const reply = options.fault(call);
      if (reply !== undefined) return reply;
    }
    if (call.path === `/v4/spreadsheets/${SHEET_FILE_ID}`)
      return sheetAnswer([
        {
          sheetId: options.tabId ?? 0,
          title: options.title ?? 'Devices',
          index: 0,
          gridProperties: {
            columnCount: options.columns ?? DEVICE_EDIT_TEMPLATE_HEADERS.length,
            rowCount: options.rowCount ?? rows.length,
          },
        },
      ]);
    if (call.path.startsWith(`/v4/spreadsheets/${SHEET_FILE_ID}/values/`)) {
      const range = decodeURIComponent(call.path.split('/values/')[1]);
      const start = Number(/!A([0-9]+):/.exec(range)[1]) - 1;
      return valuesAnswer(rows.slice(start, start + 1000));
    }
    throw new Error(`Unexpected Drive call ${call.method} ${call.url}`);
  });
  return {
    calls: transport.sent,
    client: new GoogleDriveClient(transport.client, signal, {
      sleep: async () => undefined,
      random: () => 0,
    }),
  };
}

/** One CSV file in Drive, streamed in the given chunks (design section 7, step 5). */
function csvDrive(chunks, options = {}) {
  const transport = fakeDrive((call) => {
    if (options.fault !== undefined) {
      const reply = options.fault(call);
      if (reply !== undefined) return reply;
    }
    if (
      call.path === `/drive/v3/files/${CSV_FILE_ID}` &&
      call.query.alt === 'media'
    )
      return streamAnswer(chunks);
    throw new Error(`Unexpected Drive call ${call.method} ${call.url}`);
  });
  return {
    calls: transport.sent,
    client: new GoogleDriveClient(transport.client, signal, {
      sleep: async () => undefined,
      random: () => 0,
    }),
  };
}

/** One validation run over a Drive source (design section 7). */
function driveHarness(options = {}) {
  return harness({
    ...options,
    // A Drive job stores its source under the lease only after it reads Drive (step 7), so the
    // claim of a fresh Drive job carries no artifact.
    sourceArtifactId:
      options.sourceArtifactId === undefined ? null : options.sourceArtifactId,
    sourceType: options.sourceType ?? 'drive-sheet',
    sourceName: options.sourceName ?? 'Devices',
    sourceFileId:
      options.sourceFileId === undefined ? SHEET_FILE_ID : options.sourceFileId,
    sourceTabId: options.sourceTabId === undefined ? 0 : options.sourceTabId,
    driveSubject:
      options.driveSubject === undefined ? DRIVE_SUBJECT : options.driveSubject,
    drive:
      options.drive ??
      (options.client === undefined ? undefined : async () => options.client),
  });
}

/**
 * The report fixture of the Drive twin tests: one unchanged row, one row that the person hides,
 * one blank row that keeps its source position, and one unknown device.
 */
async function driveRows() {
  const unchanged = {
    deviceId: 'dev-a',
    status: 'ACTIVE',
    notes: 'note',
    orgUnitPath: '/Schools/North',
  };
  const hidden = {
    deviceId: 'dev-b',
    status: 'DISABLED',
    notes: 'new',
    orgUnitPath: '/Schools/North',
  };
  return [
    [...DEVICE_EDIT_TEMPLATE_HEADERS],
    cellsOf({ ...unchanged, checksum: await checksumOf(unchanged) }),
    [],
    // A row that the person hides in the Sheet. `values.get` still returns it, so it counts.
    [
      hidden.deviceId,
      '',
      '',
      hidden.status,
      '',
      '',
      '',
      hidden.notes,
      hidden.orgUnitPath,
    ],
    cellsOf({ deviceId: 'dev-c', orgUnitPath: '/Schools/North' }),
  ];
}

/** The devices of the report fixture: dev-a unchanged, dev-b proposed, dev-c unknown. */
function driveDevices() {
  return [
    device('dev-a', { notes: 'note', last_entity_sync: fresh() }),
    device('dev-b', { notes: 'old', last_entity_sync: stale() }),
  ];
}

test('a Sheet source reads its tab by ID and gives the report of its CSV twin', async () => {
  const rows = await driveRows();
  const sheet = sheetDrive(rows);
  const harnessed = driveHarness({
    client: sheet.client,
    devices: driveDevices(),
  });

  const answer = await harnessed.run();

  // Step 2: `spreadsheets.get` finds the tab by its ID, and the values read names its title.
  assert.equal(sheet.calls[0].method, 'GET');
  assert.equal(sheet.calls[0].path, `/v4/spreadsheets/${SHEET_FILE_ID}`);
  assert.match(sheet.calls[0].query.fields, /sheetId/);
  assert.deepEqual(
    sheet.calls
      .filter((call) => call.path.includes('/values/'))
      .map((call) => decodeURIComponent(call.path.split('/values/')[1])),
    ["'Devices'!A1:J1000"],
  );

  // Steps 3 and 4: each row pads to the header width, the hidden row counts, and the stage holds
  // every row in source order behind the byte order mark of an exported file.
  const twinRows = rows.map((row) => [
    ...row,
    ...Array(DEVICE_EDIT_TEMPLATE_HEADERS.length - row.length).fill(''),
  ]);
  // `csvText` writes the header row itself, so the twin takes the data rows only.
  const twinText = csvText(twinRows.slice(1));
  const staged = harnessed.store.staged('stage-1').toString('utf8');
  assert.equal(staged, `${CSV_BYTE_ORDER_MARK}${twinText}`);
  assert.deepEqual(harnessed.store.manifests, [
    {
      schemaVersion: DEVICE_IMPORT_SOURCE_SCHEMA_VERSION,
      maxBytes: GOOGLE_DRIVE_SOURCE_BYTES,
    },
  ]);

  // Step 7: the published stage is the job's source, linked under the lease and its attempt.
  assert.deepEqual(harnessed.store.published, ['stage-1']);
  assert.deepEqual(harnessed.database.calls.source, [
    {
      attempt: 1,
      artifactId: 'stage-1',
      sizeBytes: Buffer.byteLength(staged),
    },
  ]);
  assert.deepEqual(
    harnessed.database.calls.renew
      .slice(0, 3)
      .map((call) => [call.phase, call.done]),
    [
      ['drive-read', 0],
      ['drive-read', 3],
      ['header-check', 0],
    ],
  );

  // Acceptance: the CSV twin of the staged rows gives the same report.
  const twin = harness({ text: twinText, devices: driveDevices() });
  const twinAnswer = await twin.run();
  assert.equal(answer.outcome, 'completed');
  assert.equal(twinAnswer.outcome, 'completed');
  assert.deepEqual(answer.counts, twinAnswer.counts);
  assert.deepEqual(harnessed.database.calls.lines, twin.database.calls.lines);
  assert.deepEqual(
    harnessed.database.calls.finish[0].counts,
    twin.database.calls.finish[0].counts,
  );
});

test('a Drive CSV file streams its bytes and gives the uploaded file report', async () => {
  const unchanged = {
    deviceId: 'dev-a',
    status: 'ACTIVE',
    notes: 'note',
    orgUnitPath: '/Schools/North',
  };
  const changed = {
    deviceId: 'dev-b',
    status: 'DISABLED',
    notes: 'Zoë, "new" note',
    orgUnitPath: '/Schools/North',
  };
  const text = csvText([
    cellsOf({ ...unchanged, checksum: await checksumOf(unchanged) }),
    cellsOf(changed),
  ]);
  // A chunk of five bytes splits quoted cells and the two bytes of `ë`, so the read proves that a
  // chunk boundary changes nothing (design section 7, step 5).
  const bytes = Buffer.from(text, 'utf8');
  const chunks = [];
  for (let start = 0; start < bytes.length; start += 5)
    chunks.push(bytes.subarray(start, start + 5));
  const csv = csvDrive(chunks);
  const harnessed = driveHarness({
    client: csv.client,
    sourceType: 'drive-csv',
    sourceFileId: CSV_FILE_ID,
    sourceName: 'devices.csv',
    sourceTabId: null,
    devices: driveDevices(),
  });

  const answer = await harnessed.run();

  assert.equal(csv.calls.length, 1);
  assert.equal(csv.calls[0].path, `/drive/v3/files/${CSV_FILE_ID}`);
  assert.equal(csv.calls[0].query.alt, 'media');
  assert.equal(csv.calls[0].responseType, 'stream');
  // Step 5: the stage holds the file's own bytes, and the reader counts its records.
  assert.deepEqual(harnessed.store.staged('stage-1'), bytes);
  assert.deepEqual(harnessed.store.published, ['stage-1']);
  assert.deepEqual(
    harnessed.database.calls.renew.slice(0, 3).map((call) => call.phase),
    ['drive-read', 'drive-read', 'header-check'],
  );

  // Acceptance: the uploaded copy of the same bytes gives the same report.
  const twin = harness({ text, devices: driveDevices() });
  const twinAnswer = await twin.run();
  assert.equal(answer.outcome, 'completed');
  assert.deepEqual(answer.counts, twinAnswer.counts);
  assert.deepEqual(harnessed.database.calls.lines, twin.database.calls.lines);
});

test('the drive-read phase counts the data rows of the source', async () => {
  const rows = [
    // A blank row above the header keeps its source row and counts no data row.
    [],
    [...DEVICE_EDIT_TEMPLATE_HEADERS],
    cellsOf({ deviceId: 'dev-a', orgUnitPath: '/Schools/North' }),
    cellsOf({ deviceId: 'dev-b', orgUnitPath: '/Schools/North' }),
    cellsOf({ deviceId: 'dev-c', orgUnitPath: '/Schools/North' }),
  ];
  const sheet = sheetDrive(rows);
  const harnessed = driveHarness({
    client: sheet.client,
    batchSize: 2,
    devices: [
      device('dev-a', { last_entity_sync: fresh() }),
      device('dev-b', { last_entity_sync: fresh() }),
      device('dev-c', { last_entity_sync: fresh() }),
    ],
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  // Step 6: the phase counts one thousand rows at a time, and the close of the read counts the
  // rows that the last call left. The header row counts none. The first write opens the phase.
  assert.deepEqual(
    harnessed.database.calls.renew
      .filter((call) => call.phase === 'drive-read')
      .map((call) => call.done),
    [0, 2, 3],
  );
  assert.deepEqual(
    harnessed.database.calls.renew.slice(0, 4).map((call) => call.phase),
    ['drive-read', 'drive-read', 'drive-read', 'header-check'],
  );
});

test('a Sheet row right of the header refuses as ragged-record and keeps no stage', async () => {
  const rows = [
    [...DEVICE_EDIT_TEMPLATE_HEADERS],
    [...cellsOf({ deviceId: 'dev-a', orgUnitPath: '/Schools/North' }), 'extra'],
  ];
  const sheet = sheetDrive(rows);
  const harnessed = driveHarness({ client: sheet.client });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.failure, 'invalid-response');
  assert.equal(answer.refusal, 'ragged-record');
  assert.equal(
    harnessed.database.calls.finish[0].refusalText,
    deviceImportRefusalText('ragged-record'),
  );
  // The stage failed inside the read, so the job holds no artifact and no line.
  assert.deepEqual(harnessed.store.published, []);
  assert.deepEqual(harnessed.store.removed, []);
  assert.equal(harnessed.database.calls.source.length, 0);
  assert.equal(harnessed.database.calls.lines.length, 0);
});

test('a tab of more than 50,000 data rows refuses as too-many-rows', async () => {
  const total = 50_002;
  const rows = [['Device ID']];
  for (let index = 1; index < total; index += 1) rows.push(['device']);
  const sheet = sheetDrive(rows);
  const harnessed = driveHarness({ client: sheet.client });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.failure, 'invalid-response');
  assert.equal(answer.refusal, 'too-many-rows');
  assert.equal(
    harnessed.database.calls.finish[0].refusalText,
    deviceImportRefusalText('too-many-rows'),
  );
  assert.deepEqual(harnessed.store.published, []);
  assert.equal(harnessed.database.calls.source.length, 0);
});

test('a Drive CSV file above 50,000 data rows refuses as too-many-rows', async () => {
  const lines = ['Device ID'];
  for (let index = 0; index < DEVICE_IMPORT_ROW_LIMIT + 1; index += 1)
    lines.push(`dev-${index}`);
  const csv = csvDrive([Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8')]);
  const harnessed = driveHarness({
    client: csv.client,
    sourceType: 'drive-csv',
    sourceFileId: CSV_FILE_ID,
    sourceTabId: null,
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.failure, 'invalid-response');
  assert.equal(answer.refusal, 'too-many-rows');
  assert.equal(
    harnessed.database.calls.finish[0].refusalText,
    deviceImportRefusalText('too-many-rows'),
  );
  assert.deepEqual(harnessed.store.published, []);
  assert.equal(harnessed.database.calls.source.length, 0);
});

test('a Drive CSV file that is not UTF-8 refuses as unreadable', async () => {
  // A truncated two-byte sequence at the end of the stream.
  const csv = csvDrive([
    Buffer.from('Device ID\r\ndev-a', 'utf8'),
    Buffer.from([0xe2, 0x82]),
  ]);
  const harnessed = driveHarness({
    client: csv.client,
    sourceType: 'drive-csv',
    sourceFileId: CSV_FILE_ID,
    sourceTabId: null,
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.failure, 'invalid-response');
  assert.equal(answer.refusal, 'unreadable-file');
  assert.equal(
    harnessed.database.calls.finish[0].refusalText,
    deviceImportRefusalText('unreadable-file'),
  );
  assert.deepEqual(harnessed.store.published, []);
  assert.equal(harnessed.database.calls.source.length, 0);
});

test('a source past its cap keeps the refusal of the cap', async () => {
  const oversized = async () => ({
    async readTab() {
      throw new GoogleDriveError('rows-too-large');
    },
    async *stream() {
      yield Buffer.from('Device ID\r\n');
      throw new GoogleDriveError('source-too-large');
    },
  });

  const streamed = driveHarness({
    drive: oversized,
    sourceType: 'drive-csv',
    sourceFileId: CSV_FILE_ID,
    sourceTabId: null,
  });
  const streamedAnswer = await streamed.run();
  assert.equal(streamedAnswer.failure, 'invalid-response');
  assert.equal(streamedAnswer.refusal, 'source-too-large');
  assert.equal(
    streamed.database.calls.finish[0].refusalText,
    deviceImportRefusalText('source-too-large'),
  );
  assert.deepEqual(streamed.store.published, []);
  assert.equal(streamed.database.calls.source.length, 0);

  const sheet = driveHarness({ drive: oversized });
  const sheetAnswer = await sheet.run();
  assert.equal(sheetAnswer.failure, 'invalid-response');
  assert.equal(sheetAnswer.refusal, 'rows-too-large');
  assert.equal(
    sheet.database.calls.finish[0].refusalText,
    deviceImportRefusalText('rows-too-large'),
  );
  assert.deepEqual(sheet.store.published, []);
  assert.equal(sheet.database.calls.source.length, 0);
});

test('a missing file, a missing tab, and a refused token name the file', async () => {
  const name = 'devices.csv';
  const cases = [
    {
      label: 'a 404 answer',
      build: () => {
        const sheet = sheetDrive([[...DEVICE_EDIT_TEMPLATE_HEADERS]], {
          fault: (call) =>
            call.path === `/v4/spreadsheets/${SHEET_FILE_ID}`
              ? googleError(404, 'notFound')
              : undefined,
        });
        return driveHarness({ client: sheet.client, sourceName: name });
      },
    },
    {
      label: 'a 403 media answer',
      build: () => {
        const csv = csvDrive([], {
          fault: () => googleError(403, 'forbidden'),
        });
        return driveHarness({
          client: csv.client,
          sourceType: 'drive-csv',
          sourceFileId: CSV_FILE_ID,
          sourceTabId: null,
          sourceName: name,
        });
      },
    },
    {
      label: 'a missing tab',
      build: () => {
        // The claim names tab 0, and the Sheet lists only tab 7.
        const sheet = sheetDrive([[...DEVICE_EDIT_TEMPLATE_HEADERS]], {
          tabId: 7,
        });
        return driveHarness({ client: sheet.client, sourceName: name });
      },
    },
    ...[
      'credential-rejected',
      'delegation-not-authorized',
      'scope-mismatch',
    ].map((code) => ({
      label: `a ${code} token`,
      build: () =>
        driveHarness({
          sourceName: name,
          drive: async () => {
            throw new GoogleConnectionError(code);
          },
        }),
    })),
  ];
  for (const entry of cases) {
    const harnessed = entry.build();
    const answer = await harnessed.run();
    assert.equal(answer.outcome, 'failed', entry.label);
    assert.equal(answer.failure, 'invalid-response', entry.label);
    assert.equal(answer.refusal, 'drive-source-unavailable', entry.label);
    assert.equal(
      harnessed.database.calls.finish[0].refusalText,
      driveSourceText(name),
      entry.label,
    );
    assert.deepEqual(harnessed.store.published, [], entry.label);
    assert.equal(harnessed.database.calls.source.length, 0, entry.label);
    assert.equal(harnessed.database.calls.lines.length, 0, entry.label);
    // The run writes the Drive read phase before it touches Drive, so the stored job row names
    // the phase that failed (design section 2).
    assert.deepEqual(
      harnessed.database.calls.renew.map((call) => call.phase),
      ['drive-read'],
      entry.label,
    );
  }
});

test('the production stage boundary keeps the source refusal and failure', async () => {
  // `createArtifactStore` answers one error for every stage fault, so the source outcome must
  // survive inside the iterator (review R1). Each case runs through that boundary.
  const name = 'devices.csv';
  const header = [...DEVICE_EDIT_TEMPLATE_HEADERS];
  const store = { sanitizeStage: true };
  const cases = [
    {
      label: 'a Sheet metadata 404',
      failure: 'invalid-response',
      refusal: 'drive-source-unavailable',
      text: driveSourceText(name),
      build: () => {
        const sheet = sheetDrive([header], {
          fault: (call) =>
            call.path === `/v4/spreadsheets/${SHEET_FILE_ID}`
              ? googleError(404, 'notFound')
              : undefined,
        });
        return driveHarness({ client: sheet.client, sourceName: name, store });
      },
    },
    {
      label: 'a Sheet value right of the header',
      failure: 'invalid-response',
      refusal: 'ragged-record',
      text: deviceImportRefusalText('ragged-record'),
      build: () => {
        const sheet = sheetDrive([
          header,
          [...cellsOf({ deviceId: 'dev-a' }), 'extra'],
        ]);
        return driveHarness({ client: sheet.client, sourceName: name, store });
      },
    },
    {
      label: 'an exhausted Sheet window',
      failure: 'provider-unavailable',
      refusal: null,
      text: null,
      build: () => {
        const sheet = sheetDrive([header], {
          fault: (call) =>
            call.path.includes('/values/')
              ? googleError(503, 'backendError')
              : undefined,
        });
        return driveHarness({ client: sheet.client, sourceName: name, store });
      },
    },
    {
      label: 'a Sheet window above its byte cap',
      failure: 'invalid-response',
      refusal: 'rows-too-large',
      text: deviceImportRefusalText('rows-too-large'),
      build: () =>
        driveHarness({
          sourceName: name,
          store,
          drive: async () => ({
            async readTab() {
              throw new GoogleDriveError('rows-too-large');
            },
            async *stream() {
              // The Sheet branch never reads the media stream.
              yield Buffer.alloc(0);
            },
          }),
        }),
    },
    {
      label: 'a Drive CSV media 403',
      failure: 'invalid-response',
      refusal: 'drive-source-unavailable',
      text: driveSourceText(name),
      build: () => {
        const csv = csvDrive([], {
          fault: () => googleError(403, 'forbidden'),
        });
        return driveHarness({
          client: csv.client,
          sourceType: 'drive-csv',
          sourceFileId: CSV_FILE_ID,
          sourceTabId: null,
          sourceName: name,
          store,
        });
      },
    },
    {
      label: 'a Drive CSV file that is not UTF-8',
      failure: 'invalid-response',
      refusal: 'unreadable-file',
      text: deviceImportRefusalText('unreadable-file'),
      build: () => {
        const csv = csvDrive([
          Buffer.from('Device ID\r\ndev-a', 'utf8'),
          Buffer.from([0xe2, 0x82]),
        ]);
        return driveHarness({
          client: csv.client,
          sourceType: 'drive-csv',
          sourceFileId: CSV_FILE_ID,
          sourceTabId: null,
          sourceName: name,
          store,
        });
      },
    },
  ];
  for (const entry of cases) {
    const harnessed = entry.build();
    const answer = await harnessed.run();
    assert.equal(answer.outcome, 'failed', entry.label);
    assert.equal(answer.failure, entry.failure, entry.label);
    assert.equal(answer.refusal, entry.refusal, entry.label);
    assert.equal(
      harnessed.database.calls.finish[0].failure,
      entry.failure,
      entry.label,
    );
    assert.equal(
      harnessed.database.calls.finish[0].refusalText,
      entry.text,
      entry.label,
    );
    assert.deepEqual(harnessed.store.published, [], entry.label);
    assert.equal(harnessed.database.calls.source.length, 0, entry.label);
  }
});

test('a stage fault with no source fault stays storage-unavailable', async () => {
  // The control of the source capture: a store that fails after it read the source is a storage
  // fault, not a source outcome (review R1).
  const sheet = sheetDrive([[...DEVICE_EDIT_TEMPLATE_HEADERS]]);
  const harnessed = driveHarness({
    client: sheet.client,
    store: { sanitizeStage: true, stageFailure: true },
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.failure, 'storage-unavailable');
  assert.equal(answer.refusal, null);
  assert.equal(
    harnessed.database.calls.finish[0].failure,
    'storage-unavailable',
  );
  assert.equal(harnessed.database.calls.finish[0].refusalText, null);
  assert.deepEqual(harnessed.store.published, []);
  assert.equal(harnessed.database.calls.source.length, 0);
});

test('a CSV body reset after a delivered prefix fails as network-failure', async () => {
  const prefix = 'Device ID\r\ndev-a';
  const reset = async function* () {
    yield Buffer.from(prefix, 'utf8');
    throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  };
  for (const sanitizeStage of [false, true]) {
    const csv = csvDrive(reset());
    const harnessed = driveHarness({
      client: csv.client,
      sourceType: 'drive-csv',
      sourceFileId: CSV_FILE_ID,
      sourceTabId: null,
      sourceName: 'devices.csv',
      store: { sanitizeStage },
    });

    const answer = await harnessed.run();

    const at = sanitizeStage
      ? 'behind the production stage boundary'
      : 'behind the transparent stage';
    assert.equal(answer.outcome, 'failed', at);
    assert.equal(answer.failure, 'network-failure', at);
    assert.equal(answer.refusal, null, at);
    assert.equal(
      harnessed.database.calls.finish[0].failure,
      'network-failure',
      at,
    );
    assert.equal(harnessed.database.calls.finish[0].refusalText, null, at);
    assert.deepEqual(harnessed.store.published, [], at);
    assert.equal(harnessed.database.calls.source.length, 0, at);
    assert.equal(csv.calls.length, 1, at);
    // The stage consumed the prefix before the body reset.
    assert.deepEqual(harnessed.events, ['stage', 'stage-failed'], at);
  }
});

test('an exhausted Google fault fails the job with its code', async () => {
  const sheet = sheetDrive([[...DEVICE_EDIT_TEMPLATE_HEADERS]], {
    fault: (call) =>
      call.path.includes('/values/')
        ? googleError(503, 'backendError')
        : undefined,
  });
  const harnessed = driveHarness({ client: sheet.client });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'failed');
  assert.equal(answer.failure, 'provider-unavailable');
  assert.equal(answer.refusal, null);
  assert.equal(
    harnessed.database.calls.finish[0].failure,
    'provider-unavailable',
  );
  assert.equal(harnessed.database.calls.finish[0].refusal, null);
  // Step 2: the read tried the window five times before it failed.
  assert.equal(
    sheet.calls.filter((call) => call.path.includes('/values/')).length,
    5,
  );

  const network = driveHarness({
    drive: async () => {
      throw new GoogleConnectionError('network-failure');
    },
  });
  const networkAnswer = await network.run();
  assert.equal(networkAnswer.outcome, 'failed');
  assert.equal(networkAnswer.failure, 'network-failure');
  assert.equal(networkAnswer.refusal, null);
});

test('a Drive claim without its file, tab, or subject fails drive-unavailable', async () => {
  const guard = async () => {
    throw new Error('A claim that misses a field read Drive.');
  };
  const cases = [
    { sourceFileId: null, drive: guard },
    { sourceTabId: null, drive: guard },
    { driveSubject: null, drive: guard },
    {},
  ];
  for (const [index, options] of cases.entries()) {
    const harnessed = driveHarness(options);
    const answer = await harnessed.run();
    assert.equal(answer.outcome, 'failed', `case ${index}`);
    assert.equal(answer.failure, 'drive-unavailable', `case ${index}`);
    assert.equal(answer.refusal, null, `case ${index}`);
    assert.deepEqual(harnessed.store.published, [], `case ${index}`);
  }
});

test('a revalidation reads the stored source and calls no Drive method', async () => {
  const unchanged = {
    deviceId: 'dev-a',
    status: 'ACTIVE',
    notes: 'note',
    orgUnitPath: '/Schools/North',
  };
  const text = csvText([
    cellsOf({ ...unchanged, checksum: await checksumOf(unchanged) }),
  ]);
  let calls = 0;
  const harnessed = harness({
    text,
    sourceType: 'drive-sheet',
    sourceArtifactId: artifactId,
    sourceFileId: SHEET_FILE_ID,
    sourceTabId: 0,
    driveSubject: DRIVE_SUBJECT,
    drive: async () => {
      calls += 1;
      throw new Error('The revalidation read Drive.');
    },
    devices: driveDevices(),
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'completed');
  assert.equal(calls, 0);
  assert.deepEqual(harnessed.store.calls, [artifactId, artifactId]);
  assert.deepEqual(harnessed.store.manifests, []);
  assert.deepEqual(harnessed.store.published, []);
});

test('a source link that the lease fences removes the stage and keeps no report', async () => {
  const sheet = sheetDrive(await driveRows());
  const harnessed = driveHarness({
    client: sheet.client,
    database: { storeSource: () => ({ outcome: 'fenced' }) },
  });

  const answer = await harnessed.run();

  assert.equal(answer.outcome, 'fenced');
  assert.deepEqual(harnessed.store.published, ['stage-1']);
  assert.deepEqual(harnessed.store.removed, ['stage-1']);
  assert.equal(harnessed.database.calls.finish.length, 0);
});

test('a cancel during the Drive read publishes no stage and keeps no report', async () => {
  for (const sanitizeStage of [false, true]) {
    const sheet = sheetDrive(await driveRows());
    const harnessed = driveHarness({
      client: sheet.client,
      batchSize: 1,
      database: {
        renew: (phase) => (phase === 'drive-read' ? 'done' : 'renewed'),
      },
      store: { sanitizeStage },
    });

    const answer = await harnessed.run();

    // A stop keeps its outcome through the production stage boundary too (review R1).
    const at = sanitizeStage
      ? 'behind the production stage boundary'
      : 'behind the transparent stage';
    assert.equal(answer.outcome, 'cancelled', at);
    assert.deepEqual(harnessed.store.published, [], at);
    assert.equal(harnessed.database.calls.source.length, 0, at);
    assert.equal(harnessed.database.calls.finish[0].counts, null, at);
    assert.equal(harnessed.database.calls.finish[0].failure, null, at);
  }
});

test('the dispatch route answers one validation request', async () => {
  const answers = [];
  const google = {
    async importDevices(input) {
      answers.push(input);
      return {
        outcome: 'completed',
        displayId: 'IMP-001',
        status: 'completed-with-errors',
        counts: {
          rows: 2,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 1,
          rejected: 1,
          candidateRows: 2,
          staleDevicesRead: 1,
          oldestObservedAt: null,
        },
        plan: null,
      };
    },
  };
  const response = recorded();
  const handled = await handleDeviceImportDispatch(
    inbound({ executionId: 'exec-1', ...request }),
    response,
    { secret, signal },
    google,
  );

  assert.equal(handled, true);
  assert.equal(response.statusCode, 200);
  // The route answers the job outcome and the stored status of a completed job.
  assert.equal(response.payload.outcome, 'completed');
  assert.equal(response.payload.status, 'completed-with-errors');
  assert.equal(response.payload.executionId, 'exec-1');
  assert.equal(response.payload.correlationId, correlationId);
  assert.equal(response.payload.displayId, 'IMP-001');
  assert.deepEqual(answers, [request]);
});

test('the dispatch route retries a store failure and refuses a bad payload', async () => {
  const unavailable = recorded();
  await handleDeviceImportDispatch(
    inbound({ executionId: 'exec-1', ...request }),
    unavailable,
    { secret, signal },
    {
      async importDevices() {
        throw new Error('artifact-store-failed');
      },
    },
  );
  assert.equal(unavailable.statusCode, 503);
  assert.deepEqual(unavailable.payload, { error: 'device-import-unavailable' });

  const invalid = recorded();
  await handleDeviceImportDispatch(
    inbound({ ...request, leaseId: 'not-a-uuid' }),
    invalid,
    { secret, signal },
    {
      async importDevices() {
        return { outcome: 'done' };
      },
    },
  );
  assert.equal(invalid.statusCode, 400);
  assert.deepEqual(invalid.payload, { error: 'invalid-payload' });

  const unauthorized = recorded();
  await handleDeviceImportDispatch(
    inbound({ executionId: 'exec-1', ...request }, 'Bearer ' + 'x'.repeat(32)),
    unauthorized,
    { secret, signal },
    {
      async importDevices() {
        return { outcome: 'done' };
      },
    },
  );
  assert.equal(unauthorized.statusCode, 401);
});

/** One JSON request of the dispatch route. */
function inbound(body, authorization = `Bearer ${secret}`) {
  const stream = Readable.from([Buffer.from(JSON.stringify(body))]);
  stream.method = 'POST';
  stream.url = '/dispatch/device-import';
  stream.headers = {
    authorization,
    'content-type': 'application/json',
  };
  return stream;
}

/** One recorded answer of the dispatch route. */
function recorded() {
  return {
    statusCode: 0,
    payload: null,
    writeHead(statusCode) {
      this.statusCode = statusCode;
    },
    end(text) {
      this.payload = JSON.parse(text);
    },
  };
}
