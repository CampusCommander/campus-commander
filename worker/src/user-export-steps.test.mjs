/**
 * The export job type of the user file and the user report (Users S5-W1). The cases run the type
 * through the real step frame, the real join step, and a real file store. PostgreSQL is a double.
 * S5-B5 holds the proof of the statement on PostgreSQL. All users are made up.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { inspect, isDeepStrictEqual } from 'node:util';
import {
  createCsvReader,
  csvRecordText,
  csvTextBytes,
  matchUserEditHeaders,
  USER_REPORT_FIELD_IDS,
  USER_REPORT_FIELD_LABELS,
  userAttributeFieldTypeSchema,
  userEditAttributeAnswer,
  userEditAttributeCell,
  userEditColumns,
  userEditNewStatusAnswer,
  userEditOrgUnitAnswer,
  userEditRowChecksum,
  userEditUnguardCell,
  userEditUserIdAnswer,
} from '@campus/application-contracts';
import {
  batchResultsPath,
  createJobFileStore,
  exportPath,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';
import { JobStepFrame } from './job-steps.ts';
import {
  USER_EXPORT_BATCH_MAX_BYTES,
  USER_EXPORT_BUILD_CONCURRENCY,
  userExportJobTypes,
} from './user-export-steps.ts';
import {
  joinsNextRow,
  libreOfficeRecord,
  ordinaryTexts,
  quotedFormulas,
  refusedTexts,
  runningCells,
  splitFormulas,
} from '../../libs/application-contracts/src/lib/spreadsheet.fixture.mjs';

const customerId = 'C0123456';
const actions = ['users:read', 'users:bulk-actions', 'users:export'];
const skipped = { error: 'skipped', reason: 'permission-changed' };
const maximumBytes = 200_000_000;

let location;
before(async () => {
  location = await mkdtemp(join(tmpdir(), 'cc-user-export-'));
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
const edit = (...categories) => ({ purpose: 'edit', columns: [], categories });

const idOf = (number) => String(10n ** 20n + BigInt(number));
/** One row of `cc.users`, as the `pg` driver gives it. */
const userRow = (number, overrides = {}) => ({
  customer_id: customerId,
  user_id: idOf(number),
  primary_email: 'ana.lee@example.org',
  org_unit_path: '/Students',
  full_name: 'Ana Lee',
  suspended: false,
  archived: false,
  last_login_time: new Date('2026-10-31T19:42:00.000Z'),
  creation_time: new Date('2024-08-02T04:30:00.000Z'),
  two_step_enrolled: true,
  is_admin: false,
  is_delegated_admin: false,
  department: 'Science',
  title: 'Student',
  custom_schemas: {},
  removed_at: null,
  ...overrides,
});

/**
 * `cc.screen_job_batch_scope` for one user (migration 088). `access` holds `all` or the unit paths
 * of each action. Full access admits a removed and an unknown user too.
 */
function isOutside({ users, access }, id, itemActions, path) {
  const user = users.get(id);
  const live = user?.removed_at === null ? user.org_unit_path : undefined;
  return itemActions.some(
    (action) =>
      access[action] !== 'all' &&
      !(access[action]?.includes(path) && access[action].includes(live)),
  );
}

/**
 * The rows that the statement of the step gives. Each clause acts only when the text holds it. A
 * statement without its screen gives a hidden user here, as PostgreSQL does, and a statement without
 * `removed_at` gives a removed one. An outer join on the screen keeps a hidden user too, so it counts
 * as no screen. The select list decides the columns and their names.
 */
function exportRows(state, text, [customer, , ids, itemActions]) {
  const sql = text.replace(/\s+/g, ' ');
  const live = sql.includes(' AND u.removed_at IS NULL');
  const screened =
    /(?<! LEFT| FULL| OUTER) JOIN cc\.screen_job_batch_scope\(\$1,\$2,\(/.test(
      sql,
    ) &&
    sql.includes("'entity','user', 'actions',$4::text[]") &&
    sql.includes(' ON s.item_id=u.user_id AND NOT s.outside');
  const withPath = sql.includes("'path',p.org_unit_path");
  const columns = /^SELECT (.*?) FROM unnest/
    .exec(sql)[1]
    .split(',')
    .map((item) => /^ ?u\.(\w+)(?: AS "(\w+)")?$/.exec(item));
  return ids
    .map((id) => state.users.get(id))
    .filter(
      (user) =>
        user?.customer_id === customer &&
        (!live || user.removed_at === null) &&
        (!screened ||
          !isOutside(
            state,
            user.user_id,
            itemActions,
            withPath ? user.org_unit_path : undefined,
          )),
    )
    .map((user) =>
      Object.fromEntries(
        columns.map(([, column, name = column]) => [name, user[column]]),
      ),
    );
}

/** The job functions that the frame calls for one job, and the reads of the step. */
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
      return { outcome: 'done', status, publication };
    },
  };
  const calls = [];
  const database = {
    calls,
    async query(text, values = []) {
      if (text.startsWith('SET LOCAL')) return { rows: [] };
      if (text.includes('FROM cc.jobs'))
        return { rows: [{ ...job, displayId: 'EXP-001', createdAt: null }] };
      const name = text.includes('JOIN cc.users')
        ? 'export_read'
        : text.includes('cc.user_attribute_categories')
          ? 'category_cache'
          : /cc\.([a-z_]+)\(/.exec(text)[1];
      calls.push({ name, values });
      // A change of the database, or a fault, at the moment of one call.
      await state.at?.(name);
      if (name === 'category_cache')
        return { rows: [{ categories: state.cache }] };
      if (name === 'export_read')
        return { rows: exportRows(state, text, values) };
      if (name === 'screen_job_batch_scope')
        return {
          rows: JSON.parse(values[2]).map(({ id, actions: asked, path }) => ({
            itemId: id,
            currentPath: state.users.get(id)?.org_unit_path ?? null,
            outside: isOutside(state, id, asked, path),
          })),
        };
      return { rows: [{ result: functions[name](values) }] };
    },
    transaction: async (work) => await work(database),
  };
  return database;
}

/**
 * One job of `users`, after its `split`. `state` holds the users, the access of the requester, and
 * the category cache, and a test changes it during the run.
 */
async function startExport({
  users = [],
  options = edit(),
  access = Object.fromEntries(actions.map((action) => [action, 'all'])),
  batchSize = 500,
  maxBytes,
}) {
  const job = {
    jobId: randomUUID(),
    customerId,
    type: 'userExport',
    batchSize,
  };
  const state = {
    users: new Map(users.map((user) => [user.user_id, user])),
    access,
    cache: options.categories,
  };
  const database = jobDatabase(job, state);
  const store = await createJobFileStore({ location });
  const [definition] = userExportJobTypes({ database, maxBytes });
  const frame = new JobStepFrame({
    database,
    store,
    types: new Map([[definition.type, definition]]),
  });
  const ids = users.map((user) => user.user_id);
  await store.writeJson(
    jobConfigPath(job.jobId),
    {
      ...job,
      correlationId: randomUUID(),
      options,
      data: {
        users: ids.map((id) => ({ [id]: {} })),
        recorded: Object.fromEntries(
          users.map((user) => [
            user.user_id,
            { orgUnitPath: user.org_unit_path },
          ]),
        ),
      },
    },
    maximumBytes,
  );
  const call = (step, extra, signal = new AbortController().signal) =>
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
  const { batches } = await call('split', { executionId });
  const path = exportPath(job.jobId, executionId);
  const run = {
    state,
    database,
    store,
    definition,
    context: { jobId: job.jobId, customerId, executionId, options },
    path,
    build: (batch = 0, signal) =>
      call('buildExport', { executionId, batch, attempt: 0 }, signal),
    aggregate: () =>
      call('aggregateDataset', { executionId, batch: 0, attempt: 0 }),
    finalize: (extra) => call('finalize', { executionId, ...extra }),
    stepFile: (step, batch = 0) =>
      store.readJson(
        batchResultsPath(job.jobId, executionId, step, batch),
        maximumBytes,
      ),
    results: () =>
      store.readJson(resultsPath(job.jobId, executionId), maximumBytes),
    async file() {
      const chunks = [];
      for await (const chunk of await store.openRead(path)) chunks.push(chunk);
      return Buffer.concat(chunks).toString('utf8');
    },
    /** Run each step, and give the text of the file. */
    async complete() {
      for (const batch of batches) await run.build(batch);
      await run.aggregate();
      await run.finalize();
      return await run.file();
    },
  };
  return run;
}

/**
 * Several user export jobs on one frame, one definition, and one file store (card S5-B5). The
 * database of each job serves the calls that name its own job ID or execution ID.
 */
