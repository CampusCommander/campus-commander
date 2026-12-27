import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  batchPath,
  batchResultsPath,
  batchResultsRoundPath,
} from '@campus/job-files';
import * as batchDouble from '../../libs/google-connection/src/lib/batch-fake.mjs';
import {
  accountDirectory,
  googleError,
  importItem,
  startAccountRun,
} from './user-account-job.fixture.mjs';
import { readBackTests, untimed } from './user-write-read-back.fixture.mjs';

/**
 * The change job type of a user import (S5-W3). Each test runs the production frame, job type,
 * and Google user writer against the directory double, so each request counts on the Google side.
 */

readBackTests('import', batchDouble);

let location;
before(async () => {
  location = await mkdtemp(join(tmpdir(), 'cc-user-import-apply-job-'));
});
after(async () => {
  if (location) await rm(location, { recursive: true, force: true });
});

const unavailable = { message: 'job-step-unavailable' };
const field = (fieldName, over = {}) => ({
  schemaName: 'StudentInfo',
  fieldName,
  fieldType: 'STRING',
  multiValued: false,
  ...over,
});
const baseFields = [field('Homeroom'), field('Locker')];
const change = {
  status: (from = 'active', to = 'suspended') => ({
    type: 'status',
    currentValue: from,
    newValue: to,
  }),
  unit: (from = '/Schools/A', to = '/Schools/B') => ({
    type: 'org-unit',
    currentValue: from,
    newValue: to,
  }),
  attr: ({
    category = 'StudentInfo',
    field: fieldName = 'Homeroom',
    from = 'B11',
    to = 'B12',
  } = {}) => ({
    type: 'attribute',
    attribute: `attr:${category}.${fieldName}`,
    label: fieldName,
    currentValue: from,
    newValue: to,
  }),
  clear: ({
    category = 'StudentInfo',
    field: fieldName = 'Locker',
    from = 'L1',
  } = {}) => ({
    type: 'attribute',
    attribute: `attr:${category}.${fieldName}`,
    label: fieldName,
    currentValue: from,
    newValue: null,
  }),
};
const importRow = (
  userId,
  changes,
  { row = 2, primaryEmail = `${userId}@example.org` } = {},
) => ({
  [userId]: { row, primaryEmail, changes },
});
const rows = (...entries) => Object.assign({}, ...entries);

