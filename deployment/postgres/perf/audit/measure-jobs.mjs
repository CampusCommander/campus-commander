// Measure the Jobs reads of docs/research/ou-scoped-access-s2-s3-technical-design.md
// section 3.16 as the application role on the seeded audit volume.
//
// Connection: AUDIT_PERF_APP_URL (for example postgresql://cc-app@127.0.0.1:5432/cc-app)
// with PGPASSWORD in the environment. Optional: --out <path> writes the JSON result.
//
// Each read runs 3 warm-up calls, then 20 measured calls. p50 is the median of the 20
// samples, p95 is the nearest-rank 19th sample, and max is the largest sample. A read
// passes when p95 is under 1,000 ms.
//
// The SQL is copied from the base commits:
//   Jobs count and Jobs list page 1 and page 20   api/src/app/jobs/jobs.ts:1458-1528,
//                                                  1537-1544, 1546-1561, and EXECUTION_JOIN_SQL
//                                                  at jobs.ts:560-570
//   Job header                                    api/src/app/jobs/jobs.ts:1805-1815
//   Job item page                                 api/src/app/jobs/job-execution-item-reads.ts:112-128
//   OU picker                                     api/src/app/jobs/directory-sync.ts:198-211
//
// Every read runs under two rules:
//   today        cc.job_visible(p_actor,p_version,p_customer,p_requested_by) as at the base
//   candidate    the S3 rule of design section 3.8: cc.job_viewer once for each statement,
//                then cc.job_in_view for each row. The two candidate functions are temporary
//                functions of this session only (pg_temp) and vanish on disconnect.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import pg from 'pg';

const connectionString = process.env.AUDIT_PERF_APP_URL;
assert.ok(
  connectionString,
  'Set AUDIT_PERF_APP_URL to the application role connection.',
);
const outIndex = process.argv.indexOf('--out');
const outPath = outIndex >= 0 ? process.argv[outIndex + 1] : null;

const WARMUPS = 3;
const SAMPLES = 20;
const P95_TARGET_MS = 1000;
const PAGE_SIZE = 50;
const CUSTOMER_ID = 'C0auditperf01';
const SCOPED_PATHS = [
  '/Schools/School-1',
  '/Schools/School-1/Students',
  '/Schools/School-1/Staff',
  '/Schools/School-7',
  '/Schools/School-7/Students',
  '/Schools/School-7/Staff',
];
const JOB_READ_ACTIONS = ['jobs:read', 'jobs:manage'];
const HIERARCHY_FAILURE_CODES = [
  'credential-rejected',
  'delegation-not-authorized',
  'api-not-enabled',
  'policy-restricted',
  'network-failure',
  'scope-mismatch',
  'permission-denied',
  'quota',
  'provider-unavailable',
  'invalid-response',
  'wrong-customer',
  'request-failed',
];
const FAILED_EXECUTION_STATUSES = [
  'completed-with-errors',
  'failed',
  'needs-review',
  'cancelled',
];

// api/src/app/jobs/jobs.ts:560-570.
const EXECUTION_JOIN_SQL = `LEFT JOIN LATERAL (
  SELECT e.execution_id AS execution_id, e.number AS execution_number,
    e.status AS execution_status, e.current_step AS execution_current_step,
    e.success_count AS execution_success_count, e.failure_count AS execution_failure_count,
    e.failure AS execution_failure, e.started_at AS execution_started_at,
    e.finished_at AS execution_finished_at, e.cancel_requested_at AS execution_cancel_requested_at,
    e.cancel_requested_by AS execution_cancel_requested_by
  FROM cc.job_executions e
  WHERE j.type IS NOT NULL AND e.job_id=j.job_id
  ORDER BY e.number DESC LIMIT 1) x ON true`;

