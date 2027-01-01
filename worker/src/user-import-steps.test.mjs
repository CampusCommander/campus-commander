/**
 * The parts of a user import validation (Users S5-W2a): the file, the batches, and the refresh.
 * The cases run a test type through the real step frame and a real file store. PostgreSQL, Redis,
 * and Google are doubles. No production file holds this type. All users are made up.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { format, inspect } from 'node:util';
import pg from 'pg';
import {
  CSV_MAX_RECORD_CELLS,
  createCsvReader,
  createCsvWriter,
  deviceImportRefusalText,
  ENTITY_INFLIGHT_SECONDS,
  entityEventsChannel,
  entityKey,
  inflightKey,
  matchUserEditHeaders,
  USER_IMPORT_ADMINISTRATOR_WARNING,
  USER_IMPORT_REJECTION_TEXTS,
  USER_IMPORT_SPLIT_ROW_TEXTS,
  userEditAttributeAnswer,
  userEditColumns,
  userEditRowChecksum,
  userEditUnguardCell,
  userEditUserIdAnswer,
  userEditUserIdCell,
  userImportChangeSchema,
  userImportOutputsSchema,
  userImportRefusedRowSchema,
  userImportStepIndexSchema,
  userImportUnitRejectionText,
  userImportValidatedRowSchema,
} from '@campus/application-contracts';
import { GoogleConnectionError } from '@campus/google-connection';
import {
  batchPath,
  batchResultsPath,
  createJobFileStore,
  jobConfigPath,
  resultsPath,
  stepIndexPath,
  uploadPath,
} from '@campus/job-files';
import { readSourceRecords } from './device-import-steps.ts';
import { JobStepFrame } from './job-steps.ts';
import { userExportJobTypes } from './user-export-steps.ts';
import {
  userImportJobTypes,
  userImportParts,
  USER_IMPORT_BATCH_MAX_BYTES,
  USER_IMPORT_VALIDATE_CONCURRENCY,
} from './user-import-steps.ts';
import {
  libreOfficeRecord,
  seeded,
  textImport,
} from '../../libs/application-contracts/src/lib/spreadsheet.fixture.mjs';

const READ_SOURCE = 'readSource';
const customerId = 'C0123456';
const maximumBytes = 200_000_000;
const nowDate = new Date('2026-12-25T12:00:00.000Z');
const now = () => nowDate;
const observedAt = nowDate.toISOString();

let location;
before(async () => {
  location = await mkdtemp(join(tmpdir(), 'cc-user-import-'));
});
after(async () => {
  if (location) await rm(location, { recursive: true, force: true });
});

const field = (fieldName, fieldType = 'STRING', overrides = {}) => ({
  fieldId: `fld-${fieldName}`,
  fieldName,
  displayName: fieldName,
  fieldType,
  multiValued: false,
  indexed: true,
  readAccessType: 'ADMINS_AND_SELF',
  numericIndexingSpec: null,
  holders: 1,
  ...overrides,
});
const category = (schemaName, ...fields) => ({
  schemaId: `sch-${schemaName}`,
  schemaName,
  displayName: schemaName,
  etag: 'etag-1',
  fields,
  holders: 1,
  readAt: null,
});
const roomCategory = () => category('Student_Data', field('Room'));
const studentData = category(
  'Student_Data',
  field('Grade', 'INT64', {
    displayName: 'Grade level',
    numericIndexingSpec: { minValue: 1, maxValue: 12 },
  }),
  field('Clubs', 'STRING', { multiValued: true }),
  field('Student_ID', 'STRING', { displayName: 'Student ID' }),
  field('Room'),
  field('Bus', 'BOOL'),
  field('Phone', 'PHONE'),
);
const protoCategory = category(
  '__proto__',
  field('constructor', 'STRING', { displayName: 'Constructor value' }),
);
const categories = [studentData, protoCategory];

const idOf = (number) => String(10n ** 20n + BigInt(number));

/** One user as Google answers it. */
const userObs = (number, overrides = {}) => ({
  userId: idOf(number),
  primaryEmail: `user.${number}@example.org`,
  orgUnitPath: '/Students',
  givenName: 'User',
  familyName: `Number ${number}`,
  fullName: `User Number ${number}`,
  suspended: false,
  suspensionReason: null,
  archived: false,
  lastLoginTime: null,
  creationTime: null,
  twoStepEnrolled: false,
  isAdmin: false,
  isDelegatedAdmin: false,
  department: null,
  title: null,
  aliases: [],
  customSchemas: {},
  ...overrides,
});

/** One row of the user read of `userExportJobTypes`. */
const exportRowOf = (user) => ({
  userId: user.userId,
  primaryEmail: user.primaryEmail,
  orgUnitPath: user.orgUnitPath,
  fullName: user.fullName,
  suspended: user.suspended,
  archived: user.archived,
  lastLoginTime:
    user.lastLoginTime === null ? null : new Date(user.lastLoginTime),
  creationTime: user.creationTime === null ? null : new Date(user.creationTime),
  twoStepEnrolled: user.twoStepEnrolled,
  isAdmin: user.isAdmin,
  isDelegatedAdmin: user.isDelegatedAdmin,
  department: user.department,
  title: user.title,
  customSchemas: user.customSchemas,
});

/** A CSV file as the writer of the export writes it. */
function csvOf(rows) {
  const writer = createCsvWriter();
  let text = writer.start();
  for (const cells of rows) text += writer.row(cells);
  return text;
}

/** The cells of a file. The reader drops the byte order mark. */
function recordsOf(text) {
  const reader = createCsvReader();
  return [...reader.push(text), ...reader.end()].map(({ cells }) => cells);
}

/**
 * The edit file that `userExportJobTypes` writes for these users, with the real export step.
 * The categories are the ones of the export request.
 */
async function exportFileOf(users, exportCategories = [studentData]) {
  const [definition] = userExportJobTypes({
    database: {
      async query(_text, values) {
        const ids = values[2];
        return {
          rows: ids.map((id) =>
            exportRowOf(users.find((user) => user.userId === id)),
          ),
        };
      },
    },
  });
  const arrays = await definition.handlers.buildExport.sendRound(
    users.map((user) => ({ [user.userId]: {} })),
    {
      jobId: randomUUID(),
      executionId: randomUUID(),
      customerId,
      correlationId: randomUUID(),
      step: 'buildExport',
      batch: 0,
      attempt: 0,
      batchCount: 1,
      displayId: 'EXP-001',
      options: { purpose: 'edit', columns: [], categories: exportCategories },
      signal: new AbortController().signal,
      log: () => undefined,
    },
  );
  assert.deepEqual(arrays.failure, []);
  const headers = userEditColumns(exportCategories).map(({ header }) => header);
  const rows = arrays.success.map((entry) => Object.values(entry)[0].cells);
  return csvOf([headers, ...rows]);
}

/**
 * What the candidate record of a row holds: each kept column once unguarded with the kind of its
 * column, each other column blank. It reads the header as the source step does.
 */
function mappedCells(
  headerCells,
  cells,
  fileCategories,
  mode = 'sync-changes',
) {
  const columns = userEditColumns(fileCategories);
  const answer = matchUserEditHeaders(headerCells, columns, mode);
  assert.equal(answer.ok, true, answer.reason);
  const { match } = answer;
  const kinds = new Map(columns.map(({ key, kind }) => [key, kind]));
  const kindOfIndex = new Map();
  for (const { key, index } of [...match.columns, ...match.attributes])
    kindOfIndex.set(index, kinds.get(key) ?? 'text');
  const keptKeys = new Set([
    'name',
    'primaryEmail',
    'newStatus',
    'orgUnitPath',
    'checksum',
  ]);
  const kept = new Set([
    ...match.columns
      .filter(({ key }) => keptKeys.has(key))
      .map(({ index }) => index),
    ...match.attributes
      .filter(({ attribute }) => attribute !== null)
      .map(({ index }) => index),
  ]);
  return cells.map((cell, index) =>
    kept.has(index)
      ? userEditUnguardCell(cell, kindOfIndex.get(index) ?? 'text')
      : '',
  );
}

/** The job functions that the frame calls for one job, and the user statements of the cache. */
function jobDatabase(job, state) {
  const finished = ['succeeded', 'failed', 'cancelled', 'skipped'];
  const execution = {
    executionId: randomUUID(),
    jobId: job.jobId,
    status: 'queued',
    startedAt: null,
    cancelRequested: false,
    steps: [],
  };
  const batches = new Map();
  const publication = { revision: 1 };
  const stepOf = (name) => execution.steps.find((step) => step.name === name);
  const doneAnswer = ({ successCount, failureCount }) => ({
    outcome: 'done',
    successCount,
    failureCount,
    cancelRequested: false,
  });
  const credential = {
    generation: 1,
    credentialId: 'credential-1',
    envelope: { key: 'envelope-1' },
  };
  const functions = {
    begin_job_execution([, , , , steps]) {
      execution.steps = steps.map((name, position) => ({
        name,
        position,
        status: 'pending',
        batchCount: null,
      }));
      return { executionId: execution.executionId, number: 1, publication };
    },
    read_job_execution: () => structuredClone(execution),
    start_job_execution_step([, , name, counts]) {
      execution.status = 'running';
      Object.assign(stepOf(name), {
        status: 'running',
        batchCount: counts.length,
      });
      for (const batch of counts.keys())
        batches.set(`${name}:${batch}`, { status: 'pending', attempt: null });
      return { outcome: 'running', statusChanged: true, publication };
    },
    claim_job_execution_batch([, , name, number, attempt]) {
      const batch = batches.get(`${name}:${number}`);
      if (finished.includes(batch.status)) return doneAnswer(batch);
      if (batch.status === 'running')
        return { outcome: 'running', cancelRequested: false };
      Object.assign(batch, { status: 'running', attempt });
      return { outcome: 'running', cancelRequested: false, publication };
    },
    release_job_execution_batch([, , name, number]) {
      batches.get(`${name}:${number}`).released = true;
      return { outcome: 'released' };
    },
    recover_job_execution_batch([, , name, number]) {
      const batch = batches.get(`${name}:${number}`);
      if (!batch.released) return { outcome: 'busy' };
      batch.released = false;
      return { outcome: 'recovered' };
    },
    finish_job_execution_batch([, , name, number, , status, ...counts]) {
      const batch = batches.get(`${name}:${number}`);
      const [successCount, failureCount] = counts;
      Object.assign(batch, { status, successCount, failureCount });
      return { ...doneAnswer(batch), outcome: status, publication };
    },
    finish_job_execution_step([, , name, status]) {
      stepOf(name).status = status;
      return { outcome: status, publication };
    },
    finalize_job_execution([, , status]) {
      execution.status = status;
      return { status, outcome: 'finished' };
    },
    job_google_credential: () => credential,
  };
  const query = async (text, values = []) => {
    if (text.startsWith('SET LOCAL')) return { rows: [] };
    if (text.includes('FROM cc.jobs'))
      return { rows: [{ ...job, displayId: 'IMP-001', createdAt: null }] };
    if (text.includes('job_google_credential')) {
      state.calls.push({ name: 'job_google_credential', values: [] });
      await state.at?.('job_google_credential', values);
      return { rows: [{ result: functions.job_google_credential() }] };
    }
    if (text.includes('read_user_records')) {
      state.calls.push({ name: 'read_user_records', values });
      await state.at?.('read_user_records', values);
      const ids = JSON.parse(values[1]);
      return {
        rows: [
          {
            result: ids
              .filter((id) => state.records.has(id) && !state.removed.has(id))
              .map((id) => ({ ...state.records.get(id) })),
          },
        ],
      };
    }
    if (text.includes('upsert_users')) {
      state.calls.push({ name: 'upsert_users', values });
      await state.at?.('upsert_users', values);
      for (const observation of JSON.parse(values[1])) {
        const previous = state.records.get(observation.userId);
        state.records.set(observation.userId, {
          version: (previous?.version ?? 0) + 1,
          record: { ...observation, lastEntitySync: values[2] },
        });
        state.removed.delete(observation.userId);
      }
      return { rows: [{ result: null }] };
    }
    if (text.includes('soft_delete_users')) {
      state.calls.push({ name: 'soft_delete_users', values });
      await state.at?.('soft_delete_users', values);
      const ids = JSON.parse(values[1]);
      const removed = ids.filter(
        (id) => state.records.has(id) && !state.removed.has(id),
      );
      for (const id of removed) state.removed.add(id);
      return { rows: [{ result: removed }] };
    }
    if (text.includes('last_entity_sync < $4::timestamptz')) {
      state.calls.push({ name: 'user_stale', values });
      await state.at?.('user_stale', values);
      const ids = values[2];
      const cutoff = new Date(values[3]).getTime();
      const rows = ids
        .filter((id) => {
          const entry = state.records.get(id);
          if (entry === undefined || state.removed.has(id)) return false;
          if (state.hidden?.has(id)) return false;
          return Date.parse(entry.record.lastEntitySync) < cutoff;
        })
        .map((userId) => ({ userId }));
      return { rows };
    }
    if (text.includes('"writeOutside"')) {
      state.calls.push({ name: 'user_validate', values });
      await state.at?.('user_validate', values);
      const ids = values[2];
      const rows = ids.flatMap((id) => {
        const entry = state.records.get(id);
        if (entry === undefined || state.removed.has(id)) return [];
        if (state.hidden?.has(id)) return [];
        const record = entry.record;
        return [
          {
            userId: id,
            primaryEmail: record.primaryEmail,
            fullName: record.fullName,
            orgUnitPath: record.orgUnitPath,
            suspended: record.suspended,
            archived: record.archived,
            customSchemas: record.customSchemas ?? {},
            lastEntitySync: new Date(record.lastEntitySync),
            writeOutside:
              state.outsideAll === true || state.writeOutside?.has(id) === true,
            bulkOutside:
              state.outsideAll === true || state.bulkOutside?.has(id) === true,
          },
        ];
      });
      return { rows };
    }
    if (text.includes('FROM cc.org_units')) {
      state.calls.push({ name: 'user_units', values });
      await state.at?.('user_units', values);
      const units = state.units ?? ['/Students'];
      return { rows: units.map((orgUnitPath) => ({ orgUnitPath })) };
    }
    if (text.includes('SELECT item_id AS "itemId",outside')) {
      state.calls.push({ name: 'user_destination', values });
      await state.at?.('user_destination', values);
      const items = JSON.parse(values[2]);
      return {
        rows: items.map((item) => ({
          itemId: item.id,
          outside:
            state.outsideAll === true ||
            state.outsideDestinations?.has(item.destination) === true,
        })),
      };
    }
    if (text.includes('cc.user_protection')) {
      state.calls.push({ name: 'user_protection', values });
      await state.at?.('user_protection', values);
      const items = JSON.parse(values[2]);
      const rows = items.flatMap(({ userId }) => {
        if (state.protectionMissing?.has(userId)) return [];
        const given = state.protection?.get(userId);
        return [
          {
            userId,
            connectionAccount:
              given?.connectionAccount ??
              state.connectionAccounts?.has(userId) ??
              false,
            googleRole:
              given?.googleRole ?? state.googleRoles?.get(userId) ?? null,
          },
        ];
      });
      return { rows };
    }
    const name = /cc\.([a-z_]+)\(/.exec(text)?.[1] ?? text;
    state.calls.push({ name, values });
    if (!(name in functions))
      throw new Error(`The double does not answer ${name}.`);
    return { rows: [{ result: functions[name](values) }] };
  };
  const database = {
    async query(text, values = []) {
      return await query(text, values);
    },
    async transaction(work) {
      return await work(database);
    },
    /** Give the claim of one batch back to a repeated attempt. */
    retry(step, number) {
      stepOf(step).status = 'running';
      batches.set(`${step}:${number}`, { status: 'pending', attempt: null });
    },
  };
  return database;
}

function googleDouble(answer = async () => read()) {
  const calls = [];
  return {
    calls,
    answer,
    async userStates(credential, userIds, signal) {
      calls.push({ credential, userIds: [...userIds], signal });
      return await this.answer([...userIds], credential, signal);
    },
  };
}

/** A user read with a value, a missing user, and a failed user. */
function read(values = {}, missing = [], failed = {}) {
  return {
    values: new Map(Object.entries(values)),
    missing: [...missing],
    failed: new Map(Object.entries(failed)),
  };
}

const failure = (kind, status, reason = null) => ({
  kind,
  status,
  reason,
  attempts: { quota: 0, transient: 0 },
  body: null,
});

function cacheDouble() {
  const calls = {
    setRecords: [],
    remove: [],
    removeMembers: [],
    extendMembers: [],
    increment: [],
    publish: [],
    close: 0,
  };
  return {
    calls,
    async setRecords(entries) {
      calls.setRecords.push(entries);
    },
    async remove(keys) {
      calls.remove.push([...keys]);
    },
    async removeMembers(key, members) {
      calls.removeMembers.push([key, [...members]]);
    },
    async extendMembers(key, members, seconds) {
      calls.extendMembers.push([key, [...members], seconds]);
    },
    async increment(key) {
      calls.increment.push(key);
    },
    async publish(channel, message) {
      calls.publish.push([channel, message]);
    },
    async close() {
      calls.close += 1;
    },
  };
}

function cipherDouble() {
  const calls = [];
  return {
    calls,
    open(envelope, options) {
      calls.push([envelope, options]);
      return { token: 'made-up-token' };
    },
  };
}

/** The test type: the real parts and two doubles. No production file holds it. */
function userImportType(parts, stale = new Set()) {
  const idOfItem = (item) => Object.keys(item)[0];
  return {
    type: 'userImportTest',
    dataKey: 'users',
    itemActions: null,
    before: [READ_SOURCE],
    steps: ['selectStale', 'fetchFromApi', 'updateEntityCache', 'validateRows'],
    handlers: {
      readSource: parts.handlers.readSource,
      selectStale: {
        rounds: (items) => (items.length === 0 ? [] : [items]),
        async sendRound(group) {
          return {
            success: group.map((item) => ({
              [idOfItem(item)]: { stale: stale.has(idOfItem(item)) },
            })),
            failure: [],
          };
        },
      },
      fetchFromApi: parts.handlers.fetchFromApi,
      updateEntityCache: parts.handlers.updateEntityCache,
      validateRows: {
        rounds: (items) => (items.length === 0 ? [] : [items]),
        async sendRound(group) {
          return {
            success: group.map((item) => ({
              [idOfItem(item)]: { id: idOfItem(item) },
            })),
            failure: [],
          };
        },
      },
    },
    plan: parts.plan,
  };
}

/**
 * One validation job of the test type. `begin` runs at once; the test drives the other steps with
 * `readSource`, `split`, and `batch`. `users` are the stored users of the job's cache state.
 */
async function startImport({
  file = '',
  mode = 'sync-changes',
  fileCategories = [studentData],
  batchSize = 500,
  users = [],
  stale = new Set(),
  reader = googleDouble(),
  cache = cacheDouble(),
  cipher = cipherDouble(),
  production = false,
  state: extras = {},
} = {}) {
  const job = {
    jobId: randomUUID(),
    customerId,
    type: production ? 'userImportValidate' : 'userImportTest',
    batchSize,
  };
  const state = {
    records: new Map(
      users.map((user) => [user.userId, { version: 1, record: { ...user } }]),
    ),
    removed: new Set(),
    calls: [],
    at: undefined,
    ...extras,
  };
  const database = jobDatabase(job, state);
  const store = await createJobFileStore({ location });
  const dependencies = {
    database,
    cipher,
    reader,
    cache,
    now,
    backoff: () => 0,
    sleep: async () => undefined,
  };
  const parts = userImportParts(dependencies);
  const definition = production
    ? userImportJobTypes(dependencies)[0]
    : userImportType(parts, stale);
  if (production) assert.equal(definition.type, 'userImportValidate');
  const frame = new JobStepFrame({
    database,
    store,
    types: new Map([[definition.type, definition]]),
  });
  const options = {
    mode,
    source: {
      type: 'csv',
      path: uploadPath(job.jobId),
      name: 'users-for-editing-IMP-001.csv',
      sizeBytes: Buffer.byteLength(file),
    },
    categories: fileCategories,
  };
  await store.writeJson(
    jobConfigPath(job.jobId),
    { ...job, correlationId: randomUUID(), options, data: { users: [] } },
    maximumBytes,
  );
  await store.write(
    uploadPath(job.jobId),
    [Buffer.from(file, 'utf8')],
    maximumBytes,
  );
  const call = (step, extra = {}, signal = new AbortController().signal) =>
    frame.run(
      {
        step,
        customerId,
        jobId: job.jobId,
        correlationId: randomUUID(),
        ...extra,
      },
      signal,
    );
  const { executionId } = await call('begin', {
    kestraExecutionId: randomUUID(),
  });
  return {
    job,
    state,
    database,
    store,
    definition,
    options,
    executionId,
    reader,
    cache,
    cipher,
    call,
    readSource: (attempt = 0) =>
      call('readSource', { executionId, batch: 0, attempt }),
    split: () => call('split', { executionId }),
    batch: (step, batch = 0, attempt = 0) =>
      call(step, { executionId, batch, attempt }),
    finalize: (failed = false) =>
      call('finalize', { executionId, ...(failed ? { failed: true } : {}) }),
    results: () =>
      store.readJson(resultsPath(job.jobId, executionId), maximumBytes),
    index: (step = 'validateRows') =>
      store.readJson(stepIndexPath(job.jobId, executionId, step), maximumBytes),
    stepFile: (step, batch = 0) =>
      store.readJson(
        batchResultsPath(job.jobId, executionId, step, batch),
        maximumBytes,
      ),
    async readRecords(step, file = 0) {
      const records = [];
      for await (const record of readSourceRecords(
        store,
        batchPath(job.jobId, executionId, step, file),
      ))
        records.push(record);
      return records;
    },
    async batchFile(number) {
      return await store.readJson(
        batchPath(job.jobId, executionId, 'selectStale', number),
        maximumBytes,
      );
    },
  };
}

/** The counts of the one entry that `readSource` answers. */
async function sourceEntry(run) {
  const file = await run.stepFile(READ_SOURCE);
  const entry = file.success[0]?.['upload.csv'];
  assert.ok(
    entry,
    `The source step refused the file: ${JSON.stringify(file.failure)}`,
  );
  return entry;
}

/** The items of every batch file, in batch order. */
async function planItems(run, counts) {
  const items = [];
  for (let number = 0; number < counts.length; number += 1) {
    const file = await run.batchFile(number);
    assert.equal(file.batch, number);
    items.push(...file.users);
  }
  return items;
}

/** The refusals of the five file-only reasons: missing ID, malformed ID, duplicate ID, R26, R34. */
const missingIdReason = userEditUserIdAnswer('');
const malformedIdReason = userEditUserIdAnswer('not-an-id');

/* ---- S5-W2a source: the file, the header, the records, and batch1.json ---- */

/** 2,000 random users with hostile values in each cell. */
function randomUsers(count) {
  const random = seeded(20261225);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const names = [
    'Ana Lee',
    '=1+1',
    '+1 555 0100',
    '@ana',
    '-1',
    '004521',
    'Ana\tLee',
    'Ana\nLee',
    'Room 4; @front desk',
    'a,b',
    'x;y',
    'x|y',
    'x:y',
    'a/b',
    'ID-100000000000000000001',
    '=HYPERLINK(A2&A3)',
    '  spaced  ',
    '\tleading tab',
    ' 12345',
    '[read only]',
    '[clear]',
    'Mar1',
    'TRUE',
    '1e5',
  ];
  const phones = ['+1 555 0100', '=1+1', '004521', 'Room 4; @front desk', ''];
  const ids = ['004521', ' 12345', '=1+1', 'Ana\nLee', 'x/y', '', '4521'];
  const proto = JSON.parse(
    '{"__proto__":{"constructor":"constructor value; @desk"}}',
  );
  return Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    const clubs = [
      pick([
        [],
        ['Art'],
        ['x; y', '004521'],
        ['a,b', '=1+1'],
        ['Room\t4'],
        [''],
      ]),
    ];
    return userObs(number, {
      fullName: pick(names),
      primaryEmail: `user.${number}@example.org`,
      orgUnitPath: pick(['/Students', '/Students/Grade 9', '/Staff']),
      suspended: random() < 0.5,
      lastLoginTime: random() < 0.5 ? null : '2026-01-02T03:04:05.000Z',
      creationTime: random() < 0.5 ? null : '2024-02-03T04:05:06.000Z',
      twoStepEnrolled: random() < 0.5,
      department: pick(names),
      title: pick(names),
      customSchemas: {
        Student_Data: {
          Grade: pick([0, 9, 10, 12]),
          Clubs: pick(clubs),
          Student_ID: pick(ids),
          Room: pick(names),
          Bus: pick([true, false, 'TRUE', '=1+1']),
          Phone: pick(phones),
        },
        ...proto,
      },
    });
  });
}

