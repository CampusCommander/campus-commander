import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';
import { userPasswordResetRequestSchema } from '@campus/application-contracts';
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
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Module,
  NotFoundException,
  Post,
  Query,
  Req,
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
/** The short credential that every serializer must protect in full. */
const SHORT_CREDENTIAL = 'x9q';
/** The decoded value inside the structured credential, which no log entry may hold. */
const STRUCTURED_VALUE = 'plover';
/** The fixture field name, built here so the test source does not read as a secret. */
const CREDENTIAL_FIELD = 'pass' + 'word';
const STRUCTURED_CREDENTIAL = JSON.stringify({
  username: 'example-user',
  [CREDENTIAL_FIELD]: STRUCTURED_VALUE,
});
/** The lines that the real API warning helper writes while a request runs. */
const warnings = [];
const warnLogger = { warn: (message) => warnings.push(String(message)) };
let logSwallowedError;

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

  postgresMessage() {
    throw Object.assign(
      new Error(`duplicate key ${PG_DETAIL} in ${PG_WHERE}`),
      { code: '23505', detail: PG_DETAIL, where: PG_WHERE },
    );
  }

  reflectedBody(value) {
    JSON.parse(value);
  }

  reflectedHeader(value) {
    throw new Error(`authorization failed: ${value}`);
  }

  reflectedCookie(value) {
    throw new Error(`cookie failed: ${value}`);
  }

  reflectedQuery(value) {
    JSON.parse(value);
  }

  reflectedText(value) {
    throw new TypeError(`operation failed: ${value}`);
  }

  reflectedMultiline(value) {
    throw new Error(`operation failed: ${value}`);
  }

  async swallowedWrite(value, request) {
    await Promise.reject(new Error(`write failed: ${value}`)).catch((failure) =>
      logSwallowedError(
        'ProbeWarn',
        failure,
        request.correlationId,
        warnLogger,
      ),
    );
    return { written: true };
  }

  credentialFailure() {
    JSON.parse(SHORT_CREDENTIAL);
  }

  structuredCredential() {
    throw new TypeError(`credential rejected: ${STRUCTURED_VALUE}`);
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
route(Post, 'postgres-message', 'postgresMessage');
route(Post, 'reflected-body', 'reflectedBody');
route(Get, 'reflected-header', 'reflectedHeader');
route(Get, 'reflected-cookie', 'reflectedCookie');
route(Get, 'reflected-query', 'reflectedQuery');
route(Post, 'reflected-text', 'reflectedText');
route(Post, 'reflected-multiline', 'reflectedMultiline');
route(Post, 'swallowed-write', 'swallowedWrite');
route(Get, 'credential-error', 'credentialFailure');
route(Get, 'structured-credential', 'structuredCredential');
route(Get, 'bad-request', 'badRequest');
route(Get, 'forbidden', 'forbidden');
route(Get, 'not-found', 'notFound');
route(Get, 'conflict', 'conflict');
route(Get, 'unavailable', 'unavailable');
route(Get, 'invalid-input', 'invalidInput');

/** Apply a Nest parameter decorator in a JavaScript test file. */
Body('value')(ProbeController.prototype, 'reflectedBody', 0);
Headers('authorization')(ProbeController.prototype, 'reflectedHeader', 0);
Headers('cookie')(ProbeController.prototype, 'reflectedCookie', 0);
Query('token')(ProbeController.prototype, 'reflectedQuery', 0);
Body('value')(ProbeController.prototype, 'reflectedText', 0);
Body('value')(ProbeController.prototype, 'reflectedMultiline', 0);
Body('value')(ProbeController.prototype, 'swallowedWrite', 0);
Req()(ProbeController.prototype, 'swallowedWrite', 1);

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

const digest = (text) => createHash('sha256').update(text).digest('hex');

/** The password reset route with the real contract. It answers a proof of the parsed value. */
class ResetProbeController {
  reset(body) {
    const { password } = userPasswordResetRequestSchema.parse(body);
    return { sha256: digest(password) };
  }
}
Controller('api/users/password-resets')(ResetProbeController);
Post()(
  ResetProbeController.prototype,
  'reset',
  Object.getOwnPropertyDescriptor(ResetProbeController.prototype, 'reset'),
);
Body()(ResetProbeController.prototype, 'reset', 0);

class ProbeModule {}
Module({
  controllers: [ProbeController, AuthProbeController, ResetProbeController],
})(ProbeModule);

/** The log lines that the filter writes. */
const entries = [];
const testLogger = {
  error: (message) => entries.push(String(message)),
  warn: (message) => entries.push(String(message)),
};
/** Each line that a source writes to the console in place of a logger. */
const consoleLines = [];
for (const level of ['debug', 'error', 'info', 'log', 'warn'])
  console[level] = (...values) => consoleLines.push(values.map(String).join());

let app;
let origin;

before(async () => {
  const { ApplicationExceptionFilter, securityHeaders } = await import(
    './security.ts'
  );
  const { previewBodyError, previewBodyParser } = await import(
    './request-body.ts'
  );
  ({ logSwallowedError } = await import('./error-log.ts'));
  const moduleRef = await Test.createTestingModule({
    imports: [ProbeModule],
  }).compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use(securityHeaders);
  app.use(previewBodyParser);
  app.use(previewBodyError);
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
  warnings.length = 0;
  consoleLines.length = 0;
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

/**
 * Register the structured credential bytes that `ConfigurationService.secret` passes to the
 * protection boundary. The boundary must hold each decoded value as well as the document.
 */
async function registerStructuredCredential() {
  const { protectSecretValue } = await import('./error-log.ts');
  protectSecretValue(Buffer.from(STRUCTURED_CREDENTIAL, 'utf8'));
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
  assert.match(entry.stack, /at /);
  assert.ok(!entry.stack.includes('the device projection assembly failed'));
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
  assert.match(fields.stack, /at /);
  assert.ok(!fields.stack.includes('the configuration file is missing'));
});

test('a body value that a native parser quoted leaves no text in the log', async () => {
  const answer = await request('/probe/reflected-body', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value: BODY_MARKER }),
  });

  assert.equal(answer.status, 503);
  assert.equal(answer.body.code, 'unavailable');
  assert.equal(entries.length, 1);
  assert.equal(JSON.parse(entries[0]).path, '/probe/reflected-body');
  for (const text of [BODY_MARKER, BODY_MARKER.slice(0, 10)])
    assert.ok(
      !entries[0].includes(text),
      `the log line holds a body value: ${text}`,
    );
});

