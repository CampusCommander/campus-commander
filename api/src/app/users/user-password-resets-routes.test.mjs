import 'reflect-metadata';
import assert from 'node:assert/strict';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomInt,
  randomUUID,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { connect } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import esbuild from 'esbuild';
import {
  GOOGLE_CAPABILITIES,
  USER_ACCOUNT_REFUSALS,
} from '@campus/application-contracts';
import { CredentialCipher } from '@campus/google-connection';
import {
  fakeGoogleTransport,
  HANG,
} from '../../../../libs/google-connection/src/lib/transport-fake.mjs';

/**
 * The password reset routes (Users S4-R2) through the real body parser, controller, permission
 * check, service, cipher, Google clients, and exception filter. One double answers each SQL function
 * and one replaces the transport of Google. `world.order` lists each step in its real order. The SQL
 * functions run in `deployment/postgres/user-password-reset-routes.integration.mjs`.
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    // The production tsconfig maps `deployment` to the workspace source. The module test at the end
    // loads the whole graph of `UsersModule`.
    if (specifier === 'deployment')
      return {
        url: new URL('../../../../deployment/src/index.ts', import.meta.url)
          .href,
        shortCircuit: true,
      };
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        error.code === 'ERR_MODULE_NOT_FOUND' &&
        specifier.startsWith('.') &&
        context.parentURL?.includes('/deployment/')
      )
        return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
  load(url, context, nextLoad) {
    if (
      !url.endsWith('.ts') ||
      !(url.includes('/api/src/') || url.includes('/deployment/src/'))
    )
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
const { Module } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

const path = '/api/users/password-resets';
const actor = '11111111-1111-4111-8111-111111111111';
const correlationId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const customerId = 'C0123456';
const credentialId = '33333333-3333-4333-8333-333333333333';
const scopeOf = (id) =>
  GOOGLE_CAPABILITIES.find((capability) => capability.id === id).scope;
const [writeToken, roleToken] = ['user-changes', 'user-role-read'].map(
  (id) => `token ${scopeOf(id)}`,
);
const liveUser = {
  id: 'user-1',
  primaryEmail: 'live@example.org',
  aliases: ['one@example.org'],
  nonEditableAliases: ['live@alias.example.org'],
  orgUnitPath: '/Live',
  isAdmin: false,
  isDelegatedAdmin: true,
};
const stored = (outcome, reason = null, refusal = null) => ({
  outcome,
  reason,
  refusal,
});

const encryptionKey = randomBytes(32);
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
  publicKeyEncoding: { format: 'pem', type: 'spki' },
});
const envelope = new CredentialCipher('key-1', encryptionKey).seal(
  {
    subject: 'connection@example.org',
    serviceAccount: {
      type: 'service_account',
      client_id: '100000000000000000001',
      client_email: 'fixture@project.iam.gserviceaccount.com',
      ['private_key']: privateKey,
      private_key_id: 'fixture',
      token_uri: 'https://oauth2.googleapis.com/token',
    },
  },
  { recordId: credentialId, customerId, generation: 3 },
);

let app;
let origin;
let world;
let transport;
let classes;

/** One made-up password of printable ASCII, with a space at each end. */
const madeUpPassword = () =>
  ` ${Array.from({ length: 24 }, () =>
    String.fromCharCode(randomInt(33, 127)),
  ).join('')} `;
const bodyOf = (more = {}) => ({
  requestId: randomUUID(),
  userId: 'user-1',
  password: madeUpPassword(),
  changeAtNextSignIn: true,
  ...more,
});

/** The answer of one SQL function. Each step takes its place in the order. */
async function query(text, values) {
  world.statements.push([text, values]);
  const name = /^SELECT cc\.(\w+)\([$\d,]+\) AS result$/.exec(text)?.[1];
  const step = {
    begin_user_password_reset: 'begin',
    admit_user_password_send: 'admit',
    settle_user_password_reset: 'settle',
    read_user_password_reset: 'read',
  }[name];
  assert.ok(step, `an unexpected statement: ${text}`);
  world.order.push(step);
  return { rows: [{ result: await world[step](...values) }] };
}

/** Every line that a source writes to the process output. */
function watchOutput() {
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    stream.write = (chunk, ...rest) => {
      world?.output.push(String(chunk));
      return write(chunk, ...rest);
    };
  }
}