test('S5-W2a source a file of an export without an edit gives no refused row for 2,000 random users', async () => {
  const users = randomUsers(2_000);
  const file = await exportFileOf(users, categories);
  const [header, ...rows] = recordsOf(file);
  const run = await startImport({ file, fileCategories: categories });
  const entry = await run.readSource();
  assert.deepEqual(entry, {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.deepEqual(await sourceEntry(run), {
    rows: 2_000,
    unchanged: 2_000,
    candidates: 0,
    rejected: 0,
    rejectedReasons: 0,
    warnings: 0,
    records: batchPath(run.job.jobId, run.executionId, READ_SOURCE, 0),
  });
  const records = await run.readRecords(READ_SOURCE);
  assert.equal(
    records.length,
    0,
    'A row of the edited file is unchanged or refused.',
  );
  const split = await run.split();
  assert.deepEqual(split.batches, []);
  const report = await run.readRecords(READ_SOURCE, 1);
  assert.deepEqual(report, []);
});

test('S5-W2a source the same file gives each row as a candidate in Sync all rows, with its kept cells unguarded', async () => {
  const users = randomUsers(2_000);
  const file = await exportFileOf(users, categories);
  const [header, ...rows] = recordsOf(file);
  const run = await startImport({
    file,
    fileCategories: categories,
    mode: 'sync-all-rows',
    batchSize: 500,
  });
  const entry = await run.readSource();
  assert.equal(entry.outcome, 'succeeded');
  assert.deepEqual(await sourceEntry(run), {
    rows: 2_000,
    unchanged: 0,
    candidates: 2_000,
    rejected: 0,
    rejectedReasons: 0,
    warnings: 0,
    records: batchPath(run.job.jobId, run.executionId, READ_SOURCE, 0),
  });
  const records = await run.readRecords(READ_SOURCE);
  assert.equal(records.length, 2_000);
  const split = await run.split();
  assert.equal(split.batches.length, 4);
  const items = await planItems(run, split.batches);
  assert.equal(
    items.length,
    2_000,
    'Each candidate stands once in the batch files.',
  );
  assert.equal(new Set(items.map((item) => Object.keys(item)[0])).size, 2_000);
  for (const [index, item] of items.entries()) {
    const id = Object.keys(item)[0];
    const user = users[index];
    assert.equal(id, user.userId, 'The batch files keep file order.');
    const expected = mappedCells(
      header,
      rows[index],
      categories,
      'sync-all-rows',
    );
    assert.deepEqual(item[id].cells, expected, `Row ${index + 2}`);
    assert.equal(item[id].row, index + 2);
    assert.equal(records[index].k, 'candidate');
    assert.deepEqual(records[index].cells, expected);
    assert.equal(records[index].deviceId, user.userId);
  }
  // No guard stands in a kept cell: each equals what one unguard with its kind gives.
  const columns = userEditColumns(categories);
  const checksumIndex = columns.findIndex(({ key }) => key === 'checksum');
  assert.equal(
    items.some((item) => Object.values(item)[0].cells[checksumIndex] !== ''),
    true,
    'The Checksum cell is kept.',
  );
});

test('S5-W2a source one edited cell gives one candidate with its kept cells and its checksum', async () => {
  const users = [1, 2, 3].map((number) =>
    userObs(number, {
      customSchemas: {
        Student_Data: { Grade: 9, Room: 'Room 4', Student_ID: '004521' },
      },
    }),
  );
  const file = await exportFileOf(users, [studentData]);
  const [header, ...rows] = recordsOf(file);
  const columns = userEditColumns([studentData]);
  const newStatusIndex = columns.findIndex(({ key }) => key === 'newStatus');
  const edited = rows.map((cells) => [...cells]);
  edited[1][newStatusIndex] = 'SUSPENDED';
  const run = await startImport({
    file: csvOf([header, ...edited]),
    fileCategories: [studentData],
  });
  const entry = await run.readSource();
  assert.equal(entry.outcome, 'succeeded');
  assert.equal((await sourceEntry(run)).unchanged, 2);
  assert.equal((await sourceEntry(run)).candidates, 1);
  assert.equal((await sourceEntry(run)).rejected, 0);
  const records = await run.readRecords(READ_SOURCE);
  assert.equal(records.length, 1);
  const candidate = records[0];
  assert.equal(candidate.k, 'candidate');
  assert.equal(candidate.deviceId, users[1].userId);
  assert.equal(candidate.row, 3);
  const expected = mappedCells(header, edited[1], [studentData]);
  assert.deepEqual(candidate.cells, expected);
  assert.equal(candidate.cells[newStatusIndex], 'SUSPENDED');
  const checksumIndex = columns.findIndex(({ key }) => key === 'checksum');
  assert.equal(candidate.cells[checksumIndex], rows[1][checksumIndex]);
  const userIdIndex = columns.findIndex(({ key }) => key === 'userId');
  const currentStatusIndex = columns.findIndex(
    ({ key }) => key === 'currentStatus',
  );
  assert.equal(candidate.cells[userIdIndex], '');
  assert.equal(candidate.cells[currentStatusIndex], '');
  const split = await run.split();
  assert.deepEqual(split.batches, [0]);
  const items = await planItems(run, split.batches);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], {
    [users[1].userId]: { row: 3, cells: expected },
  });
});

test('S5-W2a source a refused row holds no ID when its cell holds none, in both modes', async () => {
  const columns = userEditColumns([roomCategory()]);
  const header = columns.map(({ header: cell }) => cell);
  const userIdIndex = columns.findIndex(({ key }) => key === 'userId');
  const checksumIndex = columns.findIndex(({ key }) => key === 'checksum');
  const goodChecksum = await userEditRowChecksum({
    userId: userEditUserIdCell(idOf(7)),
    newStatus: '',
    orgUnitPath: '/Students',
    attributes: [['Student_Data.Room', 'Room 7']],
  });
  const good = [...header.map(() => '')];
  good[userIdIndex] = userEditUserIdCell(idOf(7));
  good[1] = 'Good User';
  good[2] = 'good.user@example.org';
  good[3] = 'ACTIVE';
  good[5] = '/Students';
  good[6] = 'Room 7';
  good[checksumIndex] = goodChecksum;
  const refused = [...good];
  refused[userIdIndex] = '';
  refused[1] = 'No Id';
  refused[2] = 'no.id@example.org';
  refused[5] = '/Students';
  refused[6] = 'Room 8';
  refused[checksumIndex] = '';
  const file = csvOf([header, good, refused]);
  for (const mode of ['sync-changes', 'sync-all-rows']) {
    const run = await startImport({
      file,
      fileCategories: [roomCategory()],
      mode,
    });
    const entry = await run.readSource();
    assert.equal(entry.outcome, 'succeeded');
    const counts = await sourceEntry(run);
    assert.equal(counts.rows, 2);
    assert.equal(counts.candidates, mode === 'sync-all-rows' ? 1 : 0, mode);
    assert.equal(counts.rejected, 1, mode);
    assert.equal(counts.rejectedReasons, 1, mode);
    const records = await run.readRecords(READ_SOURCE);
    const rejected = records.filter((record) => record.k === 'rejected');
    assert.equal(rejected.length, 1);
    const record = rejected[0];
    assert.equal(record.row, 3);
    assert.equal(record.deviceIdCell, '');
    assert.equal('deviceId' in record, false, 'A refused row has no ID.');
    assert.deepEqual(record.reasons, [
      {
        code: 'user-id-missing',
        column: 'User ID',
        submittedValue: null,
        reason: missingIdReason.reason,
      },
    ]);
    assert.deepEqual(record.identity, {
      userName: 'No Id',
      primaryEmail: 'no.id@example.org',
    });
    const split = await run.split();
    const items = await planItems(run, split.batches);
    assert.equal(items.length, mode === 'sync-all-rows' ? 1 : 0, mode);
    assert.equal(
      items.some((item) => Object.keys(item)[0] === ''),
      false,
      'A refused row is no batch item.',
    );
  }
});

test('S5-W2a source each of the five refusals has its column, value, and text', async () => {
  const columns = userEditColumns([roomCategory()]);
  const header = columns
    .map(({ header: cell }) => cell)
    .filter((cell) => cell !== 'Checksum');
  const row = (cells) => [...cells];
  const rows = [
    // Row 2: a blank User ID cell.
    row([
      '',
      'Ana Lee',
      'ana.lee@example.org',
      'ACTIVE',
      '',
      '/Students',
      'Room 2',
    ]),
    // Row 3: a User ID without its prefix.
    row([
      idOf(3),
      'Ben Carter',
      'ben.carter@example.org',
      'ACTIVE',
      '',
      '/Students',
      'Room 3',
    ]),
    // Rows 4 and 5: one User ID twice.
    row([
      userEditUserIdCell(idOf(4)),
      'Cara Diaz',
      'cara.diaz@example.org',
      'ACTIVE',
      '',
      '/Students',
      'Room 4',
    ]),
    row([
      userEditUserIdCell(idOf(4)),
      'Dan Ellis',
      'dan.ellis@example.org',
      'ACTIVE',
      '',
      '/Students',
      'Room 5',
    ]),
  ];
  const run = await startImport({
    file: csvOf([header, ...rows]),
    fileCategories: [roomCategory()],
    mode: 'sync-all-rows',
  });
  assert.equal((await run.readSource()).outcome, 'succeeded');
  const counts = await sourceEntry(run);
  assert.equal(counts.rejected, 4);
  assert.equal(counts.rejectedReasons, 4);
  const rejected = (await run.readRecords(READ_SOURCE)).filter(
    (record) => record.k === 'rejected',
  );
  assert.deepEqual(
    rejected.map((record) => [record.row, record.reasons]),
    [
      [
        2,
        [
          {
            code: 'user-id-missing',
            column: 'User ID',
            submittedValue: null,
            reason: missingIdReason.reason,
          },
        ],
      ],
      [
        3,
        [
          {
            code: 'user-id-malformed',
            column: 'User ID',
            submittedValue: idOf(3),
            reason: malformedIdReason.reason,
          },
        ],
      ],
      [
        4,
        [
          {
            code: 'user-id-duplicate',
            column: 'User ID',
            submittedValue: userEditUserIdCell(idOf(4)),
            reason: USER_IMPORT_REJECTION_TEXTS['user-id-duplicate'],
          },
        ],
      ],
      [
        5,
        [
          {
            code: 'user-id-duplicate',
            column: 'User ID',
            submittedValue: userEditUserIdCell(idOf(4)),
            reason: USER_IMPORT_REJECTION_TEXTS['user-id-duplicate'],
          },
        ],
      ],
    ],
  );
  assert.deepEqual(rejected[0].identity, {
    userName: 'Ana Lee',
    primaryEmail: 'ana.lee@example.org',
  });
  assert.deepEqual(rejected[1].identity, {
    userName: 'Ben Carter',
    primaryEmail: 'ben.carter@example.org',
  });

  // R26: a row that splits at a Tab.
  const tab = await tabSplitFile();
  const tabRun = await startImport({
    file: tab.file,
    fileCategories: [roomCategory()],
  });
  assert.equal((await tabRun.readSource()).outcome, 'succeeded');
  const [tabRow] = (await tabRun.readRecords(READ_SOURCE)).filter(
    (record) => record.k === 'rejected',
  );
  assert.deepEqual(tabRow.reasons, [
    {
      code: 'value-damaged',
      column: null,
      submittedValue: tab.checksum,
      reason: USER_IMPORT_SPLIT_ROW_TEXTS.outsideColumns,
    },
  ]);

  // R34: a row that splits at `/`, beside an own column.
  const slash = await slashSplitFile();
  const slashRun = await startImport({
    file: slash.file,
    fileCategories: [category('Student_Data', field('Club'))],
  });
  assert.equal((await slashRun.readSource()).outcome, 'succeeded');
  const [slashRow] = (await slashRun.readRecords(READ_SOURCE)).filter(
    (record) => record.k === 'rejected',
  );
  assert.deepEqual(slashRow.reasons, [
    {
      code: 'value-damaged',
      column: 'Organization unit',
      submittedValue: null,
      reason: USER_IMPORT_SPLIT_ROW_TEXTS.blankUnit,
    },
  ]);
});

/** One user whose Room value needs a guard tab, as LibreOffice save it, at the Tab text import. */
async function tabSplitFile() {
  const fileCategories = [roomCategory()];
  // The name and the email hold no digit, so the Room guard is the only tab of the row.
  const user = userObs(1, {
    fullName: 'Ana Lee',
    primaryEmail: 'ana.lee@example.org',
    customSchemas: { Student_Data: { Room: '004521' } },
  });
  const exported = await exportFileOf([user], fileCategories);
  const [header, cells] = recordsOf(exported);
  assert.equal(
    cells.filter((cell) => cell.includes('\t')).length,
    1,
    'The row holds one guard tab.',
  );
  const saved = libreOfficeRecord(header) + libreOfficeRecord(cells);
  return {
    file: csvOf(textImport(saved, ',\t')),
    userName: user.fullName,
    primaryEmail: user.primaryEmail,
    checksum: cells[cells.length - 1],
  };
}

/** One user and an own column with a slash, at the comma and slash text import. */
async function slashSplitFile() {
  const fileCategories = [category('Student_Data', field('Club'))];
  const user = userObs(2, {
    customSchemas: { Student_Data: { Club: 'Art' } },
  });
  const exported = await exportFileOf([user], fileCategories);
  const [header, cells] = recordsOf(exported);
  const content = csvOf([
    [...header, 'Room/Seat'],
    [...cells, 'A1'],
  ]).slice(1);
  return {
    file: csvOf(textImport(content, ',/')),
    userName: user.fullName,
    primaryEmail: user.primaryEmail,
  };
}