/** Define one own data property, for the names that JS treats as inherited. */
const ownRecord = (entries) => {
  const result = {};
  for (const [key, value] of entries)
    Object.defineProperty(result, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  return result;
};

/** Start one import change run on the directory double. */
const startImport = async ({
  userIds,
  items,
  hooks = {},
  options = {},
  directory,
  ...rest
} = {}) => {
  const list = items ?? (userIds ?? ['u1']).map(importItem);
  const ids = userIds ?? list.map((item) => Object.keys(item)[0]);
  return await startAccountRun(location, {
    family: 'import',
    action: 'import',
    userIds: ids,
    items: list,
    directory: directory ?? accountDirectory(batchDouble, ids, hooks),
    options: { fields: baseFields, ...options },
    ...rest,
  });
};

const seedSchemas = (run, userId, customSchemas) => {
  run.directory.users.get(userId).customSchemas = customSchemas;
};

test('S5-W3: each mix of changes leaves as one request with its exact body', async () => {
  const kinds = ['status', 'unit', 'attribute', 'clear'];
  for (let mask = 1; mask < 16; mask += 1) {
    const chosen = kinds.filter((_, index) => mask & (1 << index));
    const name = chosen.join('+');
    const changes = [];
    if (chosen.includes('status')) changes.push(change.status());
    if (chosen.includes('unit')) changes.push(change.unit());
    if (chosen.includes('attribute')) changes.push(change.attr());
    if (chosen.includes('clear')) changes.push(change.clear());
    const run = await startImport({
      items: [importRow('u1', changes)],
    });
    seedSchemas(run, 'u1', {
      StudentInfo: { Homeroom: 'B11', Locker: 'L1' },
    });
    assert.deepEqual(await run.complete(), {
      status: 'completed',
      successCount: 1,
      failureCount: 0,
    });
    const sent = run.directory.writes();
    assert.equal(sent.length, 1, name);
    assert.equal(
      sent[0].method,
      chosen.includes('clear') ? 'PUT' : 'PATCH',
      name,
    );
    assert.equal(sent[0].path, '/admin/directory/v1/users/u1', name);
    const body = {};
    if (chosen.includes('status')) body.suspended = true;
    if (chosen.includes('unit')) body.orgUnitPath = '/Schools/B';
    if (chosen.includes('attribute') || chosen.includes('clear')) {
      const category = {};
      if (chosen.includes('attribute')) category.Homeroom = 'B12';
      if (chosen.includes('clear')) category.Locker = null;
      body.customSchemas = { StudentInfo: category };
    }
    assert.deepEqual(sent[0].body, body, name);
    const expectedObserved = {};
    if (chosen.includes('status') || chosen.includes('unit')) {
      expectedObserved.suspended = chosen.includes('status');
      expectedObserved.suspensionReason = chosen.includes('status')
        ? 'ADMIN'
        : null;
      expectedObserved.orgUnitPath = chosen.includes('unit')
        ? '/Schools/B'
        : '/Schools/A';
    }
    if (chosen.includes('attribute') || chosen.includes('clear')) {
      const category = {};
      category.Homeroom = chosen.includes('attribute') ? 'B12' : 'B11';
      if (!chosen.includes('clear')) category.Locker = 'L1';
      expectedObserved.customSchemas = { StudentInfo: category };
    }
    assert.deepEqual(
      untimed((await run.entries()).u1),
      {
        outcome: 'succeeded',
        googleStatus: 200,
        verifiedBy: 'read-back',
        observed: expectedObserved,
      },
      name,
    );
  }
});

test('S5-W3: a cleared attribute leaves as null, and a read without its category proves it', async () => {
  // Clearing one attribute of a category keeps its other attribute in the observed state.
  const first = await startImport({
    items: [importRow('u1', [change.clear()])],
  });
  seedSchemas(first, 'u1', {
    StudentInfo: { Homeroom: 'B11', Locker: 'L1' },
  });
  assert.equal((await first.complete()).status, 'completed');
  assert.deepEqual(first.directory.writes()[0].body, {
    customSchemas: { StudentInfo: { Locker: null } },
  });
  assert.equal(first.directory.writes()[0].method, 'PUT');
  assert.deepEqual((await first.entries()).u1.observed, {
    customSchemas: { StudentInfo: { Homeroom: 'B11' } },
  });
  // Clearing the last attribute removes the category from Google, which then leaves it out.
  const fields = [field('One', { schemaName: 'Solo' })];
  const second = await startImport({
    items: [
      importRow('u2', [
        change.clear({ category: 'Solo', field: 'One', from: 'x' }),
      ]),
    ],
    options: { fields },
  });
  seedSchemas(second, 'u2', { Solo: { One: 'x' } });
  assert.equal((await second.complete()).status, 'completed');
  assert.deepEqual(second.directory.writes()[0].body, {
    customSchemas: { Solo: { One: null } },
  });
  assert.equal(second.directory.users.get('u2').customSchemas.Solo, undefined);
  assert.deepEqual(untimed((await second.entries()).u2).observed, {
    customSchemas: { Solo: {} },
  });
  const attributeCalls = second.database.valuesOf(
    'apply_user_attribute_job_values',
  );
  assert.equal(attributeCalls.length, 1);
  const entities = JSON.parse(attributeCalls[0][3]);
  assert.deepEqual(
    entities.map(({ covered }) => covered),
    [['Solo']],
  );
  assert.deepEqual(entities[0].observed, {});
  assert.deepEqual(
    second.database.valuesOf('apply_user_account_job_values'),
    [],
  );
});

test('S5-W3: an attribute with an inherited name is written and compared', async () => {
  const fields = [
    {
      schemaName: '__proto__',
      fieldName: 'constructor',
      fieldType: 'STRING',
      multiValued: false,
    },
  ];
  const run = await startImport({
    items: [
      importRow('u1', [
        change.attr({
          category: '__proto__',
          field: 'constructor',
          from: 'old',
          to: 'new',
        }),
      ]),
    ],
    options: { fields },
  });
  seedSchemas(
    run,
    'u1',
    ownRecord([['__proto__', ownRecord([['constructor', 'old']])]]),
  );
  assert.equal((await run.complete()).status, 'completed');
  const sent = run.directory.writes()[0];
  assert.equal(sent.method, 'PATCH');
  assert.deepEqual(Object.keys(sent.body.customSchemas), ['__proto__']);
  const sentCategory = sent.body.customSchemas['__proto__'];
  assert.equal(Object.hasOwn(sentCategory, 'constructor'), true);
  assert.equal(sentCategory.constructor, 'new');
  const entry = (await run.entries()).u1;
  assert.equal(entry.outcome, 'succeeded');
  assert.deepEqual(Object.keys(entry.observed.customSchemas), ['__proto__']);
  const observedCategory = entry.observed.customSchemas['__proto__'];
  assert.equal(Object.hasOwn(observedCategory, 'constructor'), true);
  assert.equal(observedCategory.constructor, 'new');
  const entities = JSON.parse(
    run.database.valuesOf('apply_user_attribute_job_values')[0][3],
  );
  assert.deepEqual(entities[0].covered, ['__proto__']);
  assert.equal(Object.hasOwn(entities[0].observed, '__proto__'), true);
  assert.equal(entities[0].observed['__proto__'].constructor, 'new');
});

test('S5-W3: one field without its new value leaves the whole user Unknown', async () => {
  const item = importRow('u1', [
    change.status(),
    change.unit(),
    change.attr(),
    change.clear(),
  ]);
  const differences = {
    'the status differs': {
      shows: () => ({ suspended: false }),
    },
    'the unit differs': {
      shows: () => ({ orgUnitPath: '/Schools/C' }),
    },
    'one attribute differs': {
      shows: () => ({
        customSchemas: { StudentInfo: { Homeroom: 'B11' } },
      }),
    },
    'a cleared attribute that Google still shows': {
      shows: () => ({
        customSchemas: {
          StudentInfo: { Homeroom: 'B12', Locker: 'L1' },
        },
      }),
    },
  };
  for (const [name, hooks] of Object.entries(differences)) {
    const run = await startImport({ items: [item], hooks });
    assert.deepEqual(
      await run.complete(),
      { status: 'needs-review', successCount: 0, failureCount: 1 },
      name,
    );
    const entry = (await run.entries()).u1;
    assert.equal(entry.outcome, 'unknown', name);
    assert.equal(entry.reason, 'value-differs', name);
    assert.deepEqual(run.directory.passes(), {
      40: ['u1'],
      60: ['u1'],
      90: ['u1'],
    });
  }
  for (const fieldName of ['suspended', 'orgUnitPath']) {
    const run = await startImport({
      items: [item],
      hooks: {
        answer: (part, serve) => {
          if (part.method !== 'GET') return serve();
          const reply = serve();
          delete reply.body[fieldName];
          return reply;
        },
      },
    });
    assert.deepEqual(
      await run.complete(),
      { status: 'needs-review', successCount: 0, failureCount: 1 },
      fieldName,
    );
    const entry = (await run.entries()).u1;
    assert.equal(entry.outcome, 'unknown', fieldName);
    assert.equal(entry.reason, 'verification-failed', fieldName);
  }
});

test('S5-W3: an item outside its options sends nothing', async () => {
  const cases = {
    'no change': [importRow('u1', []), baseFields],
    'two equal status values': [
      importRow('u1', [change.status('active', 'active')]),
      baseFields,
    ],
    'a row number of one': [
      importRow('u1', [change.status()], { row: 1 }),
      baseFields,
    ],
    'an extra field of the entry': [
      {
        u1: {
          row: 2,
          primaryEmail: 'u1@example.org',
          changes: [change.status()],
          userName: 'Example',
        },
      },
      baseFields,
    ],
    'an attribute without its field': [importRow('u1', [change.attr()]), []],
    'an attribute of another field': [
      importRow('u1', [change.attr({ category: 'Other', field: 'Homeroom' })]),
      baseFields,
    ],
    'a field of the options with an extra key': [
      importRow('u1', [change.attr()]),
      [{ ...baseFields[0], extra: true }],
    ],
    'an option outside the schema': [
      importRow('u1', [change.status()]),
      baseFields,
      { unexpected: true },
    ],
  };
  for (const [name, [item, fields, extra = {}]] of Object.entries(cases)) {
    const run = await startImport({
      items: [item],
      options: { fields, ...extra },
    });
    await assert.rejects(run.step('updateApiData'), unavailable, name);
    assert.equal(run.directory.tokens(), 0, name);
    assert.deepEqual(run.directory.writes(), [], name);
    assert.deepEqual(run.directory.reads(), [], name);
    assert.deepEqual(await run.journal(), { sent: [], answered: [] }, name);
  }
});

test('S5-W3: the job options of a change job follow the contract', async () => {
  const { definition } = await startImport();
  const parse = (over) =>
    definition.handlers.updateApiData.rounds([], {
      roundSize: 250,
      fields: [],
      ...over,
    });
  for (const over of [
    {},
    { roundSize: 1 },
    { fields: baseFields },
    {
      fields: Array.from({ length: 100 }, (_, index) => field(`Field${index}`)),
    },
  ])
    assert.deepEqual(parse(over), []);
  for (const over of [
    { roundSize: 0 },
    { roundSize: 251 },
    { roundSize: 1.5 },
    { roundSize: '250' },
    { fields: 'all' },
    { fields: [field('Homeroom'), field('Homeroom')] },
    { fields: [field('Bad Name')] },
    { fields: [{ ...field('Homeroom'), fieldType: 'TEXT' }] },
    { fields: [{ ...field('Homeroom'), extra: true }] },
    {
      fields: Array.from({ length: 101 }, (_, index) => field(`Field${index}`)),
    },
    { source: 'selection' },
    { action: 'suspend' },
    { etags: [] },
  ])
    assert.throws(() => parse(over), {
      message: 'The import job options are invalid.',
    });
});

test('S5-W3: the type names its steps, its outcome rules, and its audit index', async () => {
  const { definition } = await startImport();
  assert.equal(definition.type, 'userImportApply');
  assert.equal(definition.dataKey, 'users');
  assert.deepEqual(definition.steps, [
    'updateApiData',
    'verifyApiData',
    'updateEntityCache',
  ]);
  assert.equal(definition.pollStep, 'verifyApiData');
  assert.equal(definition.resultStep, 'verifyApiData');
  assert.equal(definition.recordedOutcomeStep, 'updateApiData');
  assert.equal(definition.userWrite, true);
  assert.deepEqual(definition.entityIndex, {});
  assert.equal(definition.resultItem, undefined);
  assert.equal(typeof definition.keepItem, 'function');
  assert.equal(typeof definition.executionFailure, 'function');
});

test('S5-W3: a lost write answer, a missing part, and a 503 give one request and then the read-back', async () => {
  const timeout = () =>
    Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
  const cases = {
    'no answer': [
      {
        outer: (_round, { body }) =>
          /^(PATCH|PUT) /m.test(body) ? timeout() : undefined,
      },
      false,
      3,
    ],
    'a missing part': [
      {
        answer: (part, serve) => {
          if (part.method !== 'PATCH') return serve();
          serve();
          return null;
        },
      },
      true,
      1,
    ],
    'a 503': [
      {
        answer: (part, serve) =>
          part.method === 'GET' ? serve() : googleError(503, 'backendError'),
      },
      false,
      3,
    ],
    'a 503 after Google stored the change': [
      {
        answer: (part, serve) => {
          if (part.method === 'GET') return serve();
          serve();
          return googleError(503, 'backendError');
        },
      },
      true,
      1,
    ],
  };
  for (const [name, [hooks, stored, passes]] of Object.entries(cases)) {
    const run = await startImport({ items: [importItem('u1')], hooks });
    await run.step('updateApiData');
    const sent = await run.entries('updateApiData');
    assert.equal(sent.u1.outcome, 'unknown', name);
    assert.equal(run.directory.writes().length, 1, name);
    // A repeated step sends nothing again.
    await run.step('updateApiData');
    assert.equal(run.directory.writes().length, 1, name);
    await run.readBack();
    const entry = (await run.entries()).u1;
    assert.equal(entry.outcome, stored ? 'succeeded' : 'unknown', name);
    assert.equal(run.directory.reads().length, passes, name);
    assert.equal(
      (await run.finalize()).status,
      stored ? 'completed' : 'needs-review',
      name,
    );
  }
});

test('S5-W3: a 429 answer repeats inside one batch call', async () => {
  const run = await startImport({
    items: [importItem('u1')],
    hooks: {
      answer: (part, serve, round) => {
        if (part.method !== 'PATCH') return serve();
        if (round === 0) return googleError(429, 'rateLimitExceeded');
        serve();
        return { status: 200, body: { id: 'u1' } };
      },
    },
  });
  assert.equal((await run.complete()).status, 'completed');
  const writes = run.directory.writes();
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0].body, writes[1].body);
  assert.deepEqual(
    writes.map(({ method, path }) => [method, path]),
    [
      ['PATCH', '/admin/directory/v1/users/u1'],
      ['PATCH', '/admin/directory/v1/users/u1'],
    ],
  );
  assert.equal(run.directory.reads().length, 1);
  assert.equal((await run.entries()).u1.outcome, 'succeeded');
});

