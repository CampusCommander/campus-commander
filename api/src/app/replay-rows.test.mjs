import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, test } from 'node:test';
import esbuild from 'esbuild';
import {
  loadCredentialCipher,
  validateServiceAccount,
} from '@campus/google-connection';

/**
 * The refused rows of the S1 design 3.9 table (S1 design 3.9, EC19).
 *
 * A request that already completed one statement, or one row, keeps its base answer. Only a
 * request without a commit mark answers 409 `access-reloaded`. Both sync requests keep their
 * 503 when the abandon is refused.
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
const { HttpException, Module } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');

const CUSTOMER = 'C0123456';
const ACTOR = '44444444-4444-4444-8444-444444444444';
const CORRELATION = 'correlation-1';

const session = () => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 5,
    grants: [],
    assetCoverage: [],
    scopeRevision: 1,
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  csrfToken: 'a'.repeat(64),
});

/** The answers of the fake pool, named by the next test. */
const answers = {
  /** The row count of the preferences UPDATE. */
  update: 1,
  /** The answer of the device gate statement. */
  gate: 'refuse',
};

/** Every statement of the fake pool, in order. */
const statements = [];

/** The version reads of the shared pool, so a marked refusal proves it sent none. */
let versionReads = 0;

/** The active services of the next request. A re-check test points these at its scripted pool. */
const active = { auth: null, connection: null };

/** The session entries of the cache double, by key. A re-check reads its entry here. */
const entries = new Map();

/** The cache of the real AuthService: one entry map, so a re-check reads its session. */
const cacheDouble = {
  async get(key) {
    return entries.get(key) ?? null;
  },
  async replace(key, expected, value) {
    entries.set(key, value);
    return 1;
  },
  async swap() {
    return true;
  },
  async remove(key) {
    entries.delete(key);
    return 1;
  },
  async expire() {
    return 1;
  },
  async exists(key) {
    return entries.has(key) ? 1 : 0;
  },
};

function pool() {
  const query = async (text, values) => {
    statements.push({ text, values });
    if (text.startsWith('BEGIN') || text.startsWith('COMMIT'))
      return { rows: [], rowCount: null };
    if (text.startsWith('ROLLBACK')) return { rows: [], rowCount: null };
    if (text.includes('cc.read_device_sync')) {
      if (answers.gate === 'refuse')
        throw Object.assign(new Error('Device read authority is required.'), {
          code: '42501',
          detail: 'permission-version',
        });
      return { rows: [{ result: null }], rowCount: 1 };
    }
    if (/^UPDATE cc\.application_principals/.test(text))
      return {
        rows: answers.update ? [{ id: ACTOR }] : [],
        rowCount: answers.update,
      };
    if (text.startsWith('INSERT INTO cc.security_events'))
      return { rows: [], rowCount: 1 };
    if (text.startsWith('SELECT permission_version')) {
      versionReads += 1;
      return { rows: [{ permission_version: 6 }], rowCount: 1 };
    }
    if (text.startsWith('SELECT 1')) return { rows: [{ one: 1 }], rowCount: 1 };
    throw new Error(`unexpected statement ${text}`);
  };
  const client = { query, release: () => undefined };
  return { query, connect: async () => client };
}

let app;
let origin;
let database;
let realAuth;

