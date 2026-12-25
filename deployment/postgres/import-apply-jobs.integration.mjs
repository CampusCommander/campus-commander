import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

/**
 * The import apply family of design section 14 slice 9c (sections 4.6, 5.3, 5.5, 5.6, 6.2, 7.2 row
 * `deviceImportApply`, 8, 8.1, and 10). The checks run on the fresh database of
 * `deployment/postgres/integration.mjs` through the runtime role where the API calls: the type row,
 * the CHG display id, the plan lock outcomes, the plan write, the repeat Execute answer, the
 * requester and status-permission checks, expiry, cancellation, the apply-job validation, the
 * concurrent commit, the foreign-key cascade, and the grants.
 */
export async function qualifyImportApplyJobs({
  runtime,
  migrator,
  issuer,
  connect,
  close,
  password,
}) {
  const results = [];
  const failures = [];
  const principals = [];
  const jobs = [];
  const devices = [];
  const admin = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((rows) => rows.rows[0]);
  const runtimeRow = (text, values = []) =>
    runtime.query(text, values).then((rows) => rows.rows[0]);
  const call = (text, values = []) =>
    runtimeRow(text, values).then((row) => row.result);
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  const waitBlocked = async (waiterPid, holderPid) => {
    for (let round = 0; round < 400; round += 1) {
      const held = (
        await admin('SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS held', [
          waiterPid,
          holderPid,
        ])
      )[0].held;
      if (held === true) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('The call never waited on the job row.');
  };
  const backendPid = async (client) =>
    (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;

  const connection = (await admin('SELECT * FROM cc.google_connection'))[0];
  const customer = connection.customer_id;
  const connectionState = (
    await admin('SELECT active FROM cc.google_connection WHERE singleton')
  )[0];
  if (connectionState?.active !== true)
    await admin('UPDATE cc.google_connection SET active=true WHERE singleton');

  const principal = async (name, actions) => {
    const id = randomUUID();
    principals.push(id);
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,$3,true)',
      [id, issuer, name],
    );
    for (const action of actions)
      await admin(
        'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3)',
        [id, action, JSON.stringify({ kind: 'platform' })],
      );
    const version = (
      await adminRow(
        'SELECT permission_version FROM cc.application_principals WHERE id=$1',
        [id],
      )
    ).permission_version;
    return { id, version };
  };
  const importActions = [
    'devices:read',
    'devices:write',
    'devices:bulk-actions',
  ];
  const actor = await principal('apply@example.org', importActions);
  const other = await principal('other@example.org', [
    ...importActions,
    'jobs:manage',
  ]);
  const limited = await principal('limited@example.org', [
    'devices:read',
    'devices:write',
  ]);

  const createJob = async (who, type, action, targetCount = null) => {
    const jobId = randomUUID();
    jobs.push(jobId);
    const answer = await call(
      'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
      [
        who.id,
        who.version,
        customer,
        jobId,
        type,
        'job_execution',
        targetCount,
        null,
        randomUUID(),
        null,
        action,
      ],
    );
    return { jobId, ...answer };
  };
  const finishedExecution = async (
    jobId,
    status = 'completed',
    success = 1,
    failure = 0,
    finishedAt = null,
  ) => {
    const steps = ['validateRows'];
    const row = await adminRow(
      'SELECT cc.create_job_execution($1,$2,$3,$4,$5) AS result',
      [customer, jobId, 'start', randomUUID(), steps],
    );
    const executionId = row.result.executionId;
    const [first] = steps;
    await admin('SELECT cc.start_job_execution_step($1,$2,$3,$4)', [
      customer,
      executionId,
      first,
      [1],
    ]);
    await admin('SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5)', [
      customer,
      executionId,
      first,
      0,
      0,
    ]);
    await admin(
      'SELECT cc.finish_job_execution_batch($1,$2,$3,$4,$5,$6,$7,$8)',
      [customer, executionId, first, 0, 0, 'succeeded', success, failure],
    );
    await admin('SELECT cc.finish_job_execution_step($1,$2,$3,$4)', [
      customer,
      executionId,
      first,
      'succeeded',
    ]);
    await admin('SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6)', [
      customer,
      executionId,
      status,
      success,
      failure,
      null,
    ]);
    if (finishedAt !== null)
      await admin(
        'UPDATE cc.job_executions SET finished_at=$2::timestamptz WHERE execution_id=$1',
        [executionId, finishedAt],
      );
    return executionId;
  };
  const lock = async (who, jobId, planId, revision, permissions = []) =>
    call(
      'SELECT cc.lock_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[]) AS result',
      [who.id, who.version, customer, jobId, planId, revision, permissions],
    );
  const execute = async (who, jobId, planId, revision, permissions, apply) =>
    call(
      'SELECT cc.execute_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[],$8::uuid) AS result',
      [
        who.id,
        who.version,
        customer,
        jobId,
        planId,
        revision,
        permissions,
        apply,
      ],
    );
  const importJob = async (who = actor) => {
    const created = await createJob(
      who,
      'deviceImportValidate',
      'validate-device-import',
    );
    const executionId = await finishedExecution(created.jobId);
    return { ...created, executionId };
  };

  // S2-B6: real access definitions and an OrgUnit tree for the scope-change flows of acceptance 5.
  const load = (path) =>
    import(pathToFileURL(resolve(import.meta.dirname, '../..', path)).href);
  const SMITH = '03ph8a2z1smith';
  const SMITH_STUDENTS = '03ph8a2z1students';
  const SMITH_STAFF = '03ph8a2z1staff';
  const tree = () => [
    {
      orgUnitId: '03ph8a2z1root',
      name: 'example.org',
      orgUnitPath: '/',
      parentOrgUnitId: null,
    },
    {
      orgUnitId: '03ph8a2z1schools',
      name: 'Schools',
      orgUnitPath: '/Schools',
      parentOrgUnitId: '03ph8a2z1root',
    },
    {
      orgUnitId: SMITH,
      name: 'Smith',
      orgUnitPath: '/Schools/Smith',
      parentOrgUnitId: '03ph8a2z1schools',
    },
    {
      orgUnitId: SMITH_STUDENTS,
      name: 'Students',
      orgUnitPath: '/Schools/Smith/Students',
      parentOrgUnitId: SMITH,
    },
    {
      orgUnitId: SMITH_STAFF,
      name: 'Staff',
      orgUnitPath: '/Schools/Smith/Staff',
      parentOrgUnitId: SMITH,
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
  const snapshotRows = async (sql, params = [customer]) =>
    (await adminRow(sql, params)).rows;
  const saved = {
    units: await snapshotRows(
      "SELECT COALESCE(jsonb_agg(to_jsonb(u)),'[]'::jsonb) AS rows FROM cc.org_units u WHERE u.customer_id=$1",
    ),
    hierarchy: await snapshotRows(
      "SELECT COALESCE(jsonb_agg(to_jsonb(h)),'[]'::jsonb) AS rows FROM cc.org_unit_hierarchy h WHERE h.customer_id=$1",
    ),
    entries: await snapshotRows(
      `SELECT COALESCE(jsonb_agg(to_jsonb(e)),'[]'::jsonb) AS rows
         FROM cc.org_unit_collection_entries e
         JOIN cc.org_unit_collections c ON c.collection_id=e.collection_id
        WHERE c.customer_id=$1`,
    ),
    deviceSync: await snapshotRows(
      "SELECT COALESCE(jsonb_agg(to_jsonb(s)),'[]'::jsonb) AS rows FROM cc.device_sync_state s WHERE s.customer_id=$1",
    ),
    userSync: await snapshotRows(
      "SELECT COALESCE(jsonb_agg(to_jsonb(s)),'[]'::jsonb) AS rows FROM cc.user_sync_state s WHERE s.customer_id=$1",
    ),
  };
  const allActions = (
    await admin('SELECT action FROM cc.application_actions ORDER BY action')
  ).map((row) => row.action);
  const adminActor = await principal('s2b6-admin@example.org', allActions);
  const createdRoles = [];
  const createdCollections = [];
  const createdAssignments = [];
  const stateOf = (id) =>
    adminRow(
      'SELECT permission_version,scope_revision,enabled FROM cc.application_principals WHERE id=$1',
      [id],
    );
  const publishUnits = (units) =>
    admin('SELECT cc.publish_org_units($1,$2,$3::jsonb,$4) AS result', [
      customer,
      connection.generation,
      JSON.stringify(units),
      adminActor.id,
    ]);
  const makeRole = async (name, actions) => {
    const roleId = randomUUID();
    await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
      roleId,
      name,
    ]);
    for (const action of actions)
      await admin(
        'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
        [roleId, action],
      );
    createdRoles.push(roleId);
    return roleId;
  };
  const makeCollection = async (name, entries) => {
    const collectionId = randomUUID();
    createdCollections.push(collectionId);
    await admin(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [collectionId, customer, name],
    );
    for (const [orgUnitId, includeDescendants] of entries)
      await admin(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
          VALUES($1,$2,$3,(SELECT org_unit_path FROM cc.org_units WHERE customer_id=$4 AND org_unit_id=$2))`,
        [collectionId, orgUnitId, includeDescendants, customer],
      );
    return collectionId;
  };
  const assignRole = async (principalId, roleId, collectionId) => {
    const assignmentId = randomUUID();
    createdAssignments.push(assignmentId);
    await admin(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [assignmentId, principalId, roleId, collectionId],
    );
    return assignmentId;
  };
  const recompute = (ids) =>
    admin('SELECT cc.recompute_access_scope($1::uuid[])', [ids]);
  const scopedPrincipal = async (label, actions, entries) => {
    const who = await principal(
      `s2b6-${label}-${randomUUID()}@example.org`,
      [],
    );
    const roleName = `S2B6 ${label} ${randomUUID().slice(0, 8)}`;
    const collectionName = `S2B6 ${label} ${randomUUID().slice(0, 8)}`;
    const roleId = await makeRole(roleName, actions);
    const collectionId = await makeCollection(collectionName, entries);
    await assignRole(who.id, roleId, collectionId);
    await recompute([who.id]);
    const state = await stateOf(who.id);
    return {
      id: who.id,
      version: state.permission_version,
      scopeRevision: state.scope_revision,
      roleId,
      roleName,
      collectionId,
      collectionName,
    };
  };
  const refreshState = async (who) => {
    const state = await stateOf(who.id);
    who.version = state.permission_version;
    who.scopeRevision = state.scope_revision;
    return state;
  };
  const saveRole = (who, roleId, expected, name, permissions) =>
    call(
      'SELECT cc.save_access_role($1::uuid,$2::integer,$3::uuid,$4::integer,$5::text,$6::text[],$7::uuid) AS result',
      [who.id, who.version, roleId, expected, name, permissions, randomUUID()],
    );
  const saveCollection = async (who, collectionId, expected, name, entries) =>
    call(
      'SELECT cc.save_org_unit_collection($1::uuid,$2::integer,$3::uuid,$4::integer,$5::text,$6::jsonb,$7::uuid) AS result',
      [
        who.id,
        who.version,
        collectionId,
        expected,
        name,
        JSON.stringify(
          entries.map(([orgUnitId, includeDescendants]) => ({
            orgUnitId,
            includeDescendants,
          })),
        ),
        randomUUID(),
      ],
    );
  const cancelImport = (who, jobId, planId, revision = 1) =>
    call(
      'SELECT cc.cancel_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer) AS result',
      [who.id, who.version, customer, jobId, planId, revision],
    );
  const beginExecution = async (jobId) => {
    const row = await adminRow(
      'SELECT cc.create_job_execution($1,$2,$3,$4,$5) AS result',
      [customer, jobId, 'start', randomUUID(), ['validateRows']],
    );
    return row.result.executionId;
  };
  const completeExecution = async (
    executionId,
    status = 'completed',
    success = 1,
    failure = 0,
  ) => {
    await admin('SELECT cc.start_job_execution_step($1,$2,$3,$4)', [
      customer,
      executionId,
      'validateRows',
      [1],
    ]);
    await admin('SELECT cc.claim_job_execution_batch($1,$2,$3,$4,$5)', [
      customer,
      executionId,
      'validateRows',
      0,
      0,
    ]);
    await admin(
      'SELECT cc.finish_job_execution_batch($1,$2,$3,$4,$5,$6,$7,$8)',
      [
        customer,
        executionId,
        'validateRows',
        0,
        0,
        'succeeded',
        success,
        failure,
      ],
    );
    await admin('SELECT cc.finish_job_execution_step($1,$2,$3,$4)', [
      customer,
      executionId,
      'validateRows',
      'succeeded',
    ]);
    await admin('SELECT cc.finalize_job_execution($1,$2,$3,$4,$5,$6)', [
      customer,
      executionId,
      status,
      success,
      failure,
      null,
    ]);
    return executionId;
  };
  const insertDevice = async (deviceId, orgUnitPath, serialNumber) => {
    devices.push(deviceId);
    await admin(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,status,notes,last_entity_sync)
        VALUES($1,$2,$3,$4,'ACTIVE','Old notes',clock_timestamp())`,
      [customer, deviceId, serialNumber, orgUnitPath],
    );
  };
  const applyJobCount = async (principalId) =>
    (
      await adminRow(
        "SELECT count(*)::integer AS count FROM cc.jobs WHERE customer_id=$1 AND kind='device-import-apply' AND requested_by=$2",
        [customer, principalId],
      )
    ).count;
  const plansFor = async (jobId) =>
    (
      await adminRow(
        'SELECT count(*)::integer AS count FROM cc.import_plans WHERE job_id=$1',
        [jobId],
      )
    ).count;
  let tempDir;
  let store;
  let paths;
  let jobStart;
  let executeApi;
  let importsApi;
  let executeClass;
  let current;
  const writeJson = (relative, value) =>
    store.writeJson(relative, value, 16 * 1024 * 1024);
  const databaseFor = (client) => ({
    connection: { query: (text, values) => client.query(text, values) },
    async transaction(run) {
      await client.query('BEGIN');
      try {
        const result = await run(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    },
  });
  const setupApi = async () => {
    if (executeApi !== undefined) return;
    const [{ DeviceImports }, { DeviceImportExecute }, { JobStart }, jobFiles] =
      await Promise.all([
        load('api/src/app/devices/device-imports.ts'),
        load('api/src/app/devices/device-import-execute.ts'),
        load('api/src/app/jobs/job-start.ts'),
        load('libs/job-files/src/index.ts'),
      ]);
    tempDir = await mkdtemp(join(tmpdir(), 'cc-s2b6-import-'));
    paths = jobFiles;
    store = await jobFiles.createJobFileStore({ location: tempDir });
    const database = databaseFor(runtime);
    jobStart = new JobStart({
      database,
      orchestration: {
        startJobExecution: async () => `kestra-${randomUUID()}`,
      },
      location: tempDir,
      installerBatchConcurrency: null,
      workflows: new Map([
        ['deviceImportValidate', 'job_execution'],
        ['deviceImportApply', 'job_execution'],
      ]),
      store: async (location) => jobFiles.createJobFileStore({ location }),
    });
    executeClass = DeviceImportExecute;
    executeApi = new DeviceImportExecute(database, jobStart, store, {});
    importsApi = new DeviceImports(database, store, jobStart, {});
    current = { customerId: customer, generation: connection.generation };
  };
  const routeSession = (who) => ({
    identity: {
      id: who.id,
      displayName: 'S2B6 scoped actor',
      permissions: [],
      permissionVersion: who.version,
      grants: [],
      assetCoverage: importActions.map((action) => ({
        action,
        coverage: 'scoped',
      })),
      preferences: {},
      scopeRevision: who.scopeRevision,
    },
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    csrfToken: 'a'.repeat(64),
  });
  const emptyOutputs = (name, sizeBytes, modeName) => ({
    outputs: {
      counts: {
        rows: 0,
        unchanged: 0,
        noChangeNeeded: 0,
        proposed: 0,
        rejected: 0,
      },
      refresh: { staleDevicesRead: 0, oldestObservedAt: null },
      changes: {
        fieldChanges: 0,
        fieldChangeDevices: 0,
        disable: 0,
        reenable: 0,
        deprovision: [],
      },
      warnings: 0,
      refusal: null,
      source: { name, sizeBytes, mode: modeName },
    },
  });
  const writeValidationFiles = async (
    jobId,
    executionId,
    deviceId,
    orgUnitPath,
    serialNumber,
  ) => {
    await writeJson(paths.stepIndexPath(jobId, executionId, 'validateRows'), {
      version: 1,
      proposedLines: [1],
    });
    await writeJson(
      paths.batchResultsPath(jobId, executionId, 'validateRows', 0),
      {
        success: [
          {
            [deviceId]: {
              row: 2,
              lines: [
                {
                  changeType: 'field',
                  field: 'notes',
                  mode: 'replace',
                  currentValue: 'Old notes',
                  newValue: 'New notes',
                },
              ],
              warnings: [],
              serialNumber,
              orgUnitPath,
            },
          },
        ],
        failure: [],
      },
    );
    await writeJson(paths.resultsPath(jobId, executionId), {
      outputs: {
        counts: {
          rows: 1,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: 1,
          rejected: 0,
        },
        refresh: { staleDevicesRead: 0, oldestObservedAt: null },
        changes: {
          fieldChanges: 1,
          fieldChangeDevices: 1,
          disable: 0,
          reenable: 0,
          deprovision: [],
        },
        warnings: 0,
        refusal: null,
        source: { name: 'devices.csv', sizeBytes: 128, mode: 'sync-changes' },
      },
    });
  };
  const writeMoveValidationFiles = async (
    jobId,
    executionId,
    entries,
    sourcePath,
    destinationPath,
  ) => {
    await writeJson(paths.stepIndexPath(jobId, executionId, 'validateRows'), {
      version: 1,
      proposedLines: [entries.length],
    });
    await writeJson(
      paths.batchResultsPath(jobId, executionId, 'validateRows', 0),
      {
        success: entries.map((entry, index) => ({
          [entry.deviceId]: {
            row: index + 2,
            lines: [
              {
                changeType: 'field',
                field: 'orgUnitPath',
                mode: 'move',
                currentValue: sourcePath,
                newValue: destinationPath,
              },
            ],
            warnings: [],
            serialNumber: entry.serialNumber,
            orgUnitPath: sourcePath,
          },
        })),
        failure: [],
      },
    );
    await writeJson(paths.resultsPath(jobId, executionId), {
      outputs: {
        counts: {
          rows: entries.length,
          unchanged: 0,
          noChangeNeeded: 0,
          proposed: entries.length,
          rejected: 0,
        },
        refresh: { staleDevicesRead: 0, oldestObservedAt: null },
        changes: {
          fieldChanges: entries.length,
          fieldChangeDevices: entries.length,
          disable: 0,
          reenable: 0,
          deprovision: [],
        },
        warnings: 0,
        refusal: null,
        source: { name: 'devices.csv', sizeBytes: 128, mode: 'sync-changes' },
      },
    });
  };
  const runExecute = (who, displayId, planId, permissions = []) =>
    executeApi.execute(
      routeSession(who),
      current,
      displayId,
      { planId, planRevision: 1, typedPhrase: null },
      randomUUID(),
      permissions,
    );

  await check(
    'G14 deviceImportApply row: kind, CHG id, start permissions, and precedence',
    async () => {
      const row = await adminRow(
        "SELECT kind,entity_type,display_prefix,number_sequence::text AS sequence,start_permissions,cancel_permission,coverage_action FROM cc.job_type_kinds WHERE type='deviceImportApply'",
      );
      assert.equal(row.kind, 'device-import-apply');
      assert.equal(row.entity_type, 'device');
      assert.equal(row.display_prefix, 'CHG');
      assert.equal(row.sequence, 'cc.job_number_chg');
      assert.deepEqual(row.start_permissions, importActions);
      assert.equal(row.cancel_permission, 'jobs:manage');
      assert.equal(row.coverage_action, null);
      const created = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        2,
      );
      assert.match(created.displayId, /^CHG-[0-9]{3,}$/);
      const header = await adminRow(
        'SELECT kind,type,action,target_count,status,workflow FROM cc.jobs WHERE job_id=$1',
        [created.jobId],
      );
      assert.deepEqual(header, {
        kind: 'device-import-apply',
        type: 'deviceImportApply',
        action: 'apply-device-import',
        target_count: 2,
        status: 'accepted',
        workflow: 'job_execution',
      });
      await assert.rejects(
        createJob(limited, 'deviceImportApply', 'apply-device-import', 1),
        (error) =>
          error.code === '22023' && error.detail === 'permission-changed',
      );
      const reference = jobs.at(-1);
      const stored = await adminRow('SELECT 1 FROM cc.jobs WHERE job_id=$1', [
        reference,
      ]);
      assert.equal(stored, undefined);
    },
  );

  await check(
    'G6 plan lock: locked, requester, grants, status permission, revision, expiry, and cancelled',
    async () => {
      const imp = await importJob();
      const open = await lock(actor, imp.jobId, imp.executionId, 1, []);
      assert.equal(open.outcome, 'locked');
      assert.equal(open.plan.planId, imp.executionId);
      assert.equal(open.plan.revision, 1);
      assert.equal(open.plan.state, 'open');
      assert.match(open.plan.expiresAt, /Z$/);
      assert.equal(
        (await lock(other, imp.jobId, imp.executionId, 1, [])).outcome,
        'not-found',
      );
      assert.equal(
        (await lock(actor, imp.jobId, imp.executionId, 1, ['devices:acl']))
          .outcome,
        'forbidden',
      );
      const stale = await lock(actor, imp.jobId, imp.executionId, 2, []);
      assert.equal(stale.outcome, 'conflict');
      assert.equal(stale.plan.revision, 1);

      const expired = await importJob();
      await admin(
        'ALTER TABLE cc.job_executions DISABLE TRIGGER cc.enforce_job_execution_update',
      ).catch(async () =>
        admin('ALTER TABLE cc.job_executions DISABLE TRIGGER USER'),
      );
      try {
        await admin(
          "UPDATE cc.job_executions SET finished_at=clock_timestamp()-interval '2 hours' WHERE execution_id=$1",
          [expired.executionId],
        );
      } finally {
        await admin(
          'ALTER TABLE cc.job_executions ENABLE TRIGGER cc.enforce_job_execution_update',
        ).catch(async () =>
          admin('ALTER TABLE cc.job_executions ENABLE TRIGGER USER'),
        );
      }
      const late = await lock(actor, expired.jobId, expired.executionId, 1, []);
      assert.equal(late.outcome, 'expired');
      assert.equal(late.plan.state, 'open');

      const cancelled = await importJob();
      await admin(
        "INSERT INTO cc.import_plans(job_id,revision,state,changed_by,changed_at) VALUES($1,2,'cancelled',$2,clock_timestamp())",
        [cancelled.jobId, actor.id],
      );
      const closed = await lock(
        actor,
        cancelled.jobId,
        cancelled.executionId,
        1,
        [],
      );
      assert.equal(closed.outcome, 'conflict');
      assert.equal(closed.plan.state, 'cancelled');
    },
  );

  await check(
    'an audit:read holder sees the job and both plan writers answer not-found',
    async () => {
      const imp = await importJob();
      const applyJob = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const auditor = await principal('audit@example.org', ['audit:read']);
      assert.equal(
        (
          await adminRow(
            'SELECT cc.job_visible($1,$2,$3,$4,NULL::text[]) AS visible',
            [auditor.id, auditor.version, customer, actor.id],
          )
        ).visible,
        true,
        'The audit grant sees the job of another person.',
      );
      assert.equal(
        (await lock(auditor, imp.jobId, imp.executionId, 1, [])).outcome,
        'not-found',
      );
      assert.equal(
        (
          await execute(
            auditor,
            imp.jobId,
            imp.executionId,
            1,
            [],
            applyJob.jobId,
          )
        ).outcome,
        'not-found',
      );
      assert.equal(
        (
          await adminRow(
            'SELECT count(*)::integer AS n FROM cc.import_plans WHERE job_id=$1',
            [imp.jobId],
          )
        ).n,
        0,
      );
    },
  );

  await check(
    'G20 an old-model import job answers not-found and no import read',
    async () => {
      const oldJobId = randomUUID();
      jobs.push(oldJobId);
      await admin(
        `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,correlation_id,batch_size,action)
         VALUES($1,cc.job_display_id('IMP',nextval('cc.job_number_imp')),$2,'device-import','rows','completed',$3,1,$4,1000,'validate-device-import')`,
        [oldJobId, customer, actor.id, randomUUID()],
      );
      const answer = await lock(actor, oldJobId, randomUUID(), 1, []);
      assert.equal(answer.outcome, 'not-found');
      const read = await call(
        'SELECT cc.read_import_job($1::uuid,$2::integer,$3::text,$4::text) AS result',
        [actor.id, actor.version, customer, 'IMP-999999'],
      );
      assert.equal(read, null);
    },
  );

  await check(
    'G7 and G8 execute_import_plan writes one executed plan and repeats the same answer',
    async () => {
      const imp = await importJob();
      const applyJob = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        3,
      );
      const written = await execute(
        actor,
        imp.jobId,
        imp.executionId,
        1,
        [],
        applyJob.jobId,
      );
      assert.equal(written.outcome, 'executed');
      assert.equal(written.plan.state, 'executed');
      assert.equal(written.plan.revision, 2);
      assert.equal(written.plan.changedBy, actor.id);
      const stored = await adminRow(
        'SELECT revision,state,apply_job_id,changed_by FROM cc.import_plans WHERE job_id=$1',
        [imp.jobId],
      );
      assert.deepEqual(stored, {
        revision: 2,
        state: 'executed',
        apply_job_id: applyJob.jobId,
        changed_by: actor.id,
      });
      const read = await call(
        'SELECT cc.read_import_job($1::uuid,$2::integer,$3::text,$4::text) AS result',
        [actor.id, actor.version, customer, imp.displayId],
      );
      assert.equal(read.plan.state, 'executed');
      assert.equal(read.plan.revision, 2);
      assert.deepEqual(read.applyJob, {
        jobId: applyJob.jobId,
        displayId: applyJob.displayId,
        targetCount: 3,
      });
      const repeatedLock = await lock(actor, imp.jobId, imp.executionId, 1, []);
      assert.equal(repeatedLock.outcome, 'executed');
      assert.deepEqual(repeatedLock.applyJob, read.applyJob);
      const secondApply = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        3,
      );
      const repeated = await execute(
        actor,
        imp.jobId,
        imp.executionId,
        1,
        [],
        secondApply.jobId,
      );
      assert.equal(repeated.outcome, 'executed');
      assert.deepEqual(repeated.applyJob, read.applyJob);
      const count = (
        await adminRow(
          'SELECT count(*)::integer AS count FROM cc.import_plans WHERE job_id=$1',
          [imp.jobId],
        )
      ).count;
      assert.equal(count, 1);
      const applyOnRepeat = await adminRow(
        'SELECT apply_job_id FROM cc.import_plans WHERE job_id=$1',
        [imp.jobId],
      );
      assert.equal(applyOnRepeat.apply_job_id, applyJob.jobId);
      const cancelled = await call(
        'SELECT cc.cancel_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer) AS result',
        [actor.id, actor.version, customer, imp.jobId, imp.executionId, 2],
      );
      assert.equal(cancelled.outcome, 'conflict');
      assert.equal(cancelled.plan.state, 'executed');
    },
  );

  await check(
    'S3B2 an import apply move records the source path and the destination once',
    async () => {
      await setupApi();
      const suffix = randomUUID().slice(0, 8);
      const source = '/Schools/Smith/Students';
      const destination = '/Schools/Jones/Students';
      const entries = [
        { deviceId: `s2b7-imp-${suffix}-1`, serialNumber: 'SN-s2b7-1' },
        { deviceId: `s2b7-imp-${suffix}-2`, serialNumber: 'SN-s2b7-2' },
      ];
      for (const entry of entries)
        await insertDevice(entry.deviceId, source, entry.serialNumber);
      const validate = await createJob(
        actor,
        'deviceImportValidate',
        'validate-device-import',
      );
      const validationExecution = await finishedExecution(validate.jobId);
      await writeMoveValidationFiles(
        validate.jobId,
        validationExecution,
        entries,
        source,
        destination,
      );
      const answer = await runExecute(
        actor,
        validate.displayId,
        validationExecution,
      );
      assert.equal(answer.plan.state, 'executed');
      assert.equal(answer.receipts.length, 1);
      const applyJobId = answer.receipts[0].jobId;
      jobs.push(applyJobId);
      const row = await adminRow(
        'SELECT type,target_count,target_org_unit_paths FROM cc.jobs WHERE job_id=$1',
        [applyJobId],
      );
      assert.equal(row.type, 'deviceImportApply');
      assert.equal(row.target_count, 2);
      assert.deepEqual(row.target_org_unit_paths, [source, destination]);
      const config = await store.readJson(
        paths.jobConfigPath(applyJobId),
        4 * 1024 * 1024,
      );
      assert.deepEqual(config.data.recorded, {
        [entries[0].deviceId]: {
          orgUnitPath: source,
          serialNumber: 'SN-s2b7-1',
        },
        [entries[1].deviceId]: {
          orgUnitPath: source,
          serialNumber: 'SN-s2b7-2',
        },
      });
    },
  );

  await check(
    'S2B6 scoped coverage opens import jobs and plan functions, and a lost action through a role save refuses them',
    async () => {
      await publishUnits(tree());
      const scoped = await scopedPrincipal('apply', importActions, [
        [SMITH, true],
      ]);
      const imp = await importJob(scoped);
      const applyJob = await createJob(
        scoped,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const locked = await lock(scoped, imp.jobId, imp.executionId, 1, []);
      assert.equal(locked.outcome, 'locked');
      const written = await execute(
        scoped,
        imp.jobId,
        imp.executionId,
        1,
        [],
        applyJob.jobId,
      );
      assert.equal(written.outcome, 'executed');
      const saved = await saveRole(
        adminActor,
        scoped.roleId,
        1,
        scoped.roleName,
        ['devices:read', 'devices:write'],
      );
      assert.equal(saved.affectedPrincipals, 1);
      const state = await refreshState(scoped);
      assert.equal(state.permission_version, 2);
      assert.deepEqual(
        await admin(
          "SELECT action FROM cc.access_scope_paths WHERE principal_id=$1 AND action='devices:bulk-actions'",
          [scoped.id],
        ),
        [],
        'the lost action leaves no scope path',
      );
      assert.equal(
        (await lock(scoped, imp.jobId, imp.executionId, 2, [])).outcome,
        'forbidden',
      );
      assert.equal(
        (
          await execute(
            scoped,
            imp.jobId,
            imp.executionId,
            2,
            [],
            applyJob.jobId,
          )
        ).outcome,
        'forbidden',
      );
      assert.equal(
        (await cancelImport(scoped, imp.jobId, imp.executionId, 2)).outcome,
        'forbidden',
      );
    },
  );

  await check(
    'S2B6 a changed or null execution scope revision answers scope-changed at lock and execute',
    async () => {
      const scoped = await principal(
        'scope-changed@example.org',
        importActions,
      );
      const imp = await importJob(scoped);
      const applyJob = await createJob(
        scoped,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      await admin(
        'UPDATE cc.application_principals SET scope_revision=scope_revision+1 WHERE id=$1',
        [scoped.id],
      );
      const locked = await lock(scoped, imp.jobId, imp.executionId, 1, []);
      assert.deepEqual(locked, { outcome: 'scope-changed' });
      const executed = await execute(
        scoped,
        imp.jobId,
        imp.executionId,
        1,
        [],
        applyJob.jobId,
      );
      assert.deepEqual(executed, { outcome: 'scope-changed' });
      assert.equal(
        (
          await adminRow(
            'SELECT count(*)::integer AS count FROM cc.import_plans WHERE job_id=$1',
            [imp.jobId],
          )
        ).count,
        0,
      );
      const nullImp = await createJob(
        scoped,
        'deviceImportValidate',
        'validate-device-import',
      );
      const nullExecution = randomUUID();
      await admin(
        `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
          folder_path,run_subject,scope_revision,status,started_at,finished_at,success_count,
          failure_count)
         VALUES($1::uuid,$2::uuid,1,'start',$3,$4,$5::uuid,NULL,'completed',clock_timestamp(),
           clock_timestamp(),1,0)`,
        [
          nullExecution,
          nullImp.jobId,
          `s2b6-null-${nullExecution}`,
          `${nullImp.jobId}/${nullExecution}`,
          scoped.id,
        ],
      );
      await admin(
        "UPDATE cc.jobs SET status='completed',finished_at=clock_timestamp() WHERE job_id=$1",
        [nullImp.jobId],
      );
      const nullApply = await createJob(
        scoped,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const nullLocked = await lock(
        scoped,
        nullImp.jobId,
        nullExecution,
        1,
        [],
      );
      assert.deepEqual(nullLocked, { outcome: 'scope-changed' });
      const nullExecuted = await execute(
        scoped,
        nullImp.jobId,
        nullExecution,
        1,
        [],
        nullApply.jobId,
      );
      assert.deepEqual(nullExecuted, { outcome: 'scope-changed' });
      assert.equal(
        (
          await adminRow(
            'SELECT count(*)::integer AS count FROM cc.import_plans WHERE job_id=$1',
            [nullImp.jobId],
          )
        ).count,
        0,
      );
    },
  );

  await check(
    'S2B6 a real collection save that narrows or widens, a hierarchy publish, and a save during validation answer scope-changed while cancel still cancels',
    async () => {
      await setupApi();
      const rejectsScopeChanged = async (run) => {
        await assert.rejects(run, (error) => {
          assert.equal(error.getStatus(), 409);
          assert.deepEqual(error.getResponse(), { reason: 'scope-changed' });
          return true;
        });
      };
      const resultsFor = (imp) =>
        writeJson(
          paths.resultsPath(imp.jobId, imp.executionId),
          emptyOutputs('devices.csv', 128, 'sync-changes'),
        );

      // A save that narrows the collection from Smith to Smith Students only.
      const narrow = await scopedPrincipal('narrow', importActions, [
        [SMITH, true],
      ]);
      const narrowBefore = await stateOf(narrow.id);
      const narrowImp = await importJob(narrow);
      await resultsFor(narrowImp);
      const narrowApply = await createJob(
        narrow,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const savedNarrow = await saveCollection(
        adminActor,
        narrow.collectionId,
        1,
        narrow.collectionName,
        [[SMITH_STUDENTS, false]],
      );
      assert.equal(savedNarrow.affectedPrincipals, 1);
      const narrowAfter = await refreshState(narrow);
      assert.equal(
        narrowAfter.permission_version,
        narrowBefore.permission_version + 1,
      );
      assert.equal(narrowAfter.scope_revision, narrowBefore.scope_revision + 1);
      const narrowApplyBefore = await applyJobCount(narrow.id);
      await rejectsScopeChanged(() =>
        runExecute(narrow, narrowImp.displayId, narrowImp.executionId),
      );
      assert.equal(await applyJobCount(narrow.id), narrowApplyBefore);
      assert.equal(await plansFor(narrowImp.jobId), 0);
      assert.deepEqual(
        await lock(narrow, narrowImp.jobId, narrowImp.executionId, 1, []),
        { outcome: 'scope-changed' },
      );
      assert.deepEqual(
        await execute(
          narrow,
          narrowImp.jobId,
          narrowImp.executionId,
          1,
          [],
          narrowApply.jobId,
        ),
        { outcome: 'scope-changed' },
      );
      assert.equal(await plansFor(narrowImp.jobId), 0);
      const cancelled = await cancelImport(
        narrow,
        narrowImp.jobId,
        narrowImp.executionId,
        1,
      );
      assert.equal(cancelled.outcome, 'cancelled');
      assert.equal(cancelled.plan.revision, 2);
      assert.equal(cancelled.plan.state, 'cancelled');

      // A save that widens the collection from Smith Students to all of Smith.
      const widen = await scopedPrincipal('widen', importActions, [
        [SMITH_STUDENTS, false],
      ]);
      const widenBefore = await stateOf(widen.id);
      const widenImp = await importJob(widen);
      await resultsFor(widenImp);
      const widenApply = await createJob(
        widen,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const savedWiden = await saveCollection(
        adminActor,
        widen.collectionId,
        1,
        widen.collectionName,
        [[SMITH, true]],
      );
      assert.equal(savedWiden.affectedPrincipals, 1);
      const widenAfter = await refreshState(widen);
      assert.equal(
        widenAfter.permission_version,
        widenBefore.permission_version + 1,
      );
      assert.equal(widenAfter.scope_revision, widenBefore.scope_revision + 1);
      const widenApplyBefore = await applyJobCount(widen.id);
      await rejectsScopeChanged(() =>
        runExecute(widen, widenImp.displayId, widenImp.executionId),
      );
      assert.equal(await applyJobCount(widen.id), widenApplyBefore);
      assert.equal(await plansFor(widenImp.jobId), 0);
      assert.deepEqual(
        await lock(widen, widenImp.jobId, widenImp.executionId, 1, []),
        { outcome: 'scope-changed' },
      );
      assert.deepEqual(
        await execute(
          widen,
          widenImp.jobId,
          widenImp.executionId,
          1,
          [],
          widenApply.jobId,
        ),
        { outcome: 'scope-changed' },
      );
      assert.equal(await plansFor(widenImp.jobId), 0);

      // A real OrgUnit hierarchy publish that changes a path in the scoped subtree.
      const published = await scopedPrincipal('publish', importActions, [
        [SMITH, true],
      ]);
      const publishBefore = await stateOf(published.id);
      const publishImp = await importJob(published);
      await resultsFor(publishImp);
      const publishApply = await createJob(
        published,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const hierarchyBefore = await adminRow(
        'SELECT revision FROM cc.org_unit_hierarchy WHERE customer_id=$1',
        [customer],
      );
      const movedTree = tree();
      movedTree.find((unit) => unit.orgUnitId === SMITH_STAFF).orgUnitPath =
        '/Schools/Smith/Faculty';
      await publishUnits(movedTree);
      const hierarchyAfter = await adminRow(
        'SELECT revision FROM cc.org_unit_hierarchy WHERE customer_id=$1',
        [customer],
      );
      assert.ok(
        hierarchyAfter.revision > hierarchyBefore.revision,
        'the hierarchy revision rises on a path change',
      );
      const publishAfter = await refreshState(published);
      assert.notEqual(
        publishAfter.scope_revision,
        publishBefore.scope_revision,
      );
      const publishApplyBefore = await applyJobCount(published.id);
      await rejectsScopeChanged(() =>
        runExecute(published, publishImp.displayId, publishImp.executionId),
      );
      assert.equal(await applyJobCount(published.id), publishApplyBefore);
      assert.equal(await plansFor(publishImp.jobId), 0);
      assert.deepEqual(
        await lock(published, publishImp.jobId, publishImp.executionId, 1, []),
        { outcome: 'scope-changed' },
      );
      assert.deepEqual(
        await execute(
          published,
          publishImp.jobId,
          publishImp.executionId,
          1,
          [],
          publishApply.jobId,
        ),
        { outcome: 'scope-changed' },
      );
      assert.equal(await plansFor(publishImp.jobId), 0);
      await publishUnits(tree());

      // A real collection save while a validation execution is still running.
      const during = await scopedPrincipal('during', importActions, [
        [SMITH, true],
      ]);
      const duringBefore = await stateOf(during.id);
      const duringJob = await createJob(
        during,
        'deviceImportValidate',
        'validate-device-import',
      );
      const duringExecution = await beginExecution(duringJob.jobId);
      const duringApplyJob = await createJob(
        during,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const captured = await adminRow(
        'SELECT scope_revision FROM cc.job_executions WHERE execution_id=$1',
        [duringExecution],
      );
      assert.equal(captured.scope_revision, duringBefore.scope_revision);
      const savedDuring = await saveCollection(
        adminActor,
        during.collectionId,
        1,
        during.collectionName,
        [[SMITH_STUDENTS, false]],
      );
      assert.equal(savedDuring.affectedPrincipals, 1);
      const duringAfter = await refreshState(during);
      assert.equal(
        duringAfter.permission_version,
        duringBefore.permission_version + 1,
      );
      assert.equal(duringAfter.scope_revision, duringBefore.scope_revision + 1);
      await completeExecution(duringExecution);
      await writeJson(
        paths.resultsPath(duringJob.jobId, duringExecution),
        emptyOutputs('devices.csv', 128, 'sync-changes'),
      );
      const duringApplyBefore = await applyJobCount(during.id);
      await rejectsScopeChanged(() =>
        runExecute(during, duringJob.displayId, duringExecution),
      );
      assert.equal(await applyJobCount(during.id), duringApplyBefore);
      assert.equal(await plansFor(duringJob.jobId), 0);
      assert.deepEqual(
        await lock(during, duringJob.jobId, duringExecution, 1, []),
        { outcome: 'scope-changed' },
      );
      assert.deepEqual(
        await execute(
          during,
          duringJob.jobId,
          duringExecution,
          1,
          [],
          duringApplyJob.jobId,
        ),
        { outcome: 'scope-changed' },
      );
      assert.equal(await plansFor(duringJob.jobId), 0);
    },
  );

  await check(
    'S2B6 a repeated Execute after a scope change answers the stored receipt and creates no second job, and a lost action answers forbidden',
    async () => {
      await setupApi();
      const repeated = await scopedPrincipal('repeat', importActions, [
        [SMITH, true],
      ]);
      const repeatedBefore = await stateOf(repeated.id);
      const deviceId = `s2b6-repeat-${randomUUID().slice(0, 8)}`;
      await insertDevice(deviceId, '/Schools/Smith/Students', 'SN-repeat');
      const job = await createJob(
        repeated,
        'deviceImportValidate',
        'validate-device-import',
      );
      const executionId = await finishedExecution(job.jobId);
      await writeValidationFiles(
        job.jobId,
        executionId,
        deviceId,
        '/Schools/Smith/Students',
        'SN-repeat',
      );
      const first = await runExecute(repeated, job.displayId, executionId);
      assert.equal(first.plan.state, 'executed');
      assert.equal(first.receipts.length, 1);
      const applyJobId = first.receipts[0].jobId;
      jobs.push(applyJobId);
      assert.equal(await applyJobCount(repeated.id), 1);
      const saved = await saveCollection(
        adminActor,
        repeated.collectionId,
        1,
        repeated.collectionName,
        [[SMITH_STUDENTS, false]],
      );
      assert.equal(saved.affectedPrincipals, 1);
      const afterSave = await refreshState(repeated);
      assert.equal(
        afterSave.permission_version,
        repeatedBefore.permission_version + 1,
      );
      assert.equal(afterSave.scope_revision, repeatedBefore.scope_revision + 1);
      const repeat = await runExecute(repeated, job.displayId, executionId);
      assert.equal(repeat.plan.state, 'executed');
      assert.deepEqual(repeat.receipts, first.receipts);
      assert.equal(await applyJobCount(repeated.id), 1);
      assert.deepEqual(
        await adminRow(
          'SELECT revision,state,apply_job_id FROM cc.import_plans WHERE job_id=$1',
          [job.jobId],
        ),
        { revision: 2, state: 'executed', apply_job_id: applyJobId },
      );
      const dropped = await saveRole(
        adminActor,
        repeated.roleId,
        1,
        repeated.roleName,
        ['devices:read', 'devices:write'],
      );
      assert.equal(dropped.affectedPrincipals, 1);
      const afterRole = await refreshState(repeated);
      assert.equal(
        afterRole.permission_version,
        repeatedBefore.permission_version + 2,
      );
      await assert.rejects(
        () => runExecute(repeated, job.displayId, executionId),
        (error) => {
          assert.equal(error.getStatus(), 403);
          return true;
        },
      );
      assert.equal(await applyJobCount(repeated.id), 1);
    },
  );

  await check(
    'S2B6 two concurrent Execute calls through the API create one apply job',
    async () => {
      await setupApi();
      const concurrent = await scopedPrincipal('concurrent', importActions, [
        [SMITH, true],
      ]);
      const deviceId = `s2b6-conc-${randomUUID().slice(0, 8)}`;
      await insertDevice(deviceId, '/Schools/Smith', 'SN-conc');
      const job = await createJob(
        concurrent,
        'deviceImportValidate',
        'validate-device-import',
      );
      const executionId = await finishedExecution(job.jobId);
      await writeValidationFiles(
        job.jobId,
        executionId,
        deviceId,
        '/Schools/Smith',
        'SN-conc',
      );
      const first = await connect('cc-app', 'cc-app');
      const second = await connect('cc-app', 'cc-app');
      const tolerant = {
        openRead: (p) => store.openRead(p),
        exists: (p) => store.exists(p),
        write: (p, source, maxBytes) => store.write(p, source, maxBytes),
        readJson: async (p, maxBytes) => {
          for (let round = 0; round < 80; round += 1) {
            if (await store.exists(p)) return store.readJson(p, maxBytes);
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          return store.readJson(p, maxBytes);
        },
      };
      try {
        const firstExecute = new executeClass(
          databaseFor(first),
          jobStart,
          tolerant,
          {},
        );
        const secondExecute = new executeClass(
          databaseFor(second),
          jobStart,
          tolerant,
          {},
        );
        const session = routeSession(concurrent);
        const request = {
          planId: executionId,
          planRevision: 1,
          typedPhrase: null,
        };
        const [firstAnswer, secondAnswer] = await Promise.all([
          firstExecute.execute(
            session,
            current,
            job.displayId,
            request,
            randomUUID(),
            [],
          ),
          secondExecute.execute(
            session,
            current,
            job.displayId,
            request,
            randomUUID(),
            [],
          ),
        ]);
        assert.equal(firstAnswer.plan.state, 'executed');
        assert.equal(secondAnswer.plan.state, 'executed');
        const applyJobId = firstAnswer.receipts[0].jobId;
        assert.deepEqual(secondAnswer.receipts, firstAnswer.receipts);
        jobs.push(applyJobId);
        assert.equal(await applyJobCount(concurrent.id), 1);
        assert.deepEqual(
          await adminRow(
            'SELECT revision,state,apply_job_id FROM cc.import_plans WHERE job_id=$1',
            [job.jobId],
          ),
          { revision: 2, state: 'executed', apply_job_id: applyJobId },
        );
      } finally {
        await close(first);
        await close(second);
      }
    },
  );

  await check(
    'S2B6 after scope-changed the revalidate route prepares a new plan and that plan executes',
    async () => {
      await setupApi();
      const routeActor = await scopedPrincipal('revalidate', importActions, [
        [SMITH, true],
      ]);
      const deviceId = `s2b6-route-${randomUUID().slice(0, 8)}`;
      await insertDevice(deviceId, '/Schools/Smith/Students', 'SN-route');
      const oldJob = await createJob(
        routeActor,
        'deviceImportValidate',
        'validate-device-import',
      );
      await writeJson(paths.jobConfigPath(oldJob.jobId), {
        type: 'deviceImportValidate',
        jobId: oldJob.jobId,
        customerId: customer,
        options: {
          mode: 'sync-changes',
          source: {
            type: 'csv',
            path: paths.uploadPath(oldJob.jobId),
            name: 'devices.csv',
            sizeBytes: 128,
          },
          statusPermissions: [],
        },
        data: { devices: [] },
        batchSize: 1000,
      });
      await store.write(
        paths.uploadPath(oldJob.jobId),
        Buffer.from('Device ID\r\n'),
        1 << 20,
      );
      const oldExecution = await finishedExecution(oldJob.jobId);
      await writeJson(
        paths.resultsPath(oldJob.jobId, oldExecution),
        emptyOutputs('devices.csv', 128, 'sync-changes'),
      );
      const saved = await saveCollection(
        adminActor,
        routeActor.collectionId,
        1,
        routeActor.collectionName,
        [[SMITH_STUDENTS, false]],
      );
      assert.equal(saved.affectedPrincipals, 1);
      await refreshState(routeActor);
      const applyBefore = await applyJobCount(routeActor.id);
      await assert.rejects(
        () => runExecute(routeActor, oldJob.displayId, oldExecution),
        (error) => {
          assert.equal(error.getStatus(), 409);
          assert.deepEqual(error.getResponse(), { reason: 'scope-changed' });
          return true;
        },
      );
      assert.equal(await applyJobCount(routeActor.id), applyBefore);
      assert.equal(await plansFor(oldJob.jobId), 0);
      const receipt = await importsApi.revalidate(
        routeSession(routeActor),
        current,
        oldJob.displayId,
        randomUUID(),
      );
      jobs.push(receipt.jobId);
      assert.notEqual(receipt.jobId, oldJob.jobId);
      assert.equal(receipt.status, 'accepted');
      assert.equal(receipt.mode, 'sync-changes');
      const newExecution = await finishedExecution(receipt.jobId);
      await writeValidationFiles(
        receipt.jobId,
        newExecution,
        deviceId,
        '/Schools/Smith/Students',
        'SN-route',
      );
      const answer = await runExecute(
        routeActor,
        receipt.displayId,
        newExecution,
      );
      assert.equal(answer.plan.state, 'executed');
      assert.equal(answer.receipts.length, 1);
      const chgJobId = answer.receipts[0].jobId;
      jobs.push(chgJobId);
      assert.deepEqual(
        await adminRow(
          'SELECT revision,state,apply_job_id FROM cc.import_plans WHERE job_id=$1',
          [receipt.jobId],
        ),
        { revision: 2, state: 'executed', apply_job_id: chgJobId },
      );
      assert.equal(await applyJobCount(routeActor.id), 1);
      const chg = await adminRow(
        'SELECT kind,type,requested_by FROM cc.jobs WHERE job_id=$1',
        [chgJobId],
      );
      assert.deepEqual(chg, {
        kind: 'device-import-apply',
        type: 'deviceImportApply',
        requested_by: routeActor.id,
      });
    },
  );

  await check(
    'G10 execute_import_plan refuses another requester apply job and the check constraint holds',
    async () => {
      const imp = await importJob();
      const foreignApply = await createJob(
        other,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      await assert.rejects(
        execute(actor, imp.jobId, imp.executionId, 1, [], foreignApply.jobId),
        (error) =>
          error.code === '22023' &&
          /The apply job is invalid/.test(error.message),
      );
      const count = (
        await adminRow(
          'SELECT count(*)::integer AS count FROM cc.import_plans WHERE job_id=$1',
          [imp.jobId],
        )
      ).count;
      assert.equal(count, 0);
      await assert.rejects(
        admin(
          "INSERT INTO cc.import_plans(job_id,revision,state,changed_by,changed_at) VALUES($1,2,'executed',$2,clock_timestamp())",
          [imp.jobId, actor.id],
        ),
        (error) => error.code === '23514',
      );
      const applyJob = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      await assert.rejects(
        admin(
          "INSERT INTO cc.import_plans(job_id,revision,state,changed_by,changed_at,apply_job_id) VALUES($1,1,'open',$2,clock_timestamp(),$3)",
          [imp.jobId, actor.id, applyJob.jobId],
        ),
        (error) => error.code === '23514',
      );
    },
  );

  await check(
    'G7 execute_import_plan rechecks the requester after the wait on the plan row',
    async () => {
      const imp = await importJob();
      await admin(
        "INSERT INTO cc.import_plans(job_id,revision,state,changed_by,changed_at) VALUES($1,2,'cancelled',$2,clock_timestamp())",
        [imp.jobId, actor.id],
      );
      const blockedApply = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const holder = await connect('cc-migrator', 'cc-app');
      const waiter = await connect('cc-app', 'cc-app');
      try {
        await holder.query('BEGIN');
        await holder.query(
          'SELECT 1 FROM cc.import_plans WHERE job_id=$1 FOR UPDATE',
          [imp.jobId],
        );
        await waiter.query('BEGIN');
        const holderPid = await backendPid(holder);
        const waiterPid = await backendPid(waiter);
        const pending = waiter.query(
          'SELECT cc.execute_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[],$8::uuid) AS result',
          [
            actor.id,
            actor.version,
            customer,
            imp.jobId,
            imp.executionId,
            1,
            [],
            blockedApply.jobId,
          ],
        );
        await waitBlocked(waiterPid, holderPid);
        await admin(
          'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
          [actor.id],
        );
        await holder.query('COMMIT');
        const answer = (await pending).rows[0].result;
        await waiter.query('ROLLBACK');
        assert.equal(answer.outcome, 'forbidden');
        const row = await adminRow(
          'SELECT revision,state,apply_job_id FROM cc.import_plans WHERE job_id=$1',
          [imp.jobId],
        );
        assert.deepEqual(row, {
          revision: 2,
          state: 'cancelled',
          apply_job_id: null,
        });
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await waiter.query('ROLLBACK').catch(() => undefined);
        await holder.end().catch(() => undefined);
        await waiter.end().catch(() => undefined);
        await admin(
          'UPDATE cc.application_principals SET enabled=true WHERE id=$1',
          [actor.id],
        );
      }
      const control = await importJob();
      const controlApply = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const executed = await execute(
        actor,
        control.jobId,
        control.executionId,
        1,
        [],
        controlApply.jobId,
      );
      assert.equal(executed.outcome, 'executed');
    },
  );

  await check(
    'G9 a concurrent Execute waits on the job row and answers the stored executed plan',
    async () => {
      const imp = await importJob();
      const firstApply = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        2,
      );
      const secondApply = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        2,
      );
      const first = await connect('cc-app', 'cc-app');
      const second = await connect('cc-app', 'cc-app');
      try {
        await first.query('BEGIN');
        const locked = await first.query(
          'SELECT cc.lock_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[]) AS result',
          [
            actor.id,
            actor.version,
            customer,
            imp.jobId,
            imp.executionId,
            1,
            [],
          ],
        );
        assert.equal(locked.rows[0].result.outcome, 'locked');
        const wrote = await first.query(
          'SELECT cc.execute_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[],$8::uuid) AS result',
          [
            actor.id,
            actor.version,
            customer,
            imp.jobId,
            imp.executionId,
            1,
            [],
            firstApply.jobId,
          ],
        );
        assert.equal(wrote.rows[0].result.outcome, 'executed');
        await second.query('BEGIN');
        const firstPid = await backendPid(first);
        const secondPid = await backendPid(second);
        const waiting = second.query(
          'SELECT cc.execute_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[],$8::uuid) AS result',
          [
            actor.id,
            actor.version,
            customer,
            imp.jobId,
            imp.executionId,
            1,
            [],
            secondApply.jobId,
          ],
        );
        await waitBlocked(secondPid, firstPid);
        await first.query('COMMIT');
        const answer = (await waiting).rows[0].result;
        await second.query('ROLLBACK');
        assert.equal(answer.outcome, 'executed');
        assert.equal(answer.applyJob.jobId, firstApply.jobId);
        const row = await adminRow(
          'SELECT revision,state,apply_job_id FROM cc.import_plans WHERE job_id=$1',
          [imp.jobId],
        );
        assert.deepEqual(row, {
          revision: 2,
          state: 'executed',
          apply_job_id: firstApply.jobId,
        });
        const secondStill = await adminRow(
          'SELECT 1 AS present FROM cc.jobs WHERE job_id=$1',
          [secondApply.jobId],
        );
        assert.equal(secondStill.present, 1);
      } finally {
        await first.query('ROLLBACK').catch(() => undefined);
        await second.query('ROLLBACK').catch(() => undefined);
        await first.end().catch(() => undefined);
        await second.end().catch(() => undefined);
      }
    },
  );

  await check(
    'G10 execute_import_plan locks the job row before it reads the plan',
    async () => {
      const imp = await importJob();
      await admin(
        "INSERT INTO cc.import_plans(job_id,revision,state,changed_by,changed_at) VALUES($1,2,'cancelled',$2,clock_timestamp())",
        [imp.jobId, actor.id],
      );
      const applyJob = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        4,
      );
      const holder = await connect('cc-migrator', 'cc-app');
      const waiter = await connect('cc-app', 'cc-app');
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE', [
          imp.jobId,
        ]);
        await waiter.query('BEGIN');
        const holderPid = await backendPid(holder);
        const waiterPid = await backendPid(waiter);
        const pending = waiter.query(
          'SELECT cc.execute_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[],$8::uuid) AS result',
          [
            actor.id,
            actor.version,
            customer,
            imp.jobId,
            imp.executionId,
            1,
            [],
            applyJob.jobId,
          ],
        );
        await waitBlocked(waiterPid, holderPid);
        await holder.query('COMMIT');
        const answer = (await pending).rows[0].result;
        await waiter.query('ROLLBACK');
        assert.equal(answer.outcome, 'conflict');
        assert.equal(answer.plan.state, 'cancelled');
        const row = await adminRow(
          'SELECT revision,state,apply_job_id FROM cc.import_plans WHERE job_id=$1',
          [imp.jobId],
        );
        assert.deepEqual(row, {
          revision: 2,
          state: 'cancelled',
          apply_job_id: null,
        });
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await waiter.query('ROLLBACK').catch(() => undefined);
        await holder.end().catch(() => undefined);
        await waiter.end().catch(() => undefined);
      }
    },
  );

  await check(
    'G20 abandoning the CHG row stamps the plan row and it reads open at revision 1',
    async () => {
      const imp = await importJob();
      const applyJob = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const written = await execute(
        actor,
        imp.jobId,
        imp.executionId,
        1,
        [],
        applyJob.jobId,
      );
      assert.equal(written.outcome, 'executed');
      const abandoned = await call(
        'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
        [actor.id, actor.version, customer, applyJob.jobId],
      );
      assert.deepEqual(abandoned, { outcome: 'abandoned' });
      const row = await adminRow(
        'SELECT revision,state,apply_job_id,deleted_at,deleted_by FROM cc.import_plans WHERE job_id=$1',
        [imp.jobId],
      );
      assert.equal(row?.revision, 2);
      assert.equal(row?.state, 'executed');
      assert.equal(row?.apply_job_id, applyJob.jobId);
      assert.ok(row?.deleted_at instanceof Date);
      assert.equal(row?.deleted_by, actor.id);
      const reopened = await lock(actor, imp.jobId, imp.executionId, 1, []);
      assert.equal(reopened.outcome, 'locked');
      assert.equal(reopened.plan.revision, 1);
      const read = await call(
        'SELECT cc.read_import_job($1::uuid,$2::integer,$3::text,$4::text) AS result',
        [actor.id, actor.version, customer, imp.displayId],
      );
      assert.equal(read.plan.state, 'open');
      assert.equal(read.applyJob, null);
    },
  );

  await check(
    'C7 S6: abandoning a CHG job stamps its plan and the next execute revives the row',
    async () => {
      const abandon = async (jobId) =>
        call(
          'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
          [actor.id, actor.version, customer, jobId],
        );
      const imp = await importJob();
      const planRow = () =>
        adminRow(
          'SELECT revision,state,changed_by,apply_job_id,deleted_at,deleted_by FROM cc.import_plans WHERE job_id=$1',
          [imp.jobId],
        );
      const applyJob = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const written = await execute(
        actor,
        imp.jobId,
        imp.executionId,
        1,
        [],
        applyJob.jobId,
      );
      assert.equal(written.outcome, 'executed');
      assert.deepEqual(await abandon(applyJob.jobId), {
        outcome: 'abandoned',
      });
      const stamped = await planRow();
      assert.equal(stamped?.revision, 2);
      assert.equal(stamped?.state, 'executed');
      assert.equal(stamped?.apply_job_id, applyJob.jobId);
      assert.ok(
        stamped?.deleted_at instanceof Date,
        'the plan row keeps deleted_at',
      );
      assert.equal(stamped?.deleted_by, actor.id);
      const reopened = await lock(actor, imp.jobId, imp.executionId, 1, []);
      assert.equal(reopened.outcome, 'locked');
      assert.equal(reopened.plan.revision, 1);
      assert.equal(reopened.plan.state, 'open');
      const read = await call(
        'SELECT cc.read_import_job($1::uuid,$2::integer,$3::text,$4::text) AS result',
        [actor.id, actor.version, customer, imp.displayId],
      );
      assert.equal(read.plan.state, 'open');
      assert.equal(read.applyJob, null);
      const nextApply = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const next = await execute(
        actor,
        imp.jobId,
        imp.executionId,
        1,
        [],
        nextApply.jobId,
      );
      assert.equal(next.outcome, 'executed');
      const revived = await planRow();
      assert.equal(revived?.revision, 2);
      assert.equal(revived?.state, 'executed');
      assert.equal(revived?.apply_job_id, nextApply.jobId);
      assert.equal(revived?.deleted_at, null);
      assert.equal(revived?.deleted_by, null);
      assert.deepEqual(await abandon(nextApply.jobId), {
        outcome: 'abandoned',
      });
      const stampedAgain = await planRow();
      assert.ok(
        stampedAgain?.deleted_at instanceof Date,
        'the revived row stamps again',
      );
      assert.equal(stampedAgain?.deleted_by, actor.id);
      const cancelled = await call(
        'SELECT cc.cancel_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer) AS result',
        [actor.id, actor.version, customer, imp.jobId, imp.executionId, 1],
      );
      assert.equal(cancelled.outcome, 'cancelled');
      const cancelledRow = await planRow();
      assert.equal(cancelledRow?.revision, 2);
      assert.equal(cancelledRow?.state, 'cancelled');
      assert.equal(cancelledRow?.apply_job_id, null);
      assert.equal(cancelledRow?.deleted_at, null);
      assert.equal(cancelledRow?.deleted_by, null);
    },
  );

  const abandonJob = (jobId) =>
    call(
      'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
      [actor.id, actor.version, customer, jobId],
    );
  const readImport = (job) =>
    call(
      'SELECT cc.read_import_job($1::uuid,$2::integer,$3::text,$4::text) AS result',
      [actor.id, actor.version, customer, job.displayId],
    );
  const cancelPlan = (jobId, planId, revision = 1) =>
    call(
      'SELECT cc.cancel_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer) AS result',
      [actor.id, actor.version, customer, jobId, planId, revision],
    );

  await check(
    'C7 S7: an abandoned validation job reads as missing while a live validation job reads its header',
    async () => {
      const live = await createJob(
        actor,
        'deviceImportValidate',
        'validate-device-import',
      );
      const liveRead = await readImport(live);
      assert.equal(liveRead?.displayId, live.displayId);
      assert.equal(liveRead?.visible, true);
      const abandoned = await createJob(
        actor,
        'deviceImportValidate',
        'validate-device-import',
      );
      assert.equal(
        (await readImport(abandoned))?.displayId,
        abandoned.displayId,
        'the header reads before the abandon',
      );
      assert.deepEqual(await abandonJob(abandoned.jobId), {
        outcome: 'abandoned',
      });
      assert.equal(await readImport(abandoned), null);
    },
  );

  await check(
    'C7 S8: the plan entry points answer not-found for an abandoned validation job',
    async () => {
      const live = await createJob(
        actor,
        'deviceImportValidate',
        'validate-device-import',
      );
      const liveApply = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const livePlanId = randomUUID();
      assert.equal(
        (await lock(actor, live.jobId, livePlanId, 1, [])).outcome,
        'conflict',
      );
      assert.equal(
        (await cancelPlan(live.jobId, livePlanId)).outcome,
        'conflict',
      );
      assert.equal(
        (await execute(actor, live.jobId, livePlanId, 1, [], liveApply.jobId))
          .outcome,
        'conflict',
      );
      const abandoned = await createJob(
        actor,
        'deviceImportValidate',
        'validate-device-import',
      );
      assert.deepEqual(await abandonJob(abandoned.jobId), {
        outcome: 'abandoned',
      });
      const planId = randomUUID();
      assert.equal(
        (await lock(actor, abandoned.jobId, planId, 1, [])).outcome,
        'not-found',
      );
      assert.equal(
        (await cancelPlan(abandoned.jobId, planId)).outcome,
        'not-found',
      );
      assert.equal(
        (await execute(actor, abandoned.jobId, planId, 1, [], liveApply.jobId))
          .outcome,
        'not-found',
      );
    },
  );

  await check(
    'C7 S9: execute_import_plan refuses an abandoned apply job and accepts a live one',
    async () => {
      const imp = await importJob();
      const abandonedApply = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      assert.deepEqual(await abandonJob(abandonedApply.jobId), {
        outcome: 'abandoned',
      });
      await assert.rejects(
        execute(actor, imp.jobId, imp.executionId, 1, [], abandonedApply.jobId),
        (error) =>
          error.code === '22023' &&
          error.message === 'The apply job is invalid.',
      );
      assert.equal(
        (
          await adminRow(
            'SELECT count(*)::int AS count FROM cc.import_plans WHERE job_id=$1',
            [imp.jobId],
          )
        ).count,
        0,
        'the refused apply writes no plan row',
      );
      const liveApply = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const executed = await execute(
        actor,
        imp.jobId,
        imp.executionId,
        1,
        [],
        liveApply.jobId,
      );
      assert.equal(executed.outcome, 'executed');
      assert.equal(executed.plan.state, 'executed');
      assert.equal(executed.plan.revision, 2);
    },
  );

  await check(
    'G7 grants: runtime reads and writes through the functions only',
    async () => {
      const grants = await admin(
        "SELECT p.proname,n.nspname AS schema,g.grantee FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(p.proacl) g WHERE n.nspname='cc' AND p.proname IN ('lock_import_plan','execute_import_plan','read_import_job') AND g.grantee='cc-app'::regrole",
      );
      const names = new Set(grants.map((row) => row.proname));
      assert.deepEqual(
        names,
        new Set(['lock_import_plan', 'execute_import_plan', 'read_import_job']),
      );
      const job = await importJob();
      await assert.rejects(
        runtime.query(
          "INSERT INTO cc.import_plans(job_id,revision,state,changed_by,changed_at) VALUES($1,2,'cancelled',$2,clock_timestamp())",
          [job.jobId, actor.id],
        ),
        (error) => error.code === '42501',
      );
      await assert.rejects(
        runtime.query(
          "UPDATE cc.job_type_kinds SET cancel_permission='jobs:manage' WHERE type='deviceImportApply'",
        ),
        (error) => error.code === '42501',
      );
    },
  );

  await check(
    'R2 SQL: separate part observations keep an older field write from overwriting a newer one',
    async () => {
      const applyJob = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        2,
      );
      const executionId = (
        await adminRow(
          'SELECT cc.create_job_execution($1,$2,$3,$4,$5) AS result',
          [
            customer,
            applyJob.jobId,
            'start',
            randomUUID(),
            ['updateEntityCache'],
          ],
        )
      ).result.executionId;
      await admin(
        'SELECT cc.start_job_execution_step($1,$2,$3,$4::integer[])',
        [customer, executionId, 'updateEntityCache', [1]],
      );
      devices.push('r2-interleave', 'r2-control');
      await admin(
        `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,status,
          status_observed_at,notes,notes_observed_at,last_entity_sync)
         VALUES($1,'r2-interleave','SN-r2-interleave','/Schools/A','ACTIVE',
           '2026-12-12T09:00:00.000Z','newer-writer','2026-12-12T10:00:02.000Z',
           clock_timestamp())`,
        [customer],
      );
      await admin(
        `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,status,
          status_observed_at,notes,notes_observed_at,last_entity_sync)
         VALUES($1,'r2-control','SN-r2-control','/Schools/A','ACTIVE',
           '2026-12-12T09:00:00.000Z','stored-old','2026-12-12T09:59:59.000Z',
           clock_timestamp())`,
        [customer],
      );
      const answer = await call(
        'SELECT cc.apply_device_job_values($1,$2,$3,$4::jsonb) AS result',
        [
          customer,
          executionId,
          0,
          JSON.stringify([
            {
              deviceId: 'r2-interleave',
              observedAt: '2026-12-12T10:00:01.000Z',
              values: { notes: 'older-chg-field' },
            },
            {
              deviceId: 'r2-interleave',
              observedAt: '2026-12-12T10:00:03.000Z',
              values: { status: 'DISABLED' },
            },
            {
              deviceId: 'r2-control',
              observedAt: '2026-12-12T10:00:01.000Z',
              values: { notes: 'chg-field' },
            },
            {
              deviceId: 'r2-control',
              observedAt: '2026-12-12T10:00:03.000Z',
              values: { status: 'DISABLED' },
            },
          ]),
        ],
      );
      assert.equal(answer.applied, 4);
      const rows = await admin(
        `SELECT device_id,status,to_char(status_observed_at AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS status_at,notes,to_char(notes_observed_at AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS notes_at
         FROM cc.devices WHERE customer_id=$1 AND device_id IN ('r2-control','r2-interleave')
         ORDER BY device_id`,
        [customer],
      );
      assert.deepEqual(rows, [
        {
          device_id: 'r2-control',
          status: 'DISABLED',
          status_at: '2026-12-12T10:00:03.000Z',
          notes: 'chg-field',
          notes_at: '2026-12-12T10:00:01.000Z',
        },
        {
          device_id: 'r2-interleave',
          status: 'DISABLED',
          status_at: '2026-12-12T10:00:03.000Z',
          notes: 'newer-writer',
          notes_at: '2026-12-12T10:00:02.000Z',
        },
      ]);
    },
  );

  await check(
    'R6: a plan that expires during the apply-job lock wait answers expired without a write',
    async () => {
      const imp = await importJob();
      const applyJob = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      // A finished execution is immutable. The test seeds an expiry time one second ahead through
      // a replica-mode update, then holds the apply job row so the plan expires during the wait.
      const clockAdmin = await connect('postgres', 'cc-app');
      try {
        await clockAdmin.query('BEGIN');
        await clockAdmin.query('SET LOCAL session_replication_role=replica');
        await clockAdmin.query(
          `UPDATE cc.job_executions SET finished_at=clock_timestamp()-interval '1 hour'+interval '1 second'
           WHERE execution_id=$1`,
          [imp.executionId],
        );
        await clockAdmin.query('COMMIT');
      } finally {
        await close(clockAdmin);
      }
      const holder = await connect('cc-migrator', 'cc-app');
      const waiter = await connect('cc-app', 'cc-app');
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE', [
          applyJob.jobId,
        ]);
        await waiter.query('BEGIN');
        const holderPid = await backendPid(holder);
        const waiterPid = await backendPid(waiter);
        const pending = waiter.query(
          'SELECT cc.execute_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[],$8::uuid) AS result',
          [
            actor.id,
            actor.version,
            customer,
            imp.jobId,
            imp.executionId,
            1,
            [],
            applyJob.jobId,
          ],
        );
        await waitBlocked(waiterPid, holderPid);
        const expired = async () => {
          for (let round = 0; round < 200; round += 1) {
            const past = (
              await admin(
                `SELECT clock_timestamp()>=(SELECT finished_at+interval '1 hour'
                   FROM cc.job_executions WHERE execution_id=$1) AS past`,
                [imp.executionId],
              )
            )[0].past;
            if (past === true) return;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          throw new Error('The plan never expired during the wait.');
        };
        await expired();
        await holder.query('COMMIT');
        const answer = (await pending).rows[0].result;
        await waiter.query('ROLLBACK');
        assert.equal(answer.outcome, 'expired');
        const row = await adminRow(
          'SELECT 1 AS present FROM cc.import_plans WHERE job_id=$1',
          [imp.jobId],
        );
        assert.equal(row, undefined);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await waiter.query('ROLLBACK').catch(() => undefined);
        await holder.end().catch(() => undefined);
        await waiter.end().catch(() => undefined);
      }
    },
  );

  await check(
    'R6 control: a valid plan that waits on the apply-job lock writes the executed plan',
    async () => {
      const imp = await importJob();
      const applyJob = await createJob(
        actor,
        'deviceImportApply',
        'apply-device-import',
        1,
      );
      const holder = await connect('cc-migrator', 'cc-app');
      const waiter = await connect('cc-app', 'cc-app');
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM cc.jobs WHERE job_id=$1 FOR UPDATE', [
          applyJob.jobId,
        ]);
        await waiter.query('BEGIN');
        const holderPid = await backendPid(holder);
        const waiterPid = await backendPid(waiter);
        const pending = waiter.query(
          'SELECT cc.execute_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[],$8::uuid) AS result',
          [
            actor.id,
            actor.version,
            customer,
            imp.jobId,
            imp.executionId,
            1,
            [],
            applyJob.jobId,
          ],
        );
        await waitBlocked(waiterPid, holderPid);
        await holder.query('COMMIT');
        const answer = (await pending).rows[0].result;
        await waiter.query('COMMIT');
        assert.equal(answer.outcome, 'executed');
        assert.equal(answer.plan.revision, 2);
        assert.equal(answer.plan.state, 'executed');
        const row = await adminRow(
          'SELECT revision,state,apply_job_id FROM cc.import_plans WHERE job_id=$1',
          [imp.jobId],
        );
        assert.deepEqual(row, {
          revision: 2,
          state: 'executed',
          apply_job_id: applyJob.jobId,
        });
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await waiter.query('ROLLBACK').catch(() => undefined);
        await holder.end().catch(() => undefined);
        await waiter.end().catch(() => undefined);
      }
    },
  );

  await check(
    'R8: PUBLIC has no execute grant and an untrusted role is refused by the database',
    async () => {
      const acl = await admin(
        `SELECT p.proname,p.proacl IS NOT NULL AS acl_set,
          NOT EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0) AS no_public_grant,
          has_function_privilege('cc-app',p.oid,'EXECUTE') AS runtime
         FROM pg_proc p WHERE p.oid IN (
           to_regprocedure('cc.lock_import_plan(uuid,integer,text,uuid,uuid,integer,text[],text)'),
           to_regprocedure('cc.execute_import_plan(uuid,integer,text,uuid,uuid,integer,text[],uuid,text)'),
           to_regprocedure('cc.read_import_job(uuid,integer,text,text,text)')) ORDER BY p.proname`,
      );
      assert.deepEqual(acl, [
        {
          proname: 'execute_import_plan',
          acl_set: true,
          no_public_grant: true,
          runtime: true,
        },
        {
          proname: 'lock_import_plan',
          acl_set: true,
          no_public_grant: true,
          runtime: true,
        },
        {
          proname: 'read_import_job',
          acl_set: true,
          no_public_grant: true,
          runtime: true,
        },
      ]);
      const name = `cc-import-apply-outsider-${randomUUID().slice(0, 8)}`;
      const adminSession = await connect('postgres', 'cc-app');
      let outsider;
      let created = false;
      try {
        await adminSession.query(
          `CREATE ROLE "${name}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
        );
        created = true;
        await adminSession.query(
          `GRANT CONNECT ON DATABASE "cc-app" TO "${name}"`,
        );
        await adminSession.query(`GRANT USAGE ON SCHEMA cc TO "${name}"`);
        outsider = await connect(name, 'cc-app');
        const imp = await importJob();
        const applyJob = await createJob(
          actor,
          'deviceImportApply',
          'apply-device-import',
          1,
        );
        const refused = async (query) => {
          try {
            await query;
          } catch (error) {
            assert.equal(error.code, '42501');
            return error;
          }
          assert.fail('The untrusted role called the function.');
        };
        const lockDenied = await refused(
          outsider.query(
            'SELECT cc.lock_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[]) AS result',
            [
              actor.id,
              actor.version,
              customer,
              imp.jobId,
              imp.executionId,
              1,
              [],
            ],
          ),
        );
        assert.match(
          lockDenied.message,
          /permission denied for function lock_import_plan/,
        );
        const executeDenied = await refused(
          outsider.query(
            'SELECT cc.execute_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[],$8::uuid) AS result',
            [
              actor.id,
              actor.version,
              customer,
              imp.jobId,
              imp.executionId,
              1,
              [],
              applyJob.jobId,
            ],
          ),
        );
        assert.match(
          executeDenied.message,
          /permission denied for function execute_import_plan/,
        );
        const readDenied = await refused(
          outsider.query(
            'SELECT cc.read_import_job($1::uuid,$2::integer,$3::text,$4::text) AS result',
            [actor.id, actor.version, customer, imp.displayId],
          ),
        );
        assert.match(
          readDenied.message,
          /permission denied for function read_import_job/,
        );
      } finally {
        if (outsider !== undefined) await close(outsider);
        if (created) {
          await adminSession.query(
            `REVOKE CONNECT ON DATABASE "cc-app" FROM "${name}"`,
          );
          await adminSession.query(`REVOKE USAGE ON SCHEMA cc FROM "${name}"`);
          await adminSession.query(`DROP ROLE "${name}"`);
        }
        const remaining = (
          await adminSession.query(
            'SELECT rolname FROM pg_roles WHERE rolname=$1',
            [name],
          )
        ).rowCount;
        assert.equal(remaining, 0, 'the temporary role remains');
        await close(adminSession);
      }
    },
  );

  await check(
    'S2B6 a missing action refuses import plans before waiting on the plan row',
    async () => {
      const planActor = await principal(
        'plan-scope@example.org',
        importActions,
      );
      const imp = await importJob(planActor);
      const planId = imp.executionId;
      await admin(
        "INSERT INTO cc.import_plans(job_id,revision,state,changed_by,changed_at) VALUES($1,2,'cancelled',$2,clock_timestamp())",
        [imp.jobId, planActor.id],
      );
      await admin(
        "DELETE FROM cc.application_grants WHERE principal_id=$1 AND action='devices:bulk-actions'",
        [planActor.id],
      );
      const holder = await connect('cc-migrator', 'cc-app');
      const waiter = await connect('cc-app', 'cc-app');
      try {
        await holder.query('BEGIN');
        await holder.query(
          'SELECT 1 FROM cc.import_plans WHERE job_id=$1 FOR UPDATE',
          [imp.jobId],
        );
        const refused = async (text, values) => {
          await waiter.query('BEGIN');
          try {
            await waiter.query("SET LOCAL lock_timeout='500ms'");
            const result = await waiter.query(text, values);
            return result.rows[0].result;
          } finally {
            await waiter.query('ROLLBACK');
          }
        };
        const lockAnswer = await refused(
          'SELECT cc.lock_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[]) AS result',
          [planActor.id, planActor.version, customer, imp.jobId, planId, 1, []],
        );
        assert.deepEqual(
          lockAnswer,
          { outcome: 'forbidden' },
          JSON.stringify(lockAnswer),
        );
        const executeAnswer = await refused(
          'SELECT cc.execute_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,$7::text[],$8::uuid) AS result',
          [
            planActor.id,
            planActor.version,
            customer,
            imp.jobId,
            planId,
            1,
            [],
            randomUUID(),
          ],
        );
        assert.deepEqual(
          executeAnswer,
          { outcome: 'forbidden' },
          JSON.stringify(executeAnswer),
        );
        const cancelAnswer = await refused(
          'SELECT cc.cancel_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer) AS result',
          [planActor.id, planActor.version, customer, imp.jobId, planId, 1],
        );
        assert.deepEqual(
          cancelAnswer,
          { outcome: 'forbidden' },
          JSON.stringify(cancelAnswer),
        );
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await close(holder);
        await close(waiter);
      }
    },
  );

  if (tempDir !== undefined)
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  await admin('DELETE FROM cc.access_definition_changes WHERE actor_id=$1', [
    adminActor.id,
  ]).catch(() => undefined);
  await clearAccessRows(
    admin,
    {
      principals,
      roles: createdRoles,
      collections: createdCollections,
      assignments: createdAssignments,
    },
    { ignoreErrors: true },
  );
  const restoreErrors = [];
  const restore = async (label, run) => {
    try {
      await run();
    } catch (error) {
      restoreErrors.push(`${label}: ${error.message}`);
    }
  };
  await restore('org_unit_hierarchy', async () => {
    await admin('DELETE FROM cc.org_unit_hierarchy WHERE customer_id=$1', [
      customer,
    ]);
    if (saved.hierarchy.length)
      await admin(
        'INSERT INTO cc.org_unit_hierarchy SELECT * FROM jsonb_populate_recordset(NULL::cc.org_unit_hierarchy,$1::jsonb)',
        [JSON.stringify(saved.hierarchy)],
      );
  });
  await restore('org_units', async () => {
    await admin('DELETE FROM cc.org_units WHERE customer_id=$1', [customer]);
    if (saved.units.length)
      await admin(
        'INSERT INTO cc.org_units SELECT * FROM jsonb_populate_recordset(NULL::cc.org_units,$1::jsonb)',
        [JSON.stringify(saved.units)],
      );
  });
  await restore('org_unit_collection_entries', async () => {
    if (saved.entries.length)
      await admin(
        `UPDATE cc.org_unit_collection_entries e
            SET last_known_path=s.last_known_path
           FROM jsonb_populate_recordset(NULL::cc.org_unit_collection_entries,$1::jsonb) s
          WHERE e.collection_id=s.collection_id AND e.org_unit_id=s.org_unit_id`,
        [JSON.stringify(saved.entries)],
      );
  });
  await restore('device_sync_state', async () => {
    await admin('DELETE FROM cc.device_sync_state WHERE customer_id=$1', [
      customer,
    ]);
    if (saved.deviceSync.length)
      await admin(
        'INSERT INTO cc.device_sync_state SELECT * FROM jsonb_populate_recordset(NULL::cc.device_sync_state,$1::jsonb)',
        [JSON.stringify(saved.deviceSync)],
      );
  });
  await restore('user_sync_state', async () => {
    await admin('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
      customer,
    ]);
    if (saved.userSync.length)
      await admin(
        'INSERT INTO cc.user_sync_state SELECT * FROM jsonb_populate_recordset(NULL::cc.user_sync_state,$1::jsonb)',
        [JSON.stringify(saved.userSync)],
      );
  });
  await clearJobs(admin, 'job_id=ANY($1::uuid[])', [jobs]).catch(
    () => undefined,
  );
  await admin(
    'DELETE FROM cc.devices WHERE customer_id=$1 AND device_id=ANY($2::text[])',
    [customer, devices],
  ).catch(() => undefined);
  await admin(
    'DELETE FROM cc.application_principals WHERE id=ANY($1::uuid[])',
    [principals],
  ).catch(() => undefined);
  if (connectionState?.active !== true)
    await admin(
      'UPDATE cc.google_connection SET active=false WHERE singleton',
    ).catch(() => undefined);
  if (restoreErrors.length)
    failures.push(`cleanup restore: ${restoreErrors.join(' | ')}`);
  if (failures.length)
    throw new Error(`import apply jobs: ${failures.join(' | ')}`);
  return results;
}