test('S5-W2a source a row that splits at a Tab gives the R26 refusal, with the name and email of the file', async () => {
  const tab = await tabSplitFile();
  const run = await startImport({
    file: tab.file,
    fileCategories: [roomCategory()],
  });
  assert.equal((await run.readSource()).outcome, 'succeeded');
  const counts = await sourceEntry(run);
  assert.equal(counts.rows, 1);
  assert.equal(counts.candidates, 0);
  assert.equal(counts.rejected, 1);
  assert.equal(counts.rejectedReasons, 1);
  assert.equal(counts.warnings, 2);
  const records = await run.readRecords(READ_SOURCE);
  const rejected = records.filter((record) => record.k === 'rejected');
  assert.equal(rejected.length, 1);
  assert.deepEqual(rejected[0].reasons, [
    {
      code: 'value-damaged',
      column: null,
      submittedValue: tab.checksum,
      reason: USER_IMPORT_SPLIT_ROW_TEXTS.outsideColumns,
    },
  ]);
  assert.deepEqual(rejected[0].identity, {
    userName: tab.userName,
    primaryEmail: tab.primaryEmail,
  });
  assert.equal(
    rejected[0].deviceIdCell,
    userEditUserIdCell(idOf(1)),
    'The ID of the row is its own cell.',
  );
  const warnings = records.filter((record) => record.k === 'warning');
  assert.deepEqual(
    warnings.map((record) => [record.row, record.warning]),
    [
      [null, 'The column "" is unknown. It stays out of every write.'],
      [
        2,
        'The Checksum cell is not a well-formed checksum. The row is checked, and no change is applied from the checksum.',
      ],
    ],
  );
  const split = await run.split();
  assert.deepEqual(split.batches, []);
});

test('S5-W2a source a row that splits at a slash beside an own column gives the R34 refusal', async () => {
  const slash = await slashSplitFile();
  const fileCategories = [category('Student_Data', field('Club'))];
  const run = await startImport({ file: slash.file, fileCategories });
  assert.equal((await run.readSource()).outcome, 'succeeded');
  const counts = await sourceEntry(run);
  assert.equal(counts.rows, 1);
  assert.equal(counts.candidates, 0);
  assert.equal(counts.rejected, 1);
  assert.equal(counts.rejectedReasons, 1);
  assert.equal(counts.warnings, 3);
  const records = await run.readRecords(READ_SOURCE);
  const rejected = records.filter((record) => record.k === 'rejected');
  assert.equal(rejected.length, 1);
  assert.deepEqual(rejected[0].reasons, [
    {
      code: 'value-damaged',
      column: 'Organization unit',
      submittedValue: null,
      reason: USER_IMPORT_SPLIT_ROW_TEXTS.blankUnit,
    },
  ]);
  assert.deepEqual(rejected[0].identity, {
    userName: slash.userName,
    primaryEmail: slash.primaryEmail,
  });
  assert.deepEqual(
    records
      .filter((record) => record.k === 'warning')
      .map((record) => [record.row, record.warning]),
    [
      [null, 'The column "Room" is unknown. It stays out of every write.'],
      [null, 'The column "Seat" is unknown. It stays out of every write.'],
      [
        2,
        'The Checksum cell is not a well-formed checksum. The row is checked, and no change is applied from the checksum.',
      ],
    ],
  );
});

test('S5-W2a source each guard comes off once with the kind of its column', async () => {
  // A guard tab that Excel wrote as a space: the number column keeps the space before a short
  // number, and the text column drops it before digits.
  const columns = userEditColumns([studentData]);
  const header = columns.map(({ header: cell }) => cell);
  const indexOf = (key) => columns.findIndex((column) => column.key === key);
  const gradeIndex = indexOf('Student_Data.Grade');
  const roomIndex = indexOf('Student_Data.Room');
  const cells = header.map(() => '');
  cells[indexOf('userId')] = userEditUserIdCell(idOf(5));
  cells[indexOf('name')] = 'Space Guard';
  cells[indexOf('primaryEmail')] = 'space.guard@example.org';
  cells[indexOf('currentStatus')] = 'ACTIVE';
  cells[indexOf('newStatus')] = '';
  cells[indexOf('orgUnitPath')] = '/Students';
  cells[indexOf('Student_Data.Clubs')] = '[read only]';
  cells[indexOf('Student_Data.Student_ID')] = ' 004521';
  cells[gradeIndex] = ' 12345';
  cells[roomIndex] = ' 67890';
  cells[indexOf('Student_Data.Bus')] = 'Yes';
  cells[indexOf('Student_Data.Phone')] = ' +1 555 0100';
  const checksum = await userEditRowChecksum({
    userId: cells[indexOf('userId')],
    newStatus: '',
    orgUnitPath: '/Students',
    attributes: [
      ['Student_Data.Grade', ' 12345'],
      ['Student_Data.Clubs', '[read only]'],
      ['Student_Data.Student_ID', '004521'],
      ['Student_Data.Room', '67890'],
      ['Student_Data.Bus', 'Yes'],
      ['Student_Data.Phone', '+1 555 0100'],
    ],
  });
  cells[indexOf('checksum')] = checksum;
  const unchangedRun = await startImport({
    file: csvOf([header, cells]),
    fileCategories: [studentData],
  });
  assert.equal((await unchangedRun.readSource()).outcome, 'succeeded');
  assert.equal((await sourceEntry(unchangedRun)).unchanged, 1);
  assert.equal((await sourceEntry(unchangedRun)).candidates, 0);
  assert.equal((await sourceEntry(unchangedRun)).rejected, 0);
  const allRowsRun = await startImport({
    file: csvOf([header, cells]),
    fileCategories: [studentData],
    mode: 'sync-all-rows',
  });
  assert.equal((await allRowsRun.readSource()).outcome, 'succeeded');
  const split = await allRowsRun.split();
  const [item] = await planItems(allRowsRun, split.batches);
  const mapped = item[idOf(5)].cells;
  assert.equal(
    mapped[gradeIndex],
    ' 12345',
    'The number column keeps the space.',
  );
  assert.equal(mapped[roomIndex], '67890', 'The text column drops the space.');
  assert.equal(mapped[indexOf('Student_Data.Student_ID')], '004521');
  assert.equal(mapped[indexOf('Student_Data.Phone')], '+1 555 0100');
});

test('S5-W2a source a removed attribute column stays in the checksum hash', async () => {
  const exportCategories = [
    category(
      'Student_Data',
      field('Room'),
      field('Former', 'STRING', { displayName: 'Former value' }),
    ),
  ];
  const importCategories = [roomCategory()];
  const user = userObs(6, {
    customSchemas: { Student_Data: { Room: 'Room 6', Former: 'Old value' } },
  });
  const file = await exportFileOf([user], exportCategories);
  const run = await startImport({ file, fileCategories: importCategories });
  assert.equal((await run.readSource()).outcome, 'succeeded');
  const counts = await sourceEntry(run);
  assert.equal(counts.rows, 1);
  assert.equal(counts.unchanged, 1, 'The hash covers the removed attribute.');
  assert.equal(counts.candidates, 0);
  assert.equal(counts.rejected, 0);
  assert.equal(counts.warnings, 1);
  const warnings = (await run.readRecords(READ_SOURCE)).filter(
    (record) => record.k === 'warning',
  );
  assert.deepEqual(
    warnings.map((record) => record.warning),
    [
      'The attribute of the column "Former value [Student_Data.Former]" no longer exists. The column changes nothing.',
    ],
  );
  const allRowsRun = await startImport({
    file,
    fileCategories: importCategories,
    mode: 'sync-all-rows',
  });
  assert.equal((await allRowsRun.readSource()).outcome, 'succeeded');
  const split = await allRowsRun.split();
  const [item] = await planItems(allRowsRun, split.batches);
  const columns = userEditColumns(importCategories);
  const formerIndex = recordsOf(file)[0].findIndex((cell) =>
    cell.startsWith('Former value'),
  );
  assert.equal(
    item[idOf(6)].cells[formerIndex],
    '',
    'A removed attribute column is not kept.',
  );
  assert.equal(
    item[idOf(6)].cells[
      columns.findIndex(({ key }) => key === 'Student_Data.Room')
    ],
    'Room 6',
  );
});

test('S5-W2a source batch1.json holds the warnings and the refused rows, and a retry that lost it writes it again', async () => {
  const columns = userEditColumns([studentData]);
  const header = columns.map(({ header: cell }) => cell);
  const indexOf = (key) => columns.findIndex((column) => column.key === key);
  const rowOf = (number, overrides = {}) => {
    const cells = header.map(() => '');
    cells[indexOf('userId')] = userEditUserIdCell(idOf(number));
    cells[indexOf('name')] = `Record User ${number}`;
    cells[indexOf('primaryEmail')] = `record.user.${number}@example.org`;
    cells[indexOf('currentStatus')] = 'ACTIVE';
    cells[indexOf('newStatus')] = '';
    cells[indexOf('orgUnitPath')] = '/Students';
    for (const key of [
      'Student_Data.Grade',
      'Student_Data.Clubs',
      'Student_Data.Student_ID',
      'Student_Data.Room',
      'Student_Data.Bus',
      'Student_Data.Phone',
    ])
      cells[indexOf(key)] = '';
    for (const [key, value] of Object.entries(overrides))
      cells[indexOf(key)] = value;
    return cells;
  };
  const checksumOf = (cells) =>
    userEditRowChecksum({
      userId: cells[indexOf('userId')],
      newStatus: cells[indexOf('newStatus')],
      orgUnitPath: cells[indexOf('orgUnitPath')],
      attributes: columns
        .filter(({ attribute }) => attribute !== null)
        .map(({ key }) => [key, cells[indexOf(key)]]),
    });
  const unchanged = rowOf(1, { 'Student_Data.Room': 'Room 4' });
  unchanged[indexOf('checksum')] = await checksumOf(unchanged);
  const edited = rowOf(2, {
    'Student_Data.Room': 'Room 5',
    newStatus: 'SUSPENDED',
  });
  edited[indexOf('checksum')] = await checksumOf(
    rowOf(2, { 'Student_Data.Room': 'Room 5' }),
  );
  const refused = rowOf(3);
  refused[indexOf('userId')] = '';
  const badChecksum = rowOf(4, { 'Student_Data.Room': 'Room 6' });
  badChecksum[indexOf('checksum')] = 'not-a-checksum';
  const file = csvOf([header, unchanged, edited, refused, badChecksum]);
  const run = await startImport({
    file,
    fileCategories: [studentData],
    users: [1, 2, 3, 4].map((number) =>
      userObs(number, {
        customSchemas: { Student_Data: { Room: `Room ${number}` } },
      }),
    ),
  });
  const first = await run.readSource();
  assert.equal(first.outcome, 'succeeded');
  const counts = await sourceEntry(run);
  assert.equal(counts.rows, 4);
  assert.equal(counts.unchanged, 1);
  assert.equal(counts.candidates, 2);
  assert.equal(counts.rejected, 1);
  assert.equal(counts.warnings, 1);
  const batch0 = await run.readRecords(READ_SOURCE, 0);
  const kinds = batch0.map((record) => record.k);
  assert.deepEqual(kinds, ['candidate', 'rejected', 'warning', 'candidate']);
  const report = await run.readRecords(READ_SOURCE, 1);
  assert.deepEqual(
    report,
    batch0.filter((record) => record.k !== 'candidate'),
  );
  assert.equal(
    report.some((record) => record.k === 'candidate'),
    false,
  );
  assert.equal(report.length, 2);
  assert.deepEqual(
    report.map((record) => record.k),
    ['rejected', 'warning'],
  );
  // A retry after a lost result file and a lost batch1.json writes the report again.
  const reportPath = batchPath(run.job.jobId, run.executionId, READ_SOURCE, 1);
  const resultPath = batchResultsPath(
    run.job.jobId,
    run.executionId,
    READ_SOURCE,
    0,
  );
  await rm(join(location, 'jobs', reportPath), { force: true });
  await rm(join(location, 'jobs', resultPath), { force: true });
  run.database.retry(READ_SOURCE, 0);
  const retry = await run.readSource(1);
  assert.equal(retry.outcome, 'succeeded');
  assert.deepEqual(await sourceEntry(run), counts);
  assert.deepEqual(await run.readRecords(READ_SOURCE, 1), report);
});

/* ---- S5-W2a batches: the plan of selectStale ---- */

/** The step names and counts that the `start_job_execution_step` calls since `from` sent. */
function stepStarts(run, from) {
  return run.state.calls
    .slice(from)
    .filter(({ name }) => name === 'start_job_execution_step')
    .map(({ values }) => [values[2], values[3]]);
}

/** A Sync all rows file of the given users with a Room attribute, without a Checksum column. */
function allRowsFile(users, fileCategories = [roomCategory()]) {
  const columns = userEditColumns(fileCategories).filter(
    ({ key }) => key !== 'checksum',
  );
  const header = columns.map(({ header: cell }) => cell);
  const indexOf = (key) => columns.findIndex((column) => column.key === key);
  const rows = users.map((user) => {
    const cells = header.map(() => '');
    cells[indexOf('userId')] = userEditUserIdCell(user.userId);
    cells[indexOf('name')] = user.fullName;
    cells[indexOf('primaryEmail')] = user.primaryEmail;
    cells[indexOf('currentStatus')] = 'ACTIVE';
    cells[indexOf('newStatus')] = '';
    cells[indexOf('orgUnitPath')] = '/Students';
    for (const { key, attribute } of columns)
      if (attribute !== null) {
        const value =
          user.customSchemas?.[attribute.schemaName]?.[attribute.fieldName];
        cells[indexOf(key)] = value == null ? '' : String(value);
      }
    return cells;
  });
  return csvOf([header, ...rows]);
}

test('S5-W2a batches the plan splits at the batch size and holds each candidate once in file order', async () => {
  const users = [1, 2, 3, 4, 5].map((number) =>
    userObs(number, {
      customSchemas: { Student_Data: { Room: `Room ${number}` } },
    }),
  );
  const run = await startImport({
    file: allRowsFile(users),
    fileCategories: [roomCategory()],
    mode: 'sync-all-rows',
    batchSize: 2,
  });
  assert.equal((await run.readSource()).outcome, 'succeeded');
  assert.equal((await sourceEntry(run)).candidates, 5);
  const split = await run.split();
  assert.deepEqual(split.batches, [0, 1, 2]);
  const files = [];
  for (let number = 0; number < split.batches.length; number += 1) {
    const file = await run.batchFile(number);
    assert.equal(file.batch, number);
    files.push(file.users.map((item) => Object.keys(item)[0]));
  }
  assert.deepEqual(files, [[idOf(1), idOf(2)], [idOf(3), idOf(4)], [idOf(5)]]);
});

test('S5-W2a batches a repeat of split keeps each present file and gives the same counts', async () => {
  const users = [1, 2, 3, 4, 5].map((number) =>
    userObs(number, {
      customSchemas: { Student_Data: { Room: `Room ${number}` } },
    }),
  );
  const run = await startImport({
    file: allRowsFile(users),
    fileCategories: [roomCategory()],
    mode: 'sync-all-rows',
    batchSize: 2,
  });
  assert.equal((await run.readSource()).outcome, 'succeeded');
  const expectedStarts = [
    ['selectStale', [2, 2, 1]],
    ['fetchFromApi', [2, 2, 1]],
    ['updateEntityCache', [2, 2, 1]],
    ['validateRows', [2, 2, 1]],
  ];
  const firstStart = run.state.calls.length;
  const first = await run.split();
  assert.deepEqual(first.batches, [0, 1, 2]);
  assert.deepEqual(stepStarts(run, firstStart), expectedStarts);
  const firstFiles = [
    await run.batchFile(0),
    await run.batchFile(1),
    await run.batchFile(2),
  ];
  const repeatStart = run.state.calls.length;
  const repeat = await run.split();
  assert.deepEqual(repeat.batches, first.batches);
  assert.deepEqual(stepStarts(run, repeatStart), expectedStarts);
  for (let number = 0; number < 3; number += 1)
    assert.deepEqual(await run.batchFile(number), firstFiles[number]);
  // A split that stopped after batch 1 writes batch 2 on the next call.
  await rm(
    join(
      location,
      'jobs',
      batchPath(run.job.jobId, run.executionId, 'selectStale', 2),
    ),
    {
      force: true,
    },
  );
  const resumeStart = run.state.calls.length;
  const resumed = await run.split();
  assert.deepEqual(resumed.batches, first.batches);
  assert.deepEqual(stepStarts(run, resumeStart), expectedStarts);
  const items = await planItems(run, resumed.batches);
  assert.deepEqual(
    items.map((item) => Object.keys(item)[0]),
    [idOf(1), idOf(2), idOf(3), idOf(4), idOf(5)],
  );
});

test('S5-W2a batches the byte limit ends a batch and refuses a row past the record limit', async () => {
  const oneHundred = Array.from({ length: 100 }, (_, index) =>
    field(`F_${index + 1}`, 'STRING', { displayName: `F_${index + 1}` }),
  );
  const big100 = category('Big_Data', ...oneHundred);
  const run = await startImport({
    file: bigRowsFile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], [big100]),
    fileCategories: [big100],
    mode: 'sync-all-rows',
    batchSize: 1_000,
  });
  assert.equal((await run.readSource()).outcome, 'succeeded');
  const counts = await sourceEntry(run);
  assert.equal(counts.candidates, 12);
  const split = await run.split();
  assert.deepEqual(split.batches, [0, 1]);
  const first = await run.batchFile(0);
  const second = await run.batchFile(1);
  assert.equal(first.users.length + second.users.length, 12);
  assert.equal(
    first.users.length < 12,
    true,
    'The byte limit ends the first batch before the batch size.',
  );
  const byteLength = (value) => Buffer.byteLength(JSON.stringify(value));
  assert.equal(byteLength(first) <= USER_IMPORT_BATCH_MAX_BYTES, true);
  assert.equal(byteLength(second) <= USER_IMPORT_BATCH_MAX_BYTES, true);
  // The plan counts the header of a batch file and one byte for each item line.
  const itemBytes = (item) => byteLength(item) + 1;
  const headerBytes = Buffer.byteLength(
    JSON.stringify({ batch: 0, users: [] }),
  );
  const held = first.users.reduce((total, item) => total + itemBytes(item), 0);
  assert.equal(headerBytes + held <= USER_IMPORT_BATCH_MAX_BYTES, true);
  assert.equal(
    headerBytes + held + itemBytes(second.users[0]) >
      USER_IMPORT_BATCH_MAX_BYTES,
    true,
    'The next row would pass the byte limit.',
  );
  assert.deepEqual(
    [...first.users, ...second.users].map((item) => Object.keys(item)[0]),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(idOf),
  );

  // A row of 11 categories of 100 fields holds 6,600,000 characters, past the record limit.
  const manyCategories = Array.from({ length: 11 }, (_, index) =>
    category(
      `Big_${index + 1}`,
      ...Array.from({ length: 100 }, (_, fieldIndex) =>
        field(`F_${index + 1}_${fieldIndex + 1}`, 'STRING', {
          displayName: `F_${index + 1}_${fieldIndex + 1}`,
        }),
      ),
    ),
  );
  const large = await startImport({
    file: bigRowsFile([1, 2], manyCategories),
    fileCategories: manyCategories,
    mode: 'sync-all-rows',
    batchSize: 1_000,
  });
  assert.deepEqual(await large.readSource(), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  const refused = await large.stepFile(READ_SOURCE);
  assert.equal(refused.success.length, 0);
  assert.equal(refused.failure.length, 1);
  const refusal = refused.failure[0]['upload.csv'];
  assert.equal(refusal.code, 'record-too-long');
  assert.equal(refusal.text, deviceImportRefusalText('record-too-long'));
});

