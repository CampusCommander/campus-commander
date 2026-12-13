import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import esbuild from 'esbuild';
import {
  CredentialError,
  GoogleConnectionError,
} from '@campus/google-connection';
import { orgUnitRefreshSchema } from '@campus/application-contracts';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';

/**
 * The refresh class loads through the same TypeScript transform as the route test, because the
 * API sources carry Nest decorators elsewhere in their import graph.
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

const { OrgUnitRefresh } = await import('./org-unit-refresh.ts');

const ACTOR = '44444444-4444-4444-8444-444444444444';
const CUSTOMER = 'C0123456';
const GENERATION = 7;
const CORRELATION = '88888888-8888-4888-8888-888888888888';
const CREDENTIAL_ID = '77777777-7777-4777-8777-777777777777';
const ENVELOPE = { marker: 'envelope-of-the-double' };
const TOKEN = 'token-of-the-double';
const HIERARCHY = {
  revision: 4,
  refreshedAt: '2026-12-08T12:00:00+00:00',
  unitCount: 2,
  failure: null,
};
const UNITS = [
  {
    orgUnitId: '03ph8a2z1root',
    orgUnitPath: '/',
    name: 'example.org',
    parentOrgUnitId: null,
  },
  {
    orgUnitId: '03ph8a2z1smith',
    orgUnitPath: '/Schools/Smith',
    name: 'Smith Elementary',
    parentOrgUnitId: '03ph8a2z1root',
  },
];

const session = {
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion: 1,
    grants: [{ action: 'platform-users:manage', scope: { kind: 'platform' } }],
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: '2026-12-01T13:00:00.000Z',
  csrfToken: 'a'.repeat(64),
};

/**
 * The port double. Each step appends its name to `log`, and an override makes one step refuse.
 * No test opens a socket.
 */
function port(overrides = {}) {
  const log = [];
  const base = {
    async connection(value, correlationId) {
      log.push(['connection', value.identity.id, correlationId]);
      return { customerId: CUSTOMER, generation: GENERATION, active: true };
    },
    async credential(value, connection) {
      log.push(['credential', connection.customerId, connection.generation]);
      return {
        customerId: CUSTOMER,
        generation: GENERATION,
        credentialId: CREDENTIAL_ID,
        envelope: ENVELOPE,
      };
    },
    open(claim) {
      log.push(['open', claim.credentialId]);
      return { subject: 'owner@example.org', token: TOKEN };
    },
    async read(credential, customerId, signal) {
      log.push([
        'read',
        customerId,
        credential.token,
        signal instanceof AbortSignal,
      ]);
      return UNITS;
    },
    async publish(value, connection, units, code, correlationId) {
      log.push([
        'publish',
        connection.customerId,
        connection.generation,
        units,
        code,
        correlationId,
      ]);
      return HIERARCHY;
    },
    async units(customerId) {
      log.push(['units', customerId]);
      return UNITS;
    },
    async startFullSyncs(value, customerId, correlationId) {
      log.push([
        'startFullSyncs',
        value.identity.id,
        customerId,
        correlationId,
      ]);
    },
  };
  return { log, ...base, ...overrides };
}

const names = (log) => log.map(([name]) => name);

/** Run the class and answer its refusal, so a test reads the status and the response body. */
async function refusal(port) {
  try {
    await new OrgUnitRefresh(port).refresh(session, CORRELATION);
  } catch (error) {
    assert.ok(error instanceof HttpException, `HTTP answer: ${error?.message}`);
    return { status: error.getStatus(), body: error.getResponse() };
  }
  assert.fail('The refresh answered a success and not a refusal.');
}

const pgError = (code, detail) =>
  Object.assign(new Error('The statement failed.'), {
    code,
    ...(detail === undefined ? {} : { detail }),
  });

test('R1: a granted refresh reads the connection, the credential, the tree, and the refresh call in order', async () => {
  const double = port();
  const answer = await new OrgUnitRefresh(double).refresh(session, CORRELATION);

  assert.deepEqual(names(double.log), [
    'connection',
    'credential',
    'open',
    'read',
    'units',
    'publish',
    'units',
  ]);
  assert.deepEqual(double.log[0], ['connection', ACTOR, CORRELATION]);
  assert.deepEqual(double.log[1], ['credential', CUSTOMER, GENERATION]);
  assert.deepEqual(double.log[2], ['open', CREDENTIAL_ID]);
  // The read takes the credential, the customer, and a bounded signal.
  assert.deepEqual(double.log[3], ['read', CUSTOMER, TOKEN, true]);
  // The stored tree is read before the publication, so the refresh can compare the two.
  assert.deepEqual(double.log[4], ['units', CUSTOMER]);
  // The refresh call takes the customer, the generation, the units, no code, and the correlation.
  const publish = double.log[5];
  assert.deepEqual(publish, [
    'publish',
    CUSTOMER,
    GENERATION,
    UNITS,
    null,
    CORRELATION,
  ]);
  assert.deepEqual(double.log[6], ['units', CUSTOMER]);
  assert.deepEqual(answer, {
    hierarchy: HIERARCHY,
    units: UNITS,
    state: 'granted',
  });
});

