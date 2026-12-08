import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import esbuild from 'esbuild';
import { ForbiddenException } from '@nestjs/common';

/**
 * The coverage read and the coverage check of OU slice S1 (S1 design :211, :140, :146).
 *
 * The real AuthService runs against a fake database and a fake cache, so the principal
 * statement, the identity parse, and the denial row are the service's own answers.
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

const { AuthService } = await import('./auth.service.ts');

const principalId = '11111111-1111-4111-8111-111111111111';
const correlationId = '22222222-2222-4222-8222-222222222222';
const token = 'a'.repeat(64);
const csrfToken = 'b'.repeat(64);
const sessionKey = `cc:auth:session:${createHash('sha256').update(token).digest('hex')}`;
const preferences = { theme: 'system', navigationCollapsed: false };
const sessionEntry = {
  principalId,
  permissionVersion: 4,
  expiresAt: Date.now() + 60_000,
  csrfToken,
  driveSubject: null,
};

function configuration(phase) {
  return {
    deployment: { phase },
    auth: { sessionIdleSeconds: 1800 },
  };
}

function cacheFor(entry = sessionEntry) {
  return {
    async get(key) {
      return key === sessionKey ? JSON.stringify(entry) : null;
    },
    async expire() {
      return 1;
    },
    async exists() {
      return 1;
    },
  };
}

function databaseFor(row = null) {
  const statements = [];
  const audited = [];
  return {
    statements,
    audited,
    connection: {
      async query(text, values) {
        statements.push({ text, values });
        return { rows: row ? [row] : [] };
      },
    },
    async audit(...entry) {
      audited.push(entry);
    },
  };
}

function serviceWith(phase, database) {
  return new AuthService(
    configuration(phase),
    database,
    cacheFor(),
    {},
    {},
  );
}

const principalRow = {
  id: principalId,
  display_name: 'Test person',
  permissions: ['identity:read'],
  permission_version: 4,
  grants: [],
  preferences,
  asset_coverage: [
    { action: 'users:read', coverage: 'scoped' },
    { action: 'devices:read', coverage: 'all' },
  ],
  scope_revision: 7,
};

test('A1: the principal read answers the coverage in catalog order', async () => {
  const database = databaseFor(principalRow);
  const service = serviceWith(3, database);
  const answer = await service.authenticate(
    `__Host-cc-session=${token}`,
    'identity:read',
    correlationId,
  );
  assert.deepEqual(answer.identity.assetCoverage, [
    { action: 'devices:read', coverage: 'all' },
    { action: 'users:read', coverage: 'scoped' },
  ]);
  assert.equal(answer.identity.scopeRevision, 7);
  assert.equal(database.statements.length, 1, 'One statement reads the principal.');
  assert.deepEqual(database.statements[0].values, [principalId]);
  assert.match(
    database.statements[0].text,
    /FROM cc\.application_principals p WHERE p\.id=\$1 AND p\.enabled/,
  );
  assert.match(database.statements[0].text, /AS asset_coverage/);
});

test('A2: the phase 2 statement keeps its text and answers the two defaults', async () => {
  const database = databaseFor({
    id: principalId,
    display_name: 'Test person',
    permissions: ['identity:read'],
    permission_version: 4,
    preferences,
  });
  const service = serviceWith(2, database);
  const answer = await service.authenticate(
    `__Host-cc-session=${token}`,
    'identity:read',
    correlationId,
  );
  assert.equal(
    database.statements[0].text,
    'SELECT * FROM cc.application_principals WHERE id=$1 AND enabled',
  );
  assert.deepEqual(answer.identity.assetCoverage, []);
  assert.equal(answer.identity.scopeRevision, 1);
});

function identity(overrides = {}) {
  return {
    id: principalId,
    displayName: 'Test person',
    permissions: ['identity:read'],
    permissionVersion: 4,
    grants: [],
    assetCoverage: [],
    scopeRevision: 1,
    preferences,
    ...overrides,
  };
}

function session(overrides = {}) {
  return {
    identity: identity(overrides),
    csrfToken: 'c'.repeat(64),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

async function refusal(call) {
  try {
    await call();
  } catch (error) {
    return error;
  }
  assert.fail('The coverage check refuses.');
}

test('Z1: an all and a scoped entry pass and write no audit row', async () => {
  for (const coverage of ['all', 'scoped']) {
    const database = databaseFor();
    const service = serviceWith(3, database);
    const answer = await service.authorizeCoverage(
      session({ assetCoverage: [{ action: 'devices:read', coverage }] }),
      'devices:read',
      correlationId,
    );
    assert.equal(answer, coverage);
    assert.deepEqual(database.audited, []);
  }
});

test('Z2: a missing entry answers 403 and one denial row', async () => {
  const database = databaseFor();
  const service = serviceWith(3, database);
  const error = await refusal(() =>
    service.authorizeCoverage(session(), 'devices:read', correlationId),
  );
  assert.ok(error instanceof ForbiddenException);
  assert.equal(error.getStatus(), 403);
  assert.match(error.message, /This action requires additional permission\./);
  assert.deepEqual(database.audited, [
    ['access-denied', correlationId, principalId, 'devices:read'],
  ]);
});

test('Z3: an entry of another action refuses', async () => {
  const database = databaseFor();
  const service = serviceWith(3, database);
  const error = await refusal(() =>
    service.authorizeCoverage(
      session({ assetCoverage: [{ action: 'users:read', coverage: 'all' }] }),
      'devices:read',
      correlationId,
    ),
  );
  assert.ok(error instanceof ForbiddenException);
  assert.deepEqual(database.audited, [
    ['access-denied', correlationId, principalId, 'devices:read'],
  ]);
});

test('Z4: a platform grant without a coverage entry refuses', async () => {
  const database = databaseFor();
  const service = serviceWith(3, database);
  const error = await refusal(() =>
    service.authorizeCoverage(
      session({
        grants: [{ action: 'devices:read', scope: { kind: 'platform' } }],
      }),
      'devices:read',
      correlationId,
    ),
  );
  assert.ok(error instanceof ForbiddenException);
  assert.deepEqual(database.audited, [
    ['access-denied', correlationId, principalId, 'devices:read'],
  ]);
});

test('Z5: phase 2 refuses a person with an all entry', async () => {
  const database = databaseFor();
  const service = serviceWith(2, database);
  const error = await refusal(() =>
    service.authorizeCoverage(
      session({ assetCoverage: [{ action: 'devices:read', coverage: 'all' }] }),
      'devices:read',
      correlationId,
    ),
  );
  assert.ok(error instanceof ForbiddenException);
  assert.deepEqual(database.audited, [
    ['access-denied', correlationId, principalId, 'devices:read'],
  ]);
});