import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { connect } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

/**
 * Each request drops its body when its response closes. The suite runs the middleware list of
 * `main.ts`, the real parsers, controllers, and exception filter. Doubles answer for the services
 * and for the sign-in of the guard.
 */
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
      sourcefile: file,
    });
    return { format: 'module', shortCircuit: true, source: code };
  },
});

const require = createRequire(import.meta.url);
const { ConflictException, Module } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

/** One made-up key for each run. No test holds a literal one. */
const key = randomBytes(32).toString('base64url');

/** One valid body for each JSON route, with the made-up key in it. */
const routes = [
  [
    'the service account upload',
    '/api/google-connection/candidates',
    201,
    {
      id: randomUUID(),
      clientId: '100000000000000000001',
      subject: 'admin@example.org',
      serviceAccount: Object.fromEntries([['private_key', key]]),
    },
  ],
  [
    'a plain JSON route',
    '/api/devices/imports/drive',
    201,
    { mode: 'sync-changes', fileId: key, tabId: null },
  ],
  [
    'the value preview',
    '/api/users/attribute-previews',
    201,
    {
      gridId: 'users',
      tabId: randomUUID(),
      changes: [
        {
          schemaName: 'Example',
          fieldName: 'Note',
          mode: 'set',
          values: [key],
        },
      ],
    },
  ],
  [
    'the password reset',
    '/api/users/password-resets',
    200,
    Object.fromEntries([
      ['requestId', randomUUID()],
      ['userId', 'user-1'],
      ['password', key],
      ['changeAtNextSignIn', true],
    ]),
  ],
];
const [, candidates, , candidate] = routes[0];
const uploads = '/api/devices/imports?mode=sync-changes&name=devices.csv';

let app;
let origin;
let world;

before(async () => {
  const [
    { requestMiddleware },
    { ApplicationExceptionFilter },
    { AuthGuard },
    { AuthService },
    { GoogleConnectionController },
    { GoogleConnectionService },
    { DeviceImportsController },
    { DeviceImportsService },
    { DeviceImportExecuteService },
    { DevicesService },
    { UsersController },
    { UsersService },
    { UserPasswordResetsController },
    { UserPasswordResets },
  ] = await Promise.all([
    import('./request-body.ts'),
    import('./security.ts'),
    import('./auth/auth.guard.ts'),
    import('./auth/auth.service.ts'),
    import('./auth/google-connection.controller.ts'),
    import('./auth/google-connection.service.ts'),
    import('./devices/device-imports.controller.ts'),
    import('./devices/device-imports.service.ts'),
    import('./devices/device-import-execute.service.ts'),
    import('./devices/devices.service.ts'),
    import('./users/users.controller.ts'),
    import('./users/users.service.ts'),
    import('./users/user-password-resets.controller.ts'),
    import('./users/user-password-resets.ts'),
  ]);
  const controllers = [
    [GoogleConnectionController, GoogleConnectionService, AuthService],
    [
      DeviceImportsController,
      DevicesService,
      DeviceImportsService,
      DeviceImportExecuteService,
      AuthService,
    ],
    [UsersController, UsersService, AuthService],
    [UserPasswordResetsController, UserPasswordResets, AuthService],
  ];
  // esbuild emits no decorator metadata, so the harness names the constructor tokens.
  for (const [controller, ...tokens] of controllers)
    Reflect.defineMetadata('design:paramtypes', tokens, controller);
  const serve = async (_session, ...input) => {
    world.inputs.push(JSON.stringify(input));
    return world.answer();
  };
  const upload = async (_session, _current, _input, source) => {
    for await (const chunk of source) world.inputs.push(String(chunk));
    return world.answer();
  };
  const allow = async () => undefined;
  class BodyModule {}
  Module({
    controllers: controllers.map(([controller]) => controller),
    providers: [
      [AuthService, { authorize: allow, authorizeCoverage: allow }],
      [GoogleConnectionService, { stage: serve }],
      [DevicesService, { sync: async () => ({ customerId: 'C0123456' }) }],
      [DeviceImportsService, { driveImport: serve, upload }],
      [DeviceImportExecuteService, {}],
      [UsersService, { createUserAttributePreview: serve }],
      [UserPasswordResets, { reset: serve }],
    ].map(([provide, useValue]) => ({ provide, useValue })),
  })(BodyModule);
  const moduleRef = await Test.createTestingModule({ imports: [BodyModule] })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: async (context) => {
        world.parsed = context.switchToHttp().getRequest().body;
        world.guarded = true;
        await world.guard;
        return true;
      },
    })
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use((request, response, next) => {
    const closed = new Promise((resolve) => response.once('close', resolve));
    Object.assign(world, { request, response, closed });
    next();
  });
  app.use(...requestMiddleware);
  const log = (line) => world.lines.push(line);
  app.useGlobalFilters(
    new ApplicationExceptionFilter({ error: log, warn: log }),
  );
  await app.listen(0, '127.0.0.1');
  origin = `http://127.0.0.1:${app.getHttpServer().address().port}`;
});