async function startSharedExports({
  count,
  usersFor,
  options = edit(),
  batchSize = 500,
}) {
  const byJob = new Map();
  const byExecution = new Map();
  const database = {
    async query(text, values = []) {
      if (text.startsWith('SET LOCAL')) return { rows: [] };
      const member = text.includes('FROM cc.jobs')
        ? byJob.get(String(values[0]))
        : text.startsWith('SELECT cc.begin_job_execution(')
          ? byJob.get(String(values[1]))
          : byExecution.get(String(values[1]));
      if (member === undefined)
        throw new Error('The shared frame asked for a job it does not hold.');
      return await member.query(text, values);
    },
    transaction: async (work) => await work(database),
  };
  const store = await createJobFileStore({ location });
  const [definition] = userExportJobTypes({ database });
  const frame = new JobStepFrame({
    database,
    store,
    types: new Map([[definition.type, definition]]),
  });
  const runs = [];
  for (let index = 0; index < count; index += 1) {
    const users = usersFor(index);
    const job = {
      jobId: randomUUID(),
      customerId,
      type: 'userExport',
      batchSize,
    };
    const state = {
      users: new Map(users.map((user) => [user.user_id, user])),
      access: Object.fromEntries(actions.map((action) => [action, 'all'])),
      cache: options.categories,
    };
    const member = jobDatabase(job, state);
    byJob.set(job.jobId, member);
    const call = (step, extra, signal = new AbortController().signal) =>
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
    await store.writeJson(
      jobConfigPath(job.jobId),
      {
        ...job,
        correlationId: randomUUID(),
        options,
        data: {
          users: users.map((user) => ({ [user.user_id]: {} })),
          recorded: Object.fromEntries(
            users.map((user) => [
              user.user_id,
              { orgUnitPath: user.org_unit_path },
            ]),
          ),
        },
      },
      maximumBytes,
    );
    const { executionId } = await call('begin', {
      kestraExecutionId: randomUUID(),
    });
    byExecution.set(executionId, member);
    const { batches } = await call('split', { executionId });
    const path = exportPath(job.jobId, executionId);
    runs.push({
      job,
      state,
      database: member,
      executionId,
      path,
      batches,
      call,
      build: (batch = 0, signal) =>
        call('buildExport', { executionId, batch, attempt: 0 }, signal),
      aggregate: (signal) =>
        call('aggregateDataset', { executionId, batch: 0, attempt: 0 }, signal),
      finalize: () => call('finalize', { executionId }),
      results: () =>
        store.readJson(resultsPath(job.jobId, executionId), maximumBytes),
      async file() {
        const chunks = [];
        for await (const chunk of await store.openRead(path))
          chunks.push(chunk);
        return Buffer.concat(chunks).toString('utf8');
      },
    });
  }
  return { runs, store, frame, definition };
}

/** One job of `startSharedExports` wrote its own two users and completed (card S5-B5). */
async function assertSharedFile(run, index) {
  const text = await run.file();
  assert.equal(recordsOf(text).length, 3, `Job ${index} holds its two users.`);
  assert.ok(
    text.includes(`job-${index}-a`),
    `Job ${index} holds its first user.`,
  );
  assert.ok(
    text.includes(`job-${index}-b`),
    `Job ${index} holds its second user.`,
  );
  const { outputs, failure } = await run.results();
  assert.ok(
    isDeepStrictEqual(outputs.rows, 2),
    `Job ${index} counts its two rows.`,
  );
  assert.ok(isDeepStrictEqual(failure, []), `Job ${index} has no failure.`);
}

/** The records of a file. The reader drops the byte order mark. */
function recordsOf(text) {
  const reader = createCsvReader();
  return [...reader.push(text), ...reader.end()].map(({ cells }) => cells);
}

/** A cell that a spreadsheet program runs. The guard puts a tab before each such text. */
const runs = (cell) => /^[=+\-@]/.test(cell);

/**
 * Read an edit file as the import does, and give its records without the header. Nobody edited the
 * file, so no row asks for a change.
 */
async function assertUnchanged(text, categories, users) {
  const [headers, ...records] = recordsOf(text);
  const columns = userEditColumns(categories);
  const { ok, match, reason } = matchUserEditHeaders(headers, columns);
  assert.equal(ok, true, reason);
  assert.deepEqual(match.warnings, []);
  assert.equal(records.length, users.length);
  assert.equal([headers, ...records].flat().some(runs), false, 'A cell runs.');
  const kinds = new Map(columns.map(({ key, kind }) => [key, kind]));
  for (const [row, record] of records.entries()) {
    const cellOf = ({ key, index }) => [
      key,
      userEditUnguardCell(record[index], kinds.get(key)),
    ];
    const cells = Object.fromEntries(match.columns.map(cellOf));
    const attributes = match.attributes.map(cellOf);
    const user = users[row];
    const answers = [
      userEditNewStatusAnswer(cells.newStatus),
      userEditOrgUnitAnswer(cells.orgUnitPath, user.org_unit_path),
      ...match.attributes.map(({ attribute }, index) =>
        userEditAttributeAnswer(
          attributes[index][1],
          attribute,
          user.custom_schemas,
          false,
        ),
      ),
    ];
    assert.deepEqual(userEditUserIdAnswer(cells.userId), {
      answer: 'user',
      userId: user.user_id,
    });
    const changed = answers.findIndex(({ answer }) => answer !== 'keep');
    assert.equal(changed, -1, `Row ${row + 1} asks for a change.`);
    assert.equal(
      await userEditRowChecksum({ ...cells, attributes }),
      cells.checksum,
      `Row ${row + 1} has another checksum.`,
    );
  }
  return records;
}

test('the type holds two steps, the entity, and the three actions', async () => {
  const definitions = userExportJobTypes({ database: {} });
  assert.equal(definitions.length, 1);
  const [definition] = definitions;
  assert.equal(definition.type, 'userExport');
  assert.equal(definition.dataKey, 'users');
  assert.deepEqual(definition.steps, ['buildExport']);
  assert.equal(definition.resultStep, 'buildExport');
  assert.deepEqual(definition.after, ['aggregateDataset']);
  assert.deepEqual(Object.keys(definition.handlers), [
    'buildExport',
    'aggregateDataset',
  ]);
  assert.deepEqual(definition.itemActions({ [idOf(1)]: {} }, edit()), {
    entity: 'user',
    actions,
  });
  assert.equal('entityIndex' in definition, false);
});