before(async () => {
  watchOutput();
  const [
    { UserPasswordResetsController },
    { UserPasswordResets },
    { ApplicationExceptionFilter },
    { AuthGuard },
    { AuthService },
    { authorizeCoverage },
    { dropRequestBody, previewBodyError, previewBodyParser },
  ] = await Promise.all([
    import('./user-password-resets.controller.ts'),
    import('./user-password-resets.ts'),
    import('../security.ts'),
    import('../auth/auth.guard.ts'),
    import('../auth/auth.service.ts'),
    import('../auth/authorize-action.ts'),
    import('../request-body.ts'),
  ]);
  const service = new UserPasswordResets(
    { connection: { query } },
    {
      get deployment() {
        return world.deployment;
      },
      secret: (reference) => {
        world.order.push('key');
        assert.equal(reference, 'key-reference');
        return Buffer.from(world.key);
      },
    },
    {
      now: () => world.clock,
      startTimer: (run, milliseconds) => {
        const timer = { run, milliseconds, stopped: false };
        world.timers.push(timer);
        world.order.push(`timer ${milliseconds}`);
        return () => {
          timer.stopped = true;
        };
      },
    },
  );
  classes = { service, UserPasswordResets, UserPasswordResetsController };
  Reflect.defineMetadata(
    'design:paramtypes',
    [UserPasswordResets, AuthService],
    UserPasswordResetsController,
  );
  class ResetRoutesModule {}
  Module({
    controllers: [UserPasswordResetsController],
    providers: [
      { provide: UserPasswordResets, useValue: service },
      {
        provide: AuthService,
        useValue: {
          authorizeCoverage: (session, action, correlation) =>
            authorizeCoverage(
              {
                phase: 3,
                audit: async (...denial) => void world.denials.push(denial),
              },
              session,
              action,
              correlation,
            ),
        },
      },
    ],
  })(ResetRoutesModule);
  const moduleRef = await Test.createTestingModule({
    imports: [ResetRoutesModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        const request = context.switchToHttp().getRequest();
        world.received = request;
        request.correlationId = correlationId;
        request.session = {
          identity: {
            id: actor,
            permissionVersion: 7,
            assetCoverage: world.permissions.map((action) => ({
              action,
              coverage: 'scoped',
            })),
          },
        };
        return true;
      },
    })
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use(dropRequestBody);
  app.use(previewBodyParser);
  app.use(previewBodyError);
  const log = (line) => world.output.push(String(line));
  app.useGlobalFilters(
    new ApplicationExceptionFilter({ error: log, warn: log }),
  );
  await app.listen(0, '127.0.0.1');
  origin = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  transport = fakeGoogleTransport((request) => {
    const { kind, scope } = request;
    world.requests.push(request);
    world.order.push(kind === 'token' ? `token ${scope}` : kind);
    return world.google[kind]?.(request);
  });
});

after(async () => {
  transport?.mock.restore();
  await app?.close();
});

beforeEach(() => {
  world = {
    permissions: ['users:reset-password'],
    begin: () => ({
      outcome: 'started',
      customerId,
      generation: 3,
      credentialId,
      envelope,
    }),
    admit: () => ({ outcome: 'admitted' }),
    settle: (_request, outcome, reason) => stored(outcome, reason),
    read: () => null,
    google: {
      GET: () => ({ body: liveUser }),
      roles: () => rolePage(),
      PATCH: ({ key }) => ({ body: { id: key } }),
    },
    deployment: {
      googleConnection: {
        keyId: 'key-1',
        encryptionKeySecretRef: 'key-reference',
      },
    },
    key: encryptionKey,
    clock: 1_000_000,
    timers: [],
    order: [],
    statements: [],
    requests: [],
    denials: [],
    output: [],
  };
});

