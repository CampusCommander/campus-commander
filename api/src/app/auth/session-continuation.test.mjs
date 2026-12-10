import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createHash } from 'node:crypto';
import esbuild from 'esbuild';
import { ASSET_ACTIONS } from '@campus/application-contracts';

/**
 * The session continuation of OU slice S1 (S1 design 3.9, Q1, the OU1 row).
 *
 * An enabled person at a new permission version keeps the session and receives the new access.
 * A missing person keeps the base refusal. The cache write keeps the remaining TTL, so a ping
 * with `slide: false` extends nothing, and the continuation writes no audit row.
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
const { AccessChangedException } = await import('./access-changed.errors.ts');
const { accessChangedEntry } = await import('./session-entry.ts');

const ACTOR = '44444444-4444-4444-8444-444444444444';
const CORRELATION = 'correlation-1';
/** A session token: opaque, 64 hexadecimal characters, as the sign-in writes it. */
const TOKEN = 'b'.repeat(64);
const COOKIE = `__Host-cc-session=${TOKEN}`;
const ACTION = ASSET_ACTIONS[0];
/** The session key of a token, as `authenticate` builds it. */
const SESSION_KEY = `cc:auth:session:${createHash('sha256')
  .update(TOKEN)
  .digest('hex')}`;

/** The principal row of `authenticate`: the person, the grants, and the computed coverage. */
const principalRow = (version) => ({
  id: ACTOR,
  display_name: 'Grace Hopper',
  permissions: ['identity:read'],
  permission_version: version,
  grants: [],
  asset_coverage: [{ action: ACTION, coverage: 'all' }],
  scope_revision: 7,
  preferences: { theme: 'system', navigationCollapsed: false },
});

/** A session entry at an earlier version, as the sign-in wrote it. */
const sessionRaw = (version) =>
  JSON.stringify({
    principalId: ACTOR,
    permissionVersion: version,
    expiresAt: Date.now() + 3_600_000,
    csrfToken: 'a'.repeat(64),
    driveSubject: null,
  });

/** The cache double records every call and answers from the test. */
function cacheWith(entry, options = {}) {
  const calls = { get: [], replace: [], swap: [], expire: [], exists: [] };
  let reads = 0;
  const values = Array.isArray(entry) ? entry : [entry];
  return {
    calls,
    async get(key) {
      calls.get.push(key);
      const value = values[Math.min(reads, values.length - 1)];
      reads += 1;
      return value;
    },
    async replace(key, expected, value) {
      calls.replace.push({ key, expected, value });
      return options.replaced ?? 1;
    },
    async swap(key, expected, value, seconds) {
      calls.swap.push({ key, expected, value, seconds });
      return true;
    },
    async expire(key, seconds) {
      calls.expire.push({ key, seconds });
      return 1;
    },
    async exists(key) {
      calls.exists.push(key);
      return 1;
    },
  };
}

/** The database double records audits and answers the principal query. */
function databaseWith(rows) {
  const audits = [];
  return {
    audits,
    connection: { query: async () => ({ rows, rowCount: rows.length }) },
    audit: async (...entry) => {
      audits.push(entry);
    },
  };
}

function serviceWith({ cache, rows }) {
  const database = databaseWith(rows);
  const service = new AuthService(
    { deployment: { phase: 3 }, auth: { sessionIdleSeconds: 1800 } },
    database,
    cache,
    {},
    {},
  );
  return { service, database };
}