test('two batches give one file with a byte order mark, one header row, and each user in order', async () => {
  const users = [3, 1, 2].map((number) =>
    userRow(number, {
      full_name: `User ${'abc'[number - 1]}`,
      custom_schemas: { Data: { Room: 'North' } },
    }),
  );
  const options = edit(category('Data', field('Room')));
  const run = await startExport({ users, options, batchSize: 2 });
  assert.deepEqual(await run.build(0), {
    outcome: 'succeeded',
    successCount: 2,
    failureCount: 0,
  });
  assert.deepEqual(await run.build(1), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  await run.aggregate();
  assert.deepEqual(await run.finalize(), {
    status: 'completed',
    successCount: 3,
    failureCount: 0,
  });
  const text = await run.file();
  assert.equal(text.startsWith('\ufeffUser ID,Name,Primary email,'), true);
  assert.equal(text.split('\ufeff').length, 2);
  const [headers, ...rows] = recordsOf(text);
  assert.deepEqual(headers, [
    'User ID',
    'Name',
    'Primary email',
    'Current status',
    'New status',
    'Organization unit',
    'Room [Data.Room]',
    'Checksum',
  ]);
  assert.deepEqual(
    rows.map((cells) => cells.slice(0, 7)),
    [
      [3, 'User c'],
      [1, 'User a'],
      [2, 'User b'],
    ].map(([number, name]) => [
      `ID-${idOf(number)}`,
      name,
      'ana.lee@example.org',
      'ACTIVE',
      '',
      '/Students',
      'North',
    ]),
  );
  await assertUnchanged(text, options.categories, users);
  // One statement reads each batch.
  assert.equal(
    run.database.calls.filter(({ name }) => name === 'export_read').length,
    2,
  );
  const facts = { rows: 3, columns: 8, sizeBytes: csvTextBytes(text) };
  assert.deepEqual((await run.stepFile('aggregateDataset')).success, [
    { 'export.csv': facts },
  ]);
  const { outputs, success, failure } = await run.results();
  assert.deepEqual(outputs, { exportPath: run.path, ...facts, sheetUrl: null });
  assert.deepEqual(failure, []);
  // The result names each user, and it holds no cell.
  assert.deepEqual(
    success,
    users.map((user) => ({ [user.user_id]: {} })),
  );
});

/** One attribute for each cell form: the field, the stored value, and the cell of the file. */
const cellForms = [
  [field('Text'), 'Blue', 'Blue'],
  [field('Zeros'), '004521', '\t004521'],
  [field('Long_ID'), idOf(7), `\t${idOf(7)}`],
  [field('Formula'), '=1+1', '\t=1+1'],
  [field('Word'), 'TRUE', '\tTRUE'],
  [field('Token'), '[clear]', '[read only]'],
  [field('Whole', 'INT64'), 8, '8'],
  [field('Twelve', 'INT64'), 123456789012, '\t123456789012'],
  [field('Decimal', 'DOUBLE'), 3.5, '3.5'],
  [field('Yes', 'BOOL'), true, 'Yes'],
  [field('No', 'BOOL'), false, 'No'],
  [field('Day', 'DATE'), '2026-12-24', '\t2026-12-24'],
  [field('Email', 'EMAIL'), 'ana.lee@example.org', 'ana.lee@example.org'],
  [field('Phone', 'PHONE'), '+1 555 0100', '\t+1 555 0100'],
  [
    field('List', 'STRING', { multiValued: true }),
    ['Robotics', 'Band', 'Chess'].map((value) => ({ value, type: 'work' })),
    'Robotics\nBand\nChess',
  ],
  [
    field('Broken_List', 'STRING', { multiValued: true }),
    [{ value: 'one\ntwo' }],
    '[read only]',
  ],
  [
    field('Long_List', 'STRING', { multiValued: true }),
    Array.from({ length: 50 }, () => ({ value: 'v'.repeat(500) })),
    '[read only]',
  ],
  [field('Wrong_Type', 'INT64'), 'eight', '[read only]'],
  [field('Digit', 'STRING', { displayName: 'Grade 9' }), 'Green', 'Green'],
  [field('Label', 'STRING', { displayName: '=Label' }), 'Red', 'Red'],
];

test('the edit file holds each cell form, with its guard and without a value', async () => {
  const forms = category('Forms', ...cellForms.map(([form]) => form));
  const hostile = category('__proto__', field('constructor'));
  const options = edit(forms, hostile);
  // JSON keeps an own `__proto__`, as the driver does for a jsonb column.
  const values = JSON.stringify(
    Object.fromEntries(cellForms.map(([form, v]) => [form.fieldName, v])),
  );
  const users = [
    userRow(1, {
      full_name: `Ana\nID-${idOf(2)}`,
      custom_schemas: JSON.parse(
        `{"Forms":${values},"__proto__":{"constructor":"own"}}`,
      ),
    }),
    userRow(2, { full_name: null, org_unit_path: '/Students/Grade 9' }),
  ];
  const text = await (await startExport({ users, options })).complete();
  const [headers, full, empty] = recordsOf(text);
  assert.deepEqual(
    [...new Set(cellForms.map(([form]) => form.fieldType))].sort(),
    [...userAttributeFieldTypeSchema.options].sort(),
  );
  // Each header stands as the template writes it, without a guard. A label that starts a formula stays
  // out, and a label with a digit stays.
  assert.deepEqual(
    headers,
    userEditColumns(options.categories).map(({ header }) => header),
  );
  assert.deepEqual(headers.slice(-4, -1), [
    'Grade 9 [Forms.Digit]',
    '[Forms.Label]',
    'constructor [__proto__.constructor]',
  ]);
  // The second line of the name can name another user after a split.
  assert.deepEqual(full.slice(0, 6), [
    `ID-${idOf(1)}`,
    '[read only]',
    'ana.lee@example.org',
    'ACTIVE',
    '',
    '/Students',
  ]);
  assert.deepEqual(full.slice(6, -1), [
    ...cellForms.map(([, , cell]) => cell),
    'own',
  ]);
  assert.deepEqual(empty.slice(1, -1), [
    '',
    'ana.lee@example.org',
    'ACTIVE',
    '',
    '\t/Students/Grade 9',
    ...cellForms.map(() => ''),
    '',
  ]);
  await assertUnchanged(text, options.categories, users);
});

/** Five attributes `A` to `E` with one text each. */
const lineNames = ['A', 'B', 'C', 'D', 'E'];
const lineCategories = [category('S', ...lineNames.map((name) => field(name)))];
/**
 * The line of the user in one export with one user: its size in units and in bytes, its cells, and its
 * attribute cells. `values` are the five texts. An edit file is read back too, and it asks for no change.
 */
async function exportedLine(purpose, values, overrides = {}) {
  const users = [
    userRow(1, {
      // The unit path holds a digit, so its guard and its quotes count.
      org_unit_path: '/Students/Grade 9',
      custom_schemas: {
        S: Object.fromEntries(
          lineNames.map((name, index) => [name, values[index]]),
        ),
      },
      ...overrides,
    }),
  ];
  const options =
    purpose === 'edit'
      ? edit(...lineCategories)
      : {
          purpose,
          columns: [
            ...['primaryEmail', 'fullName', 'orgUnitPath'],
            ...['department', 'title'],
            ...lineNames.map((name) => `attr:S.${name}`),
          ],
          categories: lineCategories,
        };
  const text = await (await startExport({ users, options })).complete();
  if (purpose === 'edit') await assertUnchanged(text, lineCategories, users);
  const line = text.split('\r\n')[1];
  const cells = recordsOf(text)[1];
  return {
    units: line.length,
    bytes: csvTextBytes(line),
    cells,
    attributes: purpose === 'edit' ? cells.slice(6, 11) : cells.slice(5),
  };
}

for (const [purpose, name, letter, last] of [
  // `ж` has one unit and two bytes, and `学` has one unit and three bytes.
  ['edit', 'the edit file', 'ж', 'ж'],
  ['report', 'a report', 'x', '学'],
])
  test(`a line of 32,758 units stays whole in ${name}, and one unit more takes its longest attribute alone`, async () => {
    /** Five values. The second one is the longest, and the last one has `rest` letters. */
    const values = (rest) => [
      ...[8_200, 8_201, 8_200].map((size) => letter.repeat(size)),
      // A quote counts twice, and the guard and the quotes around the cell count too.
      'Lee, "Ana"; 2',
      last.repeat(rest),
    ];
    // A stored empty text leaves as `[read only]`, so the first measurement has one letter.
    const rest = 32_759 - (await exportedLine(purpose, values(1))).units;
    const whole = await exportedLine(purpose, values(rest));
    assert.equal(whole.units, 32_758);
    assert.ok(whole.bytes > whole.units + 15_000, 'The bytes differ.');
    const [a, b, c, , e] = values(rest);
    assert.deepEqual(whole.attributes, [a, b, c, '\tLee, "Ana"; 2', e]);
    const cut = await exportedLine(purpose, values(rest + 1));
    assert.deepEqual(cut.attributes, [
      ...[a, '[read only]', c, '\tLee, "Ana"; 2', `${e}${last}`],
    ]);
  });

/** The cells of one raw record. The import reader refuses a cell of 16,384 characters or more. */
function rawCells(record) {
  const cells = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < record.length; index += 1) {
    const sign = record[index];
    if (quoted && sign === '"' && record[index + 1] === '"') {
      cell += '"';
      index += 1;
    } else if (sign === '"') quoted = !quoted;
    else if (!quoted && sign === ',') {
      cells.push(cell);
      cell = '';
    } else cell += sign;
  }
  return [...cells, cell];
}

/**
 * The line of the one user and the payload at the cut. The byte pass takes a multi-line cell, and
 * its line ends disappear, so the lines around it join. Without the unit check behind the byte pass,
 * the joined line passes 32,758 units and the payload stands at unit 32,759. Every value stays
 * inside the documented limits: at most 50 values of 500 code points in a list, and 100 attributes.
 */
async function assertLongCellJoinedWithinLimits(
  purpose,
  categories,
  info,
  column,
  columns,
) {
  const payload = 'x=A2&A3;z';
  const users = [userRow(4, { custom_schemas: { S: info } })];
  const text = await (
    await startExport({
      users,
      options: { purpose, columns, categories },
    })
  ).complete();
  const body = text.replace(/^\ufeff/, '');
  const records = body.split('\r\n');
  const record = records[1];
  assert.equal(rawCells(record)[column], '[read only]');
  for (const line of body.split(/\r\n|\r|\n/)) {
    assert.ok(line.length <= 32_758, `A line has ${line.length} units.`);
    assert.ok(
      csvTextBytes(line) <= 65_534,
      `A line has ${csvTextBytes(line)} bytes.`,
    );
  }
  assert.notEqual(
    record.slice(32_759, 32_759 + payload.length),
    payload,
    'The payload still stands at the cut.',
  );
  return { text, users };
}

test('a joined line of the edit file after the byte pass keeps both line limits', async () => {
  const wide = '\u5b66';
  const cjkNames = Array.from(
    { length: 44 },
    (_, index) => `C${String(index).padStart(2, '0')}`,
  );
  const asciiNames = Array.from(
    { length: 50 },
    (_, index) => `A${String(index).padStart(2, '0')}`,
  );
  const categories = [
    category(
      'S',
      ...cjkNames.map((name) => field(name)),
      field('Notes', 'STRING', { multiValued: true }),
      ...asciiNames.map((name) => field(name)),
    ),
  ];
  // Notes has 20 lines. Without the second unit check its 20 lines join into one line of 38,402
  // units, and the payload starts at unit 32,759.
  const info = {
    ...Object.fromEntries(cjkNames.map((name) => [name, wide.repeat(500)])),
    Notes: Array.from({ length: 20 }, () => wide.repeat(500)),
    ...Object.fromEntries(
      asciiNames.map((name, index) => [
        name,
        index === 38
          ? `${'k'.repeat(394)}x=A2&A3;z${'k'.repeat(97)}`
          : 'k'.repeat(500),
      ]),
    ),
  };
  const { text, users } = await assertLongCellJoinedWithinLimits(
    'edit',
    categories,
    info,
    50,
    [],
  );
  await assertUnchanged(text, categories, users);
});

test('a joined line of a report after the byte pass keeps both line limits', async () => {
  const wide = '\u5b66';
  const categories = [
    category(
      'S',
      field('Clubs', 'STRING', { multiValued: true }),
      field('Notes', 'STRING', { multiValued: true }),
      field('Skills', 'STRING', { multiValued: true }),
    ),
  ];
  // One line feed in the first value gives Notes two lines. Without the second unit check its two
  // lines join into one line of 33,184 units, and the payload starts at unit 32,759.
  const info = {
    Clubs: Array.from({ length: 50 }, () => 'n'.repeat(500)),
    Notes: [
      `a\n${wide.repeat(498)}`,
      ...Array.from({ length: 39 }, () => wide.repeat(500)),
    ],
    Skills: [
      ...Array.from({ length: 15 }, () => 'm'.repeat(500)),
      `${'m'.repeat(76)}x=A2&A3;z${'m'.repeat(415)}`,
    ],
  };
  await assertLongCellJoinedWithinLimits('report', categories, info, 4, [
    'fullName',
    'primaryEmail',
    'orgUnitPath',
    'attr:S.Clubs',
    'attr:S.Notes',
    'attr:S.Skills',
  ]);
});

test('a line of 65,534 bytes stays whole, and one byte more takes its longest attribute alone', async () => {
  // Each letter has three bytes and one unit, so the line reaches this limit long before the units.
  const values = (rest) => [
    ...[5_400, 5_401, 5_400, 5_000].map((size) => '学'.repeat(size)),
    'x'.repeat(rest),
  ];
  for (const purpose of ['edit', 'report']) {
    const rest = 65_535 - (await exportedLine(purpose, values(1))).bytes;
    const whole = await exportedLine(purpose, values(rest));
    assert.equal(whole.bytes, 65_534);
    assert.ok(whole.units < 32_758);
    assert.deepEqual(whole.attributes, values(rest));
    const cut = await exportedLine(purpose, values(rest + 1));
    assert.deepEqual(
      cut.attributes,
      values(rest + 1).toSpliced(1, 1, '[read only]'),
    );
  }
});