test('S5-W3: a refused write reads Failed for the whole user without a read', async () => {
  const refusals = [
    [400, 'invalid', 'request-failed'],
    [403, 'forbidden', 'permission-denied'],
    [404, 'notFound', 'not-found'],
    [409, 'conflict', 'request-failed'],
  ];
  const refusalReasons = {
    400: 'invalid',
    403: 'forbidden',
    404: 'Google could not find this user.',
    409: 'conflict',
  };
  for (const [status, reason, code] of refusals)
    for (const clear of [false, true]) {
      const label = `${status}, ${clear ? 'PUT' : 'PATCH'}`;
      const changes = clear
        ? [change.status(), change.clear()]
        : [change.status(), change.attr()];
      const run = await startImport({
        items: [importRow('u1', changes)],
        hooks: { answer: () => googleError(status, reason) },
      });
      assert.deepEqual(
        await run.complete(),
        { status: 'failed', successCount: 0, failureCount: 1 },
        label,
      );
      const sent = (await run.entries('updateApiData')).u1;
      assert.deepEqual(untimed(sent), {
        outcome: 'failed',
        error: code,
        reason: refusalReasons[status],
        googleReason: reason,
        googleStatus: status,
        verifiedBy: 'write-response',
      });
      assert.equal(run.directory.writes().length, 1, label);
      assert.equal(
        run.directory.writes()[0].method,
        clear ? 'PUT' : 'PATCH',
        label,
      );
      assert.deepEqual(run.directory.reads(), [], label);
    }
});

