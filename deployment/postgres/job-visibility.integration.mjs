import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import 'reflect-metadata';
import { exportPath } from '@campus/job-files';
import { DeviceExports } from '../../api/src/app/devices/device-exports.ts';
import { DevicesService } from '../../api/src/app/devices/devices.service.ts';
import { Jobs } from '../../api/src/app/jobs/jobs.ts';
import { JobDetailReads } from '../../api/src/app/jobs/job-detail-reads.ts';
import { JobExecutionCancel } from '../../api/src/app/jobs/job-execution-cancel.ts';
import { JobRouteSwitch } from '../../api/src/app/jobs/job-route-switch.ts';
import { JobScheduleReads } from '../../api/src/app/jobs/job-schedule-reads.ts';
import { JobSchedulesService } from '../../api/src/app/jobs/job-schedules.ts';
import { jobFileVisibleSql } from '../../api/src/app/jobs/job-visibility.ts';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

/**
 * OU access S3-B3: the job visibility rule, the schedule managers, the cancel rule, and the
 * paths of the 13 SQL callers (design sections 3.7, 3.8, 3.9, 3.10, 3.12 step 2, 3.14, 3.15,
 * and 3.16; choices SC9, SC12, and SC18).
 *
 * The suite runs as `cc-app` for every function call and as `cc-migrator` for the fixture rows.
 * The people and OrgUnits follow the planning baseline section 8, cases 3 to 5.
 */
