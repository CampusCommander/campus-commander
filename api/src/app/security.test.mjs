import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';
import esbuild from 'esbuild';
import { ZodError } from 'zod';

/**
 * Node's type stripping does not transform the Nest decorators of the API sources. Compile the
 * `api/src` TypeScript for this test only, as `jobs-cancel-route.test.mjs` does, so the real
 * exception filter answers these requests.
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
const {
  BadRequestException,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Module,
  NotFoundException,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
} = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

/** The marker strings that a request carries and that no log entry may hold. */
const BODY_MARKER = 'marker-body-value-1234';
const HEADER_MARKER = 'marker-header-value-5678';
const COOKIE_MARKER = 'marker-cookie-value-9012';
/** Values of the PostgreSQL fields that carry tenant data. */
const PG_DETAIL = 'Key (tenant_id)=(example-tenant-value) already exists.';
const PG_WHERE = 'SQL statement "UPDATE cc.devices SET ..."';
const PG_PARAMETER = 'example-parameter-value';

class ProbeController {
  typeError() {
    throw new TypeError('the device projection assembly failed');
  }

  markerRequest() {
    throw new TypeError('the marker request failed');
  }

  postgresError() {
    throw Object.assign(
      new Error(
        'duplicate key value violates unique constraint "devices_pkey"',
      ),
      {
        code: '23505',
        detail: PG_DETAIL,
        where: PG_WHERE,
        parameters: [PG_PARAMETER],
      },
    );
  }

  badRequest() {
    throw new BadRequestException();
  }

  forbidden() {
    throw new ForbiddenException();
  }

  notFound() {
    throw new NotFoundException();
  }

  conflict() {
    throw new ConflictException();
  }

  unavailable() {
    throw new ServiceUnavailableException();
  }

  invalidInput() {
    throw new ZodError([]);
  }
}

class AuthProbeController {
  unauthorized() {
    throw new UnauthorizedException();
  }

  unavailable() {
    throw new ServiceUnavailableException();
  }
}

/** Apply a Nest method decorator in a JavaScript test file, which has no decorator syntax. */
function route(decorator, path, name) {
  decorator(path)(
    ProbeController.prototype,
    name,
    Object.getOwnPropertyDescriptor(ProbeController.prototype, name),
  );
}

Controller('probe')(ProbeController);
route(Get, 'type-error', 'typeError');
route(Post, 'marker-request', 'markerRequest');
route(Get, 'postgres-error', 'postgresError');
route(Get, 'bad-request', 'badRequest');
route(Get, 'forbidden', 'forbidden');
route(Get, 'not-found', 'notFound');
route(Get, 'conflict', 'conflict');
route(Get, 'unavailable', 'unavailable');
route(Get, 'invalid-input', 'invalidInput');

function authRoute(decorator, path, name) {
  decorator(path)(
    AuthProbeController.prototype,
    name,
    Object.getOwnPropertyDescriptor(AuthProbeController.prototype, name),
  );
}

Controller('api/auth/probe')(AuthProbeController);
authRoute(Get, 'unauthorized', 'unauthorized');
authRoute(Get, 'unavailable', 'unavailable');

class ProbeModule {}
Module({ controllers: [ProbeController, AuthProbeController] })(ProbeModule);

/** The log lines that the filter writes. */
const entries = [];
const testLogger = {
  error: (message) => entries.push(String(message)),
  warn: (message) => entries.push(String(message)),
};

let app;
let origin;

before(async () => {
  const { ApplicationExceptionFilter, securityHeaders } = await import(
    './security.ts'
  );
  const moduleRef = await Test.createTestingModule({
    imports: [ProbeModule],
  }).compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use(securityHeaders);
  app.useGlobalFilters(new ApplicationExceptionFilter(testLogger));
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  origin = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await app?.close();
});

beforeEach(() => {
  entries.length = 0;
});

/** One request through the real filter. */
async function request(path, options) {
  const response = await fetch(`${origin}${path}`, options);
  return {
    status: response.status,
    body: await response.json(),
    correlationId: response.headers.get('x-correlation-id'),
  };
}

