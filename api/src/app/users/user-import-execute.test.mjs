import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  USER_IMPORT_CONFIRM_PHRASE,
  USER_IMPORT_EXECUTE_LIMITS,
  USER_IMPORT_NOT_RUN_TEXTS,
  userImportNotRunFileSchema,
  userImportJobUsersSchema,
} from '@campus/application-contracts';
import {
  batchResultsPath,
  importNotRunPath,
  importUsersPath,
  jobConfigPath,
  resultsPath,
  stepIndexPath,
} from '@campus/job-files';
import { readFileSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import {
  DefiniteOrchestrationUnavailable,
  JobStart,
} from '../jobs/job-start.ts';
import { JOB_WORKFLOWS } from '../jobs/job-workflows.ts';
import { OrchestrationStartError } from '../orchestration/orchestration-start-error.ts';
import { UserImportExecute } from './user-import-execute.ts';
import { readUserImportUsers } from '../jobs/user-write-job-reads.ts';

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('.ts') || !url.includes('/api/src/'))
      return nextLoad(url, context);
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
    });
    return { format: 'module', shortCircuit: true, source: code };
  },
});

const { DatabaseService } = await import('../database/database.service.ts');

const HOUR = 3_600_000;
const NOW = Date.UTC(2024, 0, 1, 12, 0, 0);
const CUSTOMER = 'C01userimport';
const ACTOR = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const VALIDATION_JOB = '33333333-3333-4333-8333-333333333333';
const EXECUTION = '44444444-4444-4444-8444-444444444444';
const PLAN = '55555555-5555-4555-8555-555555555555';
const CORRELATION = '66666666-6666-4666-8666-666666666666';

class MemoryStore {
  files = new Map();
  writes = [];
  reads = [];
  hook = null;

  async write(path, source, maxBytes) {
    if (this.hook) this.hook(path);
    this.writes.push(path);
    const chunks = [];
    if (source instanceof Uint8Array) chunks.push(Buffer.from(source));
    else for await (const chunk of source) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    if (body.byteLength > maxBytes)
      throw Object.assign(new Error('The job file is too large.'), {
        code: 'JOB_FILE_TOO_LARGE',
      });
    this.files.set(path, body);
    return { path, sizeBytes: body.byteLength };
  }

  async writeJson(path, value, maxBytes) {
    return await this.write(
      path,
      Buffer.from(`${JSON.stringify(value)}\n`, 'utf8'),
      maxBytes,
    );
  }

  async readJson(path, maxBytes) {
    if (this.hook) this.hook(path);
    this.reads.push(path);
    const body = this.files.get(path);
    if (body === undefined)
      throw Object.assign(new Error('The job file does not exist.'), {
        code: 'JOB_FILE_NOT_FOUND',
      });
    if (body.byteLength > maxBytes)
      throw Object.assign(new Error('The job file is too large.'), {
        code: 'JOB_FILE_TOO_LARGE',
      });
    return JSON.parse(body.toString('utf8'));
  }

  async exists(path) {
    return this.files.has(path);
  }

  async openRead(path) {
    const body = this.files.get(path);
    if (body === undefined)
      throw Object.assign(new Error('The job file does not exist.'), {
        code: 'JOB_FILE_NOT_FOUND',
      });
    const chunks = [body];
    return {
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk;
      },
    };
  }

  putJson(path, value) {
    this.files.set(path, Buffer.from(`${JSON.stringify(value)}\n`, 'utf8'));
  }

  text(path) {
    return this.files.get(path)?.toString('utf8');
  }
}

function category(schemaName, etag, fields) {
  return {
    schemaId: `schema-${schemaName}`,
    schemaName,
    displayName: `Category ${schemaName}`,
    etag,
    fields: fields.map((field) => ({
      fieldId: `field-${field.fieldName}`,
      fieldName: field.fieldName,
      displayName: field.displayName ?? `Field ${field.fieldName}`,
      fieldType: field.fieldType ?? 'STRING',
      multiValued: field.multiValued ?? false,
      indexed: false,
      readAccessType: 'ADMINS_AND_SELF',
      numericIndexingSpec: null,
      holders: 0,
    })),
    holders: 0,
    readAt: null,
  };
}

function optionsOf(categories) {
  return {
    mode: 'sync-changes',
    source: {
      type: 'csv',
      path: 'source.csv',
      name: 'users.csv',
      sizeBytes: 20,
    },
    categories,
  };
}

function attrChange(schemaName, fieldName, currentValue, newValue, label) {
  return {
    type: 'attribute',
    attribute: `attr:${schemaName}.${fieldName}`,
    label: label ?? `Field ${fieldName}`,
    currentValue,
    newValue,
  };
}

function statusChange(currentValue, newValue) {
  return { type: 'status', currentValue, newValue };
}

function unitChange(currentValue, newValue) {
  return { type: 'org-unit', currentValue, newValue };
}

function validatedRow(row, changes, overrides = {}) {
  return {
    row,
    read: true,
    userName: overrides.userName ?? `User ${row}`,
    primaryEmail: overrides.primaryEmail ?? `user${row}@example.org`,
    orgUnitPath: overrides.orgUnitPath ?? '/Students',
    googleRole: null,
    changes,
    warnings: [],
    observedAt: new Date(NOW).toISOString(),
  };
}

function summaryOf(changes) {
  let attributeChanges = 0;
  let moves = 0;
  let reactivations = 0;
  let suspensions = 0;
  const googleAdministrators = 0;
  const suspendedAdministrators = 0;
  const suspendedNames = [];
  for (const change of changes) {
    if (change.type === 'attribute') attributeChanges += 1;
    else if (change.type === 'org-unit') moves += 1;
    else if (change.type === 'status' && change.newValue === 'suspended') {
      suspensions += 1;
      if (suspendedNames.length < 10) suspendedNames.push('Suspended Name');
    } else if (change.type === 'status' && change.newValue === 'active')
      reactivations += 1;
  }
  return {
    changes: changes.length,
    attributeChanges,
    attributeUsers: attributeChanges,
    moves,
    reactivations,
    suspensions,
    googleAdministrators,
    suspendedAdministrators,
    suspendedNames,
  };
}

function outputsOf(rows) {
  const changes = rows.flatMap((entry) => entry.value.changes);
  const proposed = rows.filter(
    (entry) => entry.value.changes.length > 0,
  ).length;
  const noChangeNeeded = rows.length - proposed;
  return {
    counts: {
      rows: rows.length,
      unchanged: 0,
      noChangeNeeded,
      proposed,
      rejected: 0,
    },
    refresh: { staleUsersRead: rows.length, oldestObservedAt: null },
    summary: summaryOf(changes),
    warnings: 0,
    refusal: null,
    source: { name: 'users.csv', sizeBytes: 20, mode: 'sync-changes' },
  };
}

class FakeDatabase {
  constructor(setup) {
    this.setup = setup;
    this.queries = [];
    this.txDepth = 0;
    this.changes = [];
    this.abandons = [];
    this.planWriteOutcome = {
      outcome: 'executed',
      plan: {
        planId: PLAN,
        revision: 2,
        state: 'executed',
        expiresAt: new Date(NOW + HOUR).toISOString(),
        changedBy: ACTOR,
        changedAt: new Date(NOW).toISOString(),
      },
    };
    this.txCount = 0;
    this.connection = {
      query: async (text, values) => await this.query(text, values),
    };
    this.txClient = {
      query: async (text, values) => await this.query(text, values),
    };
  }

  get inTransaction() {
    return this.txDepth > 0;
  }

  async transaction(work, options = {}) {
    const transactionNumber = ++this.txCount;
    try {
      if (options.beforeBegin) await options.beforeBegin(this.txClient);
      this.txDepth += 1;
      this.changes.push('begin');
      const answer = await work(this.txClient);
      if (this.setup.commitThrows && transactionNumber === 2)
        throw this.setup.commitThrows;
      this.changes.push('commit');
      return answer;
    } catch (error) {
      this.changes.push('rollback');
      throw error;
    } finally {
      if (this.txDepth > 0) this.txDepth -= 1;
    }
  }

  async query(text, values = []) {
    this.queries.push({ text, values, inTransaction: this.inTransaction });
    if (text.includes('cc.read_import_job')) {
      return { rows: [{ result: this.setup.readJob }] };
    }
    if (text.includes('cc.lock_import_plan')) {
      const next = this.setup.lockOutcomes?.length
        ? this.setup.lockOutcomes.shift()
        : undefined;
      if (this.setup.lockThrows) throw this.setup.lockThrows;
      const answer =
        typeof next === 'function'
          ? next(values, this)
          : next !== undefined
            ? next
            : this.setup.lockAnswer;
      return { rows: [{ result: answer }] };
    }
    if (text.includes('cc.execute_import_plan')) {
      if (this.setup.executePlanThrows) throw this.setup.executePlanThrows;
      const outcome = this.setup.executePlanOutcome ?? this.planWriteOutcome;
      return { rows: [{ result: outcome }] };
    }
    if (text.includes('cc.abandon_job')) {
      this.abandons.push(values);
      if (this.setup.abandonThrows) throw this.setup.abandonThrows;
      return { rows: [{ result: { outcome: 'abandoned' } }] };
    }
    if (text.includes('pg_advisory_xact_lock')) {
      return { rows: [] };
    }
    if (text.includes('schema_name AS "schemaName"')) {
      if (this.setup.etagThrows) throw this.setup.etagThrows;
      const requested = values[1];
      const rows = (this.setup.etags ?? [])
        .filter((entry) => requested.includes(entry.schemaName))
        .map((entry) => ({ schemaName: entry.schemaName, etag: entry.etag }));
      return { rows };
    }
    if (text.includes('cc.job_settings')) {
      if (this.setup.settingsThrows) throw this.setup.settingsThrows;
      return {
        rows: [
          {
            result: {
              googleBatchLimit: this.setup.roundSize ?? 100,
              jobBatchSize: this.setup.batchSize ?? 1000,
              ...(this.setup.settings ?? {}),
            },
          },
        ],
      };
    }
    if (text.includes('cc.create_job')) {
      if (this.setup.createThrows) throw this.setup.createThrows;
      return {
        rows: [
          {
            result: {
              jobId: values[3],
              displayId: 'CHG-001',
              batchSize: this.setup.batchSize ?? 1000,
              createdAt: new Date(NOW).toISOString(),
              batchConcurrency: 1,
            },
          },
        ],
      };
    }
    if (text.includes('FROM cc.application_principals')) {
      return {
        rows: [{ id: values[0], display_name: 'Test Person' }],
      };
    }
    if (text.includes('FROM cc.users u')) {
      if (this.setup.liveThrows) throw this.setup.liveThrows;
      const [customerId, ids, pathsJson] = values;
      const paths = pathsJson === null ? null : JSON.parse(pathsJson);
      const removed = this.setup.removed ?? new Set();
      const rows = [];
      for (const userId of ids) {
        if (customerId !== CUSTOMER) continue;
        if (removed.has(userId)) continue;
        const row = this.setup.live?.get(userId);
        if (row === undefined) continue;
        if (paths !== null && row.orgUnitPath !== paths[userId]) continue;
        rows.push({ userId, ...row });
      }
      return { rows };
    }
    throw new Error(`Unexpected SQL in user import execute test: ${text}`);
  }
}