before(async () => {
  const { DevicesController } = await import('./devices/devices.controller.ts');
  const { DevicesService } = await import('./devices/devices.service.ts');
  const { AuthService } = await import('./auth/auth.service.ts');
  const { AuthGuard } = await import('./auth/auth.guard.ts');
  const { GoogleConnectionController } = await import(
    './auth/google-connection.controller.ts'
  );
  const { GoogleConnectionService } = await import(
    './auth/google-connection.service.ts'
  );
  const { SchoolReferencesController } = await import(
    './auth/school-references.controller.ts'
  );
  const { DatabaseService } = await import('./database/database.service.ts');
  const { ApplicationExceptionFilter, principalVersions, securityHeaders } =
    await import('./security.ts');

  database = new DatabaseService({ deployment: undefined });
  database.pool = pool();
  // The real service under the preferences save, over the same fake pool and a cache double.
  realAuth = new AuthService(
    { deployment: { phase: 3 }, auth: { sessionIdleSeconds: 1800 } },
    database,
    cacheDouble,
    {},
    {},
  );
  const auth = {
    async authenticate(...args) {
      if (active.auth) return active.auth.authenticate(...args);
      return session();
    },
    async authorize(...args) {
      if (active.auth) return active.auth.authorize(...args);
      return undefined;
    },
    async authorizeCoverage(...args) {
      if (active.auth) return active.auth.authorizeCoverage(...args);
      return 'all';
    },
    async preferences(value, preferences, correlationId) {
      await realAuth.preferences(value, preferences, correlationId);
    },
  };
  // The three re-check routes run the real controller over the scripted pool of the test.
  const connection = {
    checkHealth: (...args) => active.connection.checkHealth(...args),
    check: (...args) => active.connection.check(...args),
    refreshSchoolReferences: (...args) =>
      active.connection.refreshSchoolReferences(...args),
  };

  /** The preferences route of the card: one save through the real service. */
  class PreferencesController {
    async save(request) {
      // The guard sets the session before its own checks (S1 design 3.9, eligibility 2).
      request.session = request.session ?? session();
      await auth.preferences(
        request.session,
        { theme: 'dark', navigationCollapsed: true },
        request.correlationId,
      );
      return { saved: true };
    }
  }
  Reflect.defineMetadata('path', 'api/auth', PreferencesController);
  Reflect.defineMetadata(
    'path',
    'preferences',
    PreferencesController.prototype.save,
  );
  // `RequestMethod.POST` is 1, and the save answers 200 as the production route does.
  Reflect.defineMetadata('method', 1, PreferencesController.prototype.save);
  Reflect.defineMetadata(
    '__httpCode__',
    200,
    PreferencesController.prototype.save,
  );
  Reflect.defineMetadata(
    '__routeArguments__',
    { '0:0': { index: 0, data: undefined, pipes: [] } },
    PreferencesController,
    'save',
  );

  class ReplayRowsModule {}
  Module({
    controllers: [
      DevicesController,
      PreferencesController,
      GoogleConnectionController,
      SchoolReferencesController,
    ],
    providers: [
      {
        provide: DevicesService,
        useValue: new DevicesService(database, {}, {}),
      },
      { provide: AuthService, useValue: auth },
      { provide: GoogleConnectionService, useValue: connection },
    ],
  })(ReplayRowsModule);
  // esbuild does not emit decorator metadata, so the harness names the constructor tokens.
  Reflect.defineMetadata(
    'design:paramtypes',
    [DevicesService, AuthService, GoogleConnectionService],
    DevicesController,
  );
  Reflect.defineMetadata(
    'design:paramtypes',
    [GoogleConnectionService, AuthService],
    GoogleConnectionController,
  );
  Reflect.defineMetadata(
    'design:paramtypes',
    [GoogleConnectionService, AuthService],
    SchoolReferencesController,
  );

  const moduleRef = await Test.createTestingModule({
    imports: [ReplayRowsModule],
  })
    .overrideGuard(AuthGuard)
    .useValue({
      canActivate: (context) => {
        const request = context.switchToHttp().getRequest();
        // The guard sets the session before its browser header check (S1 design 3.9,
        // eligibility 2). The re-check routes read the grants that their controllers check.
        request.session = request.path?.startsWith('/api/auth/')
          ? session()
          : grantedSession();
        return true;
      },
    })
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.use(securityHeaders);
  // One completed statement of the request, for the case that carries an earlier mark.
  app.use(async (request, response, next) => {
    if (request.headers['x-test-mark'])
      await database.connection.query('SELECT 1 AS one');
    next();
  });
  app.useGlobalFilters(
    new ApplicationExceptionFilter(undefined, principalVersions(database)),
  );
  await app.listen(0, '127.0.0.1');
  origin = `http://127.0.0.1:${app.getHttpServer().address().port}`;
});

after(async () => {
  app?.getHttpServer().closeAllConnections?.();
  await app?.close();
});

// Each re-check test points the route services at its own scripted pool.
beforeEach(() => {
  active.auth = null;
  active.connection = null;
});