test('S5-W3: the protection read runs once before each round and covers only users with an account change', async () => {
  const run = await startImport({
    items: [
      importRow('u1', [change.status(), change.attr()], { row: 2 }),
      importRow('u2', [change.unit(), change.attr()], { row: 3 }),
      importRow('u3', [change.attr()], { row: 4 }),
    ],
    options: { roundSize: 1 },
  });
  assert.equal((await run.complete()).status, 'completed');
  const reads = run.database
    .valuesOf('user_protection')
    .map((values) => JSON.parse(values[2]).map(({ userId }) => userId));
  assert.deepEqual(reads, [['u1'], ['u2']]);
  const onlyAttribute = await startImport({
    userIds: ['u1'],
    items: [importRow('u1', [change.attr()])],
  });
  assert.equal((await onlyAttribute.complete()).status, 'completed');
  assert.deepEqual(onlyAttribute.database.valuesOf('user_protection'), []);
});

test('S5-W3: a user without a protection row is skipped', async () => {
  const run = await startImport({
    items: [
      importRow('u1', [change.status()], { row: 2 }),
      importRow('u2', [change.status()], { row: 3 }),
    ],
  });
  run.state.protection = (ids) =>
    ids
      .filter((userId) => userId !== 'u2')
      .map((userId) => ({ userId, connectionAccount: false }));
  assert.deepEqual(await run.complete(), {
    status: 'completed-with-errors',
    successCount: 1,
    failureCount: 1,
  });
  const entries = await run.entries();
  assert.equal(entries.u1.outcome, 'succeeded');
  assert.deepEqual(entries.u2, {
    error: 'skipped',
    reason: 'permission-changed',
  });
  assert.deepEqual(
    run.directory.writes().map(({ key }) => key),
    ['u1'],
  );
  assert.deepEqual(
    run.directory.reads().map(({ key }) => key),
    ['u1'],
  );
});

test('S5-W3: each cache call names the users of its own changes, and one event names each user once', async () => {
  const run = await startImport({
    items: [
      importRow('u1', [change.status()], { row: 2 }),
      importRow('u2', [change.attr()], { row: 3 }),
      importRow('u3', [change.status(), change.attr()], { row: 4 }),
    ],
  });
  assert.equal((await run.complete()).status, 'completed');
  const accountCalls = run.database.valuesOf('apply_user_account_job_values');
  const attributeCalls = run.database.valuesOf(
    'apply_user_attribute_job_values',
  );
  assert.equal(accountCalls.length, 1);
  assert.equal(attributeCalls.length, 1);
  const accountEntities = JSON.parse(accountCalls[0][3]);
  assert.deepEqual(accountEntities.map(({ userId }) => userId).sort(), [
    'u1',
    'u3',
  ]);
  for (const entity of accountEntities) {
    assert.equal(typeof entity.suspended, 'boolean');
    assert.equal(typeof entity.orgUnitPath, 'string');
    assert.equal(Object.hasOwn(entity, 'customSchemas'), false);
  }
  const attributeEntities = JSON.parse(attributeCalls[0][3]);
  assert.deepEqual(attributeEntities.map(({ userId }) => userId).sort(), [
    'u2',
    'u3',
  ]);
  for (const entity of attributeEntities) {
    assert.deepEqual(entity.covered, ['StudentInfo']);
    assert.deepEqual(Object.keys(entity.observed), ['StudentInfo']);
  }
  const publishes = run.events.filter((entry) => entry.event);
  assert.equal(publishes.length, 1);
  assert.deepEqual(publishes[0].event.ids.toSorted(), ['u1', 'u2', 'u3']);
  // A call without a user does not leave the worker.
  const statusOnly = await startImport({
    items: [importRow('u1', [change.status()])],
  });
  await statusOnly.complete();
  assert.deepEqual(
    statusOnly.database.valuesOf('apply_user_attribute_job_values'),
    [],
  );
  const attributeOnly = await startImport({
    items: [importRow('u1', [change.attr()])],
  });
  await attributeOnly.complete();
  assert.deepEqual(
    attributeOnly.database.valuesOf('apply_user_account_job_values'),
    [],
  );
});

test('S5-W3: each index row of an import names its result batch', async () => {
  const run = await startImport({ items: [importItem('u1')] });
  assert.equal((await run.complete()).status, 'completed');
  const results = await run.results();
  assert.equal(results.success.length, 1);
  const kept = results.success[0].u1;
  assert.deepEqual(Object.keys(kept).sort(), [
    'observedAt',
    'outcome',
    'verifiedBy',
  ]);
  assert.equal(kept.outcome, 'succeeded');
  assert.equal(kept.verifiedBy, 'read-back');
  assert.deepEqual(results.failure, []);
  // The read values stay in the batch file of verifyApiData.
  const full = (await run.entries()).u1;
  assert.equal(full.outcome, 'succeeded');
  assert.deepEqual(full.observed, {
    suspended: true,
    suspensionReason: 'ADMIN',
    orgUnitPath: '/Schools/B',
    customSchemas: { StudentInfo: { Homeroom: 'B12' } },
  });
  const indexCalls = run.database.valuesOf('record_entity_jobs');
  assert.equal(indexCalls.length, 1);
  const indexRows = JSON.parse(indexCalls[0][2]);
  assert.deepEqual(indexRows, [
    { itemKey: 'u1', entityId: 'u1', outcome: 'succeeded', batch: 0 },
  ]);
});