// api/src/app/jobs/directory-sync.ts:198-211.
const ORG_UNIT_TREE_SQL = `SELECT
  jsonb_build_object('revision',h.revision,'refreshedAt',h.refreshed_at,
    'unitCount',h.unit_count,'failure',(
      SELECT CASE WHEN e.failure=ANY($2::text[]) THEN e.failure ELSE 'request-failed' END
      FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
      WHERE j.customer_id=$1 AND j.type='orgUnitSync'
        AND e.status=ANY($3::text[])
        AND (h.refreshed_at IS NULL OR e.finished_at>h.refreshed_at)
      ORDER BY e.finished_at DESC,e.number DESC LIMIT 1)) AS hierarchy,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'orgUnitId',u.org_unit_id,'orgUnitPath',u.org_unit_path,'name',u.name,
      'parentOrgUnitId',u.parent_org_unit_id) ORDER BY u.org_unit_path),'[]'::jsonb)
    FROM cc.org_units u WHERE u.customer_id=$1 AND u.removed_at IS NULL) AS units
  FROM cc.org_unit_hierarchy h WHERE h.customer_id=$1`;

const client = new pg.Client({
  connectionString,
  application_name: 'audit-perf-jobs',
});
await client.connect();

const database = (await client.query('SELECT current_database() AS name'))
  .rows[0].name;
const temp = await client.query(
  "SELECT has_database_privilege(current_user,current_database(),'TEMP') AS temp",
);
assert.ok(
  temp.rows[0].temp,
  `The application role needs TEMP on ${database} to create the temporary candidate functions. Run as the migration role: GRANT TEMP ON DATABASE "${database}" TO "<application role>";`,
);

// The candidate rule of design section 3.8. pg_temp holds both functions for this session only.
await client.query(`
  CREATE TYPE pg_temp.job_viewer_state AS (
    actor uuid,
    enabled boolean,
    sees_every boolean,
    actions text[],
    assignments uuid[]
  )`);
// The Audit admission counts for a job read action list only, so a cancel call that passes
// only jobs:manage does not treat audit:read as the manage permission (design 3.10).
await client.query(`
  CREATE FUNCTION pg_temp.job_viewer(p_actor uuid,p_version integer,p_actions text[])
  RETURNS pg_temp.job_viewer_state LANGUAGE plpgsql STABLE AS $$
  DECLARE
    state pg_temp.job_viewer_state;
    actor_enabled boolean;
  BEGIN
    SELECT p.enabled AND p.permission_version=p_version INTO actor_enabled
    FROM cc.application_principals p WHERE p.id=p_actor;
    state.actor:=p_actor;
    state.enabled:=COALESCE(actor_enabled,false);
    state.actions:=p_actions;
    state.sees_every:=state.enabled AND COALESCE((
      ('jobs:read'=ANY(p_actions) AND EXISTS(
        SELECT 1 FROM cc.application_grants g
        WHERE g.principal_id=p_actor AND g.action='audit:read'
          AND g.scope='{"kind":"platform"}'::jsonb))
      OR EXISTS(
        SELECT 1 FROM unnest(p_actions) AS a(action)
        WHERE cc.asset_covers_domain(p_actor,p_version,a.action))),false);
    IF state.enabled THEN
      SELECT array_agg(DISTINCT a.assignment_id) INTO state.assignments
      FROM cc.access_assignments a
      JOIN cc.access_role_actions ra ON ra.role_id=a.role_id
      JOIN cc.asset_actions aa ON aa.action=ra.action
      WHERE a.principal_id=p_actor AND a.deleted_at IS NULL
        AND (ra.action=ANY(p_actions) OR aa.includes && p_actions);
    END IF;
    RETURN state;
  END;
  $$`);
// One assignment must hold a scope row for every path. Two assignments that cover the
// paths only together do not count (design 3.8).
await client.query(`
  CREATE FUNCTION pg_temp.job_in_view(p_viewer pg_temp.job_viewer_state,
    p_requested_by uuid,p_paths text[]) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
  BEGIN
    IF NOT p_viewer.enabled THEN RETURN false; END IF;
    IF p_requested_by IS NOT NULL AND p_requested_by=p_viewer.actor THEN RETURN true; END IF;
    IF p_viewer.sees_every THEN RETURN true; END IF;
    IF p_paths IS NULL OR cardinality(p_paths)=0 THEN RETURN false; END IF;
    IF p_viewer.assignments IS NULL OR cardinality(p_viewer.assignments)=0 THEN
      RETURN false;
    END IF;
    RETURN EXISTS (
      SELECT 1 FROM unnest(p_viewer.assignments) AS a(assignment_id)
      WHERE NOT EXISTS (
        SELECT 1 FROM unnest(p_paths) AS p(path)
        WHERE NOT EXISTS (
          SELECT 1 FROM cc.access_scope_paths s
          WHERE s.principal_id=p_viewer.actor
            AND s.action=ANY(p_viewer.actions)
            AND s.org_unit_path=p.path
            AND s.assignment_id=a.assignment_id)));
  END;
  $$`);