async function get(path, headers = {}) {
  statements.length = 0;
  versionReads = 0;
  const response = await fetch(`${origin}${path}`, { headers });
  return { ...(await answerOf(response)), reads: versionReads };
}

async function post(path, headers = {}) {
  statements.length = 0;
  versionReads = 0;
  const response = await fetch(`${origin}${path}`, { method: 'POST', headers });
  return { ...(await answerOf(response)), reads: versionReads };
}

/** One JSON POST of a re-check route, with the session cookie that its controller re-reads. */
async function postJson(path, body, headers = {}) {
  statements.length = 0;
  versionReads = 0;
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { ...(await answerOf(response)), reads: versionReads };
}

async function answerOf(response) {
  return {
    status: response.status,
    body: await response.json().catch(() => null),
    statements: [...statements],
  };
}

test('R1: a refused device gate answers 409 when the version moved', async () => {
  answers.gate = 'refuse';
  const answer = await get('/api/devices/sync');
  assert.equal(answer.status, 409);
  assert.deepEqual(answer.body, { reason: 'access-reloaded' });
  // The gate statement, then the one read of the filter.
  assert.equal(
    answer.statements.filter((entry) =>
      entry.text.includes('cc.read_device_sync'),
    ).length,
    1,
  );
  assert.equal(
    answer.statements.filter((entry) =>
      entry.text.startsWith('SELECT permission_version'),
    ).length,
    1,
  );
});

test('R3: a preferences save of no row answers 409 after its rollback', async () => {
  answers.update = 0;
  const answer = await post('/api/auth/preferences', { 'x-test-mark': '1' });
  assert.equal(answer.status, 401);
  assert.equal(answer.body.code, 'access-changed');

  const clean = await post('/api/auth/preferences');
  assert.equal(clean.status, 409);
  assert.deepEqual(clean.body, { reason: 'access-reloaded' });
  // BEGIN, the one UPDATE, ROLLBACK, and the audit row; then the read of the filter.
  const texts = clean.statements.map((entry) => entry.text.split(' ')[0]);
  assert.deepEqual(texts.slice(0, 4), [
    'BEGIN',
    'UPDATE',
    'ROLLBACK',
    'INSERT',
  ]);
  assert.equal(
    clean.statements.filter((entry) =>
      entry.text.startsWith('INSERT INTO cc.security_events'),
    ).length,
    1,
  );
  assert.equal(
    clean.statements.filter((entry) => entry.text.startsWith('COMMIT')).length,
    0,
  );
});

test('R3: a preferences save of one row commits once and answers 200', async () => {
  answers.update = 1;
  const answer = await post('/api/auth/preferences');
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, { saved: true });
  assert.equal(
    answer.statements.filter((entry) => entry.text.startsWith('COMMIT')).length,
    1,
  );
  assert.equal(
    answer.statements.filter((entry) =>
      entry.text.startsWith('INSERT INTO cc.security_events'),
    ).length,
    1,
  );
});