test('A1: an enabled person at a new version continues on the new access', async () => {
  const raw = sessionRaw(4);
  const cache = cacheWith(raw);
  const { service, database } = serviceWith({
    cache,
    rows: [principalRow(5)],
  });
  const session = await service.authenticate(
    COOKIE,
    'identity:read',
    CORRELATION,
    { slide: false },
  );
  // The identity of the continued request reads the principal row, not the entry.
  assert.equal(session.identity.permissionVersion, 5);
  assert.equal(session.identity.scopeRevision, 7);
  assert.deepEqual(session.identity.assetCoverage, [
    { action: ACTION, coverage: 'all' },
  ]);
  // One `replace` carries the version-5 entry at the same key.
  assert.equal(cache.calls.replace.length, 1);
  const [replaced] = cache.calls.replace;
  assert.equal(replaced.key, SESSION_KEY);
  assert.equal(replaced.expected, raw);
  assert.deepEqual(
    { ...JSON.parse(replaced.value) },
    {
      principalId: ACTOR,
      permissionVersion: 5,
      expiresAt: JSON.parse(raw).expiresAt,
      csrfToken: 'a'.repeat(64),
      driveSubject: null,
    },
  );
  // `replace` keeps the remaining TTL: no swap, and no `expire` for a request with `slide: false`.
  assert.equal(cache.calls.swap.length, 0);
  assert.equal(cache.calls.expire.length, 0);
  assert.equal(cache.calls.exists.length, 1);
  // A continuation writes no audit row (S1 design 3.9 :216, :220).
  assert.deepEqual(database.audits, []);
});

test('A2: a missing person keeps the base refusal and the access-changed entry', async () => {
  const cache = cacheWith(sessionRaw(4));
  const { service, database } = serviceWith({ cache, rows: [] });
  await assert.rejects(
    service.authenticate(COOKIE, 'identity:read', CORRELATION),
    (error) => error instanceof AccessChangedException,
  );
  assert.equal(cache.calls.swap.length, 1);
  const [swapped] = cache.calls.swap;
  assert.equal(swapped.value, accessChangedEntry(ACTOR));
  assert.deepEqual(database.audits, [
    ['access-denied', CORRELATION, ACTOR, 'permission-version'],
  ]);
});

test('A3: a lost replace continues when the entry holds the new version', async () => {
  const cache = cacheWith([sessionRaw(4), sessionRaw(5)], { replaced: 0 });
  const { service, database } = serviceWith({
    cache,
    rows: [principalRow(5)],
  });
  const session = await service.authenticate(
    COOKIE,
    'identity:read',
    CORRELATION,
    { slide: false },
  );
  assert.equal(session.identity.permissionVersion, 5);
  // The re-read runs once, and the second value decides.
  assert.equal(cache.calls.get.length, 2);
  assert.deepEqual(database.audits, []);
});

test('A3: a lost replace of an access-changed entry keeps the base path', async () => {
  const cache = cacheWith([sessionRaw(4), accessChangedEntry(ACTOR)], {
    replaced: 0,
  });
  const { service, database } = serviceWith({
    cache,
    rows: [principalRow(5)],
  });
  await assert.rejects(
    service.authenticate(COOKIE, 'identity:read', CORRELATION),
    (error) => error instanceof AccessChangedException,
  );
  assert.equal(cache.calls.get.length, 2);
  assert.deepEqual(database.audits, [
    ['access-denied', CORRELATION, ACTOR, 'permission-version'],
  ]);
});

test('A3: a lost replace of an absent entry answers the expired text', async () => {
  const cache = cacheWith([sessionRaw(4), null], { replaced: 0 });
  const { service } = serviceWith({ cache, rows: [principalRow(5)] });
  await assert.rejects(
    service.authenticate(COOKIE, 'identity:read', CORRELATION),
    (error) =>
      error.getStatus?.() === 401 &&
      error.message === 'Your session expired. Sign in again.',
  );
  assert.equal(cache.calls.get.length, 2);
});

test('A3: a lost replace of an unreadable entry answers the expired text', async () => {
  // The re-read value cannot become a session entry. Each one answers the same 401, so the
  // production filter never turns a malformed cache value into a 400 or a 503.
  for (const unreadable of [
    '{}',
    'null',
    'not json',
    '{"principalId":"not-a-uuid","permissionVersion":5}',
  ]) {
    const cache = cacheWith([sessionRaw(4), unreadable], { replaced: 0 });
    const { service } = serviceWith({ cache, rows: [principalRow(5)] });
    await assert.rejects(
      service.authenticate(COOKIE, 'identity:read', CORRELATION),
      (error) =>
        error.getStatus?.() === 401 &&
        error.message === 'Your session expired. Sign in again.',
      unreadable,
    );
    assert.equal(cache.calls.get.length, 2, unreadable);
  }
});