test('R2: a refused connection or credential answers its status and makes no tree read and no refresh call', async () => {
  const missing = port({
    connection: async () => {
      missing.log.push(['connection']);
      return null;
    },
  });
  const missingAnswer = await refusal(missing);
  assert.equal(missingAnswer.status, 409);
  assert.deepEqual(missingAnswer.body, { reason: 'connection-required' });
  assert.deepEqual(names(missing.log), ['connection']);

  const inactive = port({
    connection: async () => {
      inactive.log.push(['connection']);
      return {
        customerId: CUSTOMER,
        generation: GENERATION,
        active: false,
      };
    },
  });
  const inactiveAnswer = await refusal(inactive);
  assert.equal(inactiveAnswer.status, 409);
  assert.deepEqual(inactiveAnswer.body, { reason: 'connection-required' });
  assert.deepEqual(names(inactive.log), ['connection']);

  const denied = port({
    credential: async () => {
      denied.log.push(['credential']);
      throw pgError('42501');
    },
  });
  const deniedAnswer = await refusal(denied);
  assert.equal(deniedAnswer.status, 403);
  assert.deepEqual(deniedAnswer.body, {
    message: 'This action requires additional permission.',
    error: 'Forbidden',
    statusCode: 403,
  });
  assert.deepEqual(names(denied.log), ['connection', 'credential']);

  for (const detail of ['credential-changed', 'connection-disconnected']) {
    const changed = port({
      credential: async () => {
        changed.log.push(['credential']);
        throw pgError('P0001', detail);
      },
    });
    const changedAnswer = await refusal(changed);
    assert.equal(changedAnswer.status, 409, detail);
    assert.deepEqual(changedAnswer.body, { reason: detail });
    assert.deepEqual(names(changed.log), ['connection', 'credential'], detail);
  }

  const noClaim = port({
    credential: async () => {
      noClaim.log.push(['credential']);
      return null;
    },
  });
  const noClaimAnswer = await refusal(noClaim);
  assert.equal(noClaimAnswer.status, 409);
  assert.deepEqual(noClaimAnswer.body, { reason: 'connection-required' });
  assert.deepEqual(names(noClaim.log), ['connection', 'credential']);
});

test('R3: a failed tree read records its code and answers denied or unavailable', async () => {
  for (const [code, state] of [
    ['delegation-not-authorized', 'denied'],
    ['scope-mismatch', 'denied'],
    ['network-failure', 'unavailable'],
    ['quota', 'unavailable'],
  ]) {
    const double = port({
      read: async () => {
        throw new GoogleConnectionError(code);
      },
    });
    const answer = await new OrgUnitRefresh(double).refresh(
      session,
      CORRELATION,
    );
    assert.equal(answer.state, state, code);
    const publish = double.log.find(([name]) => name === 'publish');
    assert.deepEqual(
      publish,
      ['publish', CUSTOMER, GENERATION, null, code, CORRELATION],
      code,
    );
  }

  // A code outside the accepted list of 039:538-540 reaches the function as `request-failed`.
  const unknown = port({
    read: async () => {
      throw Object.assign(new Error('The read failed.'), {
        response: {
          status: 400,
          data: { error: { errors: [{ reason: 'other' }] } },
        },
      });
    },
  });
  const answer = await new OrgUnitRefresh(unknown).refresh(
    session,
    CORRELATION,
  );
  assert.equal(answer.state, 'unavailable');
  assert.equal(
    unknown.log.find(([name]) => name === 'publish')[4],
    'request-failed',
  );
});

test('R4: a key failure answers 503 connection-key-unavailable and calls nothing after the cipher', async () => {
  for (const error of [
    new CredentialError('The key is unavailable.'),
    new ServiceUnavailableException('The key is unavailable.'),
  ]) {
    const double = port({
      open: (claim) => {
        double.log.push(['open', claim.credentialId]);
        throw error;
      },
    });
    const answer = await refusal(double);
    assert.equal(answer.status, 503);
    assert.deepEqual(answer.body, { reason: 'connection-key-unavailable' });
    assert.deepEqual(names(double.log), ['connection', 'credential', 'open']);
  }
});