const personRows = (
  await client.query(
    `SELECT subject,id,permission_version
      FROM cc.application_principals
      WHERE issuer='https://perf.example.org' AND subject IN ('scoped','root','domain')
      ORDER BY subject`,
  )
).rows;
assert.equal(personRows.length, 3, 'the three seeded people exist');
const people = {
  'root-collection': personRows.find((row) => row.subject === 'root'),
  scoped: personRows.find((row) => row.subject === 'scoped'),
  'whole-domain': personRows.find((row) => row.subject === 'domain'),
};
for (const person of Object.values(people))
  assert.ok(person?.id, 'the seeded person exists');

const detailJob = (
  await client.query(
    `SELECT j.display_id
      FROM cc.job_detail_items d JOIN cc.jobs j ON j.job_id=d.job_id
      WHERE j.customer_id=$1
      GROUP BY j.display_id ORDER BY j.display_id LIMIT 1`,
    [CUSTOMER_ID],
  )
).rows[0];
assert.ok(detailJob?.display_id, 'the seeded job with detail items exists');
const DISPLAY_ID = detailJob.display_id;

// Rule checks on the seeded people before timing.
const ruleCheck = async (person, actions = JOB_READ_ACTIONS) =>
  (
    await client.query(
      `SELECT v.enabled,v.sees_every FROM pg_temp.job_viewer($1::uuid,$2::integer,$3::text[]) v`,
      [person.id, person.permission_version, actions],
    )
  ).rows[0];
assert.deepEqual(await ruleCheck(people.scoped), {
  enabled: true,
  sees_every: false,
});
assert.deepEqual(await ruleCheck(people['root-collection']), {
  enabled: true,
  sees_every: true,
});
assert.deepEqual(await ruleCheck(people['whole-domain']), {
  enabled: true,
  sees_every: true,
});
const auditor = (
  await client.query(
    `SELECT id,permission_version FROM cc.application_principals
      WHERE issuer='https://perf.example.org' AND subject='auditor'`,
  )
).rows[0];
assert.equal(
  (await ruleCheck(auditor)).sees_every,
  true,
  'Audit sees every job',
);
assert.equal(
  (await ruleCheck(auditor, ['jobs:manage'])).sees_every,
  false,
  'Audit alone does not manage every job (design 3.10)',
);
const owner = (
  await client.query(
    `SELECT id,permission_version FROM cc.application_principals
      WHERE issuer='https://perf.example.org' AND subject='owner-01'`,
  )
).rows[0];
const ownerJob = (
  await client.query(
    `SELECT job_id FROM cc.jobs
      WHERE customer_id=$1 AND requested_by=$2
        AND NOT (target_org_unit_paths && $3::text[]) LIMIT 1`,
    [CUSTOMER_ID, owner.id, SCOPED_PATHS],
  )
).rows[0];
assert.ok(ownerJob, 'owner-01 requested a seeded job');

const inView = async (person, jobId, paths, actions = JOB_READ_ACTIONS) => {
  const job = (
    await client.query(
      'SELECT requested_by,target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
      [jobId],
    )
  ).rows[0];
  return (
    await client.query(
      `SELECT pg_temp.job_in_view(
        pg_temp.job_viewer($1::uuid,$2::integer,$3::text[]),
        $4::uuid,
        $5::text[]) AS visible`,
      [
        person.id,
        person.permission_version,
        actions,
        job.requested_by,
        paths === undefined ? job.target_org_unit_paths : paths,
      ],
    )
  ).rows[0].visible;
};
const pickJob = async (whereClause, values = []) =>
  (
    await client.query(
      `SELECT job_id,target_org_unit_paths FROM cc.jobs
        WHERE customer_id=$1 AND ${whereClause} LIMIT 1`,
      [CUSTOMER_ID, ...values],
    )
  ).rows[0];