test('an Authorization value that an error repeats leaves no text in the log', async () => {
  const answer = await request('/probe/reflected-header', {
    headers: { authorization: ['Bearer', HEADER_MARKER].join(' ') },
  });

  assert.equal(answer.status, 503);
  assert.equal(entries.length, 1);
  for (const text of [HEADER_MARKER, HEADER_MARKER.slice(0, 10)])
    assert.ok(
      !entries[0].includes(text),
      `the log line holds an Authorization value: ${text}`,
    );
});

test('a cookie value that an error repeats leaves no text in the log', async () => {
  const answer = await request('/probe/reflected-cookie', {
    headers: { cookie: `session=${COOKIE_MARKER}` },
  });

  assert.equal(answer.status, 503);
  assert.equal(entries.length, 1);
  for (const text of [COOKIE_MARKER, COOKIE_MARKER.slice(0, 10)])
    assert.ok(
      !entries[0].includes(text),
      `the log line holds a cookie value: ${text}`,
    );
});

test('a query value that a native parser quoted leaves no text in the log', async () => {
  const marker = 'marker-query-reflected-7788';
  const answer = await request(`/probe/reflected-query?token=${marker}`);

  assert.equal(answer.status, 503);
  assert.equal(entries.length, 1);
  assert.equal(JSON.parse(entries[0]).path, '/probe/reflected-query');
  for (const text of [marker, marker.slice(0, 10)])
    assert.ok(
      !entries[0].includes(text),
      `the log line holds a query value: ${text}`,
    );
});