function setupExecute(overrides = {}) {
  const store = new MemoryStore();
  const rows = overrides.rows ?? [
    {
      batch: 0,
      entries: new Map([
        [
          'user-1',
          validatedRow(2, [attrChange('Team', 'dept', 'sales', 'engineering')]),
        ],
      ]),
    },
  ];
  const categories = overrides.categories ?? [
    category('Team', 'etag-1', [
      { fieldName: 'dept', fieldType: 'STRING', multiValued: false },
      { fieldName: 'tags', fieldType: 'STRING', multiValued: true },
    ]),
  ];
  const options = overrides.options ?? optionsOf(categories);
  const flatRows = [];
  const indexBatches = [];
  for (const batch of rows) {
    let changes = 0;
    for (const [userId, value] of batch.entries) {
      flatRows.push({ batch: batch.batch, userId, value });
      changes += value.changes.length;
    }
    indexBatches.push({
      firstRow: null,
      changes,
      rejected: 0,
      warnings: 0,
    });
    store.putJson(
      batchResultsPath(VALIDATION_JOB, EXECUTION, 'validateRows', batch.batch),
      {
        success: [...batch.entries].map(([userId, value]) => ({
          [userId]: value,
        })),
        failure: [],
      },
    );
  }
  store.putJson(stepIndexPath(VALIDATION_JOB, EXECUTION, 'validateRows'), {
    version: 1,
    batches: indexBatches,
  });
  store.putJson(resultsPath(VALIDATION_JOB, EXECUTION), {
    outputs: overrides.outputs ?? outputsOf(flatRows),
  });
  store.putJson(jobConfigPath(VALIDATION_JOB), {
    type: 'userImportValidate',
    options,
  });
  const live = new Map();
  for (const entry of flatRows) {
    if (overrides.live && !overrides.live.has(entry.userId)) continue;
    const fixture = overrides.live?.get(entry.userId) ?? {};
    const customSchemas = fixture.customSchemas ?? {
      Team: { dept: 'sales' },
    };
    live.set(entry.userId, {
      orgUnitPath: fixture.orgUnitPath ?? entry.value.orgUnitPath,
      primaryEmail: fixture.primaryEmail ?? entry.value.primaryEmail,
      fullName: fixture.fullName ?? entry.value.userName,
      suspended: fixture.suspended ?? false,
      archived: fixture.archived ?? false,
      customSchemas,
    });
  }
  const readJob = {
    jobId: VALIDATION_JOB,
    displayId: 'IMP-001',
    type: 'userImportValidate',
    requestedBy: ACTOR,
    visible: true,
    action: 'validate-user-import',
    execution: {
      executionId: EXECUTION,
      number: 1,
      status: overrides.executionStatus ?? 'completed',
      finishedAt: new Date(NOW - 1000).toISOString(),
      folder: VALIDATION_JOB,
    },
    plan: {
      planId: PLAN,
      revision: 1,
      state: 'open',
      expiresAt: new Date(NOW + HOUR).toISOString(),
      changedBy: null,
      changedByDisplayName: null,
      changedAt: null,
    },
    applyJob: null,
  };
  const lockAnswer = overrides.lockAnswer ?? {
    outcome: 'locked',
    plan: {
      planId: PLAN,
      revision: 1,
      state: 'open',
      expiresAt: new Date(NOW + HOUR).toISOString(),
      changedBy: null,
      changedAt: null,
    },
  };
  const setup = {
    rows,
    categories,
    options,
    flatRows,
    readJob,
    lockAnswer,
    lockOutcomes: overrides.lockOutcomes,
    lockThrows: overrides.lockThrows,
    executePlanOutcome: overrides.executePlanOutcome,
    executePlanThrows: overrides.executePlanThrows,
    etags:
      overrides.etags ??
      categories.map((entry) => ({
        schemaName: entry.schemaName,
        etag: entry.etag,
      })),
    live,
    removed: overrides.removed,
    roundSize: overrides.roundSize ?? 100,
    batchSize: overrides.batchSize ?? 1000,
    createThrows: overrides.createThrows,
    settingsThrows: overrides.settingsThrows,
    etagThrows: overrides.etagThrows,
    liveThrows: overrides.liveThrows,
    abandonThrows: overrides.abandonThrows,
    commitThrows: overrides.commitThrows,
  };
  const database = new FakeDatabase(setup);
  const starts = [];
  const startWaits = (overrides.startWaits ?? []).slice();
  const orchestration = {
    startJobExecution: async (input) => {
      starts.push(input);
      if (overrides.startThrows) throw overrides.startThrows;
      const wait = startWaits.shift();
      if (wait !== undefined) await wait;
      return `exec-${randomUUID()}`;
    },
  };
  const jobStart = new JobStart({
    database: { connection: { query: async () => ({ rows: [] }) } },
    orchestration,
    location: '/artifacts',
    installerBatchConcurrency: 2,
    workflows: JOB_WORKFLOWS,
    store: async () => store,
  });
  let clock = NOW;
  const service = new UserImportExecute(database, jobStart, store, {
    clock: () => clock,
  });
  const session = {
    identity: {
      id: overrides.actor ?? ACTOR,
      permissionVersion: 3,
      assetCoverage: overrides.assetCoverage,
    },
  };
  const current = { customerId: CUSTOMER };
  const request = {
    planId: overrides.planId ?? PLAN,
    planRevision: overrides.planRevision ?? 1,
    typedPhrase: overrides.typedPhrase ?? null,
  };
  return {
    store,
    database,
    setup,
    jobStart,
    service,
    session,
    current,
    request,
    starts,
    setClock: (value) => {
      clock = value;
    },
    execute: (input = request) =>
      service.execute(session, current, 'IMP-001', input, CORRELATION),
  };
}

async function rejectsWithStatus(promise, status) {
  try {
    await promise;
  } catch (error) {
    assert.equal(error?.getStatus?.(), status, String(error?.message));
    return error;
  }
  assert.fail(`Expected an HTTP ${status} refusal.`);
}

test('S5-B8 one start the basic Execute writes both import files, the config, and the one job', async () => {
  const world = setupExecute();
  const answer = await world.execute();
  assert.equal(
    answer.receipt.action,
    'apply-user-import',
    JSON.stringify(answer),
  );
  assert.equal(answer.receipt.status, 'accepted');
  assert.equal(answer.receipt.userCount, 1);
  assert.equal(answer.notRunCount, 0);
  assert.equal(answer.plan.state, 'executed');
  const jobId = answer.receipt.jobId;
  assert.equal(await world.store.exists(importUsersPath(jobId)), true);
  assert.equal(await world.store.exists(importNotRunPath(jobId)), true);
  assert.equal(await world.store.exists(jobConfigPath(jobId)), true);
  assert.equal(world.starts.length, 1);
  assert.equal(world.database.abandons.length, 0);
  const config = JSON.parse(world.store.text(jobConfigPath(jobId)));
  assert.equal(config.type, 'userImportApply');
  const created = world.database.queries.find((entry) =>
    entry.text.includes('cc.create_job'),
  );
  assert.ok(created, 'The write transaction creates the change job.');
  assert.equal(created.values[4], 'userImportApply');
  assert.equal(created.values[6], 1);
  assert.ok(isDeepStrictEqual(created.values[7], ['/Students']));
  assert.equal(created.values[10], 'apply-user-import');
  assert.ok(isDeepStrictEqual(config.targetOrgUnitPaths, undefined));
  assert.equal(config.data.users[0]['user-1'].changes.length, 1);
  assert.equal(
    config.data.users[0]['user-1'].changes[0].newValue,
    'engineering',
  );
  assert.equal(config.data.recorded['user-1'].orgUnitPath, '/Students');
  assert.equal(world.store.text(jobConfigPath(jobId)).endsWith('\n'), true);
});

function firstCreateJobId(database) {
  const created = database.queries.find((entry) =>
    entry.text.includes('cc.create_job'),
  );
  return created?.values?.[3];
}

function executedLockAnswerFor(database) {
  const jobId = firstCreateJobId(database);
  return {
    outcome: 'executed',
    plan: {
      planId: PLAN,
      revision: 2,
      state: 'executed',
      expiresAt: new Date(NOW + HOUR).toISOString(),
      changedBy: ACTOR,
      changedAt: new Date(NOW).toISOString(),
    },
    applyJob: { jobId, displayId: 'CHG-001', targetCount: 1 },
  };
}

function reasonOf(error) {
  return error?.getResponse?.()?.reason;
}

test('S5-B8 coverage Execute checks the three actions in order and each one alone refuses 403', async () => {
  const { UserImportsController } = await import(
    './user-imports.controller.ts'
  );
  const { USER_IMPORT_ACTIONS } = await import('./user-imports.ts');
  assert.ok(
    isDeepStrictEqual(USER_IMPORT_ACTIONS, [
      'users:read',
      'users:write',
      'users:bulk-actions',
    ]),
  );
  for (const blocked of USER_IMPORT_ACTIONS) {
    const calls = [];
    let executed = false;
    const controller = new UserImportsController(
      { sync: async () => ({ customerId: CUSTOMER }) },
      {},
      {
        execute: async () => {
          executed = true;
          return {};
        },
      },
      {
        authorizeCoverage: async (_session, action) => {
          calls.push(action);
          if (action === blocked)
            throw Object.assign(new Error('Forbidden'), {
              getStatus: () => 403,
              getResponse: () => ({ reason: 'forbidden' }),
            });
        },
      },
    );
    await rejectsWithStatus(
      controller.execute(
        {
          session: { identity: { id: ACTOR, permissionVersion: 3 } },
          correlationId: CORRELATION,
        },
        'IMP-001',
        { planId: PLAN, planRevision: 1, typedPhrase: null },
      ),
      403,
    );
    assert.equal(executed, false);
    const candidate = USER_IMPORT_ACTIONS;
    const at = candidate.indexOf(blocked);
    assert.ok(isDeepStrictEqual(calls, candidate.slice(0, at + 1)));
  }
});

test('S5-B8 order the plan test runs before the phrase and another person gets 404, not 422', async () => {
  const world = setupExecute({
    lockOutcomes: [{ outcome: 'not-found' }],
    rows: [
      {
        batch: 0,
        entries: new Map([
          ['user-1', validatedRow(2, [statusChange('active', 'suspended')])],
        ]),
      },
    ],
    typedPhrase: 'WRONG PHRASE',
  });
  const error = await rejectsWithStatus(world.execute(), 404);
  assert.equal(reasonOf(error), 'job-not-found');
  assert.equal(world.starts.length, 0);
  assert.equal(world.store.writes.length, 0);
  assert.equal(
    world.database.queries.some((entry) =>
      entry.text.includes('cc.execute_import_plan'),
    ),
    false,
  );
});