const insideJob = await pickJob(
  'job_id <> $2 AND target_org_unit_paths <@ $3::text[]',
  [ownerJob.job_id, SCOPED_PATHS],
);
assert.ok(insideJob, 'an inside job exists');
const outsideJob = await pickJob('NOT (target_org_unit_paths && $2::text[])', [
  SCOPED_PATHS,
]);
assert.ok(outsideJob, 'an outside job exists');
const nullPathJob = await pickJob('target_org_unit_paths IS NULL');
assert.ok(nullPathJob, 'a NULL-path job exists');
assert.equal(await inView(people.scoped, insideJob.job_id), true);
assert.equal(await inView(people.scoped, ownerJob.job_id), false);
assert.equal(await inView(people.scoped, outsideJob.job_id), false);
assert.equal(await inView(people.scoped, nullPathJob.job_id), false);
assert.equal(await inView(people.scoped, insideJob.job_id, []), false);
assert.equal(await inView(people.scoped, insideJob.job_id, null), false);
const staleScoped = {
  ...people.scoped,
  permission_version: people.scoped.permission_version + 1,
};
assert.deepEqual(await ruleCheck(staleScoped), {
  enabled: false,
  sees_every: false,
});
assert.equal(await inView(staleScoped, insideJob.job_id), false);
assert.equal(
  await inView(people['root-collection'], nullPathJob.job_id, null),
  true,
);
assert.equal(
  await inView(people['whole-domain'], nullPathJob.job_id, null),
  true,
);
assert.equal(await inView(auditor, nullPathJob.job_id, null), true);
assert.equal(
  await inView(auditor, nullPathJob.job_id, [], ['jobs:manage']),
  false,
);
assert.equal(
  await inView(
    { ...owner, permission_version: owner.permission_version },
    ownerJob.job_id,
    null,
  ),
  true,
  'the requester sees the job (case 1)',
);
assert.equal(
  await inView(
    { ...owner, permission_version: owner.permission_version + 1 },
    ownerJob.job_id,
    null,
  ),
  false,
  'a stale permission version sees no job (case 1 gate)',
);

// The Jobs SQL of api/src/app/jobs/jobs.ts:1458-1528 with no filters.
const baseWhere = (paged) =>
  [
    'j.customer_id=$3',
    'j.deleted_at IS NULL',
    'cc.job_visible($1,$2,$3,j.requested_by)',
    'NOT EXISTS(SELECT 1 FROM cc.job_schedules s0 WHERE s0.job_id=j.job_id AND s0.deleted_at IS NULL AND NOT EXISTS(SELECT 1 FROM cc.job_executions e0 WHERE e0.job_id=j.job_id))',
    ...(paged ? ['(j.created_at,j.display_id)<($4::timestamptz,$5)'] : []),
  ].join(' AND ');
const candidateWhere = (paged) =>
  [
    'j.customer_id=$3',
    'j.deleted_at IS NULL',
    'pg_temp.job_in_view(v.state,j.requested_by,j.target_org_unit_paths)',
    'NOT EXISTS(SELECT 1 FROM cc.job_schedules s0 WHERE s0.job_id=j.job_id AND s0.deleted_at IS NULL AND NOT EXISTS(SELECT 1 FROM cc.job_executions e0 WHERE e0.job_id=j.job_id))',
    ...(paged ? ['(j.created_at,j.display_id)<($4::timestamptz,$5)'] : []),
  ].join(' AND ');
const VIEWER_CTE = `WITH viewer AS MATERIALIZED (
  SELECT pg_temp.job_viewer($1,$2,ARRAY['jobs:read','jobs:manage']) AS state
)`;

