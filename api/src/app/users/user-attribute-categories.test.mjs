import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { userAttributeCategoriesSchema } from '@campus/application-contracts';
import {
  USER_CATEGORY_CACHE_MILLISECONDS,
  USER_CATEGORY_DEADLINE_MILLISECONDS,
  UserAttributeCategoriesRoute,
  emptyUserAttributeCategories,
} from './user-attribute-categories.ts';

const at = Date.parse('2026-12-17T12:00:00.000Z');
const hoursAgo = (hours) => new Date(at - hours * 3_600_000).toISOString();
const JOB = '44444444-4444-4444-8444-444444444444';

const cached = (overrides = {}) => ({
  categories: [
    {
      schemaId: 'schema-1',
      schemaName: 'StudentInfo',
      displayName: 'Student info',
      etag: 'etag-1',
      fields: [
        {
          fieldId: 'field-1',
          fieldName: 'Homeroom',
          displayName: 'Homeroom',
          fieldType: 'STRING',
          multiValued: false,
          indexed: true,
          readAccessType: 'ADMINS_AND_SELF',
          numericIndexingSpec: null,
          holders: 12,
        },
      ],
      holders: 12,
      readAt: hoursAgo(25),
    },
  ],
  limits: {
    categories: 1,
    categoryLimit: 100,
    attributes: 1,
    attributeLimit: 100,
  },
  observedAt: hoursAgo(25),
  ...overrides,
});

const session = { identity: { id: 'p1', permissionVersion: 1 } };

function fakePort(overrides = {}) {
  const calls = {
    connection: 0,
    cached: 0,
    startStale: [],
    refresh: [],
  };
  const port = {
    calls,
    async connection() {
      calls.connection += 1;
      if (overrides.connection !== undefined)
        return typeof overrides.connection === 'function'
          ? overrides.connection()
          : overrides.connection;
      return { customerId: 'C0123456', generation: 4 };
    },
    async cached() {
      calls.cached += 1;
      if (typeof overrides.cached === 'function') return overrides.cached();
      return overrides.cached === undefined ? cached() : overrides.cached;
    },
    async startStale(...args) {
      calls.startStale.push(args);
      if (overrides.startStale) await overrides.startStale(...args);
    },
    async refresh(...args) {
      calls.refresh.push(args);
      if (overrides.refresh) return await overrides.refresh(...args);
      return {
        status: 'completed',
        failure: null,
        timedOut: false,
        jobId: JOB,
      };
    },
  };
  return port;
}

const route = (port) =>
  new UserAttributeCategoriesRoute(port, { now: () => at });

const failureOf = (error) => {
  assert.equal(error instanceof ServiceUnavailableException, true);
  assert.equal(error.getStatus(), 503);
  return error.getResponse();
};

test('a cache younger than a day answers alone', async () => {
  const port = fakePort({ cached: cached({ observedAt: hoursAgo(1) }) });
  const read = await route(port).read(session);
  assert.equal(read.categories[0].schemaName, 'StudentInfo');
  assert.equal(port.calls.connection, 0);
  assert.equal(port.calls.startStale.length, 0);
  assert.equal(port.calls.refresh.length, 0);
  assert.equal(userAttributeCategoriesSchema.safeParse(read).success, true);
  assert.deepEqual(Object.keys(read).sort(), [
    'categories',
    'limits',
    'observedAt',
  ]);
});

test('an empty set younger than a day answers alone', async () => {
  const port = fakePort({
    cached: cached({
      categories: [],
      limits: {
        categories: 0,
        categoryLimit: 100,
        attributes: 0,
        attributeLimit: 100,
      },
      observedAt: hoursAgo(1),
    }),
  });
  const read = await route(port).read(session);
  assert.deepEqual(read.categories, []);
  assert.equal(port.calls.startStale.length, 0);
  assert.equal(port.calls.refresh.length, 0);
});

test('a stale set answers the cache at once and starts one background job', async () => {
  const stale = cached({
    observedAt: new Date(at - USER_CATEGORY_CACHE_MILLISECONDS).toISOString(),
  });
  const port = fakePort({ cached: stale });
  const read = await route(port).read(session);
  assert.deepEqual(read, stale);
  assert.equal(port.calls.startStale.length, 1);
  const [calledSession, customerId, correlationId] = port.calls.startStale[0];
  assert.equal(calledSession, session);
  assert.equal(customerId, 'C0123456');
  assert.match(correlationId, /^[0-9a-f-]{36}$/);
  assert.equal(port.calls.refresh.length, 0);
  assert.equal(userAttributeCategoriesSchema.safeParse(read).success, true);
});