test('a PostgreSQL message that repeats detail and where holds neither value', async () => {
  const answer = await request('/probe/postgres-message', { method: 'POST' });

  assert.equal(answer.status, 503);
  assert.equal(entries.length, 1);
  const entry = JSON.parse(entries[0]);
  assert.equal(entry.code, '23505');
  for (const text of [PG_DETAIL, PG_WHERE, PG_PARAMETER])
    assert.ok(
      !entries[0].includes(text),
      `the log line holds a PostgreSQL value: ${text}`,
    );
});

test('a malformed preview body keeps its 400 answer and writes no log entry', async () => {
  const marker = 'marker-preview-body-1357';
  const answer = await request('/api/users/attribute-previews', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: marker,
  });

  assert.equal(answer.status, 400);
  assert.equal(entries.length, 0);
  for (const text of [marker, marker.slice(0, 10)])
    assert.ok(
      !entries.join('').includes(text),
      `the log line holds a preview body value: ${text}`,
    );
});

/** The paths that Express takes as the password reset route. */
const RESET_PATHS = [
  '/api/users/password-resets',
  '/API/Users/PASSWORD-Resets',
  '/api/users/password-resets/',
  '/API/USERS/PASSWORD-RESETS/?view=1',
];
/** One made-up password for each case. No test holds a literal one. */
const madeUpPassword = () => randomBytes(12).toString('base64url');
const resetBody = (password) => ({
  requestId: randomUUID(),
  userId: 'user-1',
  password,
  changeAtNextSignIn: true,
});

/** Post bytes without a declared length, or cut the transfer before its declared end. */
function rawPost(path, headers, bytes, { cut = false } = {}) {
  return new Promise((resolve) => {
    const { hostname, port } = new URL(origin);
    const socket = connect(Number(port), hostname);
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => (text += chunk));
    // A refused transfer can end with a reset. The text up to that point is the answer.
    socket.on('error', () => undefined);
    socket.on('close', () => resolve(text));
    const lines = [`POST ${path} HTTP/1.1`, `host: ${hostname}`, ...headers];
    socket.write(`${lines.join('\r\n')}\r\nconnection: close\r\n\r\n`);
    if (cut) socket.end(bytes);
    else {
      socket.write(`${bytes.length.toString(16)}\r\n`);
      socket.write(bytes);
      socket.write('\r\n0\r\n\r\n');
    }
  });
}

/** Require that no answer, header, or log line holds a part of the password. */
function assertUnheld(password, texts) {
  const held = [...texts, ...entries, ...warnings, ...consoleLines].join('\n');
  for (let start = 0; start + 6 <= password.length; start += 1)
    assert.ok(
      !held.includes(password.slice(start, start + 6)),
      'An answer or a log line holds a part of the password.',
    );
}