const countSql = (rule) =>
  rule === 'today'
    ? `SELECT count(*)::int AS matching, clock_timestamp() AS observed_at
        FROM cc.jobs j
        WHERE ${baseWhere(false)}`
    : `${VIEWER_CTE}
      SELECT count(*)::int AS matching, clock_timestamp() AS observed_at
        FROM cc.jobs j CROSS JOIN viewer v
        WHERE ${candidateWhere(false)}`;
const listSql = (rule, paged) =>
  rule === 'today'
    ? `SELECT j.*, x.*, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        xcb.display_name AS execution_cancel_requested_by_name,
        CASE WHEN sch.schedule_id IS NULL THEN NULL ELSE cc.job_display_id('SCH',sch.display_number) END AS schedule_display_id,
        to_char(j.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor
        FROM cc.jobs j ${EXECUTION_JOIN_SQL}
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=x.execution_cancel_requested_by
        LEFT JOIN cc.job_schedules sch ON sch.job_id=j.job_id AND sch.deleted_at IS NULL
        WHERE ${baseWhere(paged)}
        ORDER BY j.created_at DESC, j.display_id DESC
        LIMIT $${paged ? 6 : 4}`
    : `${VIEWER_CTE}
      SELECT j.*, x.*, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        xcb.display_name AS execution_cancel_requested_by_name,
        CASE WHEN sch.schedule_id IS NULL THEN NULL ELSE cc.job_display_id('SCH',sch.display_number) END AS schedule_display_id,
        to_char(j.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor
        FROM cc.jobs j CROSS JOIN viewer v ${EXECUTION_JOIN_SQL}
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=x.execution_cancel_requested_by
        LEFT JOIN cc.job_schedules sch ON sch.job_id=j.job_id AND sch.deleted_at IS NULL
        WHERE ${candidateWhere(paged)}
        ORDER BY j.created_at DESC, j.display_id DESC
        LIMIT $${paged ? 6 : 4}`;
const listValues = (person, cursor) =>
  cursor === null
    ? [person.id, person.permission_version, CUSTOMER_ID, PAGE_SIZE + 1]
    : [
        person.id,
        person.permission_version,
        CUSTOMER_ID,
        cursor.createdAt,
        cursor.displayId,
        PAGE_SIZE + 1,
      ];

// api/src/app/jobs/jobs.ts:1805-1815.
const jobReadSql = (rule) =>
  rule === 'today'
    ? `SELECT j.*, x.*, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        xcb.display_name AS execution_cancel_requested_by_name
        FROM cc.jobs j ${EXECUTION_JOIN_SQL}
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=x.execution_cancel_requested_by
        WHERE j.customer_id=$3 AND j.display_id=$4 AND j.deleted_at IS NULL
          AND cc.job_visible($1,$2,$3,j.requested_by)`
    : `${VIEWER_CTE}
      SELECT j.*, x.*, p.display_name AS requested_by_name,
        cb.display_name AS cancel_requested_by_name,
        xcb.display_name AS execution_cancel_requested_by_name
        FROM cc.jobs j CROSS JOIN viewer v ${EXECUTION_JOIN_SQL}
        JOIN cc.application_principals p ON p.id=j.requested_by
        LEFT JOIN cc.application_principals cb ON cb.id=j.cancel_requested_by
        LEFT JOIN cc.application_principals xcb ON xcb.id=x.execution_cancel_requested_by
        WHERE j.customer_id=$3 AND j.display_id=$4 AND j.deleted_at IS NULL
          AND pg_temp.job_in_view(v.state,j.requested_by,j.target_org_unit_paths)`;

