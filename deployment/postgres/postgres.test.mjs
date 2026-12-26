import assert from 'node:assert/strict';
import test from 'node:test';
import { connectionOptions, loadMigrations, migrate } from './index.mjs';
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
      '017-device-write-jobs',
      '017-device-file-jobs',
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
      '039-ou-scoped-access',
      '040-job-executions',
      '041-job-execution-read',
      '042-job-start-cancel',
      '043-sync-by-id-jobs',
      '044-device-job-steps',
      '045-device-command-jobs',
      '046-export-jobs',
      '046-job-schedules',
      '046-full-sync-jobs',
      '047-job-execution-detail',
      '048-user-write-jobs',
      '049-sync-cleanup',
      '050-job-schedule-runs',
      '051-system-schedule-start',
      '051-user-value-jobs',
      '052-directory-sync-jobs',
      '053-import-validation-jobs',
      '054-device-preview-files',
      '055-user-schema-sync-jobs',
      '057-job-schedule-reads',
      '058-import-apply-jobs',
      '059-entity-held',
      '060-file-job-cleanup',
      '061-batch-pipeline-cleanup',
      '062-device-preview-cleanup',
      '063-user-write-cleanup',
      '064-poll-round-counts',
      '065-run-action-permissions',
      '066-audit-permission',
      '067-run-subject',
      '068-platform-actions',
      '069-entity-job-index',
      '070-soft-delete-access',
      '071-soft-delete-jobs',
      '072-soft-delete-entities',
      '073-soft-delete-credentials',
      '074-audit-records-read',
      '075-report-job-types',
      '076-job-send-admission',
      '077-batch-scope-screen',
      '078-recorded-job-values',
      '079-preview-scope-revision',
      '080-device-write-scope',
      '081-import-scope',
      '082-user-write-scope',
      '083-job-target-paths',
      '084-job-visibility',
      '085-job-visible-drop',
      '086-asset-scope-kinds',
      '087-user-protection',
      '088-user-account-jobs',
      '089-user-password-reset',
      '090-result-counts',
      '091-user-export-jobs',
      '092-user-import-jobs',
      '093-user-export-plan',
      '094-job-end-check',
    ],
  );
  for (const migration of migrations)
    assert.match(migration.checksum, /^[a-f0-9]{64}$/);
});

const splitStatements = (sql) => {
  const statements = [];
  let start = null;
  let index = 0;
  while (index < sql.length) {
    if (sql.startsWith('--', index)) {
      const end = sql.indexOf('\n', index);
      index = end === -1 ? sql.length : end;
      continue;
    }
    if (sql.startsWith('/*', index)) {
      const end = sql.indexOf('*/', index + 2);
      index = end === -1 ? sql.length : end + 2;
      continue;
    }
    if (/\s/.test(sql[index])) {
      index += 1;
      continue;
    }
    start ??= index;
    if (sql[index] === "'") {
      index += 1;
      while (index < sql.length) {
        if (sql[index] === "'") {
          if (sql[index + 1] === "'") {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (sql[index] === '"') {
      const end = sql.indexOf('"', index + 1);
      index = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (sql[index] === '$') {
      const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(
        sql.slice(index),
      )?.[0];
      if (tag) {
        const end = sql.indexOf(tag, index + tag.length);
        index = end === -1 ? sql.length : end + tag.length;
        continue;
      }
    }
    index += 1;
    if (sql[index - 1] === ';') {
      statements.push(sql.slice(start, index));
      start = null;
    }
  }
  return statements;
};

test('the three 017 migration files hold no statement in common', async () => {
  const migrations = await loadMigrations();
  const files = [
    '017-jobs',
    '017-device-write-jobs',
    '017-device-file-jobs',
  ].map((id) => {
    const migration = migrations.find((candidate) => candidate.id === id);
    assert.ok(migration, `${id} is a migration`);
    return { id, statements: new Set(splitStatements(migration.sql)) };
  });
  for (const file of files)
    assert.ok(file.statements.size > 0, `${file.id} holds a statement`);
  for (let left = 0; left < files.length; left += 1)
    for (let right = left + 1; right < files.length; right += 1)
      for (const statement of files[left].statements)
        assert.ok(
          !files[right].statements.has(statement),
          `${files[left].id} and ${files[right].id} share a statement: ${statement.slice(0, 80)}`,
        );
});

test('migration 085 drops only the four-argument cc.job_visible', async () => {
  const migrations = await loadMigrations();
  const drop = migrations.find(({ id }) => id === '085-job-visible-drop');
  assert.ok(drop, 'migration 085 is loaded');
  const statements = splitStatements(drop.sql)
    .map((statement) => statement.trim().replace(/\s+/g, ' '))
    .filter(Boolean);
  assert.deepEqual(statements, [
    'DROP FUNCTION cc.job_visible(uuid,integer,text,uuid);',
  ]);
});

test('the 017 and 084 grants work with and without migration 085', async () => {
  const migrations = await loadMigrations();
  const ids = ['017-jobs', '084-job-visibility', '085-job-visible-drop'];
  const subset = ids.map((id) => {
    const migration = migrations.find((candidate) => candidate.id === id);
    assert.ok(migration, `${id} is a migration`);
    return { ...migration, sql: 'SELECT 1' };
  });
  const grantSqlFor = async (list) => {
    const calls = [];
    const client = {
      async query(text) {
        calls.push(String(text));
        if (text.includes("current_setting('server_version_num')"))
          return {
            rows: [
              {
                version: '180006',
                encoding: 'UTF8',
                rolsuper: false,
                rolcreatedb: false,
                rolcreaterole: false,
                rolreplication: false,
                rolbypassrls: false,
              },
            ],
          };
        return { rows: [] };
      },
    };
    await migrate(client, { runtimeRole: 'cc-app', migrations: list });
    return calls.filter((text) => text.includes('GRANT EXECUTE'));
  };
  const withDrop = await grantSqlFor(subset);
  const withoutDrop = await grantSqlFor(subset.slice(0, 2));
  assert.ok(
    withDrop.some((text) =>
      text.includes('cc.job_viewer(uuid,integer,text[])'),
    ),
    '084 grants cc.job_viewer',
  );
  assert.ok(
    withDrop.some((text) =>
      text.includes('cc.job_in_view(cc.job_viewer_state,uuid,text[])'),
    ),
    '084 grants cc.job_in_view',
  );
  assert.ok(
    withDrop.some((text) =>
      text.includes('cc.job_visible(uuid,integer,text,uuid,text[])'),
    ),
    '084 grants the five-argument cc.job_visible',
  );
  assert.ok(
    !withDrop.some((text) =>
      text.includes('cc.job_visible(uuid,integer,text,uuid),'),
    ),
    'the list with 085 grants no dropped form',
  );
  assert.ok(
    withoutDrop.some((text) =>
      text.includes('cc.job_visible(uuid,integer,text,uuid),'),
    ),
    'the list without 085 keeps its four-argument grant',
  );
});

test('a fresh migration leaves application_principals empty for administrator enrollment', async () => {
  const migrations = await loadMigrations();
  for (const migration of migrations)
    for (const statement of splitStatements(migration.sql))
      assert.ok(
        !/^\s*INSERT\s+INTO\s+cc\.application_principals\b/i.test(statement),
        `${migration.id} seeds an application principal at migration time`,
      );
});