test('S5-B8 order the suspension phrase is trimmed and exact, and no phrase is needed without a suspension', async () => {
  const suspendedRows = [
    {
      batch: 0,
      entries: new Map([
        ['user-1', validatedRow(2, [statusChange('active', 'suspended')])],
      ]),
    },
  ];
  for (const typedPhrase of [
    'suspend',
    'SUSPEND NOW',
    '',
    'SUSPENDED',
    ' SUSPEND NOW ',
  ]) {
    const world = setupExecute({ rows: suspendedRows, typedPhrase });
    const error = await rejectsWithStatus(world.execute(), 422);
    assert.equal(reasonOf(error), 'phrase-mismatch');
    assert.equal(world.starts.length, 0);
    assert.equal(world.store.writes.length, 0);
  }
  for (const typedPhrase of [
    USER_IMPORT_CONFIRM_PHRASE,
    `  ${USER_IMPORT_CONFIRM_PHRASE}  `,
    `\t${USER_IMPORT_CONFIRM_PHRASE}\n`,
  ]) {
    const trimmed = setupExecute({ rows: suspendedRows, typedPhrase });
    const accepted = await trimmed.execute();
    assert.equal(accepted.receipt.action, 'apply-user-import');
  }
  const noSuspension = setupExecute({
    typedPhrase: null,
    rows: [
      {
        batch: 0,
        entries: new Map([
          [
            'user-1',
            validatedRow(2, [attrChange('Team', 'dept', 'sales', 'design')]),
          ],
        ]),
      },
    ],
  });
  const answer = await noSuspension.execute();
  assert.equal(answer.receipt.action, 'apply-user-import');
});

test('S5-B8 turn one Execute runs at a time, a waiter past 25 seconds answers 503, and each fault releases the turn', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const rows = [
    {
      batch: 0,
      entries: new Map([
        [
          'user-1',
          validatedRow(2, [attrChange('Team', 'dept', 'sales', 'design')]),
        ],
      ]),
    },
  ];
  const world = setupExecute({
    rows,
    startWaits: [gate],
    lockOutcomes: [
      undefined,
      undefined,
      (values, database) => executedLockAnswerFor(database),
    ],
  });
  const first = world.execute();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const second = world.execute();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(world.starts.length, 1);
  release();
  const [firstAnswer, secondAnswer] = await Promise.all([first, second]);
  assert.ok(isDeepStrictEqual(firstAnswer, secondAnswer));
  assert.equal(world.starts.length, 1);
  assert.equal(
    world.database.queries.filter((entry) =>
      entry.text.includes('cc.create_job'),
    ).length,
    1,
  );

  // A waiter past the wait limit answers 503, and the next call still runs.
  let releaseWait;
  const waitGate = new Promise((resolve) => {
    releaseWait = resolve;
  });
  const waited = setupExecute({
    rows,
    startWaits: [waitGate],
  });
  const holder = waited.execute();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const waiting = waited.execute();
  waited.setClock(NOW + 25_001);
  const error = await rejectsWithStatus(waiting, 503);
  assert.equal(reasonOf(error), 'job-store-unavailable');
  releaseWait();
  await holder;

  // A fault releases the turn for the next call on the same service.
  const faulted = setupExecute({
    rows,
    typedPhrase: null,
    lockOutcomes: [{ outcome: 'forbidden' }],
  });
  await rejectsWithStatus(faulted.execute(), 403);
  assert.equal(faulted.service.turnHeld, false);
  const answer = await faulted.execute();
  assert.equal(answer.receipt.action, 'apply-user-import');
});

test('S5-B8 no file in a transaction no store call runs while a database transaction is open', async () => {
  const world = setupExecute();
  const calls = [];
  world.store.hook = () => {
    calls.push(world.database.inTransaction);
    if (world.database.inTransaction)
      throw new Error('A store call ran inside a transaction.');
  };
  const answer = await world.execute();
  assert.equal(answer.receipt.action, 'apply-user-import');
  assert.ok(calls.length >= 5);
  assert.equal(
    calls.some((value) => value === true),
    false,
  );
  const transactions = world.database.queries.filter(
    (entry) => entry.inTransaction,
  );
  assert.ok(
    transactions.some((entry) => entry.text.includes('cc.lock_import_plan')),
  );
  assert.ok(
    transactions.some((entry) => entry.text.includes('cc.execute_import_plan')),
  );
});

test('S5-B8 plan answers each refusal maps to its status and a stored plan answers the stored receipt without a start', async () => {
  const rows = [
    {
      batch: 0,
      entries: new Map([
        [
          'user-1',
          validatedRow(2, [attrChange('Team', 'dept', 'sales', 'design')]),
        ],
      ]),
    },
  ];
  const planBody = {
    planId: PLAN,
    revision: 1,
    state: 'open',
    expiresAt: new Date(NOW + HOUR).toISOString(),
    changedBy: null,
    changedAt: null,
  };
  const cases = [
    [{ outcome: 'not-found' }, 404, 'job-not-found'],
    [{ outcome: 'forbidden' }, 403, undefined],
    [{ outcome: 'scope-changed' }, 409, 'scope-changed'],
    [{ outcome: 'conflict', plan: planBody }, 409, 'plan-conflict'],
    [
      { outcome: 'expired', plan: planBody, expiresAt: planBody.expiresAt },
      410,
      'plan-expired',
    ],
  ];
  for (const [outcome, status, reason] of cases) {
    const world = setupExecute({ rows, lockOutcomes: [outcome] });
    const error = await rejectsWithStatus(world.execute(), status);
    if (reason !== undefined) assert.equal(reasonOf(error), reason);
    assert.equal(world.starts.length, 0);
    assert.equal(world.store.writes.length, 0);
    assert.equal(world.database.abandons.length, 0);
  }
  const stored = setupExecute({
    rows,
    lockOutcomes: [
      (values, database) => ({
        outcome: 'executed',
        plan: {
          ...planBody,
          revision: 2,
          state: 'executed',
          changedBy: ACTOR,
          changedAt: new Date(NOW).toISOString(),
          expiresAt: new Date(NOW + HOUR).toISOString(),
        },
        applyJob: {
          jobId: '77777777-7777-4777-8777-777777777777',
          displayId: 'CHG-001',
          targetCount: 1,
        },
      }),
    ],
  });
  stored.store.putJson(
    importNotRunPath('77777777-7777-4777-8777-777777777777'),
    {
      version: 1,
      rows: [{ batch: 0, row: 5, reason: 'no-change-needed' }],
    },
  );
  const answer = await stored.execute();
  assert.equal(answer.receipt.jobId, '77777777-7777-4777-8777-777777777777');
  assert.equal(answer.receipt.userCount, 1);
  assert.equal(answer.receipt.displayId, 'CHG-001');
  assert.equal(answer.notRunCount, 1);
  assert.equal(answer.plan.state, 'executed');
  assert.equal(stored.starts.length, 0);
  assert.equal(stored.store.writes.length, 0);
});

test('S5-B8 plan answers the write transaction answers the stored receipt when the plan was executed meanwhile', async () => {
  const rows = [
    {
      batch: 0,
      entries: new Map([
        [
          'user-1',
          validatedRow(2, [attrChange('Team', 'dept', 'sales', 'design')]),
        ],
      ]),
    },
  ];
  const winnerJob = '77777777-7777-4777-8777-777777777777';
  const executedAnswer = {
    outcome: 'executed',
    plan: {
      planId: PLAN,
      revision: 2,
      state: 'executed',
      expiresAt: new Date(NOW + HOUR).toISOString(),
      changedBy: ACTOR,
      changedAt: new Date(NOW).toISOString(),
    },
    applyJob: { jobId: winnerJob, displayId: 'CHG-001', targetCount: 1 },
  };
  const world = setupExecute({ rows });
  world.store.putJson(importNotRunPath(winnerJob), {
    version: 1,
    rows: [{ batch: 0, row: 2, reason: 'no-change-needed' }],
  });
  const originalTransaction = world.database.transaction.bind(world.database);
  let count = 0;
  world.database.transaction = async (work) => {
    count += 1;
    if (count === 2) {
      // Another Execute committed between the plan test and the write transaction.
      world.setup.lockOutcomes = [executedAnswer];
    }
    return await originalTransaction(work);
  };
  const first = await world.execute();
  assert.equal(first.receipt.jobId, winnerJob);
  assert.equal(first.notRunCount, 1);
  assert.equal(world.starts.length, 0);
  assert.equal(
    world.database.queries.some((entry) =>
      entry.text.includes('cc.create_job'),
    ),
    false,
  );
  // The next Execute sees the executed plan in the short plan test.
  world.setup.lockOutcomes = [executedAnswer];
  const second = await world.execute();
  assert.ok(isDeepStrictEqual(second, first));
  assert.equal(world.starts.length, 0);
});

test('S5-B8 plan answers a database fault answers 503 and no start leaves', async () => {
  const rows = [
    {
      batch: 0,
      entries: new Map([
        [
          'user-1',
          validatedRow(2, [attrChange('Team', 'dept', 'sales', 'design')]),
        ],
      ]),
    },
  ];
  const faults = [
    { lockThrows: { code: '57014', message: 'statement timeout' } },
    { executePlanThrows: { code: '57014', message: 'statement timeout' } },
    { createThrows: { message: 'connection lost' } },
    { settingsThrows: { message: 'timeout' } },
    { commitThrows: { message: 'the COMMIT answer was lost' } },
  ];
  for (const fault of faults) {
    const world = setupExecute({ rows, ...fault });
    const error = await rejectsWithStatus(world.execute(), 503);
    assert.equal(reasonOf(error), 'job-store-unavailable');
    assert.equal(world.starts.length, 0);
    assert.equal(world.database.abandons.length, 0);
  }
});

function runAndTest(testChanges, options = {}) {
  const rows = [
    {
      batch: 0,
      entries: new Map([
        [
          'user-1',
          validatedRow(2, [attrChange('Team', 'dept', 'sales', 'design')]),
        ],
        ['user-2', validatedRow(3, testChanges, options.testRow ?? {})],
      ]),
    },
  ];
  const live = new Map([
    [
      'user-1',
      {
        orgUnitPath: '/Students',
        primaryEmail: 'user2@example.org',
        fullName: 'User 2',
        suspended: false,
        archived: false,
        customSchemas: { Team: { dept: 'sales' } },
      },
    ],
    [
      'user-2',
      {
        orgUnitPath: '/Students',
        primaryEmail: 'user3@example.org',
        fullName: 'User 3',
        suspended: false,
        archived: false,
        customSchemas: { Team: { dept: 'sales' } },
        ...(options.testLive ?? {}),
      },
    ],
  ]);
  if (options.testMissing) live.delete('user-2');
  return setupExecute({
    rows,
    live,
    removed: options.removed,
    assetCoverage: options.assetCoverage,
    categories: options.categories,
    options: options.options,
    etags: options.etags,
    outputs: options.outputs,
    roundSize: options.roundSize,
    typedPhrase: options.typedPhrase ?? USER_IMPORT_CONFIRM_PHRASE,
    ...(options.extra ?? {}),
  });
}

function notRunOf(world, jobId) {
  return userImportNotRunFileSchema.parse(
    JSON.parse(world.store.text(importNotRunPath(jobId))),
  );
}

function importUsersOf(world, jobId) {
  return userImportJobUsersSchema.parse(
    JSON.parse(world.store.text(importUsersPath(jobId))),
  );
}

function configOf(world, jobId) {
  return JSON.parse(world.store.text(jobConfigPath(jobId)));
}

