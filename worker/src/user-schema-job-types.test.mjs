import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { jobFailureSchema } from '@campus/application-contracts';
import {
  CATEGORY_PART_ID,
  CategorySendRefused,
} from '@campus/google-connection';
import {
  batchResultsPath,
  createJobFileStore,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';
import { JobStepFrame } from './job-steps.ts';
import { JOB_TYPES, defineJobTypes, finishedFailure } from './job-types.ts';
import {
  USER_SCHEMA_CHANGE_TYPE,
  bodyMatches,
  userSchemaJobTypes,
} from './user-schema-job-types.ts';

/**
 * The category job family (design sections 2.3, 4.6, 5.3 to 5.6, 6.2, 7.1 to 7.3, 8, 10, 12,
 * and 14 slice 8a). One type, `userSchemaChange`, runs `updateApiData`, `verifyApiData`, and
 * `updateEntityCache` in that order (Rulings 1 and 2).
 *
 * G1  only the cache step calls `cc.apply_user_category_job`
 * G2  the guard read of an edit or a delete compares the etag and sends nothing on a change
 * G3  only `unknown` entries read back, and a batch without one lists and reads back nothing
 * G4  each read-back chunk reads the connection again
 * G5  a listing after a refusal replaces the cache; a failed listing leaves the cache unchanged
 * G6  the execution failure code comes from the failure entry, or the unknown fallback
 * G9  a connection that is not ready sends nothing to Google
 */

const jobId = '11111111-1111-4111-8111-111111111111';
const executionId = '22222222-2222-4222-8222-222222222222';
const customerId = 'C0123456';
const correlationId = '33333333-3333-4333-8333-333333333333';
const schemaId = 'abcdefghijklmnopqrstuv';
const schemaName = 'Student_Info';
const stamp = new Date('2026-12-15T10:00:00.000Z');

const readyConnection = {
  outcome: 'ready',
  generation: 7,
  credentialId: '55555555-5555-4555-8555-555555555555',
  envelope: { ciphertext: 'envelope' },
  delegatedSubject: 'admin@example.com',
};

const category = (over = {}) => ({
  schemaId,
  schemaName,
  displayName: 'Student Info',
  etag: 'etag-1',
  fields: [
    {
      fieldId: '1',
      fieldName: 'Graduation_Year',
      displayName: 'Graduation Year',
      fieldType: 'INT64',
      multiValued: false,
      indexed: true,
      readAccessType: 'ALL_DOMAIN_USERS',
    },
  ],
  holders: [],
  readAt: stamp.toISOString(),
  ...over,
});

const body = (over = {}) => ({
  schemaName,
  displayName: 'Student Info',
  fields: [
    {
      fieldName: 'Graduation_Year',
      displayName: 'Graduation Year',
      fieldType: 'INT64',
      multiValued: false,
      indexed: true,
      readAccessType: 'ALL_DOMAIN_USERS',
    },
  ],
  ...over,
});

const createOptions = (over = {}) => ({
  action: 'create-category',
  schemaId: null,
  schemaName,
  body: body(),
  baseEtag: null,
  changes: [],
  ...over,
});

const editOptions = (over = {}) => ({
  action: 'edit-category',
  schemaId,
  schemaName,
  body: body(),
  baseEtag: 'etag-1',
  changes: [],
  ...over,
});

const item = () => ({ [schemaId]: { before: category() } });

const contextOf = (over = {}) => ({
  jobId,
  executionId,
  customerId,
  correlationId,
  step: 'updateApiData',
  batch: 0,
  attempt: 0,
  options: editOptions(),
  signal: new AbortController().signal,
  log(value) {
    void value;
  },
  ...over,
});

function databaseOf(routes) {
  const calls = [];
  return {
    calls,
    async query(text, values = []) {
      calls.push({ text, values });
      for (const [fragment, answer] of routes)
        if (text.includes(fragment))
          return { rows: await answer(values, text) };
      throw new Error(`Unexpected statement: ${text}`);
    },
  };
}

function credentialOf() {
  const opens = [];
  return {
    opens,
    open(envelope, options) {
      opens.push({ envelope, options });
      return { subject: 'admin@example.com', accessToken: 'token' };
    },
  };
}

function writerOf(answers = {}) {
  const calls = [];
  const answer = (name, ...args) => {
    const value = answers[name];
    if (value instanceof Error) throw value;
    if (typeof value === 'function') return value(...args);
    return value ?? null;
  };
  const result = (name, value, index) => {
    calls.push({ name, value });
    const answered = answer(name, value, index);
    if (answered !== undefined) return answered;
    return name === 'category'
      ? null
      : { succeeded: new Map(), failed: new Map() };
  };
  let index = 0;
  return {
    calls,
    async category(credential, customer, id, signal) {
      return result('category', { credential, customer, id, signal }, index++);
    },
    async insertCategory(credential, customer, value, signal, gate) {
      if (gate && (await gate()) === false) throw new CategorySendRefused();
      return result(
        'insertCategory',
        { credential, customer, value, signal, gate },
        index++,
      );
    },
    async updateCategory(credential, customer, id, etag, value, signal, gate) {
      if (gate && (await gate()) === false) throw new CategorySendRefused();
      return result(
        'updateCategory',
        { credential, customer, id, etag, value, signal, gate },
        index++,
      );
    },
    async deleteCategory(credential, customer, id, etag, signal, gate) {
      if (gate && (await gate()) === false) throw new CategorySendRefused();
      return result(
        'deleteCategory',
        { credential, customer, id, etag, signal, gate },
        index++,
      );
    },
  };
}

function readerOf(answers = {}) {
  const calls = [];
  return {
    calls,
    async categories(credential, customer, signal) {
      calls.push({ credential, customer, signal });
      const value = answers.categories;
      if (value instanceof Error) throw value;
      if (typeof value === 'function') return value();
      return value ?? [];
    },
  };
}

function cacheOf() {
  const calls = [];
  return {
    calls,
    async increment(key) {
      calls.push({ name: 'increment', key });
    },
    async publish(channel, message) {
      calls.push({ name: 'publish', channel, message });
    },
  };
}

function dependenciesOf(over = {}) {
  const database =
    over.database ??
    databaseOf([
      [
        'cc.read_job_step_connection',
        async () => [{ result: readyConnection }],
      ],
      [
        'cc.apply_user_category_job',
        async () => [{ result: { applied: 1, schemaChanged: true } }],
      ],
    ]);
  return {
    database,
    credential: over.credential ?? credentialOf(),
    writer: over.writer ?? writerOf(),
    reader: over.reader ?? readerOf(),
    cache: over.cache ?? cacheOf(),
    now: over.now ?? (() => stamp),
    sleep: over.sleep ?? (async () => true),
    writeTimeoutMilliseconds: 60_000,
    readTimeoutMilliseconds: over.readTimeoutMilliseconds ?? 25_000,
    readBackPauseMilliseconds: over.readBackPauseMilliseconds ?? 250,
  };
}

const successBatch = (value) => ({
  succeeded: new Map([[CATEGORY_PART_ID, [value]]]),
  failed: new Map(),
});

const failureBatch = (failure) => ({
  succeeded: new Map(),
  failed: new Map([[CATEGORY_PART_ID, failure]]),
});

test('the family registers the category type through defineJobTypes', () => {
  const definitions = userSchemaJobTypes(dependenciesOf());
  assert.equal(definitions.length, 1);
  const [definition] = definitions;
  assert.equal(definition.type, USER_SCHEMA_CHANGE_TYPE);
  assert.equal(definition.type, 'userSchemaChange');
  assert.equal(definition.dataKey, 'categories');
  assert.deepEqual(definition.steps, [
    'updateApiData',
    'verifyApiData',
    'updateEntityCache',
  ]);
  assert.equal(definition.resultStep, 'verifyApiData');
  assert.equal(definition.recordedOutcomeStep, 'updateApiData');
  assert.equal(typeof definition.handlers.updateApiData.sendRound, 'function');
  assert.equal(typeof definition.handlers.verifyApiData.verify, 'function');
  assert.equal(definition.handlers.verifyApiData.input, 'updateApiData');
  assert.equal(typeof definition.handlers.updateEntityCache.apply, 'function');
  assert.equal(definition.handlers.updateEntityCache.input, 'verifyApiData');
  defineJobTypes(...definitions);
  assert.equal(JOB_TYPES.get('userSchemaChange'), definition);
});

test('rounds keep the one category item of the job', () => {
  const [definition] = userSchemaJobTypes(dependenciesOf());
  const entries = [item()];
  assert.deepEqual(definition.handlers.updateApiData.rounds(entries, {}), [
    entries,
  ]);
  assert.deepEqual(definition.handlers.updateApiData.rounds([], {}), []);
  assert.throws(
    () => definition.handlers.updateApiData.rounds([item(), item()], {}),
    /one item/,
  );
});

test('create sends one insert and reports the answered schema', async () => {
  const writer = writerOf({
    insertCategory: successBatch(category({ displayName: 'Student Info' })),
  });
  const database = databaseOf([
    ['cc.read_job_step_connection', async () => [{ result: readyConnection }]],
  ]);
  const dependencies = dependenciesOf({ writer, database });
  const [definition] = userSchemaJobTypes(dependencies);
  const entry = { [schemaName]: { before: null } };
  const arrays = await definition.handlers.updateApiData.sendRound(
    [entry],
    contextOf({ options: createOptions() }),
  );
  assert.equal(writer.calls.length, 1);
  assert.equal(writer.calls[0].name, 'insertCategory');
  assert.equal(writer.calls[0].value.customer, customerId);
  assert.deepEqual(writer.calls[0].value.value, body());
  assert.equal(typeof writer.calls[0].value.gate, 'function');
  assert.equal(await writer.calls[0].value.gate(), true);
  assert.equal(arrays.success.length, 1);
  assert.equal(arrays.success[0][schemaName].outcome, 'succeeded');
  assert.equal(
    arrays.success[0][schemaName].schema.displayName,
    'Student Info',
  );
  assert.deepEqual(arrays.failure, []);
});

test('G3: a retried create whose journal records the send sends no second insert', async () => {
  const writer = writerOf();
  const sent = [];
  const answered = [];
  const journal = {
    async read() {
      return { sent: new Set([schemaName]), answers: new Map() };
    },
    async sent(ids) {
      sent.push(...ids);
    },
    async answered(key, value) {
      answered.push({ key, value });
    },
  };
  const [definition] = userSchemaJobTypes(dependenciesOf({ writer }));
  const arrays = await definition.handlers.updateApiData.sendRound(
    [{ [schemaName]: { before: null } }],
    contextOf({ options: createOptions(), journal }),
  );
  assert.equal(writer.calls.length, 0, 'the retry sends no second POST');
  assert.deepEqual(sent, []);
  assert.deepEqual(answered, []);
  assert.deepEqual(arrays.success, []);
  assert.equal(arrays.failure.length, 1);
  assert.equal(arrays.failure[0][schemaName].error, 'unknown');
  assert.equal(arrays.failure[0][schemaName].fallback, 'network-failure');
});

test('G9: a connection that is not ready sends nothing to Google', async () => {
  for (const outcome of ['connection-changed', 'execution-ended']) {
    const writer = writerOf();
    const database = databaseOf([
      ['cc.read_job_step_connection', async () => [{ result: { outcome } }]],
    ]);
    const credential = credentialOf();
    const [definition] = userSchemaJobTypes(
      dependenciesOf({ writer, database, credential }),
    );
    const arrays = await definition.handlers.updateApiData.sendRound(
      [item()],
      contextOf(),
    );
    assert.equal(writer.calls.length, 0, `${outcome} sends nothing`);
    assert.equal(credential.opens.length, 0, `${outcome} opens no credential`);
    assert.deepEqual(arrays.success, []);
    assert.equal(arrays.failure.length, 1);
    assert.equal(arrays.failure[0][schemaId].error, 'connection-changed');
    assert.equal(arrays.failure[0][schemaId].connection, outcome);
  }
});

test('G2: the guard read compares the etag and sends nothing on a change', async () => {
  const writer = writerOf({ category: category({ etag: 'etag-2' }) });
  const [definition] = userSchemaJobTypes(dependenciesOf({ writer }));
  const arrays = await definition.handlers.updateApiData.sendRound(
    [item()],
    contextOf(),
  );
  assert.deepEqual(
    writer.calls.map((call) => call.name),
    ['category'],
  );
  assert.equal(writer.calls[0].value.id, schemaId);
  assert.deepEqual(arrays.success, []);
  assert.equal(arrays.failure.length, 1);
  const value = arrays.failure[0][schemaId];
  assert.equal(value.error, 'category-changed');
  assert.equal(value.guard, true);
  assert.equal(value.schema.etag, 'etag-2');
});

test('G2: the guard read of a delete compares the etag and sends nothing on a change', async () => {
  const writer = writerOf({ category: category({ etag: 'etag-2' }) });
  const [definition] = userSchemaJobTypes(dependenciesOf({ writer }));
  const options = editOptions({
    action: 'delete-category',
    body: null,
    changes: [],
  });
  const arrays = await definition.handlers.updateApiData.sendRound(
    [item()],
    contextOf({ options }),
  );
  assert.deepEqual(
    writer.calls.map((call) => call.name),
    ['category'],
  );
  assert.deepEqual(arrays.success, []);
  assert.equal(arrays.failure[0][schemaId].error, 'category-changed');
  assert.equal(arrays.failure[0][schemaId].guard, true);
});

test('the guard read refuses a delete of a missing category and no write follows', async () => {
  const writer = writerOf({ category: null });
  const [definition] = userSchemaJobTypes(dependenciesOf({ writer }));
  const arrays = await definition.handlers.updateApiData.sendRound(
    [item()],
    contextOf({
      options: editOptions({
        action: 'delete-category',
        body: null,
        changes: [],
      }),
    }),
  );
  assert.deepEqual(
    writer.calls.map((call) => call.name),
    ['category'],
  );
  assert.equal(arrays.failure[0][schemaId].error, 'not-found');
});

test('edit sends one update with the base etag and delete sends one delete', async () => {
  for (const action of ['edit-category', 'delete-category']) {
    const writer = writerOf({
      category,
      updateCategory: successBatch(category()),
      deleteCategory: successBatch(null),
    });
    const [definition] = userSchemaJobTypes(dependenciesOf({ writer }));
    const options = editOptions(
      action === 'delete-category' ? { action, body: null } : {},
    );
    const arrays = await definition.handlers.updateApiData.sendRound(
      [item()],
      contextOf({ options }),
    );
    assert.deepEqual(
      writer.calls.map((call) => call.name),
      [
        'category',
        action === 'edit-category' ? 'updateCategory' : 'deleteCategory',
      ],
    );
    const call = writer.calls[1].value;
    assert.equal(call.id, schemaId);
    assert.equal(call.etag, 'etag-1');
    assert.equal(arrays.success.length, 1);
    assert.deepEqual(
      arrays.success[0][schemaId].schema,
      action === 'edit-category' ? category() : null,
    );
  }
});

test('a definitive auth refusal is a failure and a lost answer is unknown', async () => {
  const auth = failureBatch({
    kind: 'auth',
    status: 403,
    reason: 'Permission denied',
    attempts: { quota: 0, transient: 0 },
    body: null,
  });
  const writer = writerOf({ category, insertCategory: auth });
  const [definition] = userSchemaJobTypes(dependenciesOf({ writer }));
  const create = { [schemaName]: { before: null } };
  const refused = await definition.handlers.updateApiData.sendRound(
    [create],
    contextOf({ options: createOptions() }),
  );
  assert.equal(refused.failure[0][schemaName].error, 'permission-denied');
  assert.equal(refused.failure[0][schemaName].outcome, 'failed');

  const lost = failureBatch({
    kind: 'transient',
    status: 0,
    reason: 'ETIMEDOUT',
    attempts: { quota: 0, transient: 2 },
    body: null,
  });
  const lostWriter = writerOf({ category, insertCategory: lost });
  const [lostDefinition] = userSchemaJobTypes(
    dependenciesOf({ writer: lostWriter }),
  );
  const unknown = await lostDefinition.handlers.updateApiData.sendRound(
    [create],
    contextOf({ options: createOptions() }),
  );
  assert.equal(unknown.failure[0][schemaName].error, 'unknown');
  assert.equal(unknown.failure[0][schemaName].fallback, 'network-failure');
});

test('C6: an insert refusal of 409 or 412 is name-in-use', async () => {
  for (const status of [409, 412]) {
    const writer = writerOf({
      category,
      insertCategory: failureBatch({
        kind: 'rejected',
        status,
        reason: 'Already exists',
        attempts: { quota: 0, transient: 0 },
        body: null,
      }),
    });
    const [definition] = userSchemaJobTypes(dependenciesOf({ writer }));
    const arrays = await definition.handlers.updateApiData.sendRound(
      [{ [schemaName]: { before: null } }],
      contextOf({ options: createOptions() }),
    );
    assert.equal(arrays.failure[0][schemaName].error, 'name-in-use');
  }
});

test('C7: an update or delete refusal of 412 is category-changed', async () => {
  const writer = writerOf({
    category,
    updateCategory: failureBatch({
      kind: 'refused',
      status: 412,
      reason: 'Precondition failed',
      attempts: { quota: 0, transient: 0 },
      body: null,
    }),
  });
  const [definition] = userSchemaJobTypes(dependenciesOf({ writer }));
  const arrays = await definition.handlers.updateApiData.sendRound(
    [item()],
    contextOf(),
  );
  assert.equal(arrays.failure[0][schemaId].error, 'category-changed');
  assert.equal(arrays.failure[0][schemaId].guard, undefined);
});

test('G1: updateApiData writes no cache row and touches only the connection read', async () => {
  const writer = writerOf({
    category,
    updateCategory: successBatch(category()),
  });
  const dependencies = dependenciesOf({ writer });
  const [definition] = userSchemaJobTypes(dependencies);
  await definition.handlers.updateApiData.sendRound([item()], contextOf());
  assert.deepEqual(
    dependencies.database.calls.filter((call) =>
      call.text.includes('cc.apply_user_category_job'),
    ),
    [],
  );
  for (const call of dependencies.database.calls)
    assert.match(call.text, /cc\.read_job_step_connection/);
});

test('G3: verify makes no read and no listing when no item is unknown or refused', async () => {
  const writer = writerOf();
  const reader = readerOf();
  const dependencies = dependenciesOf({ writer, reader });
  const [definition] = userSchemaJobTypes(dependencies);
  const input = {
    success: [{ [schemaId]: { outcome: 'succeeded', schema: category() } }],
    failure: [
      { [schemaId]: { error: 'permission-denied', outcome: 'failed' } },
    ],
  };
  const verified = await definition.handlers.verifyApiData.verify(
    input,
    [item()],
    contextOf({ step: 'verifyApiData' }),
  );
  assert.deepEqual(verified, input);
  assert.equal(writer.calls.length, 0);
  assert.equal(reader.calls.length, 0);
  assert.equal(
    dependencies.database.calls.filter((call) =>
      call.text.includes('cc.read_job_step_connection'),
    ).length,
    0,
  );
});

test('G4: verify waits and settles an unknown write from the read-back', async () => {
  const writer = writerOf({
    category: category(),
  });
  const database = databaseOf([
    ['cc.read_job_step_connection', async () => [{ result: readyConnection }]],
  ]);
  const sleeps = [];
  const [definition] = userSchemaJobTypes(
    dependenciesOf({
      writer,
      database,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
        return true;
      },
    }),
  );
  const verified = await definition.handlers.verifyApiData.verify(
    {
      success: [],
      failure: [
        {
          [schemaId]: {
            error: 'unknown',
            outcome: 'unknown',
            fallback: 'network-failure',
          },
        },
      ],
    },
    [item()],
    contextOf({ step: 'verifyApiData' }),
  );
  assert.deepEqual(sleeps, []);
  assert.deepEqual(
    writer.calls.map((call) => call.name),
    ['category'],
  );
  assert.equal(verified.failure.length, 0);
  assert.equal(verified.success.length, 1);
  assert.equal(verified.success[0][schemaId].outcome, 'succeeded');
  assert.equal(verified.success[0][schemaId].schema.etag, 'etag-1');
});