test('S5-W3: no log and no error holds a value of a user', async (t) => {
  const planted = 'planted-secret-value-XYZ';
  const plantedEmail = `u1@${planted.toLowerCase()}.example`;
  const logs = [];
  for (const name of ['log', 'info', 'warn', 'error'])
    t.mock.method(console, name, (...args) =>
      logs.push(args.map((arg) => String(arg)).join(' ')),
    );
  const failed = [];
  const answers = [];
  const chainText = (error) => {
    const parts = [];
    let current = error;
    for (let depth = 0; current !== undefined && depth < 10; depth += 1) {
      parts.push(String(current?.name ?? ''), String(current?.message ?? ''));
      parts.push(String(current?.stack ?? ''));
      current = current?.cause;
    }
    return parts.join('\n');
  };
  const capture = async (promise) => {
    try {
      answers.push(await promise);
    } catch (error) {
      failed.push(chainText(error));
    }
  };
  const run = await startImport({
    items: [
      importRow(
        'u1',
        [
          change.attr({
            category: 'StudentInfo',
            field: 'Homeroom',
            from: 'B11',
            to: planted,
          }),
        ],
        { primaryEmail: plantedEmail },
      ),
    ],
  });
  const { definition } = run;
  const attrChange = change.attr({
    category: 'Other',
    field: 'Homeroom',
    from: 'old',
    to: planted,
  });
  const broken = importRow('u1', [attrChange], {
    primaryEmail: plantedEmail,
  });
  assert.throws(
    () =>
      definition.itemActions(broken, {
        roundSize: 250,
        fields: baseFields,
      }),
    { message: 'The import job attribute change has no field.' },
  );
  assert.throws(
    () =>
      definition.itemActions(
        importRow('u1', [], { primaryEmail: plantedEmail }),
        {
          roundSize: 250,
          fields: baseFields,
        },
      ),
    { message: 'The import job item is invalid.' },
  );
  assert.throws(
    () =>
      definition.handlers.updateApiData.rounds([], {
        roundSize: 0,
        fields: [
          {
            schemaName: planted,
            fieldName: 'Homeroom',
            fieldType: 'BAD',
            multiValued: false,
          },
        ],
      }),
    { message: 'The import job options are invalid.' },
  );
  // A broken item ends the step with a fixed refusal.
  const brokenRun = await startImport({
    items: [broken],
    options: { fields: baseFields },
  });
  await capture(brokenRun.step('updateApiData'));
  // An aborted step and a database fault name no value either.
  const aborted = new AbortController();
  aborted.abort();
  await capture(brokenRun.step('updateApiData', { signal: aborted.signal }));
  const faulting = await startImport({
    items: [
      importRow(
        'u1',
        [
          change.attr({
            category: 'StudentInfo',
            field: 'Homeroom',
            from: 'B11',
            to: planted,
          }),
        ],
        { primaryEmail: plantedEmail },
      ),
    ],
  });
  await faulting.step('updateApiData');
  await faulting.readBack();
  const { query } = faulting.database;
  faulting.database.query = async (text, values) => {
    if (text.includes('apply_user_attribute_job_values'))
      throw new Error(`database failed ${planted}`);
    return await query(text, values);
  };
  await capture(faulting.step('updateEntityCache'));
  // The results hold outcomes alone.
  const results = await run.complete();
  answers.push(results);
  const resultsText = JSON.stringify(await run.results());
  assert.equal(resultsText.includes(planted), false);
  assert.equal(resultsText.includes('customSchemas'), false);
  // No captured text carries the planted value or email.
  for (const text of [
    logs.join('\n'),
    failed.join('\n'),
    JSON.stringify(answers),
  ])
    assert.equal(text.includes(planted), false, text.slice(0, 200));
  for (const text of [
    logs.join('\n'),
    failed.join('\n'),
    JSON.stringify(answers),
    resultsText,
  ]) {
    assert.equal(text.includes(plantedEmail), false);
    assert.equal(text.includes(planted.toUpperCase()), false);
  }
  assert.ok(failed.length > 0);
});