test('a stale read never fails on a start failure (G9)', async () => {
  const stale = cached();
  for (const startStale of [
    async () => {
      throw new Error('kestra unavailable');
    },
    () => {
      throw new Error('claim unavailable');
    },
  ]) {
    const port = fakePort({ cached: stale, startStale });
    const read = await route(port).read(session);
    assert.deepEqual(read, stale);
  }
});

test('a set that no job ever filled starts or joins the job and waits (G10)', async () => {
  const empty = cached({ categories: [], observedAt: null });
  const filled = cached({ observedAt: new Date(at).toISOString() });
  let reads = 0;
  const port = fakePort({
    cached: () => {
      reads += 1;
      return reads === 1 ? empty : filled;
    },
    refresh: async () => ({
      status: 'completed',
      failure: null,
      timedOut: false,
      jobId: JOB,
    }),
  });
  const read = await route(port).read(session);
  assert.deepEqual(read, filled);
  assert.equal(port.calls.startStale.length, 0);
  assert.equal(port.calls.refresh.length, 1);
  const [calledSession, customerId, , deadline] = port.calls.refresh[0];
  assert.equal(calledSession, session);
  assert.equal(customerId, 'C0123456');
  assert.equal(deadline, USER_CATEGORY_DEADLINE_MILLISECONDS);
});

test('a first-fill wait answers the failure code of a failed execution', async () => {
  const port = fakePort({
    cached: cached({ categories: [], observedAt: null }),
    refresh: async () => ({
      status: 'failed',
      failure: 'scope-mismatch',
      timedOut: false,
      jobId: JOB,
    }),
  });
  await assert.rejects(route(port).read(session), (error) => {
    assert.deepEqual(failureOf(error), {
      reason: 'user-schema-read-failed',
      failure: 'scope-mismatch',
    });
    return true;
  });
});

test('a first-fill wait out of time answers network-failure', async () => {
  const port = fakePort({
    cached: cached({ categories: [], observedAt: null }),
    refresh: async () => ({
      status: 'timeout',
      failure: 'network-failure',
      timedOut: true,
      jobId: JOB,
    }),
  });
  await assert.rejects(route(port).read(session), (error) => {
    assert.deepEqual(failureOf(error), {
      reason: 'user-schema-read-failed',
      failure: 'network-failure',
    });
    return true;
  });
});

test('a customer without a connection reads no category and starts no job', async () => {
  const port = fakePort({ cached: null });
  const read = await route(port).read(session);
  assert.deepEqual(read, emptyUserAttributeCategories());
  assert.equal(port.calls.startStale.length, 0);
  assert.equal(port.calls.refresh.length, 0);
});

test('refresh starts or joins the job, waits with the 25 second deadline, and answers the cache', async () => {
  const fresh = cached({ observedAt: new Date(at).toISOString() });
  const port = fakePort({ cached: fresh });
  const read = await route(port).refresh(session);
  assert.deepEqual(read, fresh);
  assert.equal(port.calls.startStale.length, 0);
  assert.equal(port.calls.refresh.length, 1);
  const [calledSession, customerId, correlationId, deadline] =
    port.calls.refresh[0];
  assert.equal(calledSession, session);
  assert.equal(customerId, 'C0123456');
  assert.match(correlationId, /^[0-9a-f-]{36}$/);
  assert.equal(deadline, USER_CATEGORY_DEADLINE_MILLISECONDS);
  assert.equal(userAttributeCategoriesSchema.safeParse(read).success, true);
});

test('refresh answers the cache after a completed execution even when the store refused an older read', async () => {
  const kept = cached({ observedAt: hoursAgo(30) });
  const port = fakePort({
    cached: kept,
    refresh: async () => ({
      status: 'completed',
      failure: null,
      timedOut: false,
      jobId: JOB,
    }),
  });
  const read = await route(port).refresh(session);
  assert.deepEqual(read, kept);
});

test('refresh maps a failed execution to its Google failure code (G6)', async () => {
  const port = fakePort({
    refresh: async () => ({
      status: 'failed',
      failure: 'permission-denied',
      timedOut: false,
      jobId: JOB,
    }),
  });
  await assert.rejects(route(port).refresh(session), (error) => {
    assert.deepEqual(failureOf(error), {
      reason: 'user-schema-read-failed',
      failure: 'permission-denied',
    });
    return true;
  });
});

test('refresh maps an execution failure code outside the Google set to request-failed', async () => {
  const port = fakePort({
    refresh: async () => ({
      status: 'failed',
      failure: 'something-new',
      timedOut: false,
      jobId: JOB,
    }),
  });
  await assert.rejects(route(port).refresh(session), (error) => {
    assert.deepEqual(failureOf(error), {
      reason: 'user-schema-read-failed',
      failure: 'request-failed',
    });
    return true;
  });
});

