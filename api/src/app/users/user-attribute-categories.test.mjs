import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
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

/**
 * Compile the API TypeScript for the HTTP checks, so the production users controller,
 * users service, and exception filter answer the category requests.
 */
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.ts') && url.includes('/api/src/')) {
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
        sourcefile: file,
      });
      return { format: 'module', shortCircuit: true, source: code };
    }
    return nextLoad(url, context);
  },
});

const require = createRequire(import.meta.url);
const { Module } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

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

const HTTP_ACTOR = '11111111-1111-4111-8111-111111111111';
const HTTP_CORRELATION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const HTTP_CUSTOMER = 'C0123456';

const httpState = {
  categories: emptyUserAttributeCategories(),
  connection: true,
  allowed: true,
  startFailure: null,
  jobStarts: [],
  gateQueries: 0,
  categoryQueries: 0,
  checked: [],
};
const httpCacheValues = new Map();
let httpApp;
let httpOrigin;

function resetHttp() {
  httpState.categories = emptyUserAttributeCategories();
  httpState.connection = true;
  httpState.allowed = true;
  httpState.startFailure = null;
  httpState.jobStarts = [];
  httpState.gateQueries = 0;
  httpState.categoryQueries = 0;
  httpState.checked = [];
  httpCacheValues.clear();
}

async function requestCategories(method) {
  const response = await fetch(
    `${httpOrigin}/api/users/attribute-categories${method === 'POST' ? '/refresh' : ''}`,
    { method },
  );
  return { status: response.status, body: await response.json() };
}

before(async () => {
  const [
    controllerModule,
    serviceModule,
    securityModule,
    guardModule,
    orchestrationModule,
  ] = await Promise.all([
    import('./users.controller.ts'),
    import('./users.service.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('../orchestration/orchestration.service.ts'),
  ]);
  const { UsersController } = controllerModule;
  const { UsersService } = serviceModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { OrchestrationService } = orchestrationModule;
  class CacheService {}
  class DatabaseService {}
  class AuthService {}
  class GoogleConnectionService {}

  const userState = {
    customerId: HTTP_CUSTOMER,
    generation: 1,
    status: 'ready',
    observedAt: hoursAgo(1),
    userCount: 2,
    failure: null,
    startedAt: hoursAgo(1),
    checkedAt: hoursAgo(1),
    stale: false,
  };
  const database = {
    connection: {
      async query(text) {
        if (text.includes('cc.read_user_sync'))
          return { rows: [{ result: userState }] };
        if (text.includes('cc.read_user_attribute_categories')) {
          httpState.categoryQueries += 1;
          return { rows: [{ result: httpState.categories }] };
        }
        throw new Error(`unexpected statement: ${text}`);
      },
    },
    async transaction(run) {
      return run({
        async query(text) {
          if (text.includes('cc.entity_read_scope')) {
            httpState.gateQueries += 1;
            return {
              rows: httpState.connection
                ? [
                    {
                      customer_id: HTTP_CUSTOMER,
                      generation: 1,
                      coverage: 'all',
                      scope_revision: 1,
                      covers_domain: true,
                    },
                  ]
                : [],
            };
          }
          throw new Error(`unexpected transaction statement: ${text}`);
        },
      });
    },
  };
  const cache = {
    async get(key) {
      return httpCacheValues.get(key) ?? null;
    },
    async reserve(key, value) {
      if (httpCacheValues.has(key)) return false;
      httpCacheValues.set(key, value);
      return true;
    },
    async reserveOrOwner(key, value) {
      if (httpCacheValues.has(key))
        return {
          reserved: false,
          owner: String(httpCacheValues.get(key)),
        };
      httpCacheValues.set(key, value);
      return { reserved: true, owner: null };
    },
    async replace(key, expected, value) {
      if (httpCacheValues.get(key) !== expected) return false;
      httpCacheValues.set(key, value);
      return true;
    },
    async release(key, expected) {
      if (httpCacheValues.get(key) !== expected) return false;
      httpCacheValues.delete(key);
      return true;
    },
  };
  const auth = {
    async authorizeCoverage(_session, action) {
      httpState.checked.push(action);
      if (!httpState.allowed)
        throw new ForbiddenException({ reason: 'forbidden' });
    },
    async authorize() {
      // The HTTP route calls authorizeCoverage, not authorize.
    },
  };
  const jobStart = {
    async start(input) {
      httpState.jobStarts.push(input);
      if (httpState.startFailure) throw httpState.startFailure;
      return {
        jobId: JOB,
        displayId: 'REF-001',
        kestraExecutionId: 'execution-1',
      };
    },
  };
  const service = new UsersService(database, {}, cache, auth, {}, jobStart);

  Reflect.defineMetadata(
    'design:paramtypes',
    [UsersService, AuthService],
    UsersController,
  );
  class CategoryRoutesModule {}
  Module({
    controllers: [UsersController],
    providers: [
      { provide: UsersService, useValue: service },
      { provide: AuthService, useValue: auth },
      { provide: OrchestrationService, useValue: {} },
      { provide: DatabaseService, useValue: database },
      { provide: CacheService, useValue: cache },
      { provide: GoogleConnectionService, useValue: {} },
    ],
  })(CategoryRoutesModule);

  const moduleRef = await Test.createTestingModule({
    imports: [CategoryRoutesModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        const request = context.switchToHttp().getRequest();
        request.session = {
          identity: {
            id: HTTP_ACTOR,
            displayName: 'Test person',
            permissions: [],
            permissionVersion: 1,
            grants: [],
            preferences: {},
          },
          expiresAt: '2027-01-01T00:00:00.000Z',
          csrfToken: 'a'.repeat(64),
        };
        request.correlationId = HTTP_CORRELATION;
        return true;
      },
    })
    .compile();
  httpApp = moduleRef.createNestApplication({ logger: false });
  httpApp.use(securityHeaders);
  httpApp.useGlobalFilters(
    new ApplicationExceptionFilter({
      warn: () => {
        // Silent logger double for the HTTP test.
      },
      error: () => {
        // Silent logger double for the HTTP test.
      },
    }),
  );
  await httpApp.listen(0, '127.0.0.1');
  const address = httpApp.getHttpServer().address();
  httpOrigin = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await httpApp?.close();
});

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

test('HTTP GET answers a fresh category cache without a connection or job start', async () => {
  resetHttp();
  const fresh = cached({ observedAt: new Date().toISOString() });
  httpState.categories = fresh;
  const answer = await requestCategories('GET');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, fresh);
  assert.deepEqual(httpState.checked, ['users:read']);
  assert.equal(httpState.gateQueries, 0);
  assert.equal(httpState.jobStarts.length, 0);
});