test('S5-B8 compare a moved, a removed, and a missing row stay out with changed-after-validation and leak no new unit or value', async () => {
  for (const variant of ['moved', 'removed', 'missing']) {
    const world = runAndTest(
      [
        unitChange('/Students', '/Staff'),
        attrChange('Team', 'dept', 'sales', 'secret-value'),
      ],
      variant === 'moved'
        ? {
            testLive: {
              orgUnitPath: '/Staff',
              customSchemas: { Team: { dept: 'secret-value' } },
            },
          }
        : variant === 'removed'
          ? { removed: new Set(['user-2']) }
          : { testMissing: true },
    );
    const answer = await world.execute();
    assert.equal(answer.receipt.userCount, 1);
    assert.equal(answer.notRunCount, 1);
    const jobId = answer.receipt.jobId;
    const file = notRunOf(world, jobId);
    assert.ok(
      isDeepStrictEqual(file.rows, [
        { batch: 0, row: 3, reason: 'changed-after-validation' },
      ]),
    );
    const users = importUsersOf(world, jobId);
    assert.equal(users.notRun, 2);
    assert.ok(
      isDeepStrictEqual(users.users, [
        { userId: 'user-1', userName: 'User 2', changes: 1 },
      ]),
    );
    const config = configOf(world, jobId);
    assert.equal(Object.hasOwn(config.data.users[0], 'user-2'), false);
    const serialized = `${JSON.stringify(answer)}${world.store.text(jobConfigPath(jobId))}${world.store.text(importUsersPath(jobId))}${world.store.text(importNotRunPath(jobId))}${JSON.stringify(world.starts)}`;
    assert.equal(serialized.includes('/Staff'), false);
    assert.equal(serialized.includes('secret-value'), false);
    const liveQuery = world.database.queries.find((entry) =>
      entry.text.includes('FROM cc.users u'),
    );
    assert.equal(liveQuery.values[0], CUSTOMER);
    assert.ok(isDeepStrictEqual(liveQuery.values[1], ['user-1', 'user-2']));
    assert.notEqual(liveQuery.values[2], null);
    assert.ok(
      liveQuery.text.includes('u.org_unit_path = ($3::jsonb ->> u.user_id)'),
    );
    assert.ok(liveQuery.text.includes('u.removed_at IS NULL'));
  }
});

test('S5-B8 compare a missing coverage entry is scoped and coverage all sends no path filter', async () => {
  const scoped = runAndTest([attrChange('Team', 'dept', 'sales', 'design')], {
    testLive: { orgUnitPath: '/Staff' },
  });
  await scoped.execute().catch(() => undefined);
  const scopedQuery = scoped.database.queries.find((entry) =>
    entry.text.includes('FROM cc.users u'),
  );
  assert.notEqual(scopedQuery.values[2], null);
  assert.equal(JSON.parse(scopedQuery.values[2])['user-2'], '/Students');
  const unscoped = runAndTest([attrChange('Team', 'dept', 'sales', 'design')], {
    assetCoverage: [
      { action: 'users:read', coverage: 'all' },
      { action: 'users:write', coverage: 'all' },
      { action: 'users:bulk-actions', coverage: 'all' },
    ],
    testLive: { orgUnitPath: '/Staff' },
  });
  const answer = await unscoped.execute();
  assert.equal(answer.receipt.userCount, 2);
  const unscopedQuery = unscoped.database.queries.find((entry) =>
    entry.text.includes('FROM cc.users u'),
  );
  assert.equal(unscopedQuery.values[2], null);
});

test('S5-B8 compare the value in place drops out, the validated value runs, and the open changes alone run', async () => {
  // The live value already matches the new one: the change drops out.
  const placed = runAndTest([attrChange('Team', 'dept', 'sales', 'design')], {
    testLive: { customSchemas: { Team: { dept: 'design' } } },
  });
  const placedAnswer = await placed.execute();
  assert.equal(placedAnswer.receipt.userCount, 1);
  assert.equal(placedAnswer.notRunCount, 1);
  assert.ok(
    isDeepStrictEqual(notRunOf(placed, placedAnswer.receipt.jobId).rows, [
      { batch: 0, row: 3, reason: 'no-change-needed' },
    ]),
  );
  const placedUsers = importUsersOf(placed, placedAnswer.receipt.jobId);
  assert.ok(
    isDeepStrictEqual(placedUsers.users, [
      { userId: 'user-1', userName: 'User 2', changes: 1 },
    ]),
  );
  assert.equal(placedUsers.notRun, 1);

  // One in-place and one open change: the row runs with its open change alone.
  const partial = runAndTest(
    [
      attrChange('Team', 'dept', 'sales', 'design'),
      statusChange('active', 'suspended'),
    ],
    { testLive: { customSchemas: { Team: { dept: 'design' } } } },
  );
  const partialAnswer = await partial.execute();
  assert.equal(partialAnswer.receipt.userCount, 2);
  assert.equal(partialAnswer.notRunCount, 0);
  const partialJob = partialAnswer.receipt.jobId;
  const item = configOf(partial, partialJob).data.users[1];
  assert.ok(
    isDeepStrictEqual(item['user-2'].changes, [
      { type: 'status', currentValue: 'active', newValue: 'suspended' },
    ]),
  );
  assert.equal(importUsersOf(partial, partialJob).notRun, 1);
  assert.equal(importUsersOf(partial, partialJob).users[1].changes, 1);
});

test('S5-B8 compare one changed value takes the whole row out and an archived user differs from the validated status', async () => {
  const changed = runAndTest(
    [
      attrChange('Team', 'dept', 'sales', 'design'),
      statusChange('active', 'suspended'),
    ],
    { testLive: { customSchemas: { Team: { dept: 'other' } } } },
  );
  const changedAnswer = await changed.execute();
  assert.equal(changedAnswer.receipt.userCount, 1);
  assert.equal(changedAnswer.notRunCount, 1);
  assert.ok(
    isDeepStrictEqual(notRunOf(changed, changedAnswer.receipt.jobId).rows, [
      { batch: 0, row: 3, reason: 'changed-after-validation' },
    ]),
  );
  const changedUsers = importUsersOf(changed, changedAnswer.receipt.jobId);
  assert.equal(changedUsers.notRun, 2);
  assert.equal(changedUsers.users.length, 1);

  const archived = runAndTest([attrChange('Team', 'dept', 'sales', 'design')], {
    testLive: { archived: true, suspended: false },
  });
  const archivedAnswer = await archived.execute();
  assert.equal(archivedAnswer.receipt.userCount, 2);
  assert.equal(archivedAnswer.notRunCount, 0);
  assert.ok(
    isDeepStrictEqual(
      notRunOf(archived, archivedAnswer.receipt.jobId).rows,
      [],
    ),
  );
  const archivedStatus = runAndTest([statusChange('active', 'suspended')], {
    testLive: { archived: true, suspended: false },
  });
  const archivedStatusAnswer = await archivedStatus.execute();
  assert.equal(archivedStatusAnswer.receipt.userCount, 1);
  assert.equal(archivedStatusAnswer.notRunCount, 1);
  assert.ok(
    isDeepStrictEqual(
      notRunOf(archivedStatus, archivedStatusAnswer.receipt.jobId).rows,
      [{ batch: 0, row: 3, reason: 'changed-after-validation' }],
    ),
  );
});

test('S5-B8 categories the etag and the missing row refuse 409 category-changed and only proposed categories are compared', async () => {
  for (const badEtags of [
    [
      { schemaName: 'Team', etag: 'etag-changed' },
      { schemaName: 'Other', etag: 'other-1' },
    ],
    [{ schemaName: 'Other', etag: 'other-1' }],
  ]) {
    const world = runAndTest([attrChange('Team', 'dept', 'sales', 'design')], {
      etags: badEtags,
    });
    const error = await rejectsWithStatus(world.execute(), 409);
    assert.equal(reasonOf(error), 'category-changed');
    assert.equal(world.store.writes.length, 0);
    assert.equal(world.starts.length, 0);
    assert.equal(
      world.database.queries.some((entry) =>
        entry.text.includes('cc.create_job'),
      ),
      false,
    );
  }
  const categories = [
    category('Team', 'etag-1', [
      { fieldName: 'dept', fieldType: 'STRING', multiValued: false },
    ]),
    category('Other', 'other-1', [
      { fieldName: 'note', fieldType: 'STRING', multiValued: false },
    ]),
  ];
  const unused = runAndTest([attrChange('Team', 'dept', 'sales', 'design')], {
    categories,
    options: optionsOf(categories),
    etags: [
      { schemaName: 'Team', etag: 'etag-1' },
      { schemaName: 'Other', etag: 'other-changed' },
    ],
  });
  const answer = await unused.execute();
  assert.equal(answer.receipt.action, 'apply-user-import');
  const etagQuery = unused.database.queries.find((entry) =>
    entry.text.includes('schema_name AS "schemaName"'),
  );
  assert.ok(isDeepStrictEqual(etagQuery.values[1], ['Team']));
});

test('S5-B8 counts the changes and suspensions of the opened files must equal the results summary', async () => {
  const rows = [
    {
      batch: 0,
      entries: new Map([
        [
          'user-1',
          validatedRow(2, [attrChange('Team', 'dept', 'sales', 'design')]),
        ],
      ]),
    },
  ];
  const baseOutputs = outputsOf([
    { userId: 'user-1', value: rows[0].entries.get('user-1') },
  ]);
  const wrongChanges = structuredClone(baseOutputs);
  wrongChanges.summary.changes = 2;
  wrongChanges.summary.attributeChanges = 2;
  const changeWorld = setupExecute({ rows, outputs: wrongChanges });
  const changeError = await rejectsWithStatus(changeWorld.execute(), 503);
  assert.equal(reasonOf(changeError), 'job-store-unavailable');
  assert.equal(changeWorld.store.writes.length, 0);
  assert.equal(changeWorld.starts.length, 0);

  const suspendedRows = [
    {
      batch: 0,
      entries: new Map([
        ['user-1', validatedRow(2, [statusChange('active', 'suspended')])],
      ]),
    },
  ];
  const wrongSuspensions = structuredClone(
    outputsOf([
      {
        userId: 'user-1',
        value: suspendedRows[0].entries.get('user-1'),
      },
    ]),
  );
  wrongSuspensions.summary.suspensions = 0;
  wrongSuspensions.summary.reactivations = 1;
  const suspensionWorld = setupExecute({
    rows: suspendedRows,
    outputs: wrongSuspensions,
    typedPhrase: null,
  });
  const suspensionError = await rejectsWithStatus(
    suspensionWorld.execute(),
    503,
  );
  assert.equal(reasonOf(suspensionError), 'job-store-unavailable');
  assert.equal(suspensionWorld.store.writes.length, 0);
  assert.equal(suspensionWorld.starts.length, 0);
});

