import assert from 'node:assert/strict';
import test from 'node:test';
import { ServiceUnavailableException } from '@nestjs/common';
import { EntityRefresh } from '../entity-kit/entity-refresh.ts';
import {
  MAX_SELECTION_REFRESH,
  EntitySelectionRefresh,
  selectionRefreshStatus,
} from '../entity-kit/entity-selection-refresh.ts';
import { selectionStorageKey } from '../entity-kit/entity-selection.ts';
import { FULL_ACCESS } from '../entity-kit/entity-scope.ts';
import { userDescriptor } from './user-query.ts';

const customer = 'C0123456';
const correlationId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const jobId = '3f9b1c2d-4e5a-4b6c-8d7e-9f0a1b2c3d4e';
const session = { identity: { id: 'p1', permissionVersion: 1 } };

function fakeStore(options = {}) {
  const calls = [];
  const store = async (sql, values) => {
    calls.push({ sql, values });
    if (sql.includes('purge_jobs')) return 0;
    if (sql.includes('sync_job_targets')) {
      if (options.scopeFails) throw new Error('constraint');
      return { ids: JSON.parse(values[4]), paths: ['/Students'] };
    }
    throw new Error(`unexpected statement ${sql}`);
  };
  return { store, calls };
}

function fakeClaims(options = {}) {
  const calls = { add: [], remove: [] };
  const cache = {
    calls,
    async addMembers(key, ids) {
      calls.add.push([key, ids]);
      if (options.claimFails) throw new Error('redis down');
      return options.fresh ? options.fresh(ids) : [...ids];
    },
    async removeMembers(key, ids) {
      calls.remove.push([key, ids]);
    },
  };
  return cache;
}

function fakeJobStart(options = {}) {
  const calls = [];
  return {
    calls,
    async start(input) {
      calls.push(input);
      if (options.fails)
        throw new ServiceUnavailableException({
          reason: 'orchestration-unavailable',
        });
      return {
        jobId: input.jobId ?? jobId,
        displayId: 'REF-001',
        kestraExecutionId: 'execution-1',
      };
    },
  };
}

test('an empty refresh starts no job and claims nothing', async () => {
  const { store, calls } = fakeStore();
  const claims = fakeClaims();
  const started = fakeJobStart();
  const refresh = new EntityRefresh(userDescriptor, claims, started, store);
  assert.equal(
    await refresh.request(session, customer, [], correlationId),
    null,
  );
  assert.equal(calls.length, 0);
  assert.equal(claims.calls.add.length, 0);
});

test('a refresh claims the users and starts one userSync job', async () => {
  const { store, calls } = fakeStore();
  const claims = fakeClaims();
  const started = fakeJobStart();
  const refresh = new EntityRefresh(userDescriptor, claims, started, store);
  const answer = await refresh.request(
    session,
    customer,
    ['u1', 'u2', 'u3'],
    correlationId,
  );
  assert.equal(answer, jobId);
  const scope = calls.find((call) => call.sql.includes('sync_job_targets'));
  assert.equal(scope.values[0], 'p1');
  assert.equal(scope.values[1], 1);
  assert.equal(scope.values[2], customer);
  assert.equal(scope.values[3], 'user');
  assert.equal(scope.values[4], '["u1","u2","u3"]');
  assert.equal(started.calls.length, 1);
  assert.equal(started.calls[0].type, 'userSync');
  assert.deepEqual(started.calls[0].data, {
    users: [{ u1: {} }, { u2: {} }, { u3: {} }],
  });
  assert.equal(started.calls[0].targetCount, 3);
  assert.deepEqual(started.calls[0].targetOrgUnitPaths, ['/Students']);
  assert.equal(started.calls[0].correlationId, correlationId);
  assert.equal(started.calls[0].session, session);
});

test('a fully claimed set starts no job', async () => {
  const { store, calls } = fakeStore();
  const claims = fakeClaims({ fresh: () => [] });
  const started = fakeJobStart();
  const refresh = new EntityRefresh(userDescriptor, claims, started, store);
  assert.equal(
    await refresh.request(session, customer, ['u1'], correlationId),
    null,
  );
  assert.equal(
    calls.some((call) => call.sql.includes('sync_job_targets')),
    false,
  );
  assert.equal(started.calls.length, 0);
});