test('R5: a refresh call that answers 42501 answers 403 and reads no unit list', async () => {
  const double = port({
    publish: async (value, connection, units, code, correlationId) => {
      double.log.push([
        'publish',
        connection.customerId,
        connection.generation,
        units,
        code,
        correlationId,
      ]);
      throw pgError('42501');
    },
  });
  const answer = await refusal(double);
  assert.equal(answer.status, 403);
  assert.deepEqual(answer.body, {
    message: 'This action requires additional permission.',
    error: 'Forbidden',
    statusCode: 403,
  });
  assert.deepEqual(names(double.log), [
    'connection',
    'credential',
    'open',
    'read',
    'units',
    'publish',
  ]);
});

test('R6: the answer passes orgUnitRefreshSchema and holds no envelope, credential ID, or token', async () => {
  const answer = await new OrgUnitRefresh(port()).refresh(session, CORRELATION);
  assert.equal(orgUnitRefreshSchema.safeParse(answer).success, true);
  const text = JSON.stringify(answer);
  for (const secret of [
    CREDENTIAL_ID,
    TOKEN,
    ENVELOPE.marker,
    'envelope',
    'credentialId',
    'token',
  ])
    assert.equal(text.includes(secret), false, secret);
  assert.deepEqual(Object.keys(answer).sort(), ['hierarchy', 'state', 'units']);
});

test('R5 and G12: a committed rename starts one full sync of each type', async () => {
  // The publisher commits the renamed tree before it returns, as cc.refresh_org_units does.
  let stored = [...UNITS];
  const renamed = [
    UNITS[0],
    { ...UNITS[1], orgUnitPath: '/Schools/Renamed', name: 'Renamed' },
  ];
  const double = port({
    async publish(value, connection, units, code, correlationId) {
      double.log.push([
        'publish',
        connection.customerId,
        units,
        code,
        correlationId,
      ]);
      stored = renamed;
      return HIERARCHY;
    },
    async units(customerId) {
      double.log.push(['units', customerId]);
      return stored;
    },
  });
  const answer = await new OrgUnitRefresh(double).refresh(session, CORRELATION);
  assert.deepEqual(names(double.log), [
    'connection',
    'credential',
    'open',
    'read',
    'units',
    'publish',
    'units',
    'startFullSyncs',
  ]);
  assert.deepEqual(double.log.at(-1), [
    'startFullSyncs',
    ACTOR,
    CUSTOMER,
    CORRELATION,
  ]);
  assert.equal(orgUnitRefreshSchema.safeParse(answer).success, true);
  assert.deepEqual(answer.units, renamed);
});

test('R5: two units that exchange paths still count as a change', async () => {
  const swapped = [
    { ...UNITS[0], orgUnitPath: '/Schools/Smith' },
    { ...UNITS[1], orgUnitPath: '/' },
  ];
  let stored = [...UNITS];
  const double = port({
    async publish(value, connection, units, code, correlationId) {
      double.log.push([
        'publish',
        connection.customerId,
        units,
        code,
        correlationId,
      ]);
      stored = swapped;
      return HIERARCHY;
    },
    async units(customerId) {
      double.log.push(['units', customerId]);
      return stored;
    },
  });
  await new OrgUnitRefresh(double).refresh(session, CORRELATION);
  // The path set is unchanged, so a path-set comparison would start nothing.
  assert.equal(names(double.log).includes('startFullSyncs'), true);
});

test('G12: an unchanged tree starts no full sync', async () => {
  const double = port();
  await new OrgUnitRefresh(double).refresh(session, CORRELATION);
  assert.equal(names(double.log).includes('startFullSyncs'), false);
});

test('G12: a failed start keeps the refresh answer', async () => {
  let stored = [...UNITS];
  const renamed = [
    UNITS[0],
    { ...UNITS[1], orgUnitPath: '/Schools/Renamed', name: 'Renamed' },
  ];
  const double = port({
    async publish(value, connection, units, code, correlationId) {
      double.log.push([
        'publish',
        connection.customerId,
        units,
        code,
        correlationId,
      ]);
      stored = renamed;
      return HIERARCHY;
    },
    async units(customerId) {
      double.log.push(['units', customerId]);
      return stored;
    },
    startFullSyncs: async () => {
      throw new ServiceUnavailableException({
        reason: 'job-store-unavailable',
      });
    },
  });
  const answer = await new OrgUnitRefresh(double).refresh(session, CORRELATION);
  assert.equal(answer.state, 'granted');
  assert.equal(orgUnitRefreshSchema.safeParse(answer).success, true);
  assert.deepEqual(answer.units, renamed);
});

test('G12: a failed unit read starts no full sync and answers 503', async () => {
  const double = port({
    units: async () => {
      double.log.push(['units']);
      throw new Error('store down');
    },
  });
  const answer = await refusal(double);
  assert.equal(answer.status, 503);
  assert.deepEqual(names(double.log), [
    'connection',
    'credential',
    'open',
    'read',
    'units',
  ]);
  assert.equal(names(double.log).includes('publish'), false);
  assert.equal(names(double.log).includes('startFullSyncs'), false);
});
