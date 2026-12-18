import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import esbuild from 'esbuild';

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

const CUSTOMER = 'C0123456';
const REQUEST_ID = '55555555-5555-4555-8555-555555555555';
const SAVED_AT = '2026-12-13T19:00:00.000000+00:00';

const state = {
  customerId: CUSTOMER,
  timeZone: 'America/New_York',
  isDefault: true,
  revision: 0,
  lastRequestId: null,
  savedAt: null,
};

function database(routes) {
  const calls = [];
  return {
    calls,
    connection: {
      async query(text, values = []) {
        calls.push([text, values]);
        const used = new Set(
          [...text.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])),
        );
        const highest = used.size ? Math.max(...used) : 0;
        if (used.size !== highest || highest !== values.length)
          throw Object.assign(new Error('bind count differs'), {
            code: '08P01',
          });
        for (const [needle, answer] of routes) {
          if (text.includes(needle))
            return {
              rows:
                typeof answer === 'function' ? answer(values, text) : answer,
            };
        }
        throw new Error(`Unexpected statement: ${text}`);
      },
    },
  };
}

const session = {
  identity: {
    id: '44444444-4444-4444-8444-444444444444',
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants: [],
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-12-14T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
};

let app;
let origin;
let activeDb;

before(async () => {
  const [controllerModule, securityModule, guardModule, serviceModule] =
    await Promise.all([
      import('./customer-time-zone.controller.ts'),
      import('../security.ts'),
      import('./auth.guard.ts'),
      import('./customer-time-zone.service.ts'),
    ]);
  const { CustomerTimeZoneController } = controllerModule;
  const { ApplicationExceptionFilter, securityHeaders } = securityModule;
  const { AuthGuard } = guardModule;
  const { CustomerTimeZoneService } = serviceModule;

  Reflect.defineMetadata(
    'design:paramtypes',
    [CustomerTimeZoneService],
    CustomerTimeZoneController,
  );

  const service = new CustomerTimeZoneService(
    { deployment: { phase: 3 } },
    {
      connection: {
        query: (text, values) => activeDb.connection.query(text, values),
      },
    },
  );

  class TimeZoneModule {}
  Module({
    controllers: [CustomerTimeZoneController],
    providers: [{ provide: CustomerTimeZoneService, useValue: service }],
  })(TimeZoneModule);

  const moduleRef = await Test.createTestingModule({
    imports: [TimeZoneModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        context.switchToHttp().getRequest().session = session;
        return true;
      },
    })
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use(securityHeaders);
  app.useGlobalFilters(new ApplicationExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  origin = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await app?.close();
});

async function request(method, payload) {
  const response = await fetch(`${origin}/api/customer/time-zone`, {
    method,
    ...(payload === undefined
      ? {}
      : {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }),
  });
  return { status: response.status, body: await response.json() };
}

test('the read answers the built-in zone with its default flag', async () => {
  activeDb = database([['cc.read_customer_time_zone', [{ result: state }]]]);
  const answer = await request('GET');
  assert.deepEqual(answer, { status: 200, body: { timeZone: state } });
  assert.deepEqual(activeDb.calls[0][1], [session.identity.id, 1]);
});

test('the read fills the built-in zone when the stored value is absent (G15)', async () => {
  activeDb = database([
    [
      'cc.read_customer_time_zone',
      [{ result: { ...state, timeZone: null, isDefault: true } }],
    ],
  ]);
  const answer = await request('GET');
  assert.equal(answer.status, 200);
  assert.equal(answer.body.timeZone.timeZone, 'America/New_York');
  assert.equal(answer.body.timeZone.isDefault, true);
});

test('the read keeps a saved zone as saved (G15)', async () => {
  activeDb = database([
    [
      'cc.read_customer_time_zone',
      [
        {
          result: {
            ...state,
            timeZone: 'America/Chicago',
            isDefault: false,
            revision: 1,
            lastRequestId: REQUEST_ID,
            savedAt: SAVED_AT,
          },
        },
      ],
    ],
  ]);
  const answer = await request('GET');
  assert.equal(answer.status, 200);
  assert.equal(answer.body.timeZone.timeZone, 'America/Chicago');
  assert.equal(answer.body.timeZone.isDefault, false);
});

test('the read answers null before a customer is confirmed', async () => {
  activeDb = database([['cc.read_customer_time_zone', [{ result: null }]]]);
  assert.deepEqual(await request('GET'), {
    status: 200,
    body: { timeZone: null },
  });
});

test('the read refusal answers 403 and a store failure answers 503', async () => {
  activeDb = database([
    [
      'cc.read_customer_time_zone',
      () => {
        throw Object.assign(new Error('denied'), { code: '42501' });
      },
    ],
  ]);
  assert.deepEqual(await request('GET'), {
    status: 403,
    body: { error: 'forbidden' },
  });
  activeDb = database([
    [
      'cc.read_customer_time_zone',
      () => {
        throw new Error('down');
      },
    ],
  ]);
  assert.equal((await request('GET')).status, 503);
});

test('the write passes the request, revision, and zone and answers the receipt', async () => {
  const receipt = {
    requestId: REQUEST_ID,
    customerId: CUSTOMER,
    revision: 1,
    timeZone: 'America/Chicago',
    savedAt: SAVED_AT,
  };
  activeDb = database([['cc.save_customer_time_zone', [{ result: receipt }]]]);
  const answer = await request('POST', {
    requestId: REQUEST_ID,
    customerId: CUSTOMER,
    expectedRevision: 0,
    timeZone: 'America/Chicago',
  });
  assert.deepEqual(answer, { status: 201, body: receipt });
  assert.deepEqual(activeDb.calls[0][1].slice(0, 6), [
    session.identity.id,
    1,
    CUSTOMER,
    0,
    REQUEST_ID,
    'America/Chicago',
  ]);
  assert.match(activeDb.calls[0][1][6], /^[a-f0-9-]{36}$/);
});

test('an invalid body answers 400 invalid-time-zone and writes nothing', async () => {
  for (const payload of [
    { requestId: REQUEST_ID, customerId: CUSTOMER, expectedRevision: 0 },
    {
      requestId: REQUEST_ID,
      customerId: CUSTOMER,
      expectedRevision: -1,
      timeZone: 'UTC',
    },
    {
      requestId: REQUEST_ID,
      customerId: CUSTOMER,
      expectedRevision: 0,
      timeZone: 'UTC',
      settings: { displayName: 'District' },
    },
  ]) {
    activeDb = database([['cc.save_customer_time_zone', [{ result: {} }]]]);
    const answer = await request('POST', payload);
    assert.equal(answer.status, 400, JSON.stringify(payload));
    assert.deepEqual(answer.body, { error: 'invalid-time-zone' });
    assert.equal(activeDb.calls.length, 0);
  }
});

test('a non-admin write answers 403 and a stale revision answers 409 (G7)', async () => {
  const payload = {
    requestId: REQUEST_ID,
    customerId: CUSTOMER,
    expectedRevision: 0,
    timeZone: 'America/Chicago',
  };
  activeDb = database([
    [
      'cc.save_customer_time_zone',
      () => {
        throw Object.assign(new Error('denied'), { code: '42501' });
      },
    ],
  ]);
  assert.deepEqual(await request('POST', payload), {
    status: 403,
    body: { error: 'forbidden' },
  });

  for (const [detail, status] of [
    ['revision-conflict', 409],
    ['request-conflict', 409],
  ]) {
    activeDb = database([
      [
        'cc.save_customer_time_zone',
        () => {
          throw Object.assign(new Error('conflict'), {
            code: 'P0001',
            detail,
          });
        },
      ],
    ]);
    assert.deepEqual(await request('POST', payload), {
      status,
      body: { error: detail },
    });
  }

  activeDb = database([
    [
      'cc.save_customer_time_zone',
      () => {
        throw Object.assign(new Error('The customer time zone is invalid.'), {
          code: '22023',
        });
      },
    ],
  ]);
  assert.deepEqual(await request('POST', payload), {
    status: 400,
    body: { error: 'invalid-time-zone' },
  });
});