test('G4: verify waits when the first read-back is not the requested value', async () => {
  let reads = 0;
  const writer = writerOf({
    category: () => {
      reads += 1;
      return reads === 1 ? category({ displayName: 'Old Name' }) : category();
    },
  });
  const sleeps = [];
  const [definition] = userSchemaJobTypes(
    dependenciesOf({
      writer,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
        return true;
      },
    }),
  );
  const verified = await definition.handlers.verifyApiData.verify(
    {
      success: [],
      failure: [
        {
          [schemaId]: {
            error: 'unknown',
            outcome: 'unknown',
            fallback: 'network-failure',
          },
        },
      ],
    },
    [item()],
    contextOf({ step: 'verifyApiData' }),
  );
  assert.deepEqual(sleeps, [250]);
  assert.equal(reads, 2);
  assert.equal(verified.success.length, 1);
});

test('G4: a delete read-back settles success on a missing category', async () => {
  const writer = writerOf({ category: null });
  const [definition] = userSchemaJobTypes(dependenciesOf({ writer }));
  const options = editOptions({
    action: 'delete-category',
    body: null,
    changes: [],
  });
  const verified = await definition.handlers.verifyApiData.verify(
    {
      success: [],
      failure: [
        {
          [schemaId]: {
            error: 'unknown',
            outcome: 'unknown',
            fallback: 'network-failure',
          },
        },
      ],
    },
    [item()],
    contextOf({ step: 'verifyApiData', options }),
  );
  assert.deepEqual(
    writer.calls.map((call) => call.name),
    ['category'],
  );
  assert.equal(verified.failure.length, 0);
  assert.equal(verified.success.length, 1);
  assert.equal(verified.success[0][schemaId].outcome, 'succeeded');
  assert.equal(verified.success[0][schemaId].schema, null);
});