test('an unexpected TypeError answers 503 and logs its correlation ID, route path, and stack', async () => {
  const answer = await request('/probe/type-error');

  assert.equal(answer.status, 503);
  assert.equal(answer.body.code, 'unavailable');
  assert.equal(
    answer.body.message,
    'The service is unavailable. Retry or contact the installation operator.',
  );
  assert.equal(answer.body.correlationId, answer.correlationId);
  assert.equal(entries.length, 1);
  const entry = JSON.parse(entries[0]);
  assert.equal(entry.correlationId, answer.correlationId);
  assert.equal(entry.method, 'GET');
  assert.equal(entry.path, '/probe/type-error');
  assert.equal(entry.status, 503);
  assert.equal(entry.name, 'TypeError');
  assert.equal(entry.message, 'the device projection assembly failed');
  assert.match(entry.stack, /TypeError: the device projection assembly failed/);
});

test('a PostgreSQL error logs its code and never its detail, where, or parameters values', async () => {
  const answer = await request('/probe/postgres-error');

  assert.equal(answer.status, 503);
  assert.equal(answer.body.code, 'unavailable');
  assert.equal(entries.length, 1);
  const entry = JSON.parse(entries[0]);
  assert.equal(entry.code, '23505');
  assert.equal(entry.name, 'Error');
  assert.equal(entry.detail, undefined);
  assert.equal(entry.where, undefined);
  assert.equal(entry.parameters, undefined);
  for (const tenantValue of [PG_DETAIL, PG_WHERE, PG_PARAMETER])
    assert.ok(
      !entries[0].includes(tenantValue),
      `the log line holds a tenant value: ${tenantValue}`,
    );
});

test('a request body, header, and cookie leave no marker in the log', async () => {
  const answer = await request('/probe/marker-request', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: HEADER_MARKER,
      cookie: `session=${COOKIE_MARKER}`,
    },
    body: JSON.stringify({ marker: BODY_MARKER }),
  });

  assert.equal(answer.status, 503);
  assert.equal(entries.length, 1);
  assert.equal(JSON.parse(entries[0]).path, '/probe/marker-request');
  for (const marker of [BODY_MARKER, HEADER_MARKER, COOKIE_MARKER])
    assert.ok(
      !entries[0].includes(marker),
      `the log line holds a request marker: ${marker}`,
    );
});

test('the log holds the route path without the query string', async () => {
  const queryMarker = 'marker-query-value-3456';
  const answer = await request(`/probe/type-error?token=${queryMarker}`);

  assert.equal(answer.status, 503);
  assert.equal(entries.length, 1);
  assert.equal(JSON.parse(entries[0]).path, '/probe/type-error');
  assert.ok(!entries[0].includes(queryMarker));
});

test('a 400, 401, 403, 404, and 409 answer writes no log entry', async () => {
  const cases = [
    ['/probe/bad-request', 400],
    ['/api/auth/probe/unauthorized', 401],
    ['/probe/forbidden', 403],
    ['/probe/not-found', 404],
    ['/probe/conflict', 409],
  ];
  for (const [path, status] of cases) {
    const answer = await request(path);
    assert.equal(answer.status, status, path);
    assert.equal(entries.length, 0, path);
  }
});

test('a ZodError answers 400 and writes no log entry', async () => {
  const answer = await request('/probe/invalid-input');

  assert.equal(answer.status, 400);
  assert.equal(answer.body.code, 'invalid-request');
  assert.equal(entries.length, 0);
});

test('an HttpException that answers 503 keeps its answer and writes one log entry', async () => {
  const answer = await request('/api/auth/probe/unavailable');

  assert.equal(answer.status, 503);
  assert.equal(answer.body.code, 'unavailable');
  assert.equal(entries.length, 1);
  const entry = JSON.parse(entries[0]);
  assert.equal(entry.status, 503);
  assert.equal(entry.name, 'ServiceUnavailableException');
  assert.equal(entry.path, '/api/auth/probe/unavailable');
});

test('a 5xx answer on a route outside the API prefixes writes one log entry', async () => {
  const answer = await request('/probe/unavailable');

  assert.equal(answer.status, 503);
  assert.equal(entries.length, 1);
  const entry = JSON.parse(entries[0]);
  assert.equal(entry.path, '/probe/unavailable');
  assert.equal(entry.status, 503);
  assert.equal(entry.name, 'ServiceUnavailableException');
});

test('a failed startup keeps the operator phrase and adds the error name, message, and stack', async () => {
  const { startupFailure } = await import('./error-log.ts');

  const line = startupFailure(
    new TypeError('the configuration file is missing'),
  );

  assert.ok(line.startsWith('API startup failed '));
  const fields = JSON.parse(line.slice('API startup failed '.length));
  assert.equal(fields.name, 'TypeError');
  assert.equal(fields.message, 'the configuration file is missing');
  assert.match(fields.stack, /TypeError: the configuration file is missing/);
});
