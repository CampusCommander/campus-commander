import assert from 'node:assert/strict';
import test from 'node:test';
import { connectionOptions, loadMigrations } from './index.mjs';
import { normalizePostgresSecret } from './secrets.mjs';

test('PostgreSQL secrets accept one UTF-8 line and preserve password spaces', () => {
  for (const suffix of ['', '\n', '\r\n']) {
    assert.equal(
      normalizePostgresSecret(Buffer.from(` École password ${suffix}`)),
      ' École password ',
    );
  }
  for (const value of [
    '',
    '\n',
    'secret\n\n',
    'secret\r\n\r\n',
    'secret\r',
    'secret\nmarker',
    'secret\0marker',
    Buffer.from([0xc3, 0x28]),
    '\ud800',
  ]) {
    assert.throws(
      () => normalizePostgresSecret(value),
      (error) => {
        assert.equal(
          error.message,
          'Invalid PostgreSQL secret. Use one non-empty UTF-8 line.',
        );
        return true;
      },
    );
  }
});

const service = {
  placement: { kind: 'external' },
  endpoint: {
    url: 'postgresql://db.example.test:5432',
    tls: { mode: 'system-ca' },
  },
  database: 'cc-app',
  role: 'cc-app',
  passwordSecretRef: { provider: 'file', path: '/run/secrets/app' },
};

test('external transport cannot disable certificate verification', async () => {
  await assert.rejects(
    connectionOptions(
      {
        ...service,
        endpoint: { ...service.endpoint, tls: { mode: 'disabled' } },
      },
      () => 'secret',
    ),
  );
  const options = await connectionOptions(service, () => Buffer.from('secret'));
  assert.equal(options.ssl.rejectUnauthorized, true);
  assert.equal(options.host, 'db.example.test');
  assert.equal(options.password, 'secret');
});

test('connection URLs cannot override TLS settings or carry credentials', async () => {
  for (const url of [
    'postgresql://db.example.test?sslmode=disable',
    'postgresql://user:secret@db.example.test',
    'postgresql://db.example.test/database',
  ]) {
    await assert.rejects(
      connectionOptions(
        { ...service, endpoint: { ...service.endpoint, url } },
        () => 'secret',
      ),
    );
  }
});

test('private CA comes from the configured secret reference', async () => {
  const ref = { provider: 'file', path: '/run/secrets/ca' };
  const options = await connectionOptions(
    {
      ...service,
      endpoint: {
        ...service.endpoint,
        tls: { mode: 'private-ca', caSecretRef: ref },
      },
    },
    (value) => (value === ref ? 'CA fixture' : 'password'),
  );
  assert.equal(options.ssl.ca, 'CA fixture');
  assert.equal(options.ssl.rejectUnauthorized, true);
});

test('the release identifies its SQL migration by content checksum', async () => {
  const migrations = await loadMigrations();
  assert.deepEqual(
    migrations.map(({ id }) => id),
    [
      '001-foundation',
      '002-application-auth',
      '003-application-grants',
      '004-application-invitations',
      '005-platform-access',
      '006-access-revocation',
      '007-google-connection',
      '008-google-token-coordination',
      '009-customer-settings',
      '010-google-capability-health',
      '011-google-credential-lifecycle',
      '012-school-references',
      '013-school-definitions',
      '014-school-grants',
      '015-restore-revalidation',
      '016-device-inventory',
      '017-jobs',
      '018-device-write-access',
      '019-user-inventory',
      '020-user-sync',
      '021-user-api',
      '022-user-refresh-targets',
      '023-device-removal-fence',
      '024-user-attribute-categories',
      '025-user-category-plan-routes',
      '026-user-category-jobs',
      '027-user-attribute-values',
      '028-user-attribute-preview-routes',
      '029-user-attribute-jobs',
      '030-user-category-job-rows',
      '031-job-batches',
      '032-job-planner',
      '033-job-batch-dispatch',
      '034-job-batch-runner',
      '035-job-settings',
      '036-job-detail',
      '037-job-batch-cancel-reconcile',
      '038-device-write-switch',
    ],
  );
  for (const migration of migrations)
    assert.match(migration.checksum, /^[a-f0-9]{64}$/);
});