test('the first cell of a report counts whole, because Excel reads over its line ends', async () => {
  const report = async (columns, name, size) => {
    const users = [
      userRow(1, {
        full_name: name,
        custom_schemas: { S: { A: 'x'.repeat(size), B: 'short' } },
      }),
    ];
    const options = {
      purpose: 'report',
      columns: [...columns, 'attr:S.A', 'attr:S.B'],
      categories: lineCategories,
    };
    const text = await (await startExport({ users, options })).complete();
    return text.split('\r\n')[1];
  };
  const name = Array(1_000).fill('Ana').join('\n');
  const space = 32_758 - `"${name}",,short`.length;
  assert.equal(
    await report(['fullName'], name, space),
    `"${name}",${'x'.repeat(space)},short`,
  );
  assert.equal(
    await report(['fullName'], name, space + 1),
    `"${name}",[read only],short`,
  );
  // The line ends of each other cell end a line.
  assert.equal(
    await report(['status', 'fullName'], name, space + 1),
    `Active,"${name}",${'x'.repeat(space + 1)},short`,
  );
});

test('a report without a long attribute gives its longest other cell, and the edit file none', async () => {
  // Each of these signs counts twice in the file, and a unit path starts with `/`.
  const long = '"'.repeat(4_096);
  const person = {
    primary_email: `${'a'.repeat(64)}@${'b'.repeat(63)}.example.org`,
    full_name: long,
    org_unit_path: `/${long.slice(1)}`,
    department: long,
    title: `${long.slice(1)}x`,
  };
  const short = ['Room', 'x', 'x', 'x', 'x'.repeat(20)];
  const report = await exportedLine('report', short, person);
  // The attribute leaves first, and it is not enough. Then the first one of the longest cells leaves.
  assert.deepEqual(report.cells, [
    ...[person.primary_email, '[read only]', person.org_unit_path],
    ...[long, person.title, 'Room', 'x', 'x', 'x', '[read only]'],
  ]);
  assert.ok(report.units <= 32_758, `The line has ${report.units} units.`);
  const file = await exportedLine('edit', short, person);
  assert.deepEqual(file.cells.slice(1, 6), [
    ...[long, person.primary_email, 'ACTIVE', '', person.org_unit_path],
  ]);
  assert.deepEqual(file.attributes, short);
});

test('the header line of both files stays within the limit, and the import still reads each key', async () => {
  // Each label has 200 signs, and each quote counts twice in the file.
  const long = category(
    'S',
    ...Array.from({ length: 100 }, (_, index) =>
      field(`F${index}`, 'STRING', {
        displayName: `${100 + index}${'"'.repeat(197)}`,
      }),
    ),
  );
  const users = [userRow(1, { custom_schemas: { S: { F0: 'Blue' } } })];
  for (const options of [
    edit(long),
    {
      purpose: 'report',
      columns: long.fields.map(({ fieldName }) => `attr:S.${fieldName}`),
      categories: [long],
    },
  ]) {
    const text = await (await startExport({ users, options })).complete();
    const units = text.indexOf('\r\n') - '\ufeff'.length;
    assert.ok(units <= 32_758, `The header line has ${units} units.`);
    const [headers] = recordsOf(text);
    const keys = headers.filter((header) => header.startsWith('[S.')).length;
    assert.ok(keys > 0 && keys < 100, `${keys} labels leave.`);
    if (options.purpose === 'edit') await assertUnchanged(text, [long], users);
  }
});

/** A seeded source of numbers from 0 to 1, so a failed run repeats. */
function randomFrom(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}
/** Texts that a program converts, splits, drops, or runs, and texts that the reader treats alone. */
const hostileParts = [
  ...['=2:2', '@SUM(A1)', '+1+1', '-1', '=HYPERLINK("x")', '#N/A', '|', ';'],
  ...['\t', '\0', '\r', '\n', '\r\n', ' ', '  ', ',', '"', '""', "'", '\ufeff'],
  ...[`ID-${idOf(5)}`, `\nID-${idOf(5)}`, '\n=2:2', '\u2028ID-1', '\uff29D-1'],
  ...['[read only]', '[clear]', ' [CLEAR] ', '__proto__', 'constructor'],
  ...['004521', '1E+05', '2.0045E+13', '12/24/2026', 'MAR1', 'TRUE', 'false'],
  ...['\u{1F600}', '\u5b66', 'Caf\u00e9', 'Cafe\u0301', '\uf100', '\ufffe'],
  // These parts complete a formula only when a split joins them.
  ...[';+', '\n+', ';+5', '\n+5,5', '&CONCAT(A:A);', '&HYPERLINK(A:A)'],
  ...['North', 'x'.repeat(500)],
];
/** Texts near the limit of one cell. A row with several of them passes the limit of one line. */
const longParts = [
  'x'.repeat(16_384),
  '\u5b66'.repeat(9_000),
  '"'.repeat(8_000),
];

test('10,000 random users with hostile values read as unchanged', async () => {
  const random = randomFrom(20_261_225);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const text = () =>
    Array.from({ length: Math.floor(random() * 4) }, () =>
      pick(hostileParts),
    ).join('');
  const scalars = [
    ...[text, text, text, text],
    () => Math.floor((random() - 0.5) * 10 ** Math.floor(random() * 16)),
    () => (random() - 0.5) * 10 ** Math.floor(random() * 20),
    () => random() < 0.5,
    () => pick(['2026-12-24', '2026-02-30', 'true', '8', '-0', '1e3']),
    () => pick([null, {}, [], { type: 'work' }, [[text()]]]),
  ];
  const fields = userAttributeFieldTypeSchema.options.flatMap((type) => [
    field(`One_${type}`, type, { displayName: text() || type }),
    field(`Many_${type}`, type, { multiValued: true }),
  ]);
  const categories = [
    category('Data', ...fields),
    category('__proto__', field('constructor'), field('toString')),
  ];
  const valueOf = () =>
    random() < 0.4
      ? Array.from({ length: Math.floor(random() * 5) }, () =>
          random() < 0.5 ? pick(scalars)() : { value: pick(scalars)() },
        )
      : pick(scalars)();
  const valuesOf = (list, value) =>
    `{${list
      .filter(() => random() < 0.6)
      .map(({ fieldName }) => `"${fieldName}":${JSON.stringify(value())}`)
      .join(',')}}`;
  const users = Array.from({ length: 10_000 }, (_, number) => {
    const value = random() < 0.02 ? () => pick(longParts) : valueOf;
    return userRow(number, {
      full_name: random() < 0.1 ? null : text(),
      primary_email: `${pick(['ana', '-2+3', '+1', "o'neil", '0012'])}@example.org`,
      org_unit_path: `/${text()}`,
      suspended: random() < 0.3,
      archived: random() < 0.3,
      custom_schemas: JSON.parse(
        `{"Data":${valuesOf(fields, value)},"__proto__":${valuesOf(categories[1].fields, value)}}`,
      ),
    });
  });
  const run = await startExport({ users, options: edit(...categories) });
  const file = await run.complete();
  const records = await assertUnchanged(file, categories, users);
  // No split runs a formula, in this file and in a report with each column. No line passes a limit.
  const report = await startExport({
    users,
    options: {
      purpose: 'report',
      columns: [
        ...USER_REPORT_FIELD_IDS,
        ...fields.map(({ fieldName }) => `attr:Data.${fieldName}`),
      ],
      categories,
    },
  });
  for (const text of [file, await report.complete()]) {
    const running = runningCells(text.slice(1));
    assert.equal(running.length, 0, running[0]);
    // At `;`, no row takes the next one, so the limit of a line holds for each cell of Excel.
    const joined = recordsOf(text).find((row) =>
      joinsNextRow(csvRecordText(row)),
    );
    assert.equal(joined, undefined);
    const lines = text.split(/[\r\n]/);
    const longest = (sizeOf) =>
      lines.reduce((most, line) => Math.max(most, sizeOf(line)), 0);
    const units = longest((line) => line.length);
    assert.ok(units <= 32_758, `A line has ${units} units.`);
    const bytes = longest(csvTextBytes);
    assert.ok(bytes <= 65_534, `A line has ${bytes} bytes.`);
  }
  // The line limit replaced cells that their attribute can hold, so the run reached that limit.
  const columns = userEditColumns(categories);
  const limited = records.filter((record, row) =>
    columns.some(
      ({ attribute }, index) =>
        attribute !== null &&
        record[index] === '[read only]' &&
        userEditAttributeCell(users[row].custom_schemas, attribute) !==
          '[read only]',
    ),
  );
  assert.ok(limited.length > 50, `The limit met ${limited.length} rows.`);
});

/** The columns of states 07 and 08. */
const stateColumns = [
  ...['fullName', 'primaryEmail', 'orgUnitPath', 'status', 'lastLoginTime'],
  ...['twoStep', 'attr:Student_Data.Grade', 'attr:Student_Data.Homeroom'],
];
const studentData = category(
  'Student_Data',
  field('Grade', 'INT64', { displayName: 'Grade level' }),
  field('Homeroom'),
  ...Array.from({ length: 10 }, (_, index) => field(`More_${index}`)),
);
const bus = category(
  'Bus',
  field('Room', 'STRING', { displayName: 'Homeroom' }),
  field('Route'),
);