test('S5-W3: an unreadable or wrongly typed read value leaves the whole user Unknown', async () => {
  const timeout = () =>
    Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
  const boolField = field('Access', {
    schemaName: 'Campus',
    fieldType: 'BOOL',
  });
  const boolList = field('Flags', {
    schemaName: 'Campus',
    fieldType: 'BOOL',
    multiValued: true,
  });
  const countField = field('Count', { fieldType: 'INT64' });
  const cases = [
    {
      name: 'an unreadable Boolean',
      fields: [boolField],
      stored: { Campus: { Access: 'unreadable' } },
      change: change.attr({
        category: 'Campus',
        field: 'Access',
        from: 'unreadable',
        to: false,
      }),
    },
    {
      name: 'a Boolean list entry without a value',
      fields: [boolList],
      stored: { Campus: { Flags: [{ type: 'home' }] } },
      change: change.attr({
        category: 'Campus',
        field: 'Flags',
        from: [{ type: 'home' }],
        to: [{ value: false }],
      }),
    },
    {
      name: 'a Boolean read for a text change',
      fields: [field('Homeroom')],
      stored: { StudentInfo: { Homeroom: false } },
      change: change.attr({ from: 'B11', to: 'Bus' }),
    },
    {
      name: 'a Boolean read for the text false',
      fields: [field('Homeroom')],
      stored: { StudentInfo: { Homeroom: false } },
      change: change.attr({ from: 'B11', to: 'false' }),
    },
    {
      name: 'a Boolean read for a whole number',
      fields: [countField],
      stored: { StudentInfo: { Count: true } },
      change: change.attr({ field: 'Count', from: '1', to: 1 }),
    },
    {
      name: 'a Boolean read for a decimal number',
      fields: [field('Rate', { fieldType: 'DOUBLE' })],
      stored: { StudentInfo: { Rate: true } },
      change: change.attr({ field: 'Rate', from: 2.5, to: 1 }),
    },
    {
      name: 'an unreadable whole number',
      fields: [countField],
      stored: { StudentInfo: { Count: 'unreadable' } },
      change: change.attr({ field: 'Count', from: '1', to: 1 }),
    },
    {
      name: 'a padded whole number',
      fields: [countField],
      stored: { StudentInfo: { Count: ' 7 ' } },
      change: change.attr({ field: 'Count', from: '1', to: 7 }),
    },
    {
      name: 'a whole number with a leading zero',
      fields: [countField],
      stored: { StudentInfo: { Count: '07' } },
      change: change.attr({ field: 'Count', from: '1', to: 7 }),
    },
    {
      name: 'a decimal number written with an exponent',
      fields: [field('Rate', { fieldType: 'DOUBLE' })],
      stored: { StudentInfo: { Rate: '1.5e0' } },
      change: change.attr({ field: 'Rate', from: 2.5, to: 1.5 }),
    },
    {
      name: 'an unsafe whole number',
      fields: [countField],
      stored: { StudentInfo: { Count: '9007199254740992' } },
      change: change.attr({
        field: 'Count',
        from: '1',
        to: 9007199254740992,
      }),
    },
    {
      name: 'a list for a single value',
      fields: [field('Homeroom')],
      stored: { StudentInfo: { Homeroom: ['Bus', 'Rail'] } },
      change: change.attr({ from: 'B11', to: ['Bus', 'Rail'] }),
    },
    {
      name: 'a Boolean list entry unreadable beside a value',
      fields: [boolList],
      stored: { Campus: { Flags: [{ type: 'home' }, false] } },
      change: change.attr({
        category: 'Campus',
        field: 'Flags',
        from: [{ value: true }],
        to: [{ value: false }],
      }),
    },
    {
      name: 'a Boolean list with an extra entry',
      fields: [boolList],
      stored: { Campus: { Flags: [{ value: false }, true] } },
      change: change.attr({
        category: 'Campus',
        field: 'Flags',
        from: [{ value: true }],
        to: [{ value: false }],
      }),
    },
    {
      name: 'a Boolean list with an unreadable entry in the request and the read',
      fields: [boolList],
      stored: { Campus: { Flags: [{ type: 'home' }, false] } },
      change: change.attr({
        category: 'Campus',
        field: 'Flags',
        from: [{ value: true }],
        to: [{ type: 'home' }, { value: false }],
      }),
    },
    {
      name: 'a requested Boolean that is unreadable',
      fields: [boolField],
      stored: { Campus: { Access: 'unreadable' } },
      change: change.attr({
        category: 'Campus',
        field: 'Access',
        from: true,
        to: 'unreadable',
      }),
    },
    {
      name: 'an infinite decimal number',
      fields: [field('Rate', { fieldType: 'DOUBLE' })],
      stored: { StudentInfo: { Rate: `1${'0'.repeat(400)}` } },
      change: change.attr({
        field: 'Rate',
        from: '1',
        to: `1${'0'.repeat(400)}`,
      }),
    },
  ];
  for (const { name, fields, stored, change: attributeChange } of cases) {
    let sent = 0;
    const run = await startImport({
      items: [importRow('u1', [attributeChange])],
      options: { fields },
      hooks: {
        outer: (_round, { body }) => {
          if (!/^(PATCH|PUT) /m.test(body)) return undefined;
          sent += 1;
          return timeout();
        },
      },
    });
    seedSchemas(run, 'u1', stored);
    assert.deepEqual(
      await run.complete(),
      { status: 'needs-review', successCount: 0, failureCount: 1 },
      name,
    );
    const entry = (await run.entries()).u1;
    assert.equal(entry.outcome, 'unknown', name);
    assert.equal(entry.reason, 'value-differs', name);
    assert.equal(sent, 1, name);
    assert.equal(run.directory.reads().length, 3, name);
    assert.deepEqual(run.sleeps, [40_000, 20_000, 30_000], name);
    assert.deepEqual(
      run.database.valuesOf('apply_user_attribute_job_values'),
      [],
      name,
    );
    assert.deepEqual(
      run.database.valuesOf('apply_user_account_job_values'),
      [],
      name,
    );
    assert.deepEqual(run.events, [], name);
  }
});

test('S5-W3: an unproved change of one user leaves it out of the cache', async () => {
  const fields = [field('Access', { schemaName: 'Campus', fieldType: 'BOOL' })];
  const run = await startImport({
    items: [
      importRow(
        'u1',
        [
          change.attr({
            category: 'Campus',
            field: 'Access',
            from: 'unreadable',
            to: false,
          }),
        ],
        { row: 2 },
      ),
      importRow(
        'u2',
        [
          change.attr({
            category: 'Campus',
            field: 'Access',
            from: true,
            to: false,
          }),
        ],
        { row: 3 },
      ),
    ],
    options: { fields },
    hooks: {
      answer: (part, serve) => {
        if (part.method === 'GET') return serve();
        if (part.key === 'u1') return null;
        serve();
        return { status: 200, body: { id: 'u2' } };
      },
    },
  });
  seedSchemas(run, 'u1', { Campus: { Access: 'unreadable' } });
  seedSchemas(run, 'u2', { Campus: { Access: true } });
  assert.deepEqual(await run.complete(), {
    status: 'needs-review',
    successCount: 1,
    failureCount: 1,
  });
  const entries = await run.entries();
  assert.equal(entries.u1.outcome, 'unknown');
  assert.equal(entries.u1.reason, 'value-differs');
  assert.equal(entries.u2.outcome, 'succeeded');
  const calls = run.database.valuesOf('apply_user_attribute_job_values');
  assert.equal(calls.length, 1);
  const entities = JSON.parse(calls[0][3]);
  assert.deepEqual(
    entities.map(({ userId }) => userId),
    ['u2'],
  );
  assert.deepEqual(entities[0].covered, ['Campus']);
  assert.deepEqual(run.database.valuesOf('apply_user_account_job_values'), []);
});