test('S5-B8 items a kept list entry keeps type and customType, a new one leaves as value, a cleared value is null, and fields name each running field once', async () => {
  const categories = [
    category('Team', 'etag-1', [
      { fieldName: 'zeta', fieldType: 'STRING', multiValued: false },
      { fieldName: 'tags', fieldType: 'STRING', multiValued: true },
      { fieldName: 'alpha', fieldType: 'STRING', multiValued: false },
    ]),
  ];
  const rows = [
    {
      batch: 0,
      entries: new Map([
        [
          'user-1',
          validatedRow(2, [
            attrChange('Team', 'tags', ['Chess', 'Art'], ['Chess', 'Music']),
            attrChange('Team', 'zeta', 'old', null),
          ]),
        ],
        [
          'user-2',
          validatedRow(3, [
            attrChange('Team', 'alpha', 'a', 'b'),
            attrChange('Team', 'zeta', 'old', 'new'),
          ]),
        ],
      ]),
    },
  ];
  const live = new Map([
    [
      'user-1',
      {
        orgUnitPath: '/Students',
        primaryEmail: 'user2@example.org',
        fullName: 'User 2',
        suspended: false,
        archived: false,
        customSchemas: {
          Team: {
            tags: [
              { value: 'Chess', type: 'home', customType: 'club' },
              { value: 'Art', type: 'school' },
            ],
            zeta: 'old',
          },
        },
      },
    ],
    [
      'user-2',
      {
        orgUnitPath: '/Students',
        primaryEmail: 'user3@example.org',
        fullName: 'User 3',
        suspended: false,
        archived: false,
        customSchemas: {
          Team: { alpha: 'a', zeta: 'new' },
        },
      },
    ],
  ]);
  const world = setupExecute({
    rows,
    live,
    categories,
    options: optionsOf(categories),
    etags: [{ schemaName: 'Team', etag: 'etag-1' }],
  });
  const answer = await world.execute();
  assert.equal(answer.receipt.userCount, 2);
  const jobId = answer.receipt.jobId;
  const config = configOf(world, jobId);
  const first = config.data.users[0]['user-1'].changes;
  const tags = first.find((change) => change.attribute === 'attr:Team.tags');
  assert.ok(
    isDeepStrictEqual(tags.newValue, [
      { value: 'Chess', type: 'home', customType: 'club' },
      { value: 'Music' },
    ]),
  );
  assert.ok(
    isDeepStrictEqual(tags.currentValue, [
      { value: 'Chess', type: 'home', customType: 'club' },
      { value: 'Art', type: 'school' },
    ]),
  );
  const cleared = first.find((change) => change.attribute === 'attr:Team.zeta');
  assert.equal(cleared.newValue, null);
  assert.equal(cleared.currentValue, 'old');
  assert.ok(
    isDeepStrictEqual(config.options.fields, [
      {
        schemaName: 'Team',
        fieldName: 'zeta',
        fieldType: 'STRING',
        multiValued: false,
      },
      {
        schemaName: 'Team',
        fieldName: 'tags',
        fieldType: 'STRING',
        multiValued: true,
      },
      {
        schemaName: 'Team',
        fieldName: 'alpha',
        fieldType: 'STRING',
        multiValued: false,
      },
    ]),
  );
});

test('S5-B8 not run the file holds its rows in file order with no user facts and notRunCount matches it', async () => {
  const rows = [
    {
      batch: 0,
      entries: new Map([
        [
          'user-1',
          validatedRow(2, [attrChange('Team', 'dept', 'sales', 'design')]),
        ],
        [
          'user-2',
          validatedRow(3, [
            attrChange('Team', 'dept', 'sales', 'design'),
            statusChange('active', 'suspended'),
          ]),
        ],
      ]),
    },
    {
      batch: 1,
      entries: new Map([
        ['user-3', validatedRow(5, [])],
        [
          'user-4',
          validatedRow(6, [attrChange('Team', 'dept', 'sales', 'design')]),
        ],
      ]),
    },
  ];
  const live = new Map([
    [
      'user-1',
      {
        orgUnitPath: '/Students',
        primaryEmail: 'user2@example.org',
        fullName: 'User 2',
        suspended: false,
        archived: false,
        customSchemas: { Team: { dept: 'sales' } },
      },
    ],
    [
      'user-2',
      {
        orgUnitPath: '/Students',
        primaryEmail: 'user3@example.org',
        fullName: 'User 3',
        suspended: false,
        archived: false,
        customSchemas: { Team: { dept: 'other' } },
      },
    ],
    [
      'user-4',
      {
        orgUnitPath: '/Staff',
        primaryEmail: 'user6@example.org',
        fullName: 'User 6',
        suspended: false,
        archived: false,
        customSchemas: { Team: { dept: 'sales' } },
      },
    ],
  ]);
  const world = setupExecute({
    rows,
    live,
    typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
  });
  const answer = await world.execute();
  assert.equal(answer.receipt.userCount, 1);
  const jobId = answer.receipt.jobId;
  const file = notRunOf(world, jobId);
  // Row 5 holds no proposal, so Execute keeps it out in every batch layout.
  assert.ok(
    isDeepStrictEqual(file.rows, [
      { batch: 0, row: 3, reason: 'changed-after-validation' },
      { batch: 1, row: 6, reason: 'changed-after-validation' },
    ]),
  );
  assert.equal(answer.notRunCount, file.rows.length);
  assert.equal(file.rows.length, 2);
  const users = importUsersOf(world, jobId);
  assert.equal(users.notRun, 3);
  const text = world.store.text(importNotRunPath(jobId));
  assert.equal(text.includes('user-'), false);
  assert.equal(text.includes('User'), false);
  assert.equal(text.includes('design'), false);
  assert.equal(text.includes('SUSPEND'), false);
});

test('S5-B8 one start both import files exist before the commit, and a certain refusal or a file fault removes the row', async () => {
  const world = setupExecute();
  const events = [];
  const originalTransaction = world.database.transaction.bind(world.database);
  world.database.transaction = async (work) => {
    events.push('begin');
    try {
      return await originalTransaction(work);
    } finally {
      events.push('end');
    }
  };
  world.store.hook = (path) => {
    events.push(`store:${path}`);
  };
  const answer = await world.execute();
  const beginIndexes = events
    .map((event, index) => (event === 'begin' ? index : -1))
    .filter((index) => index >= 0);
  assert.equal(beginIndexes.length, 2);
  const writeBegin = beginIndexes[1];
  const usersAt = events.findIndex((event) =>
    event.endsWith(importUsersPath(answer.receipt.jobId)),
  );
  const notRunAt = events.findIndex((event) =>
    event.endsWith(importNotRunPath(answer.receipt.jobId)),
  );
  const configAt = events.findIndex((event) =>
    event.endsWith(jobConfigPath(answer.receipt.jobId)),
  );
  assert.ok(usersAt > -1 && usersAt < writeBegin);
  assert.ok(notRunAt > -1 && notRunAt < writeBegin);
  assert.ok(configAt > writeBegin);

  const definite = setupExecute({
    startThrows: new OrchestrationStartError(true),
  });
  const definiteError = await rejectsWithStatus(definite.execute(), 503);
  assert.equal(reasonOf(definiteError), 'orchestration-unavailable');
  assert.equal(definite.database.abandons.length, 1);
  assert.equal(
    definite.database.abandons[0][3],
    firstCreateJobId(definite.database),
  );

  const configFault = setupExecute();
  configFault.store.hook = (path) => {
    if (
      path.endsWith('/jobConfig.json') &&
      !path.endsWith(jobConfigPath(VALIDATION_JOB))
    )
      throw new Error('The config write failed.');
  };
  const configError = await rejectsWithStatus(configFault.execute(), 503);
  assert.equal(reasonOf(configError), 'job-store-unavailable');
  assert.equal(
    configFault.database.abandons.length,
    1,
    `abandons: ${JSON.stringify(configFault.database.abandons)} queries: ${configFault.database.queries.length}`,
  );
  assert.equal(
    configFault.database.abandons[0][3],
    firstCreateJobId(configFault.database),
  );
});

test('S5-B8 one start a lost answer or a lost commit answer leaves no removal and no second start and the next Execute returns the stored receipt', async () => {
  const lostStart = setupExecute({
    startThrows: new OrchestrationStartError(false),
  });
  const startError = await rejectsWithStatus(lostStart.execute(), 503);
  assert.equal(reasonOf(startError), 'orchestration-unavailable');
  assert.equal(lostStart.database.abandons.length, 0);
  assert.equal(lostStart.starts.length, 1);
  const jobId = firstCreateJobId(lostStart.database);
  assert.equal(await lostStart.store.exists(jobConfigPath(jobId)), true);
  lostStart.setup.lockOutcomes = [
    (values, database) => executedLockAnswerFor(database),
  ];
  const receipt = await lostStart.execute();
  assert.equal(receipt.receipt.jobId, jobId);
  assert.equal(receipt.plan.state, 'executed');
  assert.equal(lostStart.starts.length, 1);
  assert.equal(lostStart.database.abandons.length, 0);

  const lostCommit = setupExecute({
    commitThrows: new Error('The COMMIT answer was lost.'),
  });
  const commitError = await rejectsWithStatus(lostCommit.execute(), 503);
  assert.equal(reasonOf(commitError), 'job-store-unavailable');
  assert.equal(lostCommit.starts.length, 0);
  const commitJob = firstCreateJobId(lostCommit.database);
  assert.equal(await lostCommit.store.exists(importUsersPath(commitJob)), true);
  assert.equal(
    await lostCommit.store.exists(importNotRunPath(commitJob)),
    true,
  );
  lostCommit.setup.commitThrows = undefined;
  lostCommit.setup.lockOutcomes = [
    (values, database) => executedLockAnswerFor(database),
  ];
  const commitReceipt = await lostCommit.execute();
  assert.equal(commitReceipt.receipt.jobId, commitJob);
  assert.equal(lostCommit.starts.length, 0);

  const failedRemoval = setupExecute({
    startThrows: new OrchestrationStartError(true),
    abandonThrows: new Error('The removal failed.'),
  });
  const removalError = await rejectsWithStatus(failedRemoval.execute(), 503);
  assert.equal(reasonOf(removalError), 'orchestration-unavailable');
  assert.equal(failedRemoval.database.abandons.length, 1);
  const removalJob = firstCreateJobId(failedRemoval.database);
  failedRemoval.setup.lockOutcomes = [
    (values, database) => executedLockAnswerFor(database),
  ];
  const removalReceipt = await failedRemoval.execute();
  assert.equal(removalReceipt.receipt.jobId, removalJob);
  assert.equal(failedRemoval.starts.length, 1);
});

test('S5-B8 one caller only user-import-execute.ts names the plan functions and starts userImportApply', async () => {
  const pattern = /\bcc\.(?:lock_import_plan|execute_import_plan)\b/;
  for (const line of [
    'SELECT cc.lock_import_plan($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result',
    'SELECT cc.execute_import_plan($1,$2,$3,$4,$5,$6,$7,$8) AS result',
  ])
    assert.equal(pattern.test(line), true, `The search catches ${line}.`);
  const appDir = fileURLToPath(new URL('../', import.meta.url));
  const production = readdirSync(appDir, { recursive: true })
    .map((name) => String(name).replaceAll('\\', '/'))
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'));
  const callers = [];
  const starters = [];
  for (const name of production) {
    const source = readFileSync(`${appDir}/${name}`, 'utf8');
    // The device import Execute names the same two SQL functions; under `US/` only the user
    // Execute names them.
    if (name.startsWith('users/') && pattern.test(source)) callers.push(name);
    if (/type:\s*'userImportApply'/.test(source)) starters.push(name);
  }
  assert.ok(
    isDeepStrictEqual(callers, ['users/user-import-execute.ts']),
    callers.join(', '),
  );
  assert.ok(
    isDeepStrictEqual(starters, ['users/user-import-execute.ts']),
    starters.join(', '),
  );
  const usersSource = readFileSync(
    new URL('./user-imports.ts', import.meta.url),
    'utf8',
  );
  assert.equal(pattern.test(usersSource), false);
  assert.equal(/\bcc\.users\b/.test(usersSource), false);
  const executeSource = readFileSync(
    new URL('./user-import-execute.ts', import.meta.url),
    'utf8',
  );
  assert.equal(pattern.test(executeSource), true);
});