test('R2: both sync requests keep 503 when the abandon is refused', async () => {
  const { UsersService } = await import('./users/users.service.ts');
  const { DevicesService } = await import('./devices/devices.service.ts');
  const { ServiceUnavailableException } = await import('@nestjs/common');

  const syncState = {
    customerId: CUSTOMER,
    generation: 1,
    status: 'ready',
    observedAt: new Date(Date.now() - 60_000).toISOString(),
    deviceCount: 10,
    failure: null,
    telemetryFailure: null,
    startedAt: new Date(Date.now() - 120_000).toISOString(),
    checkedAt: new Date(Date.now() - 60_000).toISOString(),
    stale: false,
  };
  const refused = () => {
    throw Object.assign(new Error('abandon-refused'), { code: '42501' });
  };
  const userState = {
    customerId: CUSTOMER,
    generation: 1,
    status: 'ready',
    observedAt: new Date(Date.now() - 60_000).toISOString(),
    userCount: 4,
    failure: null,
    startedAt: new Date(Date.now() - 120_000).toISOString(),
    checkedAt: new Date(Date.now() - 60_000).toISOString(),
    stale: false,
  };
  const store = (requestFunction, abandonFunction, result) => ({
    connection: {
      async query(text) {
        if (text.includes(requestFunction))
          return { rows: [{ result }], rowCount: 1 };
        if (text.includes(abandonFunction)) refused();
        throw new Error(`unexpected statement ${text}`);
      },
    },
  });
  const orchestration = {
    startDeviceSync: async () => {
      throw new Error('orchestration-unavailable');
    },
    startUserSync: async () => {
      throw new Error('orchestration-unavailable');
    },
  };

  const devices = new DevicesService(
    store('cc.request_device_sync', 'cc.abandon_device_sync', syncState),
    orchestration,
    {},
  );
  await assert.rejects(
    devices.requestSync(session(), syncState, CORRELATION),
    (error) =>
      error instanceof ServiceUnavailableException &&
      error.getResponse().reason === 'orchestration-unavailable',
  );

  const users = new (await import('./users/users.service.ts')).UsersService(
    store('cc.request_user_sync', 'cc.abandon_user_sync', userState),
    orchestration,
    {},
    {},
    {},
  );
  await assert.rejects(
    users.requestSync(session(), { ...syncState, userCount: 4 }, CORRELATION),
    (error) =>
      error instanceof ServiceUnavailableException &&
      error.getResponse().reason === 'orchestration-unavailable',
  );
});

// ---------------------------------------------------------------------------
// R2, the later rows of the S1 design 3.9 table. Each row refuses after the
// first statement of its path completed, so its request carries the mark. The
// filter then sends no version read and answers the 403 of the row, not 409
// `access-reloaded`. The three re-checks repeat `authorize` in a `finally`,
// which is the whole of the controller step of the row.
// ---------------------------------------------------------------------------

const CANDIDATE = '5a0dcb47-59c9-4b0a-8b1a-2c3d4e5f6071';
const CREDENTIAL = '6302f2b9-6a09-4b0a-8b1a-2c3d4e5f6072';
const CLAIM = '78fac4c9-78fe-4b0a-8b1a-2c3d4e5f6073';
const USER = '236b096b-0557-4b0a-8b1a-2c3d4e5f6074';
const CLIENT_ID = '100000000000000000001';
const SUBJECT = 'sync-s1b10@example.org';
const TOKEN = 'b'.repeat(64);
const COOKIE = `__Host-cc-session=${TOKEN}`;
const PATH_CORRELATION = '3c6b77ef-003e-4b0a-8b1a-2c3d4e5f6075';

/** One service account of the fixture: a fresh RSA key, never a stored credential. */
const PRIVATE_KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048,
}).privateKey;
const serviceAccount = () => ({
  type: 'service_account',
  client_id: CLIENT_ID,
  client_email: 'sync@campus-commander.iam.gserviceaccount.com',
  private_key: PRIVATE_KEY.export({ format: 'pem', type: 'pkcs8' }).toString(),
  private_key_id: 'key-1',
  token_uri: 'https://oauth2.googleapis.com/token',
});

/** The customer observation of the fixture. */
const observation = () => ({
  customerId: CUSTOMER,
  primaryDomain: 'example.org',
  domains: [
    {
      name: 'example.org',
      primary: true,
      verified: true,
      aliases: [],
    },
  ],
});

/** The session of a person who holds the grants that the re-check controllers read. */
const grantedSession = () => {
  const value = session();
  value.identity.grants = [
    { action: 'connection:diagnose', scope: { kind: 'platform' } },
    {
      action: 'schools:manage',
      scope: { kind: 'district', customerId: CUSTOMER },
    },
  ];
  return value;
};

/** The stored principal after the access change: no grant, so the re-check refuses. */
const principalRow = () => ({
  id: ACTOR,
  display_name: 'Grace Hopper',
  permissions: ['identity:read'],
  permission_version: 5,
  preferences: { theme: 'system', navigationCollapsed: false },
  grants: [],
  asset_coverage: [],
  scope_revision: 1,
});

/** One session entry of the cookie of the re-check. */
function seedSession() {
  entries.set(
    `cc:auth:session:${createHash('sha256').update(TOKEN).digest('hex')}`,
    JSON.stringify({
      principalId: ACTOR,
      permissionVersion: 5,
      expiresAt: Date.now() + 1_800_000,
      csrfToken: 'a'.repeat(64),
      driveSubject: null,
    }),
  );
}