test('14 attributes give 21 columns for editing, and a report gives the eight columns of the grid', async () => {
  const users = [
    userRow(1, {
      suspended: true,
      archived: true,
      custom_schemas: { Student_Data: { Grade: 8, Homeroom: 'B 12' } },
    }),
  ];
  const categories = [studentData, bus];
  const file = await startExport({ users, options: edit(...categories) });
  const [editHeaders, editCells] = recordsOf(await file.complete());
  assert.equal(editHeaders.length, 21);
  assert.equal(editCells[3], 'ARCHIVED');
  assert.equal((await file.results()).outputs.columns, 21);
  const run = await startExport({
    users,
    options: { purpose: 'report', columns: stateColumns, categories },
  });
  const text = await run.complete();
  const [headers, cells] = recordsOf(text);
  assert.deepEqual(headers, [
    'Name',
    'Primary\u00a0email',
    'Organization\u00a0unit',
    'Status',
    'Last\u00a0sign-in',
    '2-step\u00a0verification',
    'Grade\u00a0level',
    'Homeroom\u00a0·\u00a0Student_Data',
  ]);
  assert.deepEqual(cells, [
    'Ana Lee',
    'ana.lee@example.org',
    '/Students',
    'Archived',
    '\t2026-10-31T19:42:00.000Z',
    'Enrolled',
    '8',
    '\tB 12',
  ]);
  assert.equal((await run.results()).outputs.columns, 8);
  // A report is no import file.
  const match = matchUserEditHeaders(headers, userEditColumns(categories));
  assert.equal(match.ok, false);
});

test('the header line of the grid columns holds no tab, also when each row holds one', async () => {
  // LibreOffice splits a file at each sign that stands equally often in every line. Each user has a
  // sign-in time with a guard tab, so a tab in the header line splits each row at that guard.
  const run = await startExport({
    users: [1, 2, 3].map((number) => userRow(number)),
    options: {
      purpose: 'report',
      columns: stateColumns.slice(0, 6),
      categories: [],
    },
  });
  const [header, ...rows] = (await run.complete()).split('\r\n').slice(0, -1);
  assert.equal(
    header,
    '\ufeffName,Primary\u00a0email,Organization\u00a0unit,Status,Last\u00a0sign-in,2-step\u00a0verification',
  );
  assert.deepEqual(
    rows.map((row) => row.split('\t').length - 1),
    [1, 1, 1],
  );
});

test('no header line of a report holds a plain space, also when each row holds one', async () => {
  // Each name of this report holds one space. With one plain space in the header line, LibreOffice
  // splits each name into two cells.
  const users = [1, 2, 3].map((number) => userRow(number));
  const two = await startExport({
    users,
    options: {
      purpose: 'report',
      columns: ['fullName', 'primaryEmail'],
      categories: [],
    },
  });
  const [header, ...rows] = (await two.complete()).split('\r\n').slice(0, -1);
  assert.equal(header, '\ufeffName,Primary\u00a0email');
  assert.deepEqual(
    rows.map((row) => row.split(' ').length - 1),
    [1, 1, 1],
  );
  // The widest report: each static column, a label with more spaces, and a repeated name.
  const guardian = { displayName: 'Parent or guardian' };
  const categories = [
    category(
      'Family',
      field('Contact', 'STRING', guardian),
      field('Phone', 'STRING', { displayName: ' Home  phone ' }),
    ),
    category('Bus', field('Contact', 'STRING', guardian)),
  ];
  const wide = await startExport({
    users,
    options: {
      purpose: 'report',
      columns: [
        ...USER_REPORT_FIELD_IDS,
        ...['attr:Family.Contact', 'attr:Family.Phone', 'attr:Bus.Contact'],
      ],
      categories,
    },
  });
  const [line] = (await wide.complete()).split('\r\n');
  assert.equal(line.includes(' '), false, line);
  // A person still reads the labels of the grid.
  assert.deepEqual(line.slice(1).replaceAll('\u00a0', ' ').split(','), [
    ...USER_REPORT_FIELD_IDS.map((id) => USER_REPORT_FIELD_LABELS[id]),
    'Parent or guardian · Family',
    ' Home  phone ',
    'Parent or guardian · Bus',
  ]);
});

test('no program cuts a cell or a line of a report', async () => {
  const names = ['One', 'Two', 'Three'];
  let columns = ['fullName', ...names.map((name) => `attr:Info.${name}`)];
  const report = async (...lists) => {
    const info = Object.fromEntries(
      lists.map((list, index) => [
        names[index],
        list.map((value) => ({ value })),
      ]),
    );
    const run = await startExport({
      users: [userRow(1, { custom_schemas: { Info: info } })],
      options: {
        purpose: 'report',
        columns,
        categories: [
          category(
            'Info',
            ...names.map((name) =>
              field(name, 'STRING', { multiValued: true }),
            ),
          ),
        ],
      },
    });
    return (await run.complete()).split('[read only]').length - 1;
  };
  /** A text of `size` units with many short lines, so the limit of a line does not meet it. */
  const lines = (size) => `${'x'.repeat(999)}\n`.repeat(33).slice(0, size - 1);
  // Excel ends the row behind 32,758 units and reads the rest of the cell as new cells.
  assert.equal(await report([`${lines(32_758)}x`]), 0);
  assert.equal(await report([`${lines(32_759)}x`]), 1);
  // LibreOffice cuts a line at 65,534 bytes. Each list here is within the cell limit.
  const list = Array(21).fill('学'.repeat(500));
  assert.equal(await report(list, list, list), 1);
  // The guard counts, and an emoji has two units.
  assert.equal(await report([`=${lines(32_756)}x`]), 0);
  assert.equal(await report([`=${lines(32_757)}x`]), 1);
  const faces = `${'\u{1f600}'.repeat(250)}\n${'\u{1f600}'.repeat(100)}`;
  assert.equal(await report(Array(50).fill(faces)), 1);
  // The limit holds in a report with one column too.
  columns = ['attr:Info.One'];
  assert.equal(await report(['x'.repeat(32_759)]), 1);
});

test('a report with one column holds no formula behind a comma', async () => {
  const report = async (columns, label, ...names) => {
    const run = await startExport({
      users: names.map((name, index) => userRow(index, { full_name: name })),
      options: {
        purpose: 'report',
        columns,
        categories: [
          category('Info', field('Room', 'STRING', { displayName: label })),
        ],
      },
    });
    return recordsOf(await run.complete());
  };
  const planted = 'Lee,=HYPERLINK(A2&A3)';
  // The formula can stand behind each comma.
  const later = ['Lee,x,=A2', 'Lee,=A2,x'];
  assert.deepEqual(
    await report(['fullName'], 'Room', planted, 'Lee, Ana', 'Lee', ...later),
    [
      ['Name'],
      ['[read only]'],
      ['Lee, Ana'],
      ['Lee'],
      ['[read only]'],
      ['[read only]'],
    ],
  );
  assert.deepEqual(
    (await report(['attr:Info.Room'], 'Room,=A2', 'Ana Lee'))[0],
    ['[Info.Room]'],
  );
  // With two columns each line holds a comma, so LibreOffice keeps the quotes.
  assert.deepEqual(
    await report(['fullName', 'attr:Info.Room'], 'Room,=A2', planted),
    [
      ['Name', 'Room,=A2'],
      [`\t${planted}`, ''],
    ],
  );
});

const info = category('Info', field('Room'), field('Note'));
/** The options of both files with these two attributes. */
const bothFiles = {
  'edit file': edit(info),
  report: {
    purpose: 'report',
    columns: ['fullName', 'primaryEmail', 'attr:Info.Room', 'attr:Info.Note'],
    categories: [info],
  },
};
/** The cells of one column of a file without their guard tab. The header can hold a key too. */
const columnOf = ([headers, ...records], label) => {
  const at = headers.findIndex((header) => header.startsWith(label));
  return records.map((cells) => cells[at].replace(/^\t/, ''));
};

for (const [name, first, next, cell = '[read only]'] of [
  ...splitFormulas,
  ...quotedFormulas.map((row) => [...row, row[1]]),
])
  for (const [title, options] of Object.entries(bothFiles))
    test(`Excel runs no formula ${name} in the ${title} of users`, async () => {
      const users = [
        ...[1, 2, 3].map((number) => userRow(number)),
        userRow(4, {
          full_name: first,
          custom_schemas: { Info: { Room: first, Note: next } },
        }),
      ];
      const text = await (await startExport({ users, options })).complete();
      assert.deepEqual(runningCells(text.slice(1)), []);
      const records = recordsOf(text);
      // Other cells stand between the name and the note, and the room stands beside the note.
      for (const [label, other] of [
        ['Name', 'Ana Lee'],
        ['Room', ''],
      ])
        assert.deepEqual(columnOf(records, label), [other, other, other, cell]);
      // The cell with one line stays, because the quotes around it hold.
      assert.equal(columnOf(records, 'Note')[3], next);
      // The same cells without the rule run the formula, so this test can fail.
      const older = ['x', `\t${first}`, next, 'x'];
      assert.ok(runningCells(libreOfficeRecord(older)).length);
    });

test('ordinary user values with a semicolon, a comma, or two lines stay in both files', async () => {
  const users = [...ordinaryTexts, ...refusedTexts].map((value, number) =>
    userRow(number, {
      full_name: value,
      custom_schemas: { Info: { Room: value } },
    }),
  );
  for (const [title, options] of Object.entries(bothFiles)) {
    const run = await startExport({ users, options });
    const text = await run.complete();
    for (const label of ['Name', 'Room'])
      assert.deepEqual(columnOf(recordsOf(text), label), [
        ...ordinaryTexts,
        ...refusedTexts.map(() => '[read only]'),
      ]);
    // Nobody edited the file, so it asks for no change. A token never becomes a value.
    if (title === 'edit file') await assertUnchanged(text, [info], users);
  }
});