test('S5-B8 one list every user of 50,000 stands in jobConfig.json, recorded, and importUsers.json in one order', async () => {
  const users = [];
  const entries = new Map();
  for (let index = 0; index < USER_IMPORT_EXECUTE_LIMITS.users; index += 1) {
    const userId = `user-${index}`;
    const row = validatedRow(index + 2, [
      attrChange('Team', 'dept', 'sales', 'design'),
    ]);
    entries.set(userId, row);
    users.push(userId);
  }
  const rows = [{ batch: 0, entries }];
  const live = new Map();
  for (const userId of users)
    live.set(userId, {
      orgUnitPath: '/Students',
      primaryEmail: `user${Number(userId.slice('user-'.length)) + 2}@example.org`,
      fullName: `User ${Number(userId.slice('user-'.length)) + 2}`,
      suspended: false,
      archived: false,
      customSchemas: { Team: { dept: 'sales' } },
    });
  const world = setupExecute({ rows, live });
  const answer = await world.execute();
  assert.equal(answer.receipt.userCount, 50_000);
  assert.equal(answer.notRunCount, 0);
  const jobId = answer.receipt.jobId;
  const config = configOf(world, jobId);
  const configIds = config.data.users.map((item) => Object.keys(item)[0]);
  const recordedIds = Object.keys(config.data.recorded);
  const readBack = await readUserImportUsers(world.store, jobId);
  const importedIds = readBack.users.map((entry) => entry.userId);
  assert.equal(configIds.length, 50_000);
  assert.ok(isDeepStrictEqual(configIds, users), 'config order');
  assert.ok(isDeepStrictEqual(recordedIds, users), 'recorded order');
  assert.ok(isDeepStrictEqual(importedIds, users), 'importUsers order');
  assert.equal(importedIds[0], 'user-0');
  assert.equal(importedIds[49_999], 'user-49999');
  assert.equal(importedIds[25_000], 'user-25000');
  assert.equal(readBack.users[49_999].changes, 1);
  assert.equal(config.data.users[49_999]['user-49999'].row, 50_001);
  assert.ok(
    isDeepStrictEqual(config.data.recorded['user-49999'], {
      orgUnitPath: '/Students',
      name: 'User 50001',
    }),
  );
  assert.equal(world.starts.length, 1);
});

test('S5-B8 one list the import file sources yield at most one piece per 256 KiB and both files equal the expected JSON', async () => {
  const count = 10_000;
  const runningEntries = new Map();
  const skippedEntries = new Map();
  const live = new Map();
  const running = [];
  const skipped = [];
  for (let index = 0; index < count; index += 1) {
    const userId = `run-${index}`;
    const row = index + 2;
    runningEntries.set(
      userId,
      validatedRow(row, [attrChange('Team', 'dept', 'sales', 'design')]),
    );
    live.set(userId, {
      orgUnitPath: '/Students',
      primaryEmail: `run${row}@example.org`,
      fullName: `User ${row}`,
      suspended: false,
      archived: false,
      customSchemas: { Team: { dept: 'sales' } },
    });
    running.push({ userId, userName: `User ${row}` });
  }
  for (let index = 0; index < count; index += 1) {
    const userId = `skip-${index}`;
    const row = index + 10_002;
    skippedEntries.set(
      userId,
      validatedRow(row, [attrChange('Team', 'dept', 'sales', 'design')]),
    );
    live.set(userId, {
      orgUnitPath: '/Students',
      primaryEmail: `skip${row}@example.org`,
      fullName: `Skipped ${row}`,
      suspended: false,
      archived: false,
      customSchemas: { Team: { dept: 'design' } },
    });
    skipped.push({ batch: 1, row, reason: 'no-change-needed' });
  }
  const world = setupExecute({
    rows: [
      { batch: 0, entries: runningEntries },
      { batch: 1, entries: skippedEntries },
    ],
    live,
  });
  const pieces = new Map();
  const baseWrite = world.store.write.bind(world.store);
  world.store.write = async (path, source, maxBytes) => {
    const sizes = [];
    const tracked = (async function* () {
      if (source instanceof Uint8Array) {
        sizes.push(source.byteLength);
        yield source;
        return;
      }
      for await (const chunk of source) {
        sizes.push(chunk.byteLength);
        yield chunk;
      }
    })();
    const result = await baseWrite(path, tracked, maxBytes);
    pieces.set(path, sizes);
    return result;
  };
  const answer = await world.execute();
  assert.equal(answer.receipt.userCount, 10_000);
  assert.equal(answer.notRunCount, 10_000);
  const jobId = answer.receipt.jobId;
  const expectedUsers = `{"version":1,"notRun":10000,"users":[${running
    .map((entry) =>
      JSON.stringify({
        userId: entry.userId,
        userName: entry.userName,
        changes: 1,
      }),
    )
    .join(',')}]}\n`;
  const expectedNotRun = `{"version":1,"rows":[${skipped
    .map((entry) => JSON.stringify(entry))
    .join(',')}]}\n`;
  for (const [path, expected] of [
    [importUsersPath(jobId), expectedUsers],
    [importNotRunPath(jobId), expectedNotRun],
  ]) {
    assert.ok(
      world.store.files.get(path)?.equals(Buffer.from(expected, 'utf8')),
      `bytes of ${path}`,
    );
    const sizes = pieces.get(path) ?? [];
    const total = Buffer.byteLength(expected, 'utf8');
    assert.ok(total > 256 * 1024, 'the fixture spans several pieces');
    assert.ok(
      sizes.length <= Math.ceil(total / 262_144) + 1,
      `pieces of ${path}: ${sizes.length} for ${total} bytes`,
    );
    for (const size of sizes.slice(0, -1))
      assert.ok(size >= 262_144, `piece of ${path} has ${size} bytes`);
  }
});

test('S5-B8 limits 50,001 users answer 413 and write no file, row, or start', async () => {
  const entries = new Map();
  const live = new Map();
  for (
    let index = 0;
    index < USER_IMPORT_EXECUTE_LIMITS.users + 1;
    index += 1
  ) {
    const userId = `user-${index}`;
    entries.set(
      userId,
      validatedRow(index + 2, [attrChange('Team', 'dept', 'sales', 'design')]),
    );
    live.set(userId, {
      orgUnitPath: '/Students',
      primaryEmail: `user${index + 2}@example.org`,
      fullName: `User ${index + 2}`,
      suspended: false,
      archived: false,
      customSchemas: { Team: { dept: 'sales' } },
    });
  }
  const world = setupExecute({
    rows: [{ batch: 0, entries }],
    live,
  });
  const error = await rejectsWithStatus(world.execute(), 413);
  assert.equal(reasonOf(error), 'selection-too-large');
  assert.equal(world.store.writes.length, 0);
  assert.equal(world.starts.length, 0);
  assert.equal(
    world.database.queries.some((entry) =>
      entry.text.includes('cc.create_job'),
    ),
    false,
  );
  assert.equal(
    world.database.queries.some((entry) =>
      entry.text.includes('cc.execute_import_plan'),
    ),
    false,
  );
});

test('S5-B8 limits changes 250,000 run and one more change answers 413 with no file, row, or start', async () => {
  const fields = Array.from({ length: 100 }, (_, index) => `f${index}`);
  const categories = [
    category(
      'Team',
      'etag-1',
      fields.map((fieldName) => ({
        fieldName,
        fieldType: 'STRING',
        multiValued: false,
      })),
    ),
  ];
  const changesFor = () =>
    fields.map((fieldName) => attrChange('Team', fieldName, 'sales', 'design'));
  const liveOf = (userId) => {
    const team = {};
    for (const fieldName of fields) team[fieldName] = 'sales';
    return {
      orgUnitPath: '/Students',
      primaryEmail: `${userId}@example.org`,
      fullName: `Name ${userId}`,
      suspended: false,
      archived: false,
      customSchemas: { Team: team },
    };
  };
  const worldOf = (count, lastChanges = 100) => {
    const entries = new Map();
    const live = new Map();
    for (let index = 0; index < count; index += 1) {
      const userId = `user-${index}`;
      const changes =
        index === count - 1 && lastChanges !== 100
          ? fields
              .slice(0, lastChanges)
              .map((fieldName) =>
                attrChange('Team', fieldName, 'sales', 'design'),
              )
          : changesFor();
      entries.set(userId, validatedRow(index + 2, changes));
      live.set(userId, liveOf(userId));
    }
    return setupExecute({
      rows: [{ batch: 0, entries }],
      live,
      categories,
      options: optionsOf(categories),
    });
  };
  const atLimit = worldOf(2500);
  const answer = await atLimit.execute();
  assert.equal(answer.receipt.userCount, 2500);
  assert.equal(answer.notRunCount, 0);
  assert.equal(atLimit.starts.length, 1);

  // 2,500 users with 100 changes each hold 250,000 changes; one more change on a new row is
  // 250,001 changes.
  const above = worldOf(2501, 1);
  const error = await rejectsWithStatus(above.execute(), 413);
  assert.equal(reasonOf(error), 'selection-too-large');
  assert.equal(above.store.writes.length, 0);
  assert.equal(above.starts.length, 0);
  assert.equal(
    above.database.queries.some((entry) =>
      entry.text.includes('cc.create_job'),
    ),
    false,
  );
});

