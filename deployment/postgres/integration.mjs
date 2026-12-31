import { qualifySchoolReferences } from './school-references.integration.mjs';
import { qualifyDeviceInventory } from './device-inventory.integration.mjs';
import { qualifyFleetStatus } from './fleet-status.integration.mjs';
import { qualifyUserInventory } from './user-inventory.integration.mjs';
import { qualifyUserApi } from './user-api.integration.mjs';
import { qualifyUserApiHttp } from './user-api-http.integration.mjs';
import { qualifyUserAttributeCategories } from './user-attribute-categories.integration.mjs';
import { qualifyUserCategoryPlanHttp } from './user-category-plan-http.integration.mjs';
import { qualifyUserCategoryJobs } from './user-category-jobs.integration.mjs';
import { qualifyUserAttributeValues } from './user-attribute-values.integration.mjs';
import { qualifyUserAttributePreviewRoutes } from './user-attribute-preview-routes.integration.mjs';
import { qualifyDeviceWriteJobs } from './device-write-jobs.integration.mjs';
import { qualifyDeviceWriteAccess } from './device-write-access.integration.mjs';
import { qualifyDeviceUpdates } from './device-updates.integration.mjs';
import { qualifyDeviceActions } from './device-actions.integration.mjs';
import { qualifyDevicePreviewCleanup } from './device-preview-cleanup.integration.mjs';
import { qualifyUserWriteCleanup } from './user-write-cleanup.integration.mjs';
import { qualifyDeviceStatusJobs } from './device-status-jobs.integration.mjs';
import { qualifyEntityEntries } from './entity-entries.integration.mjs';
import { qualifyJobsApi } from './jobs-api.integration.mjs';
import { qualifyJobService } from './job-service.integration.mjs';
import { qualifyJobEndCheck } from './job-end-check.integration.mjs';
import { qualifyFileJobCleanup } from './file-job-cleanup.integration.mjs';
import { qualifyBatchPipelineCleanup } from './batch-pipeline-cleanup.integration.mjs';
import { qualifyExportJobs } from './export-jobs.integration.mjs';
import { qualifyUserExportJobs } from './user-export-jobs.integration.mjs';
import { qualifyJobSettings } from './job-settings.integration.mjs';
import { qualifyJobDetail } from './job-detail.integration.mjs';
import { qualifyJobExecutionDetail } from './job-execution-detail.integration.mjs';
import { qualifyJobRouteSwitch } from './job-route-switch.integration.mjs';
import { qualifyDeviceWriteSwitch } from './device-write-switch.integration.mjs';
import { qualifyDeviceWriteConfirm } from './device-write-confirm.integration.mjs';
import { qualifyDevicePreviewConfirm } from './device-preview-confirm.integration.mjs';
import { qualifyAccessScope } from './access-scope.integration.mjs';
import { qualifyAccessSaves } from './access-saves.integration.mjs';
import { qualifyAccessRoutes } from './access-routes.integration.mjs';
import { qualifyRestoredAccess } from './restore-access.integration.mjs';
import { qualifyGoogleLifecycle } from './google-lifecycle.integration.mjs';
import { qualifyGoogleHealth } from './google-health.integration.mjs';
import { qualifyGoogleConnection } from './google-connection.integration.mjs';
import { qualifyCustomerSettings } from './customer-settings.integration.mjs';
import { qualifyAccessRevocation } from './access-revocation.integration.mjs';
import { qualifyEntityReadScope } from './entity-read-scope.integration.mjs';
import { qualifyReadScopeSwitch } from './read-scope-switch.integration.mjs';
import { qualifyStreamScope } from './stream-scope.integration.mjs';
import { qualifyExportScope } from './export-scope.integration.mjs';
import { qualifySessionContinuation } from './session-continuation.integration.mjs';
import { qualifyJobExecutions } from './job-executions.integration.mjs';
import { qualifyBatchScopeScreen } from './batch-scope-screen.integration.mjs';
import { qualifyJobPaths } from './job-paths.integration.mjs';
import { qualifyWriteScope } from './write-scope.integration.mjs';
import { qualifyAssetScopeKinds } from './asset-scope-kinds.integration.mjs';
import { qualifyUserAccountJobs } from './user-account-jobs.integration.mjs';
import { qualifyUserPasswordReset } from './user-password-reset.integration.mjs';
import { qualifyUserPasswordResetRoutes } from './user-password-reset-routes.integration.mjs';
import { qualifyUserExportRoutes } from './user-export-routes.integration.mjs';
import { qualifyUserImportRowsRoutes } from './user-import-rows-routes.integration.mjs';
import { qualifyOwnJobRoutes } from './own-job-routes.integration.mjs';
import { qualifyUserProtection } from './user-protection.integration.mjs';
import { qualifyJobVisibility } from './job-visibility.integration.mjs';
import { qualifyDeviceJobSteps } from './device-job-steps.integration.mjs';
import { qualifyJobSyncById } from './job-sync-by-id.integration.mjs';
import { qualifyJobSyncStream } from './job-sync-stream.integration.mjs';
import { qualifyFullSyncJobs } from './full-sync-jobs.integration.mjs';
import { qualifyDirectorySyncJobs } from './directory-sync-jobs.integration.mjs';
import { qualifySyncCleanup } from './sync-cleanup.integration.mjs';
import { qualifyUserWriteJobs } from './user-write-jobs.integration.mjs';
import { qualifyJobSchedules } from './job-schedules.integration.mjs';
import { qualifyImportValidationJobs } from './import-validation-jobs.integration.mjs';
import { qualifyImportApplyJobs } from './import-apply-jobs.integration.mjs';
import { qualifyUserImportValidationJobs } from './user-import-validation-jobs.integration.mjs';
import { qualifyUserImportRoutes } from './user-import-routes.integration.mjs';
import { qualifyUserImportApplyJobs } from './user-import-apply-jobs.integration.mjs';
import { qualifyEntityHeld } from './entity-held.integration.mjs';
import { qualifyEntityJobIndex } from './entity-job-index.integration.mjs';
import { qualifyAuditRecordsRead } from './audit-records.integration.mjs';
import { qualifyChangeReportJobs } from './change-report-jobs.integration.mjs';
import { qualifyJobScheduleFlows } from './job-schedule-flows.integration.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  checkReadiness,
  connectDatabase,
  loadMigrations,
  migrate,
  provision,
  verifyConnection,
} from './index.mjs';
import {
  generateBootstrapCredential,
  initializeBootstrap,
  replaceBootstrap,
  revokeBootstrap,
  verifyBootstrap,
} from '../bootstrap/access.mjs';
import { changeApplicationAccess } from '../bootstrap/application-access.mjs';
import { qualifyInvitations } from './invitations.integration.mjs';
import { qualifyPlatformAccess } from './platform-access.integration.mjs';
import { qualifyDirectGrants } from './direct-grants.integration.mjs';
import { qualifyAccessTiming } from './access-timing.integration.mjs';