test('a failed claim answers user-store-unavailable', async () => {
  const { store } = fakeStore();
  const refresh = new EntityRefresh(
    userDescriptor,
    fakeClaims({ claimFails: true }),
    fakeJobStart(),
    store,
  );
  await assert.rejects(
    refresh.request(session, customer, ['u1'], correlationId),
    (error) => {
      assert.equal(error instanceof ServiceUnavailableException, true);
      assert.deepEqual(error.getResponse(), {
        reason: 'user-store-unavailable',
      });
      return true;
    },
  );
});

test('a failed scope read releases the claims', async () => {
  const { store } = fakeStore({ scopeFails: true });
  const claims = fakeClaims();
  const refresh = new EntityRefresh(
    userDescriptor,
    claims,
    fakeJobStart(),
    store,
  );
  await assert.rejects(
    refresh.request(session, customer, ['u1', 'u2'], correlationId),
    (error) => {
      assert.equal(error instanceof ServiceUnavailableException, true);
      assert.deepEqual(error.getResponse(), {
        reason: 'user-store-unavailable',
      });
      return true;
    },
  );
  assert.deepEqual(claims.calls.remove[0][1], ['u1', 'u2']);
});

test('a failed flow start answers its reason and releases the claims', async () => {
  const { store } = fakeStore();
  const claims = fakeClaims();
  const refresh = new EntityRefresh(
    userDescriptor,
    claims,
    fakeJobStart({ fails: true }),
    store,
  );
  await assert.rejects(
    refresh.request(session, customer, ['u1'], correlationId),
    (error) => {
      assert.equal(error instanceof ServiceUnavailableException, true);
      assert.deepEqual(error.getResponse(), {
        reason: 'orchestration-unavailable',
      });
      return true;
    },
  );
  assert.deepEqual(claims.calls.remove.at(-1)[1], ['u1']);
});

test('a page dispatch hides a refresh failure', async () => {
  const { store } = fakeStore({ scopeFails: true });
  const refresh = new EntityRefresh(
    userDescriptor,
    fakeClaims(),
    fakeJobStart(),
    store,
  );
  assert.equal(
    await refresh.dispatch(session, customer, ['u1'], correlationId),
    null,
  );
});

function fakeSelectionCache(raw) {
  return {
    calls: [],
    async get(key) {
      this.calls.push(key);
      return raw;
    },
  };
}

function fakeSelectionDatabase(rows) {
  const calls = [];
  return {
    calls,
    async transaction(run) {
      return run({
        async query(text, values) {
          calls.push({ text, values });
          return { rows: typeof rows === 'function' ? rows() : rows };
        },
      });
    },
  };
}

const selectionRaw = (rows, changedAt = new Date().toISOString()) =>
  JSON.stringify({
    terms: [[{ field: 'status', operator: 'is', values: ['active'] }]],
    additions: [],
    exceptions: [],
    changedAt,
  });

test('an expired selection answers the conflict with its expiry', async () => {
  const raw = selectionRaw(
    [],
    new Date(Date.now() - 13 * 3_600_000).toISOString(),
  );
  const refresh = new EntitySelectionRefresh(
    userDescriptor,
    fakeSelectionDatabase([]),
    fakeSelectionCache(raw),
    {
      async request() {
        return jobId;
      },
    },
  );
  await assert.rejects(
    refresh.request(
      FULL_ACCESS,
      session,
      customer,
      { gridId: 'users', tabId: 'tab' },
      correlationId,
    ),
    (error) => {
      assert.equal(error.getStatus(), 409);
      assert.equal(error.getResponse().reason, 'selection-expired');
      assert.equal(typeof error.getResponse().expiredAt, 'string');
      return true;
    },
  );
});

