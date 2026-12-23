// Apply seed.sql as the migration role and verify the two-year HIGH-estimate counts.
//
// Connection: AUDIT_PERF_MIGRATOR_URL (for example
// postgresql://cc-migrator@127.0.0.1:5432/cc-app) with PGPASSWORD in the environment.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const connectionString = process.env.AUDIT_PERF_MIGRATOR_URL;
assert.ok(
  connectionString,
  'Set AUDIT_PERF_MIGRATOR_URL to the migration role connection.',
);
const SCOPED_PATHS = [
  '/Schools/School-1',
  '/Schools/School-1/Students',
  '/Schools/School-1/Staff',
  '/Schools/School-7',
  '/Schools/School-7/Students',
  '/Schools/School-7/Staff',
];

const client = new pg.Client({
  connectionString,
  application_name: 'audit-perf-seed',
});
await client.connect();
const count = async (text, values = []) =>
  Number((await client.query(text, values)).rows[0].count);
const before = {
  principals: await count('SELECT count(*) FROM cc.application_principals'),
  events: await count('SELECT count(*) FROM cc.security_events'),
};
const sql = await readFile(new URL('./seed.sql', import.meta.url), 'utf8');
const started = performance.now();
await client.query(sql);
const seedSeconds = (performance.now() - started) / 1000;

const summary = {
  seedSeconds: Number(seedSeconds.toFixed(2)),
  entityJobIndex: await count('SELECT count(*) FROM cc.entity_job_index'),
  entityJobIndexByType: Object.fromEntries(
    (
      await client.query(
        'SELECT entity_type, count(*)::int AS count FROM cc.entity_job_index GROUP BY 1 ORDER BY 1',
      )
    ).rows.map((row) => [row.entity_type, row.count]),
  ),
  entityJobIndexByOutcome: Object.fromEntries(
    (
      await client.query(
        'SELECT outcome, count(*)::int AS count FROM cc.entity_job_index GROUP BY 1 ORDER BY 1',
      )
    ).rows.map((row) => [row.outcome, row.count]),
  ),
  securityEvents: await count('SELECT count(*) FROM cc.security_events'),
  securityEventsPreexisting: before.events,
  jobs: await count('SELECT count(*) FROM cc.jobs'),
  jobExecutions: await count('SELECT count(*) FROM cc.job_executions'),
  jobSchedules: await count('SELECT count(*) FROM cc.job_schedules'),
  jobsByType: Object.fromEntries(
    (
      await client.query(
        'SELECT type, count(*)::int AS count FROM cc.jobs GROUP BY 1 ORDER BY 1',
      )
    ).rows.map((row) => [row.type, row.count]),
  ),
  devices: await count('SELECT count(*) FROM cc.devices'),
  users: await count('SELECT count(*) FROM cc.users'),
  jobOwners: await count(
    "SELECT count(*) FROM cc.application_principals WHERE issuer='https://perf.example.org' AND subject LIKE 'owner-%'",
  ),
  auditors: await count(
    "SELECT count(*) FROM cc.application_principals WHERE issuer='https://perf.example.org' AND subject='auditor'",
  ),
  deviceHistoryDeviceJobs: await count(
    "SELECT count(*) FROM cc.entity_job_index WHERE entity_type='device' AND entity_id='DEV-000001' AND item_key='DEV-000001'",
  ),
  userHistoryUserJobs: await count(
    "SELECT count(*) FROM cc.entity_job_index WHERE entity_type='user' AND entity_id='USER-000001' AND item_key='USER-000001'",
  ),
  entityIdCaseDeviceJobs: await count(
    "SELECT count(*) FROM cc.entity_job_index WHERE entity_type='device' AND entity_id='DEV-000002' AND item_key='DEV-000002'",
  ),
  orgUnits: await count('SELECT count(*) FROM cc.org_units'),
  orgUnitHierarchy: await count('SELECT count(*) FROM cc.org_unit_hierarchy'),
  scopedPeople: Object.fromEntries(
    (
      await client.query(
        `SELECT p.subject,
          cc.asset_coverage(p.id,p.permission_version,'jobs:read') AS coverage,
          cc.asset_covers_domain(p.id,p.permission_version,'jobs:read') AS covers_domain
        FROM cc.application_principals p
        WHERE p.issuer='https://perf.example.org' AND p.subject IN ('scoped','root','domain')
        ORDER BY p.subject`,
      )
    ).rows.map((row) => [
      row.subject,
      { coverage: row.coverage, coversDomain: row.covers_domain },
    ]),
  ),
  accessRoles: await count(
    'SELECT count(*) FROM cc.access_roles WHERE builtin IS NULL',
  ),
  orgUnitCollections: await count(
    'SELECT count(*) FROM cc.org_unit_collections',
  ),
  accessAssignments: await count('SELECT count(*) FROM cc.access_assignments'),
  accessScopePaths: await count('SELECT count(*) FROM cc.access_scope_paths'),
  jobsWithPaths: await count(
    'SELECT count(*) FROM cc.jobs WHERE target_org_unit_paths IS NOT NULL',
  ),
  jobsWithoutPaths: await count(
    'SELECT count(*) FROM cc.jobs WHERE target_org_unit_paths IS NULL',
  ),
  jobsInsideScoped: await count(
    'SELECT count(*) FROM cc.jobs WHERE target_org_unit_paths <@ $1::text[]',
    [SCOPED_PATHS],
  ),
  jobsPartlyInsideScoped: await count(
    `SELECT count(*) FROM cc.jobs
      WHERE target_org_unit_paths && $1::text[]
        AND NOT (target_org_unit_paths <@ $1::text[])`,
    [SCOPED_PATHS],
  ),
  jobsOutsideScoped: await count(
    'SELECT count(*) FROM cc.jobs WHERE NOT (target_org_unit_paths && $1::text[])',
    [SCOPED_PATHS],
  ),
  jobDetailItems: await count('SELECT count(*) FROM cc.job_detail_items'),
  jobDetailJobs: await count(
    'SELECT count(DISTINCT job_id) FROM cc.job_detail_items',
  ),
};
summary.securityEventsSeeded = summary.securityEvents - before.events;
summary.securityEventsPreexisting = before.events;

