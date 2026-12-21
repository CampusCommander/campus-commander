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
assert.equal(summary.devices, 7000, 'device rows');
assert.equal(summary.users, 30000, 'user rows');
assert.equal(summary.jobOwners, 20, 'job owner principals');
assert.equal(summary.auditors, 1, 'auditor principal');
assert.equal(summary.deviceHistoryDeviceJobs, 500, 'device history jobs');
assert.equal(summary.userHistoryUserJobs, 500, 'user history jobs');
assert.equal(summary.entityIdCaseDeviceJobs, 2800, 'Entity ID case jobs');

await client.end();
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