test('a report guards each cell with the kind of its column, and an unsafe label leaves as its key', async () => {
  const labels = [
    '=1+1',
    'Tab\there',
    `Line\nID-${idOf(2)}`,
    'Room 12',
    'Homeroom',
    'Parent/Guardian',
    'a;b',
  ];
  const types = ['INT64', 'DOUBLE'];
  const reported = category(
    'Data',
    ...labels.map((displayName, index) =>
      field(`F${index}`, types[index], { displayName }),
    ),
  );
  const users = [
    userRow(1, {
      full_name: '=HYPERLINK("https://example.org")',
      org_unit_path: `/Students\nID-${idOf(2)}`,
      last_login_time: null,
      creation_time: null,
      department: '@SUM(A1)',
      title: null,
      custom_schemas: {
        Data: { F0: 42, F1: 123456789012, F2: '42', F3: '-1+1' },
      },
    }),
  ];
  const run = await startExport({
    users,
    options: {
      purpose: 'report',
      columns: [
        ...['fullName', 'orgUnitPath', 'lastLoginTime', 'creationTime'],
        ...['department', 'title', 'adminRole'],
        ...labels.map((_, index) => `attr:Data.F${index}`),
      ],
      categories: [reported, bus],
    },
  });
  const [headers, cells] = recordsOf(await run.complete());
  assert.deepEqual(headers.slice(7), [
    '[Data.F0]',
    '[Data.F1]',
    '[Data.F2]',
    'Room\u00a012',
    'Homeroom\u00a0·\u00a0Data',
    '[Data.F5]',
    '[Data.F6]',
  ]);
  assert.deepEqual(cells, [
    '\t=HYPERLINK("https://example.org")',
    '[read only]',
    'Never',
    '',
    '\t@SUM(A1)',
    '',
    'Not an admin',
    // A short number stays a number. The same digits of a text take the guard.
    '42',
    '\t123456789012',
    '\t42',
    '\t-1+1',
    ...['', '', ''],
  ]);
});

const inStudents = () =>
  Object.fromEntries(actions.map((action) => [action, ['/Students']]));

test('a user that moves, disappears, or leaves the cache after the first screen gives one equal entry', async () => {
  const users = [1, 2, 3, 4].map((number) =>
    userRow(number, { full_name: `Name-of-${number}` }),
  );
  const run = await startExport({ users, access: inStudents() });
  const [hidden, unknown, removed, live] = users.map((user) => user.user_id);
  run.state.at = (name) => {
    if (name !== 'export_read') return;
    run.state.users.get(hidden).org_unit_path = '/Staff';
    run.state.users.delete(unknown);
    run.state.users.get(removed).removed_at = new Date();
  };
  assert.deepEqual(await run.build(), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 3,
  });
  const entries = [hidden, unknown, removed].map((id) => ({ [id]: skipped }));
  const step = await run.stepFile('buildExport');
  assert.deepEqual(step.failure, entries);
  await run.aggregate();
  await run.finalize();
  const { status, success, failure, outputs } = await run.results();
  assert.equal(status, 'completed-with-errors');
  assert.deepEqual(success, [{ [live]: {} }]);
  assert.deepEqual(failure, entries);
  assert.equal(outputs.rows, 1);
  const [, ...rows] = recordsOf(await run.file());
  assert.deepEqual(
    rows.map((cells) => cells.slice(0, 2)),
    [[`ID-${live}`, '\tName-of-4']],
  );
  assert.doesNotMatch(JSON.stringify(step), /Name-of-[123]/);
  // The job counts one success, three failures, and three skipped users among them.
  const { values } = run.database.calls.findLast(
    ({ name }) => name === 'finalize_job_execution',
  );
  assert.deepEqual(values.slice(2), [
    'completed-with-errors',
    1,
    3,
    'permission-changed',
    3,
    0,
    0,
    0,
  ]);
});

test('a requester with access to every unit exports no removed user', async () => {
  const run = await startExport({
    users: [userRow(1), userRow(2, { removed_at: new Date() })],
  });
  const [, ...rows] = recordsOf(await run.complete());
  assert.deepEqual(
    rows.map(([id]) => id),
    [`ID-${idOf(1)}`],
  );
  assert.deepEqual((await run.results()).failure, [{ [idOf(2)]: skipped }]);
});

for (const action of actions)
  test(`a user leaves the batch when the requester loses ${action} alone`, async () => {
    const run = await startExport({
      users: [userRow(1)],
      access: inStudents(),
    });
    run.state.at = (name) => {
      if (name === 'export_read') run.state.access[action] = ['/Staff'];
    };
    await run.build();
    assert.deepEqual(await run.stepFile('buildExport'), {
      success: [],
      failure: [{ [idOf(1)]: skipped }],
    });
  });

test('a job that leaves out each user keeps its file with the header row alone', async () => {
  const run = await startExport({ users: [userRow(1)], access: inStudents() });
  run.state.at = (name) => {
    if (name === 'export_read')
      run.state.users.get(idOf(1)).org_unit_path = '/Staff';
  };
  const text = await run.complete();
  assert.equal(recordsOf(text).length, 1);
  assert.deepEqual((await run.results()).outputs, {
    exportPath: run.path,
    rows: 0,
    columns: 7,
    sizeBytes: csvTextBytes(text),
    sheetUrl: null,
  });
});

test('a category that changes between two batches changes no header and no column', async () => {
  const frozen = [category('Data', field('Room'), field('Route'))];
  const users = [1, 2].map((number) =>
    userRow(number, {
      custom_schemas: { Data: { Room: 'North', Route: 'Red', Later: 'x' } },
    }),
  );
  const columns = ['attr:Data.Route', 'fullName', 'attr:Data.Room'];
  for (const [options, headers, cells] of [
    [
      edit(...frozen),
      ['Room [Data.Room]', 'Route [Data.Route]'],
      ['North', 'Red'],
    ],
    [
      { purpose: 'report', columns, categories: frozen },
      ['Route', 'Name', 'Room'],
      ['Red', 'Ana Lee', 'North'],
    ],
  ]) {
    const run = await startExport({ users, options, batchSize: 1 });
    await run.build(0);
    run.state.cache = [
      category('Data', field('Later'), field('Room', 'INT64')),
    ];
    await run.build(1);
    await run.aggregate();
    const records = recordsOf(await run.file());
    const shown = records.map((record) =>
      options.purpose === 'edit' ? record.slice(6, -1) : record,
    );
    assert.deepEqual(shown, [headers, cells, cells]);
    assert.equal(
      run.database.calls.some(({ name }) => name === 'category_cache'),
      false,
    );
  }
});

test('the step refuses options with an unknown key, a wrong column, or no attribute', async () => {
  const categories = [bus];
  for (const options of [
    { ...edit(bus), format: 'csv' },
    { ...edit(bus), columns: ['fullName'] },
    { purpose: 'report', columns: [], categories },
    { purpose: 'report', columns: ['title', 'title'], categories },
    { purpose: 'report', columns: ['attr:Bus.Homeroom'], categories },
  ]) {
    const run = await startExport({ users: [userRow(1)], options });
    for (const step of [run.build, run.aggregate])
      await assert.rejects(step(), { code: 'job-step-unavailable' });
    assert.equal(await run.store.exists(run.path), false);
    await assert.rejects(
      run.definition.handlers.buildExport.sendRound([], run.context),
      { message: 'The options of the user export are invalid.' },
    );
  }
});

test('an empty job writes the header row alone', async () => {
  const run = await startExport({ options: edit(bus) });
  // The frame needs a first batch to finish a single step, so the step runs alone, as on Devices.
  const { success } = await run.definition.handlers.aggregateDataset.run(
    run.context,
    { store: run.store, batches: () => 0 },
  );
  const text = await run.file();
  assert.equal(
    text,
    `\ufeff${userEditColumns([bus])
      .map(({ header }) => header)
      .join(',')}\r\n`,
  );
  assert.deepEqual(success, [
    { 'export.csv': { rows: 0, columns: 9, sizeBytes: csvTextBytes(text) } },
  ]);
});

test('a header or a row above the file limit ends with export-too-large and leaves no file', async () => {
  // The header has 94 bytes with the byte order mark.
  for (const maxBytes of [64, 100]) {
    const run = await startExport({ users: [userRow(1)], maxBytes });
    await run.build();
    await run.aggregate();
    assert.deepEqual(await run.stepFile('aggregateDataset'), {
      success: [],
      failure: [{ aggregateDataset: { error: 'export-too-large' } }],
    });
    await run.finalize();
    const { status, failureCode, ...results } = await run.results();
    assert.equal(status, 'failed');
    assert.equal(failureCode, 'export-too-large');
    assert.equal('outputs' in results, false);
    assert.equal(await run.store.exists(run.path), false);
  }
});