test('verify keeps an unknown entry unknown when the read-back cannot run', async () => {
  const writer = writerOf({ category: new Error('unavailable') });
  const [definition] = userSchemaJobTypes(
    dependenciesOf({
      writer,
      readTimeoutMilliseconds: 0,
      readBackPauseMilliseconds: 0,
    }),
  );
  const verified = await definition.handlers.verifyApiData.verify(
    {
      success: [],
      failure: [
        {
          [schemaId]: {
            error: 'unknown',
            outcome: 'unknown',
            fallback: 'network-failure',
          },
        },
      ],
    },
    [item()],
    contextOf({ step: 'verifyApiData' }),
  );
  assert.equal(verified.success.length, 0);
  assert.equal(verified.failure.length, 1);
  assert.equal(verified.failure[0][schemaId].error, 'unknown');
  assert.equal(verified.failure[0][schemaId].fallback, 'network-failure');
});

test('G4: a read-back with a changed connection settles connection-changed', async () => {
  let reads = 0;
  const database = databaseOf([
    [
      'cc.read_job_step_connection',
      async () => [
        {
          result:
            reads++ === 0 ? readyConnection : { outcome: 'connection-changed' },
        },
      ],
    ],
  ]);
  const writer = writerOf({
    category: category({ displayName: 'Old Name' }),
  });
  const [definition] = userSchemaJobTypes(
    dependenciesOf({
      writer,
      database,
      readTimeoutMilliseconds: 300,
      readBackPauseMilliseconds: 250,
    }),
  );
  const verified = await definition.handlers.verifyApiData.verify(
    {
      success: [],
      failure: [
        {
          [schemaId]: {
            error: 'unknown',
            outcome: 'unknown',
            fallback: 'network-failure',
          },
        },
      ],
    },
    [item()],
    contextOf({ step: 'verifyApiData' }),
  );
  assert.equal(verified.failure[0][schemaId].error, 'connection-changed');
  assert.equal(verified.failure[0][schemaId].connection, 'connection-changed');
});