test('S5-B8 limits bytes the exact whole file passes and one byte more refuses under default and narrow settings', async () => {
  const categories = [
    category('Team', 'etag-1', [
      { fieldName: 'dept', fieldType: 'STRING', multiValued: false },
    ]),
  ];
  const options = optionsOf(categories);
  const count = 10_000;
  const current = 'c'.repeat(500);
  const emptyDataBytes = Buffer.byteLength(
    JSON.stringify({ users: [], recorded: {} }),
    'utf8',
  );
  for (const [profile, batchSize, roundSize] of [
    ['default settings 500/250', 500, 250],
    ['narrow settings 7/2', 7, 2],
  ]) {
    const probe = setupExecute({ categories, options, batchSize, roundSize });
    const frameBytes = probe.jobStart.jobConfigBytes(
      {
        session: probe.session,
        customerId: CUSTOMER,
        type: 'userImportApply',
        options: {
          roundSize,
          fields: [
            {
              schemaName: 'Team',
              fieldName: 'dept',
              fieldType: 'STRING',
              multiValued: false,
            },
          ],
        },
        data: {},
        dataParts: { byteLength: 0 },
        targetCount: count,
        action: 'apply-user-import',
        targetOrgUnitPaths: ['/Students'],
        correlationId: CORRELATION,
      },
      '1970-01-01T00:00:00.000Z',
      batchSize,
    );
    const bytesFor = (names) => {
      let itemBytes = 0;
      let recordedBytes = 0;
      for (let index = 0; index < count; index += 1) {
        const userId = `user-${index}`;
        const row = validatedRow(
          index + 2,
          [attrChange('Team', 'dept', current, 'd')],
          { userName: names[index] },
        );
        itemBytes += Buffer.byteLength(
          JSON.stringify({
            [userId]: {
              row: row.row,
              primaryEmail: row.primaryEmail,
              changes: row.changes,
            },
          }),
          'utf8',
        );
        recordedBytes += Buffer.byteLength(
          `${JSON.stringify(userId)}:${JSON.stringify({
            orgUnitPath: row.orgUnitPath,
            name: row.userName,
          })}`,
          'utf8',
        );
      }
      return (
        frameBytes +
        emptyDataBytes +
        itemBytes +
        recordedBytes +
        2 * (count - 1)
      );
    };
    const base = bytesFor(Array.from({ length: count }, () => ''));
    const need = USER_IMPORT_EXECUTE_LIMITS.bytes - base;
    const each = Math.floor(need / count);
    const rest = need % count;
    assert.ok(each >= 0 && each + 1 <= 4096, profile);
    const namesAtLimit = Array.from({ length: count }, (_, index) =>
      'n'.repeat(each + (index < rest ? 1 : 0)),
    );
    assert.equal(
      bytesFor(namesAtLimit),
      USER_IMPORT_EXECUTE_LIMITS.bytes,
      profile,
    );

    const worldOf = (names) => {
      const entries = new Map();
      const live = new Map();
      for (let index = 0; index < count; index += 1) {
        const userId = `user-${index}`;
        const row = validatedRow(
          index + 2,
          [attrChange('Team', 'dept', current, 'd')],
          { userName: names[index] },
        );
        entries.set(userId, row);
        live.set(userId, {
          orgUnitPath: '/Students',
          primaryEmail: row.primaryEmail,
          fullName: names[index],
          suspended: false,
          archived: false,
          customSchemas: { Team: { dept: current } },
        });
      }
      return setupExecute({
        rows: [{ batch: 0, entries }],
        live,
        categories,
        options,
        batchSize,
        roundSize,
      });
    };
    const atLimit = worldOf(namesAtLimit);
    const answer = await atLimit.execute();
    assert.equal(answer.receipt.userCount, count, profile);
    const configText = atLimit.store.text(jobConfigPath(answer.receipt.jobId));
    assert.equal(
      Buffer.byteLength(configText, 'utf8'),
      USER_IMPORT_EXECUTE_LIMITS.bytes,
      profile,
    );

    const namesAbove = namesAtLimit.slice();
    const at = namesAbove.findIndex((name) => name.length < 4096);
    assert.ok(at >= 0, profile);
    namesAbove[at] = `${namesAbove[at]}n`;
    assert.equal(
      bytesFor(namesAbove),
      USER_IMPORT_EXECUTE_LIMITS.bytes + 1,
      profile,
    );
    const above = worldOf(namesAbove);
    const error = await rejectsWithStatus(above.execute(), 413);
    assert.equal(reasonOf(error), 'selection-too-large', profile);
    assert.equal(above.store.writes.length, 0, profile);
    assert.equal(above.starts.length, 0, profile);
    assert.equal(
      above.database.queries.some((entry) =>
        entry.text.includes('cc.create_job'),
      ),
      false,
      profile,
    );
  }
});

/** The 10,000-user fixture whose whole jobConfig is 41,943,040 bytes at settings 500 and 250. */
function exactCap10k() {
  const categories = [
    category('Team', 'etag-1', [
      { fieldName: 'dept', fieldType: 'STRING', multiValued: false },
    ]),
  ];
  const options = optionsOf(categories);
  const count = 10_000;
  const current = 'c'.repeat(500);
  const emptyDataBytes = Buffer.byteLength(
    JSON.stringify({ users: [], recorded: {} }),
    'utf8',
  );
  const batchSize = 500;
  const roundSize = 250;
  const probe = setupExecute({ categories, options, batchSize, roundSize });
  const frameBytes = probe.jobStart.jobConfigBytes(
    {
      session: probe.session,
      customerId: CUSTOMER,
      type: 'userImportApply',
      options: {
        roundSize,
        fields: [
          {
            schemaName: 'Team',
            fieldName: 'dept',
            fieldType: 'STRING',
            multiValued: false,
          },
        ],
      },
      data: {},
      dataParts: { byteLength: 0 },
      targetCount: count,
      action: 'apply-user-import',
      targetOrgUnitPaths: ['/Students'],
      correlationId: CORRELATION,
    },
    '1970-01-01T00:00:00.000Z',
    batchSize,
  );
  const bytesFor = (names) => {
    let itemBytes = 0;
    let recordedBytes = 0;
    for (let index = 0; index < count; index += 1) {
      const userId = `user-${index}`;
      const row = validatedRow(
        index + 2,
        [attrChange('Team', 'dept', current, 'd')],
        { userName: names[index] },
      );
      itemBytes += Buffer.byteLength(
        JSON.stringify({
          [userId]: {
            row: row.row,
            primaryEmail: row.primaryEmail,
            changes: row.changes,
          },
        }),
        'utf8',
      );
      recordedBytes += Buffer.byteLength(
        `${JSON.stringify(userId)}:${JSON.stringify({
          orgUnitPath: row.orgUnitPath,
          name: row.userName,
        })}`,
        'utf8',
      );
    }
    return (
      frameBytes + emptyDataBytes + itemBytes + recordedBytes + 2 * (count - 1)
    );
  };
  const base = bytesFor(Array.from({ length: count }, () => ''));
  const need = USER_IMPORT_EXECUTE_LIMITS.bytes - base;
  const each = Math.floor(need / count);
  const rest = need % count;
  const namesAtLimit = Array.from({ length: count }, (_, index) =>
    'n'.repeat(each + (index < rest ? 1 : 0)),
  );
  assert.equal(bytesFor(namesAtLimit), USER_IMPORT_EXECUTE_LIMITS.bytes);
  const worldOf = () => {
    const entries = new Map();
    const live = new Map();
    for (let index = 0; index < count; index += 1) {
      const userId = `user-${index}`;
      const row = validatedRow(
        index + 2,
        [attrChange('Team', 'dept', current, 'd')],
        { userName: namesAtLimit[index] },
      );
      entries.set(userId, row);
      live.set(userId, {
        orgUnitPath: '/Students',
        primaryEmail: row.primaryEmail,
        fullName: namesAtLimit[index],
        suspended: false,
        archived: false,
        customSchemas: { Team: { dept: current } },
      });
    }
    return setupExecute({
      rows: [{ batch: 0, entries }],
      live,
      categories,
      options,
      batchSize,
      roundSize,
    });
  };
  return { categories, options, count, batchSize, roundSize, worldOf };
}

/** A pool over the fake database that records whether a client held the session lock at release. */
function poolOverFakeDatabase(fake, options = {}) {
  const statements = [];
  const idle = [];
  const destroyed = [];
  const pool = {
    async query(text, values) {
      statements.push({ where: 'pool', text, values });
      return await fake.query(text, values);
    },
    async connect() {
      let held = false;
      const client = {
        get held() {
          return held;
        },
        async query(text, values = []) {
          statements.push({ where: 'client', text, values });
          if (text.includes('pg_advisory_lock(')) {
            if (options.lockThrows) throw options.lockThrows;
            held = true;
            return { rows: [] };
          }
          if (text.includes('pg_advisory_unlock(')) {
            if (options.unlockThrows) throw options.unlockThrows;
            held = false;
            return { rows: [{ pg_advisory_unlock: true }] };
          }
          if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK')
            return { rows: [] };
          return await fake.query(text, values);
        },
        release(error) {
          if (error) destroyed.push({ error, held });
          else idle.push({ held });
        },
      };
      return client;
    },
  };
  return { pool, statements, idle, destroyed };
}

test('S5-B8 limits a settings change between build and write refuses before either import file', async () => {
  // Control: the exact limit passes under the settings of the build.
  const fixture = exactCap10k();
  const control = fixture.worldOf();
  const answer = await control.execute();
  assert.equal(answer.receipt.userCount, fixture.count);
  assert.equal(
    Buffer.byteLength(
      control.store.text(jobConfigPath(answer.receipt.jobId)),
      'utf8',
    ),
    USER_IMPORT_EXECUTE_LIMITS.bytes,
  );
  assert.equal(control.starts.length, 1);

  // A settings save between the build and the write transaction widens `batchSize` from three
  // digits to four, so the exact-limit input no longer fits. The near-limit path checks under the
  // session lock before it writes either import file.
  const changed = fixture.worldOf();
  const originalTransaction = changed.database.transaction.bind(
    changed.database,
  );
  changed.database.transaction = async (work, transactionOptions) => {
    if (changed.database.txCount === 1) changed.setup.batchSize = 1000;
    return await originalTransaction(work, transactionOptions);
  };
  const error = await rejectsWithStatus(changed.execute(), 413);
  assert.equal(reasonOf(error), 'selection-too-large');
  assert.equal(changed.store.writes.length, 0);
  assert.equal(changed.starts.length, 0);
  assert.equal(
    changed.database.queries.some((entry) =>
      entry.text.includes('cc.create_job'),
    ),
    false,
  );
  assert.equal(
    changed.database.queries.some((entry) =>
      entry.text.includes('cc.execute_import_plan'),
    ),
    false,
  );
});

test('S5-B8 one start an unlock error after commit answers 503 with no start and keeps the receipt', async () => {
  const fixture = exactCap10k();
  const world = fixture.worldOf();
  const state = poolOverFakeDatabase(world.database, {
    unlockThrows: new Error('unlock answer lost'),
  });
  const database = new DatabaseService({ deployment: undefined });
  database.pool = state.pool;
  const service = new UserImportExecute(database, world.jobStart, world.store, {
    clock: () => NOW,
  });
  const run = (target) =>
    target.execute(
      world.session,
      world.current,
      'IMP-001',
      world.request,
      CORRELATION,
    );

  // The write commits, then the unlock fails. No start leaves, no jobConfig is written, and the
  // client is discarded with the lock still held at release.
  const error = await rejectsWithStatus(run(service), 503);
  assert.equal(reasonOf(error), 'job-store-unavailable');
  assert.equal(world.starts.length, 0);
  const createdJob = firstCreateJobId(world.database);
  assert.ok(createdJob, 'The committed transaction created the job row.');
  assert.equal(
    world.database.queries.some((entry) =>
      entry.text.includes('cc.execute_import_plan'),
    ),
    true,
  );
  assert.equal(world.store.files.has(jobConfigPath(createdJob)), false);
  assert.equal(world.store.files.has(importUsersPath(createdJob)), true);
  assert.equal(world.store.files.has(importNotRunPath(createdJob)), true);
  assert.equal(state.destroyed.length, 1);
  assert.equal(state.destroyed[0].held, true);
  assert.equal(
    state.idle.some((entry) => entry.held),
    false,
  );

  // The next Execute reads the stored receipt. It starts nothing and keeps the one job row.
  world.setup.lockOutcomes = [
    {
      outcome: 'executed',
      plan: {
        planId: PLAN,
        revision: 2,
        state: 'executed',
        expiresAt: new Date(NOW + HOUR).toISOString(),
        changedBy: ACTOR,
        changedAt: new Date(NOW).toISOString(),
      },
      applyJob: {
        jobId: createdJob,
        displayId: 'CHG-001',
        targetCount: fixture.count,
      },
    },
  ];
  const retryState = poolOverFakeDatabase(world.database);
  database.pool = retryState.pool;
  const retry = await run(service);
  assert.equal(retry.receipt.jobId, createdJob);
  assert.equal(retry.receipt.userCount, fixture.count);
  assert.equal(retry.receipt.status, 'accepted');
  assert.equal(world.starts.length, 0);
  assert.equal(world.store.files.has(jobConfigPath(createdJob)), false);
  assert.equal(retryState.idle.length, 1);
  assert.equal(retryState.idle[0].held, false);
  assert.equal(
    world.database.queries.filter((entry) =>
      entry.text.includes('cc.create_job'),
    ).length,
    1,
  );
});