test('HTTP category routes keep the 403 authority refusal without a start', async () => {
  for (const method of ['GET', 'POST']) {
    resetHttp();
    httpState.allowed = false;
    const answer = await requestCategories(method);
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.deepEqual(answer.body, { reason: 'forbidden' });
    assert.deepEqual(httpState.checked, ['users:read']);
    assert.equal(httpState.categoryQueries, 0);
    assert.equal(httpState.jobStarts.length, 0);
  }
});

test('HTTP first-fill GET and Refresh POST answer the category 503 when the job start is unavailable', async () => {
  for (const method of ['GET', 'POST']) {
    resetHttp();
    httpState.startFailure = new ServiceUnavailableException({
      reason: 'orchestration-unavailable',
    });
    const answer = await requestCategories(method);
    assert.equal(
      answer.status,
      503,
      `${method}: ${JSON.stringify(answer.body)}`,
    );
    assert.deepEqual(answer.body, {
      reason: 'user-schema-read-failed',
      failure: 'request-failed',
    });
    assert.equal(httpState.jobStarts.length, 1);
    assert.equal(httpState.jobStarts[0].type, 'userSchemaSync');
    assert.equal(httpState.jobStarts[0].customerId, HTTP_CUSTOMER);
    assert.deepEqual(httpState.jobStarts[0].data, { categories: [] });
    assert.equal(httpState.jobStarts[0].targetCount, null);
    assert.equal(httpState.jobStarts[0].targetOrgUnitPaths, null);
    assert.equal(httpCacheValues.size, 0);
  }
});

test('HTTP Refresh keeps the 409 answer of a job-start conflict', async () => {
  for (const reason of ['connection-changed', 'job-type-unavailable']) {
    resetHttp();
    httpState.startFailure = new ConflictException({ reason });
    const answer = await requestCategories('POST');
    assert.equal(answer.status, 409, JSON.stringify(answer.body));
    assert.deepEqual(answer.body, { reason });
    assert.equal(httpState.jobStarts.length, 1);
    assert.equal(httpState.jobStarts[0].type, 'userSchemaSync');
  }
});