test('G5: a name-in-use refusal lists categories once and carries the listing', async () => {
  const listing = [category({ displayName: 'Taken' })];
  const reader = readerOf({ categories: listing });
  const writer = writerOf();
  const [definition] = userSchemaJobTypes(dependenciesOf({ reader, writer }));
  const verified = await definition.handlers.verifyApiData.verify(
    {
      success: [],
      failure: [
        {
          [schemaName]: {
            error: 'name-in-use',
            outcome: 'failed',
            observedAt: stamp.toISOString(),
          },
        },
      ],
    },
    [{ [schemaName]: { before: null } }],
    contextOf({ step: 'verifyApiData', options: createOptions() }),
  );
  assert.equal(reader.calls.length, 1);
  assert.equal(verified.failure.length, 1);
  assert.equal(verified.failure[0][schemaName].error, 'name-in-use');
  assert.deepEqual(verified.failure[0][schemaName].categories, listing);
  assert.equal(verified.failure[0][schemaName].verifiedBy, 'listing');
});

test('G5: a write category-changed refusal lists, and a guard change lists nothing', async () => {
  const listing = [category({ etag: 'etag-3' })];
  const reader = readerOf({ categories: listing });
  const writer = writerOf();
  const [definition] = userSchemaJobTypes(dependenciesOf({ reader, writer }));
  const writeRefusal = await definition.handlers.verifyApiData.verify(
    {
      success: [],
      failure: [
        {
          [schemaId]: {
            error: 'category-changed',
            outcome: 'failed',
          },
        },
      ],
    },
    [item()],
    contextOf({ step: 'verifyApiData' }),
  );
  assert.equal(reader.calls.length, 1);
  assert.deepEqual(writeRefusal.failure[0][schemaId].categories, listing);

  const guardRefusal = await definition.handlers.verifyApiData.verify(
    {
      success: [],
      failure: [
        {
          [schemaId]: {
            error: 'category-changed',
            outcome: 'failed',
            guard: true,
            schema: category({ etag: 'etag-4' }),
          },
        },
      ],
    },
    [item()],
    contextOf({ step: 'verifyApiData' }),
  );
  assert.equal(reader.calls.length, 1);
  assert.equal(guardRefusal.failure[0][schemaId].guard, true);
  assert.equal(guardRefusal.failure[0][schemaId].categories, undefined);
});

test('G5: a failed listing leaves the refusal entry without a listing', async () => {
  const reader = readerOf({ categories: new Error('unavailable') });
  const [definition] = userSchemaJobTypes(
    dependenciesOf({ reader, readTimeoutMilliseconds: 0 }),
  );
  const entry = {
    [schemaName]: { error: 'name-in-use', outcome: 'failed' },
  };
  const verified = await definition.handlers.verifyApiData.verify(
    { success: [], failure: [entry] },
    [{ [schemaName]: { before: null } }],
    contextOf({ step: 'verifyApiData', options: createOptions() }),
  );
  assert.equal(reader.calls.length, 1);
  assert.deepEqual(verified.failure[0], entry);
});

test('the cache step applies the verified entry and publishes a schema change', async () => {
  const cache = cacheOf();
  const database = databaseOf([
    [
      'cc.apply_user_category_job',
      async () => [{ result: { applied: 1, schemaChanged: true } }],
    ],
  ]);
  const [definition] = userSchemaJobTypes(dependenciesOf({ database, cache }));
  const success = [
    {
      [schemaId]: {
        outcome: 'succeeded',
        schema: category(),
        observedAt: stamp.toISOString(),
      },
    },
  ];
  const applied = await definition.handlers.updateEntityCache.apply(
    success,
    contextOf({ step: 'updateEntityCache' }),
  );
  assert.deepEqual(applied.success, success);
  assert.deepEqual(applied.failure, []);
  const calls = database.calls.filter((call) =>
    call.text.includes('cc.apply_user_category_job'),
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].values[0], customerId);
  assert.equal(calls[0].values[1], executionId);
  assert.equal(calls[0].values[2], 0);
  const payload = JSON.parse(calls[0].values[3]);
  assert.equal(payload.key, schemaId);
  assert.equal(payload.outcome, 'succeeded');
  assert.equal(payload.schemaName, schemaName);
  assert.equal(payload.schema.etag, 'etag-1');
  assert.deepEqual(payload.removedFields, []);
  assert.deepEqual(payload.widenedFields, []);
  assert.deepEqual(
    cache.calls.map((call) => call.name),
    ['increment', 'publish'],
  );
});

test('the cache step leaves the Redis cache alone when no schema changed', async () => {
  const cache = cacheOf();
  const database = databaseOf([
    [
      'cc.apply_user_category_job',
      async () => [{ result: { applied: 1, schemaChanged: false } }],
    ],
  ]);
  const [definition] = userSchemaJobTypes(dependenciesOf({ database, cache }));
  await definition.handlers.updateEntityCache.apply(
    [
      {
        [schemaId]: {
          outcome: 'succeeded',
          schema: category(),
          observedAt: stamp.toISOString(),
        },
      },
    ],
    contextOf({ step: 'updateEntityCache' }),
  );
  assert.deepEqual(cache.calls, []);
});

test('the cache step sends the refusal listing and the edit obligations', async () => {
  const database = databaseOf([
    [
      'cc.apply_user_category_job',
      async () => [{ result: { applied: 1, schemaChanged: true } }],
    ],
  ]);
  const [definition] = userSchemaJobTypes(dependenciesOf({ database }));
  const options = editOptions({
    body: body({
      fields: [
        {
          fieldName: 'Notes',
          displayName: 'Notes',
          fieldType: 'STRING',
          multiValued: true,
          indexed: true,
          readAccessType: 'ALL_DOMAIN_USERS',
        },
      ],
    }),
    changes: [
      { change: 'removed', fieldName: 'Graduation_Year' },
      {
        change: 'changed',
        fieldName: 'Notes',
        properties: ['multiValued'],
      },
      {
        change: 'added',
        fieldName: 'Notes',
      },
    ],
  });
  const listing = [category({ etag: 'etag-9' })];
  const entry = {
    [schemaId]: {
      error: 'name-in-use',
      outcome: 'failed',
      categories: listing,
      observedAt: stamp.toISOString(),
    },
  };
  const applied = await definition.handlers.updateEntityCache.apply([], {
    ...contextOf({ step: 'updateEntityCache', options }),
    store: {
      async exists() {
        return true;
      },
      async readJson() {
        return { success: [], failure: [entry] };
      },
    },
  });
  assert.deepEqual(applied, { success: [], failure: [] });
  const calls = database.calls.filter((call) =>
    call.text.includes('cc.apply_user_category_job'),
  );
  assert.equal(calls.length, 1);
  const payload = JSON.parse(calls[0].values[3]);
  assert.equal(payload.outcome, 'failed');
  assert.deepEqual(payload.categories, listing);
  assert.deepEqual(payload.removedFields, ['Graduation_Year']);
  assert.deepEqual(payload.widenedFields, ['Notes']);
});