test('S5-W3: a readable canonical read value still proves the change', async () => {
  const cases = [
    {
      name: 'a Boolean',
      fields: [field('Access', { schemaName: 'Campus', fieldType: 'BOOL' })],
      stored: { Campus: { Access: false } },
      read: { Campus: { Access: false } },
      change: change.attr({
        category: 'Campus',
        field: 'Access',
        from: true,
        to: false,
      }),
    },
    {
      name: 'a Boolean as its text',
      fields: [field('Access', { schemaName: 'Campus', fieldType: 'BOOL' })],
      stored: { Campus: { Access: false } },
      read: { Campus: { Access: 'false' } },
      change: change.attr({
        category: 'Campus',
        field: 'Access',
        from: true,
        to: false,
      }),
    },
    {
      name: 'a Boolean list entry with a value',
      fields: [
        field('Flags', {
          schemaName: 'Campus',
          fieldType: 'BOOL',
          multiValued: true,
        }),
      ],
      stored: { Campus: { Flags: [{ value: false, type: 'home' }] } },
      read: { Campus: { Flags: [{ value: 'false', type: 'home' }] } },
      change: change.attr({
        category: 'Campus',
        field: 'Flags',
        from: [{ value: true }],
        to: [{ value: false }],
      }),
    },
    {
      name: 'a whole number as its text',
      fields: [field('Count', { fieldType: 'INT64' })],
      stored: { StudentInfo: { Count: 7 } },
      read: { StudentInfo: { Count: '7' } },
      change: change.attr({ field: 'Count', from: 3, to: 7 }),
    },
    {
      name: 'a decimal number as its text',
      fields: [field('Rate', { fieldType: 'DOUBLE' })],
      stored: { StudentInfo: { Rate: 1.5 } },
      read: { StudentInfo: { Rate: '1.5' } },
      change: change.attr({ field: 'Rate', from: 2.5, to: 1.5 }),
    },
    {
      name: 'a text',
      fields: [field('Homeroom')],
      stored: { StudentInfo: { Homeroom: 'Bus' } },
      read: { StudentInfo: { Homeroom: 'Bus' } },
      change: change.attr({ from: 'B11', to: 'Bus' }),
    },
    {
      name: 'an email in another case',
      fields: [
        field('Contact', {
          schemaName: 'Campus',
          fieldType: 'EMAIL',
        }),
      ],
      stored: { Campus: { Contact: 'robin@example.org' } },
      read: { Campus: { Contact: 'robin@example.org' } },
      change: change.attr({
        category: 'Campus',
        field: 'Contact',
        from: 'old@example.org',
        to: 'Robin@Example.org',
      }),
    },
    {
      name: 'a clear with an empty list',
      fields: [
        field('Flags', {
          schemaName: 'Campus',
          fieldType: 'BOOL',
          multiValued: true,
        }),
      ],
      stored: { Campus: { Flags: [{ value: true }] } },
      read: { Campus: { Flags: [] } },
      change: change.clear({
        category: 'Campus',
        field: 'Flags',
        from: [{ value: true }],
      }),
    },
  ];
  for (const { name, fields, stored, read, change: attributeChange } of cases) {
    const run = await startImport({
      items: [importRow('u1', [attributeChange])],
      options: { fields },
      hooks: { shows: () => ({ customSchemas: read }) },
    });
    seedSchemas(run, 'u1', stored);
    assert.equal((await run.complete()).status, 'completed', name);
    assert.equal((await run.entries()).u1.outcome, 'succeeded', name);
    assert.equal(run.directory.reads().length, 1, name);
  }
});

test('S5-W3: a provider echo of a submitted value stays out of every result', async () => {
  const marker = 'planted-provider-value-XYZ';
  const echo = (status, source) => ({
    status,
    body: {
      error: {
        code: status,
        message: marker,
        ...(source === 'errors'
          ? { errors: [{ reason: marker }] }
          : { status: marker }),
      },
    },
  });
  const outcomes = [
    [400, 'failed', 'request-failed', null],
    [503, 'unknown', 'unknown', 'provider-unavailable'],
  ];
  const finalizes = {
    ordinary: async (run) => await run.complete(),
    'errors before a poll': async (run) => {
      await run.step('updateApiData');
      return await run.finalize({ failed: true });
    },
    'errors after a poll': async (run) => {
      await run.step('updateApiData');
      return await run.endFailed();
    },
  };
  for (const source of ['errors', 'status'])
    for (const [status, outcome, code, fallback] of outcomes)
      for (const delivery of ['onResponse', 'final map'])
        for (const [path, finalize] of Object.entries(finalizes)) {
          const label = `${source}, ${status}, ${delivery}, ${path}`;
          const run = await startImport({
            items: [
              importRow('u1', [change.attr({ from: 'B11', to: marker })]),
            ],
            hooks: {
              answer: (part, serve) =>
                part.method === 'GET' ? serve() : echo(status, source),
            },
          });
          if (delivery === 'final map') {
            const { writer } = run.directory;
            const send = writer.writeImports.bind(writer);
            writer.writeImports = (credential, writes, signal, beforeSend) =>
              send(credential, writes, signal, beforeSend, undefined);
          }
          const summary = await finalize(run);
          assert.equal(
            summary.status,
            status === 400 ? 'failed' : 'needs-review',
            label,
          );
          assert.equal(run.directory.writes().length, 1, label);
          const steps =
            path === 'errors before a poll'
              ? ['updateApiData']
              : ['updateApiData', 'verifyApiData'];
          for (const step of steps) {
            const entry = (await run.entries(step)).u1;
            assert.equal(entry.outcome, outcome, `${label}, ${step}`);
            assert.equal(entry.error, code, `${label}, ${step}`);
            assert.equal(
              entry.fallback,
              fallback ?? undefined,
              `${label}, ${step}`,
            );
            assert.equal(entry.googleStatus, status, `${label}, ${step}`);
            assert.equal(
              Object.hasOwn(entry, 'googleReason'),
              false,
              `${label}, ${step}`,
            );
            if (status === 400)
              assert.equal(
                Object.hasOwn(entry, 'reason'),
                false,
                `${label}, ${step}`,
              );
            assert.equal(
              JSON.stringify(entry).includes(marker),
              false,
              `${label}, ${step}`,
            );
          }
          assert.deepEqual(
            run.database.valuesOf('apply_user_attribute_job_values'),
            [],
            label,
          );
          const results = await run.results();
          assert.equal(JSON.stringify(results).includes(marker), false, label);
          assert.equal(results.success.length, 0, label);
          assert.equal(results.failure.length, 1, label);
          const recorded = results.failure[0].u1;
          assert.equal(recorded.outcome, outcome, label);
          assert.equal(recorded.error, code, label);
          assert.equal(recorded.fallback, fallback ?? undefined, label);
          assert.equal(recorded.googleStatus, status, label);
          assert.equal(Object.hasOwn(recorded, 'googleReason'), false, label);
        }
});

test('import-apply-memory: a user who moved after the start keeps its recorded path for the scope check', async () => {
  const run = await startImport({
    items: [importRow('u1', [change.unit('/Schools/A', '/Schools/B')])],
    recorded: { u1: '/Schools/North' },
  });
  run.state.paths.set('u1', '/Schools/Moved');
  assert.deepEqual(await run.complete(), {
    status: 'completed',
    successCount: 1,
    failureCount: 0,
  });
  const screens = run.database
    .valuesOf('screen_job_batch_scope')
    .map((values) => JSON.parse(values[2]));
  assert.deepEqual(screens[0], [
    {
      id: 'u1',
      entity: 'user',
      actions: ['users:write', 'users:bulk-actions'],
      path: '/Schools/North',
      destination: '/Schools/B',
    },
  ]);
  assert.equal(run.directory.writes().length, 1);
});