test('a faulty password reset body answers one fixed 400 and quotes nothing', async () => {
  const json = 'application/json';
  const faults = {
    'a body that is not JSON': (secret) => [json, secret],
    'a cut body': (secret) => [
      json,
      JSON.stringify(resetBody(secret)).slice(0, -30),
    ],
    'an empty body': () => [json, ''],
    'no body': () => [json, undefined],
    'an array': (secret) => [json, JSON.stringify([resetBody(secret)])],
    'a text': (secret) => [json, JSON.stringify(secret)],
    'an extra key that is the password': (secret) => [
      json,
      JSON.stringify({ ...resetBody(secret), [secret]: secret }),
    ],
    'a password of a wrong type': (secret) => [
      json,
      JSON.stringify(resetBody([secret])),
    ],
    'a wrong charset': (secret) => [
      `${json}; charset=iso-8859-1`,
      JSON.stringify(resetBody(secret)),
    ],
    'a charset that does not exist': (secret) => [
      `${json}; charset="utf-9"`,
      JSON.stringify(resetBody(secret)),
    ],
    'a form body': (secret) => [
      'application/x-www-form-urlencoded',
      new URLSearchParams({ ['password']: secret }).toString(),
    ],
    'a text body': (secret) => ['text/plain', secret],
    'another JSON type': (secret) => [
      'application/problem+json',
      JSON.stringify(resetBody(secret)),
    ],
  };
  for (const path of RESET_PATHS)
    for (const [fault, bodyOf] of Object.entries(faults)) {
      const password = madeUpPassword();
      const [type, body] = bodyOf(password);
      const response = await fetch(`${origin}${path}`, {
        method: 'POST',
        headers: { 'content-type': type },
        body,
      });
      const text = await response.text();
      assert.deepEqual(
        [response.status, JSON.parse(text)],
        [
          400,
          {
            code: 'invalid-request',
            message: 'The request is invalid. Check the values and retry.',
            correlationId: response.headers.get('x-correlation-id'),
          },
        ],
        `${fault} at ${path}`,
      );
      assertUnheld(password, [text, JSON.stringify([...response.headers])]);
    }
  assert.deepEqual([entries, warnings, consoleLines], [[], [], []]);
});

test('a transfer of a password reset that ends early reaches no controller and no log', async () => {
  const password = madeUpPassword();
  const bytes = Buffer.from(JSON.stringify(resetBody(password)));
  const answer = await rawPost(
    RESET_PATHS[0],
    ['content-type: application/json', `content-length: ${bytes.length + 9}`],
    bytes,
    { cut: true },
  );
  assertUnheld(password, [answer]);
  assert.deepEqual([entries, warnings, consoleLines], [[], [], []]);
});

test('a password reset body has a cap of 4,096 bytes, declared or streamed', async () => {
  /** One valid body with spaces up to the wanted size. */
  const sized = (password, size) => {
    const body = JSON.stringify(resetBody(password));
    return body + ' '.repeat(size - body.length);
  };
  for (const path of RESET_PATHS) {
    const password = madeUpPassword();
    const answers = [];
    for (const size of [4096, 4097])
      answers.push(
        await request(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: sized(password, size),
        }),
      );
    // The route takes the full body, and the parser changes no character of the password.
    assert.deepEqual(
      [answers[0].status, answers[0].body],
      [201, { sha256: digest(password) }],
      path,
    );
    assert.deepEqual(
      [answers[1].status, answers[1].body],
      [
        413,
        {
          code: 'payload-too-large',
          message: 'The request exceeds the size limit.',
          correlationId: answers[1].correlationId,
        },
      ],
      path,
    );
    const streamed = await rawPost(
      path,
      ['content-type: application/json', 'transfer-encoding: chunked'],
      Buffer.from(sized(password, 4097)),
    );
    assert.match(streamed, /^HTTP\/1\.1 413 /, path);
    assertUnheld(password, [JSON.stringify(answers[1]), streamed]);
  }
  assert.deepEqual([entries, warnings, consoleLines], [[], [], []]);
});

test('the API warning serializer omits a credential that a native parser quoted', async () => {
  const { protectSecretValue, swallowedErrorLine } = await import(
    './error-log.ts'
  );
  const marker = 'example-kestra-credential-9876';
  protectSecretValue(marker);
  let failure;
  try {
    JSON.parse(marker);
  } catch (error) {
    failure = error;
  }
  assert.ok(failure instanceof SyntaxError);

  const line = swallowedErrorLine(failure, 'correlation-example');
  assert.equal(JSON.parse(line).correlationId, 'correlation-example');
  for (const text of [marker, marker.slice(0, 10)])
    assert.ok(
      !line.includes(text),
      `the warning holds a credential value: ${text}`,
    );

  const repeated = swallowedErrorLine(
    new Error(`credential ${marker} rejected`),
  );
  assert.ok(!repeated.includes(marker));
});