test('G6: executionFailure maps the failure entry and keeps finishedFailure', () => {
  const [definition] = userSchemaJobTypes(dependenciesOf());
  assert.equal(definition.executionFailure('completed', []), null);
  assert.equal(
    definition.executionFailure('cancelled', [{ d: { error: 'name-in-use' } }]),
    'interrupted',
  );
  assert.equal(
    definition.executionFailure('failed', [
      { [schemaName]: { error: 'name-in-use' } },
    ]),
    'name-in-use',
  );
  assert.equal(
    definition.executionFailure('failed', [
      { [schemaId]: { error: 'category-changed' } },
    ]),
    'category-changed',
  );
  assert.equal(
    definition.executionFailure('failed', [
      { [schemaId]: { error: 'not-found' } },
    ]),
    'not-found',
  );
  assert.equal(
    definition.executionFailure('needs-review', [
      {
        [schemaId]: {
          error: 'unknown',
          fallback: 'network-failure',
        },
      },
    ]),
    'network-failure',
  );
  assert.equal(
    definition.executionFailure('needs-review', [
      { [schemaId]: { error: 'unknown', fallback: 'not-a-code' } },
    ]),
    finishedFailure('needs-review', [
      { [schemaId]: { error: 'unknown', fallback: 'not-a-code' } },
    ]),
  );
  assert.equal(
    definition.executionFailure('failed', [
      { a: { error: 'quota' } },
      { b: { error: 'not-found' } },
    ]),
    finishedFailure('failed', [
      { a: { error: 'quota' } },
      { b: { error: 'not-found' } },
    ]),
  );
  for (const code of [
    'name-in-use',
    'category-changed',
    'not-found',
    'network-failure',
  ])
    assert.equal(jobFailureSchema.safeParse(code).success, true);
});

test('bodyMatches compares the requested schema name, display name, and fields', () => {
  const observed = category({
    fields: [
      {
        fieldId: '1',
        fieldName: 'Graduation_Year',
        displayName: 'Graduation Year',
        fieldType: 'INT64',
        multiValued: false,
        indexed: true,
        readAccessType: 'ALL_DOMAIN_USERS',
      },
    ],
  });
  assert.equal(bodyMatches(observed, body()), true);
  assert.equal(bodyMatches(observed, body({ displayName: 'Other' })), false);
  assert.equal(bodyMatches(observed, body({ schemaName: 'Other' })), false);
  assert.equal(bodyMatches(observed, body({ fields: [] })), false);
});

/* --------------------------------------------------------------------------------------------- */
/* The production frame over a temporary job root, a fake database, and Google doubles           */
/* --------------------------------------------------------------------------------------------- */

let jobRoot;
before(async () => {
  jobRoot = await mkdtemp(join(tmpdir(), 'cc-user-schema-job-types-'));
});
after(async () => {
  if (jobRoot) await rm(jobRoot, { recursive: true, force: true });
});

const frameSignal = () => AbortSignal.timeout(5_000);

/**
 * The 040 state functions, the 044 connection read, and the 048 cache call. The state rules follow
 * `worker/src/job-steps.test.mjs` and `worker/src/sync-job-types.test.mjs`: a claim that writes
 * carries `publication`, a repeat of the same attempt carries none, a terminal batch answers
 * `done`, and a repeated final summary carries no status.
 */