test('import-apply-memory: a poll call without an input file reads its items from the job file', async () => {
  const run = await startImport({
    items: [importRow('u1', [change.status()])],
  });
  assert.deepEqual(await run.step('updateApiData'), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 1,
  });
  const round = await run.round(0);
  assert.equal(round.done, false);
  assert.equal(round.waitSeconds, 40);
});

test('import-apply-memory: a moved user with an own __proto__ ID keeps its recorded path and writes once', async () => {
  const ids = ['u1', 'u2', 'u3', '__proto__', 'constructor', 'u-out'];
  const items = ids.map((id, index) =>
    importRow(
      id,
      [
        change.unit(
          '/Units/One',
          id === 'u-out' ? '/Units/Denied' : '/Units/Two',
        ),
      ],
      { row: index + 2 },
    ),
  );
  const run = await startImport({
    items,
    recorded: ownRecord(ids.map((id) => [id, '/Units/One'])),
    job: { jobId: randomUUID(), customerId: 'C0123456', batchSize: 3 },
  });
  const granted = new Set(['/Units/One', '/Units/Two']);
  const current = new Map(
    ids.map((id) => [id, id === 'u-out' ? '/Units/Denied' : '/Units/Two']),
  );
  for (const [id, path] of current) run.state.paths.set(id, path);
  run.state.screen = (item) => {
    const currentPath = current.get(item.id) ?? '/Units/One';
    return {
      itemId: item.id,
      currentPath,
      outside: !(
        typeof item.path === 'string' &&
        granted.has(item.path) &&
        (item.destination === undefined || granted.has(item.destination)) &&
        granted.has(currentPath)
      ),
    };
  };
  await run.step('updateApiData', { batch: 0 });
  await run.step('updateApiData', { batch: 1 });
  await run.readBack();
  assert.deepEqual(await run.finalize(), {
    status: 'completed-with-errors',
    successCount: 5,
    failureCount: 1,
  });
  const actions = ['users:write', 'users:bulk-actions'];
  const screens = run.database
    .valuesOf('screen_job_batch_scope')
    .map((values) => JSON.parse(values[2]));
  assert.deepEqual(
    screens.find((items) => items.some((item) => item.id === 'u-out')),
    [
      {
        id: '__proto__',
        entity: 'user',
        actions,
        path: '/Units/One',
        destination: '/Units/Two',
      },
      {
        id: 'constructor',
        entity: 'user',
        actions,
        path: '/Units/One',
        destination: '/Units/Two',
      },
      {
        id: 'u-out',
        entity: 'user',
        actions,
        path: '/Units/One',
        destination: '/Units/Denied',
      },
    ],
  );
  const moved = screens
    .flat()
    .filter((item) => ['__proto__', 'constructor'].includes(item.id));
  assert.ok(moved.length >= 4);
  for (const item of moved)
    assert.deepEqual(item, {
      id: item.id,
      entity: 'user',
      actions,
      path: '/Units/One',
      destination: '/Units/Two',
    });
  const writes = run.directory.writes();
  assert.deepEqual(writes.map(({ key }) => key).sort(), [
    '__proto__',
    'constructor',
    'u1',
    'u2',
    'u3',
  ]);
  for (const write of writes)
    assert.deepEqual(write.body, { orgUnitPath: '/Units/Two' });
  const results = await run.results();
  assert.deepEqual(
    results.success.map((entry) => Object.keys(entry)[0]).sort(),
    ['__proto__', 'constructor', 'u1', 'u2', 'u3'],
  );
  assert.deepEqual(results.failure, [
    { 'u-out': { error: 'skipped', reason: 'permission-changed' } },
  ]);
});

test('import-apply-memory: an active import batch refuses when only the first input lookup faults', async () => {
  // Review round 3 F2 follow-up: three users in two batches of two and one. An active import
  // updateApiData call of batch 0 loses its first store.exists on the batch input to EIO; every
  // later call reads the real store. The call refuses 503, sends nothing, and writes no file.
  const ids = ['u1', 'u2', 'u3'];
  const run = await startImport({
    items: ids.map((id, index) =>
      importRow(id, [change.unit('/Units/One', '/Units/Two')], {
        row: index + 2,
      }),
    ),
    recorded: ownRecord(ids.map((id) => [id, '/Units/One'])),
    job: { jobId: randomUUID(), customerId: 'C0123456', batchSize: 2 },
  });
  const input = batchPath(run.jobId, run.executionId, 'updateApiData', 0);
  const exists = run.store.exists.bind(run.store);
  let faults = 0;
  run.store.exists = async (path) => {
    if (path === input) {
      faults += 1;
      if (faults === 1)
        throw Object.assign(new Error('synthetic read fault'), { code: 'EIO' });
    }
    return await exists(path);
  };
  await assert.rejects(
    run.step('updateApiData', { batch: 0 }),
    (error) =>
      error?.name === 'JobStepError' &&
      error.statusCode === 503 &&
      error.code === 'job-step-unavailable',
  );
  assert.equal(faults, 1, 'the active call looked up its batch input once');
  assert.deepEqual(run.directory.writes(), []);
  assert.equal(
    await run.store.exists(
      batchResultsPath(run.jobId, run.executionId, 'updateApiData', 0),
    ),
    false,
  );
  assert.equal(
    await run.store.exists(
      batchResultsRoundPath(run.jobId, run.executionId, 'updateApiData', 0, 1),
    ),
    false,
  );
  // The same attempt recovers once the store answers again and sends both users once.
  assert.deepEqual(await run.step('updateApiData', { batch: 0 }), {
    outcome: 'succeeded',
    successCount: 0,
    failureCount: 2,
  });
  assert.deepEqual(
    run.directory
      .writes()
      .map(({ key }) => key)
      .sort(),
    ['u1', 'u2'],
  );
  assert.equal(faults, 2, 'the recovered call looked up its batch input once');
});