const qualification = JSON.parse(
  await readFile(new URL('./qualification.json', import.meta.url), 'utf8'),
);
const name = `cc7-${randomUUID()}`;
const directory = await mkdtemp(join(tmpdir(), 'cc7-'));
const password = randomUUID();
const databaseSettings = {
  application: {
    database: 'cc-app',
    role: 'cc-app',
    password,
    migrationRole: 'cc-migrator',
    migrationPassword: password,
  },
  kestra: { database: 'cc-kestra', role: 'cc-kestra', password },
};
const clients = new Set();
const card = process.env.HERMES_KANBAN_TASK ?? 'cc-card-unset';
const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
let port;
async function connect(user = 'postgres', database = 'postgres') {
  const client = new pg.Client({
    host: '127.0.0.1',
    port,
    user,
    database,
    password,
    connectionTimeoutMillis: 2000,
  });
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  }
  clients.add(client);
  return client;
}
async function close(client) {
  clients.delete(client);
  await client.end();
}
async function ready() {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      return await connect();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  console.error(docker('logs', name));
  throw new Error('Synthetic PostgreSQL did not start.');
}
const results = [];
try {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
      '-keyout',
      join(directory, 'server.key'),
      '-out',
      join(directory, 'server.crt'),
    ],
    { stdio: 'ignore' },
  );
  await writeFile(
    join(directory, 'postgres.env'),
    `POSTGRES_PASSWORD=${password}\n`,
    { mode: 0o600, flag: 'wx' },
  );
  docker('volume', 'create', '--label', `cc.card=${card}`, name);
  docker(
    'run',
    '-d',
    '--name',
    name,
    '--label',
    'campus-commander.test=CC-7',
    '--label',
    `cc.card=${card}`,
    '--env-file',
    join(directory, 'postgres.env'),
    '-e',
    'POSTGRES_INITDB_ARGS=--encoding=UTF8',
    '-p',
    '127.0.0.1::5432',
    '-v',
    `${name}:/var/lib/postgresql`,
    '-v',
    `${directory}:/tls:ro`,
    '--entrypoint',
    '/bin/sh',
    qualification.image,
    '-c',
    'cp /tls/server.* /tmp/; chown postgres:postgres /tmp/server.*; chmod 600 /tmp/server.key; exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/server.crt -c ssl_key_file=/tmp/server.key',
  );
  port = Number(docker('port', name, '5432/tcp').split(':').at(-1));
  let admin = await ready();
  const cliConfig = JSON.parse(
    await readFile(
      new URL('../examples/all-docker.json', import.meta.url),
      'utf8',
    ),
  );
  for (const [key, label] of [
    ['applicationDatabase', 'app'],
    ['kestraDatabase', 'kestra'],
  ]) {
    Object.assign(cliConfig.services[key], {
      database: `cli-${label}`,
      role: `cli-${label}`,
      endpoint: {
        url: 'postgresql://127.0.0.1:5432',
        tls: { mode: 'disabled' },
      },
    });
  }
  const operator = {
    adminDatabase: 'postgres',
    adminRole: 'postgres',
    adminPasswordSecretRef: {
      provider: 'file',
      path: '/run/secrets/cli-admin',
    },
    migrationRole: 'cli-migrator',
    migrationPasswordSecretRef: {
      provider: 'file',
      path: '/run/secrets/cli-migrator',
    },
  };
  await writeFile(join(directory, 'cli-admin'), `${password}\n`, {
    mode: 0o600,
  });
  await writeFile(join(directory, 'cli-migrator'), `${password}\r\n`, {
    mode: 0o600,
  });
  await writeFile(
    join(directory, 'campus-database-password'),
    ` ${password} \r\n`,
    { mode: 0o600 },
  );
  await writeFile(
    join(directory, 'kestra-database-password'),
    `${password}\n`,
    { mode: 0o600 },
  );
  await writeFile(
    join(directory, 'cli-profile.json'),
    JSON.stringify(cliConfig),
  );
  await writeFile(
    join(directory, 'cli-operator.json'),
    JSON.stringify(operator),
  );
  const nodeImage = (
    await readFile(new URL('../images/api.Dockerfile', import.meta.url), 'utf8')
  ).match(/^FROM (\S+)/m)[1];
  const runCli = (command) =>
    docker(
      'run',
      '--rm',
      '--label',
      `cc.card=${card}`,
      '--network',
      `container:${name}`,
      '--user',
      `${process.getuid()}:${process.getgid()}`,
      '-v',
      `${fileURLToPath(new URL('../../', import.meta.url))}:/workspace:ro`,
      '-v',
      `${directory}:/run/secrets:ro`,
      '-w',
      '/workspace',
      nodeImage,
      'node',
      'deployment/postgres/cli.mjs',
      command,
      '/run/secrets/cli-profile.json',
      '/run/secrets/cli-operator.json',
    );
  runCli('provision');
  runCli('migrate');
  const runtimeService = structuredClone(
    cliConfig.services.applicationDatabase,
  );
  runtimeService.endpoint.url = `postgresql://127.0.0.1:${port}`;
  const resolveCli = (ref) =>
    readFile(join(directory, ref.path.split('/').at(-1)));
  const cliRuntime = await connectDatabase(runtimeService, resolveCli);
  clients.add(cliRuntime);
  assert.equal(await checkReadiness(cliRuntime), true);
  await writeFile(
    join(directory, 'campus-database-password'),
    'redacted-fixture-marker\n\n',
    { mode: 0o600 },
  );
  assert.throws(
    () => runCli('provision'),
    (error) => {
      assert.ok(!String(error.stderr).includes('redacted-fixture-marker'));
      assert.match(String(error.stderr), /PostgreSQL command failed/);
      return true;
    },
  );
  await assert.rejects(connectDatabase(runtimeService, resolveCli), (error) => {
    assert.equal(
      error.message,
      'Invalid PostgreSQL secret. Use one non-empty UTF-8 line.',
    );
    return true;
  });
  results.push(
    'actual CLI provisioning and migration accept LF/CRLF secrets; runtime preserves spaces and connects; multiline secrets fail redacted: pass',
  );
  await provision(admin, databaseSettings);
  await provision(admin, databaseSettings);
  const scopedSettings = {
    application: {
      ...databaseSettings.application,
      database: 'scoped-app',
      role: 'scoped-app',
      migrationRole: 'scoped-migrator',
    },
    kestra: {
      ...databaseSettings.kestra,
      database: 'scoped-kestra',
      role: 'scoped-kestra',
    },
  };
  await provision(admin, { ...scopedSettings, only: 'application' });
  assert.equal(
    (
      await admin.query(
        "SELECT 1 FROM pg_database WHERE datname='scoped-kestra'",
      )
    ).rowCount,
    0,
  );
  assert.equal(
    (await admin.query("SELECT 1 FROM pg_roles WHERE rolname='scoped-kestra'"))
      .rowCount,
    0,
  );
  await provision(admin, { ...scopedSettings, only: 'kestra' });
  assert.equal(
    (
      await admin.query(
        "SELECT 1 FROM pg_database WHERE datname='scoped-kestra'",
      )
    ).rowCount,
    1,
  );
  results.push(
    'per-server provisioning creates only the selected database and roles: pass',
  );
  await admin.query(
    `CREATE DATABASE "cc-latin1" OWNER "cc-migrator" ENCODING 'LATIN1' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`,
  );
  const latin = await connect('cc-migrator', 'cc-latin1');
  await assert.rejects(verifyConnection(latin));
  await assert.rejects(
    provision(admin, {
      ...databaseSettings,
      application: { ...databaseSettings.application, database: 'cc-latin1' },
    }),
  );
  await close(latin);
  results.push('fresh and repeated provisioning: pass');
  results.push('non-UTF8 startup and existing database rejected: pass');
  const runtime = await connect('cc-app', 'cc-app');
  assert.equal(await checkReadiness(runtime), false);
  const migrators = await Promise.all(
    Array.from({ length: 8 }, () => connect('cc-migrator', 'cc-app')),
  );
  const migrations = await loadMigrations();
  await migrate(migrators[0], {
    runtimeRole: 'cc-app',
    migrations: migrations.slice(0, 2),
  });
  const issuer = 'https://phase3-identity.example.test';
  const { principalId } = await changeApplicationAccess(
    migrators[0],
    {
      action: 'initialize',
      issuer,
      subject: 'existing-phase2-owner',
      displayName: 'Existing owner',
    },
    issuer,
  );
  const beforeUpgrade = (
    await runtime.query('SELECT * FROM cc.application_principals WHERE id=$1', [
      principalId,
    ])
  ).rows[0];
  await Promise.all(
    migrators.map((client) => migrate(client, { runtimeRole: 'cc-app' })),
  );
  const ledger = await runtime.query(
    'SELECT id,checksum FROM cc.schema_migrations ORDER BY id',
  );
  // The three 017 files run in family order, which is not their text order.
  const migrationOrder = (left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  assert.deepEqual(
    [...ledger.rows].sort(migrationOrder),
    migrations
      .map(({ id, checksum }) => ({ id, checksum }))
      .sort(migrationOrder),
  );
  assert.equal(await checkReadiness(runtime), true);
  results.push('eight concurrent migrations apply each migration once: pass');
  assert.deepEqual(
    (
      await runtime.query(
        'SELECT * FROM cc.application_principals WHERE id=$1',
        [principalId],
      )
    ).rows[0],
    { ...beforeUpgrade, scope_revision: 1 },
  );
  assert.equal(
    (await runtime.query('SELECT * FROM cc.application_grants')).rowCount,
    0,
  );
  for (const sql of [
    'DELETE FROM cc.application_grants',
    "UPDATE cc.application_actions SET scope_kinds=ARRAY['platform']",
    "UPDATE cc.security_events SET detail='changed'",
    'DELETE FROM cc.security_events',
  ])
    await assert.rejects(runtime.query(sql), /permission denied/);
  const confirmation = {
    action: 'confirm-platform-administrator',
    principalId,
    expectedVersion: 1,
    confirmation: 'grant-platform-administrator',
  };
  await assert.rejects(
    changeApplicationAccess(migrators[0], confirmation, issuer, 2),
    /Phase 3/,
  );
  await assert.rejects(
    changeApplicationAccess(
      migrators[0],
      { ...confirmation, confirmation: 'yes' },
      issuer,
      3,
    ),
  );
  await assert.rejects(
    changeApplicationAccess(runtime, confirmation, issuer, 3),
    /permission denied/,
  );
  await migrators[0].query(
    "ALTER TABLE cc.security_events ADD CONSTRAINT reject_confirmation CHECK(event <> 'platform-administrator-confirmed')",
  );
  await assert.rejects(
    changeApplicationAccess(migrators[0], confirmation, issuer, 3),
    /reject_confirmation/,
  );
  assert.equal(
    (await runtime.query('SELECT * FROM cc.application_grants')).rowCount,
    0,
  );
  assert.deepEqual(
    (
      await runtime.query(
        'SELECT * FROM cc.application_principals WHERE id=$1',
        [principalId],
      )
    ).rows[0],
    { ...beforeUpgrade, scope_revision: 1 },
  );
  await migrators[0].query(
    'ALTER TABLE cc.security_events DROP CONSTRAINT reject_confirmation',
  );
  await changeApplicationAccess(migrators[0], confirmation, issuer, 3);
  const grants = (
    await runtime.query(
      'SELECT action,scope FROM cc.application_grants WHERE principal_id=$1',
      [principalId],
    )
  ).rows;
  assert.equal(
    grants.length,
    (
      await runtime.query(
        'SELECT count(*)::integer AS n FROM cc.application_actions',
      )
    ).rows[0].n,
  );
  assert.ok(grants.every(({ scope }) => scope.kind === 'platform'));
  assert.deepEqual(
    (
      await runtime.query(
        "SELECT action,scope_kinds FROM cc.application_actions WHERE action IN ('devices:wipe','devices:deprovision') ORDER BY action",
      )
    ).rows,
    [
      {
        action: 'devices:deprovision',
        scope_kinds: ['platform'],
      },
      { action: 'devices:wipe', scope_kinds: ['platform'] },
    ],
  );
  for (const action of [
    'devices:wipe',
    'devices:deprovision',
    'users:reset-password',
    'users:export',
  ])
    assert.ok(
      grants.some(
        (grant) => grant.action === action && grant.scope.kind === 'platform',
      ),
      `A fresh install grants ${action} to the platform administrator.`,
    );
  const afterConfirmation = (
    await runtime.query('SELECT * FROM cc.application_principals WHERE id=$1', [
      principalId,
    ])
  ).rows[0];
  assert.deepEqual(afterConfirmation, {
    ...beforeUpgrade,
    permission_version: 2,
    scope_revision: 1,
  });
  await assert.rejects(
    changeApplicationAccess(migrators[0], confirmation, issuer, 3),
    /permission version changed/,
  );
  assert.equal(
    (
      await runtime.query(
        "SELECT * FROM cc.security_events WHERE event='platform-administrator-confirmed'",
      )
    ).rowCount,
    1,
  );
  for (const [action, scope] of [
    ['connection:manage', { kind: 'district', customerId: 'Ctest' }],
    ['customer:read', { kind: 'district' }],
    [
      'schools:read',
      { kind: 'school', customerId: 'Ctest', schoolId: 'missing' },
    ],
    ['customer:read', { kind: 'platform', customerId: 'Ctest' }],
    ['unrecognized:action', { kind: 'platform' }],
  ])
    await assert.rejects(
      migrators[0].query(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [principalId, action, scope],
      ),
    );
  results.push(
    'Phase 2 identity, preferences, and permissions preserved without implicit grants: pass',
  );
  results.push(
    'explicit Phase 3 operator confirmation, stale-version denial, and audit rollback: pass',
  );
  results.push(
    'runtime grant writes and audit rewriting denied; malformed and unsupported scopes rejected: pass',
  );
  results.push(
    ...(await qualifyInvitations({
      runtime,
      migrator: migrators[0],
      connect,
      principalId,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyPlatformAccess({
      runtime,
      migrator: migrators[0],
      connect,
      principalId,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyAccessRevocation({
      runtime,
      migrator: migrators[0],
      connect,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyGoogleConnection({
      runtime,
      migrator: migrators[0],
      connect,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyCustomerSettings({
      runtime,
      migrator: migrators[0],
      connect,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyGoogleHealth({
      runtime,
      migrator: migrators[0],
      connect,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyGoogleLifecycle({
      runtime,
      migrator: migrators[0],
      connect,
      issuer,
    })),
  );
  results.push(
    ...(await qualifySchoolReferences({
      runtime,
      migrator: migrators[0],
      connect,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyDeviceInventory({
      runtime,
      migrator: migrators[0],
      issuer,
    })),
  );
  results.push(
    ...(await qualifyFleetStatus({
      runtime,
      migrator: migrators[0],
      issuer,
    })),
  );
  results.push(
    ...(await qualifyUserInventory({
      runtime,
      migrator: migrators[0],
      issuer,
      connect,
      close,
      password,
    })),
  );
  results.push(
    ...(await qualifyUserApi({
      runtime,
      migrator: migrators[0],
      issuer,
      connect,
      close,
      password,
    })),
  );
  results.push(
    ...(await qualifyUserApiHttp({
      runtime,
      migrator: migrators[0],
      issuer,
      connect,
      close,
    })),
  );
  results.push(
    ...(await qualifyUserAttributeCategories({
      migrator: migrators[0],
      issuer,
    })),
  );
  results.push(
    ...(await qualifyUserCategoryPlanHttp({
      runtime,
      migrator: migrators[0],
      issuer,
    })),
  );
  results.push(
    ...(await qualifyUserCategoryJobs({
      runtime,
      migrator: migrators[0],
      issuer,
    })),
  );
  results.push(
    ...(await qualifyUserAttributeValues({
      runtime,
      migrator: migrators[0],
      issuer,
    })),
  );
  results.push(
    ...(await qualifyUserAttributePreviewRoutes({
      runtime,
      migrator: migrators[0],
      issuer,
    })),
  );
  results.push(
    ...(await qualifyUserWriteJobs({
      runtime,
      migrator: migrators[0],
      second: migrators[1],
      issuer,
    })),
  );
  // Users S4-B2: the account action job schema, cache function, and confirmation pair
  // (design sections 1, 2, 8, 9, 10, and 11).
  results.push(
    ...(await qualifyUserAccountJobs({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
      password,
    })),
  );
  // Users S4-R1: the single-user password reset (design sections 1, 3.3, 3.5, 4, 5, 6, 10, and 13).
  results.push(
    ...(await qualifyUserPasswordReset({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
    })),
  );
  // Users S4-R2: the reset routes, from the edge to the functions of 087 and 089.
  results.push(
    ...(await qualifyUserPasswordResetRoutes({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
    })),
  );
  // Users S5-B5: the two user export routes, from the edge to the functions of 083, 084, 091, and 093.
  results.push(
    ...(await qualifyUserExportRoutes({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
    })),
  );
  // Users S5-B6: the change rows and the validation page of a user import, from the edge to the
  // database. E reads the change job over the units of the running rows alone.
  results.push(
    ...(await qualifyUserImportRowsRoutes({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
    })),
  );
  // The requester cancels an own job, and uses Reconcile on it without a job permission (G17).
  results.push(
    ...(await qualifyOwnJobRoutes({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyDeviceWriteJobs({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
      password,
    })),
  );
  results.push(
    ...(await qualifyDeviceWriteAccess({
      runtime,
      migrator: migrators[0],
      connect,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyDeviceUpdates({
      runtime,
      migrator: migrators[0],
      connect,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyDeviceActions({
      runtime,
      migrator: migrators[0],
      connect,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyDeviceStatusJobs({
      runtime,
      migrator: migrators[0],
    })),
  );
  results.push(
    ...(await qualifyEntityEntries({
      runtime,
      migrator: migrators[0],
      issuer,
    })),
  );
  results.push(
    ...(await qualifyJobsApi({
      runtime,
      migrator: migrators[0],
      issuer,
    })),
  );
  results.push(
    ...(await qualifyJobService({
      runtime,
      migrator: migrators[0],
      issuer,
    })),
  );
  results.push(
    ...(await qualifyJobEndCheck({
      runtime,
      migrator: migrators[0],
      connect,
      close,
    })),
  );
  results.push(
    ...(await qualifyExportJobs({
      runtime,
      migrator: migrators[0],
      issuer,
      connect,
    })),
  );
  // Users S5-B2: User Export, the user file job types, the user export, and the one file rule.
  results.push(
    ...(await qualifyUserExportJobs({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyJobSettings({
      runtime,
      migrator: migrators[0],
      connect,
      issuer,
      password,
    })),
  );
  results.push(
    ...(await qualifyJobDetail({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      password,
    })),
  );
  // The item load of the new execution model (slice 10b). It runs after the pipeline detail suite
  // and uses its own jobs and files.
  results.push(
    ...(await qualifyJobExecutionDetail({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyJobRouteSwitch({
      runtime,
      migrator: migrators[0],
      connect,
      close,
    })),
  );
  results.push(
    ...(await qualifyDeviceWriteSwitch({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      password,
    })),
  );
  results.push(
    ...(await qualifyDeviceWriteConfirm({
      runtime,
      migrator: migrators[0],
      connect,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyDevicePreviewConfirm({
      runtime,
      migrator: migrators[0],
      connect,
      close,
    })),
  );
  results.push(
    ...(await qualifyAccessScope({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
      password,
    })),
  );
  results.push(
    ...(await qualifyEntityReadScope({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
      password,
    })),
  );
  results.push(
    ...(await qualifyReadScopeSwitch({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
      password,
    })),
  );
  results.push(
    ...(await qualifyExportScope({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
      password,
    })),
  );
  results.push(
    ...(await qualifyStreamScope({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
      password,
    })),
  );
  results.push(
    ...(await qualifySessionContinuation({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
      password,
    })),
  );
  results.push(
    ...(await qualifyAccessSaves({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
      password,
    })),
  );
  results.push(
    ...(await qualifyAccessRoutes({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
      password,
    })),
  );
  results.push(
    ...(await qualifyDirectGrants({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
      password,
    })),
  );
  // The write timing of S1 design section 5 runs after the access suites: it publishes a
  // 10,000-unit tree and restores the earlier tree before the later checks.
  results.push(
    ...(await qualifyAccessTiming({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
      password,
    })),
  );
  // The job execution schema of design section 4 and 14 slice 3: the new tables, their triggers,
  // and the seven state functions.
  results.push(
    ...(await qualifyJobExecutions({
      runtime,
      migrator: migrators[0],
      connect,
      close,
    })),
  );
  // OU access S2-B1: the per-item scope screen of the S2 and S3 design section 3.6.
  results.push(
    ...(await qualifyBatchScopeScreen({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      password,
    })),
  );
  // OU access S3-B2: the paths each job records and the rename rewrite (design sections 3.6,
  // 3.8, and 3.14).
  results.push(
    ...(await qualifyJobPaths({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      password,
    })),
  );
  // OU access S2-B5: the write gate, the write access reads, and the run admission without its
  // path fence (design sections 3.2, 3.7, 3.12 step 1, and 3.15 row 3.2).
  results.push(
    ...(await qualifyWriteScope({
      runtime,
      migrator: migrators[0],
      second: migrators[1],
      issuer,
    })),
  );
  // OU access S3-B6: asset actions lose the district grant kind (design section 3.12 step 4).
  results.push(
    ...(await qualifyAssetScopeKinds({
      runtime,
      migrator: migrators[0],
      issuer,
      password,
    })),
  );
  // Users S4-B1: User Password Reset and the protected-account facts (design sections 5 and 6).
  results.push(
    ...(await qualifyUserProtection({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
      password,
    })),
  );
  // OU access S3-B3: the job visibility rule, the schedule managers, the cancel rule, and the
  // paths of the 13 SQL callers (design sections 3.7 to 3.10, 3.12 step 2, 3.14, and 3.15).
  results.push(
    ...(await qualifyJobVisibility({
      runtime,
      migrator: migrators[0],
      second: migrators[1],
      issuer,
    })),
  );
  // The device write family of design sections 6.2, 6.5, 7.1, and 7.2: the start row of the status
  // type, the per-round connection read, the EntityCache apply, and the confirmation link (slice 6a).
  results.push(
    ...(await qualifyDeviceJobSteps({
      runtime,
      migrator: migrators[0],
    })),
  );
  // The sync-by-ID functions of design slice 7a: the two type rows, the scope filter, the job
  // credential, and the running-state read.
  results.push(
    ...(await qualifyJobSyncById({
      runtime,
      migrator: migrators[0],
      second: migrators[1],
      issuer,
    })),
  );
  // The full sync functions of design slice 7b: the two type rows, the start admission, the
  // cached ID page, the cache state row, and the two projections.
  results.push(
    ...(await qualifyFullSyncJobs({
      runtime,
      migrator: migrators[0],
      second: migrators[1],
      issuer,
    })),
  );
  // The OrgUnit sync functions of design slice 7c1: the `orgUnitSync` row, the multi-action
  // admission column, and the apply function.
  results.push(
    ...(await qualifyDirectorySyncJobs({
      runtime,
      migrator: migrators[0],
      issuer,
    })),
  );
  // The completion reason of a real sync run through both entity feeds (review round 2, R7).
  results.push(
    ...(await qualifyJobSyncStream({
      runtime,
      migrator: migrators[0],
      issuer,
    })),
  );
  // The schedule writers, the next-run inputs, and the customer time zone setting of slice 11a.
  results.push(
    ...(await qualifyJobSchedules({
      runtime,
      migrator: migrators[0],
      second: migrators[1],
      issuer,
    })),
  );
  // The import validation family of slice 9b and the two owner-approved frame rules of 2026-12-14.
  results.push(
    ...(await qualifyImportValidationJobs({
      runtime,
      migrator: migrators[0],
      issuer,
      connect,
    })),
  );
  // The import apply family of slice 9c: the kind row, the plan lock and write, and the cascade.
  results.push(
    ...(await qualifyImportApplyJobs({
      runtime,
      migrator: migrators[0],
      second: migrators[1],
      issuer,
      connect,
      close,
      password,
    })),
  );
  // Users S5-B4: the validation and the change of a user import on the same plan functions.
  results.push(
    ...(await qualifyUserImportValidationJobs({
      migrator: migrators[0],
      runtime,
      connect,
      close,
      issuer,
    })),
  );
  results.push(
    ...(await qualifyUserImportApplyJobs({
      migrator: migrators[0],
      connect,
      close,
      issuer,
    })),
  );
  // Users S5-B7: the import routes without Execute, over the edge and PostgreSQL.
  results.push(
    ...(await qualifyUserImportRoutes({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      issuer,
    })),
  );
  // Slice 7z2: the old sync objects are gone, and the replaced functions answer from the full
  // sync job model.
  results.push(
    ...(await qualifySyncCleanup({
      runtime,
      migrator: migrators[0],
      connect,
      close,
      password,
    })),
  );
  // Slice 9d: the old file-job tables and functions are gone, and the export credential stays.
  results.push(
    ...(await qualifyFileJobCleanup({
      runtime,
      migrator: migrators[0],
      connect,
      close,
    })),
  );
  // Slice 5 removal A: the old batch pipeline tables and functions are gone.
  results.push(
    ...(await qualifyBatchPipelineCleanup({
      runtime,
      migrator: migrators[0],
      connect,
      close,
    })),
  );
  // Slice 5 removal B: the stored device previews, the old device write job table, and the write
  // overlays are gone, and the kept preview functions keep their grants.
  results.push(
    ...(await qualifyDevicePreviewCleanup({
      runtime,
      migrator: migrators[0],
      connect,
      close,
    })),
  );
  results.push(
    ...(await qualifyUserWriteCleanup({
      runtime,
      migrator: migrators[0],
      connect,
      close,
    })),
  );
  // The production schedule adapter, its statement deadlines, and the locked delete identity.
  results.push(
    ...(await qualifyJobScheduleFlows({
      migrator: migrators[0],
      issuer,
      password,
    })),
  );
  // The held row read of slice 10c: terminal statuses, the release-step batches, the customer
  // fence, and the function grants.
  results.push(
    ...(await qualifyEntityHeld({
      runtime,
      migrator: migrators[0],
      connect,
      close,
    })),
  );
  // Audit card 4: the entity-to-job index table, its append-only guard, and its definer writer.
  results.push(
    ...(await qualifyEntityJobIndex({
      runtime,
      migrator: migrators[0],
      connect,
      close,
    })),
  );
  // Audit card 10: the Audit records read function.
  results.push(
    ...(await qualifyAuditRecordsRead({
      runtime,
      migrator: migrators[0],
      connect,
      close,
    })),
  );
  // Audit card 12: the change report job types, the RPT prefix, and their two gated reads.
  results.push(
    ...(await qualifyChangeReportJobs({
      runtime,
      migrator: migrators[0],
    })),
  );
  const broken = [
    ...migrations,
    {
      id: '003-broken',
      checksum: 'synthetic',
      sql: 'CREATE TABLE cc.rollback_probe(id int); SELECT 1/0;',
    },
  ];
  await assert.rejects(
    migrate(migrators[0], { runtimeRole: 'cc-app', migrations: broken }),
  );
  assert.equal(await checkReadiness(runtime, broken), false);
  assert.equal(
    (
      await migrators[0].query(
        "SELECT to_regclass('cc.rollback_probe') AS table_name",
      )
    ).rows[0].table_name,
    null,
  );
  await assert.rejects(
    migrate(migrators[0], {
      runtimeRole: 'cc-app',
      migrations: [{ ...migrations[0], checksum: 'altered' }],
    }),
  );
  results.push(
    'failed migration rolls back and blocks release readiness; changed checksum rejected: pass',
  );
  await assert.rejects(runtime.query('CREATE TABLE public.forbidden(id int)'));
  await assert.rejects(runtime.query('DELETE FROM cc.schema_migrations'));
  await assert.rejects(runtime.query('CREATE DATABASE forbidden'));
  await assert.rejects(connect('cc-app', 'cc-kestra'));
  await assert.rejects(connect('cc-kestra', 'cc-app'));
  await assert.rejects(connect('cc-migrator', 'cc-kestra'));
  const kestra = await connect('cc-kestra', 'cc-kestra');
  await verifyConnection(kestra);
  await kestra.query(
    'CREATE TABLE public.kestra_synthetic(id int PRIMARY KEY); INSERT INTO public.kestra_synthetic VALUES (1)',
  );
  await runtime.query(
    `INSERT INTO cc.artifacts(id,backend,locator,schema_version,attempt_id) VALUES ('fixture','local','synthetic/École-学校',1,'attempt-1')`,
  );
  results.push(
    'application DML only; cross-database access denied; Kestra owns its migrations: pass',
  );
  const credential = generateBootstrapCredential();
  assert.deepEqual(await initializeBootstrap(runtime, credential), {
    generation: '1',
    created: true,
  });
  const originalExpiry = (
    await runtime.query('SELECT expires_at FROM cc.bootstrap_access')
  ).rows[0].expires_at.toISOString();
  assert.deepEqual(await initializeBootstrap(runtime, credential), {
    generation: '1',
    created: false,
  });
  assert.equal(
    (
      await runtime.query('SELECT expires_at FROM cc.bootstrap_access')
    ).rows[0].expires_at.toISOString(),
    originalExpiry,
  );
  assert.equal(await verifyBootstrap(runtime, credential), true);
  await assert.rejects(
    runtime.query('DELETE FROM cc.bootstrap_access WHERE id=1'),
    (error) =>
      error.code === '42501' && /permission denied/.test(error.message),
  );
  await runtime.query(
    `INSERT INTO cc.artifacts(id,backend,locator,schema_version,attempt_id) VALUES ('runtime-delete','local','synthetic/runtime-delete',1,'attempt-runtime-delete')`,
  );
  assert.equal(
    (await runtime.query("DELETE FROM cc.artifacts WHERE id='runtime-delete'"))
      .rowCount,
    1,
  );
  results.push(
    'runtime role cannot delete a bootstrap access row and keeps artifact delete: pass',
  );
  assert.equal(
    await verifyBootstrap(runtime, generateBootstrapCredential()),
    false,
  );
  await runtime.query(
    "UPDATE cc.bootstrap_access SET expires_at = now() - interval '1 second'",
  );
  assert.equal(await verifyBootstrap(runtime, credential), false);
  const replacement = generateBootstrapCredential();
  assert.deepEqual(await replaceBootstrap(runtime, replacement, '1'), {
    generation: '2',
  });
  await assert.rejects(
    replaceBootstrap(runtime, generateBootstrapCredential(), '1'),
  );
  assert.equal(await verifyBootstrap(runtime, credential), false);
  assert.equal(await verifyBootstrap(runtime, replacement), true);
  assert.equal(await revokeBootstrap(runtime, '2'), true);
  assert.equal(await verifyBootstrap(runtime, replacement), false);
  results.push(
    'bootstrap resume preserves expiry; expiry, replacement CAS, old credential denial, and revocation: pass',
  );
  results.push(
    ...(await qualifyRestoredAccess({
      runtime,
      migrator: migrators[0],
      principalId,
    })),
  );
  const ca = await readFile(join(directory, 'server.crt'), 'utf8');
  const external = {
    placement: { kind: 'external' },
    database: 'cc-app',
    role: 'cc-app',
    passwordSecretRef: { key: 'password' },
    endpoint: {
      url: `postgresql://localhost:${port}`,
      tls: { mode: 'private-ca', caSecretRef: { key: 'ca' } },
    },
  };
  const resolve = async (ref) => (ref.key === 'ca' ? ca : password);
  const tlsClient = await connectDatabase(external, resolve);
  clients.add(tlsClient);
  assert.equal(
    (
      await tlsClient.query(
        'SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()',
      )
    ).rows[0].ssl,
    true,
  );
  await assert.rejects(
    connectDatabase(
      {
        ...external,
        endpoint: {
          ...external.endpoint,
          url: `postgresql://127.0.0.1:${port}`,
        },
      },
      resolve,
    ),
  );
  await assert.rejects(
    connectDatabase(
      {
        ...external,
        endpoint: { ...external.endpoint, tls: { mode: 'system-ca' } },
      },
      resolve,
    ),
  );
  await assert.rejects(verifyConnection(admin));
  results.push(
    'external adapter verifies CA and hostname; rejects wrong hostname, untrusted CA, and runtime superuser: pass',
  );
  await Promise.all([...clients].map(close));
  docker('restart', name);
  port = Number(docker('port', name, '5432/tcp').split(':').at(-1));
  admin = await ready();
  const restarted = await connect('cc-app', 'cc-app');
  assert.equal(
    (
      await restarted.query('SELECT locator FROM cc.artifacts WHERE id=$1', [
        'fixture',
      ])
    ).rows[0].locator,
    'synthetic/École-学校',
  );
  assert.equal(await checkReadiness(restarted), true);
  const restartedKestra = await connect('cc-kestra', 'cc-kestra');
  assert.equal(
    (
      await restartedKestra.query(
        'SELECT count(*)::int AS count FROM public.kestra_synthetic',
      )
    ).rows[0].count,
    1,
  );
  results.push(
    'application and Kestra fixtures survive PostgreSQL restart: pass',
  );
  console.log(
    JSON.stringify(
      {
        qualification,
        results,
        externalDistrictHost: 'not-run: no district endpoint supplied',
      },
      null,
      2,
    ),
  );
} finally {
  await Promise.allSettled([...clients].map(close));
  try {
    docker('rm', '-f', name);
  } catch {
    /* The container was not created. */
  }
  try {
    docker('volume', 'rm', name);
  } catch {
    /* The volume was not created. */
  }
  await rm(directory, { recursive: true, force: true });
}