function frameDatabase(options) {
  const calls = [];
  const screenCalls = [];
  const scenarioJobId = options.jobId;
  const row = {
    jobId: scenarioJobId,
    customerId,
    displayId: 'CAT-0001',
    type: 'userSchemaChange',
    batchSize: 1,
    createdAt: stamp.toISOString(),
  };
  const executions = new Map();
  const connection = { ready: true };
  const applyCalls = [];
  let numbers = 0;
  let writes = 0;

  const refuse = () => {
    const error = new Error('refused');
    error.code = '22023';
    return error;
  };
  const executionOf = (customer, executionId) => {
    const execution = executions.get(executionId);
    if (!execution || customer !== customerId) throw refuse();
    return execution;
  };
  const stepOf = (execution, name) =>
    execution.steps.find((entry) => entry.name === name);
  const batchOf = (execution, step, batch) =>
    execution.batches.get(`${step}:${batch}`);

  const run = (name, values) => {
    switch (name) {
      case 'begin_job_execution': {
        numbers += 1;
        const executionId = randomUUID();
        const steps = values[4];
        const execution = {
          executionId,
          jobId: scenarioJobId,
          customerId,
          number: numbers,
          status: 'queued',
          startedAt: null,
          cancelRequested: false,
          failure: null,
          successCount: 0,
          failureCount: 0,
          steps: steps.map((step, position) => ({
            name: step,
            position,
            status: 'pending',
            batchCount: null,
            batchesDone: null,
            attempt: null,
            releasedAttempt: null,
          })),
          batches: new Map(),
        };
        executions.set(executionId, execution);
        writes += 1;
        return {
          executionId,
          number: execution.number,
          publication: { revision: writes },
        };
      }
      case 'read_job_execution': {
        const execution = executionOf(values[0], values[1]);
        return {
          executionId: execution.executionId,
          jobId: execution.jobId,
          status: execution.status,
          startedAt: execution.startedAt,
          cancelRequested: execution.cancelRequested,
          steps: execution.steps.map((entry) => ({ ...entry })),
        };
      }
      case 'start_job_execution_step': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        const counts = values[3];
        if (!step) throw refuse();
        if (step.status === 'running') {
          const stored = [...execution.batches.values()]
            .filter((entry) => entry.step === values[2])
            .sort((left, right) => left.batch - right.batch)
            .map((entry) => entry.itemCount);
          if (
            stored.length === counts.length &&
            stored.every((count, index) => count === counts[index])
          )
            return {
              outcome: 'running',
              statusChanged: false,
              publication: null,
            };
          throw refuse();
        }
        if (step.status !== 'pending') throw refuse();
        if (execution.status === 'queued') {
          execution.status = 'running';
          execution.startedAt ??= stamp.toISOString();
        }
        step.status = 'running';
        step.batchCount = counts.length;
        step.batchesDone = 0;
        counts.forEach((itemCount, batch) =>
          execution.batches.set(`${values[2]}:${batch}`, {
            step: values[2],
            batch,
            itemCount,
            status: 'pending',
            attempt: null,
            releasedAttempt: null,
            successCount: 0,
            failureCount: 0,
          }),
        );
        writes += 1;
        return {
          outcome: 'running',
          statusChanged: true,
          publication: { revision: writes },
        };
      }
      case 'claim_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        if (!step || step.status !== 'running') throw refuse();
        const entry = batchOf(execution, values[2], values[3]);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (['succeeded', 'failed', 'cancelled'].includes(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status === 'running') {
          if (entry.attempt === values[4])
            return { outcome: 'running', cancelRequested };
          if (entry.attempt === null || values[4] < entry.attempt)
            return { outcome: 'stale', cancelRequested };
          entry.attempt = values[4];
        } else {
          entry.status = 'running';
          entry.attempt = values[4];
        }
        writes += 1;
        return {
          outcome: 'running',
          cancelRequested,
          publication: { revision: writes },
        };
      }
      case 'begin_job_execution_send': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        if (!step || step.status !== 'running') throw refuse();
        const entry = batchOf(execution, values[2], values[3]);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (['succeeded', 'failed', 'cancelled'].includes(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status !== 'running' || entry.attempt !== values[4])
          return { outcome: 'stale', cancelRequested };
        if (cancelRequested)
          return { outcome: 'cancelled', cancelRequested: true };
        entry.sendStartedAt ??= stamp.toISOString();
        entry.sendCount = (entry.sendCount ?? 0) + 1;
        return {
          outcome: 'started',
          cancelRequested: false,
          sendCount: entry.sendCount,
        };
      }
      case 'release_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const entry = batchOf(execution, values[2], values[3]);
        if (!entry) throw refuse();
        if (entry.status === 'running' && entry.attempt === values[4]) {
          entry.releasedAttempt = values[4];
          writes += 1;
          return { outcome: 'released' };
        }
        return { outcome: 'stale' };
      }
      case 'recover_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const entry = batchOf(execution, values[2], values[3]);
        if (!entry) throw refuse();
        if (
          entry.status === 'running' &&
          entry.attempt === values[4] &&
          entry.releasedAttempt === values[4]
        ) {
          entry.releasedAttempt = null;
          writes += 1;
          return { outcome: 'recovered' };
        }
        if (entry.status === 'running' && entry.attempt === values[4])
          return { outcome: 'busy' };
        return { outcome: 'stale' };
      }
      case 'finish_job_execution_batch': {
        const execution = executionOf(values[0], values[1]);
        const entry = batchOf(execution, values[2], values[3]);
        if (!entry) throw refuse();
        const cancelRequested = execution.cancelRequested;
        if (['succeeded', 'failed', 'cancelled'].includes(entry.status))
          return {
            outcome: 'done',
            successCount: entry.successCount,
            failureCount: entry.failureCount,
            cancelRequested,
          };
        if (entry.status !== 'running' || entry.attempt !== values[4])
          return { outcome: 'stale', cancelRequested };
        if (
          values[6] + values[7] > entry.itemCount ||
          (values[5] === 'succeeded' &&
            values[6] + values[7] !== entry.itemCount)
        )
          throw refuse();
        entry.status = values[5];
        entry.successCount = values[6];
        entry.failureCount = values[7];
        stepOf(execution, values[2]).batchesDone += 1;
        writes += 1;
        return {
          outcome: values[5],
          successCount: values[6],
          failureCount: values[7],
          cancelRequested,
          publication: { revision: writes },
        };
      }
      case 'finish_job_execution_step': {
        const execution = executionOf(values[0], values[1]);
        const step = stepOf(execution, values[2]);
        if (!step) throw refuse();
        const legal =
          (step.status === 'running' &&
            ['succeeded', 'failed', 'cancelled'].includes(values[3])) ||
          (step.status === 'pending' &&
            ['skipped', 'cancelled'].includes(values[3]));
        if (!legal) throw refuse();
        if (
          values[3] === 'succeeded' &&
          step.batchCount !== null &&
          step.batchesDone !== step.batchCount
        )
          throw refuse();
        step.status = values[3];
        writes += 1;
        return { outcome: values[3], publication: { revision: writes } };
      }
      case 'finalize_job_execution': {
        const execution = executionOf(values[0], values[1]);
        const status = values[2];
        const successCount = values[3];
        const failureCount = values[4];
        const code = values[5];
        if (
          [
            'completed',
            'completed-with-errors',
            'failed',
            'needs-review',
            'cancelled',
          ].includes(execution.status)
        ) {
          if (
            execution.status === status &&
            execution.successCount === successCount &&
            execution.failureCount === failureCount &&
            (execution.failure ?? null) === (code ?? null)
          )
            return { outcome: 'done', publication: null };
          throw refuse();
        }
        if (
          (status === 'completed' || status === 'completed-with-errors') &&
          execution.steps.some(
            (entry) =>
              !['succeeded', 'failed', 'cancelled', 'skipped'].includes(
                entry.status,
              ),
          )
        )
          throw refuse();
        if (status === 'completed' && (failureCount !== 0 || code !== null))
          throw refuse();
        if (
          status === 'completed-with-errors' &&
          (successCount === 0 || failureCount === 0)
        )
          throw refuse();
        if (status === 'cancelled' && !execution.cancelRequested)
          throw refuse();
        execution.status = status;
        execution.successCount = successCount;
        execution.failureCount = failureCount;
        execution.failure = code;
        writes += 1;
        return {
          outcome: 'done',
          status,
          publication: { revision: writes },
        };
      }
      case 'record_entity_jobs': {
        const [customerId, id, rows] = values;
        executionOf(customerId, id);
        const parsed = JSON.parse(rows);
        if (!Array.isArray(parsed) || parsed.length > 1000) throw refuse();
        return parsed.length;
      }
      default:
        throw new Error(`unexpected function ${name}`);
    }
  };

  const database = {
    calls,
    screenCalls,
    applyCalls,
    connection,
    async query(text, values = []) {
      if (text.includes('SET LOCAL idle_in_transaction_session_timeout'))
        return { rows: [] };
      if (text.includes('FROM cc.jobs')) {
        if (values[0] !== row.jobId || values[1] !== customerId)
          return { rows: [] };
        return { rows: [{ ...row }] };
      }
      if (text.includes('FROM cc.screen_job_batch_scope')) {
        const items = JSON.parse(values[2]);
        screenCalls.push({ values, items });
        return {
          rows: items.map((item) => ({
            itemId: item.id,
            currentPath: null,
            outside: false,
          })),
        };
      }
      const name = /cc\.([a-z_]+)\(/.exec(text)?.[1];
      if (!name) throw new Error(`unexpected query ${text}`);
      calls.push({ name, values });
      if (name === 'read_job_step_connection')
        return {
          rows: [
            {
              result: connection.ready
                ? readyConnection
                : { outcome: 'connection-changed' },
            },
          ],
        };
      if (name === 'apply_user_category_job') {
        const payload = JSON.parse(values[3]);
        applyCalls.push({
          customerId: values[0],
          executionId: values[1],
          batch: values[2],
          payload,
        });
        const schemaChanged =
          payload.outcome === 'succeeded' ||
          payload.categories !== null ||
          payload.schema !== null;
        return { rows: [{ result: { applied: 1, schemaChanged } }] };
      }
      return { rows: [{ result: run(name, values) }] };
    },
    async transaction(work) {
      return await work(database);
    },
    count(name) {
      return calls.filter((call) => call.name === name).length;
    },
    execution(executionId) {
      return executions.get(executionId);
    },
    cancel(executionId) {
      const execution = executions.get(executionId);
      if (!execution) throw new Error(`unknown execution ${executionId}`);
      execution.cancelRequested = true;
    },
  };
  return database;
}

/** One job, its jobConfig file, and the production frame over the fakes and a job root. */
async function frameScenario(over = {}) {
  const scenarioJobId = over.jobId ?? randomUUID();
  const options = over.options ?? editOptions();
  const database = frameDatabase({ jobId: scenarioJobId });
  const result = {
    jobId: scenarioJobId,
    database,
    writer:
      over.writer ??
      writerOf({
        category,
        updateCategory: successBatch(category()),
        deleteCategory: successBatch(null),
      }),
    reader: over.reader ?? readerOf({ categories: [category()] }),
    cache: over.cache ?? cacheOf(),
    credential: over.credential ?? credentialOf(),
  };
  const dependencies = dependenciesOf({
    database,
    writer: result.writer,
    reader: result.reader,
    cache: result.cache,
    credential: result.credential,
    sleep: over.sleep,
    readTimeoutMilliseconds: over.readTimeoutMilliseconds,
    readBackPauseMilliseconds: over.readBackPauseMilliseconds,
  });
  const definitions = userSchemaJobTypes(dependencies);
  result.store = await createJobFileStore({ location: jobRoot });
  result.frame = new JobStepFrame({
    database,
    store: result.store,
    types: new Map(definitions.map((entry) => [entry.type, entry])),
    now: over.now ?? (() => stamp),
  });
  await result.store.writeJson(
    jobConfigPath(scenarioJobId),
    {
      type: 'userSchemaChange',
      createdBy: correlationId,
      createdOn: stamp.toISOString(),
      options,
      data: { categories: over.items ?? [item()] },
      jobId: scenarioJobId,
      customerId,
      batchSize: 1,
      correlationId,
    },
    1_000_000,
  );
  return result;
}