after(async () => {
  await app?.close();
});

const fresh = (more = {}) => {
  world = { answer: () => ({}), inputs: [], lines: [], ...more };
};
beforeEach(() => fresh());

const post = async (path, type, body) => {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': type },
    body,
  });
  await response.arrayBuffer();
  await world.closed;
  return response.status;
};

async function until(done) {
  for (let turn = 0; turn < 1000 && !done(); turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(done(), 'The awaited state did not come.');
}

/** Send one whole request, and leave while the guard still holds it. */
async function leave(path, type, body) {
  const { hostname, port } = new URL(origin);
  const socket = connect(Number(port), hostname);
  socket.on('error', () => undefined);
  const head = [
    `POST ${path} HTTP/1.1`,
    `host: ${hostname}`,
    `content-type: ${type}`,
    `content-length: ${Buffer.byteLength(body)}`,
  ];
  socket.write(`${head.join('\r\n')}\r\n\r\n${body}`);
  await until(() => world.guarded && world.request.complete);
  socket.destroy();
  await world.closed;
}

/** What the request still holds: the parsed body and the unread bytes of the stream. */
const held = () => [world.request.body, world.request.readableLength];

const conflict = () => {
  throw new ConflictException();
};

for (const [name, path, success, body] of routes)
  test(`${name} drops its body when the response closes`, async () => {
    for (const [status, sent, answer] of [
      [success, body, () => ({})],
      [409, body, conflict],
      [400, { ...body, [key]: key }, () => ({})],
      [
        503,
        body,
        () => {
          throw new Error(`The write of ${key} failed.`);
        },
      ],
    ]) {
      fresh({ answer });
      assert.equal(
        await post(path, 'application/json', JSON.stringify(sent)),
        status,
      );
      assert.deepEqual(world.parsed, sent, `${status}: the parser read it`);
      assert.deepEqual(held(), [undefined, 0], `${status}: the body stays`);
      // The filter writes one line for the fault, and it takes the values to redact from the body.
      assert.equal(world.lines.length, status === 503 ? 1 : 0);
      assert.ok(!world.lines.join().includes(key), 'A log line holds the key.');
    }
  });

test('an upload leaves no part of its file in the request', async () => {
  const file = `deviceId,notes\r\ndevice-1,${key}\r\n`;
  for (const [status, path, answer, read] of [
    [201, uploads, () => ({}), file],
    [409, uploads, conflict, file],
    // The route refuses this mode before it reads the file.
    [400, uploads.replace('sync-changes', 'other'), () => ({}), ''],
  ]) {
    fresh({ answer });
    assert.equal(await post(path, 'text/csv', file), status);
    assert.equal(world.inputs.join(''), read);
    assert.deepEqual(held(), [undefined, 0], `${status}: the file stays`);
  }
  // The client leaves before the route reads. Then no reader takes the file from the stream.
  const { promise: guard, resolve } = Promise.withResolvers();
  fresh({ guard });
  await leave(uploads, 'text/csv', file);
  assert.deepEqual(held(), [undefined, 0]);
  resolve();
  await until(() => world.response.writableEnded);
  assert.deepEqual(world.inputs, []);
  assert.deepEqual(held(), [undefined, 0]);
});

test('a client that leaves first keeps the body for its handler and its log line, until the answer', async () => {
  const { promise: guard, resolve } = Promise.withResolvers();
  fresh({
    guard,
    answer: () => {
      throw new Error(`The write of ${key} failed.`);
    },
  });
  await leave(candidates, 'application/json', JSON.stringify(candidate));
  assert.equal(world.response.writableEnded, false);
  assert.deepEqual(world.request.body, candidate);
  resolve();
  await until(() => world.response.writableEnded);
  assert.equal(world.inputs.length, 1);
  assert.ok(world.inputs[0].includes(key), 'The handler lost its body.');
  assert.equal(world.lines.length, 1);
  assert.equal(
    JSON.parse(world.lines[0]).message,
    'The write of [redacted] failed.',
  );
  assert.deepEqual(held(), [undefined, 0]);
});