// api/src/app/jobs/job-execution-item-reads.ts:112-128.
const itemPageSql = (rule) =>
  rule === 'today'
    ? `SELECT d.operation_number,d.field_position,d.entity_id AS device_id,
        d.serial_number,d.org_unit_path,
        d.field,d.baseline_value,d.baseline_value AS field_baseline_value,
        d.requested_value,d.requested_value AS field_requested_value,
        d.observed_value,d.observed_value AS field_observed_value,
        d.outcome AS status,d.reason AS outcome_reason,d.google_status,d.google_reason,
        d.verified_by,d.command_id,d.command_state,d.command_expires_at,d.command_executed_at,
        d.updated_at,j.action
        FROM cc.job_detail_items d
        JOIN cc.jobs j ON j.job_id=d.job_id
        WHERE j.customer_id=$3 AND j.display_id=$4
          AND cc.job_visible($1,$2,$3,j.requested_by)
          AND ($5::boolean IS NOT TRUE OR d.outcome IN ('failed','unknown','expired'))
          AND ($6::int[] IS NULL OR d.operation_number=ANY($6::int[]))
          AND ($7::int IS NULL
            OR (d.operation_number,d.field_position)>($7::int,$8::int))
        ORDER BY d.operation_number,d.field_position LIMIT $9`
    : `${VIEWER_CTE}
      SELECT d.operation_number,d.field_position,d.entity_id AS device_id,
        d.serial_number,d.org_unit_path,
        d.field,d.baseline_value,d.baseline_value AS field_baseline_value,
        d.requested_value,d.requested_value AS field_requested_value,
        d.observed_value,d.observed_value AS field_observed_value,
        d.outcome AS status,d.reason AS outcome_reason,d.google_status,d.google_reason,
        d.verified_by,d.command_id,d.command_state,d.command_expires_at,d.command_executed_at,
        d.updated_at,j.action
        FROM cc.job_detail_items d
        JOIN cc.jobs j ON j.job_id=d.job_id
        CROSS JOIN viewer v
        WHERE j.customer_id=$3 AND j.display_id=$4
          AND pg_temp.job_in_view(v.state,j.requested_by,j.target_org_unit_paths)
          AND ($5::boolean IS NOT TRUE OR d.outcome IN ('failed','unknown','expired'))
          AND ($6::int[] IS NULL OR d.operation_number=ANY($6::int[]))
          AND ($7::int IS NULL
            OR (d.operation_number,d.field_position)>($7::int,$8::int))
        ORDER BY d.operation_number,d.field_position LIMIT $9`;

function summarize(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  const lower = Math.floor((sorted.length - 1) / 2);
  const upper = Math.ceil((sorted.length - 1) / 2);
  return {
    p50Ms: Number(((sorted[lower] + sorted[upper]) / 2).toFixed(2)),
    p95Ms: Number(sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2)),
    maxMs: Number(sorted.at(-1).toFixed(2)),
    minMs: Number(sorted[0].toFixed(2)),
  };
}

async function measure({
  read,
  rule,
  person,
  sql,
  values,
  rowCount = (result) => result.rowCount,
}) {
  for (let warm = 0; warm < WARMUPS; warm++) await client.query(sql, values);
  const samples = [];
  let last;
  for (let sample = 0; sample < SAMPLES; sample++) {
    const started = performance.now();
    last = await client.query(sql, values);
    samples.push(performance.now() - started);
  }
  const stats = summarize(samples);
  return {
    read,
    rule,
    person,
    ...stats,
    rows: rowCount(last),
    pass: stats.p95Ms < P95_TARGET_MS,
  };
}

// Page 20 follows page 19 of the S3 candidate list for the same person. The rule of today
// has no visible rows for the three people, so its page-20 statement uses that cursor too.
async function candidateCursorForPage20(person) {
  let cursor = null;
  for (let page = 1; page <= 19; page++) {
    const result = await client.query(
      listSql('candidate', cursor !== null),
      listValues(person, cursor),
    );
    if (result.rowCount === 0) return null;
    const pageRows = result.rows.slice(0, PAGE_SIZE);
    const last = pageRows.at(-1);
    cursor = { createdAt: last.created_at_cursor, displayId: last.display_id };
    if (result.rowCount <= PAGE_SIZE) return null;
  }
  return cursor;
}