async function startFrameRun(scenario) {
  const started = await scenario.frame.run(
    {
      step: 'begin',
      customerId,
      jobId: scenario.jobId,
      correlationId,
      kestraExecutionId: `kestra-${randomUUID()}`,
    },
    frameSignal(),
  );
  await scenario.frame.run(
    {
      step: 'split',
      customerId,
      jobId: scenario.jobId,
      correlationId,
      executionId: started.executionId,
    },
    frameSignal(),
  );
  return started.executionId;
}

async function frameStep(
  scenario,
  executionId,
  step,
  batch = 0,
  attempt = 0,
  failed = false,
) {
  return await scenario.frame.run(
    {
      step,
      customerId,
      jobId: scenario.jobId,
      correlationId,
      executionId,
      batch,
      attempt,
      ...(failed ? { failed: true } : {}),
    },
    frameSignal(),
  );
}

const frameResultFile = (scenario, executionId, step, batch = 0) =>
  scenario.store.readJson(
    batchResultsPath(scenario.jobId, executionId, step, batch),
    1_000_000,
  );

test('real frame: an edit completes through every step of the category type', async () => {
  const writer = writerOf({
    category,
    updateCategory: successBatch(category()),
  });
  const scenario = await frameScenario({ writer });
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.deepEqual(await frameStep(scenario, executionId, 'verifyApiData'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.deepEqual(
    await frameStep(scenario, executionId, 'updateEntityCache'),
    { outcome: 'succeeded', successCount: 1, failureCount: 0 },
  );
  const summary = await frameStep(scenario, executionId, 'finalize');
  assert.equal(summary.status, 'completed');
  assert.equal(summary.successCount, 1);
  assert.equal(summary.failureCount, 0);
  assert.deepEqual(
    writer.calls.map((call) => call.name),
    ['category', 'updateCategory'],
  );
  assert.equal(scenario.database.count('read_job_step_connection'), 2);
  assert.equal(scenario.database.applyCalls.length, 1);
  assert.equal(scenario.database.applyCalls[0].payload.outcome, 'succeeded');
  assert.equal(scenario.database.applyCalls[0].payload.schema.etag, 'etag-1');
  assert.deepEqual(
    scenario.cache.calls.map((call) => call.name),
    ['increment', 'publish'],
  );
  const results = await scenario.store.readJson(
    resultsPath(scenario.jobId, executionId),
    1_000_000,
  );
  assert.equal(results.status, 'completed');
  assert.equal(results.success.length, 1);
  assert.equal(results.success[0][schemaId].schema.etag, 'etag-1');
  assert.deepEqual(results.failure, []);
});

test('cancel before send: a category write cancelled before its request sends nothing', async () => {
  const state = {};
  let sent = 0;
  const calls = [];
  const writer = {
    calls,
    async category() {
      calls.push('category');
      return category();
    },
    async updateCategory(credential, customer, id, etag, value, signal, gate) {
      calls.push('updateCategory');
      // The person cancels after the guard read and the token mint, before the request.
      state.scenario.database.cancel(state.executionId);
      if (gate && (await gate()) === false) throw new CategorySendRefused();
      sent += 1;
      return successBatch(category());
    },
    async insertCategory() {
      throw new Error('unexpected insert');
    },
    async deleteCategory() {
      throw new Error('unexpected delete');
    },
  };
  const scenario = await frameScenario({ writer });
  const executionId = await startFrameRun(scenario);
  state.scenario = scenario;
  state.executionId = executionId;
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'cancelled',
    successCount: 0,
    failureCount: 1,
  });
  assert.equal(sent, 0, 'no category request reached the Google writer');
  assert.deepEqual(calls, ['category', 'updateCategory']);
  const file = await frameResultFile(scenario, executionId, 'updateApiData');
  assert.equal(file.success.length, 0);
  assert.deepEqual(file.failure, [
    {
      [schemaId]: {
        error: 'cancelled',
        outcome: 'failed',
        observedAt: stamp.toISOString(),
      },
    },
  ]);
});

test('R1: a category write cancelled during journal preparation sends no request', async () => {
  let sent = 0;
  const writer = {
    async category() {
      return category();
    },
    async updateCategory(credential, customer, id, etag, value, signal, gate) {
      // The handler's gate includes the journal write inside the send transaction.
      if (gate && (await gate()) === false) throw new CategorySendRefused();
      sent += 1;
      return successBatch(category());
    },
    async insertCategory() {
      throw new Error('unexpected insert');
    },
    async deleteCategory() {
      throw new Error('unexpected delete');
    },
  };
  const scenario = await frameScenario({ writer });
  const executionId = await startFrameRun(scenario);
  const write = scenario.store.writeJson.bind(scenario.store);
  let cancelledAtJournal = false;
  scenario.store.writeJson = async (path, value, maximum) => {
    if (
      !cancelledAtJournal &&
      value !== null &&
      typeof value === 'object' &&
      Array.isArray(value.sent)
    ) {
      // The cancel request arrives while the worker writes the sent journal record, after the
      // gate's first cancel read and before its operation-start record (review round 1, R1).
      cancelledAtJournal = true;
      scenario.database.cancel(executionId);
    }
    return await write(path, value, maximum);
  };
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'cancelled',
    successCount: 0,
    failureCount: 1,
  });
  assert.equal(cancelledAtJournal, true, 'the journal write ran');
  assert.equal(sent, 0, 'no category request reached the Google writer');
  const file = await frameResultFile(scenario, executionId, 'updateApiData');
  assert.deepEqual(file.failure, [
    {
      [schemaId]: {
        error: 'cancelled',
        outcome: 'failed',
        observedAt: stamp.toISOString(),
      },
    },
  ]);
});

test('R1: an edit writes nothing when the connection changes during its guard read', async () => {
  const holder = {};
  const writer = writerOf({
    category: () => {
      holder.scenario.database.connection.ready = false;
      return category();
    },
    updateCategory: successBatch(category()),
  });
  const scenario = await frameScenario({ writer });
  holder.scenario = scenario;
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.deepEqual(
    writer.calls.map((call) => call.name),
    ['category'],
  );
  assert.equal(scenario.database.count('read_job_step_connection'), 2);
  const file = await frameResultFile(scenario, executionId, 'updateApiData');
  assert.deepEqual(file.success, []);
  assert.equal(file.failure.length, 1);
  assert.equal(file.failure[0][schemaId].error, 'connection-changed');
  assert.equal(file.failure[0][schemaId].connection, 'connection-changed');
});

test('R1: a delete writes nothing when the connection changes during its guard read', async () => {
  const holder = {};
  const writer = writerOf({
    category: () => {
      holder.scenario.database.connection.ready = false;
      return category();
    },
    deleteCategory: successBatch(null),
  });
  const scenario = await frameScenario({
    writer,
    options: editOptions({
      action: 'delete-category',
      body: null,
      changes: [],
    }),
  });
  holder.scenario = scenario;
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  assert.deepEqual(
    writer.calls.map((call) => call.name),
    ['category'],
  );
  assert.equal(scenario.database.count('read_job_step_connection'), 2);
  const file = await frameResultFile(scenario, executionId, 'updateApiData');
  assert.deepEqual(file.success, []);
  assert.equal(file.failure.length, 1);
  assert.equal(file.failure[0][schemaId].error, 'connection-changed');
  assert.equal(file.failure[0][schemaId].connection, 'connection-changed');
});