/**
 * A Sync all rows file of large cells: one attribute per column, each cell of 6,000 three-byte
 * characters. Its JSON character count understates its UTF-8 byte count.
 */
function bigRowsFile(numbers, fileCategories) {
  const columns = userEditColumns(fileCategories).filter(
    ({ key }) => key !== 'checksum',
  );
  const header = columns.map(({ header: cell }) => cell);
  const indexOf = (key) => columns.findIndex((column) => column.key === key);
  const cell = '界'.repeat(6_000);
  const writer = createCsvWriter();
  let text = writer.start();
  text += writer.row(header);
  for (const number of numbers) {
    const cells = header.map(() => '');
    cells[indexOf('userId')] = userEditUserIdCell(idOf(number));
    cells[indexOf('name')] = `Name ${number}`;
    cells[indexOf('primaryEmail')] = `user.${number}@example.org`;
    cells[indexOf('orgUnitPath')] = '/Students';
    for (const [index, column] of columns.entries())
      if (column.attribute !== null) cells[index] = cell;
    text += writer.row(cells);
  }
  return text;
}

/* ---- S5-W2a refresh: the read of each user state and the cache write ---- */

const claimKey = () => inflightKey('user', customerId);

/** A stored user as the earlier sync left it. */
const storedUser = (number, overrides = {}) => ({
  ...userObs(number, overrides),
  lastEntitySync: '2026-12-01T00:00:00.000Z',
});

/** A Sync all rows file of the users 1 to `numberOfUsers`, without stored attributes of interest. */
function candidateFile(numberOfUsers) {
  return allRowsFile(
    Array.from({ length: numberOfUsers }, (_, index) => userObs(index + 1)),
    [roomCategory()],
  );
}

/** The whole flow of a validation after `split`: the stale read, the fetch, the cache, and the ID answer. */
async function driveBatches(run) {
  assert.equal((await run.readSource()).outcome, 'succeeded');
  const split = await run.split();
  const answers = {
    split,
    selectStale: [],
    fetch: [],
    cache: [],
    validate: [],
  };
  for (const number of split.batches) {
    answers.selectStale.push(await run.batch('selectStale', number));
    answers.fetch.push(await run.batch('fetchFromApi', number));
    answers.cache.push(await run.batch('updateEntityCache', number));
    answers.validate.push(await run.batch('validateRows', number));
  }
  return answers;
}