test('a repeated join keeps the bytes of the first file', async () => {
  const run = await startExport({ users: [userRow(1)] });
  await run.build();
  // The file stands, and the volume refuses the answer of the step.
  const { writeJson } = run.store;
  run.store.writeJson = async () => {
    throw Object.assign(new Error('The job volume is full.'), {
      code: 'ENOSPC',
    });
  };
  await assert.rejects(run.aggregate(), { code: 'job-step-unavailable' });
  const first = await run.file();
  run.store.writeJson = writeJson;
  assert.deepEqual(await run.aggregate(), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.equal(await run.file(), first);
  await run.finalize();
  assert.equal((await run.results()).outputs.sizeBytes, csvTextBytes(first));
});

test('a database fault throws, and the repeated call completes the batch', async () => {
  const run = await startExport({ users: [userRow(1)] });
  run.state.at = (name) => {
    if (name === 'export_read')
      throw Object.assign(new Error('terminated'), { code: '57P01' });
  };
  await assert.rejects(run.build(), {
    statusCode: 503,
    code: 'job-step-unavailable',
  });
  // PostgreSQL refuses the call itself, so a repeat gives the same answer.
  run.state.at = (name) => {
    if (name === 'export_read')
      throw Object.assign(new Error('refused'), { code: '22023' });
  };
  await assert.rejects(run.build(), {
    statusCode: 409,
    code: 'job-state-refused',
  });
  run.state.at = undefined;
  const [, row] = recordsOf(await run.complete());
  assert.equal(row[0], `ID-${idOf(1)}`);
});

/** One value in each field and in each attribute type of a user. */
const planted = {
  full_name: 'Planted Name',
  primary_email: 'planted.email@example.org',
  org_unit_path: '/Planted-Unit',
  department: 'Planted Department',
  title: 'Planted Title',
  last_login_time: new Date('1999-03-04T05:06:07.000Z'),
  creation_time: new Date('1998-02-03T04:05:06.000Z'),
};
const plantedValues = {
  STRING: 'Planted String',
  INT64: 739184650213,
  DOUBLE: 40718.529,
  BOOL: 'Planted Bool',
  DATE: '1987-06-05',
  EMAIL: 'planted.attribute@example.org',
  PHONE: '+1 555 0147',
};
const plantedTexts = [
  /planted/i,
  /1999-03-04|1998-02-03|1987-06-05/,
  /739184650213|40718\.529|555 0147/,
];

test('finalize-memory: no hook of an ended user export receives a cell', async () => {
  for (const failed of [undefined, true]) {
    const run = await startExport({
      users: [1, 2].map((number) => userRow(number, planted)),
      batchSize: 1,
    });
    const received = [];
    const see =
      (hook) =>
      (...values) => {
        received.push(inspect(values, { depth: null }));
        return hook(...values);
      };
    Object.assign(run.definition, {
      outputs: see(run.definition.outputs),
      stepIndex: see(() => ({})),
      status: see(() => 'completed'),
      resultItem: see((item) => item),
      finished: see(async () => undefined),
      followUps: see(() => []),
    });
    for (const batch of [0, 1]) await run.build(batch);
    await run.aggregate();
    await run.finalize({ failed });
    assert.match(JSON.stringify(await run.stepFile('buildExport')), /planted/i);
    // The errors branch writes no index, and it asks for no status and no follow-up job.
    assert.equal(received.length, failed ? 4 : 7);
    for (const text of [...received, JSON.stringify(await run.results())]) {
      assert.match(text, new RegExp(`${idOf(1)}|${idOf(2)}|completed`));
      assert.doesNotMatch(text, /planted|cells/i);
    }
  }
});

test('no log line, no error, no answer, and no results.json holds a value of a user', async (context) => {
  const lines = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'])
    context.mock.method(console, method, (...parts) =>
      lines.push(inspect(parts, { depth: null })),
    );
  const options = edit(
    category(
      'Data',
      ...Object.keys(plantedValues).map((type) => field(type, type)),
    ),
  );
  const user = (overrides) =>
    userRow(1, {
      ...planted,
      custom_schemas: { Data: plantedValues },
      ...overrides,
    });
  /** The answer of a call, or its error. */
  const settled = async (call) => await call().catch((error) => error);
  /** The text of an answer, or of an error with each cause and each own property. */
  const shown = (value) => inspect(value, { depth: null, showHidden: true });
  const cases = [
    { name: 'a whole run' },
    { name: 'a report', columns: ['fullName', 'attr:Data.STRING'] },
    { name: 'a broken row', user: user({ title: { text: 'Planted Title' } }) },
    { name: 'a broken time', user: user({ last_login_time: 'Planted Time' }) },
    {
      name: 'a database fault',
      fault: Object.assign(new Error('value "Planted Name" is too long'), {
        code: '22001',
        detail: 'Failing row contains (Planted Name).',
        where: 'planted.email@example.org',
        parameters: ['Planted Name'],
        cause: new Error('Planted Name'),
      }),
    },
    { name: 'a file above the limit', maxBytes: 100 },
    { name: 'an aborted signal', signal: AbortSignal.abort() },
  ];
  for (const { name, columns, fault, maxBytes, signal, ...entry } of cases) {
    const run = await startExport({
      users: [entry.user ?? user()],
      options: columns ? { ...options, purpose: 'report', columns } : options,
      maxBytes,
    });
    run.state.at = (called) => {
      if (called === 'export_read' && fault) throw fault;
    };
    const { buildExport } = run.definition.handlers;
    const direct = await settled(async () => {
      const { success } = await buildExport.sendRound(
        [{ [idOf(1)]: {} }],
        run.context,
      );
      return success.length;
    });
    // An error holds its fixed text alone: no parser message, no cause, and no detail of the driver.
    assert.deepEqual(
      direct,
      entry.user
        ? new Error('The user export read answered an invalid row.')
        : fault
          ? Object.assign(new Error('The user export read failed.'), {
              code: fault.code,
            })
          : 1,
      name,
    );
    const texts = [
      shown(direct),
      shown(await settled(() => run.build(0, signal))),
      shown(await settled(run.aggregate)),
      shown(await settled(run.finalize)),
      lines.splice(0).join('\n'),
    ];
    // The result file names each user by ID. No other text does.
    const failed = entry.user !== undefined || fault !== undefined;
    for (const text of texts) assert.equal(text.includes(idOf(1)), false, name);
    texts.push(failed ? '' : JSON.stringify(await run.results()));
    for (const text of texts)
      for (const value of plantedTexts) assert.doesNotMatch(text, value, name);
    assert.equal(texts[4].includes('job-step step=buildExport'), true, name);
  }
});

/**
 * Users of one report batch whose `JSON.stringify(cells)` bytes add to exactly `target`. Each
 * user holds one attribute cell: all but the last of 'é' letters (two UTF-8 bytes, one UTF-16
 * unit), the last of 'a' letters, so the batch takes either parity. Every row stays below the
 * line limits of 32,758 units and 65,534 bytes.
 */
function batchOfBytes(target, first = 1) {
  for (let count = 700; count <= 1200; count += 1) {
    const rest = target - 4 * count;
    const last = rest % 2 === 0 ? 2 : 1;
    const units = (rest - last) / 2;
    if (units < 1 || units > (count - 1) * 32_758) continue;
    const each = Math.floor(units / (count - 1));
    const extra = units - each * (count - 1);
    if (each < 1 || each + 1 > 32_758) continue;
    return Array.from({ length: count }, (_, index) =>
      userRow(first + index, {
        custom_schemas: {
          Big: {
            Text:
              index === count - 1
                ? 'a'.repeat(last)
                : 'é'.repeat(each + (index < extra ? 1 : 0)),
          },
        },
      }),
    );
  }
  throw new Error(`No batch of users holds exactly ${target} bytes.`);
}

const bigReport = () => ({
  purpose: 'report',
  columns: ['attr:Big.Text'],
  categories: [category('Big', field('Text'))],
});

test('S5-B5 batch limit a batch one byte below the limit passes and one byte above it stops', async () => {
  assert.equal(USER_EXPORT_BATCH_MAX_BYTES, 33_554_432);
  const options = bigReport();
  // One byte below: every user is kept, and the bytes of the cells add to exactly the limit less 1.
  const below = batchOfBytes(USER_EXPORT_BATCH_MAX_BYTES - 1);
  const run = await startExport({ users: below, options, batchSize: 1000 });
  assert.ok(
    isDeepStrictEqual(await run.build(), {
      outcome: 'succeeded',
      successCount: below.length,
      failureCount: 0,
    }),
    'The batch below the limit keeps every user.',
  );
  const kept = await run.stepFile('buildExport');
  const bytes = kept.success.reduce(
    (total, item) =>
      total + Buffer.byteLength(JSON.stringify(Object.values(item)[0].cells)),
    0,
  );
  assert.equal(bytes, USER_EXPORT_BATCH_MAX_BYTES - 1);
  const text = await run.complete();
  // The report cells hold 32,758 units, above the import reader, so the file is counted, not read.
  assert.equal(text.trimEnd().split('\n').length, below.length + 1);
  const { outputs } = await run.results();
  assert.equal(outputs.rows, below.length);
  assert.equal(outputs.sizeBytes, csvTextBytes(text));
  assert.ok(
    outputs.sizeBytes > 33_000_000,
    'The file holds every cell of the batch.',
  );
  // One byte above: the step stops, drops every cell, and marks every asked user.
  const above = batchOfBytes(USER_EXPORT_BATCH_MAX_BYTES + 1);
  const over = await startExport({ users: above, options, batchSize: 1000 });
  const answer = await over.build();
  const failed = {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: above.length,
  };
  assert.ok(
    isDeepStrictEqual(answer, failed),
    'The batch above the limit keeps no user.',
  );
  assert.equal(answer.successCount, 0);
  assert.equal(answer.failureCount, above.length);
  const stopped = await over.stepFile('buildExport');
  assert.equal(stopped.success.length, 0);
  const marked = above.map((user) => ({
    [user.user_id]: { error: 'export-too-large' },
  }));
  assert.ok(
    isDeepStrictEqual(stopped.failure, marked),
    'Every asked user carries export-too-large.',
  );
  assert.equal(JSON.stringify(stopped).includes('é'), false);
  await over.aggregate();
  assert.ok(
    isDeepStrictEqual(await over.stepFile('aggregateDataset'), {
      success: [],
      failure: [{ aggregateDataset: { error: 'export-too-large' } }],
    }),
    'The join step answers export-too-large.',
  );
  await over.finalize();
  const results = await over.results();
  assert.equal(results.status, 'failed');
  assert.equal(results.failureCode, 'export-too-large');
  assert.equal('outputs' in results, false);
  assert.equal(await over.store.exists(over.path), false);
});

test('S5-B5 batch limit overlapping builds hold one batch at a time', async () => {
  assert.equal(USER_EXPORT_BUILD_CONCURRENCY, 1);
  const options = bigReport();
  const users = Array.from({ length: 6 }, (_, index) =>
    userRow(1 + index, {
      custom_schemas: { Big: { Text: `small-${index}` } },
    }),
  );
  const run = await startExport({ users, options, batchSize: 2 });
  const { buildExport } = run.definition.handlers;
  const groups = [
    [1, 2],
    [3, 4],
    [5, 6],
  ].map((numbers) => numbers.map((number) => ({ [idOf(number)]: {} })));
  // The first batch waits in its read. The other two batches wait for a slot before their read.
  const started = [];
  const gates = [];
  let holding = true;
  run.state.at = async (name) => {
    if (name !== 'export_read') return;
    started.push(name);
    if (holding) await new Promise((resolve) => gates.push(resolve));
  };
  const builds = groups.map((group) =>
    buildExport.sendRound(group, run.context),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started.length, 1, 'One batch reads at a time.');
  holding = false;
  for (const release of gates) release();
  const answers = await Promise.all(builds);
  for (const answer of answers)
    assert.equal(answer.success.length, 2, 'Every batch completes.');
  assert.equal(started.length, 3, 'Every batch read.');

  // A batch whose read fails gives its slot back, so the next batch still reads.
  let failedOnce = false;
  run.state.at = async (name) => {
    if (name === 'export_read' && !failedOnce) {
      failedOnce = true;
      throw new Error('planted read fault');
    }
  };
  const [first, second] = await Promise.allSettled([
    buildExport.sendRound(groups[0], run.context),
    buildExport.sendRound(groups[1], run.context),
  ]);
  assert.equal(first.status, 'rejected');
  assert.ok(
    second.status === 'fulfilled' && second.value.success.length === 2,
    'The next batch reads after the fault releases the slot.',
  );
});

test('S5-B5 batch limit the frame holds one build call at a time through its writes', async () => {
  const options = bigReport();
  const users = Array.from({ length: 4 }, (_, index) =>
    userRow(1 + index, {
      custom_schemas: { Big: { Text: `small-${index}` } },
    }),
  );
  const run = await startExport({ users, options, batchSize: 2 });
  const reads = [];
  run.state.at = async (name) => {
    if (name === 'export_read') reads.push(name);
  };
  const original = run.store.writeJson.bind(run.store);
  let release;
  let held = false;
  let writing = 0;
  let mostWriting = 0;
  run.store.writeJson = async (...args) => {
    writing += 1;
    mostWriting = Math.max(mostWriting, writing);
    if (!held) {
      held = true;
      await new Promise((resolve) => (release = resolve));
    }
    try {
      return await original(...args);
    } finally {
      writing -= 1;
    }
  };
  const builds = [run.build(0), run.build(1)];
  while (release === undefined)
    await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads.length, 1, 'The second batch call waits before its read.');
  assert.equal(mostWriting, 1, 'One batch call writes at a time.');
  release();
  run.store.writeJson = original;
  const answers = await Promise.all(builds);
  assert.equal(answers[0].successCount, 2);
  assert.equal(answers[1].successCount, 2);
  assert.equal(reads.length, 2);
});