const peopleOrder = ['scoped', 'root-collection', 'whole-domain'];
const results = [];
const cursors = {};
for (const key of peopleOrder) {
  const person = people[key];
  cursors[key] = await candidateCursorForPage20(person);
  assert.ok(cursors[key], `${key} reaches page 20 under the S3 candidate rule`);
  for (const rule of ['today', 'candidate']) {
    const pageOne = await measure({
      read: 'Jobs list page 1',
      rule,
      person: key,
      sql: listSql(rule, false),
      values: listValues(person, null),
    });
    const pageTwenty = await measure({
      read: 'Jobs list page 20',
      rule,
      person: key,
      sql: listSql(rule, true),
      values: listValues(person, cursors[key]),
    });
    const count = await measure({
      read: 'Jobs count',
      rule,
      person: key,
      sql: countSql(rule),
      values: [person.id, person.permission_version, CUSTOMER_ID],
      rowCount: (result) => result.rows[0].matching,
    });
    results.push(pageOne, pageTwenty, count);
    process.stderr.write(
      `${key} ${rule}: list1 p95=${pageOne.p95Ms}ms rows=${pageOne.rows}, list20 p95=${pageTwenty.p95Ms}ms rows=${pageTwenty.rows}, count p95=${count.p95Ms}ms rows=${count.rows}\n`,
    );
  }
}

const scoped = people.scoped;
for (const rule of ['today', 'candidate']) {
  const jobRead = await measure({
    read: 'Job read',
    rule,
    person: 'scoped',
    sql: jobReadSql(rule),
    values: [scoped.id, scoped.permission_version, CUSTOMER_ID, DISPLAY_ID],
  });
  const itemPage = await measure({
    read: 'Job item page',
    rule,
    person: 'scoped',
    sql: itemPageSql(rule),
    values: [
      scoped.id,
      scoped.permission_version,
      CUSTOMER_ID,
      DISPLAY_ID,
      false,
      null,
      null,
      null,
      101,
    ],
  });
  results.push(jobRead, itemPage);
  process.stderr.write(
    `scoped ${rule}: job read p95=${jobRead.p95Ms}ms rows=${jobRead.rows}, item page p95=${itemPage.p95Ms}ms rows=${itemPage.rows}\n`,
  );
}

const picker = await measure({
  read: 'OU picker',
  rule: 'today',
  person: 'scoped',
  sql: ORG_UNIT_TREE_SQL,
  values: [CUSTOMER_ID, HIERARCHY_FAILURE_CODES, FAILED_EXECUTION_STATUSES],
});
const pickerUnits = (
  await client.query(ORG_UNIT_TREE_SQL, [
    CUSTOMER_ID,
    HIERARCHY_FAILURE_CODES,
    FAILED_EXECUTION_STATUSES,
  ])
).rows[0].units.length;
assert.equal(pickerUnits, 38, 'the OU picker returns the 38 OrgUnits');
picker.units = pickerUnits;
results.push(picker);
process.stderr.write(
  `OU picker: p95=${picker.p95Ms}ms rows=${picker.rows} units=${pickerUnits}\n`,
);

const resultOf = (read, rule, person) =>
  results.find(
    (row) => row.read === read && row.rule === rule && row.person === person,
  );
for (const key of peopleOrder) {
  assert.equal(
    resultOf('Jobs count', 'today', key).rows,
    0,
    `${key} sees no job today`,
  );
  assert.equal(
    resultOf('Jobs count', 'candidate', key).rows,
    key === 'scoped' ? 1086 : 7840,
    `${key} S3 visible jobs`,
  );
  assert.equal(resultOf('Jobs list page 1', 'candidate', key).rows, 51);
  assert.equal(resultOf('Jobs list page 20', 'candidate', key).rows, 51);
  assert.equal(resultOf('Jobs list page 20', 'today', key).rows, 0);
}
assert.equal(resultOf('Job read', 'today', 'scoped').rows, 0);
assert.equal(resultOf('Job read', 'candidate', 'scoped').rows, 1);
assert.equal(resultOf('Job item page', 'today', 'scoped').rows, 0);
assert.equal(resultOf('Job item page', 'candidate', 'scoped').rows, 101);

await client.end();
const report = {
  measuredAt: new Date().toISOString(),
  displayId: DISPLAY_ID,
  warmups: WARMUPS,
  samples: SAMPLES,
  p95TargetMs: P95_TARGET_MS,
  cursors,
  results,
};
const text = `${JSON.stringify(report, null, 2)}\n`;
if (outPath) await writeFile(outPath, text);
process.stdout.write(text);