/** One fake pool of a scripted path: each step answers or refuses one statement. */
async function pathDatabase(steps) {
  const { DatabaseService } = await import('./database/database.service.ts');
  const sent = [];
  let reads = 0;
  const query = async (text) => {
    sent.push(text);
    if (text.startsWith('SELECT permission_version')) {
      reads += 1;
      return { rows: [{ permission_version: 6 }], rowCount: 1 };
    }
    const step = steps.shift();
    if (!step) throw new Error(`unexpected statement ${text}`);
    if (step.match && !text.includes(step.match))
      throw new Error(`expected a statement with ${step.match}, got ${text}`);
    if (step.refuse)
      throw Object.assign(new Error('refused'), {
        code: '42501',
        ...(step.detail === undefined ? {} : { detail: step.detail }),
      });
    return {
      rows: step.row === undefined ? [] : [step.row],
      rowCount: step.row === undefined ? 0 : 1,
    };
  };
  const client = { query, release: () => undefined };
  const database = new DatabaseService({
    deployment: { phase: 3, services: {} },
  });
  database.pool = { query, connect: async () => client };
  return {
    database,
    sent,
    reads: () => reads,
    remaining: () => steps.length,
  };
}

/** The Google service over one scripted pool, with the key of the fake configuration. */
async function googleService(database) {
  const { GoogleConnectionService } = await import(
    './auth/google-connection.service.ts'
  );
  const key = Buffer.alloc(32, 7);
  const configuration = {
    deployment: {
      phase: 3,
      googleConnection: {
        keyId: 'k1',
        encryptionKeySecretRef: 'google-key',
      },
    },
    secret(reference) {
      if (reference === 'google-key') return Buffer.from(key);
      throw new Error(`no secret ${reference}`);
    },
  };
  return new GoogleConnectionService(configuration, database);
}

/** The real AuthService over one scripted pool, so its principal read is scripted too. */
async function authService(database) {
  const { AuthService } = await import('./auth/auth.service.ts');
  return new AuthService(
    { deployment: { phase: 3 }, auth: { sessionIdleSeconds: 1800 } },
    database,
    cacheDouble,
    {},
    {},
  );
}

/** The response of one filter answer, over the request of the scope. */
function exchange(request) {
  let settle;
  const answered = new Promise((resolve) => {
    settle = resolve;
  });
  const response = {
    code: 0,
    status(code) {
      this.code = code;
      return this;
    },
    json(body) {
      settle({ status: this.code, body });
      return this;
    },
    setHeader() {
      return this;
    },
    end() {
      settle({ status: this.code || 200, body: null });
      return this;
    },
  };
  return {
    answered,
    host: {
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => response,
      }),
    },
  };
}

/** Run one refusing path in a request scope, then hand its refusal to the real filter. */
async function refusal(database, path, call) {
  const { ApplicationExceptionFilter, principalVersions } = await import(
    './security.ts'
  );
  const { requestMarked, runWithRequest } = await import('./error-log.ts');
  const filter = new ApplicationExceptionFilter(
    undefined,
    principalVersions(database),
  );
  const request = {
    path,
    method: 'POST',
    headers: {},
    correlationId: CORRELATION,
    session: session(),
  };
  const { answered, host } = exchange(request);
  let caught = null;
  let marked = null;
  await runWithRequest(request, async () => {
    try {
      await call();
      throw new Error('the path did not refuse');
    } catch (error) {
      if (!(error instanceof HttpException)) throw error;
      caught = error;
      marked = requestMarked();
    }
    filter.catch(caught, host);
  });
  return { ...(await answered), marked, caught };
}

/** The answer that every marked row keeps: the 403 of its own path. */
function keepsRefused(
  answer,
  reads,
  remaining,
  body = { reason: 'forbidden' },
) {
  assert.equal(answer.status, 403);
  assert.deepEqual(answer.body, body);
  if (answer.marked !== undefined) assert.equal(answer.marked, true);
  // An unmarked refusal would have asked the version reader and answered 409. The 403 of an
  // HTTP row therefore proves the commit mark, and the reader sent no statement.
  if (answer.reads !== undefined) assert.equal(answer.reads, 0);
  assert.equal(reads(), 0);
  assert.equal(remaining(), 0);
}