async function call(method, suffix = '', body) {
  const response = await fetch(`${origin}${path}${suffix}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: JSON.parse(text),
    text: `${text}\n${JSON.stringify([...response.headers])}`,
  };
}
const reset = (more) => call('POST', '', bodyOf(more));
const sent = () => world.requests.filter(({ kind }) => kind === 'PATCH');
/** The outcome and the reason of each settlement. */
const settlements = () =>
  world.statements
    .filter(([text]) => text.includes('settle_user_password_reset'))
    .map(([, [, outcome, reason]]) => [outcome, reason]);
const refusalOf = (status, reason) => ({
  status,
  body: { error: { errors: [{ reason }] } },
});
/** Wait until a condition holds, and fail after 5 seconds. */
async function until(condition) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'the condition never held');
    await new Promise((resolve) => setImmediate(resolve));
  }
}
/** One page of role assignments. Google names the kind of each page. */
const rolePage = (more) => ({
  body: { kind: 'admin#directory#roleAssignments', ...more },
});

const fullOrder = [
  'begin',
  'timer 15000',
  'key',
  writeToken,
  'GET',
  roleToken,
  'roles',
  'admit',
  'timer 10000',
  'PATCH',
  'settle',
];

test('a reset runs its steps in order and answers the stored reset', async () => {
  const body = bodyOf({ userId: 'user-1', changeAtNextSignIn: false });
  const answer = await call('POST', '', body);
  assert.deepEqual([answer.status, answer.body], [200, stored('done')]);
  assert.deepEqual(world.order, fullOrder);
  // The seven live values reach the admission. No cached value and no other value joins them.
  const { id, ...live } = liveUser;
  const person = [actor, 7];
  assert.deepEqual(
    world.statements.map(([, values]) =>
      values.map((value) =>
        typeof value === 'string' && value.startsWith('{')
          ? JSON.parse(value)
          : value,
      ),
    ),
    [
      [...person, body.requestId, id, false, correlationId],
      [...person, body.requestId, { ...live, hasAdminRole: false }],
      [body.requestId, 'done', null],
    ],
  );
  const [{ path: rolePath, query: roleQuery }] = world.requests.filter(
    ({ kind }) => kind === 'roles',
  );
  assert.deepEqual(
    [rolePath, roleQuery],
    [
      `/admin/directory/v1/customer/${customerId}/roleassignments`,
      { userKey: id, includeIndirectRoleAssignments: true },
    ],
  );
  assert.ok(
    sent()[0].body.password === body.password,
    'Google gets another password',
  );
  assert.ok(world.timers.every(({ stopped }) => stopped));
});

test('a body outside the contract answers the fixed 400, repeats no part of it, and starts nothing', async () => {
  const { password, ...others } = bodyOf();
  const whole = { ...others, password };
  for (const [label, body] of Object.entries({
    'no password': others,
    'a list of users': { ...whole, userId: [whole.userId] },
    'an extra key': { ...whole, suspended: false },
    // A strict schema names an unknown key in its error, and a wrong value can come from a client
    // that mixed up its fields.
    'the password as a key': { ...whole, [password]: true },
    'the password in a list': { ...others, password: [password] },
    'the password as the request ID': { ...whole, requestId: password },
    'the password as the sign-in choice': {
      ...whole,
      changeAtNextSignIn: password,
    },
    'a selection': { ...whole, gridId: 'users', tabId: randomUUID() },
    'an empty object': {},
    'an array': [whole],
  })) {
    const answer = await call('POST', '', body);
    assert.deepEqual(
      [answer.status, answer.body.code],
      [400, 'invalid-request'],
      label,
    );
    const held = [answer.text, ...world.output].join('\n');
    const part = JSON.stringify(password.trim().slice(0, 10)).slice(1, -1);
    assert.ok(!held.includes(part), `${label}: a part of the body stays`);
  }
  assert.deepEqual([world.order, world.denials], [[], []]);
});

test('a reset needs users:reset-password, and no other right replaces it', async () => {
  world.permissions = [
    'users:read',
    'users:write',
    'users:bulk-actions',
    'audit-records:read',
  ];
  assert.equal((await reset()).status, 403);
  assert.deepEqual(world.order, []);
  assert.deepEqual(world.denials, [
    ['access-denied', correlationId, actor, 'users:reset-password'],
  ]);
});

test('each outcome of the begin has its one answer, and none of them sends', async () => {
  const fails = (code) => () => {
    throw Object.assign(new Error('refused'), { code });
  };
  const outcome = (name, more) => () => ({ outcome: name, ...more });
  for (const [begin, status, body] of [
    [outcome('forbidden'), 403, { reason: 'forbidden' }],
    [fails('42501'), 403, { reason: 'forbidden' }],
    [outcome('not-found'), 404, { reason: 'user-not-found' }],
    [outcome('request-conflict'), 409, { reason: 'request-conflict' }],
    [outcome('connection-changed'), 409, { reason: 'connection-changed' }],
    [outcome('reset-running'), 409, { reason: 'reset-running' }],
    ...USER_ACCOUNT_REFUSALS.map((refusal) => [
      outcome('account-protected', { refusal }),
      409,
      { reason: 'account-protected', refusal },
    ]),
    ...[
      outcome('another-outcome'),
      outcome('account-protected', { refusal: 'another-refusal' }),
      outcome('started', { customerId: 'my_customer' }),
      () => null,
      fails('22023'),
      fails('57P01'),
      fails(undefined),
    ].map((other) => [other, 503, { reason: 'user-store-unavailable' }]),
  ]) {
    Object.assign(world, { begin, order: [] });
    const answer = await reset();
    const label = `${begin} ${JSON.stringify(body)}`;
    assert.deepEqual([answer.status, answer.body], [status, body], label);
    assert.deepEqual(world.order, ['begin'], label);
  }
});

test('a repeated request answers the stored reset and sends nothing', async () => {
  for (const existing of [
    stored('running'),
    stored('done'),
    stored('unknown', 'interrupted'),
    stored('failed', 'account-protected', 'google-administrator'),
  ]) {
    Object.assign(world, {
      begin: () => ({ outcome: 'existing', reset: existing }),
      order: [],
    });
    const answer = await reset();
    assert.deepEqual([answer.status, answer.body], [200, existing]);
    // No key, no timer, no token, and no request.
    assert.deepEqual(world.order, ['begin']);
  }
});

test('each fault before the admission is Failed with its code, and it never admits', async () => {
  const { nonEditableAliases, isAdmin, ...withoutFlag } = liveUser;
  const cases = [
    ['no key configuration', { deployment: undefined }, 'key-unavailable'],
    ['another key', { key: randomBytes(32) }, 'key-unavailable'],
    [
      'a refused token',
      { token: () => ({ status: 401, body: { error: 'invalid_grant' } }) },
      'credential-rejected',
    ],
    ['no such user', { GET: () => refusalOf(404, 'notFound') }, 'not-found'],
    [
      'a refused user read',
      { GET: () => refusalOf(403, 'forbidden') },
      'permission-denied',
    ],
    ['a lost user read', { GET: () => null }, 'network-failure'],
    [
      'a user without a flag',
      { GET: () => ({ body: { ...withoutFlag, nonEditableAliases } }) },
      'invalid-response',
    ],
    [
      'a refused role token',
      {
        token: ({ scope }) =>
          scope === scopeOf('user-role-read')
            ? { status: 401, body: { error: 'unauthorized_client' } }
            : undefined,
      },
      'delegation-not-authorized',
    ],
    [
      'a refused role read',
      { roles: () => refusalOf(403, 'forbidden') },
      'permission-denied',
    ],
    [
      'a role read that fails on page 2',
      {
        roles: ({ query: { pageToken } }) =>
          pageToken
            ? refusalOf(503, 'backendError')
            : rolePage({ nextPageToken: 'page-2' }),
      },
      'provider-unavailable',
    ],
    [
      'an unreadable role answer',
      { roles: () => ({ body: 'no list' }) },
      'invalid-response',
    ],
  ];
  const base = { ...world };
  for (const [label, { deployment, key, ...google }, reason] of cases) {
    Object.assign(world, base, {
      order: [],
      statements: [],
      requests: [],
      ...(label === 'no key configuration' ? { deployment } : {}),
      ...(key ? { key } : {}),
      google: { ...base.google, ...google },
    });
    const answer = await reset();
    assert.deepEqual(
      [answer.status, answer.body],
      [200, stored('failed', reason)],
      label,
    );
    assert.deepEqual(settlements(), [['failed', reason]], label);
    assert.ok(!world.order.includes('admit'), `${label}: it admits`);
    assert.deepEqual(sent(), [], label);
  }
});

test('only the outcome admitted sends, and a refusal answers the reset of the admission', async () => {
  for (const reset_ of [
    stored('failed', 'permission-changed'),
    stored('failed', 'account-protected', 'connection-account'),
    stored('unknown', 'interrupted'),
  ])
    for (const outcome of ['refused', 'settled']) {
      Object.assign(world, {
        admit: () => ({ outcome, reset: reset_ }),
        order: [],
      });
      const answer = await reset();
      assert.deepEqual([answer.status, answer.body], [200, reset_], outcome);
      // The admission settled the reset, so no settlement follows.
      assert.deepEqual(world.order, fullOrder.slice(0, 8), outcome);
    }
  for (const admit of [
    () => ({ outcome: 'not-found' }),
    () => ({ outcome: 'already-admitted' }),
    () => ({ outcome: 'refused' }),
    () => null,
  ]) {
    Object.assign(world, { admit, order: [] });
    const answer = await reset();
    assert.deepEqual(
      [answer.status, answer.body],
      [503, { reason: 'user-store-unavailable' }],
    );
    assert.deepEqual(world.order, fullOrder.slice(0, 8));
  }
  // The answer of the statement is lost, so nobody knows that it admits.
  Object.assign(world, {
    admit: () => {
      throw new Error('The connection ended.');
    },
    statements: [],
  });
  assert.deepEqual((await reset()).body, stored('failed', 'interrupted'));
  assert.deepEqual(settlements(), [['failed', 'interrupted']]);
  assert.deepEqual(sent(), []);
});

test('an admission older than 5 seconds sends nothing', async () => {
  for (const [milliseconds, answer, requests] of [
    [5000, stored('done'), 1],
    [5001, stored('failed', 'interrupted'), 0],
    [6000, stored('failed', 'interrupted'), 0],
  ]) {
    Object.assign(world, {
      admit: () => {
        world.clock += milliseconds;
        return { outcome: 'admitted' };
      },
      requests: [],
    });
    assert.deepEqual((await reset()).body, answer, String(milliseconds));
    assert.equal(sent().length, requests, String(milliseconds));
  }
});

test('the first three steps share 15 seconds, and the send has 10', async () => {
  const expire = (number) => {
    const timer = world.timers[number];
    assert.equal(timer.stopped, false);
    timer.run();
  };
  const base = { ...world };
  // The reads: the timer ends each request, and no admission follows.
  for (const kind of ['token', 'GET', 'roles']) {
    Object.assign(world, base, {
      order: [],
      timers: [],
      google: {
        ...base.google,
        [kind]: () => {
          setImmediate(() => expire(0));
          return HANG;
        },
      },
    });
    assert.deepEqual(
      (await reset()).body,
      stored('failed', 'network-failure'),
      kind,
    );
    assert.deepEqual(
      world.timers.map(({ milliseconds }) => milliseconds),
      [15_000],
      kind,
    );
    assert.ok(!world.order.includes('admit'), kind);
  }
  // The time ends right after the last answer of Google. The admission takes a reset of any age, so
  // it never runs here.
  Object.assign(world, base, {
    order: [],
    timers: [],
    google: {
      ...base.google,
      roles: () => ({
        body: {
          ...rolePage().body,
          get items() {
            expire(0);
            return [{}];
          },
        },
      }),
    },
  });
  assert.deepEqual((await reset()).body, stored('failed', 'interrupted'));
  assert.ok(!world.order.includes('admit'), 'a late reset admits');
  // The admission: the time ends during its statement, and nothing leaves.
  Object.assign(world, base, {
    order: [],
    timers: [],
    requests: [],
    admit: () => {
      expire(0);
      return { outcome: 'admitted' };
    },
  });
  assert.deepEqual((await reset()).body, stored('failed', 'interrupted'));
  assert.deepEqual(sent(), []);
  // The send: the first timer stops, and the second one ends the request.
  Object.assign(world, base, {
    order: [],
    timers: [],
    requests: [],
    google: {
      ...base.google,
      PATCH: () => {
        assert.equal(world.timers[0].stopped, true);
        setImmediate(() => expire(1));
        return HANG;
      },
    },
  });
  assert.deepEqual((await reset()).body, stored('unknown', 'network-failure'));
  assert.deepEqual(
    world.timers.map(({ milliseconds }) => milliseconds),
    [15_000, 10_000],
  );
  assert.equal(sent().length, 1);
});

test('a reset that is older than 15 seconds never admits, also when its timer runs late', async () => {
  // A process that paused can go on before its overdue timer runs, so no timer runs here.
  const base = { ...world };
  for (const step of ['begin', 'GET', 'roles'])
    for (const [milliseconds, answer] of [
      [15_000, stored('done')],
      [15_001, stored('failed', 'interrupted')],
    ]) {
      const from = step === 'begin' ? base : base.google;
      const paused = {
        [step]: (...values) => {
          world.clock += milliseconds;
          return from[step](...values);
        },
      };
      Object.assign(world, base, { order: [], statements: [], requests: [] });
      if (step === 'begin') Object.assign(world, paused);
      else world.google = { ...base.google, ...paused };
      const label = `${milliseconds} ms in ${step}`;
      assert.deepEqual((await reset()).body, answer, label);
      const admits = answer.outcome === 'done';
      assert.equal(world.order.includes('admit'), admits, label);
      assert.equal(sent().length, admits ? 1 : 0, label);
    }
});

test('the outcome of Google settles the reset after one request', async () => {
  const base = { ...world };
  for (const [answer, outcome, reason] of [
    [{ body: { id: 'user-1' } }, 'done', null],
    [refusalOf(400, 'invalid'), 'failed', 'request-failed'],
    [refusalOf(401, 'authError'), 'failed', 'credential-rejected'],
    [refusalOf(403, 'forbidden'), 'failed', 'permission-denied'],
    [refusalOf(404, 'notFound'), 'failed', 'not-found'],
    [refusalOf(429, 'rateLimitExceeded'), 'failed', 'quota'],
    [refusalOf(503, 'backendError'), 'unknown', 'provider-unavailable'],
    [null, 'unknown', 'network-failure'],
    [{ body: { id: 'user-2' } }, 'unknown', 'invalid-response'],
  ]) {
    Object.assign(world, base, {
      order: [],
      statements: [],
      google: { ...base.google, PATCH: () => answer },
    });
    const label = JSON.stringify(answer);
    assert.deepEqual((await reset()).body, stored(outcome, reason), label);
    assert.deepEqual(settlements(), [[outcome, reason]], label);
    assert.deepEqual(world.order, fullOrder, label);
  }
});

test('the answer is the stored reset, never the local outcome', async () => {
  // The job timer settled the reset first.
  world.settle = () => stored('unknown', 'interrupted');
  assert.deepEqual((await reset()).body, stored('unknown', 'interrupted'));
  assert.deepEqual(settlements(), [['done', null]]);
});

test('a failed settlement is Unknown after the send and 503 before it', async () => {
  const base = { ...world };
  const late = {
    admit: () => {
      world.clock += 6000;
      return { outcome: 'admitted' };
    },
  };
  for (const settle of [
    () => {
      throw new Error('The database is down.');
    },
    () => null,
    () => ({ outcome: 'succeeded' }),
  ])
    for (const [label, more, status, body] of [
      ['done', {}, 200, stored('unknown', 'interrupted')],
      [
        'a refusal of Google',
        { PATCH: () => refusalOf(400, 'invalid') },
        200,
        stored('unknown', 'interrupted'),
      ],
      ['a closed gate', late, 503, { reason: 'user-store-unavailable' }],
      [
        'a failed read',
        { GET: () => null },
        503,
        { reason: 'user-store-unavailable' },
      ],
    ]) {
      const { admit = base.admit, ...google } = more;
      Object.assign(world, base, {
        settle,
        admit,
        google: { ...base.google, ...google },
      });
      const answer = await reset();
      assert.deepEqual([answer.status, answer.body], [status, body], label);
    }
});

test('the person reads the outcome without a permission, and nobody else learns of it', async () => {
  world.permissions = [];
  const requestId = randomUUID();
  const outcomes = [
    stored('running'),
    stored('done'),
    stored('failed', 'account-protected', 'campus-commander-account'),
  ];
  for (const outcome of outcomes) {
    world.read = () => outcome;
    const answer = await call('GET', `/${requestId}`);
    assert.deepEqual([answer.status, answer.body], [200, outcome]);
  }
  assert.deepEqual(world.statements[0][1], [actor, 7, requestId]);
  assert.deepEqual(world.denials, []);
  // Another person and an unknown ID: one answer.
  world.read = () => null;
  const missing = await call('GET', `/${requestId}`);
  assert.deepEqual(
    [missing.status, missing.body],
    [404, { reason: 'password-reset-not-found' }],
  );
  for (const read of [
    () => {
      throw Object.assign(new Error('refused'), { code: '42501' });
    },
    () => ({ outcome: 'succeeded' }),
  ]) {
    world.read = read;
    const answer = await call('GET', `/${requestId}`);
    assert.deepEqual(
      [answer.status, answer.body],
      [503, { reason: 'user-store-unavailable' }],
    );
  }
  world.order = [];
  for (const wrong of ['not-a-uuid', '1', 'x'.repeat(200)])
    assert.equal((await call('GET', `/${wrong}`)).status, 400, wrong);
  assert.deepEqual(world.order, []);
});

test('a reset goes on after the browser disconnects', async () => {
  let release;
  world.google.PATCH = ({ key }) =>
    new Promise((resolve) => {
      release = () => resolve({ body: { id: key } });
    });
  const { hostname, port } = new URL(origin);
  const closed = new Promise((resolve) =>
    app
      .getHttpServer()
      .once('connection', (socket) => socket.once('close', resolve)),
  );
  const browser = connect(Number(port), hostname);
  const body = JSON.stringify(bodyOf());
  browser.write(
    [
      `POST ${path} HTTP/1.1`,
      `host: ${hostname}`,
      'content-type: application/json',
      `content-length: ${Buffer.byteLength(body)}`,
      '',
      body,
    ].join('\r\n'),
  );
  await until(() => release);
  browser.destroy();
  await closed;
  assert.ok(!world.order.includes('settle'));
  release();
  await until(() => world.order.includes('settle'));
  assert.deepEqual(settlements(), [['done', null]]);
});

test('no SQL value, log line, answer, or field of the service holds the password, and the request drops it', async () => {
  const base = { ...world };
  const outcomes = [];
  for (const [label, more] of [
    ['done', {}],
    ['a refusal of the begin', { begin: () => ({ outcome: 'not-found' }) }],
    ['a store error', { begin: () => ({ outcome: 'another-outcome' }) }],
    [
      'a refusal of the admission',
      {
        admit: () => ({
          outcome: 'refused',
          reset: stored('failed', 'permission-changed'),
        }),
      },
    ],
    [
      'a refusal of Google that repeats the request',
      {
        PATCH: ({ body }) => ({
          status: 400,
          body: { error: { message: body.password, errors: [body] } },
        }),
      },
    ],
    [
      'an answer that repeats the request',
      { PATCH: ({ key, body }) => ({ body: { id: key, ...body } }) },
    ],
    // The transport error holds the whole request.
    ['a provider failure', { PATCH: () => null }],
    [
      'a failed settlement',
      {
        settle: () => {
          throw new Error('The database is down.');
        },
      },
    ],
  ]) {
    const { PATCH = base.google.PATCH, ...rest } = more;
    Object.assign(world, base, rest, {
      google: { ...base.google, PATCH },
      statements: [],
      output: [],
    });
    const body = bodyOf();
    const { password } = body;
    const answer = await call('POST', '', body);
    outcomes.push(answer.body.outcome ?? answer.body.reason);
    // The log filter reads the body until the answer. After it, a database connection that opened
    // inside the request can keep the request for days.
    await until(() => world.received.body === undefined);
    const { service } = classes;
    const held = [
      answer.text,
      world.output.join('\n'),
      inspect([world.statements, world.timers, service], {
        depth: null,
        maxArrayLength: null,
        maxStringLength: null,
        showHidden: true,
      }),
    ].join('\n');
    const bytes = Buffer.from(password);
    for (const form of [
      password,
      password.trim().slice(0, 10),
      JSON.stringify(password).slice(1, -1),
      encodeURIComponent(password),
      bytes.toString('base64').slice(0, -4),
      createHash('sha256').update(bytes).digest('hex'),
    ])
      assert.ok(!held.includes(form), `${label}: a part of the password stays`);
  }
  assert.deepEqual(outcomes, [
    'done',
    'user-not-found',
    'user-store-unavailable',
    'failed',
    'failed',
    'done',
    'unknown',
    'unknown',
  ]);
});

test('the module builds the service from two providers and touches neither', async () => {
  const [{ UsersModule }, { DatabaseService }, { ConfigurationService }] =
    await Promise.all([
      import('./users.module.ts'),
      import('../database/database.service.ts'),
      import('../configuration/configuration.service.ts'),
    ]);
  const { UserPasswordResets, UserPasswordResetsController } = classes;
  assert.ok(
    Reflect.getMetadata('controllers', UsersModule).includes(
      UserPasswordResetsController,
    ),
  );
  const provider = Reflect.getMetadata('providers', UsersModule).find(
    ({ provide }) => provide === UserPasswordResets,
  );
  // No cache, no queue, and no file store reaches the service.
  assert.deepEqual(provider.inject, [DatabaseService, ConfigurationService]);
  const untouched = new Proxy(
    {},
    {
      get(_target, name) {
        throw new Error(`The factory reads ${String(name)}.`);
      },
    },
  );
  assert.ok(
    provider.useFactory(untouched, untouched) instanceof UserPasswordResets,
  );
});