test('S5-W2a refresh Google sees only the stale users of a batch', async () => {
  const stored = [1, 2, 3].map((number) => storedUser(number));
  const [first, second, third] = stored.map((user) => user.userId);
  const reader = googleDouble(async () =>
    read({ [first]: userObs(1), [third]: userObs(3) }),
  );
  const cache = cacheDouble();
  const run = await startImport({
    file: candidateFile(3),
    fileCategories: [roomCategory()],
    mode: 'sync-all-rows',
    users: stored,
    stale: new Set([first, third]),
    reader,
    cache,
  });
  const answers = await driveBatches(run);
  assert.equal(reader.calls.length, 1);
  assert.deepEqual(reader.calls[0].userIds, [first, third]);
  assert.deepEqual(await run.stepFile('selectStale'), {
    success: [
      { [first]: { stale: true } },
      { [second]: { stale: false } },
      { [third]: { stale: true } },
    ],
    failure: [],
  });
  assert.deepEqual(answers.fetch[0], {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  assert.deepEqual(answers.cache[0], {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  assert.deepEqual(answers.validate[0], {
    outcome: 'succeeded',
    successCount: 3,
    failureCount: 0,
  });
  assert.equal(run.state.records.get(second).version, 1);
  assert.equal(run.state.records.get(first).version, 2);
  assert.equal(run.state.records.get(third).version, 2);
  assert.equal(
    cache.calls.publish[0][1].includes(second),
    false,
    'The event names no user that the batch did not read.',
  );
});

test('S5-W2a refresh a good, a missing, a refused, and an unanswered user in one batch give a value, a removal, and a failure', async () => {
  const stored = [1, 2, 3, 4].map((number) => storedUser(number));
  const [good, missing, refused, unanswered] = stored.map(
    (user) => user.userId,
  );
  const fresh = userObs(1, { orgUnitPath: '/Students/Grade 9' });
  const reader = googleDouble(async () =>
    read({ [good]: fresh }, [missing], {
      [refused]: failure('auth', 403),
    }),
  );
  const cache = cacheDouble();
  const cipher = cipherDouble();
  const run = await startImport({
    file: candidateFile(4),
    fileCategories: [roomCategory()],
    mode: 'sync-all-rows',
    users: stored,
    stale: new Set([good, missing, refused, unanswered]),
    reader,
    cache,
    cipher,
  });
  const answers = await driveBatches(run);
  assert.deepEqual(answers.split.batches, [0]);
  assert.deepEqual(answers.fetch[0], {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 2,
  });
  assert.deepEqual(answers.cache[0], {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 2,
  });
  // Google saw each stale user once, in batch order, with the opened credential.
  assert.equal(reader.calls.length, 1);
  assert.deepEqual(reader.calls[0].userIds, [
    good,
    missing,
    refused,
    unanswered,
  ]);
  assert.deepEqual(reader.calls[0].credential, { token: 'made-up-token' });
  assert.deepEqual(cipher.calls, [
    [
      { key: 'envelope-1' },
      { recordId: 'credential-1', customerId, generation: 1 },
    ],
  ]);
  // The fetch answers a value, a removal, and the failures of the refused and unanswered users.
  assert.deepEqual(await run.stepFile('fetchFromApi'), {
    success: [
      { [good]: { ...fresh, observedAt } },
      { [missing]: { removed: true, observedAt } },
    ],
    failure: [
      { [refused]: { error: 'permission-denied' } },
      { [unanswered]: { error: 'invalid-response' } },
    ],
  });
  // The cache answers the changed fields, the removal, and carries the two failures.
  assert.deepEqual(await run.stepFile('updateEntityCache'), {
    success: [
      {
        [good]: {
          orgUnitPath: '/Students/Grade 9',
          lastEntitySync: observedAt,
        },
      },
      { [missing]: { removed: true } },
    ],
    failure: [
      { [refused]: { error: 'permission-denied' } },
      { [unanswered]: { error: 'invalid-response' } },
    ],
  });
  // Each failed user's claim is free, and each user of the new value too.
  assert.deepEqual(cache.calls.removeMembers, [
    [claimKey(), [refused, unanswered]],
    [claimKey(), [good, missing]],
  ]);
  const dataCalls = run.state.calls.filter(
    ({ name }) => name === 'upsert_users' || name === 'soft_delete_users',
  );
  assert.deepEqual(
    dataCalls.map(({ name }) => name),
    ['upsert_users', 'soft_delete_users'],
  );
  assert.deepEqual(JSON.parse(dataCalls[0].values[1]), [fresh]);
  assert.equal(dataCalls[0].values[2], observedAt);
  assert.deepEqual(JSON.parse(dataCalls[1].values[1]), [missing]);
  assert.equal(run.state.removed.has(missing), true);
  assert.equal(run.state.records.get(good).version, 2);
  assert.equal(run.state.records.get(refused).version, 1);
  assert.equal(run.state.records.get(unanswered).version, 1);
  // The cache holds the new record, drops the removed one, and publishes the batch.
  assert.equal(cache.calls.setRecords.length, 1);
  assert.equal(cache.calls.setRecords[0].length, 1);
  const entry = cache.calls.setRecords[0][0];
  assert.equal(entry.key, entityKey('user', customerId, good));
  assert.deepEqual(JSON.parse(entry.value), {
    version: 2,
    record: { ...fresh, lastEntitySync: observedAt },
  });
  assert.equal(typeof entry.seconds, 'number');
  assert.deepEqual(cache.calls.remove, [
    [entityKey('user', customerId, missing)],
  ]);
  assert.equal(cache.calls.publish.length, 1);
  const [channel, message] = cache.calls.publish[0];
  assert.equal(channel, entityEventsChannel(customerId));
  assert.deepEqual(JSON.parse(message), {
    type: 'entity-batch',
    jobId: run.job.jobId,
    entityType: 'user',
    batch: 0,
    batchCount: 1,
    ids: [good],
    removedIds: [missing],
  });
});

test('S5-W2a refresh a quota answer is retried with the claims kept, and a refused token fails each user and frees each claim', async () => {
  const stored = [1, 2].map((number) => storedUser(number));
  const ids = stored.map((user) => user.userId);
  let calls = 0;
  const quotaReader = googleDouble(async () => {
    calls += 1;
    if (calls === 1) throw new GoogleConnectionError('quota');
    return read({ [ids[0]]: userObs(1), [ids[1]]: userObs(2) });
  });
  const quotaCache = cacheDouble();
  const quotaRun = await startImport({
    file: candidateFile(2),
    fileCategories: [roomCategory()],
    mode: 'sync-all-rows',
    users: stored,
    stale: new Set(ids),
    reader: quotaReader,
    cache: quotaCache,
  });
  const quota = await driveBatches(quotaRun);
  assert.equal(quotaReader.calls.length, 2);
  assert.deepEqual(quotaCache.calls.extendMembers, [
    [claimKey(), ids, ENTITY_INFLIGHT_SECONDS],
  ]);
  assert.deepEqual(quotaCache.calls.removeMembers, [[claimKey(), ids]]);
  assert.deepEqual(quota.fetch[0], {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  assert.deepEqual(quota.cache[0], {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });

  // A refused token fails each user of the round, and each claim comes free.
  const refusedReader = googleDouble(async () => {
    throw new GoogleConnectionError('credential-rejected');
  });
  const refusedCache = cacheDouble();
  const refusedRun = await startImport({
    file: candidateFile(2),
    fileCategories: [roomCategory()],
    mode: 'sync-all-rows',
    users: stored,
    stale: new Set(ids),
    reader: refusedReader,
    cache: refusedCache,
  });
  const refused = await driveBatches(refusedRun);
  const expectedFailure = [
    { [ids[0]]: { error: 'credential-rejected' } },
    { [ids[1]]: { error: 'credential-rejected' } },
  ];
  assert.deepEqual(refused.fetch[0], {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  assert.deepEqual(refused.cache[0], {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  assert.deepEqual(await refusedRun.stepFile('fetchFromApi'), {
    success: [],
    failure: expectedFailure,
  });
  assert.deepEqual(await refusedRun.stepFile('updateEntityCache'), {
    success: [],
    failure: expectedFailure,
  });
  assert.deepEqual(refusedCache.calls.removeMembers, [[claimKey(), ids]]);
  assert.deepEqual(refusedCache.calls.setRecords, []);
  assert.equal(refusedRun.state.records.get(ids[0]).version, 1);
  assert.equal(refusedRun.state.records.get(ids[1]).version, 1);
});

test('S5-W2a refresh 1,000 users in one batch keep each present state and release each claim', async () => {
  const stored = Array.from({ length: 1_000 }, (_, index) =>
    storedUser(index + 1),
  );
  const ids = stored.map((user) => user.userId);
  const absent = [200, 400, 600, 800, 1_000].map(idOf);
  const absentSet = new Set(absent);
  const present = ids.filter((id) => !absentSet.has(id));
  const values = {};
  for (const id of present) values[id] = userObs(Number(id.slice(-3)));
  const failedAnswers = {};
  for (const id of absent) failedAnswers[id] = failure('auth', 403);
  const reader = googleDouble(async () => read(values, [], failedAnswers));
  const cache = cacheDouble();
  const run = await startImport({
    file: candidateFile(1_000),
    fileCategories: [roomCategory()],
    mode: 'sync-all-rows',
    batchSize: 1_000,
    users: stored,
    stale: new Set(ids),
    reader,
    cache,
  });
  const answers = await driveBatches(run);
  assert.deepEqual(answers.split.batches, [0]);
  assert.equal(reader.calls.length, 1);
  assert.equal(reader.calls[0].userIds.length, 1_000);
  assert.deepEqual(reader.calls[0].userIds, ids);
  assert.deepEqual(answers.fetch[0], {
    outcome: 'succeeded',
    successCount: 995,
    failureCount: 5,
  });
  assert.deepEqual(answers.cache[0], {
    outcome: 'succeeded',
    successCount: 995,
    failureCount: 5,
  });
  assert.deepEqual(cache.calls.removeMembers, [
    [claimKey(), absent],
    [claimKey(), present],
  ]);
  assert.equal(cache.calls.setRecords.length, 1);
  assert.equal(cache.calls.setRecords[0].length, 995);
  const held = new Set(cache.calls.setRecords[0].map((entry) => entry.key));
  assert.deepEqual(
    held,
    new Set(present.map((id) => entityKey('user', customerId, id))),
  );
  assert.equal(cache.calls.publish.length, 1);
  const message = JSON.parse(cache.calls.publish[0][1]);
  assert.equal(message.ids.length, 995);
  assert.deepEqual(message.removedIds, []);
  const dataCalls = run.state.calls.filter(
    ({ name }) => name === 'upsert_users' || name === 'soft_delete_users',
  );
  assert.deepEqual(
    dataCalls.map(({ name }) => name),
    ['upsert_users'],
  );
  assert.equal(JSON.parse(dataCalls[0].values[1]).length, 995);
  assert.equal(run.state.removed.size, 0);
  assert.equal(run.state.records.get(idOf(1)).version, 2);
  assert.equal(run.state.records.get(idOf(200)).version, 1);
  const refreshed = [...run.state.records.values()].filter(
    ({ version }) => version === 2,
  );
  assert.equal(refreshed.length, 995);
});

test('S5-W2a no log line, error, or step answer holds a cell, a name, or an email address', async (context) => {
  const lines = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'])
    context.mock.method(console, method, (...args) => {
      lines.push(format(...args));
    });
  const marks = [];
  const wordOf = (number) => (name) => {
    const value = `zz-${name}-${number}`;
    marks.push(value);
    return value;
  };
  const plantedUser = (word) => ({
    cells: {
      userId: userEditUserIdCell(word('userid')),
      name: word('name'),
      primaryEmail: `${word('email')}@example.org`,
      currentStatus: word('current'),
      newStatus: word('next'),
      orgUnitPath: `/${word('unit')}`,
      'Student_Data.Grade': word('grade'),
      'Student_Data.Clubs': word('clubs'),
      'Student_Data.Student_ID': word('studentid'),
      'Student_Data.Room': word('room'),
      'Student_Data.Bus': word('bus'),
      'Student_Data.Phone': word('phone'),
      checksum: word('checksum'),
    },
    stored: {
      userId: word('userid'),
      primaryEmail: `${word('email')}@example.org`,
      orgUnitPath: `/${word('unit')}`,
      givenName: word('given'),
      familyName: word('family'),
      fullName: word('name'),
      suspended: false,
      suspensionReason: word('suspension'),
      archived: false,
      lastLoginTime: null,
      creationTime: null,
      twoStepEnrolled: false,
      isAdmin: false,
      isDelegatedAdmin: false,
      department: word('department'),
      title: word('title'),
      aliases: [word('alias')],
      customSchemas: {
        Student_Data: {
          Grade: 9,
          Clubs: [word('clubjson')],
          Student_ID: word('studentid'),
          Room: word('room'),
          Bus: true,
          Phone: word('phone'),
        },
      },
      lastEntitySync: '2026-12-01T00:00:00.000Z',
    },
    answer: {
      userId: word('userid'),
      primaryEmail: `${word('email')}@example.org`,
      orgUnitPath: `/${word('answerunit')}`,
      givenName: word('given'),
      familyName: word('family'),
      fullName: word('answername'),
      suspended: false,
      suspensionReason: null,
      archived: false,
      lastLoginTime: null,
      creationTime: null,
      twoStepEnrolled: false,
      isAdmin: false,
      isDelegatedAdmin: false,
      department: word('department'),
      title: word('title'),
      aliases: [word('alias')],
      customSchemas: { Student_Data: { Room: word('answerroom') } },
    },
  });
  const word1 = wordOf(1);
  const word2 = wordOf(2);
  const planted1 = plantedUser(word1);
  const planted2 = plantedUser(word2);
  const columns = userEditColumns([studentData]);
  const header = columns.map(({ header: cell }) => cell);
  const cellsOf = (planted) =>
    columns.map(({ key }) => planted.cells[key] ?? '');
  const file = csvOf([header, cellsOf(planted1), cellsOf(planted2)]);
  const reader = googleDouble(async () =>
    read({ [planted1.stored.userId]: planted1.answer }, [], {
      [planted2.stored.userId]: failure('auth', 403, word2('reason')),
    }),
  );
  const cache = cacheDouble();
  const run = await startImport({
    file,
    fileCategories: [studentData],
    mode: 'sync-changes',
    users: [planted1.stored, planted2.stored],
    stale: new Set([planted1.stored.userId, planted2.stored.userId]),
    reader,
    cache,
  });
  // A PostgreSQL fault that quotes the planted cells in its message and detail fields.
  run.state.at = async (name) => {
    if (name !== 'upsert_users') return;
    throw Object.assign(
      new Error(
        `invalid input syntax for type json: "${word1('room')}" (${word1('email')}@example.org)`,
      ),
      {
        code: '22P02',
        detail: `${word1('name')} ${word1('phone')}`,
        hint: word1('unit'),
        where: word1('studentid'),
      },
    );
  };
  const shown = [];
  const record = async (step, extra) => {
    const answer = await run.call(step, {
      executionId: run.executionId,
      ...extra,
    });
    shown.push(JSON.stringify(answer));
    return answer;
  };
  assert.deepEqual(await record(READ_SOURCE, { batch: 0, attempt: 0 }), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  shown.push(JSON.stringify(await run.stepFile(READ_SOURCE)));
  const split = await record('split', {});
  assert.deepEqual(split.batches, [0]);
  assert.deepEqual(await record('selectStale', { batch: 0, attempt: 0 }), {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  assert.deepEqual(await record('fetchFromApi', { batch: 0, attempt: 0 }), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 1,
  });
  const fetched = await run.stepFile('fetchFromApi');
  assert.deepEqual(fetched.failure, [
    { [planted2.stored.userId]: { error: 'permission-denied' } },
  ]);
  // The failure entry names its user by design; its error text holds no planted value.
  shown.push(
    JSON.stringify(
      fetched.failure.flatMap((entry) =>
        Object.values(entry).map((value) => value.error),
      ),
    ),
  );
  let caught;
  try {
    await record('updateEntityCache', { batch: 0, attempt: 0 });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'The database fault failed the cache step.');
  shown.push(
    caught.name,
    caught.message,
    String(caught.code ?? ''),
    String(caught.statusCode ?? ''),
    caught.stack ?? '',
  );
  // The fixed error of the cache query keeps the PostgreSQL code alone.
  await assert.rejects(
    async () =>
      await run.definition.handlers.updateEntityCache.apply(
        [
          {
            [planted1.stored.userId]: {
              ...planted1.answer,
              observedAt,
            },
          },
        ],
        {
          customerId,
          jobId: run.job.jobId,
          batch: 0,
          batchCount: 1,
          cancelRequested: false,
        },
      ),
    (error) => {
      assert.equal(error.message, 'The user import could not store users.');
      assert.equal(error.code, '22P02');
      shown.push(
        error.name,
        error.message,
        String(error.code),
        error.stack ?? '',
      );
      return true;
    },
  );
  const tokens = [...new Set(marks)];
  assert.equal(tokens.length >= 40, true);
  assert.equal(
    lines.length >= 12,
    true,
    'The test captured the log activity of the six step calls.',
  );
  const exposed = [...shown, ...lines];
  for (const token of tokens)
    assert.equal(
      exposed.some((text) => text.includes(token)),
      false,
      `A log line, an error, or a step answer holds "${token}".`,
    );
});

/* ---- S5-W2a heap: readSource and split of the largest file ---- */

const megabyte = 2 ** 20;
/** The heap of the worker container: 259 MB. Without the second flag, Node takes more. */
const workerHeap = ['--max-old-space-size=256', '--max-semi-space-size=1'];
const register = new URL(
  '../../libs/application-contracts/test-register.mjs',
  import.meta.url,
).href;
const heapFixture = fileURLToPath(
  new URL('./user-import-heap.fixture.mjs', import.meta.url),
);

/** Write the job files of one Sync all rows import with `rows` rows and `attributes` attributes. */
async function writeHeapImport(rows, attributes) {
  const store = await createJobFileStore({ location });
  const job = {
    jobId: randomUUID(),
    customerId,
    type: 'userImportTest',
    batchSize: 1_000,
  };
  const bigCategory = category(
    'Big_Data',
    ...Array.from({ length: attributes }, (_, index) =>
      field(`Field_${index + 1}`, 'STRING', {
        displayName: `Field_${index + 1}`,
      }),
    ),
  );
  const columns = userEditColumns([bigCategory]).filter(
    ({ key }) => key !== 'checksum',
  );
  const header = columns.map(({ header: cell }) => cell);
  const writer = createCsvWriter();
  const tail = 'x'.repeat(48);
  let bytes = 0;
  const chunks = (async function* () {
    let chunk = writer.start() + writer.row(header);
    for (let number = 1; number <= rows; number += 1) {
      chunk += writer.row([
        userEditUserIdCell(idOf(number)),
        `Name ${number}`,
        `user.${number}@example.org`,
        'ACTIVE',
        '',
        '/Students',
        ...Array.from(
          { length: attributes },
          (_, index) =>
            `v${String(number).padStart(6, '0')}-${String(index + 1).padStart(3, '0')}-${tail}`,
        ),
      ]);
      if (number % 500 === 0) {
        const buffer = Buffer.from(chunk, 'utf8');
        bytes += buffer.length;
        yield buffer;
        chunk = '';
      }
    }
    if (chunk !== '') {
      const buffer = Buffer.from(chunk, 'utf8');
      bytes += buffer.length;
      yield buffer;
    }
  })();
  await store.write(uploadPath(job.jobId), chunks, 1_000_000_000);
  await store.writeJson(
    jobConfigPath(job.jobId),
    {
      ...job,
      correlationId: randomUUID(),
      options: {
        mode: 'sync-all-rows',
        source: {
          type: 'csv',
          path: uploadPath(job.jobId),
          name: 'users-for-editing-IMP-001.csv',
          sizeBytes: bytes,
        },
        categories: [bigCategory],
      },
      data: { users: [] },
    },
    1_000_000_000,
  );
  return { job };
}

test('S5-W2a heap readSource and split of 50,000 rows with 100 attributes end in a heap of 259 MB', async (context) => {
  const { job } = await writeHeapImport(50_000, 100);
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      '--expose-gc',
      ...workerHeap,
      '--import',
      register,
      heapFixture,
      JSON.stringify({ location, job }),
    ],
    {
      env: { ...process.env, NODE_OPTIONS: '' },
      encoding: 'utf8',
      timeout: 420_000,
      maxBuffer: 64 * megabyte,
    },
  );
  const report = Object.assign(
    {},
    ...stdout
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line)),
  );
  assert.equal(status, 0, stderr.slice(-4_000));
  assert.equal(Math.round(report.heapLimit / megabyte), 259);
  assert.deepEqual(report.readSource, {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.deepEqual(report.entry, {
    rows: 50_000,
    unchanged: 0,
    candidates: 50_000,
    rejected: 0,
    warnings: 0,
  });
  assert.equal(report.split.batches, 50);
  assert.deepEqual(report.split.steps, [
    'selectStale',
    'fetchFromApi',
    'updateEntityCache',
    'validateRows',
  ]);
  assert.deepEqual(report.split.tail, []);
  assert.deepEqual(report.split.after, []);
  context.diagnostic(
    `Peak heap ${(report.highest / megabyte).toFixed(1)} MB of ${(report.heapLimit / megabyte).toFixed(1)} MB; RSS ${(report.rss / megabyte).toFixed(1)} MB.`,
  );
  assert.equal(report.highest < report.heapLimit, true);
});

/* ---- S5-W2b validation ---- */

/** The cell text of one stored attribute value, as an export writes it. */
function storedCellText(raw) {
  if (raw === undefined || raw === null) return '';
  const values = Array.isArray(raw) ? raw : [raw];
  return values
    .map((value) => {
      if (value === null || value === undefined) return '';
      if (typeof value === 'boolean') return value ? 'Yes' : 'No';
      if (typeof value === 'object') return String(value.value ?? '');
      return String(value);
    })
    .join('\n');
}

/** The cells of one user row of the user template, before the checksum. */
function cellsForUser(columns, user, edits = {}) {
  const cells = columns.map(() => '');
  const put = (key, value) => {
    const index = columns.findIndex((column) => column.key === key);
    if (index >= 0) cells[index] = value ?? '';
  };
  const stored = user ?? {};
  put(
    'userId',
    edits.userId ??
      (stored.userId === undefined ? '' : userEditUserIdCell(stored.userId)),
  );
  put(
    'name',
    edits.name ?? (stored.fullName === undefined ? '' : stored.fullName),
  );
  put(
    'primaryEmail',
    edits.primaryEmail ??
      (stored.primaryEmail === undefined ? '' : stored.primaryEmail),
  );
  const currentStatus =
    stored.archived === true
      ? 'ARCHIVED'
      : stored.suspended === true
        ? 'SUSPENDED'
        : 'ACTIVE';
  put('currentStatus', edits.currentStatus ?? currentStatus);
  put('newStatus', edits.newStatus ?? '');
  put(
    'orgUnitPath',
    edits.orgUnitPath ??
      (stored.orgUnitPath === undefined ? '' : stored.orgUnitPath),
  );
  for (const [index, column] of columns.entries()) {
    if (column.attribute === null) continue;
    const { schemaName, field } = column.attribute;
    const edited = edits.attributes?.[column.key];
    if (edited !== undefined) {
      cells[index] = edited;
      continue;
    }
    const raw = stored.customSchemas?.[schemaName]?.[field.fieldName];
    cells[index] = storedCellText(raw);
  }
  return cells;
}

/** The user file checksum of one row of cells. */
async function cellsChecksum(columns, cells) {
  const at = (key) => {
    const index = columns.findIndex((column) => column.key === key);
    return index < 0 ? '' : cells[index];
  };
  const attributes = columns.flatMap((column, index) =>
    column.attribute === null ? [] : [[column.key, cells[index]]],
  );
  return await userEditRowChecksum({
    userId: at('userId'),
    newStatus: at('newStatus'),
    orgUnitPath: at('orgUnitPath'),
    attributes,
  });
}

/**
 * A CSV file of the user template. A candidate row in `sync-changes` carries a well-formed checksum
 * of a changed row, so the source checks it and no Checksum cell is blank.
 */
async function buildUserFile(
  descriptors,
  fileCategories,
  mode = 'sync-changes',
) {
  const columns = userEditColumns(fileCategories);
  const header = columns.map((column) => column.header);
  const checksumIndex = columns.findIndex(({ key }) => key === 'checksum');
  const newStatusIndex = columns.findIndex(({ key }) => key === 'newStatus');
  const rows = [];
  for (const descriptor of descriptors) {
    const cells = cellsForUser(columns, descriptor.user, descriptor.edits);
    if (checksumIndex >= 0) {
      const candidate =
        mode === 'sync-all-rows' || descriptor.candidate !== false;
      if (candidate) {
        const original = cells[newStatusIndex];
        const alternate = original === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
        cells[newStatusIndex] = alternate;
        cells[checksumIndex] = await cellsChecksum(columns, cells);
        cells[newStatusIndex] = original;
      } else {
        cells[checksumIndex] = await cellsChecksum(columns, cells);
      }
    }
    rows.push(cells);
  }
  return csvOf([header, ...rows]);
}

/** Drive a validation job through every batch and finalize it. */
async function finishValidation(run) {
  const answers = await driveBatches(run);
  const finalized = await run.finalize();
  const results = await run.results();
  const outputs = userImportOutputsSchema.parse(results.outputs);
  const index = userImportStepIndexSchema.parse(await run.index());
  const validate =
    answers.split.batches.length === 0
      ? { success: [], failure: [] }
      : await run.stepFile('validateRows');
  for (const item of validate.success) {
    userImportValidatedRowSchema.parse(Object.values(item)[0]);
    for (const change of Object.values(item)[0].changes)
      userImportChangeSchema.parse(change);
  }
  for (const item of validate.failure)
    userImportRefusedRowSchema.parse(Object.values(item)[0]);
  return { answers, finalized, results, outputs, index, validate };
}

/** A stored user whose cache read is fresh at `nowDate`. */
const freshUser = (number, overrides = {}) => ({
  ...storedUser(number, overrides),
  lastEntitySync: observedAt,
});

test('S5-W2b smoke the production type validates an unchanged export file', async () => {
  const user = freshUser(1);
  const file = await exportFileOf([user], [studentData]);
  const run = await startImport({
    production: true,
    file,
    fileCategories: [studentData],
    mode: 'sync-all-rows',
    users: [user],
  });
  const { outputs, index, validate } = await finishValidation(run);
  assert.equal(run.definition.type, 'userImportValidate');
  assert.equal(run.definition.resultStep, 'validateRows');
  assert.equal(typeof run.definition.keepItem, 'function');
  assert.equal(typeof run.definition.keepFailure, 'function');
  assert.equal(typeof run.definition.resultItem, 'function');
  assert.equal(typeof run.definition.stepIndex, 'function');
  assert.equal(typeof run.definition.status, 'function');
  assert.equal(typeof run.definition.outputs, 'function');
  assert.equal(validate.success.length, 1);
  const value = Object.values(validate.success[0])[0];
  assert.deepEqual(value.changes, []);
  assert.deepEqual(value.warnings, []);
  assert.deepEqual(
    run.reader.calls.flatMap(({ userIds }) => userIds),
    [],
  );
  assert.equal(outputs.counts.rows, 1);
  assert.equal(outputs.counts.noChangeNeeded, 1);
  assert.equal(outputs.counts.proposed, 0);
  assert.equal(outputs.counts.rejected, 0);
  assert.deepEqual(index, {
    version: 1,
    batches: [{ firstRow: 2, changes: 0, rejected: 0, warnings: 0 }],
  });
});

test('S5-W2b approved numbers states 13 to 15 give 30 unchanged, 3 without a change, 10 proposed with 14 changes, and 8 rejected', async () => {
  const fileCategories = [studentData];
  // 30 unchanged users 1..30; the first row is a user.
  const unchanged = Array.from({ length: 30 }, (_, index) =>
    freshUser(index + 1),
  );
  // 3 candidates with no change (users 31..33). Their cells equal the stored values.
  const noChange = [31, 32, 33].map((number) => freshUser(number));
  // 10 proposed users 34..43:
  // - 34: suspend, move, and two attribute changes (row 6 in the reviewed order)
  // - 35: suspend and move
  // - 36, 37: reactivate
  // - 38..43: one attribute each
  const proposedUsers = [
    freshUser(34, {
      customSchemas: { Student_Data: { Grade: 9, Bus: false } },
    }),
    freshUser(35),
    freshUser(36, { suspended: true }),
    freshUser(37, { suspended: true }),
    ...Array.from({ length: 6 }, (_, index) => freshUser(38 + index)),
  ];
  // 7 rejected users 44..50 plus one row without a User ID.
  const rejectedUsers = [
    freshUser(44), // connection account
    freshUser(45, { customSchemas: { Student_Data: { Grade: 10 } } }), // wrong type
    freshUser(46, {
      customSchemas: { Student_Data: { Student_ID: '004521' } },
    }), // damaged leading zeros
    freshUser(47), // unknown unit
    freshUser(48), // outside write access
  ];
  const hidden = freshUser(51);
  const unknownUser = freshUser(50);
  const allUsers = [
    ...unchanged,
    ...noChange,
    ...proposedUsers,
    ...rejectedUsers,
    hidden,
  ];
  const descriptors = [
    ...unchanged.map((user) => ({ user, candidate: false })),
    ...noChange.map((user) => ({ user, candidate: true })),
    {
      user: proposedUsers[0],
      edits: {
        newStatus: 'SUSPENDED',
        orgUnitPath: '/Staff/Faculty',
        attributes: {
          'Student_Data.Grade': '10',
          'Student_Data.Bus': 'Yes',
        },
      },
    },
    {
      user: proposedUsers[1],
      edits: { newStatus: 'SUSPENDED', orgUnitPath: '/Staff/Faculty' },
    },
    { user: proposedUsers[2], edits: { newStatus: 'ACTIVE' } },
    { user: proposedUsers[3], edits: { newStatus: 'ACTIVE' } },
    ...proposedUsers.slice(4).map((user) => ({
      user,
      edits: { attributes: { 'Student_Data.Room': `Room ${user.userId}` } },
    })),
    {
      user: rejectedUsers[0],
      edits: { newStatus: 'SUSPENDED' }, // connection account
    },
    {
      user: rejectedUsers[1],
      edits: { attributes: { 'Student_Data.Grade': 'eight' } },
    },
    {
      user: rejectedUsers[2],
      edits: { attributes: { 'Student_Data.Student_ID': '4521' } },
    },
    {
      user: rejectedUsers[3],
      edits: { orgUnitPath: '/Nowhere' },
    },
    {
      user: rejectedUsers[4],
      edits: { newStatus: 'SUSPENDED' },
    },
    {
      user: unknownUser,
      edits: {
        userId: userEditUserIdCell(unknownUser.userId),
        name: 'Unknown Person',
        primaryEmail: 'unknown@example.org',
      },
    },
    {
      user: hidden,
      edits: {
        name: 'Hidden Person',
        primaryEmail: 'hidden@example.org',
      },
    },
    {
      user: null,
      edits: {
        userId: '',
        name: 'No Id Person',
        primaryEmail: 'no.id@example.org',
        orgUnitPath: '/Students',
      },
    },
  ];
  const file = await buildUserFile(descriptors, fileCategories, 'sync-changes');
  const run = await startImport({
    production: true,
    file,
    fileCategories,
    mode: 'sync-changes',
    users: allUsers,
    state: {
      units: ['/Students', '/Staff/Faculty'],
      hidden: new Set([hidden.userId]),
      connectionAccounts: new Set([rejectedUsers[0].userId]),
      googleRoles: new Map([[proposedUsers[0].userId, 'delegated']]),
      writeOutside: new Set([rejectedUsers[4].userId]),
    },
  });
  const { outputs, index, validate } = await finishValidation(run);
  assert.equal(outputs.counts.rows, 51);
  assert.equal(outputs.counts.unchanged, 30);
  assert.equal(outputs.counts.noChangeNeeded, 3);
  assert.equal(outputs.counts.proposed, 10);
  assert.equal(outputs.counts.rejected, 8);
  assert.equal(
    outputs.counts.rows,
    outputs.counts.unchanged +
      outputs.counts.noChangeNeeded +
      outputs.counts.proposed +
      outputs.counts.rejected,
  );
  assert.equal(outputs.summary.changes, 14);
  assert.equal(outputs.summary.attributeChanges, 8);
  assert.equal(outputs.summary.attributeUsers, 7);
  assert.equal(outputs.summary.moves, 2);
  assert.equal(outputs.summary.reactivations, 2);
  assert.equal(outputs.summary.suspensions, 2);
  assert.equal(outputs.summary.googleAdministrators, 1);
  assert.equal(outputs.summary.suspendedAdministrators, 1);
  assert.deepEqual(outputs.summary.suspendedNames, [
    'User Number 34',
    'User Number 35',
  ]);
  assert.equal(outputs.warnings, 1);
  assert.equal(outputs.refresh.staleUsersRead, 0);
  assert.equal(outputs.refresh.oldestObservedAt, observedAt);
  assert.equal(index.batches.length, 1);
  assert.deepEqual(index.batches[0], {
    firstRow: 32,
    changes: 14,
    rejected: 7,
    warnings: 1,
  });
  assert.equal(validate.success.length, 13);
  assert.equal(validate.failure.length, 7);
  // Row 6 of the proposed rows holds status, then move, then attributes in file order.
  const row6 = Object.values(
    validate.success.find((item) => {
      const value = Object.values(item)[0];
      return value.row === 35;
    }),
  )[0];
  assert.deepEqual(
    row6.changes.map((change) =>
      change.type === 'attribute'
        ? `${change.type}:${change.attribute}`
        : change.type,
    ),
    [
      'status',
      'org-unit',
      'attribute:attr:Student_Data.Grade',
      'attribute:attr:Student_Data.Bus',
    ],
  );
  assert.equal(row6.googleRole, 'delegated');
  assert.deepEqual(row6.warnings, [USER_IMPORT_ADMINISTRATOR_WARNING]);
  // The approved refusal cases of states 14 and 24 have their column, value, and text.
  const refused = new Map(
    validate.failure.map((item) => {
      const value = Object.values(item)[0];
      return [value.row, value];
    }),
  );
  const rowOfUser = (number) =>
    2 + allUsers.findIndex((user) => user.userId === idOf(number));
  const account = refused.get(rowOfUser(44));
  assert.deepEqual(account.reasons, [
    {
      code: 'account-protected',
      column: 'New status',
      submittedValue: 'SUSPENDED',
      text: USER_IMPORT_REJECTION_TEXTS['account-protected'],
    },
  ]);
  const wrongType = refused.get(rowOfUser(45));
  assert.deepEqual(wrongType.reasons, [
    {
      code: 'value-invalid',
      column: userEditColumns(fileCategories).find(
        ({ key }) => key === 'Student_Data.Grade',
      ).header,
      submittedValue: 'eight',
      text: 'Grade level holds a whole number.',
    },
  ]);
  const damaged = refused.get(rowOfUser(46));
  assert.deepEqual(damaged.reasons, [
    {
      code: 'value-damaged',
      column: userEditColumns(fileCategories).find(
        ({ key }) => key === 'Student_Data.Student_ID',
      ).header,
      submittedValue: '4521',
      text: 'The cell lost its leading zeros. Google holds 004521.',
    },
  ]);
  const unitUnknown = refused.get(rowOfUser(47));
  assert.deepEqual(unitUnknown.reasons, [
    {
      code: 'org-unit-unknown',
      column: 'Organization unit',
      submittedValue: '/Nowhere',
      text: userImportUnitRejectionText('/Nowhere'),
    },
  ]);
  const outsideWrite = refused.get(rowOfUser(48));
  assert.deepEqual(outsideWrite.reasons, [
    {
      code: 'outside-write-access',
      column: null,
      submittedValue: null,
      text: 'Outside your access. You do not have User Write for /Students.',
    },
  ]);
  const unknown = refused.get(50);
  const hiddenRow = refused.get(51);
  assert.equal(unknown.reasons[0].code, 'user-unknown');
  assert.equal(unknown.reasons[0].column, 'User ID');
  assert.equal(unknown.reasons[0].submittedValue, userEditUserIdCell(idOf(50)));
  assert.equal(unknown.reasons[0].text, 'No user with this ID in your access.');
  assert.equal(hiddenRow.reasons[0].code, 'user-unknown');
  assert.equal(hiddenRow.reasons[0].column, 'User ID');
  assert.equal(hiddenRow.reasons[0].text, unknown.reasons[0].text);
  assert.equal(hiddenRow.userName, 'Hidden Person');
  assert.equal(hiddenRow.primaryEmail, 'hidden@example.org');
  const sourceRecords = await run.readRecords(READ_SOURCE);
  const noIdRecord = sourceRecords.find(
    (record) => record.k === 'rejected' && record.row === 52,
  );
  assert.deepEqual(noIdRecord.reasons, [
    {
      code: 'user-id-missing',
      column: 'User ID',
      submittedValue: null,
      reason: 'This row has no User ID. Import changes existing users only.',
    },
  ]);
  assert.deepEqual(noIdRecord.identity, {
    userName: 'No Id Person',
    primaryEmail: 'no.id@example.org',
  });
  // The rejected rows keep no stored value: the file identity alone.
  assert.equal(unknown.userName, 'Unknown Person');
  assert.equal(unknown.primaryEmail, 'unknown@example.org');
});

test('S5-W2b round trip an export of 2,000 random users gives no refused row and no change in both modes', async () => {
  const users = randomUsers(2_000).map((user) => ({
    ...user,
    lastEntitySync: observedAt,
  }));
  const file = await exportFileOf(users, categories);
  for (const mode of ['sync-changes', 'sync-all-rows']) {
    const run = await startImport({
      production: true,
      file,
      fileCategories: categories,
      mode,
      users,
      batchSize: 2_000,
    });
    const { outputs, index, validate } = await finishValidation(run);
    assert.equal(outputs.refusal, null);
    assert.equal(outputs.counts.rows, 2_000);
    assert.equal(outputs.counts.rejected, 0);
    assert.equal(outputs.counts.proposed, 0);
    if (mode === 'sync-changes') {
      assert.equal(outputs.counts.unchanged, 2_000);
      assert.equal(outputs.counts.noChangeNeeded, 0);
      assert.deepEqual(validate, { success: [], failure: [] });
      assert.deepEqual(index, { version: 1, batches: [] });
    } else {
      assert.equal(outputs.counts.unchanged, 0);
      assert.equal(outputs.counts.noChangeNeeded, 2_000);
      assert.equal(validate.success.length, 2_000);
      assert.equal(validate.failure.length, 0);
      for (const item of validate.success) {
        const value = Object.values(item)[0];
        assert.deepEqual(value.changes, []);
        assert.deepEqual(value.warnings, []);
      }
      assert.equal(index.batches.length, 1);
      assert.equal(
        index.batches.reduce((sum, batch) => sum + batch.changes, 0),
        0,
      );
    }
  }
});

test('S5-W2b round trip one edited cell gives one change', async () => {
  const users = [
    freshUser(1, { customSchemas: { Student_Data: { Grade: 9 } } }),
    freshUser(2),
    freshUser(3),
  ];
  const file = await exportFileOf(users, [studentData]);
  const [header, ...rows] = recordsOf(file);
  const columns = userEditColumns([studentData]);
  const grade = columns.findIndex(({ key }) => key === 'Student_Data.Grade');
  rows[0][grade] = '11';
  const changed = csvOf([header, ...rows]);
  const run = await startImport({
    production: true,
    file: changed,
    fileCategories: [studentData],
    mode: 'sync-changes',
    users,
  });
  const { outputs, validate } = await finishValidation(run);
  assert.equal(outputs.counts.proposed, 1);
  assert.equal(outputs.counts.noChangeNeeded, 0);
  assert.equal(outputs.summary.changes, 1);
  assert.equal(outputs.summary.attributeChanges, 1);
  assert.equal(validate.success.length, 1);
  const value = Object.values(validate.success[0])[0];
  assert.deepEqual(value.changes, [
    {
      type: 'attribute',
      attribute: 'attr:Student_Data.Grade',
      label: 'Grade level',
      currentValue: 9,
      newValue: 11,
    },
  ]);
  assert.equal(value.row, 2);
});

test('S5-W2b attributes a stored value that breaks its editor rule stays as stored in a change', async () => {
  const stored = freshUser(1, {
    customSchemas: {
      Student_Data: {
        Clubs: [{ value: 'Chess', type: 'home' }, { mystery: 'raw' }],
      },
    },
  });
  const columns = userEditColumns([studentData]);
  const file = await buildUserFile(
    [
      {
        user: stored,
        edits: { attributes: { 'Student_Data.Clubs': 'Chess' } },
      },
    ],
    [studentData],
  );
  const run = await startImport({
    production: true,
    file,
    fileCategories: [studentData],
    mode: 'sync-changes',
    users: [stored],
  });
  const { validate } = await finishValidation(run);
  assert.equal(validate.success.length, 1);
  const value = Object.values(validate.success[0])[0];
  assert.deepEqual(value.changes, [
    {
      type: 'attribute',
      attribute: 'attr:Student_Data.Clubs',
      label: 'Clubs',
      currentValue: ['Chess', { mystery: 'raw' }],
      newValue: ['Chess'],
    },
  ]);
  assert.ok(columns.length > 0);
});

test('S5-W2b cells a value that starts with a tab keeps it through the split file', async () => {
  const user = freshUser(1, {
    customSchemas: { Student_Data: { Room: '\tTabbed Room' } },
  });
  const file = await exportFileOf([user], [studentData]);
  const run = await startImport({
    production: true,
    file,
    fileCategories: [studentData],
    mode: 'sync-all-rows',
    users: [user],
  });
  const { outputs, validate } = await finishValidation(run);
  assert.equal(outputs.counts.proposed, 0);
  assert.equal(outputs.counts.noChangeNeeded, 1);
  assert.equal(validate.success.length, 1);
  assert.deepEqual(Object.values(validate.success[0])[0].changes, []);
});

test('S5-W2b order user-unknown comes before current-values-unavailable, which comes before outside-write-access', async () => {
  // Test 2 before test 3: the refresh failed and the user is outside write access.
  const failedOutside = {
    ...storedUser(1),
    lastEntitySync: '2020-01-01T00:00:00.000Z',
  };
  const id = failedOutside.userId;
  const reader = googleDouble(async () =>
    read({}, [], { [id]: failure('auth', 403) }),
  );
  const run = await startImport({
    production: true,
    file: await buildUserFile([{ user: failedOutside }], [studentData]),
    fileCategories: [studentData],
    mode: 'sync-changes',
    users: [failedOutside],
    stale: new Set([id]),
    reader,
    state: { writeOutside: new Set([id]), bulkOutside: new Set([id]) },
  });
  const { validate } = await finishValidation(run);
  assert.equal(validate.failure.length, 1);
  assert.deepEqual(Object.values(validate.failure[0])[0].reasons, [
    {
      code: 'current-values-unavailable',
      column: null,
      submittedValue: null,
      text: 'Current values unavailable.',
    },
  ]);

  // Test 1 before tests 2 and 3: the user vanishes from the validation read.
  const vanished = freshUser(2);
  const vanishedId = vanished.userId;
  const vanishedRun = await startImport({
    production: true,
    file: await buildUserFile(
      [{ user: vanished }],
      [studentData],
      'sync-all-rows',
    ),
    fileCategories: [studentData],
    mode: 'sync-all-rows',
    users: [vanished],
    state: {
      writeOutside: new Set([vanishedId]),
      bulkOutside: new Set([vanishedId]),
      at: async (name) => {
        if (name === 'user_validate') vanishedRun.state.removed.add(vanishedId);
      },
    },
  });
  const vanishedResult = await finishValidation(vanishedRun);
  assert.equal(vanishedResult.validate.failure.length, 1);
  assert.deepEqual(
    Object.values(vanishedResult.validate.failure[0])[0].reasons,
    [
      {
        code: 'user-unknown',
        column: 'User ID',
        submittedValue: userEditUserIdCell(vanishedId),
        text: 'No user with this ID in your access.',
      },
    ],
  );
});

test('S5-W2b order a failed refresh user who leaves the read access reads as user-unknown like an unknown ID', async () => {
  // Test 1 before test 2: both stale users fail their refresh, then one is removed and one is
  // hidden before validateRows. Their rows equal an unknown ID row except the ID, row, and cells.
  const removed = {
    ...storedUser(1),
    fullName: 'Stored Removed Marker',
    primaryEmail: 'removed.stored@example.org',
  };
  const hidden = {
    ...storedUser(2),
    fullName: 'Stored Hidden Marker',
    primaryEmail: 'hidden.stored@example.org',
  };
  const unknown = freshUser(3, {
    fullName: 'Stored Unknown Marker',
    primaryEmail: 'unknown.stored@example.org',
  });
  const reader = googleDouble(async (userIds) =>
    read(
      {},
      [],
      Object.fromEntries(userIds.map((id) => [id, failure('auth', 403)])),
    ),
  );
  const run = await startImport({
    production: true,
    file: await buildUserFile(
      [removed, hidden, unknown].map((user) => ({
        user,
        edits: {
          name: 'File Identity',
          primaryEmail: 'file.identity@example.org',
        },
      })),
      [studentData],
    ),
    fileCategories: [studentData],
    mode: 'sync-changes',
    users: [removed, hidden],
    reader,
    state: {
      hidden: new Set(),
      at: async (name) => {
        if (name !== 'user_validate') return;
        run.state.removed.add(removed.userId);
        run.state.hidden.add(hidden.userId);
      },
    },
  });
  const { outputs, validate } = await finishValidation(run);
  assert.deepEqual(
    run.reader.calls.flatMap(({ userIds }) => userIds),
    [removed.userId, hidden.userId],
  );
  assert.equal(outputs.counts.rows, 3);
  assert.equal(outputs.counts.rejected, 3);
  assert.equal(outputs.refresh.staleUsersRead, 0);
  assert.equal(validate.success.length, 0);
  assert.equal(validate.failure.length, 3);
  const refused = new Map(
    validate.failure.map((item) => {
      const [id, value] = Object.entries(item)[0];
      return [id, value];
    }),
  );
  const unknownRow = refused.get(unknown.userId);
  assert.deepEqual(unknownRow.reasons, [
    {
      code: 'user-unknown',
      column: 'User ID',
      submittedValue: userEditUserIdCell(unknown.userId),
      text: USER_IMPORT_REJECTION_TEXTS['user-unknown'],
    },
  ]);
  for (const id of [removed.userId, hidden.userId]) {
    const row = refused.get(id);
    assert.equal(row.read, false);
    assert.equal(row.userName, 'File Identity');
    assert.equal(row.primaryEmail, 'file.identity@example.org');
    assert.equal(row.reasons.length, 1);
    assert.equal(row.reasons[0].submittedValue, userEditUserIdCell(id));
    assert.deepEqual(
      {
        ...row,
        row: unknownRow.row,
        reasons: row.reasons.map((reason) => ({
          ...reason,
          submittedValue: unknownRow.reasons[0].submittedValue,
        })),
      },
      unknownRow,
    );
  }
});

test('S5-W2b order one row lists every refused cell in order and the file identity', async () => {
  const stored = freshUser(1, {
    fullName: 'Stored Name Marker',
    primaryEmail: 'stored.marker@example.org',
    archived: true,
    orgUnitPath: '/Students',
  });
  const file = await buildUserFile(
    [
      {
        user: stored,
        edits: {
          name: 'File Name Marker',
          primaryEmail: 'file.marker@example.org',
          newStatus: 'ACTIVE',
          orgUnitPath: '[clear]',
          attributes: {
            'Student_Data.Grade': 'not a number',
            'Student_Data.Bus': 'TRUE',
          },
        },
      },
    ],
    [studentData],
  );
  const run = await startImport({
    production: true,
    file,
    fileCategories: [studentData],
    mode: 'sync-changes',
    users: [stored],
  });
  const { validate, outputs } = await finishValidation(run);
  assert.equal(validate.failure.length, 1);
  const refused = Object.values(validate.failure[0])[0];
  assert.equal(refused.userName, 'File Name Marker');
  assert.equal(refused.primaryEmail, 'file.marker@example.org');
  assert.deepEqual(
    refused.reasons.map(({ code }) => code),
    ['status-archived', 'clear-refused', 'value-invalid', 'value-invalid'],
  );
  assert.deepEqual(
    refused.reasons.map(({ column }) => column),
    [
      'New status',
      'Organization unit',
      userEditColumns([studentData]).find(
        ({ key }) => key === 'Student_Data.Grade',
      ).header,
      userEditColumns([studentData]).find(
        ({ key }) => key === 'Student_Data.Bus',
      ).header,
    ],
  );
  assert.equal(outputs.counts.rejected, 1);
});

test('S5-W2b order a destination refusal stands before the attribute refusals', async () => {
  const user = freshUser(1, {
    orgUnitPath: '/Students',
    customSchemas: { Student_Data: { Grade: 9 } },
  });
  const run = await startImport({
    production: true,
    file: await buildUserFile(
      [
        {
          user,
          edits: {
            orgUnitPath: '/Nowhere',
            attributes: {
              'Student_Data.Grade': 'not a number',
              'Student_Data.Room': 'Room 77',
            },
          },
          candidate: true,
        },
      ],
      [studentData],
    ),
    fileCategories: [studentData],
    mode: 'sync-changes',
    users: [user],
    state: {
      units: ['/Students'],
      outsideDestinations: new Set(['/Nowhere']),
    },
  });
  const { validate } = await finishValidation(run);
  assert.equal(validate.failure.length, 1);
  const refused = Object.values(validate.failure[0])[0];
  const gradeHeader = userEditColumns([studentData]).find(
    ({ key }) => key === 'Student_Data.Grade',
  ).header;
  assert.deepEqual(
    refused.reasons.map(({ code, column, submittedValue }) => [
      code,
      column,
      submittedValue,
    ]),
    [
      ['org-unit-outside', 'Organization unit', '/Nowhere'],
      ['value-invalid', gradeHeader, 'not a number'],
    ],
  );
});

test('S5-W2b protection the connection account refuses a status and a unit change and accepts an attribute change', async () => {
  const stored = freshUser(1, { orgUnitPath: '/Students', customSchemas: {} });
  const descriptors = [
    {
      user: stored,
      edits: {
        newStatus: 'SUSPENDED',
        orgUnitPath: '/Staff',
        attributes: { 'Student_Data.Room': 'Room 10' },
      },
      candidate: true,
    },
  ];
  const run = await startImport({
    production: true,
    file: await buildUserFile(descriptors, [studentData]),
    fileCategories: [studentData],
    mode: 'sync-changes',
    users: [stored],
    state: {
      units: ['/Students', '/Staff'],
      connectionAccounts: new Set([stored.userId]),
    },
  });
  const { validate, outputs } = await finishValidation(run);
  assert.equal(validate.failure.length, 1);
  const refused = Object.values(validate.failure[0])[0];
  assert.deepEqual(
    refused.reasons.map(({ code, column }) => [code, column]),
    [
      ['account-protected', 'New status'],
      ['account-protected', 'Organization unit'],
    ],
  );
  assert.equal(outputs.counts.proposed, 0);
  assert.equal(outputs.counts.rejected, 1);

  // An attribute change alone passes for the connection account.
  const attributeOnly = freshUser(2);
  const attributeRun = await startImport({
    production: true,
    file: await buildUserFile(
      [
        {
          user: attributeOnly,
          edits: { attributes: { 'Student_Data.Room': 'Room 11' } },
          candidate: true,
        },
      ],
      [studentData],
    ),
    fileCategories: [studentData],
    mode: 'sync-changes',
    users: [attributeOnly],
    state: { connectionAccounts: new Set([attributeOnly.userId]) },
  });
  const attributeResult = await finishValidation(attributeRun);
  assert.equal(attributeResult.validate.success.length, 1);
  assert.equal(attributeResult.outputs.counts.proposed, 1);
});

test('S5-W2b protection an administrator gets a role and a warning for Suspend and Move only', async () => {
  const suspend = freshUser(1);
  const move = freshUser(2, { orgUnitPath: '/Students' });
  const attributeOnly = freshUser(3);
  const reactivation = freshUser(4, { suspended: true });
  const run = await startImport({
    production: true,
    file: await buildUserFile(
      [
        {
          user: suspend,
          edits: { newStatus: 'SUSPENDED' },
          candidate: true,
        },
        {
          user: move,
          edits: { orgUnitPath: '/Staff' },
          candidate: true,
        },
        {
          user: attributeOnly,
          edits: { attributes: { 'Student_Data.Room': 'Room 12' } },
          candidate: true,
        },
        {
          user: reactivation,
          edits: { newStatus: 'ACTIVE' },
          candidate: true,
        },
      ],
      [studentData],
    ),
    fileCategories: [studentData],
    mode: 'sync-changes',
    users: [suspend, move, attributeOnly, reactivation],
    state: {
      units: ['/Students', '/Staff'],
      googleRoles: new Map([
        [suspend.userId, 'super'],
        [move.userId, 'delegated'],
        [attributeOnly.userId, 'super'],
        [reactivation.userId, 'super'],
      ]),
    },
  });
  const { validate, outputs } = await finishValidation(run);
  assert.equal(validate.success.length, 4);
  const byRow = new Map(
    validate.success.map((item) => {
      const value = Object.values(item)[0];
      return [value.row, value];
    }),
  );
  assert.deepEqual(byRow.get(2).warnings, [
    'This user is a Google administrator. Review the change before you execute.',
  ]);
  assert.equal(byRow.get(2).googleRole, 'super');
  assert.deepEqual(byRow.get(3).warnings, [
    'This user is a Google administrator. Review the change before you execute.',
  ]);
  assert.equal(byRow.get(3).googleRole, 'delegated');
  assert.deepEqual(byRow.get(4).warnings, []);
  assert.equal(byRow.get(4).googleRole, null);
  // A reactivation changes the status, but it suspends and moves no user.
  assert.deepEqual(byRow.get(5).warnings, []);
  assert.equal(byRow.get(5).googleRole, null);
  assert.equal(outputs.summary.googleAdministrators, 2);
  assert.equal(outputs.summary.suspendedAdministrators, 1);
  assert.equal(outputs.summary.reactivations, 1);
  assert.equal(outputs.summary.suspensions, 1);
  assert.equal(outputs.warnings, 2);
  assert.equal(outputs.warnings, outputs.summary.googleAdministrators);
  // The role query names only the users with a status or unit change.
  const protectionCall = run.state.calls.find(
    ({ name }) => name === 'user_protection',
  );
  assert.deepEqual(
    JSON.parse(protectionCall.values[2]).map(({ userId }) => userId),
    [suspend.userId, move.userId, reactivation.userId],
  );
});

test('S5-W2b protection a missing protection row reads user-unknown', async () => {
  const user = freshUser(4);
  const run = await startImport({
    production: true,
    file: await buildUserFile(
      [{ user, edits: { newStatus: 'SUSPENDED' }, candidate: true }],
      [studentData],
    ),
    fileCategories: [studentData],
    mode: 'sync-changes',
    users: [user],
    state: { protectionMissing: new Set([user.userId]) },
  });
  const { validate, outputs } = await finishValidation(run);
  assert.equal(validate.success.length, 0);
  assert.equal(validate.failure.length, 1);
  const refused = Object.values(validate.failure[0])[0];
  assert.deepEqual(refused.reasons, [
    {
      code: 'user-unknown',
      column: 'User ID',
      submittedValue: userEditUserIdCell(user.userId),
      text: USER_IMPORT_REJECTION_TEXTS['user-unknown'],
    },
  ]);
  assert.equal(outputs.counts.rejected, 1);
  assert.equal(outputs.counts.proposed, 0);
});

test('S5-W2b attributes a blank Checksum refuses a split list row', async () => {
  const stored = freshUser(1, {
    customSchemas: { Student_Data: { Clubs: ['Art', 'Shop'] } },
  });
  const columns = userEditColumns([studentData]);
  const [header, ...rows] = recordsOf(
    await exportFileOf([stored], [studentData]),
  );
  const clubs = columns.findIndex(({ key }) => key === 'Student_Data.Clubs');
  const checksum = columns.findIndex(({ key }) => key === 'checksum');
  rows[0][clubs] = 'Art';
  rows[0][checksum] = '';
  const run = await startImport({
    production: true,
    file: csvOf([header, ...rows]),
    fileCategories: [studentData],
    mode: 'sync-all-rows',
    users: [stored],
  });
  const { validate } = await finishValidation(run);
  assert.equal(validate.failure.length, 1);
  const refused = Object.values(validate.failure[0])[0];
  assert.deepEqual(refused.reasons, [
    {
      code: 'value-damaged',
      column: columns[clubs].header,
      submittedValue: 'Art',
      text: 'The spreadsheet split this row. Open the CSV file itself and save it as CSV UTF-8.',
    },
  ]);
});

test('S5-W2b end keeps only the allowed fields, cuts a suspended name at 256, and strips results.json', async () => {
  const longName = `Name Marker ${'x'.repeat(300)}`;
  const long = {
    ...freshUser(1, {
      fullName: longName,
      primaryEmail: 'long.marker@example.org',
    }),
    lastEntitySync: '2020-01-01T00:00:00.000Z',
  };
  const emptyName = freshUser(2, {
    fullName: '',
    primaryEmail: 'empty.marker@example.org',
  });
  const refused = {
    ...freshUser(3),
    lastEntitySync: '2026-12-25T13:00:00.000Z',
  };
  const reader = googleDouble(async (ids) =>
    read(Object.fromEntries(ids.map((id) => [id, long]))),
  );
  const run = await startImport({
    production: true,
    file: await buildUserFile(
      [
        {
          user: long,
          edits: {
            newStatus: 'SUSPENDED',
            orgUnitPath: '/Staff',
            attributes: { 'Student_Data.Room': 'Room 77' },
          },
          candidate: true,
        },
        {
          user: emptyName,
          edits: { newStatus: 'SUSPENDED' },
          candidate: true,
        },
        {
          user: refused,
          edits: { newStatus: 'NOPE' },
          candidate: true,
        },
      ],
      [studentData],
    ),
    fileCategories: [studentData],
    mode: 'sync-changes',
    users: [long, emptyName, refused],
    reader,
    state: {
      units: ['/Students', '/Staff'],
      googleRoles: new Map([[long.userId, 'super']]),
    },
  });
  const { results, outputs } = await finishValidation(run);
  assert.equal(outputs.counts.rows, 3);
  assert.equal(outputs.counts.proposed, 2);
  assert.equal(outputs.counts.rejected, 1);
  assert.deepEqual(outputs.summary, {
    changes: 4,
    attributeChanges: 1,
    attributeUsers: 1,
    moves: 1,
    reactivations: 0,
    suspensions: 2,
    googleAdministrators: 1,
    suspendedAdministrators: 1,
    suspendedNames: [
      [...longName].slice(0, 256).join(''),
      'empty.marker@example.org',
    ],
  });
  assert.equal(outputs.warnings, 1);
  assert.equal(outputs.refresh.staleUsersRead, 1);
  assert.equal(outputs.refresh.oldestObservedAt, observedAt);
  assert.equal(outputs.summary.suspendedNames.length, 2);
  assert.equal([...outputs.summary.suspendedNames[0]].length, 256);
  assert.equal(outputs.summary.suspendedNames[1], 'empty.marker@example.org');
  assert.deepEqual(
    results.success.map((item) => Object.values(item)[0]),
    [
      { row: 2, proposes: true },
      { row: 3, proposes: true },
    ],
  );
  assert.deepEqual(results.failure, [
    {
      [refused.userId]: {
        error: 'row-rejected',
        row: 4,
        read: false,
        observedAt: '2026-12-25T13:00:00.000Z',
      },
    },
  ]);
  const kept = JSON.stringify({
    success: results.success,
    failure: results.failure,
  });
  for (const marker of [
    'Name Marker',
    'long.marker@example.org',
    'empty.marker@example.org',
    'Organization unit',
    'NOPE',
    'Room 77',
    '/Staff',
  ])
    assert.equal(kept.includes(marker), false, marker);
  // The summary keeps the names of suspended users only, cut at 256 characters.
  assert.equal(
    JSON.stringify(results.outputs).includes('long.marker@example.org'),
    false,
  );
  assert.equal(JSON.stringify(outputs.summary).includes('Room 77'), false);
});

test('S5-W2b end keepItem and keepFailure keep only their allowed fields', async () => {
  const proposed = freshUser(1, {
    fullName: 'Keep Name Marker',
    primaryEmail: 'keep.email@example.org',
    customSchemas: { Student_Data: { Room: 'Stored Room Marker' } },
  });
  const change = freshUser(2, {
    fullName: 'Change Name Marker',
    primaryEmail: 'change.email@example.org',
  });
  const refused = freshUser(3, {
    fullName: 'Refused Name Marker',
    primaryEmail: 'refused.email@example.org',
  });
  const run = await startImport({
    production: true,
    file: await buildUserFile(
      [
        {
          user: proposed,
          edits: {
            newStatus: 'SUSPENDED',
            orgUnitPath: '/Staff',
            attributes: { 'Student_Data.Room': 'File Room Marker' },
          },
        },
        { user: change },
        { user: refused, edits: { newStatus: 'NOPE' } },
      ],
      [studentData],
    ),
    fileCategories: [studentData],
    mode: 'sync-changes',
    users: [proposed, change, refused],
    state: {
      units: ['/Students', '/Staff'],
      googleRoles: new Map([[proposed.userId, 'super']]),
    },
  });
  const { validate } = await finishValidation(run);
  const keptSuccess = validate.success.map((item) =>
    run.definition.keepItem(item),
  );
  const keptFailure = validate.failure.map((item) =>
    run.definition.keepFailure(item),
  );
  assert.deepEqual(keptSuccess, [
    {
      [proposed.userId]: {
        row: 2,
        attributeChanges: 1,
        changes: [
          { type: 'status', currentValue: 'active', newValue: 'suspended' },
          { type: 'org-unit' },
        ],
        googleRole: 'super',
        warnings: 1,
        read: false,
        observedAt,
        name: 'Keep Name Marker',
      },
    },
    {
      [change.userId]: {
        row: 3,
        attributeChanges: 0,
        changes: [],
        googleRole: null,
        warnings: 0,
        read: false,
        observedAt,
      },
    },
  ]);
  assert.deepEqual(keptFailure, [
    {
      [refused.userId]: {
        error: 'row-rejected',
        row: 4,
        read: false,
        observedAt,
      },
    },
  ]);
  const kept = JSON.stringify({ keptSuccess, keptFailure });
  for (const marker of [
    'keep.email@example.org',
    'change.email@example.org',
    'Change Name Marker',
    'refused.email@example.org',
    'Refused Name Marker',
    'Stored Room Marker',
    'File Room Marker',
    '/Students',
    '/Staff',
    'SUSPENDED',
    'NOPE',
  ])
    assert.equal(kept.includes(marker), false, marker);
});

test('S5-W2b outputs counts are null when a candidate row has no answer, and the refusal keeps the fixed text', async () => {
  const [definition] = userImportJobTypes({
    database: { query: async () => ({ rows: [] }) },
  });
  const options = {
    mode: 'sync-all-rows',
    source: {
      type: 'csv',
      path: 'upload.csv',
      name: 'users.csv',
      sizeBytes: 10,
    },
    categories: [studentData],
  };
  const source = {
    success: [
      {
        'upload.csv': {
          rows: 2,
          unchanged: 0,
          candidates: 2,
          rejected: 0,
          rejectedReasons: 0,
          warnings: 0,
          records: 'records',
        },
      },
    ],
    failure: [],
  };
  const stopped = definition.outputs({
    jobId: 'job-1',
    executionId: 'exec-1',
    displayId: 'IMP-001',
    options,
    stepResults: new Map([
      ['readSource', source],
      [
        'validateRows',
        {
          success: [
            {
              [freshUser(1).userId]: {
                row: 2,
                read: false,
                userName: 'User Number 1',
                primaryEmail: 'user.1@example.org',
                orgUnitPath: '/Students',
                googleRole: null,
                changes: [],
                warnings: [],
                observedAt,
              },
            },
          ],
          failure: [],
        },
      ],
    ]),
  });
  assert.equal(stopped.counts, null);
  assert.equal(stopped.refusal, null);
  assert.deepEqual(userImportOutputsSchema.parse(stopped), stopped);
  const refused = definition.outputs({
    jobId: 'job-1',
    executionId: 'exec-1',
    displayId: 'IMP-001',
    options,
    stepResults: new Map([
      [
        'readSource',
        {
          success: [],
          failure: [
            {
              'upload.csv': {
                code: 'header-refused',
                text: 'The file is missing the User ID column.',
              },
            },
          ],
        },
      ],
    ]),
  });
  assert.equal(refused.counts, null);
  assert.deepEqual(refused.refusal, {
    code: 'header-refused',
    text: 'The file is missing the User ID column.',
  });
  assert.deepEqual(userImportOutputsSchema.parse(refused), refused);
});

/** Run one step call while capturing console lines, and return its error. */
async function caughtQuietly(work) {
  const lines = [];
  const original = {
    log: console.log,
    warn: console.warn,
    error: console.error,
  };
  for (const name of ['log', 'warn', 'error'])
    console[name] = (...args) => lines.push(format(...args));
  try {
    await work();
    return { error: undefined, lines };
  } catch (error) {
    return { error, lines };
  } finally {
    Object.assign(console, original);
  }
}

/** The driver fields that a fixed query fault does not keep. */
const DRIVER_ERROR_FIELDS = [
  'cause',
  'column',
  'constraint',
  'dataType',
  'detail',
  'file',
  'hint',
  'internalPosition',
  'internalQuery',
  'length',
  'line',
  'position',
  'routine',
  'schema',
  'severity',
  'table',
  'where',
];

/** One PostgreSQL driver error with code 57014 and planted fields. */
function driverFault(message, fields) {
  const error = new pg.DatabaseError(message, 30, 'error');
  error.code = '57014';
  return Object.assign(error, fields);
}

/** Every readable part of a thrown error: own keys, serialized form, and inspect. */
function errorSurface(error) {
  const parts = [String(error), JSON.stringify(error)];
  for (const key of Reflect.ownKeys(error)) {
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    if (descriptor === undefined) continue;
    parts.push(
      `${String(key)}:${'value' in descriptor ? format(descriptor.value) : 'accessor'}`,
    );
  }
  parts.push(
    inspect(error, { depth: 10, showHidden: true, breakLength: Infinity }),
  );
  return parts.join('\n');
}

/** Check the whole thrown object of a fixed fault. */
function assertFixedFault(error, { text, code }) {
  assert.ok(error instanceof Error);
  assert.equal(error.message, text);
  assert.equal(error.name, 'Error');
  for (const field of DRIVER_ERROR_FIELDS)
    assert.equal(field in error, false, `kept field ${field}`);
  assert.equal('code' in error, code !== undefined);
  if (code === undefined) {
    assert.equal(error.code, undefined);
    assert.deepEqual(Reflect.ownKeys(error).map(String).toSorted(), [
      'message',
      'stack',
    ]);
    assert.deepEqual(error, new Error(text));
  } else {
    assert.equal(error.code, code);
    assert.deepEqual(Reflect.ownKeys(error).map(String).toSorted(), [
      'code',
      'message',
      'stack',
    ]);
    assert.deepEqual(error, Object.assign(new Error(text), { code }));
  }
}

/** No planted value appears in a console line, a context log line, or the thrown error. */
function assertNoPlantedValue(planted, surfaces, label) {
  for (const [surface, text] of Object.entries(surfaces)) {
    const lower = text.toLowerCase();
    for (const value of new Set(planted))
      assert.equal(
        text.includes(value) || lower.includes(value.toLowerCase()),
        false,
        `${label}: ${surface} holds ${value}`,
      );
  }
}

test('S5-W2b faults a failed query keeps its database code and every fault hides planted values', async () => {
  const plant = (name) => `s5w2b-plant-${name}-4f9a`;
  const columns = userEditColumns([studentData]);
  const columnOf = (key) => columns.findIndex((column) => column.key === key);
  const fileMarkers = columns.map((column) =>
    plant(
      column.attribute === null
        ? `file-${column.key.toLowerCase()}`
        : `file-attr-${column.key.toLowerCase()}`,
    ),
  );
  const markerAt = (key) => fileMarkers[columnOf(key)];
  const fileCells = columns.map((column, index) => {
    const marker = fileMarkers[index];
    if (column.key === 'userId') return userEditUserIdCell(marker);
    if (column.key === 'primaryEmail') return `${marker}@example.org`;
    if (column.key === 'orgUnitPath') return `/${marker}`;
    return marker;
  });
  const storedId = plant('stored-id');
  const storedEmail = plant('stored-email');
  const storedEmailCell = `${storedEmail}@example.org`;
  const storedName = plant('stored-name');
  const storedUnit = plant('stored-unit');
  const storedUnitCell = `/${storedUnit}`;
  const storedExtra = plant('stored-extra');
  const storedAttributeMarkers = studentData.fields.map((field) => ({
    field: field.fieldName,
    marker: plant(`stored-attr-${field.fieldName.toLowerCase()}`),
  }));
  const storedAttributes = Object.fromEntries(
    storedAttributeMarkers.map(({ field, marker }) => [
      field,
      field === 'Clubs' ? [marker] : marker,
    ]),
  );
  const storedRow = {
    userId: storedId,
    primaryEmail: storedEmailCell,
    fullName: storedName,
    orgUnitPath: storedUnitCell,
    suspended: false,
    archived: false,
    customSchemas: { Student_Data: storedAttributes },
    lastEntitySync: new Date(observedAt),
    writeOutside: false,
    bulkOutside: false,
  };
  const planted = [
    ...fileMarkers,
    ...fileCells,
    storedId,
    storedEmail,
    storedEmailCell,
    storedName,
    storedUnit,
    storedUnitCell,
    storedExtra,
    ...storedAttributeMarkers.flatMap(({ field, marker }) => [
      marker,
      ...(field === 'Clubs' ? [`["${marker}"]`] : []),
    ]),
  ];
  const file = csvOf([columns.map(({ header }) => header), fileCells]);
  const user = freshUser(1, {
    userId: storedId,
    primaryEmail: storedEmailCell,
    fullName: storedName,
    orgUnitPath: storedUnitCell,
    customSchemas: { Student_Data: storedAttributes },
  });
  const setup = await startImport({
    production: true,
    file,
    fileCategories: [studentData],
    mode: 'sync-all-rows',
    users: [user],
  });
  assert.equal((await setup.readSource()).outcome, 'succeeded');
  assert.equal((await sourceEntry(setup)).candidates, 1);
  await setup.split();
  const batchItem = (await setup.batchFile(0)).users[0];
  const fileUserId = markerAt('userId');
  assert.deepEqual(Object.keys(batchItem), [fileUserId]);
  const batchValue = Object.values(batchItem)[0];
  // The candidate keeps every submitted cell of the file row except User ID and Current status.
  // The validation call gets the submitted cells, with the User ID cell also as the item ID.
  const blanked = new Set([columnOf('userId'), columnOf('currentStatus')]);
  assert.deepEqual(
    batchValue.cells,
    fileCells.map((cell, index) => (blanked.has(index) ? '' : cell)),
  );
  const item = { [fileUserId]: { row: batchValue.row, cells: fileCells } };
  const base = {
    jobId: setup.job.jobId,
    executionId: setup.executionId,
    customerId,
    options: setup.options,
    store: setup.store,
    signal: new AbortController().signal,
    result: async () => ({ success: [], failure: [] }),
  };
  const runFault = async (database) => {
    const definition = (await userImportJobTypes({ database }))[0];
    const contextLines = [];
    const call = await caughtQuietly(() =>
      definition.handlers.validateRows.sendRound([item], {
        ...base,
        log: (message) => contextLines.push(String(message)),
      }),
    );
    return { ...call, contextLines };
  };
  const check = (call, label, expected) => {
    assert.ok(call.error, label);
    assertFixedFault(call.error, expected);
    assertNoPlantedValue(
      planted,
      {
        console: call.lines.join('\n'),
        log: call.contextLines.join('\n'),
        error: errorSurface(call.error),
      },
      label,
    );
  };

  // A database fault with another text hides every planted value and keeps the code.
  const userQuery = await runFault({
    async query() {
      throw driverFault(`database text ${markerAt('primaryEmail')}`, {
        detail: fileCells[columnOf('primaryEmail')],
        hint: storedEmailCell,
        where: storedName,
      });
    },
  });
  check(userQuery, 'user query', {
    text: 'The user import read failed.',
    code: '57014',
  });

  // A driver error with the exact local invalid-row text becomes the fixed query fault.
  const userCollisionDriver = driverFault(
    'The user import read answered an invalid row.',
    {
      detail: fileCells[columnOf('checksum')],
      hint: storedEmailCell,
      where: storedName,
    },
  );
  const userCollision = await runFault({
    async query() {
      throw userCollisionDriver;
    },
  });
  assert.notEqual(userCollision.error, userCollisionDriver);
  check(userCollision, 'user query collision', {
    text: 'The user import read failed.',
    code: '57014',
  });

  // A row outside its schema throws the invalid row text without a database code.
  const broken = await runFault({
    async query() {
      return { rows: [{ ...storedRow, unexpected: storedExtra }] };
    },
  });
  check(broken, 'broken row', {
    text: 'The user import read answered an invalid row.',
    code: undefined,
  });

  // A valid user row reaches the units read. A driver fault hides every planted value.
  const unitsQuery = await runFault({
    async query(text) {
      if (text.includes('"writeOutside"')) return { rows: [storedRow] };
      throw driverFault(`database text ${markerAt('orgUnitPath')}`, {
        detail: fileCells[columnOf('orgUnitPath')],
        hint: storedEmailCell,
        where: storedUnitCell,
      });
    },
  });
  check(unitsQuery, 'units query', {
    text: 'The user import could not read the organization units.',
    code: '57014',
  });

  // A driver error with the exact units text also becomes the fixed units fault.
  const unitsCollisionDriver = driverFault(
    'The user import could not read the organization units.',
    {
      detail: fileCells[columnOf('orgUnitPath')],
      hint: storedEmailCell,
      where: storedName,
    },
  );
  const unitsCollision = await runFault({
    async query(text) {
      if (text.includes('"writeOutside"')) return { rows: [storedRow] };
      throw unitsCollisionDriver;
    },
  });
  assert.notEqual(unitsCollision.error, unitsCollisionDriver);
  check(unitsCollision, 'units query collision', {
    text: 'The user import could not read the organization units.',
    code: '57014',
  });

  // A malformed units row has no database code and hides every planted value.
  const brokenUnits = await runFault({
    async query(text) {
      if (text.includes('"writeOutside"')) return { rows: [storedRow] };
      return {
        rows: [{ orgUnitPath: storedUnitCell, unexpected: storedExtra }],
      };
    },
  });
  check(brokenUnits, 'broken units row', {
    text: 'The user import could not read the organization units.',
    code: undefined,
  });
});

test('S5-W2b split a tab-split row leaves every other user unchanged (R26)', async () => {
  const fileCategories = [studentData];
  const first = freshUser(201, {
    fullName: 'Tab Split Person',
    primaryEmail: 'tab.split@example.org',
    orgUnitPath: '/Students',
    customSchemas: { Student_Data: { Room: '004521', Clubs: ['Art'] } },
  });
  const second = freshUser(202, {
    fullName: 'Second Person',
    primaryEmail: 'second.person@example.org',
    orgUnitPath: '/Staff',
    customSchemas: { Student_Data: { Room: 'Room Two', Clubs: ['Chess'] } },
  });
  const exported = await exportFileOf([first, second], fileCategories);
  const [header, ...rows] = recordsOf(exported);
  const saved =
    libreOfficeRecord(header) + rows.map(libreOfficeRecord).join('');
  const split = csvOf(textImport(saved, ',\t'));
  const run = await startImport({
    production: true,
    file: split,
    fileCategories,
    mode: 'sync-all-rows',
    users: [first, second],
  });
  const { validate, outputs, results } = await finishValidation(run);
  assert.equal(outputs.counts.rows, 2);
  assert.equal(outputs.counts.rejected, 1);
  const records = await run.readRecords(READ_SOURCE);
  const rejected = records.find((record) => record.k === 'rejected');
  assert.equal(rejected.row, 2);
  assert.deepEqual(
    rejected.reasons.map(({ code, column, reason }) => [code, column, reason]),
    [
      [
        'value-damaged',
        null,
        'This row has a value outside the columns. Open the CSV file with the comma as its only separator.',
      ],
    ],
  );
  assert.equal(validate.failure.length, 0);
  assert.equal(validate.success.length, 1);
  const kept = Object.values(validate.success[0])[0];
  assert.equal(kept.row, 3);
  assert.equal(kept.userName, 'Second Person');
  assert.equal(kept.primaryEmail, 'second.person@example.org');
  assert.equal(kept.orgUnitPath, '/Staff');
  assert.deepEqual(kept.changes, []);
  const text = JSON.stringify({
    kept,
    success: results.success,
    failure: results.failure,
  });
  assert.equal(text.includes('Tab Split Person'), false);
  assert.equal(text.includes('tab.split@example.org'), false);
  assert.equal(text.includes('004521'), false);
});

test('S5-W2b contracts outputs parse strictly, counts match rows, and administrators equal warnings', async () => {
  const admin = freshUser(301);
  const plain = freshUser(302);
  const fileCategories = [studentData];
  const columns = userEditColumns(fileCategories);
  const exportFile = await exportFileOf([admin, plain], fileCategories);
  const [header, ...rows] = recordsOf(exportFile);
  const withColumn = [...header, 'Notes'];
  const descriptors = [
    {
      row: [...rows[0], 'ignored note'],
      edits: {
        newStatus: 'SUSPENDED',
        attributes: { 'Student_Data.Room': 'Room 301' },
      },
    },
  ];
  // The first row is edited, the second stays unchanged. Rebuild through the real writer.
  const cellsFirst = cellsForUser(columns, admin, {
    newStatus: 'SUSPENDED',
    attributes: { 'Student_Data.Room': 'Room 301' },
  });
  const cellsSecond = cellsForUser(columns, plain, {});
  const checksumIndex = columns.findIndex(({ key }) => key === 'checksum');
  cellsFirst[checksumIndex] = '';
  cellsSecond[checksumIndex] = '';
  const file = csvOf([
    withColumn,
    [...cellsFirst, 'ignored one'],
    [...cellsSecond, 'ignored two'],
  ]);
  const run = await startImport({
    production: true,
    file,
    fileCategories,
    mode: 'sync-all-rows',
    users: [admin, plain],
    state: { googleRoles: new Map([[admin.userId, 'super']]) },
  });
  const { validate, outputs, results, index } = await finishValidation(run);
  for (const item of validate.success)
    userImportValidatedRowSchema.parse(Object.values(item)[0]);
  for (const item of validate.failure)
    userImportRefusedRowSchema.parse(Object.values(item)[0]);
  assert.deepEqual(userImportStepIndexSchema.parse(index), index);
  assert.equal(
    outputs.counts.rows,
    outputs.counts.unchanged +
      outputs.counts.noChangeNeeded +
      outputs.counts.proposed +
      outputs.counts.rejected,
  );
  assert.equal(outputs.summary.googleAdministrators, 1);
  assert.equal(outputs.warnings, 2);
  assert.equal(outputs.summary.googleAdministrators, outputs.warnings - 1);
  const parsed = userImportOutputsSchema.parse(results.outputs);
  assert.deepEqual(parsed, outputs);
  assert.equal(index.batches.length, 1);
  assert.equal(index.batches[0].firstRow, 2);
  assert.ok(descriptors.length > 0);
});

test('S5-W2b attributes each attribute type gives value-invalid and value-damaged', async () => {
  const fieldTypes = [
    [
      'STRING',
      'a'.repeat(501),
      'Value holds 1 to 500 characters.',
      [true, false],
    ],
    ['INT64', 'eight', 'Value holds a whole number.', 'short number'],
    ['DOUBLE', 'eight', 'Value holds a decimal number.', 'short number'],
    ['BOOL', 'TRUE', 'Value holds Yes or No.', 'short number'],
    ['DATE', '2026-02-30', 'Value holds a date as YYYY-MM-DD.', 'short number'],
    ['EMAIL', 'not-an-email', 'Value holds an email address.', 'short number'],
    [
      'PHONE',
      'a'.repeat(501),
      'Value holds 1 to 500 characters.',
      'short number',
    ],
  ];
  for (const [fieldType, invalid, invalidText, storedSample] of fieldTypes) {
    const invalidCategory = category(
      'Types',
      field('Value', fieldType, { displayName: 'Value' }),
    );
    const storedInvalid = freshUser(1, {
      customSchemas: {
        Types: {
          Value:
            fieldType === 'INT64' || fieldType === 'DOUBLE'
              ? 1
              : fieldType === 'BOOL'
                ? true
                : fieldType === 'DATE'
                  ? '2026-01-02'
                  : fieldType === 'EMAIL'
                    ? 'ok@example.org'
                    : 'Ok',
        },
      },
    });
    const invalidRun = await startImport({
      production: true,
      file: await buildUserFile(
        [
          {
            user: storedInvalid,
            edits: { attributes: { 'Types.Value': invalid } },
            candidate: true,
          },
        ],
        [invalidCategory],
      ),
      fileCategories: [invalidCategory],
      mode: 'sync-changes',
      users: [storedInvalid],
    });
    const invalidResult = await finishValidation(invalidRun);
    assert.equal(invalidResult.validate.failure.length, 1, fieldType);
    const reason = Object.values(invalidResult.validate.failure[0])[0]
      .reasons[0];
    assert.equal(reason.code, 'value-invalid', fieldType);
    assert.equal(reason.text, invalidText, fieldType);
    assert.equal(reason.submittedValue, invalid, fieldType);

    // A split list with a blank Checksum refuses each type as value-damaged.
    const damagedCategory = category(
      'Types',
      field('Value', fieldType, { displayName: 'Value', multiValued: true }),
    );
    let first;
    let second;
    if (fieldType === 'INT64' || fieldType === 'DOUBLE')
      [first, second] = [1, 2];
    else if (fieldType === 'BOOL') [first, second] = [true, false];
    else if (fieldType === 'DATE')
      [first, second] = ['2026-01-02', '2026-01-03'];
    else if (fieldType === 'EMAIL')
      [first, second] = ['a@example.org', 'b@example.org'];
    else [first, second] = ['First', 'Second'];
    const storedDamaged = freshUser(2, {
      customSchemas: { Types: { Value: [first, second] } },
    });
    const columns = userEditColumns([damagedCategory]);
    const rowCells = cellsForUser(columns, storedDamaged, {
      attributes: { 'Types.Value': storedCellText(first) },
    });
    rowCells[columns.findIndex(({ key }) => key === 'checksum')] = '';
    const damagedFiles = await exportFileOf([storedDamaged], [damagedCategory]);
    const [header] = recordsOf(damagedFiles);
    const damagedRun = await startImport({
      production: true,
      file: csvOf([header, rowCells]),
      fileCategories: [damagedCategory],
      mode: 'sync-all-rows',
      users: [storedDamaged],
    });
    const damagedResult = await finishValidation(damagedRun);
    assert.equal(damagedResult.validate.failure.length, 1, fieldType);
    const damagedReason = Object.values(
      damagedResult.validate.failure[0],
    )[0].reasons.find(({ code }) => code === 'value-damaged');
    assert.ok(damagedReason, fieldType);
    assert.equal(
      damagedReason.text,
      'The spreadsheet split this row. Open the CSV file itself and save it as CSV UTF-8.',
      fieldType,
    );
    assert.ok(storedSample !== undefined);
  }
});

test('S5-W2b order org-unit-outside uses the unit rejection text and source refusals keep their codes', async () => {
  const outsideUnit = freshUser(1);
  const outsideRun = await startImport({
    production: true,
    file: await buildUserFile(
      [
        {
          user: outsideUnit,
          edits: { orgUnitPath: '/Nowhere' },
          candidate: true,
        },
      ],
      [studentData],
    ),
    fileCategories: [studentData],
    mode: 'sync-changes',
    users: [outsideUnit],
    state: { outsideDestinations: new Set(['/Nowhere']) },
  });
  const outsideResult = await finishValidation(outsideRun);
  assert.equal(outsideResult.validate.failure.length, 1);
  const outsideReason = Object.values(outsideResult.validate.failure[0])[0]
    .reasons[0];
  assert.equal(outsideReason.code, 'org-unit-outside');
  assert.equal(
    outsideReason.text,
    USER_IMPORT_REJECTION_TEXTS['org-unit-outside'],
  );

  const fileCategories = [studentData];
  const columns = userEditColumns(fileCategories);
  const [header] = recordsOf(
    await exportFileOf([freshUser(3)], fileCategories),
  );
  const base = cellsForUser(columns, freshUser(3), {});
  const sourceFile = csvOf([
    header,
    cellsForUser(columns, freshUser(3), { userId: 'bad-id' }),
    base,
    base,
  ]);
  const sourceRun = await startImport({
    production: true,
    file: sourceFile,
    fileCategories,
    mode: 'sync-all-rows',
  });
  await sourceRun.readSource();
  const records = await sourceRun.readRecords(READ_SOURCE);
  const codes = records
    .filter((record) => record.k === 'rejected')
    .map((record) => record.reasons[0].code);
  assert.deepEqual(codes, [
    'user-id-malformed',
    'user-id-duplicate',
    'user-id-duplicate',
  ]);
});

test('S5-W2b state 24 refusals give each cell its column, value, and text', async () => {
  const fileCategories = [studentData];
  const users = [
    freshUser(101),
    freshUser(102),
    freshUser(103, {
      customSchemas: { Student_Data: { Bus: false, Grade: 9 } },
    }),
  ];
  const descriptors = [
    { user: users[0], edits: { newStatus: 'suspended' } },
    { user: users[1], edits: { orgUnitPath: '[clear]' } },
    {
      user: users[2],
      edits: {
        attributes: {
          'Student_Data.Grade': '2.0045E+13',
          'Student_Data.Bus': 'TRUE',
        },
      },
    },
  ];
  const file = await buildUserFile(
    descriptors,
    fileCategories,
    'sync-all-rows',
  );
  const run = await startImport({
    production: true,
    file,
    fileCategories,
    mode: 'sync-all-rows',
    users,
  });
  const { outputs, validate } = await finishValidation(run);
  assert.equal(outputs.counts.rejected, 3);
  const reasons = validate.failure.map(
    (item) => Object.values(item)[0].reasons,
  );
  assert.deepEqual(reasons[0], [
    {
      code: 'status-invalid',
      column: 'New status',
      submittedValue: 'suspended',
      text: 'New status accepts ACTIVE and SUSPENDED. Write the word in upper case.',
    },
  ]);
  assert.deepEqual(reasons[1], [
    {
      code: 'clear-refused',
      column: 'Organization unit',
      submittedValue: '[clear]',
      text: 'Organization unit cannot be cleared. Write a unit path, or leave the cell blank to keep the current unit.',
    },
  ]);
  assert.deepEqual(reasons[2], [
    {
      code: 'value-damaged',
      column: userEditColumns(fileCategories).find(
        ({ key }) => key === 'Student_Data.Grade',
      ).header,
      submittedValue: '2.0045E+13',
      text: 'The spreadsheet shortened this number. Write all its digits.',
    },
    {
      code: 'value-invalid',
      column: userEditColumns(fileCategories).find(
        ({ key }) => key === 'Student_Data.Bus',
      ).header,
      submittedValue: 'TRUE',
      text: 'Bus holds Yes or No.',
    },
  ]);
});

test('S5-B8 registration the worker registers the user import validation and change types', async () => {
  const source = await readFile(
    new URL('./google-connection.ts', import.meta.url),
    'utf8',
  );
  const frame = source.slice(
    source.indexOf('private stepFrame()'),
    source.indexOf('async runJobStep('),
  );
  assert.ok(frame.length > 0, 'The step frame source was located.');
  const deviceAt = frame.indexOf('importJobType({');
  const importAt = frame.indexOf('...userImportJobTypes({');
  assert.ok(
    deviceAt > -1,
    'The device validation type registers in the frame.',
  );
  assert.ok(
    importAt > deviceAt,
    'The user import validation type registers after the device validation type.',
  );
  const call =
    /defineJobTypes\(\s*\.\.\.userImportJobTypes\(\{([\s\S]*?)\}\),\s*\);/.exec(
      frame,
    );
  assert.ok(call, 'The frame registers userImportJobTypes in defineJobTypes.');
  const wiring = call[1];
  assert.match(wiring, /database: this\.importDatabase\(pool\)/);
  assert.match(wiring, /reader: new GoogleUserReader\(\)/);
  assert.match(wiring, /cache:/);
  assert.match(wiring, /cipher:/);
  assert.equal(
    /drive\s*:/.test(wiring),
    false,
    'The validation type passes no Drive client (R23).',
  );
  // The change type takes the same user write dependencies, directly after the account type.
  const writes =
    /defineJobTypes\(\s*\.\.\.userAttributeJobTypes\(userWrites\),\s*\.\.\.userAccountJobTypes\(userWrites\),\s*\.\.\.userImportApplyJobTypes\(userWrites\),\s*\);/.exec(
      frame,
    );
  assert.ok(
    writes,
    'The frame registers userImportApplyJobTypes(userWrites) directly after the account type.',
  );
  const steps = await readFile(
    new URL('./user-import-steps.ts', import.meta.url),
    'utf8',
  );
  assert.equal(steps.includes('userImportApply'), false);
});

test('S5-B7 batchConcurrency three batch calls run one at a time', async () => {
  assert.equal(USER_IMPORT_VALIDATE_CONCURRENCY, 1);
  const run = await startImport({
    production: true,
    file: candidateFile(3),
    fileCategories: [roomCategory()],
    mode: 'sync-all-rows',
    batchSize: 1,
    users: [1, 2, 3].map((number) => freshUser(number)),
  });
  assert.equal((await run.readSource()).outcome, 'succeeded');
  const split = await run.split();
  assert.deepEqual(split.batches, [0, 1, 2]);
  let active = 0;
  let mostActive = 0;
  let entered = 0;
  let holding = true;
  const gates = [];
  run.state.at = async (name) => {
    if (name !== 'user_stale') return;
    entered += 1;
    active += 1;
    mostActive = Math.max(mostActive, active);
    if (holding) await new Promise((resolve) => gates.push(resolve));
    active -= 1;
  };
  const calls = split.batches.map((number) => run.batch('selectStale', number));
  const deadline = Date.now() + 1000;
  while (entered < 1 && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const whileHolding = entered;
  holding = false;
  for (const release of gates) release();
  const answers = await Promise.all(calls);
  assert.equal(whileHolding, 1, 'One batch call runs at a time.');
  assert.equal(mostActive, 1, 'No second batch call enters while one runs.');
  assert.equal(entered, 3, 'Every batch call ran.');
  for (const answer of answers) assert.equal(answer.outcome, 'succeeded');
});

test('csv-bounds: a user validation refuses a record past the record limit', async () => {
  const columns = userEditColumns([studentData]);
  const header = columns.map((column) => column.header);
  const longRow = Array.from(
    { length: CSV_MAX_RECORD_CELLS + 1 },
    () => 'a',
  ).join(',');
  const file = csvOf([header]) + `${longRow}\n`;
  const run = await startImport({
    production: true,
    file,
    fileCategories: [studentData],
    mode: 'sync-all-rows',
  });
  const read = await run.readSource();
  assert.deepEqual(read, {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  const source = await run.stepFile(READ_SOURCE);
  assert.equal(source.success.length, 0);
  assert.equal(source.failure.length, 1);
  const refusal = source.failure[0]['upload.csv'];
  assert.equal(refusal.code, 'record-too-long');
  assert.equal(refusal.text, deviceImportRefusalText('record-too-long'));
  await run.finalize();
  const results = await run.results();
  const outputs = userImportOutputsSchema.parse(results.outputs);
  assert.deepEqual(outputs.refusal, {
    code: 'record-too-long',
    text: deviceImportRefusalText('record-too-long'),
  });
});