test('R1: an unchanged connection completes the edit and the delete with one write', async () => {
  for (const action of ['edit-category', 'delete-category']) {
    const writer = writerOf({
      category,
      updateCategory: successBatch(category()),
      deleteCategory: successBatch(null),
    });
    const scenario = await frameScenario({
      writer,
      options: editOptions(
        action === 'delete-category' ? { action, body: null } : {},
      ),
    });
    const executionId = await startFrameRun(scenario);
    await frameStep(scenario, executionId, 'updateApiData');
    assert.deepEqual(
      writer.calls.map((call) => call.name),
      [
        'category',
        action === 'edit-category' ? 'updateCategory' : 'deleteCategory',
      ],
      `${action} writes once after the guard`,
    );
    assert.equal(scenario.database.count('read_job_step_connection'), 2);
    const file = await frameResultFile(scenario, executionId, 'updateApiData');
    assert.equal(file.success.length, 1);
    assert.deepEqual(file.failure, []);
  }
});

test('real frame: an unknown create reads back the category and completes', async () => {
  const writer = writerOf({
    insertCategory: failureBatch({
      kind: 'transient',
      status: 0,
      reason: 'ETIMEDOUT',
      attempts: { quota: 0, transient: 2 },
      body: null,
    }),
    category: category(),
  });
  const scenario = await frameScenario({
    options: createOptions(),
    items: [{ [schemaName]: { before: null } }],
    writer,
  });
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  const updateFile = await frameResultFile(
    scenario,
    executionId,
    'updateApiData',
  );
  assert.equal(updateFile.failure[0][schemaName].error, 'unknown');
  assert.equal(updateFile.failure[0][schemaName].fallback, 'network-failure');
  assert.deepEqual(await frameStep(scenario, executionId, 'verifyApiData'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  const verifyFile = await frameResultFile(
    scenario,
    executionId,
    'verifyApiData',
  );
  assert.deepEqual(verifyFile.failure, []);
  assert.equal(verifyFile.success[0][schemaName].outcome, 'succeeded');
  assert.equal(verifyFile.success[0][schemaName].schema.etag, 'etag-1');
  await frameStep(scenario, executionId, 'updateEntityCache');
  const summary = await frameStep(scenario, executionId, 'finalize');
  assert.equal(summary.status, 'completed');
  assert.equal(summary.successCount, 1);
  assert.deepEqual(
    writer.calls.map((call) => call.name),
    ['insertCategory', 'category'],
  );
  assert.equal(scenario.database.count('read_job_step_connection'), 2);
  assert.equal(scenario.database.applyCalls.length, 1);
  assert.equal(scenario.database.applyCalls[0].payload.outcome, 'succeeded');
});

test('real frame: a refusal listing reaches the cache call through the verify file', async () => {
  const listing = [category({ displayName: 'Taken' })];
  const writer = writerOf({
    insertCategory: failureBatch({
      kind: 'rejected',
      status: 409,
      reason: 'Already exists',
      attempts: { quota: 0, transient: 0 },
      body: null,
    }),
  });
  const reader = readerOf({ categories: listing });
  const scenario = await frameScenario({
    options: createOptions(),
    items: [{ [schemaName]: { before: null } }],
    writer,
    reader,
  });
  const executionId = await startFrameRun(scenario);
  await frameStep(scenario, executionId, 'updateApiData');
  const updateFile = await frameResultFile(
    scenario,
    executionId,
    'updateApiData',
  );
  assert.equal(updateFile.failure[0][schemaName].error, 'name-in-use');
  assert.equal(updateFile.failure[0][schemaName].categories, undefined);
  await frameStep(scenario, executionId, 'verifyApiData');
  const verifyFile = await frameResultFile(
    scenario,
    executionId,
    'verifyApiData',
  );
  assert.deepEqual(verifyFile.failure[0][schemaName].categories, listing);
  assert.equal(verifyFile.failure[0][schemaName].verifiedBy, 'listing');
  await frameStep(scenario, executionId, 'updateEntityCache');
  assert.equal(scenario.database.applyCalls.length, 1);
  const payload = scenario.database.applyCalls[0].payload;
  assert.equal(payload.outcome, 'failed');
  assert.equal(payload.key, schemaName);
  assert.deepEqual(payload.categories, listing);
  assert.equal(payload.schema, null);
  assert.deepEqual(
    scenario.cache.calls.map((call) => call.name),
    ['increment', 'publish'],
  );
  const summary = await frameStep(scenario, executionId, 'finalize');
  assert.equal(summary.status, 'failed');
  assert.equal(summary.failureCount, 1);
  assert.equal(scenario.database.execution(executionId).failure, 'name-in-use');
  const results = await scenario.store.readJson(
    resultsPath(scenario.jobId, executionId),
    1_000_000,
  );
  assert.equal(results.status, 'failed');
  assert.deepEqual(results.failure[0][schemaName].categories, listing);
  assert.equal(scenario.reader.calls.length, 1);
});

test('real frame: a recorded updateApiData replay sends no second write', async () => {
  const writer = writerOf({
    category,
    updateCategory: successBatch(category()),
  });
  const scenario = await frameScenario({ writer });
  const executionId = await startFrameRun(scenario);
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.deepEqual(
    writer.calls.map((call) => call.name),
    ['category', 'updateCategory'],
  );
  const readsAfterFirst = scenario.database.count('read_job_step_connection');
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'done',
    successCount: 1,
    failureCount: 0,
  });
  assert.deepEqual(
    writer.calls.map((call) => call.name),
    ['category', 'updateCategory'],
  );
  assert.equal(
    scenario.database.count('read_job_step_connection'),
    readsAfterFirst,
  );
  await frameStep(scenario, executionId, 'verifyApiData');
  await frameStep(scenario, executionId, 'updateEntityCache');
  const summary = await frameStep(scenario, executionId, 'finalize');
  assert.equal(summary.status, 'completed');
  assert.deepEqual(await frameStep(scenario, executionId, 'updateApiData'), {
    outcome: 'succeeded',
    successCount: 1,
    failureCount: 0,
  });
  assert.deepEqual(
    writer.calls.map((call) => call.name),
    ['category', 'updateCategory'],
  );
});

test('itemActions: the category type names users:schema-manage with no entity path', () => {
  const [definition] = userSchemaJobTypes(dependenciesOf());
  const scope = definition.itemActions(item(), editOptions());
  assert.deepEqual(scope, {
    entity: null,
    actions: ['users:schema-manage'],
  });
  assert.equal('destination' in scope, false);
});

test('a skipped category item makes no provider call', async () => {
  const scenario = await frameScenario();
  const screenCalls = [];
  const answerQuery = scenario.database.query;
  scenario.database.query = async (text, values) => {
    if (String(text).includes('FROM cc.screen_job_batch_scope')) {
      const items = JSON.parse(values[2]);
      screenCalls.push({ values, items });
      return {
        rows: items.map((entry) => ({
          itemId: entry.id,
          currentPath: null,
          outside: true,
        })),
      };
    }
    return await answerQuery(text, values);
  };
  const executionId = await startFrameRun(scenario);
  const answer = await frameStep(scenario, executionId, 'updateApiData');
  assert.equal(answer.successCount, 0);
  assert.equal(answer.failureCount, 1);
  assert.equal(screenCalls.length, 1);
  const categoryId = Object.keys(item())[0];
  assert.deepEqual(screenCalls[0].items, [
    { id: categoryId, entity: null, actions: ['users:schema-manage'] },
  ]);
  assert.equal(scenario.writer.calls.length, 0);
  assert.equal(scenario.reader.calls.length, 0);
  assert.equal(scenario.credential.opens.length, 0);
  const file = await frameResultFile(scenario, executionId, 'updateApiData');
  assert.deepEqual(file.failure, [
    { [categoryId]: { error: 'skipped', reason: 'permission-changed' } },
  ]);
});
