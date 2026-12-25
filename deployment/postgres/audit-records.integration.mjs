import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
// The production Nest classes read decorator metadata. The API build emits it; this target
// transpiles the sources with esbuild, which does not, so the harness supplies the tokens itself.
import 'reflect-metadata';
import {
  JOB_ACTION_LABELS,
  auditRecordPageSchema,
  auditRecordPersonSchema,
} from '@campus/application-contracts';

/**
 * Audit card 10: the Audit records read function (audit design section 7 and section 11 card 10).
 *
 * The checks cover the audit:read gate, every filter, the row fields, both owners, the scheduled
 * run after its schedule is deleted, the entity outcomes, the cursor, the sort tie break, the
 * page size, and the invalid filter, cursor, and limit refusals.
 *
 * Audit card 11 adds the HTTP route checks of `GET /api/audit/records` and the people read of the
 * Job owner filter through the production Nest controller, guard, and exception filter.
 */
const workspace = resolve(import.meta.dirname, '../..');
const load = (path) => import(pathToFileURL(resolve(workspace, path)).href);
export async function qualifyAuditRecordsRead({ runtime, migrator }) {
  const results = [];
  const failures = [];
  const issuer = 'https://audit-records.example.org';
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(
        `${name}: FAIL ${error.code ? `${error.code} ` : ''}${error.message}`,
      );
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  const rejectCode = (promise, code, pattern) =>
    assert.rejects(promise, (error) => {
      assert.equal(
        error.code,
        code,
        `expected SQLSTATE ${code}, got ${error.code}: ${error.message}`,
      );
      if (pattern) assert.match(error.message, pattern);
      return true;
    });
  const tag = randomUUID().slice(0, 8);
  // Fixture times sit relative to the test clock, on separate future days so each group stays
  // isolated from other suite rows.
  const testClock = Date.now();
  const dayString = (offset) =>
    new Date(testClock + offset * 86400000).toISOString().slice(0, 10);
  const clockAt = (offset, time) => `${dayString(offset)}T${time}Z`;
  const windowOf = (offset) => ({
    from: clockAt(offset, '00:00:00.000000'),
    to: clockAt(offset, '23:59:59.999999'),
  });
  const makePrincipal = async (label) => {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, `audit-records-${label}-${id}`, `Audit record ${label}`],
    );
    return id;
  };
  const fixtureOwner = await makePrincipal('fixture-owner');
  // The suite shares its connection, and a focused run creates one example.
  let connection = await adminRow(
    'SELECT customer_id,generation FROM cc.google_connection LIMIT 1',
  );
  if (!connection) {
    const customerId = 'C0auditrecords';
    const credential = randomUUID();
    await admin(
      `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
       VALUES($1,8001,$2,$3,$4,$5)`,
      [
        credential,
        customerId,
        JSON.stringify({
          format: 1,
          keyId: 'fixture-key',
          iv: '0123456789abcdef',
          tag: '0123456789abcdefghijkl',
          ciphertext: 'Zml4dHVyZQ',
        }),
        '123456',
        'admin@example.org',
      ],
    );
    await admin(
      `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,
        confirmed_by,encryption_key_id)
       VALUES($1,$2,8001,$3::jsonb,clock_timestamp(),$4,'fixture-key')`,
      [
        customerId,
        credential,
        JSON.stringify({
          customerId,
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
        fixtureOwner,
      ],
    );
    connection = { customer_id: customerId, generation: 8001 };
  }
  const customer = connection.customer_id;
  const generation = Number(connection.generation ?? 1);

  const grant = (id, action, scope) =>
    admin(
      'INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,$3::jsonb)',
      [id, action, JSON.stringify(scope)],
    );
  const makeAuditor = async (label) => {
    const id = await makePrincipal(label);
    await grant(id, 'audit:read', { kind: 'platform' });
    return id;
  };
  const makeJobsReader = async (label) => {
    const id = await makePrincipal(label);
    await grant(id, 'jobs:read', { kind: 'platform' });
    return id;
  };

  const makeJob = async ({
    type,
    requestedBy,
    action = null,
    scopeKind = 'devices',
    targetCount = 1,
  }) => {
    const jobId = randomUUID();
    const rows = await admin(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
         requested_by,generation,correlation_id,target_count,type,workflow,config_path,action)
       SELECT $1,cc.job_display_id(k.display_prefix,nextval(k.number_sequence)),$2,k.kind,
         CASE WHEN k.kind IN ('device-export','device-import') THEN 'rows' ELSE $3 END,
         k.entity_type,'accepted',$4,$5,$6,$7,k.type,'audit_records_test',$8,$9
       FROM cc.job_type_kinds k WHERE k.type=$10
       RETURNING job_id,display_id`,
      [
        jobId,
        customer,
        scopeKind,
        requestedBy,
        generation,
        randomUUID(),
        targetCount,
        `${jobId}/jobConfig.json`,
        action,
        type,
      ],
    );
    assert.equal(rows.length, 1, `job fixture type ${type}`);
    return rows[0];
  };

  const makeExecution = async (
    jobId,
    {
      at,
      trigger = 'start',
      status = 'completed',
      success = 1,
      failure = 0,
      skipped = 0,
      cancelled = 0,
      unknown = 0,
      expired = 0,
      runSubject,
      number = 1,
    } = {},
  ) => {
    const executionId = randomUUID();
    const terminal = [
      'completed',
      'completed-with-errors',
      'failed',
      'needs-review',
      'cancelled',
    ].includes(status);
    await admin(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
         status,folder_path,started_at,finished_at,success_count,failure_count,run_subject,begun_at,
         skipped_count,cancelled_count,unknown_count,expired_count)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz,
         CASE WHEN $9 THEN $8::timestamptz END,$10,$11,$12::uuid,$8::timestamptz,$13,$14,$15,$16)`,
      [
        executionId,
        jobId,
        number,
        trigger,
        `kestra-${randomUUID()}`,
        status,
        `${jobId}/${executionId}`,
        at,
        terminal,
        success,
        failure,
        runSubject,
        skipped,
        cancelled,
        unknown,
        expired,
      ],
    );
    return executionId;
  };

  const addIndexRow = async (
    executionId,
    jobId,
    {
      entityType = 'device',
      entityId,
      itemKey = entityId,
      outcome,
      actorId = null,
    },
  ) =>
    admin(
      `INSERT INTO cc.entity_job_index(customer_id,entity_type,item_key,entity_id,job_id,
         execution_id,batch,outcome,actor_id)
       VALUES($1,$2,$3,$4,$5,$6,NULL,$7,$8::uuid)`,
      [
        customer,
        entityType,
        itemKey,
        entityId,
        jobId,
        executionId,
        outcome,
        actorId,
      ],
    );

  const addEvent = async ({
    at,
    actor = null,
    event,
    correlation = randomUUID(),
    targetId = null,
    detail = null,
  }) => {
    const id = randomUUID();
    await admin(
      `INSERT INTO cc.security_events(id,occurred_at,actor_id,event,correlation_id,target_id,
         resource_scope,detail)
       VALUES($1,$2::timestamptz,$3::uuid,$4,$5,$6::uuid,NULL,$7)`,
      [id, at, actor, event, correlation, targetId, detail],
    );
    return { id, correlation };
  };

  const readRaw = (actor, { filters = {}, cursor = null, limit = null } = {}) =>
    runtime
      .query(
        'SELECT cc.read_audit_records($1,$2,$3::jsonb,$4::jsonb,$5) AS result',
        [
          actor,
          1,
          filters === null ? null : JSON.stringify(filters),
          cursor === null ? null : JSON.stringify(cursor),
          limit,
        ],
      )
      .then((answer) => answer.rows[0].result);
  const read = async (actor, options = {}) => {
    const page = await readRaw(actor, options);
    assert.ok(page && Array.isArray(page.rows), 'the answer holds a row array');
    return page;
  };
  const idOf = (row) => row.id;

  // Shared fixtures of the main group (day 30 from the test clock).
  const mainOwner = await makePrincipal('main-owner');
  const mainOther = await makePrincipal('main-other');
  const plainCaller = await makePrincipal('plain-caller');
  const jobsReader = await makeJobsReader('jobs-reader');
  const auditor = await makeAuditor('auditor');
  await grant(mainOwner, 'jobs:read', { kind: 'platform' });

  const mainWindow = windowOf(30);
  const atUpdate = clockAt(30, '12:00:00.123456');
  const atUser = clockAt(30, '12:00:05.000000');
  const atCategory = clockAt(30, '12:00:10.000000');
  const atExport = clockAt(30, '12:00:15.000000');
  const atSync = clockAt(30, '12:00:20.000000');
  const atOtherJob = clockAt(30, '12:00:25.000000');
  const deviceA = `audit-dev-A-${tag}`;
  const deviceB = `audit-dev-B-${tag}`;
  const deviceC = `audit-dev-C-${tag}`;
  const categoryEntity = `audit-cat-${tag}`;

  const updateJob = await makeJob({
    type: 'deviceUpdate',
    requestedBy: mainOwner,
    action: 'annotated-location',
    targetCount: 3,
  });
  const updateExecution = await makeExecution(updateJob.job_id, {
    at: atUpdate,
    status: 'completed-with-errors',
    success: 2,
    failure: 1,
    runSubject: mainOwner,
  });
  await addIndexRow(updateExecution, updateJob.job_id, {
    entityId: deviceA,
    outcome: 'succeeded',
    actorId: mainOwner,
  });
  await addIndexRow(updateExecution, updateJob.job_id, {
    entityId: deviceB,
    outcome: 'succeeded',
    actorId: mainOwner,
  });
  await addIndexRow(updateExecution, updateJob.job_id, {
    entityId: deviceC,
    outcome: 'failed',
    actorId: mainOwner,
  });

  const userJob = await makeJob({
    type: 'userAttributeUpdate',
    requestedBy: mainOwner,
    targetCount: 1,
  });
  const userExecution = await makeExecution(userJob.job_id, {
    at: atUser,
    success: 1,
    runSubject: mainOwner,
  });
  // The user row shares the device ID of device A so the entityId filter without entityType
  // matches both entity types.
  await addIndexRow(userExecution, userJob.job_id, {
    entityType: 'user',
    entityId: deviceA,
    outcome: 'succeeded',
    actorId: mainOwner,
  });

  const categoryJob = await makeJob({
    type: 'userSchemaChange',
    requestedBy: mainOwner,
    action: 'create-category',
    targetCount: 1,
  });
  const categoryExecution = await makeExecution(categoryJob.job_id, {
    at: atCategory,
    success: 1,
    runSubject: mainOwner,
  });
  await addIndexRow(categoryExecution, categoryJob.job_id, {
    entityType: 'userCategory',
    entityId: categoryEntity,
    outcome: 'succeeded',
    actorId: mainOwner,
  });

  const exportJob = await makeJob({
    type: 'deviceExport',
    requestedBy: mainOwner,
    targetCount: 25,
  });
  const exportExecution = await makeExecution(exportJob.job_id, {
    at: atExport,
    success: 1,
    runSubject: mainOwner,
  });

  const syncJob = await makeJob({
    type: 'deviceSync',
    requestedBy: mainOwner,
    targetCount: 40,
    scopeKind: 'devices',
  });
  const syncExecution = await makeExecution(syncJob.job_id, {
    at: atSync,
    success: 40,
    runSubject: mainOwner,
  });

  const otherJob = await makeJob({
    type: 'deviceUpdate',
    requestedBy: mainOther,
    action: 'annotated-location',
    targetCount: 1,
  });
  const otherExecution = await makeExecution(otherJob.job_id, {
    at: atOtherJob,
    success: 1,
    runSubject: mainOther,
  });

  // Target rows for the action labels.
  const roleId = randomUUID();
  const roleName = `Audit read role ${tag}`;
  await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
    roleId,
    roleName,
  ]);
  const collectionId = randomUUID();
  const collectionName = `Audit read collection ${tag}`;
  await admin(
    'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
    [collectionId, customer, collectionName],
  );
  const assignmentId = randomUUID();
  await admin(
    `INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id)
     VALUES($1,$2,$3,$4)`,
    [assignmentId, mainOther, roleId, collectionId],
  );

  const atRole = clockAt(30, '12:00:30.000000');
  const atCollection = clockAt(30, '12:00:31.000000');
  const atAssignment = clockAt(30, '12:00:32.000000');
  const atGrant = clockAt(30, '12:00:33.000000');
  const atSignin = clockAt(30, '12:00:34.000000');
  const atNullActor = clockAt(30, '12:00:35.000000');
  const atDenied = clockAt(30, '12:00:36.000000');
  const roleEvent = await addEvent({
    at: atRole,
    actor: mainOwner,
    event: 'role-changed',
    targetId: roleId,
  });
  const collectionEvent = await addEvent({
    at: atCollection,
    actor: mainOwner,
    event: 'collection-changed',
    targetId: collectionId,
  });
  const assignmentEvent = await addEvent({
    at: atAssignment,
    actor: mainOwner,
    event: 'assignment-changed',
    targetId: assignmentId,
  });
  const grantEvent = await addEvent({
    at: atGrant,
    actor: mainOwner,
    event: 'grants-changed',
    targetId: mainOther,
  });
  const signinEvent = await addEvent({
    at: atSignin,
    actor: mainOther,
    event: 'login-succeeded',
  });
  const nullActorEvent = await addEvent({
    at: atNullActor,
    actor: null,
    event: 'job-schedule-changed',
    targetId: updateJob.job_id,
    detail: 'paused:permission-changed',
  });
  const deniedEvent = await addEvent({
    at: atDenied,
    actor: mainOwner,
    event: 'login-denied',
    detail: 'invalid-credentials',
  });

  await check(
    'a caller without audit:read gets 42501, and a caller with jobs:read alone gets 42501',
    async () => {
      await rejectCode(
        readRaw(plainCaller, { filters: {} }),
        '42501',
        /Audit read authority is required/,
      );
      await rejectCode(
        readRaw(jobsReader, { filters: {} }),
        '42501',
        /Audit read authority is required/,
      );
      // The gate runs first, so a bad filter does not change the refusal.
      await rejectCode(
        readRaw(plainCaller, { filters: { bogus: true } }),
        '42501',
      );
      const page = await read(auditor, { filters: {} });
      assert.ok(page.rows.length > 0, 'an audit:read holder reads rows');
    },
  );

  await check(
    'the read function is SECURITY DEFINER, STABLE, fixed search path, and runtime-only',
    async () => {
      const row = await adminRow(
        `SELECT p.prosecdef, p.provolatile, p.proconfig,
            has_function_privilege('cc-app', p.oid, 'EXECUTE') AS runtime,
            has_function_privilege('public', p.oid, 'EXECUTE') AS open,
            has_function_privilege('cc-kestra', p.oid, 'EXECUTE') AS kestra
           FROM pg_proc p
           WHERE p.oid=to_regprocedure('cc.read_audit_records(uuid,integer,jsonb,jsonb,integer)')`,
      );
      assert.equal(row?.prosecdef, true);
      assert.equal(row?.provolatile, 's');
      assert.ok(
        Array.isArray(row?.proconfig) &&
          row.proconfig.some((entry) =>
            [
              'search_path=pg_catalog, cc',
              'search_path=pg_catalog,cc',
            ].includes(entry),
          ),
        'the search path is fixed',
      );
      assert.equal(row?.runtime, true);
      assert.equal(row?.open, false);
      assert.equal(row?.kestra, false);
    },
  );

  await check(
    'source narrows jobs, actions, and both, and the owner filter matches both row kinds',
    async () => {
      const jobs = await read(auditor, {
        filters: { source: 'jobs', ...mainWindow, owner: [mainOwner] },
      });
      assert.deepEqual(
        jobs.rows.map((row) => row.kind),
        ['job', 'job', 'job', 'job', 'job'],
      );
      assert.deepEqual(
        jobs.rows.map((row) => row.id),
        [
          syncExecution,
          exportExecution,
          categoryExecution,
          userExecution,
          updateExecution,
        ],
      );
      const actions = await read(auditor, {
        filters: {
          source: 'actions',
          from: atRole,
          to: atDenied,
          owner: [mainOwner],
        },
      });
      assert.deepEqual(
        actions.rows.map((row) => row.id),
        [
          deniedEvent.id,
          grantEvent.id,
          assignmentEvent.id,
          collectionEvent.id,
          roleEvent.id,
        ],
      );
      const both = await read(auditor, {
        filters: { ...mainWindow, owner: [mainOwner] },
      });
      assert.equal(both.matching, 10);
      assert.equal(both.rows.length, 10);
      assert.ok(both.rows.some((row) => row.kind === 'job'));
      assert.ok(both.rows.some((row) => row.kind === 'action'));
      const other = await read(auditor, {
        filters: { ...mainWindow, owner: [mainOther] },
      });
      assert.equal(other.matching, 2);
      assert.deepEqual(
        new Set(other.rows.map((row) => row.kind)),
        new Set(['job', 'action']),
      );
      assert.deepEqual(
        new Set(other.rows.map((row) => row.id)),
        new Set([otherExecution, signinEvent.id]),
      );
    },
  );

  await check(
    'the entityType filter matches cc.jobs.entity_type, and userCategory matches the index row',
    async () => {
      const devices = await read(auditor, {
        filters: { entityType: 'device', ...mainWindow, owner: [mainOwner] },
      });
      assert.deepEqual(
        new Set(devices.rows.map((row) => row.id)),
        new Set([updateExecution, exportExecution, syncExecution]),
      );
      assert.ok(devices.rows.every((row) => row.kind === 'job'));
      for (const row of devices.rows)
        assert.equal(
          'entityOutcome' in row,
          false,
          'no entity outcome without entityId',
        );
      const users = await read(auditor, {
        filters: { entityType: 'user', ...mainWindow, owner: [mainOwner] },
      });
      assert.deepEqual(
        new Set(users.rows.map((row) => row.id)),
        new Set([userExecution, categoryExecution]),
      );
      const categories = await read(auditor, {
        filters: {
          entityType: 'userCategory',
          ...mainWindow,
          owner: [mainOwner],
        },
      });
      assert.deepEqual(
        categories.rows.map((row) => row.id),
        [categoryExecution],
      );
      const actions = await read(auditor, {
        filters: {
          source: 'actions',
          entityType: 'device',
          ...mainWindow,
        },
      });
      assert.equal(actions.matching, 0);
      assert.deepEqual(actions.rows, []);
      assert.equal(actions.nextCursor, null);
    },
  );

  await check(
    'each device ID finds the update job with its own outcome, and entityId alone matches every type',
    async () => {
      const outcomes = [
        [deviceA, 'succeeded'],
        [deviceB, 'succeeded'],
        [deviceC, 'failed'],
      ];
      for (const [deviceId, outcome] of outcomes) {
        const page = await read(auditor, {
          filters: {
            source: 'jobs',
            entityType: 'device',
            entityId: deviceId,
            ...mainWindow,
            owner: [mainOwner],
          },
        });
        assert.deepEqual(
          page.rows.map((row) => row.id),
          [updateExecution],
        );
        assert.equal(page.rows[0].entityOutcome, outcome);
      }
      const shared = await read(auditor, {
        filters: {
          source: 'jobs',
          entityId: deviceA,
          ...mainWindow,
          owner: [mainOwner],
        },
      });
      assert.deepEqual(
        new Set(shared.rows.map((row) => row.id)),
        new Set([updateExecution, userExecution]),
      );
      assert.ok(shared.rows.every((row) => row.entityOutcome === 'succeeded'));
      const users = await read(auditor, {
        filters: {
          source: 'jobs',
          entityType: 'user',
          entityId: deviceA,
          ...mainWindow,
          owner: [mainOwner],
        },
      });
      assert.deepEqual(
        users.rows.map((row) => row.id),
        [userExecution],
      );
      const wrongType = await read(auditor, {
        filters: {
          source: 'jobs',
          entityType: 'user',
          entityId: deviceC,
          ...mainWindow,
          owner: [mainOwner],
        },
      });
      assert.equal(wrongType.matching, 0);
      const missing = await read(auditor, {
        filters: {
          source: 'jobs',
          entityId: `audit-missing-${tag}`,
          ...mainWindow,
          owner: [mainOwner],
        },
      });
      assert.equal(missing.matching, 0);
      assert.equal(missing.nextCursor, null);
    },
  );

  await check(
    'the job row carries the execution fields, the job fields, the owner, and the schedule link',
    async () => {
      const page = await read(auditor, {
        filters: {
          source: 'jobs',
          ...mainWindow,
          owner: [mainOwner],
        },
        limit: 100,
      });
      const row = page.rows.find((entry) => entry.id === updateExecution);
      assert.ok(row, 'the update execution lists');
      assert.equal(row.kind, 'job');
      assert.equal(row.at, atUpdate);
      assert.equal(row.jobId, updateJob.job_id);
      assert.equal(row.displayId, updateJob.display_id);
      assert.equal(row.type, 'deviceUpdate');
      assert.equal(row.number, 1);
      assert.equal(row.trigger, 'start');
      assert.equal(row.status, 'completed-with-errors');
      assert.equal(row.succeeded, 2);
      assert.equal(row.failed, 1);
      assert.equal(row.jobKind, 'device-update');
      assert.equal(row.jobAction, 'annotated-location');
      assert.equal(row.entityType, 'device');
      assert.deepEqual(row.scope, { kind: 'devices', deviceCount: 3 });
      assert.deepEqual(row.owner, {
        principalId: mainOwner,
        displayName: 'Audit record main-owner',
      });
      assert.equal(row.schedule, null);
      const exportRow = page.rows.find((entry) => entry.id === exportExecution);
      assert.ok(exportRow, 'the export execution lists');
      assert.equal(exportRow.type, 'deviceExport');
      assert.equal(exportRow.jobKind, 'device-export');
      assert.equal(exportRow.jobAction, null);
      assert.deepEqual(exportRow.scope, { kind: 'rows', deviceCount: 25 });
      const syncRow = page.rows.find((entry) => entry.id === syncExecution);
      assert.ok(syncRow, 'the sync execution lists');
      assert.equal(syncRow.type, 'deviceSync');
      assert.equal(syncRow.jobKind, 'inventory-refresh');
      assert.equal(syncRow.jobAction, null);
    },
  );

  await check(
    'a job row answers the four counts beside its failed count, and an entity filter answers each index outcome',
    async () => {
      const countsOwner = await makePrincipal('counts-owner');
      const outcomes = [
        'succeeded',
        'failed',
        'unknown',
        'expired',
        'skipped',
        'cancelled',
      ];
      // The failure count holds each item without a success. The second case gives each count its
      // own value, so no count can stand in for another one.
      const cases = [
        [
          { success: 38, failure: 10, unknown: 1, cancelled: 8 },
          [38, 1, 1, 0, 0, 8],
        ],
        [
          {
            success: 20,
            failure: 28,
            unknown: 3,
            expired: 7,
            skipped: 5,
            cancelled: 11,
          },
          [20, 2, 3, 7, 5, 11],
        ],
      ];
      for (const [index, [stored, expected]] of cases.entries()) {
        const job = await makeJob({
          type: 'deviceUpdate',
          requestedBy: countsOwner,
          action: 'annotated-location',
          targetCount: 48,
        });
        const executionId = await makeExecution(job.job_id, {
          at: clockAt(36, `12:00:0${index}.000000`),
          status: 'completed-with-errors',
          runSubject: countsOwner,
          ...stored,
        });
        const filters = { source: 'jobs', owner: [countsOwner] };
        for (const outcome of outcomes) {
          const entityId = `audit-${outcome}-${index}-${tag}`;
          await addIndexRow(executionId, job.job_id, {
            entityId,
            outcome,
            actorId: countsOwner,
          });
          const page = await read(auditor, {
            filters: { ...filters, entityType: 'device', entityId },
          });
          assert.deepEqual(
            page.rows.map((row) => [row.id, row.entityOutcome]),
            [[executionId, outcome]],
          );
        }
        const page = await read(auditor, { filters });
        const row = page.rows.find((entry) => entry.id === executionId);
        assert.deepEqual(
          outcomes.map((name) => row[name]),
          expected,
        );
      }
    },
  );

  await check(
    'the action row carries the event, actor, target label, detail, and correlation',
    async () => {
      const role = await read(auditor, {
        filters: {
          source: 'actions',
          actionType: ['role-changed'],
          from: atRole,
          to: atRole,
        },
      });
      assert.deepEqual(
        role.rows.map((row) => row.id),
        [roleEvent.id],
      );
      assert.deepEqual(role.rows[0], {
        kind: 'action',
        id: roleEvent.id,
        at: atRole,
        event: 'role-changed',
        actor: {
          principalId: mainOwner,
          displayName: 'Audit record main-owner',
        },
        targetId: roleId,
        targetLabel: roleName,
        detail: null,
        correlationId: roleEvent.correlation,
      });
      const collection = await read(auditor, {
        filters: {
          source: 'actions',
          actionType: ['collection-changed'],
          from: atCollection,
          to: atCollection,
        },
      });
      assert.equal(collection.rows[0].targetLabel, collectionName);
      const assignment = await read(auditor, {
        filters: {
          source: 'actions',
          actionType: ['assignment-changed'],
          from: atAssignment,
          to: atAssignment,
        },
      });
      assert.equal(assignment.rows[0].targetLabel, 'Audit record main-other');
      const principal = await read(auditor, {
        filters: {
          source: 'actions',
          actionType: ['grants-changed'],
          from: atGrant,
          to: atGrant,
        },
      });
      assert.equal(principal.rows[0].targetLabel, 'Audit record main-other');
      const signin = await read(auditor, {
        filters: {
          source: 'actions',
          actionType: ['login-succeeded'],
          from: atSignin,
          to: atSignin,
        },
      });
      assert.deepEqual(signin.rows[0].actor, {
        principalId: mainOther,
        displayName: 'Audit record main-other',
      });
      assert.equal(signin.rows[0].targetId, null);
      assert.equal(signin.rows[0].targetLabel, null);
      assert.equal(signin.rows[0].detail, null);
      const nullActor = await read(auditor, {
        filters: { source: 'actions', from: atNullActor, to: atNullActor },
      });
      assert.deepEqual(
        nullActor.rows.map((row) => row.id),
        [nullActorEvent.id],
      );
      assert.equal(nullActor.rows[0].actor, null);
      assert.equal(nullActor.rows[0].detail, 'paused:permission-changed');
      assert.equal(nullActor.rows[0].targetId, updateJob.job_id);
      assert.equal(nullActor.rows[0].targetLabel, updateJob.display_id);
    },
  );

  await check(
    'actionType narrows the actions, drops the jobs, and leaves impossible combinations empty',
    async () => {
      const one = await read(auditor, {
        filters: {
          actionType: ['role-changed'],
          from: mainWindow.from,
          to: mainWindow.to,
          owner: [mainOwner],
        },
      });
      assert.deepEqual(
        one.rows.map((row) => row.id),
        [roleEvent.id],
      );
      assert.equal(one.rows[0].kind, 'action');
      const two = await read(auditor, {
        filters: {
          actionType: ['role-changed', 'login-denied'],
          from: mainWindow.from,
          to: mainWindow.to,
          owner: [mainOwner],
        },
      });
      assert.deepEqual(
        two.rows.map((row) => row.id),
        [deniedEvent.id, roleEvent.id],
      );
      const jobsOnly = await read(auditor, {
        filters: {
          source: 'jobs',
          actionType: ['role-changed'],
          ...mainWindow,
        },
      });
      assert.equal(jobsOnly.matching, 0);
      assert.deepEqual(jobsOnly.rows, []);
      assert.equal(jobsOnly.nextCursor, null);
      const clash = await read(auditor, {
        filters: {
          source: 'all',
          entityType: 'device',
          actionType: ['role-changed'],
          ...mainWindow,
        },
      });
      assert.equal(clash.matching, 0);
      assert.deepEqual(clash.rows, []);
    },
  );

  await check(
    'from and to include both ends for job and action rows',
    async () => {
      const job = await read(auditor, {
        filters: {
          source: 'jobs',
          from: atUpdate,
          to: atUpdate,
          owner: [mainOwner],
        },
      });
      assert.deepEqual(
        job.rows.map((row) => row.id),
        [updateExecution],
      );
      assert.equal(job.rows[0].at, atUpdate);
      const action = await read(auditor, {
        filters: { source: 'actions', from: atRole, to: atRole },
      });
      assert.deepEqual(
        action.rows.map((row) => row.id),
        [roleEvent.id],
      );
      const window = await read(auditor, {
        filters: {
          source: 'jobs',
          from: clockAt(30, '12:00:00.000000'),
          to: atCategory,
          owner: [mainOwner],
        },
      });
      assert.deepEqual(
        window.rows.map((row) => row.id),
        [categoryExecution, userExecution, updateExecution],
      );
    },
  );

  await check(
    'the read accepts an uppercase owner ID and an offset timestamp form',
    async () => {
      const upper = await read(auditor, {
        filters: {
          source: 'jobs',
          ...mainWindow,
          owner: [mainOwner.toUpperCase()],
        },
      });
      assert.equal(upper.matching, 5);
      assert.deepEqual(
        new Set(upper.rows.map((row) => row.id)),
        new Set([
          updateExecution,
          userExecution,
          categoryExecution,
          exportExecution,
          syncExecution,
        ]),
      );
      const fromOffset = clockAt(30, '12:00:00.0000000').replace('Z', '+00:00');
      const toOffset = atUpdate.replace('Z', '+00:00');
      const withOffset = await read(auditor, {
        filters: {
          source: 'jobs',
          from: fromOffset,
          to: toOffset,
          owner: [mainOwner],
        },
      });
      assert.deepEqual(
        withOffset.rows.map((row) => row.id),
        [updateExecution],
      );
    },
  );

  await check(
    'bad filters raise 22023: unknown key, wrong type, bad value, and bad list',
    async () => {
      await rejectCode(readRaw(auditor, { filters: { bogus: true } }), '22023');
      await rejectCode(readRaw(auditor, { filters: [] }), '22023');
      await rejectCode(readRaw(auditor, { filters: 'x' }), '22023');
      for (const filters of [
        { source: 'other' },
        { source: 1 },
        { entityType: 'other' },
        { entityType: null },
        { entityId: '' },
        { entityId: 'e'.repeat(201) },
        { entityId: 5 },
        { from: 'yesterday' },
        { from: 1 },
        { to: clockAt(30, '25:00:00.000000') },
        { owner: 'not-an-array' },
        { owner: [] },
        {
          owner: Array.from({ length: 101 }, () => randomUUID()),
        },
        { owner: ['not-a-uuid'] },
        { owner: [1] },
        { actionType: [] },
        { actionType: ['not-an-event'] },
        { actionType: [1] },
        {
          actionType: Array.from({ length: 101 }, () => 'login-succeeded'),
        },
      ])
        await rejectCode(readRaw(auditor, { filters }), '22023');
      // A null p_filters means no filter.
      const unfiltered = await readRaw(auditor, { filters: null, limit: 1 });
      assert.equal(unfiltered.rows.length, 1);
      assert.ok(unfiltered.matching >= 10);
    },
  );

  await check('bad cursors and limits raise 22023', async () => {
    for (const limit of [0, -1, 101]) {
      await rejectCode(
        readRaw(auditor, { filters: { ...mainWindow }, limit }),
        '22023',
      );
    }
    for (const cursor of [
      [],
      'x',
      { at: atRole, kind: 'action' },
      { at: atRole, kind: 'action', id: randomUUID(), extra: 1 },
      { at: atRole, kind: 'other', id: randomUUID() },
      { at: atRole, kind: 'action', id: 'not-a-uuid' },
      { at: 'yesterday', kind: 'action', id: randomUUID() },
      { at: atRole, kind: 1, id: randomUUID() },
    ])
      await rejectCode(
        readRaw(auditor, { filters: { ...mainWindow }, cursor }),
        '22023',
      );
  });

  await check(
    'a scheduled run lists its run subject, its schedule, and keeps both after the schedule delete',
    async () => {
      const scheduleRequester = await makePrincipal('schedule-requester');
      const scheduleCreator = await makeAuditor('schedule-creator');
      await grant(scheduleCreator, 'jobs:manage', { kind: 'platform' });
      const dayWindow = windowOf(32);
      const atRun = clockAt(32, '10:00:00.000000');
      const atSystem = clockAt(32, '10:05:00.000000');
      const schedJob = await makeJob({
        type: 'deviceCommand',
        requestedBy: scheduleRequester,
        action: 'reboot',
        targetCount: 2,
      });
      const scheduleId = randomUUID();
      const scheduleRow = await adminRow(
        `INSERT INTO cc.job_schedules(schedule_id,job_id,frequency,run_time,timezone,start_date,
           enabled,kestra_flow_id,created_by)
         VALUES($1,$2,'daily','09:00','UTC',$4,true,'audit-read-schedule',$3)
         RETURNING display_number`,
        [scheduleId, schedJob.job_id, scheduleCreator, dayString(32)],
      );
      const scheduleNumber = Number(scheduleRow.display_number);
      const scheduleDisplay = `SCH-${
        scheduleNumber < 1000
          ? String(scheduleNumber).padStart(3, '0')
          : String(scheduleNumber)
      }`;
      const runExecution = await makeExecution(schedJob.job_id, {
        at: atRun,
        trigger: 'schedule',
        success: 2,
        runSubject: scheduleCreator,
      });
      const systemJob = await makeJob({
        type: 'deviceCommand',
        requestedBy: scheduleRequester,
        action: 'reboot',
        targetCount: 1,
      });
      const systemScheduleId = randomUUID();
      await admin(
        `INSERT INTO cc.job_schedules(schedule_id,job_id,frequency,run_time,timezone,start_date,
           enabled,kestra_flow_id,created_by,system)
         VALUES($1,$2,'daily','09:00','UTC',$4,true,'audit-read-system',$3,true)`,
        [systemScheduleId, systemJob.job_id, scheduleCreator, dayString(32)],
      );
      const systemExecution = await makeExecution(systemJob.job_id, {
        at: atSystem,
        trigger: 'schedule',
        success: 1,
        failure: 0,
        runSubject: null,
      });
      const byCreator = await read(auditor, {
        filters: { source: 'jobs', ...dayWindow, owner: [scheduleCreator] },
      });
      assert.deepEqual(
        byCreator.rows.map((row) => row.id),
        [runExecution],
      );
      assert.deepEqual(byCreator.rows[0].owner, {
        principalId: scheduleCreator,
        displayName: 'Audit record schedule-creator',
      });
      assert.equal(byCreator.rows[0].trigger, 'schedule');
      assert.deepEqual(byCreator.rows[0].schedule, {
        displayId: scheduleDisplay,
      });
      const byRequester = await read(auditor, {
        filters: { source: 'jobs', ...dayWindow, owner: [scheduleRequester] },
      });
      assert.equal(
        byRequester.matching,
        0,
        'the requester is not the owner of a scheduled run',
      );
      const all = await read(auditor, {
        filters: { source: 'jobs', ...dayWindow },
        limit: 100,
      });
      const systemRow = all.rows.find((row) => row.id === systemExecution);
      assert.ok(systemRow, 'the system run lists');
      assert.equal(systemRow.owner, null);
      const correlation = randomUUID();
      await runtime.query(
        'SELECT cc.delete_job_schedule($1,$2,$3,$4,$5) AS result',
        [scheduleCreator, 1, customer, schedJob.display_id, correlation],
      );
      const deleted = await adminRow(
        'SELECT deleted_at,deleted_by FROM cc.job_schedules WHERE schedule_id=$1',
        [scheduleId],
      );
      assert.ok(deleted.deleted_at, 'the schedule row stays with its stamp');
      assert.equal(deleted.deleted_by, scheduleCreator);
      const afterDelete = await read(auditor, {
        filters: { source: 'jobs', ...dayWindow, owner: [scheduleCreator] },
      });
      assert.deepEqual(
        afterDelete.rows.map((row) => row.id),
        [runExecution],
      );
      assert.deepEqual(afterDelete.rows[0].owner, {
        principalId: scheduleCreator,
        displayName: 'Audit record schedule-creator',
      });
      assert.deepEqual(afterDelete.rows[0].schedule, {
        displayId: scheduleDisplay,
      });
      const deleteEvent = await read(auditor, {
        filters: {
          source: 'actions',
          actionType: ['job-schedule-changed'],
          owner: [scheduleCreator],
        },
      });
      const deletedAction = deleteEvent.rows.find(
        (row) => row.correlationId === correlation,
      );
      assert.ok(deletedAction, 'the schedule delete writes an action row');
      assert.equal(deletedAction.detail, 'deleted');
      assert.equal(deletedAction.event, 'job-schedule-changed');
      assert.equal(deletedAction.targetId, schedJob.job_id);
      assert.equal(deletedAction.targetLabel, `Schedule ${scheduleDisplay}`);
    },
  );

  await check(
    'the default limit is 50, the maximum is 100, and paging reads every row once',
    async () => {
      const pageOwner = await makePrincipal('page-owner');
      const dayWindow = {
        from: clockAt(31, '00:00:00.000000'),
        to: clockAt(31, '00:05:00.000000'),
      };
      await admin(
        `INSERT INTO cc.security_events(id,occurred_at,actor_id,event,correlation_id)
         SELECT gen_random_uuid(),$2::timestamptz + (g||' seconds')::interval,$1,
           'login-succeeded',gen_random_uuid()
         FROM generate_series(0,59) g`,
        [pageOwner, clockAt(31, '00:00:00.000000')],
      );
      const base = { source: 'actions', owner: [pageOwner], ...dayWindow };
      const before = Date.now();
      const defaulted = await read(auditor, { filters: base });
      const after = Date.now();
      const observedAt = Date.parse(defaulted.observedAt);
      assert.ok(
        observedAt >= before - 1000 && observedAt <= after + 1000,
        'observedAt sits at the test clock',
      );
      assert.equal(defaulted.matching, 60);
      assert.equal(defaulted.rows.length, 50);
      assert.ok(defaulted.nextCursor, 'a next page exists');
      assert.equal(defaulted.nextCursor.kind, 'action');
      assert.equal(defaulted.nextCursor.at, clockAt(31, '00:00:10.000000'));
      assert.equal(
        defaulted.nextCursor.id,
        defaulted.rows[defaulted.rows.length - 1].id,
      );
      const maxed = await read(auditor, { filters: base, limit: 100 });
      assert.equal(maxed.rows.length, 60);
      assert.equal(maxed.nextCursor, null);
      assert.equal(maxed.rows[0].at, clockAt(31, '00:00:59.000000'));
      assert.equal(maxed.rows[59].at, clockAt(31, '00:00:00.000000'));
      const seen = [];
      let cursor = null;
      const pages = [];
      for (let index = 0; index < 3; index += 1) {
        const page = await read(auditor, {
          filters: base,
          cursor,
          limit: 25,
        });
        assert.equal(
          page.matching,
          60,
          'matching ignores the cursor and limit',
        );
        pages.push(page);
        seen.push(...page.rows.map(idOf));
        cursor =
          page.nextCursor === null
            ? null
            : {
                at: page.nextCursor.at,
                kind: page.nextCursor.kind,
                id: page.nextCursor.id,
              };
      }
      assert.equal(pages[0].rows.length, 25);
      assert.equal(pages[1].rows.length, 25);
      assert.equal(pages[2].rows.length, 10);
      assert.equal(pages[2].nextCursor, null);
      assert.equal(seen.length, 60);
      assert.equal(new Set(seen).size, 60);
    },
  );

  await check(
    'a row inserted above the cursor shifts no later page',
    async () => {
      const shiftOwner = await makePrincipal('shift-owner');
      const dayWindow = windowOf(33);
      const executions = [];
      for (let index = 0; index < 5; index += 1) {
        const job = await makeJob({
          type: 'deviceUpdate',
          requestedBy: shiftOwner,
          action: 'annotated-location',
          targetCount: 1,
        });
        const executionId = await makeExecution(job.job_id, {
          at: clockAt(33, `09:00:0${index}.000000`),
          success: 1,
          runSubject: shiftOwner,
        });
        executions.push(executionId);
      }
      const base = { source: 'jobs', owner: [shiftOwner], ...dayWindow };
      const first = await read(auditor, { filters: base, limit: 2 });
      assert.deepEqual(first.rows.map(idOf), [executions[4], executions[3]]);
      const cursor = first.nextCursor;
      assert.equal(cursor.at, clockAt(33, '09:00:03.000000'));
      const insertedJob = await makeJob({
        type: 'deviceUpdate',
        requestedBy: shiftOwner,
        action: 'annotated-location',
        targetCount: 1,
      });
      const inserted = await makeExecution(insertedJob.job_id, {
        at: clockAt(33, '09:00:10.000000'),
        success: 1,
        runSubject: shiftOwner,
      });
      const second = await read(auditor, {
        filters: base,
        cursor,
        limit: 2,
      });
      assert.deepEqual(second.rows.map(idOf), [executions[2], executions[1]]);
      assert.equal(second.matching, 6);
      const third = await read(auditor, {
        filters: base,
        cursor: second.nextCursor,
        limit: 2,
      });
      assert.deepEqual(third.rows.map(idOf), [executions[0]]);
      assert.equal(third.nextCursor, null);
      const fresh = await read(auditor, { filters: base, limit: 10 });
      assert.deepEqual(fresh.rows.map(idOf), [
        inserted,
        executions[4],
        executions[3],
        executions[2],
        executions[1],
        executions[0],
      ]);
    },
  );

  await check(
    'rows with an equal at order by kind, then id, and the cursor walks every one',
    async () => {
      const tieOwner = await makePrincipal('tie-owner');
      const tieAt = clockAt(34, '10:00:00.000000');
      const jobIds = [];
      for (let index = 0; index < 2; index += 1) {
        const job = await makeJob({
          type: 'deviceUpdate',
          requestedBy: tieOwner,
          action: 'annotated-location',
          targetCount: 1,
        });
        jobIds.push(
          await makeExecution(job.job_id, {
            at: tieAt,
            success: 1,
            runSubject: tieOwner,
          }),
        );
      }
      const actionIds = [];
      for (let index = 0; index < 2; index += 1) {
        const event = await addEvent({
          at: tieAt,
          actor: tieOwner,
          event: 'login-succeeded',
        });
        actionIds.push(event.id);
      }
      const filters = {
        source: 'all',
        owner: [tieOwner],
        from: tieAt,
        to: tieAt,
      };
      const page = await read(auditor, { filters });
      const expectedJobs = [...jobIds].sort().reverse();
      const expectedActions = [...actionIds].sort().reverse();
      assert.deepEqual(page.rows.map(idOf), [
        ...expectedJobs,
        ...expectedActions,
      ]);
      assert.deepEqual(
        page.rows.map((row) => row.kind),
        ['job', 'job', 'action', 'action'],
      );
      assert.ok(page.rows.every((row) => row.at === tieAt));
      const walked = [];
      let cursor = null;
      for (let index = 0; index < 4; index += 1) {
        const next = await read(auditor, {
          filters,
          cursor,
          limit: 1,
        });
        assert.equal(next.rows.length, 1);
        walked.push(next.rows[0].id);
        cursor = next.nextCursor;
      }
      assert.deepEqual(walked, [...expectedJobs, ...expectedActions]);
      assert.equal(cursor, null);
    },
  );

  let auditApp = null;
  let auditSession = null;
  /**
   * The production Audit records controller, `AuthGuard`, and exception filter in one real Nest
   * application. The esbuild target does not emit decorator metadata, so the harness supplies the
   * constructor tokens. Authentication is a synthetic session per request.
   */
  const startAuditRoutes = async () => {
    if (auditApp) return auditApp;
    const common = (await import('@nestjs/common')).default;
    const core = (await import('@nestjs/core')).default;
    const [
      { AuditRecordsController },
      { AuditRecordsService },
      { AuthGuard },
      { AuthService },
      { ApplicationExceptionFilter, securityHeaders },
    ] = await Promise.all([
      load('api/src/app/audit/audit-records.controller.ts'),
      load('api/src/app/audit/audit-records.ts'),
      load('api/src/app/auth/auth.guard.ts'),
      load('api/src/app/auth/auth.service.ts'),
      load('api/src/app/security.ts'),
    ]);
    class ConfigurationServiceToken {}
    Reflect.defineMetadata(
      'design:paramtypes',
      [AuditRecordsService],
      AuditRecordsController,
    );
    Reflect.defineMetadata(
      'design:paramtypes',
      [AuthService, core.Reflector, ConfigurationServiceToken],
      AuthGuard,
    );
    class AuditRoutesModule {}
    common.Module({
      controllers: [AuditRecordsController],
      providers: [
        {
          provide: AuditRecordsService,
          useValue: new AuditRecordsService({
            connection: {
              query: (text, values) => runtime.query(text, values),
            },
          }),
        },
        {
          provide: AuthService,
          useValue: {
            authenticate: async () => auditSession,
            recordDeniedRequest: async () => undefined,
          },
        },
        {
          provide: ConfigurationServiceToken,
          useValue: { auth: { publicOrigin: 'http://127.0.0.1' } },
        },
        { provide: core.Reflector, useValue: new core.Reflector() },
      ],
    })(AuditRoutesModule);
    const app = await core.NestFactory.create(AuditRoutesModule, {
      logger: false,
    });
    app.use(securityHeaders);
    app.useGlobalFilters(new ApplicationExceptionFilter());
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address();
    const base = `http://127.0.0.1:${port}`;
    auditApp = {
      request: async (path, actorId) => {
        auditSession = {
          identity: { id: actorId, permissionVersion: 1 },
        };
        const response = await fetch(`${base}${path}`);
        const body = await response.json();
        return { status: response.status, body };
      },
      close: () => app.close(),
    };
    return auditApp;
  };

  try {
    await check(
      'the audit records route answers 403 without audit:read and for a jobs:read holder alone',
      async () => {
        const { request } = await startAuditRoutes();
        const query = new URLSearchParams(mainWindow).toString();
        for (const caller of [plainCaller, jobsReader]) {
          const answer = await request(`/api/audit/records?${query}`, caller);
          assert.equal(answer.status, 403, `caller ${caller}`);
          assert.deepEqual(answer.body, { reason: 'forbidden' });
        }
      },
    );

    await check(
      'the audit records route answers 200 with job rows and action rows parsed by the card 10 contract',
      async () => {
        const { request } = await startAuditRoutes();
        const query = new URLSearchParams({
          ...mainWindow,
          owner: mainOwner,
          limit: '100',
        }).toString();
        const answer = await request(`/api/audit/records?${query}`, auditor);
        assert.equal(answer.status, 200);
        const page = auditRecordPageSchema.parse(answer.body);
        assert.equal(page.matching, 10);
        assert.equal(page.rows.length, 10);
        assert.equal(page.nextCursor, null);
        assert.equal(page.rows.filter((row) => row.kind === 'job').length, 5);
        assert.equal(
          page.rows.filter((row) => row.kind === 'action').length,
          5,
        );
        const update = page.rows.find((row) => row.id === updateExecution);
        assert.ok(update && update.kind === 'job');
        assert.equal(update.jobId, updateJob.job_id);
        assert.equal(update.displayId, updateJob.display_id);
        assert.equal(update.action, 'update-device-annotations');
        assert.equal(update.entityType, 'device');
        assert.equal(update.trigger, 'start');
        assert.equal(update.status, 'completed-with-errors');
        assert.equal(update.succeeded, 2);
        assert.equal(update.failed, 1);
        assert.deepEqual(update.scope, { kind: 'devices', deviceCount: 3 });
        assert.equal(update.schedule, null);
        assert.deepEqual(update.owner, {
          principalId: mainOwner,
          displayName: 'Audit record main-owner',
        });
        assert.equal('jobKind' in update, false);
        assert.equal('jobAction' in update, false);
        assert.equal('entityOutcome' in update, false);
        const exported = page.rows.find((row) => row.id === exportExecution);
        assert.ok(exported && exported.kind === 'job');
        assert.equal(exported.action, 'export-devices');
        assert.deepEqual(exported.scope, { kind: 'rows', deviceCount: 25 });
        const category = page.rows.find((row) => row.id === categoryExecution);
        assert.ok(category && category.kind === 'job');
        assert.equal(category.action, 'create-category');
        const role = page.rows.find((row) => row.id === roleEvent.id);
        assert.ok(role && role.kind === 'action');
        assert.equal(role.event, 'role-changed');
        assert.equal(role.targetId, roleId);
        assert.equal(role.targetLabel, roleName);
        assert.equal(role.detail, null);
        assert.equal(role.correlationId, roleEvent.correlation);
        assert.deepEqual(role.actor, {
          principalId: mainOwner,
          displayName: 'Audit record main-owner',
        });
        const denied = page.rows.find((row) => row.id === deniedEvent.id);
        assert.ok(denied && denied.kind === 'action');
        assert.equal(denied.event, 'login-denied');
        assert.equal(denied.detail, 'invalid-credentials');
      },
    );

    await check(
      'three pages through nextCursor return each row once',
      async () => {
        const { request } = await startAuditRoutes();
        const seen = [];
        const counts = [];
        let cursor = null;
        for (let index = 0; index < 3; index += 1) {
          const params = new URLSearchParams({
            ...mainWindow,
            owner: mainOwner,
            limit: '4',
          });
          if (cursor) params.set('cursor', cursor);
          const answer = await request(`/api/audit/records?${params}`, auditor);
          assert.equal(answer.status, 200);
          const page = auditRecordPageSchema.parse(answer.body);
          assert.equal(page.matching, 10);
          counts.push(page.rows.length);
          seen.push(...page.rows.map((row) => row.id));
          cursor = page.nextCursor;
          if (index < 2) {
            assert.ok(cursor, `page ${index + 1} holds a next cursor`);
            assert.match(cursor, /^[A-Za-z0-9_-]+$/);
            assert.ok(cursor.length >= 1 && cursor.length <= 1024);
          } else {
            assert.equal(cursor, null);
          }
        }
        assert.deepEqual(counts, [4, 4, 2]);
        assert.equal(seen.length, 10);
        assert.equal(new Set(seen).size, 10);
        assert.deepEqual(
          new Set(seen),
          new Set([
            updateExecution,
            userExecution,
            categoryExecution,
            exportExecution,
            syncExecution,
            roleEvent.id,
            collectionEvent.id,
            assignmentEvent.id,
            grantEvent.id,
            deniedEvent.id,
          ]),
        );
      },
    );

    await check(
      'the entityId filter and the owner filter narrow the route rows, and owner matches both row kinds',
      async () => {
        const { request } = await startAuditRoutes();
        const deviceParams = new URLSearchParams({
          ...mainWindow,
          source: 'jobs',
          entityType: 'device',
          entityId: deviceA,
          owner: mainOwner,
        });
        const device = await request(
          `/api/audit/records?${deviceParams}`,
          auditor,
        );
        assert.equal(device.status, 200);
        const devicePage = auditRecordPageSchema.parse(device.body);
        assert.equal(devicePage.matching, 1);
        assert.equal(devicePage.rows.length, 1);
        assert.equal(devicePage.rows[0].id, updateExecution);
        assert.equal(devicePage.rows[0].entityOutcome, 'succeeded');
        const sharedParams = new URLSearchParams({
          ...mainWindow,
          source: 'jobs',
          entityId: deviceA,
          owner: mainOwner,
        });
        const shared = await request(
          `/api/audit/records?${sharedParams}`,
          auditor,
        );
        assert.equal(shared.status, 200);
        const sharedPage = auditRecordPageSchema.parse(shared.body);
        assert.equal(sharedPage.matching, 2);
        assert.deepEqual(
          new Set(sharedPage.rows.map((row) => row.id)),
          new Set([updateExecution, userExecution]),
        );
        const ownerParams = new URLSearchParams({
          ...mainWindow,
          owner: mainOther,
        });
        const other = await request(
          `/api/audit/records?${ownerParams}`,
          auditor,
        );
        assert.equal(other.status, 200);
        const otherPage = auditRecordPageSchema.parse(other.body);
        assert.equal(otherPage.matching, 2);
        assert.deepEqual(
          new Set(otherPage.rows.map((row) => row.kind)),
          new Set(['job', 'action']),
        );
        assert.deepEqual(
          new Set(otherPage.rows.map((row) => row.id)),
          new Set([otherExecution, signinEvent.id]),
        );
      },
    );

    await check(
      'S4-B3: the history of one user holds one row of an account job with its action label and its outcome',
      async () => {
        const { request } = await startAuditRoutes();
        const accountOwner = await makePrincipal('account-owner');
        const accountJob = await makeJob({
          type: 'userAccountAction',
          requestedBy: accountOwner,
          action: 'suspend',
          targetCount: 2,
        });
        const accountExecution = await makeExecution(accountJob.job_id, {
          at: clockAt(35, '12:00:00.000000'),
          status: 'needs-review',
          success: 1,
          failure: 1,
          unknown: 1,
          runSubject: accountOwner,
        });
        const outcomes = [
          [`audit-account-done-${tag}`, 'succeeded'],
          [`audit-account-unknown-${tag}`, 'unknown'],
        ];
        for (const [entityId, outcome] of outcomes)
          await addIndexRow(accountExecution, accountJob.job_id, {
            entityType: 'user',
            entityId,
            outcome,
            actorId: accountOwner,
          });
        for (const [entityId, outcome] of outcomes) {
          const params = new URLSearchParams({
            source: 'jobs',
            entityType: 'user',
            entityId,
          });
          const answer = await request(`/api/audit/records?${params}`, auditor);
          assert.equal(answer.status, 200);
          const page = auditRecordPageSchema.parse(answer.body);
          assert.equal(page.matching, 1);
          assert.deepEqual(
            page.rows.map((row) => [
              row.id,
              row.displayId,
              JOB_ACTION_LABELS[row.action],
              row.entityOutcome,
              row.failed,
              row.unknown,
            ]),
            [
              [
                accountExecution,
                accountJob.display_id,
                'Suspend users',
                outcome,
                0,
                1,
              ],
            ],
          );
        }
      },
    );

    await check(
      'the audit records route answers 400 for a bad query, a bad cursor, and a SQL filter refusal',
      async () => {
        const { request } = await startAuditRoutes();
        const badQuery = await request('/api/audit/records?bogus=1', auditor);
        assert.equal(badQuery.status, 400);
        assert.equal(badQuery.body.code, 'invalid-request');
        const badLimit = await request('/api/audit/records?limit=101', auditor);
        assert.equal(badLimit.status, 400);
        assert.equal(badLimit.body.code, 'invalid-request');
        const badCursor = await request(
          '/api/audit/records?cursor=not-a-cursor',
          auditor,
        );
        assert.equal(badCursor.status, 400);
        assert.deepEqual(badCursor.body, { reason: 'invalid-cursor' });
        const badFilter = await request(
          '/api/audit/records?from=0000-01-01T00:00:00Z',
          auditor,
        );
        assert.equal(badFilter.status, 400);
        assert.deepEqual(badFilter.body, { reason: 'invalid-audit-filter' });
      },
    );

    await check(
      'the audit people route answers 403 without audit:read and lists job owners and action actors with audit:read',
      async () => {
        const { request } = await startAuditRoutes();
        for (const caller of [plainCaller, jobsReader]) {
          const refused = await request('/api/audit/people', caller);
          assert.equal(refused.status, 403, `caller ${caller}`);
          assert.deepEqual(refused.body, { reason: 'forbidden' });
        }
        const listed = await request('/api/audit/people', auditor);
        assert.equal(listed.status, 200);
        assert.deepEqual(Object.keys(listed.body), ['people']);
        const people = listed.body.people;
        assert.ok(Array.isArray(people), 'the answer holds a people array');
        for (const person of people) {
          assert.equal(auditRecordPersonSchema.safeParse(person).success, true);
          assert.deepEqual(Object.keys(person).sort(), [
            'displayName',
            'principalId',
          ]);
        }
        const byId = new Map(
          people.map((person) => [person.principalId, person]),
        );
        const names = new Set(people.map((person) => person.displayName));
        for (const name of [
          'Audit record main-owner',
          'Audit record main-other',
          'Audit record schedule-creator',
          'Audit record page-owner',
          'Audit record shift-owner',
          'Audit record tie-owner',
        ])
          assert.ok(names.has(name), `the people list names ${name}`);
        assert.deepEqual(byId.get(mainOwner), {
          principalId: mainOwner,
          displayName: 'Audit record main-owner',
        });
        for (const id of [plainCaller, jobsReader, auditor, fixtureOwner])
          assert.equal(byId.has(id), false, `the people list omits ${id}`);
        for (const name of [
          'Audit record schedule-requester',
          'Audit record plain-caller',
          'Audit record jobs-reader',
          'Audit record auditor',
          'Audit record fixture-owner',
        ])
          assert.equal(names.has(name), false, `the people list omits ${name}`);
        const filtered = await request(
          `/api/audit/people?query=${encodeURIComponent('Audit record main-own')}`,
          auditor,
        );
        assert.equal(filtered.status, 200);
        assert.ok(
          filtered.body.people.some(
            (person) => person.principalId === mainOwner,
          ),
          'the query filter finds the owner by name',
        );
        assert.equal(
          filtered.body.people.some(
            (person) => person.principalId === mainOther,
          ),
          false,
          'the query filter excludes another person',
        );
        for (const person of filtered.body.people)
          assert.ok(person.displayName.startsWith('Audit record main-own'));
        const limited = await request('/api/audit/people?limit=1', auditor);
        assert.equal(limited.status, 200);
        assert.equal(limited.body.people.length, 1);
      },
    );
  } finally {
    if (auditApp) await auditApp.close();
    auditApp = null;
  }

  if (failures.length > 0)
    throw new Error(
      `Audit records read checks failed: ${failures.join(' | ')}`,
    );
  return results;
}