test('refresh answers network-failure when the job keeps running past the deadline (G11)', async () => {
  const port = fakePort({
    refresh: async () => ({
      status: 'timeout',
      failure: 'network-failure',
      timedOut: true,
      jobId: JOB,
    }),
  });
  await assert.rejects(route(port).refresh(session), (error) => {
    assert.deepEqual(failureOf(error), {
      reason: 'user-schema-read-failed',
      failure: 'network-failure',
    });
    return true;
  });
});

test('refresh without a connection answers connection-required', async () => {
  const port = fakePort({ connection: null });
  await assert.rejects(route(port).refresh(session), (error) => {
    assert.equal(error.getStatus(), 409);
    assert.deepEqual(error.getResponse(), { reason: 'connection-required' });
    return true;
  });
  assert.equal(port.calls.refresh.length, 0);
});

test('a first-fill read and a refresh keep the connection-changed conflict of the job start', async () => {
  const refresh = async () => {
    throw new ConflictException({ reason: 'connection-changed' });
  };
  for (const call of ['read', 'refresh']) {
    const port = fakePort({
      cached: emptyUserAttributeCategories(),
      refresh,
    });
    await assert.rejects(route(port)[call](session), (error) => {
      assert.equal(error.getStatus(), 409);
      assert.deepEqual(error.getResponse(), { reason: 'connection-changed' });
      return true;
    });
  }
});

test('a first-fill read and a refresh normalize infrastructure failures to the category 503 contract', async () => {
  const failures = [
    new ServiceUnavailableException({ reason: 'orchestration-unavailable' }),
    new ServiceUnavailableException({ reason: 'job-store-unavailable' }),
    new ServiceUnavailableException({ reason: 'access-store-unavailable' }),
    new Error('wait helper unavailable'),
  ];
  for (const failure of failures) {
    for (const call of ['read', 'refresh']) {
      const port = fakePort({
        cached: emptyUserAttributeCategories(),
        refresh: async () => {
          throw failure;
        },
      });
      await assert.rejects(route(port)[call](session), (error) => {
        assert.deepEqual(failureOf(error), {
          reason: 'user-schema-read-failed',
          failure: 'request-failed',
        });
        return true;
      });
    }
  }
});

test('an infrastructure failure of the cache read or connection lookup uses the category 503 contract', async () => {
  const unavailable = new ServiceUnavailableException({
    reason: 'user-store-unavailable',
  });
  for (const call of ['read', 'refresh']) {
    const cachedFailure = fakePort({
      cached: () => {
        throw unavailable;
      },
    });
    await assert.rejects(route(cachedFailure)[call](session), (error) => {
      assert.deepEqual(failureOf(error), {
        reason: 'user-schema-read-failed',
        failure: 'request-failed',
      });
      return true;
    });
    const connectionFailure = fakePort({
      cached: cached(),
      connection: () => {
        throw unavailable;
      },
    });
    await assert.rejects(route(connectionFailure)[call](session), (error) => {
      assert.deepEqual(failureOf(error), {
        reason: 'user-schema-read-failed',
        failure: 'request-failed',
      });
      return true;
    });
  }
});

test('a first-fill read and a refresh keep authority refusals of the job start', async () => {
  for (const reason of ['permission-changed', 'forbidden']) {
    for (const call of ['read', 'refresh']) {
      const port = fakePort({
        cached: emptyUserAttributeCategories(),
        refresh: async () => {
          throw new ForbiddenException({ reason });
        },
      });
      await assert.rejects(route(port)[call](session), (error) => {
        assert.equal(error.getStatus(), 403);
        assert.deepEqual(error.getResponse(), { reason });
        return true;
      });
    }
  }
});

test('a first-fill read and a refresh keep the job-start conflicts', async () => {
  for (const reason of ['connection-changed', 'job-type-unavailable']) {
    for (const call of ['read', 'refresh']) {
      const port = fakePort({
        cached: emptyUserAttributeCategories(),
        refresh: async () => {
          throw new ConflictException({ reason });
        },
      });
      await assert.rejects(route(port)[call](session), (error) => {
        assert.equal(error.getStatus(), 409);
        assert.deepEqual(error.getResponse(), { reason });
        return true;
      });
    }
  }
});

test('the empty set carries both account limits', () => {
  const empty = emptyUserAttributeCategories();
  assert.equal(empty.categories.length, 0);
  assert.equal(empty.limits.categoryLimit, 100);
  assert.equal(empty.limits.attributeLimit, 100);
  assert.equal(empty.observedAt, null);
});