test('S5-B8 compare an intervening move, rename, and address change uses the Execute-time cache row', async () => {
  const allUnits = [
    { action: 'users:read', coverage: 'all' },
    { action: 'users:write', coverage: 'all' },
    { action: 'users:bulk-actions', coverage: 'all' },
  ];
  const rows = [
    {
      batch: 0,
      entries: new Map([
        [
          'user-1',
          validatedRow(2, [attrChange('Team', 'dept', 'sales', 'design')], {
            userName: 'Validated Name',
            primaryEmail: 'validated@example.org',
            orgUnitPath: '/Students',
          }),
        ],
        [
          'user-2',
          validatedRow(3, [attrChange('Team', 'dept', 'sales', 'design')], {
            userName: 'Validated Two',
            primaryEmail: 'validated2@example.org',
            orgUnitPath: '/Students',
          }),
        ],
      ]),
    },
  ];
  const live = new Map([
    [
      'user-1',
      {
        orgUnitPath: '/Students/Current',
        primaryEmail: 'current@example.org',
        fullName: 'Current Name',
        suspended: false,
        archived: false,
        customSchemas: { Team: { dept: 'sales' } },
      },
    ],
    [
      'user-2',
      {
        orgUnitPath: '/Students',
        primaryEmail: 'validated2@example.org',
        fullName: 'Validated Two',
        suspended: false,
        archived: false,
        customSchemas: { Team: { dept: 'sales' } },
      },
    ],
  ]);
  // All-unit coverage records the Execute-time unit, name, and address of the running user.
  const unscoped = setupExecute({
    rows,
    live,
    assetCoverage: allUnits,
  });
  const answer = await unscoped.execute();
  assert.equal(answer.receipt.userCount, 2);
  const jobId = answer.receipt.jobId;
  const config = configOf(unscoped, jobId);
  assert.equal(
    config.data.users[0]['user-1'].primaryEmail,
    'current@example.org',
  );
  assert.ok(
    isDeepStrictEqual(config.data.recorded['user-1'], {
      orgUnitPath: '/Students/Current',
      name: 'Current Name',
    }),
  );
  assert.ok(
    isDeepStrictEqual(importUsersOf(unscoped, jobId).users, [
      { userId: 'user-1', userName: 'Current Name', changes: 1 },
      { userId: 'user-2', userName: 'Validated Two', changes: 1 },
    ]),
  );
  const created = unscoped.database.queries.find((entry) =>
    entry.text.includes('cc.create_job'),
  );
  assert.ok(
    isDeepStrictEqual(created.values[7], ['/Students/Current', '/Students']),
  );
  const serialized = `${JSON.stringify(answer)}${unscoped.store.text(jobConfigPath(jobId))}${unscoped.store.text(importUsersPath(jobId))}${unscoped.store.text(importNotRunPath(jobId))}${JSON.stringify(unscoped.starts)}`;
  assert.equal(serialized.includes('Validated Name'), false);
  assert.equal(serialized.includes('validated@example.org'), false);
  assert.equal(
    serialized.includes('"user-1":{"orgUnitPath":"/Students/Current"'),
    true,
  );

  // The scoped person still compares the validated unit path: the moved user drops out and
  // neither its new unit nor its new identity reaches an answer or a file.
  const scoped = setupExecute({ rows, live });
  const scopedAnswer = await scoped.execute();
  assert.equal(scopedAnswer.receipt.userCount, 1);
  assert.equal(scopedAnswer.notRunCount, 1);
  assert.ok(
    isDeepStrictEqual(notRunOf(scoped, scopedAnswer.receipt.jobId).rows, [
      { batch: 0, row: 2, reason: 'changed-after-validation' },
    ]),
  );
  const scopedSerialized = `${JSON.stringify(scopedAnswer)}${scoped.store.text(jobConfigPath(scopedAnswer.receipt.jobId))}${scoped.store.text(importUsersPath(scopedAnswer.receipt.jobId))}${scoped.store.text(importNotRunPath(scopedAnswer.receipt.jobId))}${JSON.stringify(scoped.starts)}`;
  assert.equal(scopedSerialized.includes('/Students/Current'), false);
  assert.equal(scopedSerialized.includes('Current Name'), false);
  assert.equal(scopedSerialized.includes('current@example.org'), false);
});

test('S5-B8 not run a row without a proposal stays out in one batch and in two batches', async () => {
  const rowOne = validatedRow(2, [
    attrChange('Team', 'dept', 'sales', 'design'),
  ]);
  const rowTwo = validatedRow(3, []);
  const liveOf = (userId, row) => ({
    orgUnitPath: '/Students',
    primaryEmail: row.primaryEmail,
    fullName: row.userName,
    suspended: false,
    archived: false,
    customSchemas: { Team: { dept: 'sales' } },
  });
  const runs = [];
  for (const layout of [
    [
      {
        batch: 0,
        entries: new Map([
          ['user-1', rowOne],
          ['user-2', rowTwo],
        ]),
      },
    ],
    [
      { batch: 0, entries: new Map([['user-1', rowOne]]) },
      { batch: 1, entries: new Map([['user-2', rowTwo]]) },
    ],
  ]) {
    const live = new Map([
      ['user-1', liveOf('user-1', rowOne)],
      ['user-2', liveOf('user-2', rowTwo)],
    ]);
    const world = setupExecute({ rows: layout, live });
    const answer = await world.execute();
    assert.equal(answer.receipt.userCount, 1);
    assert.equal(answer.notRunCount, 0);
    assert.ok(
      isDeepStrictEqual(notRunOf(world, answer.receipt.jobId).rows, []),
    );
    assert.equal(importUsersOf(world, answer.receipt.jobId).notRun, 0);
    runs.push(answer);
  }
  assert.equal(runs[0].receipt.action, runs[1].receipt.action);
  assert.equal(runs[0].receipt.status, runs[1].receipt.status);
  assert.equal(runs[0].receipt.userCount, runs[1].receipt.userCount);
  assert.equal(runs[0].notRunCount, runs[1].notRunCount);
  assert.ok(isDeepStrictEqual(runs[0].plan, runs[1].plan));
});

test('S5-B8 turn an expired waiter that wakes after the release answers 503 and the limit is inclusive', async () => {
  const rows = [
    {
      batch: 0,
      entries: new Map([
        [
          'user-1',
          validatedRow(2, [attrChange('Team', 'dept', 'sales', 'design')]),
        ],
      ]),
    },
  ];
  for (const [elapsed, accepted] of [
    [25_001, false],
    [30_000, false],
    [25_000, true],
    [24_999, true],
  ]) {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const world = setupExecute({
      rows,
      startWaits: [gate],
      lockOutcomes: [
        undefined,
        undefined,
        (values, database) => executedLockAnswerFor(database),
      ],
    });
    const holder = world.execute();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const waiting = world.execute();
    world.setClock(NOW + elapsed);
    release();
    if (!accepted) {
      const error = await rejectsWithStatus(waiting, 503);
      assert.equal(reasonOf(error), 'job-store-unavailable');
      await holder;
      // The holder ran the plan test and the write transaction; the expired waiter ran none.
      assert.equal(world.database.txCount, 2);
    } else {
      const [first, second] = await Promise.all([holder, waiting]);
      assert.ok(isDeepStrictEqual(first, second));
      // The waiter ran the short plan test and answered the stored receipt.
      assert.equal(world.database.txCount, 3);
    }
    assert.equal(world.starts.length, 1);
  }
});

test('S5-B8 plan answers nothing-to-run, a missing batch, and the write-stage refusals', async () => {
  const rows = [
    {
      batch: 0,
      entries: new Map([
        [
          'user-1',
          validatedRow(2, [attrChange('Team', 'dept', 'sales', 'design')]),
        ],
      ]),
    },
  ];
  const live = new Map([
    [
      'user-1',
      {
        orgUnitPath: '/Students',
        primaryEmail: 'user2@example.org',
        fullName: 'User 2',
        suspended: false,
        archived: false,
        customSchemas: { Team: { dept: 'design' } },
      },
    ],
  ]);
  const nothing = setupExecute({ rows, live });
  const nothingError = await rejectsWithStatus(nothing.execute(), 409);
  assert.equal(reasonOf(nothingError), 'nothing-to-run');
  assert.equal(nothing.store.writes.length, 0);
  assert.equal(nothing.starts.length, 0);
  assert.equal(nothing.database.txCount, 1);
  assert.equal(
    nothing.database.queries.some((entry) =>
      entry.text.includes('cc.create_job'),
    ),
    false,
  );

  const missing = setupExecute({ rows });
  missing.store.files.delete(
    batchResultsPath(VALIDATION_JOB, EXECUTION, 'validateRows', 0),
  );
  const missingError = await rejectsWithStatus(missing.execute(), 503);
  assert.equal(reasonOf(missingError), 'job-store-unavailable');
  assert.equal(missing.store.writes.length, 0);
  assert.equal(missing.starts.length, 0);

  const planBody = {
    planId: PLAN,
    revision: 1,
    state: 'open',
    expiresAt: new Date(NOW + HOUR).toISOString(),
    changedBy: null,
    changedAt: null,
  };
  const cases = [
    [{ outcome: 'scope-changed' }, 409, 'scope-changed'],
    [{ outcome: 'conflict', plan: planBody }, 409, 'plan-conflict'],
    [
      { outcome: 'expired', plan: planBody, expiresAt: planBody.expiresAt },
      410,
      'plan-expired',
    ],
    [{ outcome: 'not-found' }, 404, 'job-not-found'],
    [{ outcome: 'forbidden' }, 403, undefined],
  ];
  for (const [outcome, status, reason] of cases) {
    const world = setupExecute({ rows, executePlanOutcome: outcome });
    const error = await rejectsWithStatus(world.execute(), status);
    if (reason !== undefined) assert.equal(reasonOf(error), reason);
    assert.equal(world.starts.length, 0);
    assert.equal(world.database.abandons.length, 0);
    const writeTx = world.database.changes;
    assert.equal(writeTx.at(-1), 'rollback');
    assert.equal(
      world.database.queries.some((entry) =>
        entry.text.includes('cc.execute_import_plan'),
      ),
      true,
    );
  }

  // The write transaction's own `cc.lock_import_plan` call refuses each outcome after the plan
  // test returned `locked`: no create, no plan write, no start, and the transaction rolls back.
  for (const [outcome, status, reason] of cases) {
    const world = setupExecute({
      rows,
      lockOutcomes: [{ outcome: 'locked', plan: planBody }, outcome],
    });
    const error = await rejectsWithStatus(world.execute(), status);
    if (reason !== undefined) assert.equal(reasonOf(error), reason);
    assert.equal(world.starts.length, 0);
    assert.equal(world.database.abandons.length, 0);
    assert.equal(world.database.changes.at(-1), 'rollback');
    assert.equal(
      world.database.queries.some((entry) =>
        entry.text.includes('cc.create_job'),
      ),
      false,
    );
    assert.equal(
      world.database.queries.some((entry) =>
        entry.text.includes('cc.execute_import_plan'),
      ),
      false,
    );
  }
});