test('an empty selection answers nothing-selected', async () => {
  const refresh = new EntitySelectionRefresh(
    userDescriptor,
    fakeSelectionDatabase([]),
    fakeSelectionCache(null),
    {
      async request() {
        return jobId;
      },
    },
  );
  await assert.rejects(
    refresh.request(
      FULL_ACCESS,
      session,
      customer,
      { gridId: 'users', tabId: 'tab' },
      correlationId,
    ),
    (error) => {
      assert.equal(error.getStatus(), 422);
      assert.equal(error.getResponse().reason, 'nothing-selected');
      return true;
    },
  );
});

test('the job carries plain user IDs and leaves a removed user out', async () => {
  const rows = [
    { user_id: 'u1', removed_at: null },
    { user_id: 'u2', removed_at: new Date().toISOString() },
    { user_id: 'bad id', removed_at: null },
  ];
  const asked = [];
  const refresh = new EntitySelectionRefresh(
    userDescriptor,
    fakeSelectionDatabase(rows),
    fakeSelectionCache(selectionRaw(rows)),
    {
      async request(_actor, _customer, ids) {
        asked.push(ids);
        return jobId;
      },
    },
  );
  const answer = await refresh.request(
    FULL_ACCESS,
    session,
    customer,
    { gridId: 'users', tabId: 'tab' },
    correlationId,
  );
  assert.deepEqual(asked, [['u1']]);
  assert.equal(answer.selected, 1);
  assert.equal(answer.jobId, jobId);
  assert.equal(selectionRefreshStatus(answer), 201);
});

test('a selection whose users are all claimed answers 200', async () => {
  const rows = [{ user_id: 'u1', removed_at: null }];
  const refresh = new EntitySelectionRefresh(
    userDescriptor,
    fakeSelectionDatabase(rows),
    fakeSelectionCache(selectionRaw(rows)),
    {
      async request() {
        return null;
      },
    },
  );
  const answer = await refresh.request(
    FULL_ACCESS,
    session,
    customer,
    { gridId: 'users', tabId: 'tab' },
    correlationId,
  );
  assert.equal(answer.jobId, null);
  assert.equal(selectionRefreshStatus(answer), 200);
});

test('a selection over the refresh bound is refused', async () => {
  const rows = Array.from(
    { length: MAX_SELECTION_REFRESH + 1 },
    (_, index) => ({
      user_id: `u${index}`,
      removed_at: null,
    }),
  );
  const refresh = new EntitySelectionRefresh(
    userDescriptor,
    fakeSelectionDatabase(rows),
    fakeSelectionCache(selectionRaw(rows)),
    {
      async request() {
        return jobId;
      },
    },
  );
  await assert.rejects(
    refresh.request(
      FULL_ACCESS,
      session,
      customer,
      { gridId: 'users', tabId: 'tab' },
      correlationId,
    ),
    (error) => {
      assert.equal(error.getStatus(), 422);
      assert.equal(error.getResponse().reason, 'selection-too-large');
      return true;
    },
  );
});

test('a selection store fault answers user-store-unavailable', async () => {
  const refresh = new EntitySelectionRefresh(
    userDescriptor,
    fakeSelectionDatabase([]),
    {
      async get() {
        throw new Error('redis down');
      },
    },
    {
      async request() {
        return jobId;
      },
    },
  );
  await assert.rejects(
    refresh.request(
      FULL_ACCESS,
      session,
      customer,
      { gridId: 'users', tabId: 'tab' },
      correlationId,
    ),
    (error) => {
      assert.equal(error instanceof ServiceUnavailableException, true);
      assert.deepEqual(error.getResponse(), {
        reason: 'user-store-unavailable',
      });
      return true;
    },
  );
});

test('the selection read uses the stored key of this person and tab', async () => {
  const cache = fakeSelectionCache(null);
  const refresh = new EntitySelectionRefresh(
    userDescriptor,
    fakeSelectionDatabase([]),
    cache,
    {
      async request() {
        return null;
      },
    },
  );
  await assert.rejects(
    refresh.request(
      FULL_ACCESS,
      session,
      customer,
      { gridId: 'users', tabId: 'tab' },
      correlationId,
    ),
  );
  assert.deepEqual(cache.calls, [
    selectionStorageKey(userDescriptor, 'p1', {
      gridId: 'users',
      tabId: 'tab',
    }),
  ]);
});