/** The body of the repeated authorization of a controller `finally`. */
const RECHECK_BODY = {
  statusCode: 403,
  error: 'Forbidden',
  message: 'This action requires additional permission.',
};

test('R2: the credential stage keeps 403 after its staged statement', async () => {
  const { database, sent, reads, remaining } = await pathDatabase([
    { match: 'cc.stage_google_credential', row: { result: null } },
    { match: 'cc.finish_google_candidate', refuse: true },
  ]);
  const service = await googleService(database);
  // The verification is the one Google call of the stage; the fixture answers it.
  service.verifier = { verify: async () => observation() };
  const answer = await refusal(
    database,
    '/api/google-connection/candidates',
    () =>
      service.stage(
        grantedSession(),
        {
          id: CANDIDATE,
          clientId: CLIENT_ID,
          subject: SUBJECT,
          serviceAccount: serviceAccount(),
        },
        CORRELATION,
      ),
  );
  keepsRefused(answer, reads, remaining);
  assert.match(sent[0], /cc\.stage_google_credential/);
});

test('R2: the replacement activation keeps 403 after its candidate read', async () => {
  const key = Buffer.alloc(32, 7);
  const envelope = loadCredentialCipher(
    { keyId: 'k1', encryptionKeySecretRef: 'google-key' },
    () => Buffer.from(key),
  ).seal(
    {
      serviceAccount: validateServiceAccount(serviceAccount(), CLIENT_ID),
      subject: SUBJECT,
    },
    { recordId: CANDIDATE, customerId: null, generation: 0 },
  );
  const { database, sent, reads, remaining } = await pathDatabase([
    {
      match: 'cc.read_google_candidate',
      row: {
        result: {
          id: CANDIDATE,
          expectedCustomerId: CUSTOMER,
          expectedGeneration: 2,
          status: 'ready',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          clientId: CLIENT_ID,
          subject: SUBJECT,
          observation: observation(),
          observedAt: new Date().toISOString(),
          failure: null,
          envelope,
        },
      },
    },
    {
      match: 'cc.read_google_credential_management',
      row: {
        result: {
          customerId: CUSTOMER,
          generation: 2,
          credentialId: CREDENTIAL,
          active: true,
          keyId: 'k1',
          envelope: {},
        },
      },
    },
    { match: 'cc.activate_google_replacement', refuse: true },
  ]);
  const service = await googleService(database);
  const answer = await refusal(
    database,
    `/api/google-connection/candidates/${CANDIDATE}/activate`,
    () =>
      service.activateReplacement(
        grantedSession(),
        CANDIDATE,
        {
          customerId: CUSTOMER,
          generation: 2,
          confirmed: true,
          keyId: 'k1',
        },
        CORRELATION,
      ),
  );
  keepsRefused(answer, reads, remaining);
  assert.match(sent[0], /cc\.read_google_candidate/);
});

/** The claim answer of the two health paths. */
const claim = () => ({ id: CLAIM, credentialId: CREDENTIAL, envelope: {} });

/** The claim of school references. */
const referenceClaim = () => ({
  id: CLAIM,
  credentialId: CREDENTIAL,
  envelope: {},
});

test('R2: the health check keeps 403 when its re-check refuses', async () => {
  seedSession();
  const { database, sent, reads, remaining } = await pathDatabase([
    { match: 'cc.claim_google_health', row: { result: claim() } },
    { match: 'cc.finish_google_health', refuse: true },
    {
      match: 'FROM cc.application_principals p WHERE p.id=$1 AND p.enabled',
      row: principalRow(),
    },
    { match: 'INSERT INTO cc.security_events' },
  ]);
  // The real controller authorizes before the service, then repeats the check in its `finally`.
  // The repeated check reads the stored person, who holds no grant, and refuses.
  active.connection = await googleService(database);
  active.auth = await authService(database);
  const answer = await postJson(
    '/api/google-connection/health/check',
    {
      customerId: CUSTOMER,
      generation: 2,
      capabilities: ['customer-identity'],
    },
    { cookie: COOKIE },
  );
  keepsRefused(answer, reads, remaining, RECHECK_BODY);
  assert.match(sent[0], /cc\.claim_google_health/);
});