test('S5-B5 batch limit the join step refuses a good batch beside a large one and leaves no file', async () => {
  const options = bigReport();
  const size = batchOfBytes(USER_EXPORT_BATCH_MAX_BYTES + 1, 1).length;
  const good = Array.from({ length: size }, (_, index) =>
    userRow(1 + index, {
      custom_schemas: { Big: { Text: `small-${index}` } },
    }),
  );
  const large = batchOfBytes(USER_EXPORT_BATCH_MAX_BYTES + 1, size + 1);
  const run = await startExport({
    users: [...good, ...large],
    options,
    batchSize: size,
  });
  assert.ok(
    isDeepStrictEqual(await run.build(0), {
      outcome: 'succeeded',
      successCount: size,
      failureCount: 0,
    }),
    'The good batch keeps every user.',
  );
  const stopped = await run.build(1);
  assert.equal(stopped.successCount, 0);
  assert.equal(stopped.failureCount, large.length);
  // The join step writes no file and ends the whole export, so the good batch reaches no file.
  assert.ok(
    isDeepStrictEqual(await run.aggregate(), {
      outcome: 'succeeded',
      successCount: 0,
      failureCount: 1,
    }),
    'The join step takes its failure answer.',
  );
  assert.ok(
    isDeepStrictEqual(await run.stepFile('aggregateDataset'), {
      success: [],
      failure: [{ aggregateDataset: { error: 'export-too-large' } }],
    }),
    'The join step answers export-too-large.',
  );
  const repeat = await run.aggregate();
  assert.ok(
    isDeepStrictEqual(repeat, {
      outcome: 'succeeded',
      successCount: 0,
      failureCount: 1,
    }),
    'A repeated join keeps the same answer.',
  );
  await run.finalize();
  const results = await run.results();
  assert.equal(results.status, 'failed');
  assert.equal(results.failureCode, 'export-too-large');
  assert.equal('outputs' in results, false);
  assert.equal(await run.store.exists(run.path), false);
  assert.equal(JSON.stringify(results).includes('é'), false);
  await run.finalize();
  const repeatResults = await run.results();
  assert.ok(
    isDeepStrictEqual(
      [repeatResults.status, repeatResults.failureCode],
      ['failed', 'export-too-large'],
    ),
    'A repeated finalize keeps the same ending.',
  );
  assert.equal(await run.store.exists(run.path), false);
});

const sharedUsers = (index) => [
  userRow(1, { custom_schemas: { Big: { Text: `job-${index}-a` } } }),
  userRow(2, { custom_schemas: { Big: { Text: `job-${index}-b` } } }),
];

test('S5-B5 batch limit a join holds the frame slot against another join and a build', async (t) => {
  const options = bigReport();
  const { runs, store } = await startSharedExports({
    count: 3,
    usersFor: sharedUsers,
    options,
    batchSize: 2,
  });
  const [first, second, third] = runs;
  await first.build(0);
  await second.build(0);
  // Hold the first join in its read of the build batch file, so it holds the frame slot.
  const originalReadJson = store.readJson.bind(store);
  const target = batchResultsPath(
    first.job.jobId,
    first.executionId,
    'buildExport',
    0,
  );
  let entered;
  const holding = new Promise((resolve) => (entered = resolve));
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let gated = false;
  let secondConfigRead;
  let thirdConfigRead;
  const secondReady = new Promise((resolve) => (secondConfigRead = resolve));
  const thirdReady = new Promise((resolve) => (thirdConfigRead = resolve));
  store.readJson = async (...args) => {
    if (args[0] === target && !gated) {
      gated = true;
      entered();
      await gate;
    }
    const value = await originalReadJson(...args);
    if (args[0] === jobConfigPath(second.job.jobId)) secondConfigRead();
    if (args[0] === jobConfigPath(third.job.jobId)) thirdConfigRead();
    return value;
  };
  t.after(() => {
    release();
    store.readJson = originalReadJson;
  });
  const firstJoin = first.aggregate();
  await holding;
  const secondBefore = second.database.calls.length;
  const thirdBefore = third.database.calls.length;
  const secondJoin = second.aggregate();
  const thirdBuild = third.build(0);
  await Promise.all([secondReady, thirdReady]);
  // Both calls read their execution and stopped before any claim or read of a user.
  await new Promise((resolve) => setImmediate(resolve));
  const namesAfter = (run, before) =>
    run.database.calls.slice(before).map(({ name }) => name);
  assert.ok(
    isDeepStrictEqual(namesAfter(second, secondBefore), ['read_job_execution']),
    'The next join waits before its claim.',
  );
  assert.ok(
    isDeepStrictEqual(namesAfter(third, thirdBefore), ['read_job_execution']),
    'The build waits before its claim.',
  );
  release();
  await Promise.all([firstJoin, secondJoin, thirdBuild]);
  await third.aggregate();
  await Promise.all(runs.map((run) => run.finalize()));
  for (const [index, run] of runs.entries()) await assertSharedFile(run, index);
});

test('S5-B5 batch limit a build holds the frame slot against a join', async (t) => {
  const options = bigReport();
  const { runs, store } = await startSharedExports({
    count: 2,
    usersFor: sharedUsers,
    options,
    batchSize: 2,
  });
  const [first, second] = runs;
  await second.build(0);
  // Hold the first build in its read of the users, so it holds the frame slot.
  let entered;
  const holding = new Promise((resolve) => (entered = resolve));
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  first.state.at = async (name) => {
    if (name !== 'export_read') return;
    entered();
    await gate;
  };
  let configReady;
  const configRead = new Promise((resolve) => (configReady = resolve));
  const originalReadJson = store.readJson.bind(store);
  store.readJson = async (...args) => {
    const value = await originalReadJson(...args);
    if (args[0] === jobConfigPath(second.job.jobId)) configReady();
    return value;
  };
  t.after(() => {
    release();
    store.readJson = originalReadJson;
  });
  const build = first.build(0);
  await holding;
  const before = second.database.calls.length;
  const join = second.aggregate();
  await configRead;
  // The join read its execution and stopped before its claim or its batch file read.
  await new Promise((resolve) => setImmediate(resolve));
  const names = second.database.calls.slice(before).map(({ name }) => name);
  assert.ok(
    isDeepStrictEqual(names, ['read_job_execution']),
    'The join waits before its claim while the build holds the slot.',
  );
  release();
  await Promise.all([build, join]);
  await first.aggregate();
  await Promise.all(runs.map((run) => run.finalize()));
  for (const [index, run] of runs.entries()) await assertSharedFile(run, index);
});