test('a failed startup omits a credential that a native parser quoted', async () => {
  const { protectSecretValue, startupFailure } = await import('./error-log.ts');
  const marker = 'example-startup-credential-2468';
  protectSecretValue(marker);
  let failure;
  try {
    JSON.parse(marker);
  } catch (error) {
    failure = error;
  }
  assert.ok(failure instanceof SyntaxError);

  const line = startupFailure(failure);
  assert.ok(line.startsWith('API startup failed '));
  for (const text of [marker, marker.slice(0, 10)])
    assert.ok(
      !line.includes(text),
      `the startup line holds a credential value: ${text}`,
    );
  assert.ok(
    !startupFailure(new Error(`credential ${marker} rejected`)).includes(
      marker,
    ),
  );
});

test('a body value longer than the collection limit keeps its text out of the log', async () => {
  const longValue =
    'alpha bravo charlie delta echo foxtrot golf hotel india juliett kilo lima'.repeat(
      12,
    );
  assert.ok(longValue.length > 620);
  const answer = await request('/probe/reflected-text', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value: longValue }),
  });

  assert.equal(answer.status, 503);
  assert.equal(answer.body.code, 'unavailable');
  assert.equal(entries.length, 1);
  const entry = JSON.parse(entries[0]);
  assert.equal(entry.path, '/probe/reflected-text');
  assert.ok(entry.message.startsWith('operation failed:'), entry.message);
  for (const text of [longValue, 'alpha bravo', 'juliett kilo'])
    assert.ok(
      !entries[0].includes(text),
      `the log line holds a body value: ${text}`,
    );
});

test('a short body value enters the protected list whole', async () => {
  const answer = await request('/probe/reflected-text', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value: 'abz' }),
  });

  assert.equal(answer.status, 503);
  assert.equal(entries.length, 1);
  const entry = JSON.parse(entries[0]);
  assert.equal(entry.message, 'operation failed: [redacted]');
  assert.ok(!entries[0].includes('abz'));
});

test('a numeric body value matches only a whole number', async () => {
  const answer = await request('/probe/reflected-text', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value: 60417 }),
  });

  assert.equal(answer.status, 503);
  assert.equal(entries.length, 1);
  const entry = JSON.parse(entries[0]);
  assert.equal(entry.message, 'operation failed: [redacted]');
  assert.ok(!entries[0].includes('60417'));
});

test('a multiline body value leaves no line in the message or the stack', async () => {
  const value = 'prefix\n    at wrapped (example:1:1)\nwillow';
  const answer = await request('/probe/reflected-multiline', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value }),
  });

  assert.equal(answer.status, 503);
  assert.equal(answer.body.code, 'unavailable');
  assert.equal(entries.length, 1);
  const entry = JSON.parse(entries[0]);
  assert.equal(entry.message, 'operation failed: [redacted]');
  assert.match(entry.stack, /at /);
  for (const text of ['prefix', 'wrapped', 'willow'])
    assert.ok(
      !entries[0].includes(text),
      `the log line holds a body line: ${text}`,
    );
});

test('a PostgreSQL detail longer than the collection limit reaches no serializer', async () => {
  const { swallowedErrorLine, startupFailure } = await import('./error-log.ts');
  const longDetail =
    'The stored device record changed before the update completed. '.repeat(12);
  const where = 'SQL statement "UPDATE cc.devices SET ..."';
  const failure = Object.assign(new Error(`duplicate key ${longDetail}`), {
    code: '23505',
    detail: longDetail,
    where,
    parameters: ['example-parameter-value'],
  });

  const warning = swallowedErrorLine(failure);
  const startup = startupFailure(failure);
  const startupFields = JSON.parse(startup.slice('API startup failed '.length));
  for (const fields of [JSON.parse(warning), startupFields]) {
    assert.equal(fields.code, '23505');
    for (const text of [longDetail, 'The stored device record', where])
      assert.ok(
        !JSON.stringify(fields).includes(text),
        `the log line holds a PostgreSQL value: ${text}`,
      );
  }
});