test('R2: the capability check keeps 403 when its re-check refuses', async () => {
  seedSession();
  const { database, sent, reads, remaining } = await pathDatabase([
    { match: 'cc.claim_google_health', row: { result: claim() } },
    {
      match: 'cc.acquire_google_access',
      refuse: true,
      detail: 'connection-authority-changed',
    },
    { match: 'cc.finish_google_health', refuse: true },
    {
      match: 'FROM cc.application_principals p WHERE p.id=$1 AND p.enabled',
      row: principalRow(),
    },
    { match: 'INSERT INTO cc.security_events' },
  ]);
  active.connection = await googleService(database);
  active.auth = await authService(database);
  // The provider parses the correlation as a UUID, so this row names one.
  const answer = await postJson(
    '/api/google-connection/check',
    { customerId: CUSTOMER, generation: 2, retry: false },
    { cookie: COOKIE },
  );
  keepsRefused(answer, reads, remaining, RECHECK_BODY);
  assert.match(sent[0], /cc\.claim_google_health/);
});

test('R2: the reference refresh keeps 403 when its re-check refuses', async () => {
  seedSession();
  const { database, sent, reads, remaining } = await pathDatabase([
    {
      match: 'cc.claim_school_references',
      row: { result: referenceClaim() },
    },
    { match: 'cc.finish_school_references', refuse: true },
    {
      match: 'FROM cc.application_principals p WHERE p.id=$1 AND p.enabled',
      row: principalRow(),
    },
    { match: 'INSERT INTO cc.security_events' },
  ]);
  active.connection = await googleService(database);
  active.auth = await authService(database);
  // The real school-reference route authorizes `schools:manage` before the service, then
  // repeats the same check in its `finally`.
  const answer = await postJson(
    '/api/schools/references/refresh',
    { customerId: CUSTOMER, generation: 2 },
    { cookie: COOKIE },
  );
  keepsRefused(answer, reads, remaining, RECHECK_BODY);
  assert.match(sent[0], /cc\.claim_school_references/);
});

test('R2: an attribute preview keeps 403 after its cached base read', async () => {
  const { UsersService } = await import('./users/users.service.ts');
  const base = {
    categories: [
      {
        schemaId: 'schema-1',
        schemaName: 'Teams',
        displayName: 'Teams',
        etag: 'etag-1',
        fields: [
          {
            fieldId: 'field-1',
            fieldName: 'Team',
            displayName: 'Team',
            fieldType: 'STRING',
            multiValued: false,
            indexed: true,
            readAccessType: 'ADMINS_AND_SELF',
            numericIndexingSpec: null,
            holders: 0,
          },
        ],
        holders: 0,
        readAt: null,
      },
    ],
    limits: {
      categories: 1,
      categoryLimit: 100,
      attributes: 1,
      attributeLimit: 100,
    },
    observedAt: null,
    customerId: CUSTOMER,
    generation: 1,
  };
  const { database, sent, reads, remaining } = await pathDatabase([
    { match: 'cc.read_user_attribute_preview_base', row: { result: base } },
    { match: 'BEGIN' },
    { match: 'cc.user_attribute_writer', refuse: true },
    { match: 'ROLLBACK' },
  ]);
  const users = new UsersService(
    database,
    {},
    {},
    {
      async authorize() {
        return undefined;
      },
    },
    {},
  );
  const answer = await refusal(database, '/api/users/attribute-previews', () =>
    users.createUserAttributePreview(
      session(),
      {
        edits: [
          {
            userId: USER,
            attribute: 'attr:Teams.Team',
            mode: 'set',
            values: ['A'],
            baselineValue: null,
          },
        ],
      },
      CORRELATION,
    ),
  );
  keepsRefused(answer, reads, remaining);
  assert.match(sent[0], /cc\.read_user_attribute_preview_base/);
});
