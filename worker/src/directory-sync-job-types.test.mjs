/**
 * Card 7c1: the `orgUnitSync` job type (design 7.2).
 *
 * The happy path runs through the real `JobStepFrame` with a temporary job root, fake readers and a
 * fake database. The handlers are also called directly for the failure and diff cases.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import {
  batchResultsPath,
  batchResultsRoundPath,
  createJobFileStore,
  resultsPath,
} from '@campus/job-files';
import {
  CredentialError,
  GoogleConnectionError,
} from '@campus/google-connection';
import {
  entityEventsChannel,
  queryGenerationKey,
} from '@campus/application-contracts';
import { JobStepFrame } from './job-steps.ts';
import { createDirectorySyncJobTypes } from './directory-sync-job-types.ts';
import { JOB_TYPES, defineJobTypes } from './job-types.ts';

const FILE_BYTES = 1_000_000;

const CUSTOMER_ID = 'C0123456';
const STAMP = '2026-12-15T10:00:00.123456+00:00';
const ACTOR_ID = '44444444-4444-4444-8444-444444444444';
const CREDENTIAL = {
  generation: 3,
  credentialId: '55555555-5555-4555-8555-555555555555',
  envelope: { ciphertext: 'wrapped' },
};
const TREE = [
  {
    orgUnitId: 'id:01',
    orgUnitPath: '/',
    name: 'District',
    parentOrgUnitId: null,
  },
  {
    orgUnitId: 'id:02',
    orgUnitPath: '/School',
    name: 'School',
    parentOrgUnitId: 'id:01',
  },
];

const CATEGORY_STAMP = STAMP;
const CATEGORY_SET = [
  {
    schemaId: 'schema-1',
    schemaName: 'StudentInfo',
    displayName: 'Student info',
    etag: 'etag-1',
    fields: [
      {
        fieldId: 'field-1',
        fieldName: 'GradeLevel',
        displayName: 'Grade level',
        fieldType: 'STRING',
        multiValued: false,
        indexed: true,
        readAccessType: 'ADMINS_AND_SELF',
        numericIndexingSpec: null,
      },
    ],
  },
  {
    schemaId: 'schema-2',
    schemaName: 'StaffInfo',
    displayName: 'Staff info',
    etag: 'etag-2',
    fields: [
      {
        fieldId: 'field-2',
        fieldName: 'HireDate',
        displayName: 'Hire date',
        fieldType: 'DATE',
        multiValued: false,
        indexed: true,
        readAccessType: 'ALL_DOMAIN_USERS',
        numericIndexingSpec: null,
      },
    ],
  },
];

const roots = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function freshStore() {
  const root = await mkdtemp(join(tmpdir(), 'directory-sync-job-'));
  roots.push(root);
  return createJobFileStore({ location: root });
}

function testFingerprint(units) {
  return createHash('sha256')
    .update(
      JSON.stringify(
        [...units].sort((left, right) =>
          left.orgUnitId < right.orgUnitId
            ? -1
            : left.orgUnitId > right.orgUnitId
              ? 1
              : 0,
        ),
      ),
    )
    .digest('hex');
}

function testCategoryFingerprint(categories) {
  return createHash('sha256')
    .update(
      JSON.stringify(
        [...categories]
          .sort((left, right) =>
            left.schemaId < right.schemaId
              ? -1
              : left.schemaId > right.schemaId
                ? 1
                : 0,
          )
          .map((category) => ({
            schemaId: category.schemaId,
            schemaName: category.schemaName,
            displayName: category.displayName,
            etag: category.etag ?? null,
            fields: category.fields,
          })),
      ),
    )
    .digest('hex');
}

function fakeDatabase({
  jobId,
  customerId = CUSTOMER_ID,
  cached = [],
  cachedCategories = [],
  credential = CREDENTIAL,
  applyAnswer = { applied: true, pathChanged: true },
  applyError = null,
  applyUserSchemaAnswer = { applied: true },
  applyUserSchemaError = null,
  credentialError = null,
  syncType = 'orgUnitSync',
  clock = STAMP,
} = {}) {
  const calls = [];
  const executions = new Map();
  const createdJobs = new Map();
  let nextExecution = 0;
  const query = async (text, values = []) => {
    calls.push({ text, values: [...values] });
    if (text.includes('JOIN cc.application_principals')) {
      return { rows: [{ actor: ACTOR_ID, version: 2 }] };
    }
    if (text.includes('cc.create_full_sync_job(')) {
      createdJobs.set(values[3], {
        type: values[4],
        batchSize: 25,
        createdAt: STAMP.replace('+00:00', 'Z'),
        requestedBy: values[0],
        correlationId: values[6],
      });
      return {
        rows: [
          {
            result: {
              jobId: values[3],
              displayId: values[4] === 'deviceFullSync' ? 'DEV-701' : 'USR-701',
              batchSize: 25,
              createdAt: STAMP.replace('+00:00', 'Z'),
            },
          },
        ],
      };
    }
    if (text.includes('FROM cc.jobs WHERE job_id=$1')) {
      if (values[0] === jobId && values[1] === customerId)
        return {
          rows: [
            {
              jobId,
              customerId,
              displayId: 'REF-701',
              type: syncType,
              configPath: `${jobId}/jobConfig.json`,
              batchSize: 10,
              createdAt: '2026-12-15T09:59:00.000Z',
            },
          ],
        };
      const followUp = createdJobs.get(values[0]);
      if (followUp && values[1] === customerId)
        return {
          rows: [
            {
              ...followUp,
              createdAt: STAMP.replace('+00:00', 'Z'),
            },
          ],
        };
      return { rows: [] };
    }
    if (text.includes('cc.job_google_credential(')) {
      if (credentialError) throw credentialError;
      return { rows: [{ result: credential }] };
    }
    if (text.includes('clock_timestamp()::text AS "now"'))
      return { rows: [{ now: clock }] };
    if (text.includes('FROM cc.org_units u WHERE u.customer_id=$1')) {
      const live = text.includes('u.removed_at IS NULL')
        ? cached.filter((row) => row.removed_at == null)
        : cached;
      return {
        rows: [{ result: live, fingerprint: testFingerprint(live) }],
      };
    }
    if (text.includes('cc.apply_org_unit_sync(')) {
      if (applyError) throw applyError;
      return { rows: [{ result: applyAnswer }] };
    }
    if (
      text.includes(
        'FROM cc.user_attribute_categories c WHERE c.customer_id=$1',
      )
    ) {
      const live = text.includes('c.removed_at IS NULL')
        ? cachedCategories.filter((row) => row.removed_at == null)
        : cachedCategories;
      return {
        rows: [
          {
            result: live,
            fingerprint: testCategoryFingerprint(live),
          },
        ],
      };
    }
    if (text.includes('cc.apply_user_schema_sync(')) {
      if (applyUserSchemaError) throw applyUserSchemaError;
      const answer =
        typeof applyUserSchemaAnswer === 'function'
          ? applyUserSchemaAnswer(values)
          : { ...applyUserSchemaAnswer };
      if (
        answer !== null &&
        typeof answer === 'object' &&
        answer.applied === true &&
        answer.baselineFingerprint === undefined
      )
        answer.baselineFingerprint = values[4];
      return { rows: [{ result: answer }] };
    }
    if (text.includes('cc.begin_job_execution(')) {
      nextExecution += 1;
      const executionId =
        nextExecution === 1
          ? '66666666-6666-4666-8666-666666666666'
          : randomUUID();
      const steps = values[4].map((name) => ({
        name,
        status: 'pending',
      }));
      executions.set(executionId, {
        executionId,
        jobId,
        status: 'running',
        cancelRequested: false,
        startedAt: STAMP,
        steps,
      });
      return {
        rows: [
          {
            result: {
              executionId,
              number: nextExecution,
              folderPath: `${jobId}/${executionId}`,
            },
          },
        ],
      };
    }
    if (text.includes('cc.read_job_execution(')) {
      const executionId = values[1];
      const execution = executions.get(executionId);
      if (!execution) return { rows: [{ result: null }] };
      return {
        rows: [
          {
            result: {
              ...execution,
              steps: execution.steps.map((step) => ({ ...step })),
            },
          },
        ],
      };
    }
    if (text.includes('cc.claim_job_execution_single(')) {
      const execution = executions.get(values[1]);
      const step = execution?.steps.find((entry) => entry.name === values[2]);
      if (!step) return { rows: [{ result: { outcome: 'stale' } }] };
      if (step.status === 'succeeded' || step.status === 'failed')
        return { rows: [{ result: { outcome: 'done' } }] };
      step.status = 'running';
      return { rows: [{ result: { outcome: 'started' } }] };
    }
    if (text.includes('cc.finish_job_execution_step(')) {
      const execution = executions.get(values[1]);
      const step = execution?.steps.find((entry) => entry.name === values[2]);
      if (step) step.status = values[3];
      return { rows: [{ result: { outcome: values[3] } }] };
    }
    if (text.includes('cc.finalize_job_execution(')) {
      const execution = executions.get(values[1]);
      if (execution) execution.status = values[2];
      return {
        rows: [
          {
            result: execution ? { status: values[2] } : {},
          },
        ],
      };
    }
    if (text.includes('cc.follow_up_row(') || text.includes('FROM cc.jobs'))
      return { rows: [] };
    throw new Error(`unexpected fake query: ${text}`);
  };
  return {
    calls,
    executions,
    createdJobs,
    query,
    transaction: async (work) => await work({ query }),
  };
}

/** RFC 4122 version 5 over the DNS namespace: the derived ID of one follow-up job. */
function expectedFollowUpId(executionId, type) {
  const namespace = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');
  const bytes = createHash('sha1')
    .update(namespace)
    .update(`${executionId}:${type}`)
    .digest();
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function fakeDirectory({
  reader,
  cipher,
  categories,
  cache,
  definitionOptions,
} = {}) {
  const readerCalls = [];
  const categoryCalls = [];
  const cacheCalls = { increment: [], publish: [] };
  const openCalls = [];
  const cipherCalls = [];
  const database =
    definitionOptions?.database ??
    fakeDatabase({ jobId: definitionOptions?.jobId });
  const types = new Map(
    createDirectorySyncJobTypes({
      database,
      cipher: {
        async open(envelope, options) {
          cipherCalls.push({ envelope, options });
          if (cipher) return await cipher(envelope, options);
          return { accessToken: 'fake-token' };
        },
      },
      reader: {
        async readOrgUnitTree(...args) {
          readerCalls.push(args);
          if (reader) return await reader(...args);
          return TREE;
        },
      },
      categories: {
        async categories(...args) {
          categoryCalls.push(args);
          if (categories) return await categories(...args);
          return CATEGORY_SET;
        },
      },
      cache: {
        async increment(key) {
          cacheCalls.increment.push(key);
          if (cache?.increment) return await cache.increment(key);
        },
        async publish(channel, message) {
          cacheCalls.publish.push({ channel, message });
          if (cache?.publish) return await cache.publish(channel, message);
        },
      },
      log: () => undefined,
    }).map((entry) => [entry.type, entry]),
  );
  return {
    types,
    database,
    readerCalls,
    categoryCalls,
    cacheCalls,
    openCalls,
    cipherCalls,
  };
}

function definitionFor(types) {
  const definition = Array.isArray(types)
    ? types.find((entry) => entry.type === 'orgUnitSync')
    : types.get('orgUnitSync');
  assert.ok(definition, 'orgUnitSync type is registered');
  return definition;
}

function userSchemaDefinitionFor(types) {
  const definition = Array.isArray(types)
    ? types.find((entry) => entry.type === 'userSchemaSync')
    : types.get('userSchemaSync');
  assert.ok(definition, 'userSchemaSync type is registered');
  return definition;
}

function directContext(store, overrides = {}) {
  return {
    customerId: CUSTOMER_ID,
    jobId: overrides.jobId ?? '11111111-1111-4111-8111-111111111111',
    executionId: overrides.executionId ?? randomUUID(),
    correlationId: '33333333-3333-4333-8333-333333333333',
    batchSize: 10,
    options: {},
    data: { orgUnits: [] },
    store,
    signal: new AbortController().signal,
    log: () => undefined,
    cancelRequested: false,
    round: 1,
    attempt: 0,
    ...overrides,
  };
}

async function writeListing(store, jobId, executionId, units, observedAt) {
  const success = units.map((unit) => ({
    [unit.orgUnitId]: {
      orgUnitPath: unit.orgUnitPath,
      name: unit.name,
      parentOrgUnitId: unit.parentOrgUnitId,
    },
  }));
  await store.writeJson(
    batchResultsPath(jobId, executionId, 'listFromApi', 0),
    { success, failure: [] },
    FILE_BYTES,
  );
  await store.writeJson(
    batchResultsRoundPath(jobId, executionId, 'listFromApi', 0, 1),
    {
      round: 1,
      success,
      failure: [],
      next: null,
      cursor: { observedAt },
    },
    FILE_BYTES,
  );
}

test('the orgUnitSync definition has one listing head, no batched step, and the aggregate write tail', () => {
  const types = createDirectorySyncJobTypes({
    database: { query: async () => ({ rows: [] }) },
    cipher: { open: async () => ({}) },
    reader: { readOrgUnitTree: async () => [] },
    log: () => undefined,
  });
  assert.deepEqual(
    types.map((entry) => entry.type),
    ['orgUnitSync', 'userSchemaSync'],
  );
  const definition = definitionFor(types);
  assert.equal(definition.type, 'orgUnitSync');
  assert.equal(definition.dataKey, 'orgUnits');
  assert.deepEqual(definition.head, ['listFromApi']);
  assert.deepEqual(definition.steps, []);
  assert.deepEqual(definition.tail, [
    'aggregateDataset',
    'updateEntityCacheAggregate',
  ]);
  assert.equal(definition.resultStep, 'updateEntityCacheAggregate');
  assert.equal(definition.appliedStep, 'updateEntityCacheAggregate');
  assert.equal(typeof definition.failureCode, 'function');
  assert.equal(typeof definition.followUps, 'function');
  assert.deepEqual(Object.keys(definition.handlers).sort(), [
    'aggregateDataset',
    'listFromApi',
    'updateEntityCacheAggregate',
  ]);
});

test('the real frame runs listFromApi, aggregateDataset, updateEntityCacheAggregate and finalize with no batch', async () => {
  const store = await freshStore();
  const jobId = '11111111-1111-4111-8111-111111111111';
  const database = fakeDatabase({
    jobId,
    cached: [],
    applyAnswer: { applied: true, pathChanged: true },
  });
  const { types, cipherCalls, readerCalls } = fakeDirectory({
    definitionOptions: { database, jobId },
  });
  await store.writeJson(
    `${jobId}/jobConfig.json`,
    {
      type: 'orgUnitSync',
      createdBy: ACTOR_ID,
      createdOn: '2026-12-15T09:59:00.000Z',
      options: {},
      data: { orgUnits: [] },
      jobId,
      customerId: CUSTOMER_ID,
      batchSize: 10,
      correlationId: '33333333-3333-4333-8333-333333333333',
    },
    1_000_000,
  );
  const frame = new JobStepFrame({ database, store, types });
  const base = {
    jobId,
    customerId: CUSTOMER_ID,
    correlationId: '33333333-3333-4333-8333-333333333333',
  };
  const begun = await frame.run(
    { step: 'begin', ...base, kestraExecutionId: 'kestra-1' },
    new AbortController().signal,
  );
  const { executionId } = begun;
  assert.deepEqual(begun.head, ['listFromApi']);
  assert.deepEqual(
    await frame.run(
      { step: 'listFromApi', ...base, executionId, attempt: 0 },
      new AbortController().signal,
    ),
    { outcome: 'succeeded' },
  );
  assert.equal(readerCalls.length, 1);
  assert.equal(readerCalls[0][1], CUSTOMER_ID);
  assert.equal(cipherCalls[0].options.generation, 3);
  const split = await frame.run(
    { step: 'split', ...base, executionId },
    new AbortController().signal,
  );
  assert.deepEqual(split.batches, []);
  assert.deepEqual(split.steps, []);
  assert.deepEqual(split.tail, [
    'aggregateDataset',
    'updateEntityCacheAggregate',
  ]);
  for (const step of ['aggregateDataset', 'updateEntityCacheAggregate'])
    assert.deepEqual(
      await frame.run(
        { step, ...base, executionId, attempt: 0 },
        new AbortController().signal,
      ),
      { outcome: 'succeeded' },
    );
  const finalized = await frame.run(
    { step: 'finalize', ...base, executionId },
    new AbortController().signal,
  );
  const deviceFollowUp = expectedFollowUpId(executionId, 'deviceFullSync');
  const userFollowUp = expectedFollowUpId(executionId, 'userFullSync');
  assert.deepEqual(finalized, {
    status: 'completed',
    successCount: 2,
    failureCount: 0,
    followUpJobIds: [deviceFollowUp, userFollowUp],
  });
  assert.equal(database.createdJobs.get(deviceFollowUp).type, 'deviceFullSync');
  assert.equal(database.createdJobs.get(userFollowUp).type, 'userFullSync');
  assert.equal(database.createdJobs.get(deviceFollowUp).batchSize, 25);
  assert.equal(await store.exists(`${deviceFollowUp}/jobConfig.json`), true);
  assert.equal(await store.exists(`${userFollowUp}/jobConfig.json`), true);
  const applyCalls = database.calls.filter((call) =>
    call.text.includes('cc.apply_org_unit_sync('),
  );
  assert.equal(applyCalls.length, 1);
  assert.equal(applyCalls[0].values[0], CUSTOMER_ID);
  assert.equal(applyCalls[0].values[1], jobId);
  assert.equal(applyCalls[0].values[3], STAMP);
  assert.deepEqual(JSON.parse(applyCalls[0].values[2]), TREE);
  // The head read the tree once. The aggregate step made no Google call.
  assert.equal(readerCalls.length, 1);
  const results = await store.readJson(
    batchResultsPath(jobId, executionId, 'updateEntityCacheAggregate', 0),
    1_000_000,
  );
  assert.deepEqual(results.meta, { pathChanged: true });
  assert.equal(results.success.length, 2);
});

test('aggregateDataset sends additions, changed fields and removals only, without a Google call', async () => {
  const store = await freshStore();
  const jobId = randomUUID();
  const executionId = randomUUID();
  const database = fakeDatabase({
    jobId,
    cached: [
      {
        orgUnitId: 'id:01',
        orgUnitPath: '/',
        name: 'District',
        parentOrgUnitId: null,
      },
      {
        orgUnitId: 'id:02',
        orgUnitPath: '/Old',
        name: 'School',
        parentOrgUnitId: 'id:01',
      },
      {
        orgUnitId: 'id:03',
        orgUnitPath: '/Gone',
        name: 'Gone',
        parentOrgUnitId: 'id:01',
      },
    ],
  });
  const { types, readerCalls } = fakeDirectory({
    definitionOptions: { database, jobId },
  });
  await writeListing(store, jobId, executionId, TREE, STAMP);
  const answer = await definitionFor(types).handlers.aggregateDataset.run(
    directContext(store, { jobId, executionId }),
  );
  assert.equal(readerCalls.length, 0);
  assert.deepEqual(answer.success, [
    {
      'id:02': {
        orgUnitPath: '/School',
      },
    },
    { 'id:03': { removed: true } },
  ]);
  assert.deepEqual(answer.failure, []);
});

test('updateEntityCacheAggregate applies through cc.apply_org_unit_sync and honours the stale refusal', async () => {
  const store = await freshStore();
  const jobId = randomUUID();
  const executionId = randomUUID();
  const database = fakeDatabase({
    jobId,
    cached: [],
    applyAnswer: { applied: true, pathChanged: false },
  });
  const { types } = fakeDirectory({
    definitionOptions: { database, jobId },
  });
  await writeListing(store, jobId, executionId, TREE, STAMP);
  const context = directContext(store, { jobId, executionId });
  const handler = definitionFor(types).handlers.updateEntityCacheAggregate;
  const answer = await handler.apply([], context);
  assert.deepEqual(answer, {
    success: [
      {
        'id:01': { orgUnitPath: '/', name: 'District', parentOrgUnitId: null },
      },
      {
        'id:02': {
          orgUnitPath: '/School',
          name: 'School',
          parentOrgUnitId: 'id:01',
        },
      },
    ],
    failure: [],
    meta: { pathChanged: false },
  });
  const call = database.calls.find((entry) =>
    entry.text.includes('cc.apply_org_unit_sync('),
  );
  assert.equal(call.values[3], STAMP);
  assert.deepEqual(JSON.parse(call.values[2]), TREE);
  assert.equal(call.values[4], testFingerprint([]));

  const staleDatabase = fakeDatabase({
    jobId,
    applyAnswer: { applied: false, pathChanged: false },
  });
  const stale = fakeDirectory({
    definitionOptions: { database: staleDatabase, jobId },
  });
  const staleAnswer = await definitionFor(
    stale.types,
  ).handlers.updateEntityCacheAggregate.apply([], context);
  assert.deepEqual(staleAnswer, {
    success: [],
    failure: [],
    meta: { pathChanged: false },
  });
});

test('updateEntityCacheAggregate replays the accepted change after a lost SQL answer (R1)', async () => {
  const store = await freshStore();
  const jobId = '11111111-1111-4111-8111-111111111111';
  const prior = structuredClone(TREE);
  prior[1].orgUnitPath = '/Old';
  let storedTree = structuredClone(prior);
  const committed = new Map();
  let applyCalls = 0;
  const database = fakeDatabase({ jobId, cached: prior });
  const originalQuery = database.query.bind(database);
  database.query = async (text, values = []) => {
    if (text.includes('cc.org_unit_tree_fingerprint(')) {
      return {
        rows: [
          {
            result: structuredClone(storedTree),
            fingerprint: testFingerprint(storedTree),
          },
        ],
      };
    }
    if (text.includes('cc.apply_org_unit_sync(')) {
      applyCalls += 1;
      const key = `${values[1]}:${values[3]}`;
      if (committed.has(key)) return { rows: [{ result: committed.get(key) }] };
      const baselineFingerprint = testFingerprint(storedTree);
      if (values[4] !== baselineFingerprint)
        return {
          rows: [
            {
              result: {
                applied: false,
                pathChanged: false,
                baselineChanged: true,
              },
            },
          ],
        };
      const before = new Map(
        storedTree.map((unit) => [unit.orgUnitId, unit.orgUnitPath]),
      );
      const listed = JSON.parse(values[2]);
      const pathChanged = listed.some(
        (unit) =>
          before.has(unit.orgUnitId) &&
          before.get(unit.orgUnitId) !== unit.orgUnitPath,
      );
      storedTree = structuredClone(listed);
      const answer = {
        applied: true,
        pathChanged,
        baselineFingerprint,
      };
      committed.set(key, answer);
      if (applyCalls === 1)
        throw Object.assign(new Error('accepted apply answer lost'), {
          code: 'ECONNRESET',
        });
      return { rows: [{ result: answer }] };
    }
    return originalQuery(text, values);
  };
  const { types } = fakeDirectory({
    definitionOptions: { database, jobId },
  });
  await store.writeJson(
    `${jobId}/jobConfig.json`,
    {
      type: 'orgUnitSync',
      createdBy: ACTOR_ID,
      createdOn: '2026-12-15T09:59:00.000Z',
      options: {},
      data: { orgUnits: [] },
      jobId,
      customerId: CUSTOMER_ID,
      batchSize: 10,
      correlationId: '33333333-3333-4333-8333-333333333333',
    },
    1_000_000,
  );
  const frame = new JobStepFrame({ database, store, types });
  const base = {
    jobId,
    customerId: CUSTOMER_ID,
    correlationId: '33333333-3333-4333-8333-333333333333',
  };
  const begun = await frame.run(
    { step: 'begin', ...base, kestraExecutionId: 'kestra-1' },
    new AbortController().signal,
  );
  const { executionId } = begun;
  for (const step of ['listFromApi']) {
    await frame.run(
      { step, ...base, executionId, attempt: 0 },
      new AbortController().signal,
    );
  }
  await frame.run(
    { step: 'split', ...base, executionId },
    new AbortController().signal,
  );
  await frame.run(
    { step: 'aggregateDataset', ...base, executionId, attempt: 0 },
    new AbortController().signal,
  );
  await assert.rejects(
    () =>
      frame.run(
        {
          step: 'updateEntityCacheAggregate',
          ...base,
          executionId,
          attempt: 0,
        },
        new AbortController().signal,
      ),
    (error) => error instanceof Error && error.statusCode === 503,
  );
  assert.equal(storedTree[1].orgUnitPath, '/School');
  assert.equal(
    await store.exists(
      batchResultsPath(jobId, executionId, 'updateEntityCacheAggregate', 0),
    ),
    false,
  );
  // The durable evidence for the accepted baseline survived the lost answer.
  const evidence = await store.readJson(
    batchResultsRoundPath(
      jobId,
      executionId,
      'updateEntityCacheAggregate',
      0,
      2,
    ),
    1_000_000,
  );
  assert.equal(evidence.baselineFingerprint, testFingerprint(prior));
  assert.deepEqual(evidence.success, [{ 'id:02': { orgUnitPath: '/School' } }]);
  await frame.run(
    { step: 'updateEntityCacheAggregate', ...base, executionId, attempt: 1 },
    new AbortController().signal,
  );
  const finalized = await frame.run(
    { step: 'finalize', ...base, executionId },
    new AbortController().signal,
  );
  assert.equal(finalized.status, 'completed');
  assert.equal(finalized.successCount, 1);
  assert.equal(finalized.followUpJobIds.length, 2);
  const result = await store.readJson(
    batchResultsPath(jobId, executionId, 'updateEntityCacheAggregate', 0),
    1_000_000,
  );
  assert.equal(result.meta.pathChanged, true);
  assert.deepEqual(result.success, [{ 'id:02': { orgUnitPath: '/School' } }]);
});

test('updateEntityCacheAggregate diffs from the apply-time baseline after an interleaved publish (R3)', async () => {
  const store = await freshStore();
  const jobId = randomUUID();
  const executionId = randomUUID();
  const prior = structuredClone(TREE);
  prior[1].orgUnitPath = '/Old';
  const database = fakeDatabase({ jobId, cached: TREE });
  const originalQuery = database.query.bind(database);
  let baselineUnits = structuredClone(TREE);
  database.query = async (text, values = []) => {
    if (text.includes('cc.org_unit_tree_fingerprint(')) {
      return {
        rows: [
          {
            result: structuredClone(baselineUnits),
            fingerprint: testFingerprint(baselineUnits),
          },
        ],
      };
    }
    if (text.includes('cc.apply_org_unit_sync(')) {
      assert.equal(values[4], testFingerprint(prior));
      return {
        rows: [
          {
            result: {
              applied: true,
              pathChanged: true,
              baselineFingerprint: testFingerprint(prior),
            },
          },
        ],
      };
    }
    return originalQuery(text, values);
  };
  const { types } = fakeDirectory({
    definitionOptions: { database, jobId },
  });
  await writeListing(store, jobId, executionId, TREE, STAMP);
  const aggregate = await definitionFor(types).handlers.aggregateDataset.run(
    directContext(store, { jobId, executionId }),
  );
  assert.deepEqual(aggregate, { success: [], failure: [] });
  // Another older listing publishes /Old between aggregateDataset and the cache write.
  baselineUnits = structuredClone(prior);
  const answer = await definitionFor(
    types,
  ).handlers.updateEntityCacheAggregate.apply(
    aggregate.success,
    directContext(store, { jobId, executionId }),
  );
  assert.deepEqual(answer, {
    success: [{ 'id:02': { orgUnitPath: '/School' } }],
    failure: [],
    meta: { pathChanged: true },
  });
  const evidence = await store.readJson(
    batchResultsRoundPath(
      jobId,
      executionId,
      'updateEntityCacheAggregate',
      0,
      2,
    ),
    1_000_000,
  );
  assert.equal(evidence.baselineFingerprint, testFingerprint(prior));
  assert.deepEqual(evidence.success, [{ 'id:02': { orgUnitPath: '/School' } }]);
});

test('updateEntityCacheAggregate recomputes when the baseline changes after aggregate (R3)', async () => {
  const store = await freshStore();
  const jobId = randomUUID();
  const executionId = randomUUID();
  const prior = structuredClone(TREE);
  prior[1].orgUnitPath = '/Old';
  let storedTree = structuredClone(TREE);
  let applyCalls = 0;
  const database = fakeDatabase({ jobId, cached: TREE });
  const originalQuery = database.query.bind(database);
  database.query = async (text, values = []) => {
    if (text.includes('cc.org_unit_tree_fingerprint(')) {
      return {
        rows: [
          {
            result: structuredClone(storedTree),
            fingerprint: testFingerprint(storedTree),
          },
        ],
      };
    }
    if (text.includes('cc.apply_org_unit_sync(')) {
      applyCalls += 1;
      if (applyCalls === 1) {
        storedTree = structuredClone(prior);
        return {
          rows: [
            {
              result: {
                applied: false,
                pathChanged: false,
                baselineChanged: true,
              },
            },
          ],
        };
      }
      const baselineFingerprint = testFingerprint(storedTree);
      if (values[4] !== baselineFingerprint)
        return {
          rows: [
            {
              result: {
                applied: false,
                pathChanged: false,
                baselineChanged: true,
              },
            },
          ],
        };
      storedTree = structuredClone(TREE);
      return {
        rows: [
          {
            result: {
              applied: true,
              pathChanged: true,
              baselineFingerprint,
            },
          },
        ],
      };
    }
    return originalQuery(text, values);
  };
  const { types } = fakeDirectory({
    definitionOptions: { database, jobId },
  });
  await writeListing(store, jobId, executionId, TREE, STAMP);
  const answer = await definitionFor(
    types,
  ).handlers.updateEntityCacheAggregate.apply(
    [],
    directContext(store, { jobId, executionId }),
  );
  assert.equal(applyCalls, 2);
  assert.deepEqual(answer, {
    success: [{ 'id:02': { orgUnitPath: '/School' } }],
    failure: [],
    meta: { pathChanged: true },
  });
  // Both baseline comparisons have their own write-once evidence round.
  assert.equal(
    await store.exists(
      batchResultsRoundPath(
        jobId,
        executionId,
        'updateEntityCacheAggregate',
        0,
        2,
      ),
    ),
    true,
  );
  assert.equal(
    await store.exists(
      batchResultsRoundPath(
        jobId,
        executionId,
        'updateEntityCacheAggregate',
        0,
        3,
      ),
    ),
    true,
  );
});

test('the listing maps connection faults to the job failure codes', async () => {
  const store = await freshStore();
  const jobId = randomUUID();
  const executionId = randomUUID();
  await writeListing(store, jobId, executionId, TREE, STAMP);
  const cases = [
    [
      {
        reader: async () => {
          throw new GoogleConnectionError('not-configured');
        },
      },
      'not-configured',
    ],
    [
      {
        reader: async () => {
          throw new GoogleConnectionError('delegation-not-authorized');
        },
      },
      'delegation-not-authorized',
    ],
    [
      {
        cipher: async () => {
          throw new CredentialError('key-unavailable');
        },
      },
      'key-unavailable',
    ],
    [
      {
        credentialError: Object.assign(new Error('changed'), {
          detail: 'credential-changed',
        }),
      },
      'connection-changed',
    ],
  ];
  for (const [option, code] of cases) {
    const database = fakeDatabase({
      jobId,
      credentialError: option.credentialError ?? null,
    });
    const { types } = fakeDirectory({
      reader: option.reader,
      cipher: option.cipher,
      definitionOptions: { database, jobId },
    });
    await assert.rejects(
      definitionFor(types).handlers.listFromApi.read(
        directContext(store, { jobId, executionId }),
      ),
      (error) => error instanceof Error && error.code === code,
      code,
    );
  }
});

test('the apply maps a 22023 refusal and a credential fault, and reads no cache row', async () => {
  const store = await freshStore();
  const jobId = randomUUID();
  const executionId = randomUUID();
  await writeListing(store, jobId, executionId, TREE, STAMP);
  const context = directContext(store, { jobId, executionId });
  const refused = fakeDirectory({
    definitionOptions: {
      jobId,
      database: fakeDatabase({
        jobId,
        applyError: Object.assign(new Error('invalid'), { code: '22023' }),
      }),
    },
  });
  await assert.rejects(
    definitionFor(refused.types).handlers.updateEntityCacheAggregate.apply(
      [],
      context,
    ),
    (error) => error instanceof Error && error.code === 'invalid-response',
  );
  const changed = fakeDirectory({
    definitionOptions: {
      jobId,
      database: fakeDatabase({
        jobId,
        applyError: Object.assign(new Error('changed'), {
          detail: 'credential-changed',
        }),
      }),
    },
  });
  await assert.rejects(
    definitionFor(changed.types).handlers.updateEntityCacheAggregate.apply(
      [],
      context,
    ),
    (error) => error instanceof Error && error.code === 'connection-changed',
  );
});

test('the follow-ups answer both full syncs only when the applied meta says pathChanged', async () => {
  const store = await freshStore();
  const jobId = randomUUID();
  const executionId = randomUUID();
  const types = createDirectorySyncJobTypes({
    database: { query: async () => ({ rows: [] }) },
    cipher: { open: async () => ({}) },
    reader: { readOrgUnitTree: async () => [] },
    log: () => undefined,
  });
  const definition = definitionFor(types);
  const context = {
    customerId: CUSTOMER_ID,
    jobId,
    executionId,
    status: 'completed',
    store,
  };
  // No apply result file yet: nothing starts.
  assert.deepEqual(await definition.followUps(context), []);
  await writeApply(store, jobId, executionId, true);
  assert.deepEqual(await definition.followUps(context), [
    { type: 'deviceFullSync' },
    { type: 'userFullSync' },
  ]);
  assert.deepEqual(
    await definition.followUps({ ...context, status: 'failed' }),
    [],
  );
  await writeApply(store, jobId, randomUUID(), false);
  assert.deepEqual(await definition.followUps(context), [
    { type: 'deviceFullSync' },
    { type: 'userFullSync' },
  ]);
  const changedExecution = randomUUID();
  await store.writeJson(
    batchResultsPath(jobId, changedExecution, 'updateEntityCacheAggregate', 0),
    { success: [], failure: [], meta: { pathChanged: false } },
    FILE_BYTES,
  );
  assert.deepEqual(
    await definition.followUps({
      ...context,
      executionId: changedExecution,
    }),
    [],
  );
});

async function writeApply(store, jobId, executionId, pathChanged) {
  await store.writeJson(
    batchResultsPath(jobId, executionId, 'updateEntityCacheAggregate', 0),
    {
      success: [],
      failure: [],
      meta: { pathChanged },
    },
    1_000_000,
  );
}

test('the failure code maps interrupted, known failures and the request-failed fallback', () => {
  const types = createDirectorySyncJobTypes({
    database: { query: async () => ({ rows: [] }) },
    cipher: { open: async () => ({}) },
    reader: { readOrgUnitTree: async () => [] },
    log: () => undefined,
  });
  const code = definitionFor(types).failureCode;
  assert.equal(code('completed', []), null);
  assert.equal(code('cancelled', []), 'interrupted');
  assert.equal(
    code('failed', [{ a: { error: 'delegation-not-authorized' } }]),
    'delegation-not-authorized',
  );
  assert.equal(
    code('failed', [{ a: { error: 'unknown-code' } }]),
    'request-failed',
  );
  assert.equal(
    code('failed', [
      { a: { error: 'unknown-code' } },
      { b: { error: 'connection-changed' } },
    ]),
    'connection-changed',
  );
});

async function writeCategoryListing(
  store,
  jobId,
  executionId,
  categories,
  observedAt,
) {
  const success = categories.map((category) => ({
    [category.schemaId]: {
      schemaName: category.schemaName,
      displayName: category.displayName,
      etag: category.etag,
      fields: category.fields,
    },
  }));
  await store.writeJson(
    batchResultsPath(jobId, executionId, 'listFromApi', 0),
    { success, failure: [], meta: { observedAt } },
    FILE_BYTES,
  );
  await store.writeJson(
    batchResultsRoundPath(jobId, executionId, 'listFromApi', 0, 1),
    {
      round: 1,
      success,
      failure: [],
      next: null,
      cursor: { observedAt },
    },
    FILE_BYTES,
  );
}

function userSchemaContext(store, overrides = {}) {
  return directContext(store, {
    data: { categories: [] },
    ...overrides,
  });
}

/**
 * A fake user schema database whose stored set can change between steps. The apply simulation
 * enforces the baseline fingerprint, records the accepted decision, and can drop the first answer
 * after commit, as the real SQL function does.
 */
function fakeUserSchemaDatabase(jobId, storedRef, options = {}) {
  const database = fakeDatabase({ jobId, syncType: 'userSchemaSync' });
  const originalQuery = database.query.bind(database);
  const committed = new Map();
  let applyAttempts = 0;
  database.query = async (text, values = []) => {
    if (
      text.includes(
        'FROM cc.user_attribute_categories c WHERE c.customer_id=$1',
      )
    )
      return {
        rows: [
          {
            result: structuredClone(storedRef.stored),
            fingerprint: testCategoryFingerprint(storedRef.stored),
          },
        ],
      };
    if (text.includes('cc.apply_user_schema_sync(')) {
      applyAttempts += 1;
      if (options.beforeApply) {
        const answer = await options.beforeApply({
          values,
          storedRef,
          applyAttempts,
        });
        if (answer !== undefined) return { rows: [{ result: answer }] };
      }
      const key = `${values[1]}:${values[3]}`;
      if (committed.has(key)) return { rows: [{ result: committed.get(key) }] };
      const baselineFingerprint = testCategoryFingerprint(storedRef.stored);
      if (values[4] !== baselineFingerprint)
        return {
          rows: [{ result: { applied: false, baselineChanged: true } }],
        };
      storedRef.stored = JSON.parse(values[2]);
      const answer = { applied: true, baselineFingerprint };
      committed.set(key, answer);
      if (options.loseFirstAnswer && applyAttempts === 1)
        throw Object.assign(new Error('accepted apply answer lost'), {
          code: 'ECONNRESET',
        });
      return { rows: [{ result: answer }] };
    }
    return originalQuery(text, values);
  };
  return database;
}

async function startUserSchemaFrame({ store, database, jobId, types }) {
  await store.writeJson(
    `${jobId}/jobConfig.json`,
    {
      type: 'userSchemaSync',
      createdBy: ACTOR_ID,
      createdOn: '2026-12-15T09:59:00.000Z',
      options: {},
      data: { categories: [] },
      jobId,
      customerId: CUSTOMER_ID,
      batchSize: 10,
      correlationId: '33333333-3333-4333-8333-333333333333',
    },
    1_000_000,
  );
  const frame = new JobStepFrame({ database, store, types });
  const base = {
    jobId,
    customerId: CUSTOMER_ID,
    correlationId: '33333333-3333-4333-8333-333333333333',
  };
  const signal = new AbortController().signal;
  const begun = await frame.run(
    { step: 'begin', ...base, kestraExecutionId: 'kestra-1' },
    signal,
  );
  const { executionId } = begun;
  const request = { ...base, executionId, attempt: 0 };
  for (const step of ['listFromApi', 'split', 'aggregateDataset'])
    await frame.run({ ...request, step }, signal);
  return { frame, base, executionId, request, signal };
}

test('the userSchemaSync definition has one listing head, no batched step, and the aggregate write tail', () => {
  const types = createDirectorySyncJobTypes({
    database: { query: async () => ({ rows: [] }) },
    cipher: { open: async () => ({}) },
    reader: { readOrgUnitTree: async () => [] },
    categories: { categories: async () => [] },
    cache: { increment: async () => undefined, publish: async () => undefined },
  });
  const definition = userSchemaDefinitionFor(types);
  assert.equal(definition.type, 'userSchemaSync');
  assert.equal(definition.dataKey, 'categories');
  assert.deepEqual(definition.head, ['listFromApi']);
  assert.deepEqual(definition.steps, []);
  assert.deepEqual(definition.tail, [
    'aggregateDataset',
    'updateEntityCacheAggregate',
  ]);
  assert.equal(definition.resultStep, 'updateEntityCacheAggregate');
  assert.equal(definition.appliedStep, 'updateEntityCacheAggregate');
  assert.equal(definition.followUps, undefined);
  assert.equal(typeof definition.failureCode, 'function');
  assert.deepEqual(Object.keys(definition.handlers).sort(), [
    'aggregateDataset',
    'listFromApi',
    'updateEntityCacheAggregate',
  ]);
});

test('the real frame runs the userSchemaSync steps once and publishes one schema change', async () => {
  const store = await freshStore();
  const jobId = '11111111-1111-4111-8111-111111111111';
  const database = fakeDatabase({
    jobId,
    syncType: 'userSchemaSync',
    cachedCategories: [],
    applyUserSchemaAnswer: { applied: true },
  });
  const { types, categoryCalls, cacheCalls } = fakeDirectory({
    definitionOptions: { database, jobId },
  });
  await store.writeJson(
    `${jobId}/jobConfig.json`,
    {
      type: 'userSchemaSync',
      createdBy: ACTOR_ID,
      createdOn: '2026-12-15T09:59:00.000Z',
      options: {},
      data: { categories: [] },
      jobId,
      customerId: CUSTOMER_ID,
      batchSize: 10,
      correlationId: '33333333-3333-4333-8333-333333333333',
    },
    1_000_000,
  );
  const frame = new JobStepFrame({ database, store, types });
  const base = {
    jobId,
    customerId: CUSTOMER_ID,
    correlationId: '33333333-3333-4333-8333-333333333333',
  };
  const signal = new AbortController().signal;
  const begun = await frame.run(
    { step: 'begin', ...base, kestraExecutionId: 'kestra-1' },
    signal,
  );
  const { executionId } = begun;
  assert.deepEqual(begun.head, ['listFromApi']);
  assert.deepEqual(
    await frame.run(
      { step: 'listFromApi', ...base, executionId, attempt: 0 },
      signal,
    ),
    { outcome: 'succeeded' },
  );
  assert.equal(categoryCalls.length, 1);
  assert.equal(categoryCalls[0][1], CUSTOMER_ID);
  // G1: the listing writes no cache row and calls no apply function.
  assert.equal(
    database.calls.filter((call) =>
      call.text.includes('cc.apply_user_schema_sync('),
    ).length,
    0,
  );
  assert.equal(cacheCalls.increment.length, 0);
  const listing = await store.readJson(
    batchResultsPath(jobId, executionId, 'listFromApi', 0),
    1_000_000,
  );
  assert.deepEqual(listing.meta, { observedAt: CATEGORY_STAMP });
  assert.equal(listing.success.length, 2);
  assert.deepEqual(Object.keys(listing.success[0]), ['schema-1']);
  assert.deepEqual(Object.keys(listing.success[0]['schema-1']).sort(), [
    'displayName',
    'etag',
    'fields',
    'schemaName',
  ]);
  const split = await frame.run(
    { step: 'split', ...base, executionId },
    signal,
  );
  assert.deepEqual(split.batches, []);
  assert.deepEqual(split.steps, []);
  assert.deepEqual(split.tail, [
    'aggregateDataset',
    'updateEntityCacheAggregate',
  ]);
  assert.deepEqual(
    await frame.run(
      { step: 'aggregateDataset', ...base, executionId, attempt: 0 },
      signal,
    ),
    { outcome: 'succeeded' },
  );
  // G1: aggregateDataset made no Google call and wrote no cache row.
  assert.equal(categoryCalls.length, 1);
  assert.equal(
    database.calls.filter((call) =>
      call.text.includes('cc.apply_user_schema_sync('),
    ).length,
    0,
  );
  assert.equal(cacheCalls.increment.length, 0);
  assert.deepEqual(
    await frame.run(
      {
        step: 'updateEntityCacheAggregate',
        ...base,
        executionId,
        attempt: 0,
      },
      signal,
    ),
    { outcome: 'succeeded' },
  );
  const finalized = await frame.run(
    { step: 'finalize', ...base, executionId },
    signal,
  );
  assert.deepEqual(finalized, {
    status: 'completed',
    successCount: 2,
    failureCount: 0,
  });
  // G1: updateEntityCacheAggregate made no Google call.
  assert.equal(categoryCalls.length, 1);
  const applyCalls = database.calls.filter((call) =>
    call.text.includes('cc.apply_user_schema_sync('),
  );
  assert.equal(applyCalls.length, 1);
  assert.equal(applyCalls[0].values[0], CUSTOMER_ID);
  assert.equal(applyCalls[0].values[1], jobId);
  assert.deepEqual(JSON.parse(applyCalls[0].values[2]), CATEGORY_SET);
  assert.equal(applyCalls[0].values[3], CATEGORY_STAMP);
  // Ruling 4: one applied changed set publishes one schema change and moves the generation.
  assert.deepEqual(cacheCalls.increment, [
    queryGenerationKey('user', CUSTOMER_ID),
  ]);
  assert.deepEqual(cacheCalls.publish, [
    {
      channel: entityEventsChannel(CUSTOMER_ID),
      message: JSON.stringify({ type: 'schema-change', entityType: 'user' }),
    },
  ]);
  const results = await store.readJson(
    batchResultsPath(jobId, executionId, 'updateEntityCacheAggregate', 0),
    1_000_000,
  );
  assert.equal(results.success.length, 2);
  assert.deepEqual(results.success[0], {
    'schema-1': {
      schemaName: 'StudentInfo',
      displayName: 'Student info',
      etag: 'etag-1',
      fields: CATEGORY_SET[0].fields,
    },
  });
  assert.deepEqual(results.failure, []);
  const summary = await store.readJson(
    resultsPath(jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(summary.success, results.success);
  assert.deepEqual(summary.failure, []);
  assert.equal(summary.meta, undefined);
});

test('the userSchemaSync definition registers through defineJobTypes beside orgUnitSync once (G15)', () => {
  const types = createDirectorySyncJobTypes({
    database: { query: async () => ({ rows: [] }) },
    cipher: { open: async () => ({}) },
    reader: { readOrgUnitTree: async () => [] },
    categories: { categories: async () => [] },
    cache: { increment: async () => undefined, publish: async () => undefined },
  });
  defineJobTypes(...types);
  assert.deepEqual(
    [...JOB_TYPES.keys()].filter((key) => key === 'userSchemaSync'),
    ['userSchemaSync'],
  );
  assert.equal(JOB_TYPES.get('userSchemaSync'), userSchemaDefinitionFor(types));
  assert.equal(JOB_TYPES.get('orgUnitSync'), definitionFor(types));
});

test('userSchemaSync aggregateDataset sends changed fields and removals only, without a Google call', async () => {
  const store = await freshStore();
  const jobId = randomUUID();
  const executionId = randomUUID();
  const unchanged = structuredClone(CATEGORY_SET[0]);
  const priorChanged = {
    schemaId: 'schema-2',
    schemaName: 'StaffInfo',
    displayName: 'Old staff',
    etag: 'etag-old',
    fields: [
      {
        ...CATEGORY_SET[1].fields[0],
        fieldName: 'OldField',
        displayName: 'Old field',
      },
    ],
  };
  const gone = {
    schemaId: 'schema-3',
    schemaName: 'GoneInfo',
    displayName: 'Gone info',
    etag: 'etag-gone',
    fields: CATEGORY_SET[0].fields,
  };
  const database = fakeDatabase({
    jobId,
    syncType: 'userSchemaSync',
    cachedCategories: [unchanged, priorChanged, gone],
  });
  const { types, categoryCalls, cacheCalls } = fakeDirectory({
    definitionOptions: { database, jobId },
  });
  await writeCategoryListing(
    store,
    jobId,
    executionId,
    CATEGORY_SET,
    CATEGORY_STAMP,
  );
  const context = userSchemaContext(store, { jobId, executionId });
  const handler = userSchemaDefinitionFor(types).handlers;
  const answer = await handler.aggregateDataset.run(context);
  assert.equal(categoryCalls.length, 0);
  assert.equal(cacheCalls.increment.length, 0);
  assert.equal(
    database.calls.filter((call) =>
      call.text.includes('cc.apply_user_schema_sync('),
    ).length,
    0,
  );
  assert.deepEqual(answer.success, [
    {
      'schema-2': {
        displayName: 'Staff info',
        etag: 'etag-2',
        fields: CATEGORY_SET[1].fields,
      },
    },
    { 'schema-3': { removed: true } },
  ]);
  assert.deepEqual(answer.failure, []);
});

test('userSchemaSync updateEntityCacheAggregate publishes nothing for an unchanged set or a refused older read', async () => {
  const store = await freshStore();
  const jobId = randomUUID();
  const executionId = randomUUID();
  const unchanged = fakeDatabase({
    jobId,
    syncType: 'userSchemaSync',
    cachedCategories: CATEGORY_SET,
    applyUserSchemaAnswer: { applied: true },
  });
  const unchangedDir = fakeDirectory({
    definitionOptions: { database: unchanged, jobId },
  });
  await writeCategoryListing(
    store,
    jobId,
    executionId,
    CATEGORY_SET,
    CATEGORY_STAMP,
  );
  const context = userSchemaContext(store, { jobId, executionId });
  const handlers = userSchemaDefinitionFor(unchangedDir.types).handlers;
  const unchangedEntries = await handlers.aggregateDataset.run(context);
  assert.deepEqual(unchangedEntries.success, []);
  const unchangedAnswer = await handlers.updateEntityCacheAggregate.apply(
    unchangedEntries.success,
    context,
  );
  assert.deepEqual(unchangedAnswer, { success: [], failure: [] });
  assert.equal(
    unchanged.calls.filter((call) =>
      call.text.includes('cc.apply_user_schema_sync('),
    ).length,
    1,
  );
  assert.equal(unchangedDir.cacheCalls.increment.length, 0);
  assert.equal(unchangedDir.cacheCalls.publish.length, 0);

  const refused = fakeDatabase({
    jobId,
    syncType: 'userSchemaSync',
    cachedCategories: [],
    applyUserSchemaAnswer: { applied: false },
  });
  const refusedDir = fakeDirectory({
    definitionOptions: { database: refused, jobId },
  });
  const refusedHandlers = userSchemaDefinitionFor(refusedDir.types).handlers;
  const entries = await refusedHandlers.aggregateDataset.run(context);
  assert.equal(entries.success.length, 2);
  const refusedAnswer = await refusedHandlers.updateEntityCacheAggregate.apply(
    entries.success,
    context,
  );
  assert.deepEqual(refusedAnswer, { success: [], failure: [] });
  assert.equal(
    refused.calls.filter((call) =>
      call.text.includes('cc.apply_user_schema_sync('),
    ).length,
    1,
  );
  assert.equal(refusedDir.cacheCalls.increment.length, 0);
  assert.equal(refusedDir.cacheCalls.publish.length, 0);
});

test('the userSchemaSync frame binds the diff and publication to the accepted baseline for both interleavings (R1)', async () => {
  const base = structuredClone(CATEGORY_SET[0]);
  const make = (displayName, etag) => ({
    ...structuredClone(base),
    displayName,
    etag,
  });
  const before = make('Before', 'etag-Before');
  const listed = make('Listed', 'etag-Listed');
  const interleaved = make('Interleaved', 'etag-Interleaved');
  const run = async ({ listing, other }) => {
    const store = await freshStore();
    const jobId = randomUUID();
    const state = { stored: [structuredClone(before)] };
    const database = fakeUserSchemaDatabase(jobId, state);
    const { types, cacheCalls } = fakeDirectory({
      definitionOptions: { database, jobId },
      categories: async () => [listing],
    });
    const {
      frame,
      base: frameBase,
      executionId,
      request,
      signal,
    } = await startUserSchemaFrame({ store, database, jobId, types });
    const aggregate = await store.readJson(
      batchResultsPath(jobId, executionId, 'aggregateDataset', 0),
      1_000_000,
    );
    // Another job's write commits after aggregateDataset and before the apply step.
    state.stored = [structuredClone(other)];
    assert.deepEqual(
      await frame.run(
        { ...request, step: 'updateEntityCacheAggregate' },
        signal,
      ),
      { outcome: 'succeeded' },
    );
    const final = await frame.run(
      { step: 'finalize', ...frameBase, executionId },
      signal,
    );
    const results = await store.readJson(
      resultsPath(jobId, executionId),
      1_000_000,
    );
    return { aggregate, final, results, cacheCalls, stored: state.stored };
  };

  const changed = await run({ listing: before, other: interleaved });
  assert.deepEqual(changed.aggregate.success, []);
  assert.equal(changed.stored[0].displayName, 'Before');
  assert.deepEqual(changed.results.success, [
    { 'schema-1': { displayName: 'Before', etag: 'etag-Before' } },
  ]);
  assert.equal(changed.cacheCalls.increment.length, 1);
  assert.equal(changed.cacheCalls.publish.length, 1);
  assert.equal(changed.final.status, 'completed');
  assert.equal(changed.final.successCount, 1);

  const unchanged = await run({ listing: listed, other: listed });
  assert.deepEqual(unchanged.aggregate.success, [
    { 'schema-1': { displayName: 'Listed', etag: 'etag-Listed' } },
  ]);
  assert.equal(unchanged.stored[0].displayName, 'Listed');
  assert.deepEqual(unchanged.results.success, []);
  assert.equal(unchanged.cacheCalls.increment.length, 0);
  assert.equal(unchanged.cacheCalls.publish.length, 0);
  assert.equal(unchanged.final.status, 'completed');
  assert.equal(unchanged.final.successCount, 0);
});

test('the userSchemaSync frame replays the accepted decision after a lost SQL answer (R2)', async () => {
  const base = structuredClone(CATEGORY_SET[0]);
  const before = { ...structuredClone(base), displayName: 'Before' };
  const listed = {
    ...structuredClone(base),
    displayName: 'Listed',
    etag: 'etag-Listed',
  };
  const newer = {
    ...structuredClone(base),
    displayName: 'Newer',
    etag: 'etag-Newer',
  };
  const store = await freshStore();
  const jobId = randomUUID();
  const state = { stored: structuredClone([before]) };
  const database = fakeUserSchemaDatabase(jobId, state, {
    loseFirstAnswer: true,
  });
  const { types, cacheCalls } = fakeDirectory({
    definitionOptions: { database, jobId },
    categories: async () => [listed],
  });
  const {
    frame,
    base: frameBase,
    executionId,
    request,
    signal,
  } = await startUserSchemaFrame({ store, database, jobId, types });
  await assert.rejects(
    () => frame.run({ ...request, step: 'updateEntityCacheAggregate' }, signal),
    (error) => error instanceof Error && error.statusCode === 503,
  );
  assert.equal(state.stored[0].displayName, 'Listed');
  const evidence = await store.readJson(
    batchResultsRoundPath(
      jobId,
      executionId,
      'updateEntityCacheAggregate',
      0,
      2,
    ),
    1_000_000,
  );
  assert.equal(evidence.baselineFingerprint, testCategoryFingerprint([before]));
  // A newer observation commits before the retry.
  state.stored = structuredClone([newer]);
  assert.deepEqual(
    await frame.run(
      {
        ...request,
        step: 'updateEntityCacheAggregate',
        attempt: 1,
      },
      signal,
    ),
    { outcome: 'succeeded' },
  );
  const final = await frame.run(
    { step: 'finalize', ...frameBase, executionId },
    signal,
  );
  assert.equal(final.status, 'completed');
  assert.equal(final.successCount, 1);
  const results = await store.readJson(
    resultsPath(jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(results.success, [
    { 'schema-1': { displayName: 'Listed', etag: 'etag-Listed' } },
  ]);
  assert.equal(state.stored[0].displayName, 'Newer');
  assert.equal(cacheCalls.increment.length, 1);
  assert.equal(cacheCalls.publish.length, 1);
});

test('the userSchemaSync frame recomputes its diff when the apply refuses a changed baseline', async () => {
  const base = structuredClone(CATEGORY_SET[0]);
  const before = { ...structuredClone(base), displayName: 'Before' };
  const listed = {
    ...structuredClone(base),
    displayName: 'Listed',
    etag: 'etag-Listed',
  };
  const interleaved = {
    ...structuredClone(base),
    displayName: 'Interleaved',
    etag: 'etag-Interleaved',
  };
  const store = await freshStore();
  const jobId = randomUUID();
  const state = { stored: structuredClone([before]) };
  const database = fakeUserSchemaDatabase(jobId, state, {
    beforeApply: ({ applyAttempts }) => {
      if (applyAttempts === 1) state.stored = structuredClone([interleaved]);
      return undefined;
    },
  });
  const { types, cacheCalls } = fakeDirectory({
    definitionOptions: { database, jobId },
    categories: async () => [listed],
  });
  const {
    frame,
    base: frameBase,
    executionId,
    request,
    signal,
  } = await startUserSchemaFrame({ store, database, jobId, types });
  assert.deepEqual(
    await frame.run({ ...request, step: 'updateEntityCacheAggregate' }, signal),
    { outcome: 'succeeded' },
  );
  const final = await frame.run(
    { step: 'finalize', ...frameBase, executionId },
    signal,
  );
  assert.equal(final.status, 'completed');
  assert.equal(final.successCount, 1);
  const results = await store.readJson(
    resultsPath(jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(results.success, [
    { 'schema-1': { displayName: 'Listed', etag: 'etag-Listed' } },
  ]);
  const appliedEvidence = await store.readJson(
    batchResultsRoundPath(
      jobId,
      executionId,
      'updateEntityCacheAggregate',
      0,
      3,
    ),
    1_000_000,
  );
  assert.equal(
    appliedEvidence.baselineFingerprint,
    testCategoryFingerprint([interleaved]),
  );
  assert.equal(state.stored[0].displayName, 'Listed');
  assert.equal(cacheCalls.increment.length, 1);
  assert.equal(cacheCalls.publish.length, 1);
});

test('userSchemaSync updateEntityCacheAggregate survives a Redis failure', async () => {
  const store = await freshStore();
  const jobId = randomUUID();
  const executionId = randomUUID();
  const database = fakeDatabase({
    jobId,
    syncType: 'userSchemaSync',
    cachedCategories: [],
    applyUserSchemaAnswer: { applied: true },
  });
  const { types, cacheCalls } = fakeDirectory({
    definitionOptions: { database, jobId },
    cache: {
      increment: async () => {
        throw new Error('redis down');
      },
    },
  });
  await writeCategoryListing(
    store,
    jobId,
    executionId,
    CATEGORY_SET,
    CATEGORY_STAMP,
  );
  const context = userSchemaContext(store, { jobId, executionId });
  const handlers = userSchemaDefinitionFor(types).handlers;
  const entries = await handlers.aggregateDataset.run(context);
  const answer = await handlers.updateEntityCacheAggregate.apply(
    entries.success,
    context,
  );
  assert.equal(cacheCalls.increment.length, 1);
  assert.equal(cacheCalls.publish.length, 0);
  assert.deepEqual(answer.failure, []);
  assert.deepEqual(answer.success, entries.success);
});

test('a failed userSchemaSync listing skips the tail steps and keeps one failure entry', async () => {
  const store = await freshStore();
  const jobId = '11111111-1111-4111-8111-111111111111';
  const database = fakeDatabase({
    jobId,
    syncType: 'userSchemaSync',
    cachedCategories: [],
  });
  const { types, cacheCalls } = fakeDirectory({
    definitionOptions: { database, jobId },
    categories: async () => {
      throw new GoogleConnectionError('permission-denied');
    },
  });
  await store.writeJson(
    `${jobId}/jobConfig.json`,
    {
      type: 'userSchemaSync',
      createdBy: ACTOR_ID,
      createdOn: '2026-12-15T09:59:00.000Z',
      options: {},
      data: { categories: [] },
      jobId,
      customerId: CUSTOMER_ID,
      batchSize: 10,
      correlationId: '33333333-3333-4333-8333-333333333333',
    },
    1_000_000,
  );
  const frame = new JobStepFrame({ database, store, types });
  const base = {
    jobId,
    customerId: CUSTOMER_ID,
    correlationId: '33333333-3333-4333-8333-333333333333',
  };
  const signal = new AbortController().signal;
  const begun = await frame.run(
    { step: 'begin', ...base, kestraExecutionId: 'kestra-1' },
    signal,
  );
  const { executionId } = begun;
  assert.deepEqual(
    await frame.run(
      { step: 'listFromApi', ...base, executionId, attempt: 0 },
      signal,
    ),
    { outcome: 'failed' },
  );
  const listing = await store.readJson(
    batchResultsPath(jobId, executionId, 'listFromApi', 0),
    1_000_000,
  );
  assert.deepEqual(listing.success, []);
  assert.deepEqual(listing.failure, [
    { [CUSTOMER_ID]: { error: 'permission-denied' } },
  ]);
  await frame.run({ step: 'split', ...base, executionId }, signal);
  for (const step of ['aggregateDataset', 'updateEntityCacheAggregate'])
    assert.deepEqual(
      await frame.run({ step, ...base, executionId, attempt: 0 }, signal),
      { outcome: 'skipped' },
    );
  const finalized = await frame.run(
    { step: 'finalize', ...base, executionId },
    signal,
  );
  assert.equal(finalized.status, 'failed');
  assert.equal(finalized.failureCount, 1);
  // No tail step called Google, wrote the cache, or ran the apply function.
  assert.equal(cacheCalls.increment.length, 0);
  assert.equal(
    database.calls.filter((call) =>
      call.text.includes('cc.apply_user_schema_sync('),
    ).length,
    0,
  );
  assert.equal(
    await store.exists(
      batchResultsPath(jobId, executionId, 'aggregateDataset', 0),
    ),
    false,
  );
  const results = await store.readJson(
    resultsPath(jobId, executionId),
    1_000_000,
  );
  assert.deepEqual(results.success, []);
  assert.deepEqual(results.failure, [
    { [CUSTOMER_ID]: { error: 'permission-denied' } },
  ]);
});

test('C8: the orgUnitSync baseline skips a stamped unit so its diff and fingerprint match the live tree', async () => {
  const store = await freshStore();
  const jobId = randomUUID();
  const executionId = randomUUID();
  const stamped = {
    orgUnitId: 'id:03',
    orgUnitPath: '/Gone',
    name: 'Gone',
    parentOrgUnitId: 'id:01',
    removed_at: STAMP,
  };
  const database = fakeDatabase({
    jobId,
    cached: [...TREE, stamped],
    applyAnswer: { applied: true, pathChanged: false },
  });
  const { types } = fakeDirectory({ definitionOptions: { database, jobId } });
  await writeListing(store, jobId, executionId, TREE, STAMP);
  const context = directContext(store, { jobId, executionId });
  const handlers = definitionFor(types).handlers;
  const aggregate = await handlers.aggregateDataset.run(context);
  const baseline = database.calls.find((call) =>
    call.text.includes('FROM cc.org_units u WHERE u.customer_id=$1'),
  );
  assert.match(baseline.text, /u\.removed_at IS NULL/);
  assert.deepEqual(aggregate, { success: [], failure: [] });
  const applied = await handlers.updateEntityCacheAggregate.apply([], context);
  assert.deepEqual(applied, {
    success: [],
    failure: [],
    meta: { pathChanged: false },
  });
  const call = database.calls.find((entry) =>
    entry.text.includes('cc.apply_org_unit_sync('),
  );
  assert.equal(call.values[4], testFingerprint(TREE));
});

test('C8: the userSchemaSync baseline skips a stamped category so its diff and fingerprint match the live set', async () => {
  const store = await freshStore();
  const jobId = randomUUID();
  const executionId = randomUUID();
  const stamped = {
    schemaId: 'schema-3',
    schemaName: 'GoneInfo',
    displayName: 'Gone info',
    etag: 'etag-gone',
    fields: CATEGORY_SET[0].fields,
    removed_at: CATEGORY_STAMP,
  };
  const database = fakeDatabase({
    jobId,
    syncType: 'userSchemaSync',
    cachedCategories: [...CATEGORY_SET, stamped],
    applyUserSchemaAnswer: { applied: true },
  });
  const { types } = fakeDirectory({ definitionOptions: { database, jobId } });
  await writeCategoryListing(
    store,
    jobId,
    executionId,
    CATEGORY_SET,
    CATEGORY_STAMP,
  );
  const context = userSchemaContext(store, { jobId, executionId });
  const handlers = userSchemaDefinitionFor(types).handlers;
  const aggregate = await handlers.aggregateDataset.run(context);
  const baseline = database.calls.find((call) =>
    call.text.includes(
      'FROM cc.user_attribute_categories c WHERE c.customer_id=$1',
    ),
  );
  assert.match(baseline.text, /c\.removed_at IS NULL/);
  assert.deepEqual(aggregate, { success: [], failure: [] });
  const applied = await handlers.updateEntityCacheAggregate.apply([], context);
  assert.deepEqual(applied, { success: [], failure: [] });
  const call = database.calls.find((entry) =>
    entry.text.includes('cc.apply_user_schema_sync('),
  );
  assert.equal(call.values[4], testCategoryFingerprint(CATEGORY_SET));
});

test('OU access: the two directory sync types hold no item actions', () => {
  const types = createDirectorySyncJobTypes({
    database: { query: async () => ({ rows: [] }) },
    cipher: { open: async () => ({}) },
    reader: {
      readOrgUnitTree: async () => [],
      readUserSchemas: async () => [],
    },
    log: () => undefined,
  });
  assert.deepEqual(
    types.map((entry) => [entry.type, entry.itemActions]),
    [
      ['orgUnitSync', null],
      ['userSchemaSync', null],
    ],
  );
});