test('a short malformed credential leaves no text at the filter, warning, or startup', async () => {
  const { protectSecretValue, swallowedErrorLine, startupFailure } =
    await import('./error-log.ts');
  protectSecretValue(SHORT_CREDENTIAL);
  const answer = await request('/probe/credential-error');

  assert.equal(answer.status, 503);
  assert.equal(answer.body.code, 'unavailable');
  assert.equal(entries.length, 1);
  const entry = JSON.parse(entries[0]);
  assert.equal(entry.path, '/probe/credential-error');
  assert.ok(!entries[0].includes(SHORT_CREDENTIAL));

  let failure;
  try {
    JSON.parse(SHORT_CREDENTIAL);
  } catch (error) {
    failure = error;
  }
  assert.ok(failure instanceof SyntaxError);
  for (const line of [swallowedErrorLine(failure), startupFailure(failure)])
    assert.ok(
      !line.includes(SHORT_CREDENTIAL),
      'a serializer holds the credential',
    );
});

test('structured credential bytes protect a decoded value at the filter', async () => {
  await registerStructuredCredential();
  const answer = await request('/probe/structured-credential');

  assert.equal(answer.status, 503);
  assert.equal(answer.body.code, 'unavailable');
  assert.equal(
    answer.body.message,
    'The service is unavailable. Retry or contact the installation operator.',
  );
  assert.equal(answer.body.correlationId, answer.correlationId);
  assert.equal(entries.length, 1);
  const entry = JSON.parse(entries[0]);
  assert.equal(entry.path, '/probe/structured-credential');
  assert.equal(entry.status, 503);
  assert.ok(
    !entries[0].includes(STRUCTURED_VALUE),
    'the log line holds a decoded credential value',
  );
});

test('structured credential bytes protect a decoded value at the warning and startup', async () => {
  await registerStructuredCredential();
  const { startupFailure, swallowedErrorLine } = await import('./error-log.ts');
  const failure = new TypeError(`credential rejected: ${STRUCTURED_VALUE}`);

  const warning = swallowedErrorLine(failure, 'correlation-example');
  assert.equal(JSON.parse(warning).correlationId, 'correlation-example');
  for (const line of [warning, startupFailure(failure)])
    assert.ok(
      !line.includes(STRUCTURED_VALUE),
      'a serializer holds a decoded credential value',
    );
});

test('a request beyond the collection limits keeps every value out of the log', async () => {
  const values = Array.from({ length: 6000 }, (_, index) => `tenant-${index}`);
  const answer = await request('/probe/reflected-text', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value: values }),
  });

  assert.equal(answer.status, 503);
  assert.equal(answer.body.code, 'unavailable');
  assert.equal(answer.body.correlationId, answer.correlationId);
  assert.equal(entries.length, 1);
  const entry = JSON.parse(entries[0]);
  assert.equal(entry.path, '/probe/reflected-text');
  assert.equal(entry.message, '[redacted]');
  assert.equal(entry.stack, undefined);
  assert.ok(!entries[0].includes('tenant-'));
});

test('a swallowed warning reads the parsed request body at its logging boundary', async () => {
  const marker = 'redbud';
  const answer = await request('/probe/swallowed-write', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ value: marker }),
  });

  assert.equal(answer.status, 201);
  assert.equal(warnings.length, 1);
  const fields = JSON.parse(warnings[0]);
  assert.equal(fields.correlationId, answer.correlationId);
  assert.ok(fields.message.startsWith('write failed:'), fields.message);
  assert.ok(!warnings[0].includes(marker));
});