export async function qualifyJobVisibility({
  runtime,
  migrator,
  second,
  issuer = 'https://s3b3.example.test',
}) {
  const results = [];
  const failures = [];
  const jobs = [];
  const principals = [];
  const fakeTypes = [];
  const access = {
    principals: [],
    roles: [],
    collections: [],
    assignments: [],
  };
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const runtimeRow = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0]);
  const value = (text, values = []) =>
    runtimeRow(text, values).then((row) => row.result);
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      const frames = (error.stack ?? '')
        .split('\n')
        .filter((line) => line.includes('job-visibility.integration.mjs'))
        .slice(0, 2)
        .map((line) => line.trim());
      results.push(
        `${name}: FAIL ${error.code ? `${error.code} ` : ''}${error.message} [${frames.join(' | ')}]`,
      );
    }
    await clean();
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  const rejectSql = (promise, { code, detail, message } = {}) =>
    assert.rejects(promise, (error) => {
      if (code !== undefined) assert.equal(error.code, code);
      if (detail !== undefined) assert.equal(error.detail, detail);
      if (message !== undefined) assert.equal(error.message, message);
      return true;
    });

  // ---------------------------------------------------------------------------------------
  // Fixture: the connection, the OrgUnit tree, the people, the collections, and the grants.
  // ---------------------------------------------------------------------------------------
  async function principal(label, { platform = [], enabled = true } = {}) {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$4,$5)',
      [id, issuer, `s3b3-${label}-${id.slice(0, 8)}`, `S3B3 ${label}`, enabled],
    );
    principals.push(id);
    for (const action of platform)
      await admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify({ kind: 'platform' })],
      );
    return id;
  }

  const platformAdmin = await principal('platform-admin');
  await admin(
    `INSERT INTO cc.application_grants(principal_id,action,scope)
     SELECT $1,action,'{"kind":"platform"}'::jsonb FROM cc.application_actions`,
    [platformAdmin],
  );

  let connection = (
    await adminRow('SELECT customer_id FROM cc.google_connection LIMIT 1')
  )?.customer_id;
  const seeded = { connection: false, credential: null };
  if (!connection) {
    connection = 'C0s3b3fixture';
    const credential = randomUUID();
    await admin(
      'INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject) VALUES($1,7001,$2,NULL,$3,$4)',
      [credential, connection, '123456', 'admin@example.org'],
    );
    seeded.credential = credential;
    await admin(
      `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,confirmed_by,encryption_key_id)
       VALUES($1,$2,7001,$3::jsonb,clock_timestamp(),$4,'fixture-key')`,
      [
        connection,
        credential,
        JSON.stringify({
          customerId: connection,
          primaryDomain: 'example.org',
          domains: [
            {
              name: 'example.org',
              primary: true,
              verified: true,
              aliases: [],
            },
          ],
        }),
        platformAdmin,
      ],
    );
    seeded.connection = true;
  }
  const customerId = connection;
  const connectionState = await adminRow(
    'SELECT generation,active FROM cc.google_connection WHERE singleton',
  );
  if (connectionState?.active !== true)
    await admin('UPDATE cc.google_connection SET active=true WHERE singleton');
  const generation = connectionState.generation;

  const savedUnits = await adminRow(
    "SELECT COALESCE(jsonb_agg(to_jsonb(u)),'[]'::jsonb) AS rows FROM cc.org_units u WHERE u.customer_id=$1",
    [customerId],
  );
  const savedHierarchy =
    (
      await adminRow(
        'SELECT to_jsonb(h) AS row FROM cc.org_unit_hierarchy h WHERE h.customer_id=$1',
        [customerId],
      )
    )?.row ?? null;
  // `cc.publish_org_units` rewrites `last_known_path` and removes rows for dropped units,
  // and this fixture drops every unit before its publish. Save the customer collection
  // entries so that the finally block restores the shared customer exactly.
  const savedCollectionEntries = (
    await admin(
      `SELECT to_jsonb(e) AS row FROM cc.org_unit_collection_entries e
       JOIN cc.org_unit_collections c ON c.collection_id=e.collection_id
       WHERE c.customer_id=$1`,
      [customerId],
    )
  ).map((row) => row.row);
  const savedScopePaths = await admin(
    'SELECT principal_id,action,org_unit_path,assignment_id FROM cc.access_scope_paths',
  );
  const savedScopePrincipals = [
    ...new Set(savedScopePaths.map((row) => row.principal_id)),
  ];
  const savedDeviceSync =
    (
      await adminRow(
        'SELECT to_jsonb(s) AS row FROM cc.device_sync_state s WHERE s.customer_id=$1',
        [customerId],
      )
    )?.row ?? null;

  const baseUnits = [
    {
      orgUnitId: '03ph8a2z1root',
      name: 'example.org',
      orgUnitPath: '/',
      parentOrgUnitId: null,
    },
    {
      orgUnitId: '03ph8a2z1district',
      name: 'District Office',
      orgUnitPath: '/District Office',
      parentOrgUnitId: '03ph8a2z1root',
    },
    {
      orgUnitId: '03ph8a2z1schools',
      name: 'Schools',
      orgUnitPath: '/Schools',
      parentOrgUnitId: '03ph8a2z1root',
    },
    {
      orgUnitId: '03ph8a2z1smith',
      name: 'Smith',
      orgUnitPath: '/Schools/Smith',
      parentOrgUnitId: '03ph8a2z1schools',
    },
    {
      orgUnitId: '03ph8a2z1students',
      name: 'Students',
      orgUnitPath: '/Schools/Smith/Students',
      parentOrgUnitId: '03ph8a2z1smith',
    },
    {
      orgUnitId: '03ph8a2z1staff',
      name: 'Staff',
      orgUnitPath: '/Schools/Smith/Staff',
      parentOrgUnitId: '03ph8a2z1smith',
    },
    {
      orgUnitId: '03ph8a2z1jones',
      name: 'Jones',
      orgUnitPath: '/Schools/Jones',
      parentOrgUnitId: '03ph8a2z1schools',
    },
    {
      orgUnitId: '03ph8a2z1jstudents',
      name: 'Jones Students',
      orgUnitPath: '/Schools/Jones/Students',
      parentOrgUnitId: '03ph8a2z1jones',
    },
  ];
  const publishUnits = (units) =>
    admin('SELECT cc.publish_org_units($1,$2,$3::jsonb,$4) AS result', [
      customerId,
      generation,
      JSON.stringify(units),
      platformAdmin,
    ]);

  async function addRole(name, actions) {
    const id = randomUUID();
    await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
      id,
      name,
    ]);
    access.roles.push(id);
    for (const action of actions)
      await admin(
        'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
        [id, action],
      );
    return id;
  }
  async function addCollection(name, entries) {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [id, customerId, name],
    );
    access.collections.push(id);
    for (const [unitId, includeDescendants] of entries)
      await admin(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
         VALUES($1,$2,$3,(SELECT org_unit_path FROM cc.org_units WHERE customer_id=$4 AND org_unit_id=$2))`,
        [id, unitId, includeDescendants, customerId],
      );
    return id;
  }
  async function addAssignment(personId, roleId, collectionId) {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [id, personId, roleId, collectionId],
    );
    access.assignments.push(id);
    if (!access.principals.includes(personId)) access.principals.push(personId);
    return id;
  }
  async function assignee(label, roleId, collectionId) {
    const id = await principal(label);
    const assignmentId = await addAssignment(id, roleId, collectionId);
    await admin('SELECT cc.recompute_access_scope($1::uuid[])', [[id]]);
    return { id, assignmentId };
  }
  const saveCollection = (collectionId, revision, name, entries) =>
    value(
      'SELECT cc.save_org_unit_collection($1,$2,$3,$4,$5,$6::jsonb,$7) AS result',
      [
        platformAdmin,
        1,
        collectionId,
        revision,
        name,
        JSON.stringify(entries),
        randomUUID(),
      ],
    );
  const saveRole = (roleId, revision, name, permissions) =>
    value(
      'SELECT cc.save_access_role($1,$2,$3,$4,$5,$6::text[],$7) AS result',
      [platformAdmin, 1, roleId, revision, name, permissions, randomUUID()],
    );

  const sessionOfReader = (
    actorId,
    coverage = [['jobs:read', 'scoped']],
    version = 1,
  ) => ({
    identity: {
      id: actorId,
      displayName: 'S3B4 Reader',
      permissions: ['identity:read'],
      permissionVersion: version,
      grants: [],
      assetCoverage: coverage.map(([action, value]) => ({
        action,
        coverage: value,
      })),
      scopeRevision: 1,
      preferences: { theme: 'light', navigationCollapsed: false },
    },
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    csrfToken: 'a'.repeat(64),
  });
  const lookups = await adminRow(
    "SELECT COALESCE(max(substring(display_id from '^REF-([0-9]+)$')::int),90000) AS value FROM cc.jobs",
  );
  let causalSequence = Math.max(90000, Number(lookups?.value ?? 90000));

  const createJob = async (
    actor,
    version,
    type,
    targetPaths = null,
    { targetCount = null, action = null, workflow = 'job_execution' } = {},
  ) => {
    const jobId = randomUUID();
    const answer = await value(
      'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8::text[],$9,NULL,$10) AS result',
      [
        actor,
        version,
        customerId,
        jobId,
        type,
        workflow,
        targetCount,
        targetPaths,
        randomUUID(),
        action,
      ],
    );
    jobs.push(answer.jobId ?? jobId);
    return answer;
  };
  const insertExecution = async (
    jobId,
    {
      status = 'queued',
      failure = null,
      finished = false,
      trigger = 'start',
      runSubject = null,
      number = 1,
    } = {},
  ) => {
    const executionId = randomUUID();
    await admin(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
        folder_path,run_subject,status,failure,finished_at,started_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,
         CASE WHEN $10::boolean THEN clock_timestamp() END,
         clock_timestamp())`,
      [
        executionId,
        jobId,
        number,
        trigger,
        `s3b3-${executionId}`,
        `${jobId}/${executionId}`,
        runSubject,
        status,
        failure,
        finished,
      ],
    );
    return executionId;
  };
  const insertFullSyncJob = async (type, requestedBy) => {
    causalSequence += 1;
    const jobId = randomUUID();
    const entity = type === 'deviceFullSync' ? 'device' : 'user';
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,type,workflow,config_path,
         entity_type,scope_kind,status,requested_by,generation,target_count,correlation_id,
         created_at)
       VALUES($1,$2,$3,'inventory-refresh',$4,'job_execution',$5,
         $6,'all-devices','running',$7,$8,NULL,$9,clock_timestamp())`,
      [
        jobId,
        `REF-${causalSequence}`,
        customerId,
        type,
        `${jobId}/jobConfig.json`,
        entity,
        requestedBy,
        generation,
        randomUUID(),
      ],
    );
    jobs.push(jobId);
    await insertExecution(jobId, {
      status: 'failed',
      failure: 'network-failure',
      finished: true,
      runSubject: requestedBy,
    });
    return { jobId, displayId: `REF-${causalSequence}` };
  };

  const insertReportJob = async (requestedBy, type) => {
    causalSequence += 1;
    const jobId = randomUUID();
    await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
         requested_by,generation,target_count,correlation_id,type,workflow,config_path,action)
       VALUES($1,$2,$3,'change-report','all-devices',
         (SELECT entity_type FROM cc.job_type_kinds WHERE type=$4),'accepted',
         $5,$6,NULL,$7,$4,'job_execution',$8,NULL)`,
      [
        jobId,
        `RPT-${causalSequence}`,
        customerId,
        type,
        requestedBy,
        generation,
        randomUUID(),
        `${jobId}/jobConfig.json`,
      ],
    );
    jobs.push(jobId);
    return { jobId, displayId: `RPT-${causalSequence}` };
  };

  const filesStub = {
    async readJson() {
      return { options: { purpose: 'edit' } };
    },
    async exists() {
      return true;
    },
    async size() {
      return 5;
    },
    async openRead() {
      return (async function* stream() {
        yield Buffer.from('hello');
      })();
    },
  };
  const exportsService = new DeviceExports(
    { connection: runtime },
    {},
    filesStub,
    {},
    {},
  );
  const fileOf = (actor, version, displayId) =>
    exportsService.file(
      { identity: { id: actor, permissionVersion: version } },
      { customerId },
      displayId,
    );

  const visible = (actor, version, requestedBy, paths, customer = customerId) =>
    value(
      'SELECT cc.job_visible($1::uuid,$2::integer,$3::text,$4::uuid,$5::text[]) AS result',
      [actor, version, customer, requestedBy, paths],
    );
  const viewerOf = (actor, version, actions) =>
    runtimeRow(
      'SELECT actor,enabled,sees_every,actions,assignments FROM cc.job_viewer($1::uuid,$2::integer,$3::text[])',
      [actor, version, actions],
    );
  const inView = (actor, version, actions, requestedBy, paths) =>
    value(
      'SELECT cc.job_in_view(cc.job_viewer($1::uuid,$2::integer,$3::text[]),$4::uuid,$5::text[]) AS result',
      [actor, version, actions, requestedBy, paths],
    );
  const versionOf = async (id) =>
    (
      await adminRow(
        'SELECT permission_version AS version FROM cc.application_principals WHERE id=$1',
        [id],
      )
    ).version;

  async function clean() {
    for (const jobId of jobs.splice(0))
      await clearJobs(admin, 'job_id=$1', [jobId]).catch(() => undefined);
  }

  try {
    await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [customerId]);
    await admin('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
      customerId,
    ]);
    await publishUnits(baseUnits);

    // The roles.
    const techLeadRole = await addRole('S3B3 Tech Lead', [
      'devices:read',
      'users:read',
      'jobs:read',
    ]);
    const jobsReadRole = await addRole('S3B3 Job Read', ['jobs:read']);
    const jobsManageRole = await addRole('S3B3 Job Manage', ['jobs:manage']);
    const creatorRole = await addRole('S3B3 Creator', [
      'devices:read',
      'devices:bulk-actions',
      'devices:write',
      'devices:export',
    ]);
    const readerRole = await addRole('S3B3 Reader', [
      'jobs:read',
      'devices:read',
    ]);
    // The collections.
    const north = await addCollection('S3B3 North Cluster', [
      ['03ph8a2z1smith', true],
      ['03ph8a2z1jones', true],
    ]);
    const smith = await addCollection('S3B3 Smith', [['03ph8a2z1smith', true]]);
    const scopedRequesterCollection = await addCollection(
      'S3B3 Scoped Requester',
      [['03ph8a2z1smith', true]],
    );
    const jones = await addCollection('S3B3 Jones', [['03ph8a2z1jones', true]]);
    const rootCollection = await addCollection('S3B3 Root', [
      ['03ph8a2z1root', true],
    ]);

    // The people, cases 4 and 5, and the rule cases.
    const leadDiaz = await assignee('lead.diaz', techLeadRole, north);
    const smithViewer = await assignee('smith.viewer', techLeadRole, smith);
    const everySchool = await assignee('every.school', jobsReadRole, north);
    const rootReader = await assignee(
      'root.reader',
      jobsReadRole,
      rootCollection,
    );
    const rootManager = await assignee(
      'root.manager',
      jobsManageRole,
      rootCollection,
    );
    const twoHalves = await principal('two.halves');
    await addAssignment(twoHalves, jobsReadRole, smith);
    await addAssignment(twoHalves, jobsReadRole, jones);
    access.principals.push(twoHalves);
    await admin('SELECT cc.recompute_access_scope($1::uuid[])', [[twoHalves]]);
    const techLee = await assignee('tech.lee', creatorRole, smith);
    const smithManager = await assignee('smith.manager', jobsManageRole, smith);
    const smithReader = await assignee('smith.reader', readerRole, smith);
    const jonesViewer = await assignee('jones.viewer', techLeadRole, jones);
    const disabledViewer = await assignee(
      'disabled.viewer',
      techLeadRole,
      north,
    );
    await admin(
      'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
      [disabledViewer.id],
    );
    const staleViewer = await assignee('stale.viewer', techLeadRole, smith);
    await admin(
      'UPDATE cc.application_principals SET permission_version=permission_version+1 WHERE id=$1',
      [staleViewer.id],
    );
    const requester = await principal('requester', {
      platform: [
        'devices:read',
        'devices:bulk-actions',
        'devices:write',
        'devices:export',
        'users:read',
        'users:write',
        'users:schema-manage',
        'users:reset-password',
        'users:bulk-actions',
        'users:export',
      ],
    });
    const scopedRequester = await assignee(
      'scoped.requester',
      creatorRole,
      scopedRequesterCollection,
    );
    const grantManager = await principal('grant.manager', {
      platform: [
        'jobs:manage',
        'devices:read',
        'devices:bulk-actions',
        'devices:write',
      ],
    });
    const platformReader = await principal('platform.reader', {
      platform: ['jobs:read'],
    });
    const auditor = await principal('auditor', {
      platform: ['audit:read'],
    });
    const superAdmin = await principal('asset.super-admin');
    const superRole = (
      await adminRow(
        "SELECT role_id FROM cc.access_roles WHERE builtin='asset-super-admin'",
      )
    ).role_id;
    await addAssignment(superAdmin, superRole, null);
    const unknownViewer = randomUUID();

    // ---------------------------------------------------------------------------------------
    // The migration catalog, the grants, and the one rule.
    // ---------------------------------------------------------------------------------------
    await check(
      'S3B4 the migration catalog: three functions, one type, one job_visible form, and no four-argument caller',
      async () => {
        const functions = await admin(
          `SELECT p.oid::regprocedure::text AS signature,p.provolatile,p.prosecdef,
             p.proconfig,p.proacl::text[] AS acl,
             has_function_privilege('cc-app',p.oid,'EXECUTE') AS runtime_exec,
             has_function_privilege('public',p.oid,'EXECUTE') AS public_exec
           FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
           WHERE n.nspname='cc' AND p.proname IN ('job_viewer','job_in_view','job_visible')
           ORDER BY p.oid::regprocedure::text`,
        );
        assert.equal(functions.length, 3);
        const signatures = functions.map((row) => row.signature);
        assert.deepEqual(signatures, [
          'cc.job_in_view(cc.job_viewer_state,uuid,text[])',
          'cc.job_viewer(uuid,integer,text[])',
          'cc.job_visible(uuid,integer,text,uuid,text[])',
        ]);
        assert.equal(
          (
            await adminRow(
              "SELECT to_regprocedure('cc.job_visible(uuid,integer,text,uuid)') AS oid",
            )
          ).oid,
          null,
          'migration 085 drops the four-argument form',
        );
        for (const row of functions) {
          assert.equal(row.provolatile, 's', `${row.signature} is STABLE`);
          assert.equal(
            row.prosecdef,
            true,
            `${row.signature} is SECURITY DEFINER`,
          );
          assert.ok(
            row.proconfig.some((item) =>
              /^search_path=pg_catalog, ?cc$/.test(item),
            ),
            `${row.signature} keeps the search_path`,
          );
          assert.equal(
            row.public_exec,
            false,
            `${row.signature} PUBLIC execute`,
          );
          assert.equal(
            row.runtime_exec,
            true,
            `${row.signature} runtime execute`,
          );
          const grantees = (row.acl ?? [])
            .map((item) => item.split('=')[0].replace(/^"|"$/g, ''))
            .filter((name) => name !== 'cc-migrator');
          assert.deepEqual(
            grantees,
            ['cc-app'],
            `${row.signature} grants only the runtime`,
          );
        }
        const args = await adminRow(
          "SELECT pg_get_function_arguments('cc.job_visible(uuid,integer,text,uuid,text[])'::regprocedure) AS args",
        );
        assert.equal(
          args.args,
          'p_actor uuid, p_version integer, p_customer text, p_requested_by uuid, p_paths text[]',
        );
        const typeColumns = await admin(
          `SELECT a.attname,a.atttypid::regtype::text AS type
           FROM pg_attribute a WHERE a.attrelid='cc.job_viewer_state'::regclass
             AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`,
        );
        assert.deepEqual(
          typeColumns.map((row) => [row.attname, row.type]),
          [
            ['actor', 'uuid'],
            ['enabled', 'boolean'],
            ['sees_every', 'boolean'],
            ['actions', 'text[]'],
            ['assignments', 'uuid[]'],
          ],
        );
        assert.equal(
          (
            await adminRow(
              "SELECT has_type_privilege('cc-app','cc.job_viewer_state','USAGE') AS allowed",
            )
          ).allowed,
          true,
        );
        // No function body calls the four-argument form, and every call passes the five
        // arguments. The count is the 17 calls of the 13 callers, and the one call of the reset
        // job read (Users S4-R1).
        const bodies = await admin(
          `SELECT p.oid::regprocedure::text AS signature,p.prosrc
           FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
           WHERE n.nspname='cc' AND p.prosrc LIKE '%job_visible(%'`,
        );
        let calls = 0;
        for (const row of bodies) {
          for (const match of row.prosrc.matchAll(
            /job_visible\(([\s\S]*?)\)/g,
          )) {
            calls += 1;
            const argsList = match[1];
            const commas = [...argsList].filter((char) => char === ',').length;
            assert.equal(
              commas,
              4,
              `${row.signature} calls job_visible with five arguments: ${match[0]}`,
            );
          }
        }
        assert.equal(calls, 18, 'the 18 calls of the 14 callers');
        // The four schedule writers removed the grant tests and full_platform_administrator,
        // and no body writes created_by after the create.
        for (const name of [
          'create_job_schedule',
          'change_job_schedule',
          'set_job_schedule_enabled',
          'delete_job_schedule',
        ]) {
          const row = await adminRow(
            `SELECT p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
             WHERE n.nspname='cc' AND p.proname=$1`,
            [name],
          );
          assert.equal(
            row.prosrc.includes('full_platform_administrator'),
            false,
            `${name} drops the platform administrator test`,
          );
          assert.equal(
            /UPDATE\s+cc\.job_schedules[\s\S]*?created_by/.test(row.prosrc),
            false,
            `${name} never writes created_by after the create`,
          );
        }
        const kinds = await admin(
          'SELECT type,cancel_permission FROM cc.job_type_kinds ORDER BY type',
        );
        assert.ok(kinds.length > 0);
        assert.deepEqual(
          kinds.filter((row) => row.cancel_permission !== 'jobs:manage'),
          [],
        );
      },
    );

    await check(
      'S3B3 the visibility rule answers cases 4 and 5, requester, whole-domain, and Audit',
      async () => {
        const case4 = await createJob(
          techLee.id,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 120, action: 'annotated-location' },
        );
        const case5 = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students', '/Schools/Jones/Students'],
          { targetCount: 500, action: 'annotated-location' },
        );
        const nullJob = await createJob(requester, 1, 'deviceUpdate', null, {
          targetCount: 5,
          action: 'annotated-location',
        });
        const paths4 = ['/Schools/Smith/Students'];
        const paths5 = ['/Schools/Smith/Students', '/Schools/Jones/Students'];

        // Cases 4 and 5 from the planning baseline.
        assert.equal(
          await visible(leadDiaz.id, 1, techLee.id, paths4),
          true,
          'lead.diaz sees case 4',
        );
        assert.equal(
          await visible(leadDiaz.id, 1, requester, paths5),
          true,
          'lead.diaz sees case 5',
        );
        assert.equal(
          await visible(smithViewer.id, 1, techLee.id, paths4),
          true,
          'a Smith-only viewer sees case 4',
        );
        assert.equal(
          await visible(smithViewer.id, 1, requester, paths5),
          false,
          'a Smith-only viewer does not see case 5',
        );
        // Requester, whole-domain, root collection, Asset Super Admin, platform grants, and
        // Audit.
        assert.equal(await visible(techLee.id, 1, techLee.id, paths4), true);
        assert.equal(await visible(requester, 1, requester, paths5), true);
        assert.equal(await visible(requester, 1, requester, null), true);
        assert.equal(await visible(requester, 1, techLee.id, paths4), false);
        for (const [label, actor] of [
          ['root collection', rootReader.id],
          ['Asset Super Admin', superAdmin],
          ['platform jobs:read', platformReader],
          ['platform admin', platformAdmin],
          ['Audit', auditor],
        ]) {
          assert.equal(
            await visible(actor, 1, techLee.id, paths4),
            true,
            `${label} sees case 4`,
          );
          assert.equal(
            await visible(actor, 1, requester, paths5),
            true,
            `${label} sees case 5`,
          );
          assert.equal(
            await visible(actor, 1, requester, null),
            true,
            `${label} sees a NULL-path job`,
          );
        }
        // Scoped viewers lose the NULL-path job.
        for (const actor of [smithViewer.id, leadDiaz.id, everySchool.id]) {
          assert.equal(await visible(actor, 1, requester, null), false);
        }
        // Two assignments that cover the paths only together.
        assert.equal(await visible(twoHalves, 1, techLee.id, paths4), true);
        assert.equal(await visible(twoHalves, 1, requester, paths5), false);
        // A disabled person, an unknown person, and an old version are not enabled.
        assert.equal(
          await visible(disabledViewer.id, 1, techLee.id, paths4),
          false,
        );
        assert.equal(
          await visible(disabledViewer.id, 1, disabledViewer.id, paths4),
          false,
          'a disabled requester is not admitted',
        );
        assert.equal(
          await visible(unknownViewer, 1, techLee.id, paths4),
          false,
        );
        assert.equal(
          await visible(staleViewer.id, 1, techLee.id, paths4),
          false,
        );
        assert.equal(
          await visible(staleViewer.id, 2, techLee.id, paths4),
          true,
        );
        // The customer guard.
        assert.equal(
          await visible(
            platformAdmin,
            1,
            techLee.id,
            paths4,
            'C0othercustomer',
          ),
          false,
        );
        assert.equal(
          await visible(platformAdmin, 1, techLee.id, paths4, null),
          false,
        );

        // The state of cc.job_viewer.
        const leadState = await viewerOf(leadDiaz.id, 1, ['jobs:read']);
        assert.equal(leadState.enabled, true);
        assert.equal(leadState.sees_every, false);
        assert.deepEqual(leadState.actions, ['jobs:read']);
        assert.ok(leadState.assignments.includes(leadDiaz.assignmentId));
        assert.equal(
          (await viewerOf(rootReader.id, 1, ['jobs:read'])).sees_every,
          true,
        );
        assert.equal(
          (await viewerOf(everySchool.id, 1, ['jobs:read'])).sees_every,
          false,
        );
        const halvesState = await viewerOf(twoHalves, 1, ['jobs:read']);
        assert.equal(halvesState.assignments.length, 2);
        assert.equal(
          (await viewerOf(auditor, 1, ['jobs:manage'])).sees_every,
          false,
        );
        assert.equal(
          (await viewerOf(auditor, 1, ['jobs:read'])).sees_every,
          true,
        );
        assert.equal(
          (await viewerOf(auditor, 1, ['jobs:read', 'jobs:manage'])).sees_every,
          true,
        );
        assert.equal(
          (await viewerOf(platformReader, 1, ['jobs:read'])).sees_every,
          true,
        );
        assert.equal(
          (await viewerOf(superAdmin, 1, ['jobs:read'])).sees_every,
          true,
        );
        assert.equal(
          (await viewerOf(staleViewer.id, 1, ['jobs:read'])).enabled,
          false,
        );
        assert.equal(
          (await viewerOf(disabledViewer.id, 1, ['jobs:read'])).enabled,
          false,
        );
        assert.equal(
          (await viewerOf(unknownViewer, 1, ['jobs:read'])).enabled,
          false,
        );
        // A role action admits its included action (jobs:manage includes jobs:read).
        const includedState = await viewerOf(smithManager.id, 1, ['jobs:read']);
        assert.equal(includedState.enabled, true);
        assert.equal(includedState.sees_every, false);
        assert.ok(
          includedState.assignments.includes(smithManager.assignmentId),
        );
        assert.equal(
          await visible(smithManager.id, 1, techLee.id, paths4),
          true,
        );
        // The action list validation.
        for (const actions of [
          null,
          [],
          ['devices:not-an-action'],
          ['audit:read'],
        ]) {
          await rejectSql(
            runtime.query(
              'SELECT cc.job_viewer($1::uuid,1,$2::text[]) AS state',
              [leadDiaz.id, actions],
            ),
            { code: '22023' },
          );
        }
        // cc.job_in_view is the whole rule and never NULL.
        assert.equal(
          await inView(techLee.id, 1, ['jobs:read'], techLee.id, [
            '/Schools/Jones/Students',
          ]),
          true,
        );
        assert.equal(
          await inView(
            disabledViewer.id,
            1,
            ['jobs:read'],
            disabledViewer.id,
            paths4,
          ),
          false,
        );
        assert.equal(
          await inView(smithViewer.id, 1, ['jobs:read'], requester, null),
          false,
        );
        assert.equal(
          await inView(rootReader.id, 1, ['jobs:read'], requester, null),
          true,
        );
        assert.equal(
          await inView(auditor, 1, ['jobs:manage'], requester, paths4),
          false,
        );
        assert.equal(
          await inView(auditor, 1, ['jobs:read'], requester, paths4),
          true,
        );
      },
    );

    await check(
      'S3B3 the visibility rule refuses one outside path, two halves, and NULL, empty, or NULL-entry paths',
      async () => {
        const case5 = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students', '/Schools/Jones/Students'],
          { targetCount: 500, action: 'annotated-location' },
        );
        const paths5 = ['/Schools/Smith/Students', '/Schools/Jones/Students'];
        assert.equal(
          await visible(smithViewer.id, 1, requester, paths5),
          false,
        );
        assert.equal(
          await visible(smithManager.id, 1, requester, paths5),
          false,
        );
        assert.equal(await visible(everySchool.id, 1, requester, paths5), true);
        // Empty and NULL-entry path lists.
        for (const paths of [[], ['/Schools/Smith/Students', null]]) {
          assert.equal(
            await visible(smithViewer.id, 1, requester, paths),
            false,
          );
          assert.equal(await visible(leadDiaz.id, 1, requester, paths), false);
          assert.equal(
            await visible(everySchool.id, 1, requester, paths),
            false,
          );
          assert.equal(await visible(twoHalves, 1, requester, paths), false);
          assert.equal(await visible(rootReader.id, 1, requester, paths), true);
          assert.equal(await visible(superAdmin, 1, requester, paths), true);
          assert.equal(
            await visible(platformReader, 1, requester, paths),
            true,
          );
          assert.equal(await visible(auditor, 1, requester, paths), true);
          assert.equal(await visible(requester, 1, requester, paths), true);
        }
        assert.equal(
          await inView(smithViewer.id, 1, ['jobs:read'], requester, []),
          false,
        );
        assert.equal(
          await inView(rootReader.id, 1, ['jobs:read'], requester, []),
          true,
        );
        // A person over every school without a root entry.
        const state = await viewerOf(everySchool.id, 1, ['jobs:read']);
        assert.equal(state.sees_every, false);
        assert.equal(await visible(everySchool.id, 1, requester, null), false);
        assert.equal(await visible(everySchool.id, 1, requester, []), false);
        assert.equal(
          await visible(everySchool.id, 1, requester, [
            '/Schools/Smith/Students',
            null,
          ]),
          false,
        );
        assert.equal(
          await visible(everySchool.id, 1, requester, [
            '/Schools/Smith/Students',
            '/Schools/Jones/Students',
          ]),
          true,
        );
      },
    );

    await check(
      'S3B3 each NULL job kind admits only its requester, whole-domain, and Audit',
      async () => {
        const kinds = [
          ['userSchemaChange', { scopeName: '/Schools/Smith/Students' }],
          ['deviceImportValidate', {}],
          ['deviceFullSync', {}],
          ['userFullSync', {}],
          ['orgUnitSync', {}],
          ['userSchemaSync', {}],
        ];
        for (const [type, { scopeName } = {}] of kinds) {
          const job = await createJob(requester, 1, type, null, {});
          if (scopeName)
            await admin('UPDATE cc.jobs SET scope_name=$2 WHERE job_id=$1', [
              job.jobId,
              scopeName,
            ]);
          assert.equal(
            await visible(requester, 1, requester, null),
            true,
            `${type} requester`,
          );
          const actualPaths = (
            await adminRow(
              'SELECT target_org_unit_paths AS paths FROM cc.jobs WHERE job_id=$1',
              [job.jobId],
            )
          ).paths;
          assert.equal(actualPaths, null, `${type} stores NULL paths`);
          for (const actor of [
            smithViewer.id,
            leadDiaz.id,
            everySchool.id,
            techLee.id,
          ]) {
            assert.equal(
              await visible(actor, 1, requester, actualPaths),
              false,
              `${type} hidden from a scoped person`,
            );
          }
          for (const actor of [
            rootReader.id,
            superAdmin,
            platformReader,
            platformAdmin,
            auditor,
          ]) {
            assert.equal(
              await visible(actor, 1, requester, actualPaths),
              true,
              `${type} visible to whole-domain and Audit`,
            );
          }
        }
        const report = await insertReportJob(auditor, 'deviceChangeReport');
        assert.equal(
          (
            await adminRow(
              'SELECT target_org_unit_paths AS paths FROM cc.jobs WHERE job_id=$1',
              [report.jobId],
            )
          ).paths,
          null,
        );
        assert.equal(await visible(auditor, 1, auditor, null), true);
        for (const actor of [
          smithViewer.id,
          leadDiaz.id,
          techLee.id,
          requester,
        ]) {
          assert.equal(await visible(actor, 1, auditor, null), false);
        }
        for (const actor of [rootReader.id, superAdmin, platformAdmin]) {
          assert.equal(await visible(actor, 1, auditor, null), true);
        }
      },
    );

    await check(
      'S3B3 a requester keeps the job, its files, its cancel, and its schedule read after a narrowed access',
      async () => {
        const job = await createJob(
          scopedRequester.id,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 10, action: 'annotated-location' },
        );
        const exportJob = await createJob(
          scopedRequester.id,
          1,
          'deviceExport',
          ['/Schools/Smith/Students'],
          { targetCount: 1 },
        );
        const importJob = await createJob(
          scopedRequester.id,
          1,
          'deviceImportValidate',
          ['/Schools/Smith/Students'],
          { targetCount: 2 },
        );
        const applyJob = await createJob(
          scopedRequester.id,
          1,
          'deviceImportApply',
          ['/Schools/Smith/Students'],
          { targetCount: 2 },
        );
        for (const displayId of [job.displayId, exportJob.displayId]) {
          await value(
            'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
            [
              scopedRequester.id,
              1,
              customerId,
              displayId,
              randomUUID(),
              'daily',
              null,
              null,
              null,
              null,
              null,
              '09:30',
              'America/New_York',
              '2026-12-01',
              null,
            ],
          );
        }
        const exportExecution = await insertExecution(exportJob.jobId, {
          status: 'queued',
          runSubject: scopedRequester.id,
        });
        const cancelExecution = await insertExecution(job.jobId, {
          status: 'queued',
          runSubject: scopedRequester.id,
        });
        // Narrow the requester's collection from Smith to Jones.
        const scopedCollection = (
          await adminRow(
            `SELECT a.collection_id FROM cc.access_assignments a
             WHERE a.assignment_id=$1`,
            [scopedRequester.assignmentId],
          )
        ).collection_id;
        await saveCollection(
          scopedCollection,
          1,
          'S3B3 Scoped Requester Collection',
          [{ orgUnitId: '03ph8a2z1jones', includeDescendants: true }],
        );
        const version = await versionOf(scopedRequester.id);
        assert.equal(version, 2);
        assert.equal(
          await visible(scopedRequester.id, version, scopedRequester.id, [
            '/Schools/Smith/Students',
          ]),
          true,
          'the requester keeps the job',
        );
        const schedule = await value(
          'SELECT cc.read_job_schedule($1,$2,$3,$4) AS result',
          [scopedRequester.id, version, customerId, job.displayId],
        );
        assert.ok(schedule?.scheduleId, 'the requester reads the schedule');
        const readExport = await value(
          'SELECT cc.read_export_execution($1,$2,$3,$4,NULL) AS result',
          [scopedRequester.id, version, customerId, exportJob.displayId],
        );
        assert.equal(readExport?.visible, true);
        assert.equal(readExport?.execution?.executionId, exportExecution);
        const file = await fileOf(
          scopedRequester.id,
          version,
          exportJob.displayId,
        );
        assert.ok(file.name.includes(exportJob.displayId));
        const cancel = await value(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [
            scopedRequester.id,
            version,
            customerId,
            job.displayId,
            randomUUID(),
          ],
        );
        assert.equal(cancel.outcome, 'requested');
        assert.equal(
          (
            await adminRow(
              'SELECT cancel_requested_by FROM cc.job_executions WHERE execution_id=$1',
              [cancelExecution],
            )
          ).cancel_requested_by,
          scopedRequester.id,
        );
        const importRead = await value(
          'SELECT cc.read_import_job($1,$2,$3,$4) AS result',
          [scopedRequester.id, version, customerId, importJob.displayId],
        );
        assert.equal(importRead?.visible, true);
        const lock = await value(
          'SELECT cc.lock_import_plan($1,$2,$3,$4,$5,$6,$7::text[]) AS result',
          [
            scopedRequester.id,
            version,
            customerId,
            importJob.jobId,
            randomUUID(),
            1,
            ['devices:read'],
          ],
        );
        assert.equal(lock.outcome, 'conflict');
        const execute = await value(
          'SELECT cc.execute_import_plan($1,$2,$3,$4,$5,$6,$7::text[],$8) AS result',
          [
            scopedRequester.id,
            version,
            customerId,
            importJob.jobId,
            randomUUID(),
            1,
            ['devices:read'],
            applyJob.jobId,
          ],
        );
        assert.equal(execute.outcome, 'conflict');
        const planCancel = await value(
          'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
          [
            scopedRequester.id,
            version,
            customerId,
            importJob.jobId,
            randomUUID(),
            1,
          ],
        );
        assert.equal(planCancel.outcome, 'conflict');
      },
    );

    await check(
      'S3B3 a rename keeps the older job visible to its scoped viewer',
      async () => {
        const job = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 20, action: 'annotated-location' },
        );
        await value(
          'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
          [
            requester,
            1,
            customerId,
            job.displayId,
            randomUUID(),
            'daily',
            null,
            null,
            null,
            null,
            null,
            '09:30',
            'America/New_York',
            '2026-12-01',
            null,
          ],
        );
        await insertExecution(job.jobId, {
          status: 'queued',
          trigger: 'schedule',
          runSubject: requester,
        });
        assert.equal(
          await visible(smithViewer.id, 1, requester, [
            '/Schools/Smith/Students',
          ]),
          true,
        );
        const renamed = baseUnits.map((unit) => ({
          ...unit,
          orgUnitPath: unit.orgUnitPath.startsWith('/Schools/Smith')
            ? `/Schools/Smith Elementary${unit.orgUnitPath.slice('/Schools/Smith'.length)}`
            : unit.orgUnitPath,
        }));
        await publishUnits(renamed);
        assert.deepEqual(
          (
            await adminRow(
              'SELECT target_org_unit_paths AS paths FROM cc.jobs WHERE job_id=$1',
              [job.jobId],
            )
          ).paths,
          ['/Schools/Smith Elementary/Students'],
        );
        const paths = (
          await adminRow(
            'SELECT target_org_unit_paths AS paths FROM cc.jobs WHERE job_id=$1',
            [job.jobId],
          )
        ).paths;
        assert.equal(await visible(smithViewer.id, 1, requester, paths), true);
        assert.equal(await visible(leadDiaz.id, 1, requester, paths), true);
        const schedule = await value(
          'SELECT cc.read_job_schedule($1,$2,$3,$4) AS result',
          [smithViewer.id, 1, customerId, job.displayId],
        );
        assert.ok(schedule?.scheduleId);
        const fresh = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith Elementary/Students'],
          { targetCount: 5, action: 'annotated-location' },
        );
        assert.equal(
          await visible(smithViewer.id, 1, requester, [
            '/Schools/Smith Elementary/Students',
          ]),
          true,
        );
        assert.equal(
          await visible(everySchool.id, 1, requester, [
            '/Schools/Smith Elementary/Students',
          ]),
          true,
        );
        assert.ok(fresh.jobId);
        // The production API classes keep the older job of the renamed unit visible to its
        // scoped viewer: header, list, visible, and the schedule read.
        const publishedJobs = new Jobs({
          connection: { query: (text, values) => runtime.query(text, values) },
        });
        const publishedSchedules = new JobScheduleReads({
          connection: { query: (text, values) => runtime.query(text, values) },
        });
        const smithReaderSession = sessionOfReader(smithViewer.id);
        const renamedHeader = await publishedJobs.header(
          smithReaderSession,
          customerId,
          job.displayId,
        );
        assert.equal(renamedHeader?.display_id, job.displayId);
        assert.equal(renamedHeader?.can_cancel, false);
        const renamedList = await publishedJobs.list(
          smithReaderSession,
          customerId,
          { jobId: job.displayId },
          undefined,
          50,
        );
        assert.equal(renamedList.matching, 1);
        assert.equal(renamedList.jobs[0]?.displayId, job.displayId);
        assert.equal(
          await publishedJobs.visible(
            smithReaderSession,
            customerId,
            job.jobId,
          ),
          true,
        );
        assert.equal(
          await publishedJobs.visible(
            smithReaderSession,
            customerId,
            fresh.jobId,
          ),
          true,
        );
        const renamedSchedule = await publishedSchedules.readByJob(
          smithReaderSession,
          customerId,
          job.displayId,
        );
        assert.ok(renamedSchedule?.scheduleId);
        assert.equal(renamedSchedule.canManage, false);
        await publishUnits(baseUnits);
      },
    );

    await check(
      'S3B3 a dropped OrgUnit leaves the job visible only to its requester, whole-domain, and Audit',
      async () => {
        const job = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Jones/Students'],
          { targetCount: 7, action: 'annotated-location' },
        );
        assert.equal(
          await visible(leadDiaz.id, 1, requester, ['/Schools/Jones/Students']),
          true,
        );
        const dropped = baseUnits.filter(
          (unit) =>
            !['03ph8a2z1jones', '03ph8a2z1jstudents'].includes(unit.orgUnitId),
        );
        await publishUnits(dropped);
        const paths = (
          await adminRow(
            'SELECT target_org_unit_paths AS paths FROM cc.jobs WHERE job_id=$1',
            [job.jobId],
          )
        ).paths;
        assert.equal(paths, null);
        for (const actor of [
          leadDiaz.id,
          smithViewer.id,
          everySchool.id,
          techLee.id,
        ]) {
          assert.equal(await visible(actor, 1, requester, paths), false);
        }
        assert.equal(await visible(requester, 1, requester, paths), true);
        for (const actor of [
          rootReader.id,
          superAdmin,
          platformReader,
          platformAdmin,
          auditor,
        ]) {
          assert.equal(await visible(actor, 1, requester, paths), true);
        }
        await publishUnits(baseUnits);
      },
    );

    await check(
      'S3B3 after a finish adds a Jones path the Smith viewer loses the job, its export file, and its schedule, and job access alone gives no file (S5-B2)',
      async () => {
        const exportJob = await createJob(
          requester,
          1,
          'deviceExport',
          ['/Schools/Smith/Students'],
          { targetCount: 1 },
        );
        await value(
          'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
          [
            requester,
            1,
            customerId,
            exportJob.displayId,
            randomUUID(),
            'daily',
            null,
            null,
            null,
            null,
            null,
            '09:30',
            'America/New_York',
            '2026-12-01',
            null,
          ],
        );
        const executionId = await insertExecution(exportJob.jobId, {
          status: 'queued',
          trigger: 'schedule',
          runSubject: requester,
        });
        await admin(
          `INSERT INTO cc.job_execution_steps(execution_id,step_name,position,status,batch_count,batches_done)
           VALUES($1,'execute',0,'running',1,0)`,
          [executionId],
        );
        await admin(
          `INSERT INTO cc.job_execution_batches(execution_id,step_name,batch,status,attempt,item_count)
           VALUES($1,'execute',0,'running',1,1)`,
          [executionId],
        );
        const before = await fileOf(smithViewer.id, 1, exportJob.displayId);
        assert.ok(before.name.includes(exportJob.displayId));
        const readBefore = await value(
          'SELECT cc.read_export_execution($1,$2,$3,$4,NULL) AS result',
          [smithViewer.id, 1, customerId, exportJob.displayId],
        );
        assert.equal(readBefore?.visible, true);
        const scheduleBefore = await value(
          'SELECT cc.read_job_schedule($1,$2,$3,$4) AS result',
          [smithViewer.id, 1, customerId, exportJob.displayId],
        );
        assert.ok(scheduleBefore?.scheduleId);
        assert.equal(
          await visible(smithViewer.id, 1, requester, [
            '/Schools/Smith/Students',
          ]),
          true,
        );
        const claimed = await value(
          'SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5) AS result',
          [customerId, executionId, 'execute', 0, 1],
        );
        assert.equal(claimed.outcome, 'running');
        await value(
          'SELECT cc.finish_job_execution_batch($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result',
          [
            customerId,
            executionId,
            'execute',
            0,
            1,
            'succeeded',
            1,
            0,
            0,
            ['/Schools/Jones/Students'],
          ],
        );
        const paths = (
          await adminRow(
            'SELECT target_org_unit_paths AS paths FROM cc.jobs WHERE job_id=$1',
            [exportJob.jobId],
          )
        ).paths;
        assert.deepEqual(paths, [
          '/Schools/Smith/Students',
          '/Schools/Jones/Students',
        ]);
        assert.equal(await visible(smithViewer.id, 1, requester, paths), false);
        assert.equal(await visible(leadDiaz.id, 1, requester, paths), true);
        assert.equal(await visible(everySchool.id, 1, requester, paths), true);
        assert.equal(await visible(requester, 1, requester, paths), true);
        assert.equal(
          await value(
            'SELECT cc.read_export_execution($1,$2,$3,$4,NULL) AS result',
            [smithViewer.id, 1, customerId, exportJob.displayId],
          ),
          null,
        );
        await assert.rejects(
          fileOf(smithViewer.id, 1, exportJob.displayId),
          (error) => {
            assert.equal(error.getStatus?.() ?? error.status, 404);
            const response = error.getResponse?.() ?? error.response;
            assert.equal(response?.reason ?? error.message, 'job-not-found');
            return true;
          },
        );
        await rejectSql(
          value('SELECT cc.read_job_schedule($1,$2,$3,$4) AS result', [
            smithViewer.id,
            1,
            customerId,
            exportJob.displayId,
          ]),
          { code: '22023', detail: 'job-not-found' },
        );
        // The production API classes hide the job after the finish added an outside path.
        const finishedJobs = new Jobs({
          connection: { query: (text, values) => runtime.query(text, values) },
        });
        const finishedSchedules = new JobScheduleReads({
          connection: { query: (text, values) => runtime.query(text, values) },
        });
        const smithAfterFinish = sessionOfReader(smithViewer.id);
        assert.equal(
          await finishedJobs.visible(
            smithAfterFinish,
            customerId,
            exportJob.jobId,
          ),
          false,
        );
        await assert.rejects(
          finishedJobs.detail(
            smithAfterFinish,
            customerId,
            exportJob.displayId,
          ),
          (error) => {
            assert.equal(error.getStatus?.() ?? error.status, 404);
            const response = error.getResponse?.() ?? error.response;
            assert.equal(response?.reason ?? error.message, 'job-not-found');
            return true;
          },
        );
        assert.equal(
          (
            await finishedJobs.list(
              smithAfterFinish,
              customerId,
              { jobId: exportJob.displayId },
              undefined,
              50,
            )
          ).matching,
          0,
        );
        await assert.rejects(
          finishedSchedules.readByJob(
            smithAfterFinish,
            customerId,
            exportJob.displayId,
          ),
          (error) => {
            assert.equal(error.getStatus?.() ?? error.status, 404);
            const response = error.getResponse?.() ?? error.response;
            assert.equal(
              response?.error ?? response?.reason ?? error.message,
              'job-not-found',
            );
            return true;
          },
        );
        for (const [label, readerSession] of [
          [
            'whole-domain',
            sessionOfReader(everySchool.id, [['jobs:read', 'all']]),
          ],
          ['lead', sessionOfReader(leadDiaz.id)],
          ['requester', sessionOfReader(requester, [])],
        ]) {
          assert.equal(
            await finishedJobs.visible(
              readerSession,
              customerId,
              exportJob.jobId,
            ),
            true,
            `${label} sees the job after the finish`,
          );
          assert.equal(
            (
              await finishedJobs.list(
                readerSession,
                customerId,
                { jobId: exportJob.displayId },
                undefined,
                50,
              )
            ).jobs[0]?.displayId,
            exportJob.displayId,
            `${label} lists the job after the finish`,
          );
        }
        // S5-B2: a person who sees the job gets no file without Device Read for each target
        // OrgUnit. Audit alone and Job Read alone give none, and the lead holds both rights.
        for (const [label, person] of [
          ['Audit', auditor],
          ['Job Read alone', everySchool.id],
        ]) {
          assert.equal(await visible(person, 1, requester, paths), true, label);
          assert.equal(
            await value(
              'SELECT cc.read_export_execution($1,$2,$3,$4,NULL) AS result',
              [person, 1, customerId, exportJob.displayId],
            ),
            null,
            label,
          );
          await assert.rejects(
            fileOf(person, 1, exportJob.displayId),
            (error) => {
              assert.equal(error.getStatus(), 404, label);
              assert.equal(error.getResponse().reason, 'job-not-found', label);
              return true;
            },
          );
        }
        const leadFile = await fileOf(leadDiaz.id, 1, exportJob.displayId);
        assert.ok(leadFile.name.includes(exportJob.displayId));
      },
    );

    // S5-B3 (rulings R32 and R37 (a)): who gets the file of one run. The store answers the path that it
    // opens, so each check names the run whose file the route gives.
    const smithStudents = '/Schools/Smith/Students';
    const jonesStudents = '/Schools/Jones/Students';
    const runFiles = {
      ...filesStub,
      readJson: async () => ({
        options: { purpose: 'edit', format: 'csv' },
        outputs: {
          exportPath: 'export.csv',
          sizeBytes: 5,
          rows: 1,
          columns: 2,
          sheetUrl: null,
        },
      }),
      openRead: async (path) => [Buffer.from(path)],
    };
    const runFilesApi = new DeviceExports(
      { connection: runtime },
      {},
      runFiles,
      {},
      {},
    );
    const runPages = new Jobs(
      { connection: runtime },
      { location: '/s5b3', store: async () => runFiles },
    );
    const notFound = [404, { reason: 'job-not-found' }];
    /** The path of the file that the route gives, or its refusal. */
    const opened = async (person, displayId, number) => {
      try {
        const { stream } = await runFilesApi.file(
          sessionOfReader(person),
          { customerId },
          displayId,
          number,
        );
        return String(stream[0]);
      } catch (error) {
        return [error.getStatus(), error.getResponse()];
      }
    };
    /** `canDownload` of the job page. Each person who sees the job sees the name of its file. */
    const offered = async (person, displayId, entity = 'device') => {
      const { exportFile } = await runPages.detail(
        sessionOfReader(person),
        customerId,
        displayId,
      );
      assert.equal(exportFile.name, `${entity}s-for-editing-${displayId}.csv`);
      return exportFile.canDownload;
    };
    const recompute = (person) =>
      admin('SELECT cc.recompute_access_scope($1::uuid[])', [[person]]);
    const reassign = (assignmentId, role, collection) =>
      admin(
        'UPDATE cc.access_assignments SET role_id=$2,collection_id=$3 WHERE assignment_id=$1',
        [assignmentId, role, collection],
      );

    await check(
      'S5-B3 run of another person: the requester gets its file with the read action for each target OU only',
      async () => {
        // The export action includes the read action.
        const maker = await addRole('S5B3 maker', ['devices:export']);
        const reads = await addRole('S5B3 read', ['devices:read']);
        const owner = await assignee('s5b3.owner', maker, smith);
        const planner = await principal('s5b3.planner', {
          platform: [
            'jobs:manage',
            'devices:read',
            'devices:bulk-actions',
            'devices:export',
          ],
        });
        const { jobId, displayId } = await createJob(
          owner.id,
          1,
          'deviceExport',
          [smithStudents],
          { targetCount: 1 },
        );
        const rule = async (executionId) =>
          (
            await runtimeRow(
              `SELECT ${jobFileVisibleSql({ actor: '$1', version: '$2', execution: '$4::uuid' })} AS result
                 FROM cc.jobs j WHERE j.job_id=$3`,
              [owner.id, 1, jobId, executionId],
            )
          ).result;
        /** One run through the functions of the worker. Its one batch adds the paths to the job. */
        const run = async (trigger, paths) => {
          const { executionId } = await value(
            "SELECT cc.create_job_execution($1,$2,$3,$4,ARRAY['buildExport']) AS result",
            [customerId, jobId, trigger, `s5b3-${randomUUID()}`],
          );
          await admin(
            "UPDATE cc.job_executions SET status='running',started_at=clock_timestamp() WHERE execution_id=$1",
            [executionId],
          );
          await admin(
            "UPDATE cc.job_execution_steps SET status='running',batch_count=1,batches_done=0 WHERE execution_id=$1",
            [executionId],
          );
          await admin(
            `INSERT INTO cc.job_execution_batches(execution_id,step_name,batch,status,attempt,item_count)
             VALUES($1,'buildExport',0,'running',1,1)`,
            [executionId],
          );
          await value(
            "SELECT cc.finish_job_execution_batch($1,$2,'buildExport',0,1,'succeeded',1,0,0,$3) AS result",
            [customerId, executionId, paths],
          );
          await admin(
            "UPDATE cc.job_execution_steps SET status='succeeded' WHERE execution_id=$1",
            [executionId],
          );
          await value(
            "SELECT cc.finalize_job_execution($1,$2,'completed',1,0,NULL) AS result",
            [customerId, executionId],
          );
          return executionId;
        };

        const setPaths = (paths) =>
          admin('UPDATE cc.jobs SET target_org_unit_paths=$2 WHERE job_id=$1', [
            jobId,
            paths,
          ]);

        // Without a run, no OU matters for the requester, and the route has no file yet.
        await setPaths([smithStudents, jonesStudents]);
        assert.equal(await rule(null), true);
        assert.deepEqual(await opened(owner.id, displayId), [
          409,
          { reason: 'export-not-ready' },
        ]);
        await setPaths([smithStudents]);
        const runs = [await run('start', null)];
        assert.equal(
          await opened(owner.id, displayId),
          exportPath(jobId, runs[0]),
        );
        assert.equal(await offered(owner.id, displayId), true);

        await value(
          `SELECT cc.create_job_schedule($1,1,$2,$3,$4,'daily',NULL,NULL,NULL,NULL,NULL,'09:30',
             'America/New_York',CURRENT_DATE,NULL) AS result`,
          [planner, customerId, displayId, randomUUID()],
        );
        runs.push(await run('schedule', [jonesStudents]));
        assert.deepEqual(
          await adminRow(
            `SELECT e.run_subject,j.target_org_unit_paths FROM cc.job_executions e
               JOIN cc.jobs j ON j.job_id=e.job_id WHERE e.execution_id=$1`,
            [runs[1]],
          ),
          {
            run_subject: planner,
            target_org_unit_paths: [smithStudents, jonesStudents],
          },
        );
        assert.deepEqual(await opened(owner.id, displayId), notFound);
        assert.equal(await offered(owner.id, displayId), false);
        assert.equal(
          await opened(planner, displayId),
          exportPath(jobId, runs[1]),
        );
        assert.equal(await offered(planner, displayId), true);

        // Run 3 comes from a system schedule without a subject. Run 4 is a run of the requester, so the
        // latest run is not the run that `?execution=2` names.
        for (const [index, runSubject, own] of [
          [3, null, false],
          [4, owner.id, true],
        ]) {
          runs.push(
            await insertExecution(jobId, {
              number: index,
              status: 'completed',
              finished: true,
              trigger: 'schedule',
              runSubject,
            }),
          );
          assert.equal(await offered(owner.id, displayId), own);
        }
        // A refusal equals the answer for an unknown ID.
        assert.deepEqual(await opened(owner.id, 'EXP-9999999'), notFound);
        /** The numbers of the runs whose file the requester gets. The rule gives the same answer. */
        const got = async () => {
          const numbers = [];
          for (const [index, executionId] of runs.entries()) {
            const answer = await opened(owner.id, displayId, index + 1);
            const given = answer === exportPath(jobId, executionId);
            assert.equal(await rule(executionId), given, `run ${index + 1}`);
            if (given) numbers.push(index + 1);
            else assert.deepEqual(answer, notFound);
          }
          return numbers;
        };
        const setOwner = (change) =>
          admin(`UPDATE cc.application_principals SET ${change} WHERE id=$1`, [
            owner.id,
          ]);
        const everyRun = [1, 2, 3, 4];
        for (const [label, change, expected] of [
          ['one of two OUs', async () => undefined, [1, 4]],
          [
            'two assignments with one OU each',
            () => addAssignment(owner.id, reads, jones),
            everyRun,
          ],
          ['NULL target OUs', () => setPaths(null), [1, 4]],
          ['no target OU', () => setPaths([]), [1, 4]],
          [
            'the whole domain',
            () => reassign(owner.assignmentId, maker, rootCollection),
            everyRun,
          ],
          // Full coverage holds no path row, so this path is in no OU of the requester.
          [
            'a platform grant',
            async () => {
              await admin(
                `INSERT INTO cc.application_grants(principal_id,action,scope)
                 VALUES($1,'devices:read','{"kind":"platform"}')`,
                [owner.id],
              );
              await setPaths(['/Closed School']);
            },
            everyRun,
          ],
          ['an old version', () => setOwner('permission_version=2'), []],
          [
            'a disabled person',
            () => setOwner('permission_version=1,enabled=false'),
            [],
          ],
        ]) {
          await change();
          await recompute(owner.id);
          assert.deepEqual(await got(), expected, label);
        }
      },
    );

    await check(
      'S5-B3 canDownload: the job page gives the answer of the file rule for a device and a user export',
      async () => {
        const bothSchools = await addCollection('S5B3 both schools', [
          ['03ph8a2z1smith', true],
          ['03ph8a2z1jones', true],
        ]);
        for (const [entity, other] of [
          ['device', 'user'],
          ['user', 'device'],
        ]) {
          const role = (name, ...actions) =>
            addRole(`S5B3 ${entity} ${name}`, actions);
          const maker = await role('maker', `${entity}s:export`);
          const reads = await role('read', `${entity}s:read`);
          const seesJobs = await role('jobs', 'jobs:read');
          const person = async (name, ...assignments) => {
            const id = await principal(`s5b3.${entity}.${name}`);
            const ids = [];
            for (const [roleId, collectionId] of assignments)
              ids.push(await addAssignment(id, roleId, collectionId));
            await recompute(id);
            return { id, assignmentId: ids[0] };
          };
          // The read action of the other entity gives A nothing.
          const a = await person(
            'a',
            [maker, bothSchools],
            [await role('other', `${other}s:read`), bothSchools],
          );
          const b = await person(
            'b',
            [reads, bothSchools],
            [seesJobs, bothSchools],
          );
          const c = await person('c', [reads, smith], [seesJobs, bothSchools]);
          const { jobId, displayId } = await createJob(
            a.id,
            1,
            `${entity}Export`,
            [smithStudents, jonesStudents],
            { targetCount: 1 },
          );
          let number = 0;
          let latest;
          const finish = async (runSubject) => {
            number += 1;
            latest = await insertExecution(jobId, {
              number,
              status: 'completed',
              finished: true,
              trigger: 'schedule',
              runSubject,
            });
          };
          const narrowed = () => reassign(a.assignmentId, maker, smith);
          for (const [label, change, answerOfA] of [
            ['the own run', () => finish(a.id), true],
            ['the own run, narrowed access', narrowed, true],
            ['the run of B, narrowed access', () => finish(b.id), false],
            [
              'the run of B, the read action in both OUs',
              () => reassign(a.assignmentId, maker, bothSchools),
              true,
            ],
            // Each other action of the entity includes the read action, so A keeps none of them.
            [
              'the own run, no read action',
              async () => {
                await finish(a.id);
                await reassign(a.assignmentId, seesJobs, bothSchools);
              },
              false,
            ],
          ]) {
            await change();
            await recompute(a.id);
            for (const [name, id, expected] of [
              ['A', a.id, answerOfA],
              ['B', b.id, true],
              ['C', c.id, false],
              ['D', auditor, false],
            ]) {
              const at = `${entity}, ${label}, ${name}`;
              assert.equal(await offered(id, displayId, entity), expected, at);
              // The file route of devices gives the same answer. The one of users comes with S5-B5.
              if (entity === 'device')
                assert.deepEqual(
                  await opened(id, displayId),
                  expected ? exportPath(jobId, latest) : notFound,
                  at,
                );
            }
          }
        }
      },
    );

    await check(
      'S3B3 no four-argument caller: the 13 callers refuse a disabled, old-version, and device-only actor on another person job',
      async () => {
        const job = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 4, action: 'annotated-location' },
        );
        await value(
          'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
          [
            requester,
            1,
            customerId,
            job.displayId,
            randomUUID(),
            'daily',
            null,
            null,
            null,
            null,
            null,
            '09:30',
            'America/New_York',
            '2026-12-01',
            null,
          ],
        );
        const unscheduled = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 4, action: 'annotated-location' },
        );
        const exportJob = await createJob(
          requester,
          1,
          'deviceExport',
          ['/Schools/Smith/Students'],
          { targetCount: 1 },
        );
        await insertExecution(exportJob.jobId, {
          status: 'queued',
          runSubject: requester,
        });
        const importJob = await createJob(
          requester,
          1,
          'deviceImportValidate',
          ['/Schools/Smith/Students'],
          { targetCount: 2 },
        );
        await insertExecution(importJob.jobId, {
          status: 'completed',
          finished: true,
          runSubject: requester,
        });
        const applyJob = await createJob(
          requester,
          1,
          'deviceImportApply',
          ['/Schools/Smith/Students'],
          { targetCount: 2 },
        );
        await insertExecution(job.jobId, {
          status: 'queued',
          runSubject: requester,
        });
        const deviceSync = await insertFullSyncJob('deviceFullSync', requester);
        const userSync = await insertFullSyncJob('userFullSync', requester);
        assert.ok(deviceSync.jobId);
        assert.ok(userSync.jobId);
        const actors = [
          { label: 'disabled', id: disabledViewer.id, version: 1 },
          { label: 'old version', id: staleViewer.id, version: 1 },
          { label: 'device only', id: techLee.id, version: 1 },
        ];
        for (const actor of actors) {
          // create_job_schedule
          await rejectSql(
            value(
              'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
              [
                actor.id,
                actor.version,
                customerId,
                unscheduled.displayId,
                randomUUID(),
                'daily',
                null,
                null,
                null,
                null,
                null,
                '09:30',
                'America/New_York',
                '2026-12-01',
                null,
              ],
            ),
            { code: '22023', detail: 'job-not-found' },
          );
          // change_job_schedule, set_job_schedule_enabled, delete_job_schedule
          await rejectSql(
            value(
              'SELECT cc.change_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
              [
                actor.id,
                actor.version,
                customerId,
                job.displayId,
                randomUUID(),
                'daily',
                null,
                null,
                null,
                null,
                null,
                '09:30',
                'America/New_York',
                '2026-12-01',
                null,
              ],
            ),
            { code: '22023', detail: 'job-not-found' },
          );
          await rejectSql(
            value(
              'SELECT cc.set_job_schedule_enabled($1,$2,$3,$4,$5,$6) AS result',
              [
                actor.id,
                actor.version,
                customerId,
                job.displayId,
                false,
                randomUUID(),
              ],
            ),
            { code: '22023', detail: 'job-not-found' },
          );
          await rejectSql(
            value('SELECT cc.delete_job_schedule($1,$2,$3,$4,$5) AS result', [
              actor.id,
              actor.version,
              customerId,
              job.displayId,
              randomUUID(),
            ]),
            { code: '22023', detail: 'job-not-found' },
          );
          // read_job_schedule
          await rejectSql(
            value('SELECT cc.read_job_schedule($1,$2,$3,$4) AS result', [
              actor.id,
              actor.version,
              customerId,
              job.displayId,
            ]),
            { code: '22023', detail: 'job-not-found' },
          );
          // request_job_execution_cancel
          await rejectSql(
            value(
              'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
              [
                actor.id,
                actor.version,
                customerId,
                job.displayId,
                randomUUID(),
              ],
            ),
            { detail: 'job-not-found' },
          );
          // read_export_execution
          assert.equal(
            await value(
              'SELECT cc.read_export_execution($1,$2,$3,$4,NULL) AS result',
              [actor.id, actor.version, customerId, exportJob.displayId],
            ),
            null,
          );
          // read_import_job
          assert.equal(
            await value('SELECT cc.read_import_job($1,$2,$3,$4) AS result', [
              actor.id,
              actor.version,
              customerId,
              importJob.displayId,
            ]),
            null,
          );
          // lock_import_plan, execute_import_plan, cancel_import_plan
          for (const [text, params] of [
            [
              'SELECT cc.lock_import_plan($1,$2,$3,$4,$5,$6,$7::text[]) AS result',
              [
                actor.id,
                actor.version,
                customerId,
                importJob.jobId,
                randomUUID(),
                1,
                ['devices:read'],
              ],
            ],
            [
              'SELECT cc.execute_import_plan($1,$2,$3,$4,$5,$6,$7::text[],$8) AS result',
              [
                actor.id,
                actor.version,
                customerId,
                importJob.jobId,
                randomUUID(),
                1,
                ['devices:read'],
                applyJob.jobId,
              ],
            ],
            [
              'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
              [
                actor.id,
                actor.version,
                customerId,
                importJob.jobId,
                randomUUID(),
                1,
              ],
            ],
          ]) {
            assert.deepEqual(await value(text, params), {
              outcome: 'not-found',
            });
          }
          // visible_device_sync and visible_user_sync, called as their owner because the runtime
          // reaches them only through the read functions.
          assert.equal(
            (
              await adminRow(
                'SELECT cc.visible_device_sync($1,$2,$3) AS result',
                [actor.id, actor.version, customerId],
              )
            ).result.failure,
            null,
          );
          assert.equal(
            (
              await adminRow(
                'SELECT cc.visible_user_sync($1,$2,$3) AS result',
                [actor.id, actor.version, customerId],
              )
            ).result.failure,
            null,
          );
        }
        // The device-only viewer holds devices:read over Smith and reaches read_device_sync; its
        // failure stays hidden because the sync job has no recorded paths and it is not the
        // requester. The requester reads both failures and Audit sees every job.
        assert.equal(
          (
            await value('SELECT cc.read_device_sync($1,1) AS result', [
              techLee.id,
            ])
          ).failure,
          null,
        );
        await rejectSql(
          value('SELECT cc.read_device_sync($1,1) AS result', [auditor]),
          { code: '42501' },
        );
        assert.equal(
          (
            await value('SELECT cc.read_device_sync($1,1) AS result', [
              requester,
            ])
          ).failure,
          'network-failure',
        );
        assert.equal(
          (await value('SELECT cc.read_user_sync($1,1) AS result', [requester]))
            .failure,
          'network-failure',
        );
        assert.equal(
          (
            await adminRow('SELECT cc.visible_device_sync($1,1,$2) AS result', [
              auditor,
              customerId,
            ])
          ).result.failure,
          'network-failure',
        );
      },
    );

    await check(
      'S3B3 the cancel rule: visible, then requester or the cancel permission by scope, then the state',
      async () => {
        const job = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 4, action: 'annotated-location' },
        );
        const execution = await insertExecution(job.jobId, {
          status: 'queued',
          runSubject: requester,
        });
        // A requester cancels its job.
        const byRequester = await value(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [requester, 1, customerId, job.displayId, randomUUID()],
        );
        assert.equal(byRequester.outcome, 'requested');
        assert.equal(
          (
            await adminRow(
              'SELECT cancel_requested_by FROM cc.job_executions WHERE execution_id=$1',
              [execution],
            )
          ).cancel_requested_by,
          requester,
        );
        // A scoped manager with jobs:manage over the job paths cancels another person's job.
        const managerJob = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 4, action: 'annotated-location' },
        );
        await insertExecution(managerJob.jobId, {
          status: 'queued',
          runSubject: requester,
        });
        for (const [label, actor] of [
          ['scoped manager', smithManager.id],
          ['root manager', rootManager.id],
          ['Asset Super Admin', superAdmin],
          ['grant manager', grantManager],
          ['platform admin', platformAdmin],
        ]) {
          const fresh = await createJob(
            requester,
            1,
            'deviceUpdate',
            ['/Schools/Smith/Students'],
            { targetCount: 4, action: 'annotated-location' },
          );
          const freshExecution = await insertExecution(fresh.jobId, {
            status: 'queued',
            runSubject: requester,
          });
          const answer = await value(
            'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
            [actor, 1, customerId, fresh.displayId, randomUUID()],
          );
          assert.equal(answer.outcome, 'requested', `${label} cancels`);
          assert.equal(
            (
              await adminRow(
                'SELECT cancel_requested_by FROM cc.job_executions WHERE execution_id=$1',
                [freshExecution],
              )
            ).cancel_requested_by,
            actor,
            `${label} recorded`,
          );
        }
        // Read-only, Audit, and another school see the job and are not permitted; a person who
        // does not see it gets job-not-found. Each refusal leaves the execution, the security
        // events, and the publications unchanged.
        const managerExecutionBefore = await adminRow(
          'SELECT status,cancel_requested_at,cancel_requested_by FROM cc.job_executions WHERE job_id=$1 ORDER BY number DESC LIMIT 1',
          [managerJob.jobId],
        );
        const managerEventsBefore = (
          await adminRow(
            'SELECT count(*)::int AS count FROM cc.security_events WHERE target_id=$1',
            [managerJob.jobId],
          )
        ).count;
        const managerPublicationsBefore = (
          await adminRow(
            'SELECT count(*)::int AS count FROM cc.job_publications WHERE job_id=$1',
            [managerJob.jobId],
          )
        ).count;
        for (const actor of [
          smithViewer.id,
          everySchool.id,
          leadDiaz.id,
          smithReader.id,
          auditor,
        ]) {
          await rejectSql(
            value(
              'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
              [actor, 1, customerId, managerJob.displayId, randomUUID()],
            ),
            { detail: 'cancel-not-permitted' },
          );
        }
        for (const actor of [
          techLee.id,
          jonesViewer.id,
          disabledViewer.id,
          staleViewer.id,
          unknownViewer,
        ]) {
          await rejectSql(
            value(
              'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
              [actor, 1, customerId, managerJob.displayId, randomUUID()],
            ),
            { detail: 'job-not-found' },
          );
        }
        assert.deepEqual(
          await adminRow(
            'SELECT status,cancel_requested_at,cancel_requested_by FROM cc.job_executions WHERE job_id=$1 ORDER BY number DESC LIMIT 1',
            [managerJob.jobId],
          ),
          managerExecutionBefore,
        );
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.security_events WHERE target_id=$1',
              [managerJob.jobId],
            )
          ).count,
          managerEventsBefore,
        );
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS count FROM cc.job_publications WHERE job_id=$1',
              [managerJob.jobId],
            )
          ).count,
          managerPublicationsBefore,
        );
        // Equal refusals for an unknown display ID and an unseen job.
        const unknownError = await value(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [requester, 1, customerId, 'UPD-999999', randomUUID()],
        ).catch((error) => error);
        const unseenError = await value(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [jonesViewer.id, 1, customerId, managerJob.displayId, randomUUID()],
        ).catch((error) => error);
        assert.equal(unknownError.code, unseenError.code);
        assert.equal(unknownError.message, unseenError.message);
        assert.equal(unknownError.detail, unseenError.detail);
        assert.equal(unseenError.detail, 'job-not-found');
        // The state order: no execution is nothing-to-stop; a started Sheet is nothing-to-stop;
        // a repeat is repeated; a finished execution is job-finished. An authority refusal
        // precedes the state.
        const noExecution = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 4, action: 'annotated-location' },
        );
        await rejectSql(
          value(
            'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
            [
              smithViewer.id,
              1,
              customerId,
              noExecution.displayId,
              randomUUID(),
            ],
          ),
          { detail: 'cancel-not-permitted' },
        );
        await rejectSql(
          value(
            'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
            [requester, 1, customerId, noExecution.displayId, randomUUID()],
          ),
          { detail: 'nothing-to-stop' },
        );
        const sheetJob = await createJob(
          requester,
          1,
          'deviceExport',
          ['/Schools/Smith/Students'],
          { targetCount: 1 },
        );
        const sheetExecution = await insertExecution(sheetJob.jobId, {
          status: 'running',
          runSubject: requester,
        });
        await admin(
          `INSERT INTO cc.job_execution_steps(execution_id,step_name,position,status)
           VALUES($1,'writeSheet',0,'running')`,
          [sheetExecution],
        );
        await rejectSql(
          value(
            'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
            [requester, 1, customerId, sheetJob.displayId, randomUUID()],
          ),
          { detail: 'nothing-to-stop' },
        );
        const repeatJob = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 4, action: 'annotated-location' },
        );
        await insertExecution(repeatJob.jobId, {
          status: 'queued',
          runSubject: requester,
        });
        const firstCancel = await value(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [requester, 1, customerId, repeatJob.displayId, randomUUID()],
        );
        assert.equal(firstCancel.outcome, 'requested');
        const repeated = await value(
          'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
          [requester, 1, customerId, repeatJob.displayId, randomUUID()],
        );
        assert.deepEqual(repeated, {
          outcome: 'repeated',
          executionId: firstCancel.executionId,
        });
        const finishedJob = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 4, action: 'annotated-location' },
        );
        await insertExecution(finishedJob.jobId, {
          status: 'completed',
          finished: true,
          runSubject: requester,
        });
        await rejectSql(
          value(
            'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
            [requester, 1, customerId, finishedJob.displayId, randomUUID()],
          ),
          { detail: 'job-finished' },
        );
        // A job type with a NULL cancel permission admits the requester only. Migration 084
        // makes the column nullable; the type is set to NULL for this check and restored.
        await admin(
          "UPDATE cc.job_type_kinds SET cancel_permission=NULL WHERE type='deviceUpdate'",
        );
        try {
          const nullPermissionJob = await createJob(
            requester,
            1,
            'deviceUpdate',
            ['/Schools/Smith/Students'],
            { targetCount: 4, action: 'annotated-location' },
          );
          await insertExecution(nullPermissionJob.jobId, {
            status: 'queued',
            runSubject: requester,
          });
          await rejectSql(
            value(
              'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
              [
                smithManager.id,
                1,
                customerId,
                nullPermissionJob.displayId,
                randomUUID(),
              ],
            ),
            { detail: 'cancel-not-permitted' },
          );
          const nullRequester = await value(
            'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
            [
              requester,
              1,
              customerId,
              nullPermissionJob.displayId,
              randomUUID(),
            ],
          );
          assert.equal(nullRequester.outcome, 'requested');
        } finally {
          await admin(
            "UPDATE cc.job_type_kinds SET cancel_permission='jobs:manage' WHERE type='deviceUpdate'",
          );
        }
        // The removed job and the job without a type are job-not-found to the requester too.
        await admin(
          'UPDATE cc.jobs SET deleted_at=clock_timestamp(),deleted_by=$2 WHERE job_id=$1',
          [managerJob.jobId, platformAdmin],
        );
        await rejectSql(
          value(
            'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
            [requester, 1, customerId, managerJob.displayId, randomUUID()],
          ),
          { detail: 'job-not-found' },
        );
        causalSequence += 1;
        const noTypeId = randomUUID();
        await admin(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
             requested_by,generation,correlation_id,target_org_unit_paths,target_count)
             VALUES($1,$2,$3,'device-update','devices','device','accepted',$4,$5,$6,
               ARRAY['/Schools/Smith/Students'],1)`,
          [
            noTypeId,
            `UPD-${causalSequence}`,
            customerId,
            requester,
            generation,
            randomUUID(),
          ],
        );
        jobs.push(noTypeId);
        await rejectSql(
          value(
            'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
            [requester, 1, customerId, `UPD-${causalSequence}`, randomUUID()],
          ),
          { detail: 'job-not-found' },
        );
        // canCancel equality with the cancel answer for a visible job.
        const canCancel = (actor, requestedBy, paths) =>
          value(
            "SELECT cc.job_in_view(cc.job_viewer($1::uuid,1,ARRAY['jobs:manage']),$2::uuid,$3::text[]) AS result",
            [actor, requestedBy, paths],
          );
        for (const [label, actor, expected] of [
          ['scoped manager', smithManager.id, true],
          ['viewer with jobs:read', smithViewer.id, false],
          ['Audit', auditor, false],
          ['requester', requester, true],
        ]) {
          const fresh = await createJob(
            requester,
            1,
            'deviceUpdate',
            ['/Schools/Smith/Students'],
            { targetCount: 4, action: 'annotated-location' },
          );
          await insertExecution(fresh.jobId, {
            status: 'queued',
            runSubject: requester,
          });
          const expression = await canCancel(actor, requester, [
            '/Schools/Smith/Students',
          ]);
          assert.equal(expression, expected, `${label} canCancel expression`);
          if (expression) {
            const answer = await value(
              'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
              [actor, 1, customerId, fresh.displayId, randomUUID()],
            );
            assert.equal(answer.outcome, 'requested', `${label} cancels`);
          } else {
            await rejectSql(
              value(
                'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
                [actor, 1, customerId, fresh.displayId, randomUUID()],
              ),
              { detail: 'cancel-not-permitted' },
            );
          }
        }
        assert.ok(execution);
      },
    );

    await check(
      'S3B3 the four schedule writers give equal refusals for an unknown job and an unseen job',
      async () => {
        const job = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 4, action: 'annotated-location' },
        );
        await value(
          'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
          [
            requester,
            1,
            customerId,
            job.displayId,
            randomUUID(),
            'daily',
            null,
            null,
            null,
            null,
            null,
            '09:30',
            'America/New_York',
            '2026-12-01',
            null,
          ],
        );
        const calls = [
          [
            'create_job_schedule',
            (displayId) =>
              value(
                'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
                [
                  jonesViewer.id,
                  1,
                  customerId,
                  displayId,
                  randomUUID(),
                  'daily',
                  null,
                  null,
                  null,
                  null,
                  null,
                  '09:30',
                  'America/New_York',
                  '2026-12-01',
                  null,
                ],
              ),
          ],
          [
            'change_job_schedule',
            (displayId) =>
              value(
                'SELECT cc.change_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
                [
                  jonesViewer.id,
                  1,
                  customerId,
                  displayId,
                  randomUUID(),
                  'daily',
                  null,
                  null,
                  null,
                  null,
                  null,
                  '09:30',
                  'America/New_York',
                  '2026-12-01',
                  null,
                ],
              ),
          ],
          [
            'set_job_schedule_enabled',
            (displayId) =>
              value(
                'SELECT cc.set_job_schedule_enabled($1,$2,$3,$4,$5,$6) AS result',
                [jonesViewer.id, 1, customerId, displayId, false, randomUUID()],
              ),
          ],
          [
            'delete_job_schedule',
            (displayId) =>
              value('SELECT cc.delete_job_schedule($1,$2,$3,$4,$5) AS result', [
                jonesViewer.id,
                1,
                customerId,
                displayId,
                randomUUID(),
              ]),
          ],
        ];
        for (const [label, call] of calls) {
          const unknownError = await call('UPD-999999').catch((error) => error);
          const unseenError = await call(job.displayId).catch((error) => error);
          assert.equal(unknownError.code, unseenError.code, `${label} code`);
          assert.equal(
            unknownError.message,
            unseenError.message,
            `${label} message`,
          );
          assert.equal(
            unknownError.detail,
            unseenError.detail,
            `${label} detail`,
          );
          assert.equal(
            unseenError.detail,
            'job-not-found',
            `${label} detail value`,
          );
        }
      },
    );

    await check(
      'S3B3 a save that narrows the manager while cancel waits on the job row commits, and the writer answers job-not-found and writes nothing',
      async () => {
        const raceRole = await addRole('S3B3 Cancel Race Role', [
          'jobs:manage',
        ]);
        const raceCollection = await addCollection(
          'S3B3 Cancel Race Collection',
          [['03ph8a2z1smith', true]],
        );
        const raceManager = await assignee(
          'cancel-race-manager',
          raceRole,
          raceCollection,
        );
        const job = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 4, action: 'annotated-location' },
        );
        const executionId = await insertExecution(job.jobId, {
          status: 'queued',
          runSubject: requester,
        });
        const before = await adminRow(
          'SELECT revision,changed_at,cancel_requested_at,cancel_requested_by FROM cc.jobs WHERE job_id=$1',
          [job.jobId],
        );
        const eventsBefore = (
          await adminRow(
            "SELECT count(*)::int AS count FROM cc.security_events WHERE event='job-cancel-requested' AND target_id=$1",
            [job.jobId],
          )
        ).count;
        await admin('BEGIN');
        let pending;
        try {
          await adminRow(
            'SELECT job_id FROM cc.jobs WHERE job_id=$1 FOR UPDATE',
            [job.jobId],
          );
          const pid = (await second.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          pending = second
            .query(
              'SELECT cc.request_job_execution_cancel($1,$2,$3,$4,$5) AS result',
              [raceManager.id, 1, customerId, job.displayId, randomUUID()],
            )
            .catch((error) => error);
          let blocked = false;
          for (let index = 0; index < 200; index += 1) {
            const row = await adminRow(
              'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked',
              [pid, (await admin('SELECT pg_backend_pid() AS pid'))[0].pid],
            );
            if (row.blocked) {
              blocked = true;
              break;
            }
            await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
          }
          assert.equal(blocked, true, 'the cancel did not wait on the job row');
          await saveRole(raceRole, 1, 'S3B3 Cancel Race Role', [
            'devices:read',
          ]);
        } finally {
          await admin('COMMIT');
          await pending?.catch(() => undefined);
        }
        const failure = await pending;
        assert.equal(failure.detail, 'job-not-found');
        const after = await adminRow(
          'SELECT revision,changed_at,cancel_requested_at,cancel_requested_by FROM cc.jobs WHERE job_id=$1',
          [job.jobId],
        );
        assert.deepEqual(after, before);
        assert.equal(
          (
            await adminRow(
              'SELECT cancel_requested_at,cancel_requested_by FROM cc.job_executions WHERE execution_id=$1',
              [executionId],
            )
          ).cancel_requested_at,
          null,
        );
        assert.equal(
          (
            await adminRow(
              "SELECT count(*)::int AS count FROM cc.security_events WHERE event='job-cancel-requested' AND target_id=$1",
              [job.jobId],
            )
          ).count,
          eventsBefore,
        );
      },
    );

    await check(
      'S3B3 cc.abandon_job keeps a job of another person, and the three import plan functions answer not-found to a manager who is not the requester',
      async () => {
        const pending = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 4, action: 'annotated-location' },
        );
        const abandoned = await value(
          'SELECT cc.abandon_job($1,$2,$3,$4) AS result',
          [smithManager.id, 1, customerId, pending.jobId],
        );
        assert.deepEqual(abandoned, { outcome: 'kept' });
        assert.equal(
          (
            await adminRow('SELECT deleted_at FROM cc.jobs WHERE job_id=$1', [
              pending.jobId,
            ])
          ).deleted_at,
          null,
        );
        const importJob = await createJob(
          requester,
          1,
          'deviceImportValidate',
          ['/Schools/Smith/Students'],
          { targetCount: 2 },
        );
        const applyJob = await createJob(
          requester,
          1,
          'deviceImportApply',
          ['/Schools/Smith/Students'],
          { targetCount: 2 },
        );
        const execution = await insertExecution(importJob.jobId, {
          status: 'completed',
          finished: true,
          runSubject: requester,
        });
        assert.ok(execution);
        // The Smith manager sees the job through cc.job_visible.
        assert.equal(
          await visible(smithManager.id, 1, requester, [
            '/Schools/Smith/Students',
          ]),
          true,
        );
        // read_import_job follows the paths: Smith sees the job, Jones gets null, Audit sees it.
        const smithRead = await value(
          'SELECT cc.read_import_job($1,$2,$3,$4) AS result',
          [smithViewer.id, 1, customerId, importJob.displayId],
        );
        assert.equal(smithRead?.visible, true);
        const jonesRead = await value(
          'SELECT cc.read_import_job($1,$2,$3,$4) AS result',
          [jonesViewer.id, 1, customerId, importJob.displayId],
        );
        assert.equal(jonesRead, null);
        const auditRead = await value(
          'SELECT cc.read_import_job($1,$2,$3,$4) AS result',
          [auditor, 1, customerId, importJob.displayId],
        );
        assert.equal(auditRead?.visible, true);
        // A manager who is not the requester gets not-found from each of the three plan calls.
        for (const [text, params] of [
          [
            'SELECT cc.lock_import_plan($1,$2,$3,$4,$5,$6,$7::text[]) AS result',
            [
              smithManager.id,
              1,
              customerId,
              importJob.jobId,
              randomUUID(),
              1,
              ['devices:read'],
            ],
          ],
          [
            'SELECT cc.execute_import_plan($1,$2,$3,$4,$5,$6,$7::text[],$8) AS result',
            [
              smithManager.id,
              1,
              customerId,
              importJob.jobId,
              randomUUID(),
              1,
              ['devices:read'],
              applyJob.jobId,
            ],
          ],
          [
            'SELECT cc.cancel_import_plan($1,$2,$3,$4,$5,$6) AS result',
            [smithManager.id, 1, customerId, importJob.jobId, randomUUID(), 1],
          ],
        ]) {
          assert.deepEqual(await value(text, params), { outcome: 'not-found' });
        }
      },
    );

    await check(
      'S3B4 each person that a NULL path list admits passes the five-argument form for a job of each kind',
      async () => {
        const people = [
          ['requester', requester],
          ['lead.diaz', leadDiaz.id],
          ['smith.viewer', smithViewer.id],
          ['every.school', everySchool.id],
          ['root.reader', rootReader.id],
          ['root.manager', rootManager.id],
          ['two.halves', twoHalves],
          ['tech.lee', techLee.id],
          ['smith.manager', smithManager.id],
          ['smith.reader', smithReader.id],
          ['jones.viewer', jonesViewer.id],
          ['platform admin', platformAdmin],
          ['grant manager', grantManager],
          ['platform reader', platformReader],
          ['audit', auditor],
          ['asset super admin', superAdmin],
          ['scoped requester', scopedRequester.id],
          ['disabled viewer', disabledViewer.id],
          ['stale viewer', staleViewer.id],
          ['unknown viewer', unknownViewer],
        ];
        const kinds = await admin(
          'SELECT type FROM cc.job_type_kinds ORDER BY type',
        );
        assert.ok(kinds.length >= 10);
        for (const { type } of kinds) {
          const action =
            type === 'deviceCommand'
              ? 'reboot'
              : ['deviceUpdate', 'deviceStatus'].includes(type)
                ? 'annotated-location'
                : type === 'userAccountAction'
                  ? 'suspend'
                  : type === 'userPasswordReset'
                    ? 'reset-password'
                    : null;
          const actor = ['deviceChangeReport', 'userChangeReport'].includes(
            type,
          )
            ? auditor
            : requester;
          const paths =
            type.startsWith('user') ||
            type === 'deviceImportValidate' ||
            type === 'deviceFullSync' ||
            type === 'orgUnitSync'
              ? null
              : ['/Schools/Smith/Students'];
          const reportType = [
            'deviceChangeReport',
            'userChangeReport',
          ].includes(type);
          const job = reportType
            ? await insertReportJob(actor, type)
            : await createJob(actor, 1, type, paths, {
                targetCount: type === 'deviceExport' ? 1 : null,
                action,
              });
          const requestedBy = actor;
          for (const [label, person] of people) {
            const nullPaths = await value(
              'SELECT cc.job_visible($1::uuid,$2::integer,$3::text,$4::uuid,NULL::text[]) AS result',
              [person, 1, customerId, requestedBy],
            );
            const modern = await visible(person, 1, requestedBy, paths);
            assert.ok(
              typeof modern === 'boolean',
              `${label} answers a boolean for ${type}`,
            );
            if (nullPaths === true)
              assert.equal(
                modern,
                true,
                `${label} admitted with NULL paths for ${type} passes the recorded paths`,
              );
          }
        }
      },
    );

    // ---------------------------------------------------------------------------------------
    // S3-B4: the production API classes read through the one visibility rule.
    // ---------------------------------------------------------------------------------------
    await check(
      'S3B4 the production read classes, canCancel, and canManage use the job view for every row',
      async () => {
        const sessionOf = (
          actorId,
          coverage = [],
          grants = [],
          version = 1,
        ) => ({
          identity: {
            id: actorId,
            displayName: 'S3B4 Person',
            permissions: ['identity:read'],
            permissionVersion: version,
            grants,
            assetCoverage: coverage.map(([action, value]) => ({
              action,
              coverage: value,
            })),
            scopeRevision: 1,
            preferences: { theme: 'light', navigationCollapsed: false },
          },
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          csrfToken: 'a'.repeat(64),
        });
        const platformAudit = [
          { action: 'audit:read', scope: { kind: 'platform' } },
        ];
        const requesterSession = sessionOf(requester, [
          ['devices:read', 'all'],
          ['devices:export', 'all'],
        ]);
        const smithManagerSession = sessionOf(smithManager.id, [
          ['jobs:read', 'scoped'],
          ['jobs:manage', 'scoped'],
        ]);
        const smithReaderSession = sessionOf(smithReader.id, [
          ['jobs:read', 'scoped'],
        ]);
        const smithSession = sessionOf(smithViewer.id, [
          ['jobs:read', 'scoped'],
        ]);
        const leadSession = sessionOf(leadDiaz.id, [['jobs:read', 'scoped']]);
        const jonesSession = sessionOf(jonesViewer.id, [
          ['jobs:read', 'scoped'],
        ]);
        const rootReaderSession = sessionOf(rootReader.id, [
          ['jobs:read', 'scoped'],
        ]);
        const rootManagerSession = sessionOf(rootManager.id, [
          ['jobs:read', 'scoped'],
          ['jobs:manage', 'scoped'],
        ]);
        const grantManagerSession = sessionOf(grantManager, [
          ['jobs:read', 'all'],
          ['jobs:manage', 'all'],
        ]);
        const platformReaderSession = sessionOf(platformReader, [
          ['jobs:read', 'all'],
        ]);
        const platformAdminSession = sessionOf(platformAdmin, [
          ['jobs:read', 'all'],
          ['jobs:manage', 'all'],
        ]);
        const superAdminSession = sessionOf(superAdmin, [
          ['jobs:read', 'all'],
          ['jobs:manage', 'all'],
        ]);
        const auditorSession = sessionOf(auditor, [], platformAudit);
        const disabledSession = sessionOf(disabledViewer.id, [
          ['jobs:read', 'scoped'],
        ]);
        const staleSession = sessionOf(staleViewer.id, [
          ['jobs:read', 'scoped'],
        ]);

        const statements = [];
        const connection = {
          query: (text, values) => {
            statements.push(String(text));
            return runtime.query(text, values);
          },
        };
        const database = {
          connection,
          transaction: async (run) => {
            await connection.query('BEGIN');
            try {
              const answer = await run(connection);
              await connection.query('COMMIT');
              return answer;
            } catch (error) {
              await connection.query('ROLLBACK');
              throw error;
            }
          },
        };
        const storeReads = [];
        const store = async () => ({
          async readJson(path) {
            storeReads.push(String(path));
            return {
              data: {
                devices: [{ 'device-1': {} }],
                recorded: {
                  'device-1': {
                    orgUnitPath: '/Schools/Smith/Students',
                    serialNumber: 'SN-1',
                  },
                },
              },
            };
          },
          async exists() {
            return true;
          },
          async size() {
            return 5;
          },
          async openRead() {
            return (async function* stream() {
              yield Buffer.from('hello');
            })();
          },
        });
        const jobsApi = new Jobs(database, { location: '/s3b4', store });
        const panel = new JobDetailReads({
          database,
          location: '/s3b4',
          store,
        });
        const scheduleReads = new JobScheduleReads(database, () => new Date());
        const scheduling = new JobSchedulesService(
          {
            deployment: {
              phase: 3,
              services: { kestra: true },
              artifacts: { location: '/s3b4' },
            },
          },
          database,
          () => new Date(),
          {
            deleteScheduleFlow: async () => undefined,
            putScheduleFlow: async () => undefined,
            deployJobFlows: async () => undefined,
            deployDetailExpiryFlow: async () => undefined,
            scheduleFlowMatches: async () => false,
          },
          store,
        );
        const cancel = new JobExecutionCancel({ database, jobs: jobsApi });
        const route = new JobRouteSwitch({
          jobs: jobsApi,
          reads: { activity: (s, c) => panel.activity(s, c) },
          executionCancel: cancel,
        });
        const devicesService = new DevicesService({ connection }, {}, {}, {});
        const failureOf = async (body) => {
          try {
            await body();
            assert.fail('expected an HTTP error');
          } catch (error) {
            if (error instanceof assert.AssertionError) throw error;
            return {
              status:
                typeof error?.getStatus === 'function'
                  ? error.getStatus()
                  : null,
              body:
                typeof error?.getResponse === 'function'
                  ? error.getResponse()
                  : null,
            };
          }
        };

        // Fixtures: a visible Smith job, a hidden Jones job, an unseen-path job, a NULL-path
        // job, an empty-path job, a removed job, and the validation plan target.
        const smithJob = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 2, action: 'annotated-location' },
        );
        const jonesJob = await createJob(
          grantManager,
          1,
          'deviceUpdate',
          ['/Schools/Jones/Students'],
          { targetCount: 2, action: 'annotated-location' },
        );
        const outsideJob = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students', '/Schools/Jones/Students'],
          { targetCount: 2, action: 'annotated-location' },
        );
        const nullPathsJob = await createJob(
          requester,
          1,
          'deviceUpdate',
          null,
          { targetCount: 2, action: 'annotated-location' },
        );
        const emptyPathsJob = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 2, action: 'annotated-location' },
        );
        await admin(
          'UPDATE cc.jobs SET target_org_unit_paths=ARRAY[]::text[] WHERE job_id=$1',
          [emptyPathsJob.jobId],
        );
        const removedJob = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 2, action: 'annotated-location' },
        );
        await admin(
          'UPDATE cc.jobs SET deleted_at=clock_timestamp(),deleted_by=$2 WHERE job_id=$1',
          [removedJob.jobId, platformAdmin],
        );
        await insertExecution(smithJob.jobId, {
          status: 'running',
          runSubject: requester,
        });
        await insertExecution(jonesJob.jobId, {
          status: 'running',
          runSubject: grantManager,
        });
        const applyJob = await createJob(
          requester,
          1,
          'deviceImportApply',
          ['/Schools/Smith/Students'],
          { targetCount: 1 },
        );

        // The list, its count, the requesters, the activity panel, and the schedule list resolve
        // the viewer once in a MATERIALIZED CTE for every statement that tests job rows.
        statements.length = 0;
        const smithList = await jobsApi.list(
          smithSession,
          customerId,
          {},
          undefined,
          50,
        );
        const listStatements = statements.filter((text) =>
          text.includes('FROM cc.jobs j'),
        );
        assert.equal(
          listStatements.length,
          2,
          'list count and page statements',
        );
        for (const text of listStatements) {
          assert.equal((text.match(/cc\.job_viewer\(/g) ?? []).length, 1);
          assert.match(text, /job_viewer AS MATERIALIZED/);
          assert.match(text, /CROSS JOIN job_viewer/);
        }
        assert.equal(
          smithList.jobs.some((job) => job.displayId === smithJob.displayId),
          true,
        );
        for (const hidden of [
          jonesJob,
          outsideJob,
          nullPathsJob,
          emptyPathsJob,
          removedJob,
        ]) {
          assert.equal(
            smithList.jobs.some((job) => job.displayId === hidden.displayId),
            false,
            `list hides ${hidden.displayId}`,
          );
        }
        for (const hidden of [
          jonesJob,
          outsideJob,
          nullPathsJob,
          emptyPathsJob,
          removedJob,
        ]) {
          const filtered = await jobsApi.list(
            smithSession,
            customerId,
            { jobId: hidden.displayId },
            undefined,
            50,
          );
          assert.equal(filtered.jobs.length, 0);
          assert.equal(filtered.matching, 0);
        }
        const unknownFiltered = await jobsApi.list(
          smithSession,
          customerId,
          { jobId: 'UPD-999999' },
          undefined,
          50,
        );
        assert.equal(unknownFiltered.jobs.length, 0);
        assert.equal(
          unknownFiltered.matching,
          0,
          'an unknown job ID filter matches no job',
        );
        const smithFiltered = await jobsApi.list(
          smithSession,
          customerId,
          { jobId: smithJob.displayId },
          undefined,
          50,
        );
        assert.equal(smithFiltered.matching, 1);
        const twoHalvesSession = sessionOf(twoHalves, [
          ['jobs:read', 'scoped'],
        ]);
        assert.equal(
          await jobsApi.visible(twoHalvesSession, customerId, outsideJob.jobId),
          false,
          'two assignments that cover the paths only together do not pass the API visible read',
        );
        assert.equal(
          await jobsApi.visible(twoHalvesSession, customerId, smithJob.jobId),
          true,
          'one Smith assignment covers the Smith job',
        );
        assert.equal(
          await jobsApi.visible(twoHalvesSession, customerId, jonesJob.jobId),
          true,
          'one Jones assignment covers the Jones job',
        );
        assert.equal(
          await jobsApi.header(
            twoHalvesSession,
            customerId,
            outsideJob.displayId,
          ),
          undefined,
          'the mixed-path job header is hidden from two half assignments',
        );
        const twoHalvesList = await jobsApi.list(
          twoHalvesSession,
          customerId,
          { jobId: outsideJob.jobId },
          undefined,
          50,
        );
        assert.equal(
          twoHalvesList.matching,
          0,
          'the mixed-path job is hidden from the list for two half assignments',
        );
        assert.equal(twoHalvesList.jobs.length, 0);
        assert.equal(smithFiltered.jobs[0]?.displayId, smithJob.displayId);
        const leadList = await jobsApi.list(
          leadSession,
          customerId,
          {},
          undefined,
          50,
        );
        assert.ok(leadList.matching >= 4, 'lead sees both schools');
        assert.equal(
          leadList.jobs.some((job) => job.displayId === jonesJob.displayId),
          true,
        );

        statements.length = 0;
        const smithRequesters = await jobsApi.requesters(
          smithSession,
          customerId,
          '',
          20,
        );
        const requesterStatements = statements.filter((text) =>
          text.includes('FROM cc.jobs j'),
        );
        assert.equal(requesterStatements.length, 1);
        assert.equal(
          (requesterStatements[0].match(/cc\.job_viewer\(/g) ?? []).length,
          1,
        );
        assert.match(requesterStatements[0], /job_viewer AS MATERIALIZED/);
        assert.deepEqual(
          smithRequesters.requesters.map((person) => person.id),
          [requester],
        );
        const leadRequesters = await jobsApi.requesters(
          leadSession,
          customerId,
          '',
          20,
        );
        assert.deepEqual(
          new Set(leadRequesters.requesters.map((person) => person.id)),
          new Set([requester, grantManager]),
        );

        statements.length = 0;
        const smithActivity = await panel.activity(smithSession, customerId);
        const activityStatements = statements.filter((text) =>
          text.includes('FROM cc.jobs j'),
        );
        assert.equal(activityStatements.length, 7);
        for (const text of activityStatements) {
          assert.equal((text.match(/cc\.job_viewer\(/g) ?? []).length, 1);
          assert.match(text, /job_viewer AS MATERIALIZED/);
          assert.match(text, /CROSS JOIN job_viewer/);
        }
        assert.equal(smithActivity.running.count, 1);
        assert.equal(
          smithActivity.running.jobs[0]?.displayId,
          smithJob.displayId,
        );
        assert.equal(
          JSON.stringify(smithActivity).includes(jonesJob.displayId),
          false,
        );
        const leadActivity = await panel.activity(leadSession, customerId);
        assert.equal(leadActivity.running.count, 2);
        assert.equal(
          leadActivity.running.jobs.some(
            (job) => job.displayId === jonesJob.displayId,
          ),
          true,
        );
        const jonesActivity = await panel.activity(jonesSession, customerId);
        assert.equal(jonesActivity.running.count, 1);
        assert.equal(
          jonesActivity.running.jobs[0]?.displayId,
          jonesJob.displayId,
        );

        // Detail, executions, targets, header, planJobs, and operations give visible rows and
        // the same job-not-found for a hidden, removed, and unknown ID.
        const smithDetail = await jobsApi.detail(
          smithSession,
          customerId,
          smithJob.displayId,
        );
        assert.equal(smithDetail.displayId, smithJob.displayId);
        assert.equal(smithDetail.canCancel, false);
        assert.equal(
          (
            await jobsApi.detail(
              requesterSession,
              customerId,
              smithJob.displayId,
            )
          ).canCancel,
          true,
        );
        assert.equal(
          (
            await jobsApi.detail(
              smithManagerSession,
              customerId,
              smithJob.displayId,
            )
          ).canCancel,
          true,
        );
        for (const [label, session] of [
          ['smith reader', smithReaderSession],
          ['Audit', auditorSession],
          ['root reader', rootReaderSession],
          ['platform reader', platformReaderSession],
          ['lead', leadSession],
        ]) {
          assert.equal(
            (await jobsApi.detail(session, customerId, smithJob.displayId))
              .canCancel,
            false,
            `${label} cannot cancel`,
          );
        }
        assert.equal(
          (
            await jobsApi.detail(
              superAdminSession,
              customerId,
              smithJob.displayId,
            )
          ).canCancel,
          true,
        );
        const hiddenDetail = await failureOf(() =>
          jobsApi.detail(smithSession, customerId, jonesJob.displayId),
        );
        const removedDetail = await failureOf(() =>
          jobsApi.detail(smithSession, customerId, removedJob.displayId),
        );
        const unknownDetail = await failureOf(() =>
          jobsApi.detail(smithSession, customerId, 'UPD-999999'),
        );
        assert.deepEqual(hiddenDetail, unknownDetail);
        assert.deepEqual(removedDetail, unknownDetail);
        assert.deepEqual(unknownDetail, {
          status: 404,
          body: { reason: 'job-not-found' },
        });
        const hiddenOperations = await failureOf(() =>
          route.operations(
            smithSession,
            customerId,
            jonesJob.displayId,
            false,
            undefined,
            undefined,
            undefined,
          ),
        );
        const removedOperations = await failureOf(() =>
          route.operations(
            smithSession,
            customerId,
            removedJob.displayId,
            false,
            undefined,
            undefined,
            undefined,
          ),
        );
        const unknownOperations = await failureOf(() =>
          route.operations(
            smithSession,
            customerId,
            'UPD-999999',
            false,
            undefined,
            undefined,
            undefined,
          ),
        );
        assert.deepEqual(hiddenOperations, unknownOperations);
        assert.deepEqual(removedOperations, unknownOperations);
        assert.equal(
          (
            await route.operations(
              smithSession,
              customerId,
              smithJob.displayId,
              false,
              undefined,
              undefined,
              undefined,
            )
          ).operations.length,
          0,
        );
        const visibleExecutions = await jobsApi.executions(
          smithSession,
          customerId,
          smithJob.displayId,
          undefined,
          50,
        );
        assert.equal(visibleExecutions.matching, 1);
        assert.equal(visibleExecutions.executions[0]?.number, 1);
        for (const [label, displayId] of [
          ['hidden', jonesJob.displayId],
          ['removed', removedJob.displayId],
        ]) {
          const badCursor = await failureOf(() =>
            jobsApi.executions(
              smithSession,
              customerId,
              displayId,
              'bad!!!',
              50,
            ),
          );
          const unknownBadCursor = await failureOf(() =>
            jobsApi.executions(
              smithSession,
              customerId,
              'UPD-999999',
              'bad!!!',
              50,
            ),
          );
          assert.deepEqual(badCursor, unknownBadCursor, `${label} bad cursor`);
          const missing = await failureOf(() =>
            jobsApi.executions(
              smithSession,
              customerId,
              displayId,
              undefined,
              50,
            ),
          );
          const unknownMissing = await failureOf(() =>
            jobsApi.executions(
              smithSession,
              customerId,
              'UPD-999999',
              undefined,
              50,
            ),
          );
          assert.deepEqual(missing, unknownMissing, `${label} executions`);
        }

        storeReads.length = 0;
        const visibleTargets = await jobsApi.targets(
          smithSession,
          customerId,
          smithJob.displayId,
          undefined,
          50,
        );
        assert.equal(visibleTargets.matching, 1);
        assert.equal(visibleTargets.targets[0]?.deviceId, 'device-1');
        assert.equal(storeReads.length, 1);
        for (const [label, displayId] of [
          ['hidden', jonesJob.displayId],
          ['removed', removedJob.displayId],
          ['unknown', 'UPD-999999'],
        ]) {
          const answer = await failureOf(() =>
            jobsApi.targets(smithSession, customerId, displayId, undefined, 50),
          );
          assert.deepEqual(answer, {
            status: 404,
            body: { reason: 'job-not-found' },
          });
          assert.equal(storeReads.length, 1, `${label} opens no file`);
        }

        const smithHeader = await jobsApi.header(
          smithSession,
          customerId,
          smithJob.displayId,
        );
        assert.equal(smithHeader?.can_cancel, false);
        assert.equal(
          await jobsApi.header(smithSession, customerId, jonesJob.displayId),
          undefined,
        );
        assert.equal(
          await jobsApi.header(smithSession, customerId, removedJob.displayId),
          undefined,
        );
        assert.equal(
          await jobsApi.header(smithSession, customerId, 'UPD-999999'),
          undefined,
        );
        // Attribute rows, reconcile, and cancel hide an unseen, a removed, and an unknown ID
        // with the same answer as an unknown ID.
        const visibleAttributeRows = await jobsApi.attributeRows(
          smithSession,
          customerId,
          smithJob.displayId,
          'all',
          undefined,
          50,
        );
        assert.deepEqual(visibleAttributeRows, {
          rows: [],
          totals: { all: 0, failed: 0 },
          nextCursor: null,
        });
        const hiddenAttributeRows = await failureOf(() =>
          jobsApi.attributeRows(
            smithSession,
            customerId,
            jonesJob.displayId,
            'all',
            undefined,
            50,
          ),
        );
        const removedAttributeRows = await failureOf(() =>
          jobsApi.attributeRows(
            smithSession,
            customerId,
            removedJob.displayId,
            'all',
            undefined,
            50,
          ),
        );
        const unknownAttributeRows = await failureOf(() =>
          jobsApi.attributeRows(
            smithSession,
            customerId,
            'UPD-999999',
            'all',
            undefined,
            50,
          ),
        );
        assert.deepEqual(hiddenAttributeRows, unknownAttributeRows);
        assert.deepEqual(removedAttributeRows, unknownAttributeRows);
        assert.deepEqual(unknownAttributeRows, {
          status: 404,
          body: { reason: 'job-not-found' },
        });
        const visibleReconcile = await failureOf(() =>
          jobsApi.reconcile(
            smithSession,
            customerId,
            smithJob.displayId,
            1,
            randomUUID(),
            async () => undefined,
          ),
        );
        assert.deepEqual(visibleReconcile, {
          status: 404,
          body: { reason: 'operation-not-found' },
        });
        for (const [label, displayId] of [
          ['hidden', jonesJob.displayId],
          ['removed', removedJob.displayId],
          ['unknown', 'UPD-999999'],
        ]) {
          const reconciled = await failureOf(() =>
            jobsApi.reconcile(
              smithSession,
              customerId,
              displayId,
              1,
              randomUUID(),
              async () => undefined,
            ),
          );
          assert.deepEqual(
            reconciled,
            {
              status: 404,
              body: { reason: 'job-not-found' },
            },
            `${label} reconcile`,
          );
          const cancelled = await failureOf(() =>
            route.cancel(smithSession, customerId, displayId, randomUUID()),
          );
          assert.deepEqual(
            cancelled,
            {
              status: 404,
              body: { reason: 'job-not-found' },
            },
            `${label} cancel route`,
          );
        }
        // No file is opened for an unseen, removed, or unknown job.
        storeReads.length = 0;
        for (const displayId of [
          jonesJob.displayId,
          removedJob.displayId,
          'UPD-999999',
        ]) {
          await failureOf(() =>
            jobsApi.detail(smithSession, customerId, displayId),
          );
          await failureOf(() =>
            jobsApi.executions(
              smithSession,
              customerId,
              displayId,
              undefined,
              50,
            ),
          );
          await failureOf(() =>
            jobsApi.targets(smithSession, customerId, displayId, undefined, 50),
          );
          await failureOf(() =>
            route.operations(
              smithSession,
              customerId,
              displayId,
              false,
              undefined,
              undefined,
              undefined,
            ),
          );
        }
        assert.equal(
          storeReads.length,
          0,
          'no file is opened for a hidden job',
        );
        const smithPlan = await jobsApi.planJobs(
          applyJob.jobId,
          customerId,
          [smithViewer.id, 1],
          'deviceImportApply',
        );
        assert.equal(smithPlan.length, 1);
        assert.equal(smithPlan[0].job_id, applyJob.jobId);
        assert.deepEqual(
          await jobsApi.planJobs(
            applyJob.jobId,
            customerId,
            [jonesViewer.id, 1],
            'deviceImportApply',
          ),
          [],
        );
        assert.deepEqual(
          await jobsApi.planJobs(
            applyJob.jobId,
            customerId,
            [unknownViewer, 1],
            'deviceImportApply',
          ),
          [],
        );

        // visible() and the device feed predicate read the job row by its ID.
        assert.equal(
          await jobsApi.visible(smithSession, customerId, smithJob.jobId),
          true,
        );
        assert.equal(
          await jobsApi.visible(smithSession, customerId, jonesJob.jobId),
          false,
        );
        assert.equal(
          await jobsApi.visible(smithSession, customerId, removedJob.jobId),
          false,
        );
        assert.equal(
          await jobsApi.visible(smithSession, customerId, unknownViewer),
          false,
        );
        assert.equal(
          await jobsApi.visible(smithSession, customerId, 'not-a-uuid'),
          false,
        );
        for (const [label, session] of [
          ['disabled', disabledSession],
          ['stale', staleSession],
        ]) {
          assert.equal(
            await jobsApi.visible(session, customerId, smithJob.jobId),
            false,
            `${label} sees no job`,
          );
        }
        for (const [label, session] of [
          ['requester', requesterSession],
          ['root reader', rootReaderSession],
          ['platform reader', platformReaderSession],
          ['Audit', auditorSession],
          ['Asset Super Admin', superAdminSession],
        ]) {
          assert.equal(
            await jobsApi.visible(session, customerId, smithJob.jobId),
            true,
            `${label} sees the job through SQL`,
          );
        }
        for (const [label, session, expected] of [
          ['requester', requesterSession, false],
          ['smith reader', smithReaderSession, false],
          ['smith manager', smithManagerSession, false],
          ['lead', leadSession, false],
          ['root reader', rootReaderSession, false],
          ['platform reader', platformReaderSession, true],
          ['platform admin', platformAdminSession, true],
          ['Asset Super Admin', superAdminSession, true],
          ['Audit', auditorSession, true],
        ]) {
          assert.equal(
            devicesService.jobVisibility(session, customerId),
            expected,
            `${label} seesEveryJob`,
          );
        }
        assert.deepEqual(
          await devicesService.visibleJob(
            smithSession,
            customerId,
            smithJob.jobId,
          ),
          { failure: null },
        );
        for (const jobId of [jonesJob.jobId, removedJob.jobId, unknownViewer]) {
          assert.equal(
            await devicesService.visibleJob(smithSession, customerId, jobId),
            null,
          );
        }

        // Schedules and their canManage column: own, foreign, and system.
        const scheduleOf = (displayId) => async (actor) =>
          value(
            'SELECT cc.create_job_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result',
            [
              actor,
              1,
              customerId,
              displayId,
              randomUUID(),
              'daily',
              null,
              null,
              null,
              null,
              null,
              '09:30',
              'America/New_York',
              '2026-12-01',
              null,
            ],
          );
        const smithScheduleJob = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 2, action: 'annotated-location' },
        );
        const jonesScheduleJob = await createJob(
          grantManager,
          1,
          'deviceUpdate',
          ['/Schools/Jones/Students'],
          { targetCount: 2, action: 'annotated-location' },
        );
        const smithScheduleAnswer = (
          await scheduleOf(smithScheduleJob.displayId)(requester)
        ).schedule;
        const jonesScheduleAnswer = (
          await scheduleOf(jonesScheduleJob.displayId)(grantManager)
        ).schedule;
        const foreignJob = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 2, action: 'annotated-location' },
        );
        const foreignScheduleAnswer = (
          await scheduleOf(foreignJob.displayId)(grantManager)
        ).schedule;
        const removedScheduleJob = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 2, action: 'annotated-location' },
        );
        const removedScheduleAnswer = (
          await scheduleOf(removedScheduleJob.displayId)(requester)
        ).schedule;
        await admin(
          'UPDATE cc.jobs SET deleted_at=clock_timestamp(),deleted_by=$2 WHERE job_id=$1',
          [removedScheduleJob.jobId, platformAdmin],
        );
        // A system schedule on a NULL-path job, created by the platform administrator.
        causalSequence += 1;
        const systemJobId = randomUUID();
        const systemDisplayId = `REF-${causalSequence}`;
        const systemScheduleId = randomUUID();
        await admin(
          `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
             requested_by,generation,correlation_id,type,workflow,config_path)
           VALUES($1,$2,$3,'inventory-refresh','all-devices','device','accepted',$4,$5,$6,
             'deviceFullSync','job_execution',$7)`,
          [
            systemJobId,
            systemDisplayId,
            customerId,
            platformAdmin,
            generation,
            randomUUID(),
            `${systemJobId}/jobConfig.json`,
          ],
        );
        await admin(
          `INSERT INTO cc.job_schedules(schedule_id,job_id,frequency,run_time,timezone,
             start_date,enabled,kestra_flow_id,created_by,system)
           VALUES($1,$2,'daily','02:00','America/New_York',(clock_timestamp() AT TIME ZONE 'America/New_York')::date,
             true,$3,$4,true)`,
          [
            systemScheduleId,
            systemJobId,
            `s3b4-system-${randomUUID().slice(0, 8)}`,
            platformAdmin,
          ],
        );
        jobs.push(systemJobId);
        const smithSchedule = await scheduleReads.readByJob(
          smithSession,
          customerId,
          smithScheduleJob.displayId,
        );
        assert.equal(smithSchedule?.scheduleId, smithScheduleAnswer.scheduleId);
        assert.equal(smithSchedule?.canManage, false);
        const requesterForeign = await scheduleReads.readByJob(
          requesterSession,
          customerId,
          foreignJob.displayId,
        );
        assert.ok(requesterForeign, 'requester reads the schedule of its job');
        assert.equal(requesterForeign.canManage, false);
        const managerForeign = await scheduleReads.readByJob(
          smithManagerSession,
          customerId,
          foreignJob.displayId,
        );
        assert.equal(managerForeign?.canManage, true);
        assert.equal(
          (
            await scheduleReads.readByJob(
              auditorSession,
              customerId,
              foreignJob.displayId,
            )
          ).canManage,
          false,
        );
        assert.equal(
          (
            await scheduleReads.readByJob(
              superAdminSession,
              customerId,
              foreignJob.displayId,
            )
          ).canManage,
          true,
        );
        const systemForManager = await scheduleReads.readByJob(
          grantManagerSession,
          customerId,
          systemDisplayId,
        );
        assert.equal(systemForManager?.canManage, true);
        const systemForReader = await scheduleReads.readByJob(
          platformReaderSession,
          customerId,
          systemDisplayId,
        );
        assert.ok(
          systemForReader,
          'whole-domain reader sees the system schedule',
        );
        assert.equal(systemForReader.canManage, false);

        statements.length = 0;
        const smithSchedules = await scheduleReads.list(
          smithSession,
          customerId,
          {},
        );
        const scheduleListStatements = statements.filter((text) =>
          text.includes('FROM cc.job_schedules s'),
        );
        assert.equal(scheduleListStatements.length, 1);
        assert.equal(
          (scheduleListStatements[0].match(/cc\.job_viewer\(/g) ?? []).length,
          1,
        );
        assert.match(scheduleListStatements[0], /job_viewer AS MATERIALIZED/);
        assert.equal(
          smithSchedules.schedules.some(
            (schedule) =>
              schedule.scheduleId === jonesScheduleAnswer.scheduleId,
          ),
          false,
        );
        assert.equal(
          smithSchedules.schedules.some(
            (schedule) =>
              schedule.scheduleId === smithScheduleAnswer.scheduleId &&
              schedule.canManage === false,
          ),
          true,
        );

        // Schedule reads hide a job, a removed job, and an unknown ID with the same answers.
        const hiddenScheduleJob = await failureOf(() =>
          scheduleReads.readByJob(
            smithSession,
            customerId,
            jonesScheduleJob.displayId,
          ),
        );
        const removedScheduleRead = await failureOf(() =>
          scheduleReads.readByJob(
            smithSession,
            customerId,
            removedScheduleJob.displayId,
          ),
        );
        const unknownScheduleRead = await failureOf(() =>
          scheduleReads.readByJob(smithSession, customerId, 'UPD-999999'),
        );
        assert.deepEqual(hiddenScheduleJob, unknownScheduleRead);
        assert.deepEqual(removedScheduleRead, unknownScheduleRead);
        assert.deepEqual(unknownScheduleRead, {
          status: 404,
          body: { error: 'job-not-found' },
        });
        const hiddenScheduleByService = await failureOf(() =>
          scheduling.read(smithSession, customerId, jonesScheduleJob.displayId),
        );
        assert.deepEqual(hiddenScheduleByService, unknownScheduleRead);
        const hiddenSchedule = await failureOf(() =>
          scheduleReads.readById(
            smithSession,
            customerId,
            jonesScheduleAnswer.scheduleId,
          ),
        );
        const removedSchedule = await failureOf(() =>
          scheduleReads.readById(
            smithSession,
            customerId,
            removedScheduleAnswer.scheduleId,
          ),
        );
        const unknownSchedule = await failureOf(() =>
          scheduleReads.readById(smithSession, customerId, randomUUID()),
        );
        assert.deepEqual(hiddenSchedule, unknownSchedule);
        assert.deepEqual(removedSchedule, unknownSchedule);
        assert.deepEqual(unknownSchedule, {
          status: 404,
          body: { error: 'schedule-not-found' },
        });
        const scheduleDisplay = async (scheduleId) =>
          `SCH-${String(
            (
              await adminRow(
                'SELECT display_number FROM cc.job_schedules WHERE schedule_id=$1',
                [scheduleId],
              )
            ).display_number,
          ).padStart(3, '0')}`;
        const jonesScheduleDisplay = await scheduleDisplay(
          jonesScheduleAnswer.scheduleId,
        );
        const removedScheduleDisplay = await scheduleDisplay(
          removedScheduleAnswer.scheduleId,
        );
        const hiddenByDisplay = await failureOf(() =>
          scheduleReads.readByScheduleId(
            smithSession,
            customerId,
            jonesScheduleDisplay,
          ),
        );
        const removedByDisplay = await failureOf(() =>
          scheduleReads.readByScheduleId(
            smithSession,
            customerId,
            removedScheduleDisplay,
          ),
        );
        const unknownByDisplay = await failureOf(() =>
          scheduleReads.readByScheduleId(
            smithSession,
            customerId,
            'SCH-999999',
          ),
        );
        assert.deepEqual(hiddenByDisplay, unknownByDisplay);
        assert.deepEqual(removedByDisplay, unknownByDisplay);
        assert.equal(
          (
            await scheduleReads.readById(
              smithSession,
              customerId,
              smithScheduleAnswer.scheduleId,
            )
          ).canManage,
          false,
        );

        // canCancel equals the cancel route for every person and every job type.
        const jobTypes = (
          await admin('SELECT type FROM cc.job_type_kinds ORDER BY type')
        ).map((row) => row.type);
        const people = [
          ['requester', requesterSession],
          ['smith manager', smithManagerSession],
          ['smith reader', smithReaderSession],
          ['smith viewer', smithSession],
          ['lead', leadSession],
          ['root reader', rootReaderSession],
          ['root manager', rootManagerSession],
          ['grant manager', grantManagerSession],
          ['platform reader', platformReaderSession],
          ['platform admin', platformAdminSession],
          ['Asset Super Admin', superAdminSession],
          ['Audit', auditorSession],
        ];
        const insertReportWithPaths = async (type) => {
          causalSequence += 1;
          const jobId = randomUUID();
          const displayId = `RPT-${causalSequence}`;
          await admin(
            `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,
               status,requested_by,generation,target_count,target_org_unit_paths,correlation_id,
               type,workflow,config_path)
             VALUES($1,$2,$3,'change-report','all-devices',
               (SELECT entity_type FROM cc.job_type_kinds WHERE type=$4),'accepted',$5,$6,NULL,
               ARRAY['/Schools/Smith/Students'],$7,$4,'job_execution',$8)`,
            [
              jobId,
              displayId,
              customerId,
              type,
              requester,
              generation,
              randomUUID(),
              `${jobId}/jobConfig.json`,
            ],
          );
          jobs.push(jobId);
          return { jobId, displayId };
        };
        for (const type of jobTypes) {
          const reportType = [
            'deviceChangeReport',
            'userChangeReport',
          ].includes(type);
          const job = reportType
            ? await insertReportWithPaths(type)
            : await createJob(requester, 1, type, ['/Schools/Smith/Students'], {
                targetCount: [
                  'deviceExport',
                  'deviceCommand',
                  'deviceStatus',
                  'deviceUpdate',
                ].includes(type)
                  ? 1
                  : null,
                action:
                  type === 'deviceImportValidate' ||
                  type === 'userImportValidate'
                    ? 'sync-changes'
                    : type === 'deviceCommand'
                      ? 'reboot'
                      : ['deviceUpdate', 'deviceStatus'].includes(type)
                        ? 'annotated-location'
                        : type === 'userAccountAction'
                          ? 'suspend'
                          : type === 'userPasswordReset'
                            ? 'reset-password'
                            : null,
              });
          await insertExecution(job.jobId, {
            status: 'queued',
            runSubject: requester,
          });
          for (const [label, session, fixed] of people.map((entry) => [
            ...entry,
            [
              requester,
              smithManager.id,
              rootManager.id,
              grantManager,
              platformAdmin,
              superAdmin,
            ].includes(entry[1].identity.id)
              ? true
              : entry[1].identity.id === auditor ||
                  entry[1].identity.id === smithReader.id
                ? false
                : undefined,
          ])) {
            const header = await jobsApi.header(
              session,
              customerId,
              job.displayId,
            );
            assert.ok(header, `${label} sees ${type}`);
            const expected = await value(
              "SELECT cc.job_in_view(cc.job_viewer($1::uuid,1,ARRAY['jobs:manage']),$2::uuid,$3::text[]) AS result",
              [session.identity.id, requester, ['/Schools/Smith/Students']],
            );
            // No request stops a reset, so nobody can cancel one (Users S4 design section 1).
            const cancellable = type !== 'userPasswordReset';
            assert.equal(
              header.can_cancel,
              expected && cancellable,
              `${label} canCancel for ${type}`,
            );
            if (fixed !== undefined)
              assert.equal(
                header.can_cancel,
                fixed && cancellable,
                `${label} fixed canCancel for ${type}`,
              );
            let answer;
            try {
              answer = await route.cancel(
                session,
                customerId,
                job.displayId,
                randomUUID(),
              );
              answer = { ok: true, answer };
            } catch (error) {
              answer = {
                ok: false,
                status: error?.getStatus?.(),
                body: error?.getResponse?.(),
              };
            }
            if (expected && !cancellable) {
              assert.deepEqual(
                { ok: answer.ok, status: answer.status, body: answer.body },
                {
                  ok: false,
                  status: 409,
                  body: { reason: 'nothing-to-stop' },
                },
                `${label} cancel route stops no ${type}: ${JSON.stringify(answer)}`,
              );
            } else if (expected) {
              assert.equal(
                answer.ok,
                true,
                `${label} cancel route permits ${type}: ${JSON.stringify(answer)}`,
              );
              assert.equal(answer.answer.displayId, job.displayId);
            } else {
              assert.deepEqual(
                { ok: answer.ok, status: answer.status, body: answer.body },
                {
                  ok: false,
                  status: 403,
                  body: { reason: 'cancel-not-permitted' },
                },
                `${label} cancel route refuses ${type}: ${JSON.stringify(answer)}`,
              );
            }
          }
        }
        // A finished job keeps canCancel true for the requester, and the state refusal is not
        // the permission refusal.
        const finishedJob = await createJob(
          requester,
          1,
          'deviceUpdate',
          ['/Schools/Smith/Students'],
          { targetCount: 1, action: 'annotated-location' },
        );
        await insertExecution(finishedJob.jobId, {
          status: 'completed',
          finished: true,
          runSubject: requester,
        });
        assert.equal(
          (
            await jobsApi.header(
              requesterSession,
              customerId,
              finishedJob.displayId,
            )
          ).can_cancel,
          true,
        );
        assert.equal(
          (
            await jobsApi.detail(
              requesterSession,
              customerId,
              finishedJob.displayId,
            )
          ).canCancel,
          true,
        );
        const finishedRefusal = await failureOf(() =>
          route.cancel(
            requesterSession,
            customerId,
            finishedJob.displayId,
            randomUUID(),
          ),
        );
        assert.equal(finishedRefusal.status, 409);
        assert.equal(finishedRefusal.body?.reason, 'job-finished');

        // canManage equals the pause route for own, foreign, and system schedules. The pause
        // route succeeds after S3-B3 for a visible scoped manager.
        const pauseRoute = async (session, displayId) => {
          try {
            return {
              ok: true,
              answer: await scheduling.setEnabled(
                session,
                customerId,
                displayId,
                false,
                randomUUID(),
              ),
            };
          } catch (error) {
            return {
              ok: false,
              status: error?.getStatus?.(),
              body: error?.getResponse?.(),
            };
          }
        };
        for (const [label, scheduleRead, displayId, session] of [
          ['own', requesterForeign, foreignJob.displayId, requesterSession],
          [
            'foreign',
            managerForeign,
            foreignJob.displayId,
            smithManagerSession,
          ],
          ['system', systemForReader, systemDisplayId, platformReaderSession],
          [
            'system manager',
            systemForManager,
            systemDisplayId,
            grantManagerSession,
          ],
          [
            'system super',
            await scheduleReads.readByJob(
              superAdminSession,
              customerId,
              systemDisplayId,
            ),
            systemDisplayId,
            superAdminSession,
          ],
          [
            'system audit',
            await scheduleReads.readByJob(
              auditorSession,
              customerId,
              systemDisplayId,
            ),
            systemDisplayId,
            auditorSession,
          ],
        ]) {
          assert.ok(scheduleRead, `${label} schedule visible`);
          const routeAnswer = await pauseRoute(session, displayId);
          assert.equal(
            routeAnswer.ok,
            scheduleRead.canManage,
            `${label} canManage equals pause route`,
          );
          if (scheduleRead.canManage)
            assert.equal(routeAnswer.answer.canManage, true);
          else
            assert.deepEqual(
              { status: routeAnswer.status, body: routeAnswer.body },
              { status: 403, body: { error: 'forbidden' } },
            );
        }
        // The requester of a job does not manage a schedule another person created.
        assert.equal(requesterForeign.canManage, false);
        assert.equal(
          (await pauseRoute(requesterSession, foreignJob.displayId)).ok,
          false,
        );
        // A scoped manager writes the schedule after S3-B3 and now reads it back.
        assert.equal(managerForeign.canManage, true);
        const managerPause = await pauseRoute(
          smithManagerSession,
          foreignJob.displayId,
        );
        assert.equal(managerPause.ok, true);
        assert.equal(managerPause.answer.canManage, true);
        assert.equal(
          (
            await scheduleReads.readById(
              smithManagerSession,
              customerId,
              foreignScheduleAnswer.scheduleId,
            )
          ).canManage,
          true,
        );

        // Paging: hidden jobs between visible jobs keep each page full, in server order, with
        // no repeat and no gap, and the status, person, and date filters keep the view.
        const pagerRequester = await principal('pager.requester', {
          platform: [
            'devices:read',
            'devices:write',
            'devices:bulk-actions',
            'devices:export',
          ],
        });
        await publishUnits([
          ...baseUnits,
          {
            orgUnitId: '03ph8a2z1pager',
            name: 'Pager',
            orgUnitPath: '/Schools/PagerOnly',
            parentOrgUnitId: '03ph8a2z1schools',
          },
        ]);
        const pagerCollection = await addCollection('S3B4 Pager', [
          ['03ph8a2z1pager', true],
        ]);
        const pagerViewer = await assignee(
          'pager.viewer',
          jobsReadRole,
          pagerCollection,
        );
        const pagerSession = sessionOf(pagerViewer.id, [
          ['jobs:read', 'scoped'],
        ]);
        const pagerJobs = [];
        const pagerHidden = [];
        const now = Date.now();
        for (let index = 0; index < 6; index += 1) {
          const visibleJob = await createJob(
            pagerRequester,
            1,
            'deviceUpdate',
            ['/Schools/PagerOnly'],
            { targetCount: 1, action: 'annotated-location' },
          );
          pagerJobs.push(visibleJob);
          if (index < 5) {
            const hiddenJob = await createJob(
              pagerRequester,
              1,
              'deviceUpdate',
              ['/Schools/Jones/Students'],
              { targetCount: 1, action: 'annotated-location' },
            );
            pagerHidden.push(hiddenJob);
          }
        }
        await insertExecution(pagerJobs[0].jobId, {
          status: 'running',
          runSubject: pagerRequester,
        });
        const pageAll = async (filters, expectedMatching) => {
          const collected = [];
          let cursor;
          let pages = 0;
          for (;;) {
            const page = await jobsApi.list(
              pagerSession,
              customerId,
              filters,
              cursor,
              2,
            );
            pages += 1;
            assert.equal(
              page.matching,
              expectedMatching,
              `matching stays ${expectedMatching} on page ${pages}`,
            );
            if (page.nextCursor)
              assert.equal(page.jobs.length, 2, 'each non-final page is full');
            collected.push(...page.jobs.map((job) => job.displayId));
            cursor = page.nextCursor ?? undefined;
            if (!cursor) break;
            assert.ok(pages < 10, 'the cursor terminates');
          }
          assert.equal(
            new Set(collected).size,
            collected.length,
            'no job repeats',
          );
          assert.equal(
            collected.length,
            expectedMatching,
            'the pages hold the matching total',
          );
          for (const hidden of pagerHidden) {
            assert.equal(
              collected.includes(hidden.displayId),
              false,
              'a hidden job stays out of every page',
            );
          }
          return collected;
        };
        const allPages = await pageAll({}, 6);
        assert.deepEqual(
          allPages,
          [...pagerJobs].reverse().map((job) => job.displayId),
          'the pages follow the newest-first server order without a gap',
        );
        assert.deepEqual(
          await pageAll({ status: ['accepted'] }, 5),
          [
            ...allPages.filter(
              (displayId) => displayId !== pagerJobs[0].displayId,
            ),
          ],
          'the status filter pages the same visible set',
        );
        assert.deepEqual(await pageAll({ status: ['running'] }, 1), [
          pagerJobs[0].displayId,
        ]);
        await pageAll({ requestedBy: [pagerRequester] }, 6);
        await pageAll(
          {
            createdFrom: new Date(now - 3_600_000).toISOString(),
            createdTo: new Date(now + 3_600_000).toISOString(),
          },
          6,
        );
      },
    );
  } finally {
    await clean();
    if (fakeTypes.length)
      await admin('DELETE FROM cc.job_type_kinds WHERE type=ANY($1::text[])', [
        fakeTypes,
      ]).catch(() => undefined);
    await clearAccessRows(admin, access, { ignoreErrors: true });
    await admin(
      'DELETE FROM cc.org_unit_collection_entries e USING cc.org_unit_collections c WHERE c.collection_id=e.collection_id AND c.customer_id=$1',
      [customerId],
    ).catch(() => undefined);
    await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [
      customerId,
    ]).catch(() => undefined);
    await admin('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
      customerId,
    ]).catch(() => undefined);
    if (savedUnits.rows.length)
      await admin(
        'INSERT INTO cc.org_units SELECT * FROM jsonb_populate_recordset(NULL::cc.org_units,$1::jsonb)',
        [JSON.stringify(savedUnits.rows)],
      ).catch(() => undefined);
    if (savedHierarchy)
      await admin(
        'INSERT INTO cc.org_unit_hierarchy SELECT * FROM jsonb_populate_record(NULL::cc.org_unit_hierarchy,$1::jsonb)',
        [JSON.stringify(savedHierarchy)],
      ).catch(() => undefined);
    if (savedCollectionEntries.length)
      await admin(
        'INSERT INTO cc.org_unit_collection_entries SELECT * FROM jsonb_populate_recordset(NULL::cc.org_unit_collection_entries,$1::jsonb)',
        [JSON.stringify(savedCollectionEntries)],
      ).catch(() => undefined);
    if (savedScopePrincipals.length) {
      await admin(
        'DELETE FROM cc.access_scope_paths WHERE principal_id=ANY($1::uuid[])',
        [savedScopePrincipals],
      ).catch(() => undefined);
      if (savedScopePaths.length)
        await admin(
          `INSERT INTO cc.access_scope_paths(principal_id,action,org_unit_path,assignment_id)
           SELECT principal_id,action,org_unit_path,assignment_id
           FROM jsonb_populate_recordset(NULL::cc.access_scope_paths,$1::jsonb)`,
          [JSON.stringify(savedScopePaths)],
        ).catch(() => undefined);
    }
    if (savedDeviceSync)
      await admin(
        `UPDATE cc.device_sync_state SET telemetry_failure=$2::text,
           telemetry_failure_requested_by=$3::uuid WHERE customer_id=$1`,
        [
          customerId,
          savedDeviceSync.telemetry_failure,
          savedDeviceSync.telemetry_failure_requested_by,
        ],
      ).catch(() => undefined);
    else
      await admin('DELETE FROM cc.device_sync_state WHERE customer_id=$1', [
        customerId,
      ]).catch(() => undefined);
    for (const id of principals.splice(0).reverse()) {
      await admin('DELETE FROM cc.application_grants WHERE principal_id=$1', [
        id,
      ]).catch(() => undefined);
      await admin(
        `DELETE FROM cc.application_principals p WHERE p.id=$1 AND NOT EXISTS (
           SELECT 1 FROM cc.security_events e WHERE e.actor_id=p.id OR e.target_id=p.id)`,
        [id],
      ).catch(() => undefined);
    }
    if (savedDeviceSync === null && savedDeviceSync !== undefined) {
      /* device state row already cleared above */
    }
    if (connectionState?.active !== true)
      await admin(
        'UPDATE cc.google_connection SET active=false WHERE singleton',
      ).catch(() => undefined);
    if (seeded.connection) {
      await admin('DELETE FROM cc.google_connection WHERE customer_id=$1', [
        customerId,
      ]).catch(() => undefined);
      await admin('DELETE FROM cc.google_credentials WHERE id=$1', [
        seeded.credential,
      ]).catch(() => undefined);
    }
  }
  if (failures.length > 0)
    process.stderr.write(`job visibility: ${failures.length} failing checks\n`);
  if (failures.length > 0)
    throw new Error(
      `job visibility: ${failures.length} failing checks: ${failures.join(', ')}`,
    );
  return results;
}