assert.equal(summary.entityJobIndex, 1040000, 'entity_job_index rows');
assert.equal(summary.entityJobIndexByType.device, 700000, 'device index rows');
assert.equal(summary.entityJobIndexByType.user, 320000, 'user index rows');
assert.equal(
  summary.entityJobIndexByType.userCategory,
  20000,
  'userCategory index rows',
);
assert.equal(summary.securityEventsSeeded, 150000, 'seeded security_events');
assert.equal(summary.jobs, 7840, 'job rows');
assert.equal(summary.jobExecutions, 7840, 'job_execution rows');
assert.equal(summary.jobSchedules, 200, 'job_schedule rows');
assert.equal(summary.devices, 7000, 'device rows');
assert.equal(summary.users, 30000, 'user rows');
assert.equal(summary.jobOwners, 20, 'job owner principals');
assert.equal(summary.auditors, 1, 'auditor principal');
assert.equal(summary.deviceHistoryDeviceJobs, 500, 'device history jobs');
assert.equal(summary.userHistoryUserJobs, 500, 'user history jobs');
assert.equal(summary.entityIdCaseDeviceJobs, 2800, 'Entity ID case jobs');
assert.equal(summary.orgUnits, 38, 'OrgUnit rows');
assert.equal(summary.orgUnitHierarchy, 1, 'OrgUnit hierarchy row');
assert.deepEqual(summary.scopedPeople, {
  domain: { coverage: 'all', coversDomain: true },
  root: { coverage: 'scoped', coversDomain: true },
  scoped: { coverage: 'scoped', coversDomain: false },
});
assert.equal(summary.accessRoles, 2, 'access roles');
assert.equal(summary.orgUnitCollections, 2, 'OrgUnit collections');
assert.equal(summary.accessAssignments, 3, 'access assignments');
assert.equal(summary.accessScopePaths, 186, 'access scope paths');
assert.equal(summary.jobsWithPaths, 7800, 'jobs with target paths');
assert.equal(summary.jobsWithoutPaths, 40, 'jobs without target paths');
assert.equal(
  summary.jobsInsideScoped,
  1086,
  'jobs fully inside the scoped collection',
);
assert.equal(
  summary.jobsPartlyInsideScoped,
  2990,
  'jobs partly inside the scoped collection',
);
assert.equal(
  summary.jobsOutsideScoped,
  3724,
  'jobs outside the scoped collection',
);
assert.equal(summary.jobDetailItems, 250, 'job detail items');
assert.equal(summary.jobDetailJobs, 1, 'jobs with detail items');

await client.end();
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
