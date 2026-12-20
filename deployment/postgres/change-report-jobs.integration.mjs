import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
// The production Nest classes read decorator metadata. The API build emits it; this target
// transpiles the sources with esbuild, which does not, so the harness supplies the tokens itself.
import 'reflect-metadata';
import * as contracts from '@campus/application-contracts';
import {
  createJobFileStore,
  jobConfigPath,
  reportPath,
} from '@campus/job-files';

/**
 * Audit card 12: the change report job types, the shared RPT prefix, and the two gated reads
 * (audit design section 8 and section 11 card 12).
 *
 * The checks cover the two type rows, the shared RPT sequence, the audit:read start permission at
 * create and at begin, the index refusal of a report execution, the entity history read, the
 * report execution read, and the function ACLs.
 *
 * Audit card 14 adds the HTTP route checks of `POST /api/audit/reports` and
 * `GET /api/audit/reports/:displayId/file` through the production Nest controller, guard, job
 * start, and exception filter.
 */
const workspace = resolve(import.meta.dirname, '../..');
const load = (path) => import(pathToFileURL(resolve(workspace, path)).href);

export async function qualifyChangeReportJobs({ runtime, migrator }) {
  const results = [];
  const failures = [];
  const issuer = 'https://change-report.example.org';
  const admin = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const call = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0]?.result);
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
  const makePrincipal = async (label) => {
    const id = randomUUID();
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, `change-report-${label}-${id}`, `Change report ${label}`],
    );
    return id;
  };
  const fixtureOwner = await makePrincipal('fixture-owner');
  // The suite shares its connection, and a focused run creates one example.
  let connection = await adminRow(
    'SELECT customer_id,generation FROM cc.google_connection LIMIT 1',
  );
  if (!connection) {
    const customerId = 'C0changereport';
    const credential = randomUUID();
    await admin(
      `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
       VALUES($1,8002,$2,$3,$4,$5)`,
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
       VALUES($1,$2,8002,$3::jsonb,clock_timestamp(),$4,'fixture-key')`,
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
    connection = { customer_id: customerId, generation: 8002 };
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
  const auditor = await makeAuditor('auditor');
  const plainCaller = await makePrincipal('plain-caller');

  const createJob = async (
    actor,
    {
      jobId = randomUUID(),
      type,
      workflow = 'change-report',
      targetCount = 1,
      action = 'report-changes',
      version = 1,
    } = {},
  ) =>
    call('SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result', [
      actor,
      version,
      customer,
      jobId,
      type,
      workflow,
      targetCount,
      null,
      randomUUID(),
      null,
      action,
    ]).then((result) => ({ ...result, jobId }));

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
         k.entity_type,'accepted',$4,$5,$6,$7,k.type,'change_report_test',$8,$9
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
         status,folder_path,started_at,finished_at,success_count,failure_count,run_subject,begun_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz,
         CASE WHEN $9 THEN $8::timestamptz END,$10,$11,$12::uuid,$8::timestamptz)`,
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
      outcome = 'succeeded',
      batch = null,
      recordedAt,
      actorId = null,
    },
  ) =>
    admin(
      `INSERT INTO cc.entity_job_index(customer_id,entity_type,item_key,entity_id,job_id,
         execution_id,batch,outcome,recorded_at,actor_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10::uuid)`,
      [
        customer,
        entityType,
        itemKey,
        entityId,
        jobId,
        executionId,
        batch,
        outcome,
        recordedAt,
        actorId,
      ],
    );

  const reportSteps = [
    'split',
    'readEntityChanges',
    'aggregateDataset',
    'finalize',
  ];

  await check(
    'both report types start with the shared RPT sequence and the change-report kind',
    async () => {
      const rows = await admin(
        `SELECT type,kind,entity_type,display_prefix,number_sequence::text AS sequence,
            start_permissions,cancel_permission,coverage_action,coverage_any_actions,
            requires_write_capable,coverage_all_actions,audit_entity_type
           FROM cc.job_type_kinds
          WHERE type IN ('deviceChangeReport','userChangeReport')
          ORDER BY type`,
      );
      assert.deepEqual(rows, [
        {
          type: 'deviceChangeReport',
          kind: 'change-report',
          entity_type: 'device',
          display_prefix: 'RPT',
          sequence: 'cc.job_number_rpt',
          start_permissions: ['audit:read'],
          cancel_permission: 'jobs:manage',
          coverage_action: null,
          coverage_any_actions: null,
          requires_write_capable: false,
          coverage_all_actions: null,
          audit_entity_type: null,
        },
        {
          type: 'userChangeReport',
          kind: 'change-report',
          entity_type: 'user',
          display_prefix: 'RPT',
          sequence: 'cc.job_number_rpt',
          start_permissions: ['audit:read'],
          cancel_permission: 'jobs:manage',
          coverage_action: null,
          coverage_any_actions: null,
          requires_write_capable: false,
          coverage_all_actions: null,
          audit_entity_type: null,
        },
      ]);
      const device = await createJob(auditor, { type: 'deviceChangeReport' });
      assert.equal(device.displayId, 'RPT-001');
      const user = await createJob(auditor, { type: 'userChangeReport' });
      assert.equal(user.displayId, 'RPT-002');
      const stored = await admin(
        `SELECT display_id,kind,entity_type,type,action,customer_id
           FROM cc.jobs WHERE job_id=ANY($1::uuid[]) ORDER BY display_id`,
        [[device.jobId, user.jobId]],
      );
      assert.deepEqual(stored, [
        {
          display_id: 'RPT-001',
          kind: 'change-report',
          entity_type: 'device',
          type: 'deviceChangeReport',
          action: 'report-changes',
          customer_id: customer,
        },
        {
          display_id: 'RPT-002',
          kind: 'change-report',
          entity_type: 'user',
          type: 'userChangeReport',
          action: 'report-changes',
          customer_id: customer,
        },
      ]);
    },
  );

  await check(
    'a start without audit:read raises 22023 with detail permission-changed',
    async () => {
      for (const type of ['deviceChangeReport', 'userChangeReport']) {
        const jobId = randomUUID();
        await assert.rejects(
          call(
            'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
            [
              plainCaller,
              1,
              customer,
              jobId,
              type,
              'change-report',
              1,
              null,
              randomUUID(),
              null,
              'report-changes',
            ],
          ),
          (error) => {
            assert.equal(error.code, '22023');
            assert.equal(error.detail, 'permission-changed');
            return true;
          },
        );
        const stored = await adminRow(
          'SELECT count(*)::int AS total FROM cc.jobs WHERE job_id=$1',
          [jobId],
        );
        assert.equal(stored.total, 0);
      }
    },
  );

  await check(
    'begin records a refused run after the run subject loses audit:read',
    async () => {
      const revoked = await makeAuditor('revoked');
      const job = await createJob(revoked, { type: 'deviceChangeReport' });
      await admin(
        'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=$2',
        [revoked, 'audit:read'],
      );
      const kestra = `kestra-${randomUUID()}`;
      const answer = await call(
        'SELECT cc.begin_job_execution($1,$2,$3,$4,$5::text[]) AS result',
        [customer, job.jobId, 'start', kestra, reportSteps],
      );
      assert.equal(answer.failure, 'permission-changed');
      const execution = await adminRow(
        `SELECT e.number,e.status,e.failure,e.run_subject,e.kestra_execution_id
           FROM cc.job_executions e WHERE e.execution_id=$1`,
        [answer.executionId],
      );
      assert.deepEqual(execution, {
        number: 1,
        status: 'queued',
        failure: 'permission-changed',
        run_subject: revoked,
        kestra_execution_id: kestra,
      });
    },
  );

  await check(
    'cc.record_entity_jobs refuses an execution of a report type with 22023',
    async () => {
      const job = await createJob(auditor, { type: 'userChangeReport' });
      const began = await call(
        'SELECT cc.begin_job_execution($1,$2,$3,$4,$5::text[]) AS result',
        [customer, job.jobId, 'start', `kestra-${randomUUID()}`, reportSteps],
      );
      assert.ok(began.executionId, 'the report execution begins');
      const entityId = `cr-entity-${tag}`;
      await rejectCode(
        call('SELECT cc.record_entity_jobs($1,$2,$3::jsonb) AS result', [
          customer,
          began.executionId,
          JSON.stringify([
            {
              itemKey: entityId,
              entityId,
              outcome: 'succeeded',
              batch: null,
            },
          ]),
        ]),
        '22023',
        /writes no entity index/,
      );
      const stored = await adminRow(
        'SELECT count(*)::int AS total FROM cc.entity_job_index WHERE execution_id=$1',
        [began.executionId],
      );
      assert.equal(stored.total, 0);
    },
  );

  await check(
    'cc.read_entity_history gates on audit:read and answers one entity newest first',
    async () => {
      const deviceId = `cr-device-${tag}`;
      const otherDevice = `cr-other-${tag}`;
      const deviceJob = await makeJob({
        type: 'deviceUpdate',
        requestedBy: fixtureOwner,
        action: 'annotated-location',
      });
      const userJob = await makeJob({
        type: 'userAttributeUpdate',
        requestedBy: fixtureOwner,
        action: 'set-attributes',
      });
      const times = [0, 1, 2].map((step) =>
        clockAt(41, `10:0${step}:00.000000`),
      );
      const deviceExecutions = [];
      for (const [index, at] of times.entries()) {
        const executionId = await makeExecution(deviceJob.job_id, {
          at,
          number: index + 1,
          status: 'completed',
          runSubject: fixtureOwner,
        });
        deviceExecutions.push(executionId);
        await addIndexRow(executionId, deviceJob.job_id, {
          entityId: deviceId,
          itemKey: deviceId,
          outcome: index === 2 ? 'failed' : 'succeeded',
          batch: index === 1 ? 4 : null,
          recordedAt: at,
          actorId: index === 0 ? fixtureOwner : null,
        });
      }
      await addIndexRow(deviceExecutions[1], deviceJob.job_id, {
        entityId: otherDevice,
        itemKey: otherDevice,
        outcome: 'succeeded',
        recordedAt: clockAt(41, '10:05:00.000000'),
      });
      const userAt = clockAt(41, '10:02:30.000000');
      const userExecution = await makeExecution(userJob.job_id, {
        at: userAt,
        number: 1,
        status: 'completed',
        runSubject: fixtureOwner,
      });
      await addIndexRow(userExecution, userJob.job_id, {
        entityType: 'user',
        entityId: deviceId,
        itemKey: deviceId,
        outcome: 'failed',
        recordedAt: userAt,
        actorId: fixtureOwner,
      });

      const read = (actor, entityType, entityId) =>
        call('SELECT cc.read_entity_history($1,$2,$3,$4) AS result', [
          actor,
          1,
          entityType,
          entityId,
        ]);

      await rejectCode(
        read(plainCaller, 'device', deviceId),
        '42501',
        /Audit read authority is required/,
      );
      // The gate runs first, so a bad entity type does not change the refusal.
      await rejectCode(read(plainCaller, 'userCategory', deviceId), '42501');

      const history = await read(auditor, 'device', deviceId);
      assert.equal(history.length, 3);
      assert.deepEqual(history, [
        {
          jobId: deviceJob.job_id,
          executionId: deviceExecutions[2],
          displayId: deviceJob.display_id,
          type: 'deviceUpdate',
          itemKey: deviceId,
          batch: null,
          outcome: 'failed',
          recordedAt: times[2],
          begunAt: times[2],
          actorId: null,
        },
        {
          jobId: deviceJob.job_id,
          executionId: deviceExecutions[1],
          displayId: deviceJob.display_id,
          type: 'deviceUpdate',
          itemKey: deviceId,
          batch: 4,
          outcome: 'succeeded',
          recordedAt: times[1],
          begunAt: times[1],
          actorId: null,
        },
        {
          jobId: deviceJob.job_id,
          executionId: deviceExecutions[0],
          displayId: deviceJob.display_id,
          type: 'deviceUpdate',
          itemKey: deviceId,
          batch: null,
          outcome: 'succeeded',
          recordedAt: times[0],
          begunAt: times[0],
          actorId: fixtureOwner,
        },
      ]);
      const expectedKeys = [
        'actorId',
        'batch',
        'begunAt',
        'displayId',
        'executionId',
        'itemKey',
        'jobId',
        'outcome',
        'recordedAt',
        'type',
      ];
      for (const row of history)
        assert.deepEqual(Object.keys(row).sort(), expectedKeys);

      const users = await read(auditor, 'user', deviceId);
      assert.equal(users.length, 1);
      assert.equal(users[0].executionId, userExecution);
      assert.equal(users[0].type, 'userAttributeUpdate');
      assert.equal(users[0].outcome, 'failed');
      const others = await read(auditor, 'device', otherDevice);
      assert.equal(others.length, 1);
      assert.equal(others[0].itemKey, otherDevice);
      assert.equal(others[0].entityType, undefined);

      for (const [entityType, entityId] of [
        ['userCategory', deviceId],
        ['', deviceId],
        [null, deviceId],
        ['device', ''],
        ['device', 'x'.repeat(201)],
        ['device', null],
      ])
        await rejectCode(read(auditor, entityType, entityId), '22023');
    },
  );

  await check(
    'cc.read_report_execution gates on audit:read, answers null for another kind, and reads the latest run',
    async () => {
      const reportJob = await createJob(auditor, {
        type: 'deviceChangeReport',
      });
      const read = (actor, input) =>
        call('SELECT cc.read_report_execution($1,$2,$3,$4,$5) AS result', [
          actor,
          1,
          'customer' in input ? input.customer : customer,
          input.displayId,
          'number' in input ? input.number : null,
        ]);

      await rejectCode(
        read(plainCaller, { displayId: reportJob.displayId }),
        '42501',
        /Audit read authority is required/,
      );
      await rejectCode(
        read(plainCaller, { displayId: reportJob.displayId, number: 0 }),
        '42501',
      );

      const execution1 = await makeExecution(reportJob.jobId, {
        at: clockAt(42, '09:00:00.000000'),
        number: 1,
        status: 'failed',
        success: 0,
        failure: 1,
        runSubject: auditor,
      });
      const execution2 = await makeExecution(reportJob.jobId, {
        at: clockAt(42, '09:30:00.000000'),
        number: 2,
        status: 'running',
        success: 0,
        failure: 0,
        runSubject: auditor,
      });

      const latest = await read(auditor, { displayId: reportJob.displayId });
      assert.deepEqual(latest, {
        jobId: reportJob.jobId,
        visible: true,
        folder: reportJob.jobId,
        execution: {
          number: 2,
          executionId: execution2,
          status: 'running',
        },
      });
      assert.deepEqual(Object.keys(latest).sort(), [
        'execution',
        'folder',
        'jobId',
        'visible',
      ]);
      const numbered = await read(auditor, {
        displayId: reportJob.displayId,
        number: 1,
      });
      assert.deepEqual(numbered.execution, {
        number: 1,
        executionId: execution1,
        status: 'failed',
      });
      const missingNumber = await read(auditor, {
        displayId: reportJob.displayId,
        number: 9,
      });
      assert.equal(missingNumber.jobId, reportJob.jobId);
      assert.equal(missingNumber.execution, null);

      const emptyJob = await createJob(auditor, { type: 'userChangeReport' });
      const empty = await read(auditor, { displayId: emptyJob.displayId });
      assert.equal(empty.jobId, emptyJob.jobId);
      assert.equal(empty.execution, null);

      const exportJob = await makeJob({
        type: 'deviceExport',
        requestedBy: fixtureOwner,
        action: 'export-devices',
      });
      assert.equal(
        await read(auditor, { displayId: exportJob.display_id }),
        null,
      );
      assert.equal(await read(auditor, { displayId: 'RPT-999' }), null);
      assert.equal(
        await read(auditor, {
          displayId: reportJob.displayId,
          customer: 'C0othercustomer',
        }),
        null,
      );
      await rejectCode(
        read(auditor, { displayId: reportJob.displayId, number: 0 }),
        '22023',
      );
      await rejectCode(read(auditor, { displayId: null }), '22023');
      await rejectCode(
        read(auditor, { displayId: reportJob.displayId, customer: null }),
        '22023',
      );
    },
  );

  await check(
    'both report reads are SECURITY DEFINER, STABLE, fixed search path, and runtime-only',
    async () => {
      for (const signature of [
        'cc.read_entity_history(uuid,integer,text,text)',
        'cc.read_report_execution(uuid,integer,text,text,integer)',
      ]) {
        const row = await adminRow(
          `SELECT p.prosecdef, p.provolatile, p.proconfig,
              has_function_privilege('cc-app', p.oid, 'EXECUTE') AS runtime,
              has_function_privilege('public', p.oid, 'EXECUTE') AS open,
              has_function_privilege('cc-kestra', p.oid, 'EXECUTE') AS kestra
             FROM pg_proc p
             WHERE p.oid=to_regprocedure($1)`,
          [signature],
        );
        assert.equal(row?.prosecdef, true, `${signature} definer`);
        assert.equal(row?.provolatile, 's', `${signature} stable`);
        assert.ok(
          Array.isArray(row?.proconfig) &&
            row.proconfig.some((entry) =>
              [
                'search_path=pg_catalog, cc',
                'search_path=pg_catalog,cc',
              ].includes(entry),
            ),
          `${signature} search path`,
        );
        assert.equal(row?.runtime, true, `${signature} runtime`);
        assert.equal(row?.open, false, `${signature} public`);
        assert.equal(row?.kestra, false, `${signature} kestra`);
      }
    },
  );

  // Audit card 14: the report start and download routes through the production Nest controller,
  // AuthGuard, JobStart, and exception filter. The job file store sits in a temporary directory
  // outside the worktree and is removed when the checks end.
  let reportApp = null;
  let reportSession = null;

  /**
   * The production report and jobs controllers in one real Nest application. The esbuild target
   * does not emit decorator metadata, so the harness supplies the constructor tokens.
   * Authentication is a synthetic session per request.
   */
  const startReportRoutes = async () => {
    if (reportApp) return reportApp;
    const common = (await import('@nestjs/common')).default;
    const core = (await import('@nestjs/core')).default;
    const [
      { AuditReportsController },
      { AuditReportsService },
      { JobsController },
      { JobsService },
      { JobRouteSwitch },
      { JobStart },
      { AuthGuard },
      { AuthService },
      { ApplicationExceptionFilter, securityHeaders },
    ] = await Promise.all([
      load('api/src/app/audit/audit-reports.controller.ts'),
      load('api/src/app/audit/audit-reports.ts'),
      load('api/src/app/jobs/jobs.controller.ts'),
      load('api/src/app/jobs/jobs.service.ts'),
      load('api/src/app/jobs/job-route-switch.ts'),
      load('api/src/app/jobs/job-start.ts'),
      load('api/src/app/auth/auth.guard.ts'),
      load('api/src/app/auth/auth.service.ts'),
      load('api/src/app/security.ts'),
    ]);
    const temp = await mkdtemp(join(tmpdir(), 'cc-c14-routes-'));
    try {
      const database = {
        connection: { query: (text, values) => runtime.query(text, values) },
      };
      const store = (location) => createJobFileStore({ location });
      const launch = new JobStart({
        database,
        orchestration: {
          startJobExecution: async () => `kestra-${randomUUID()}`,
        },
        location: temp,
        installerBatchConcurrency: null,
      });
      const reports = new AuditReportsService({
        database,
        launch,
        location: temp,
        store,
      });
      const jobs = new JobsService(database, { location: temp, store });
      const routes = new JobRouteSwitch({
        jobs,
        reads: {
          activity: async () => {
            throw new Error('The activity route is not used by this check.');
          },
        },
      });
      class ConfigurationServiceToken {}
      Reflect.defineMetadata(
        'design:paramtypes',
        [AuditReportsService],
        AuditReportsController,
      );
      Reflect.defineMetadata(
        'design:paramtypes',
        [JobsService, AuthService, JobRouteSwitch],
        JobsController,
      );
      Reflect.defineMetadata(
        'design:paramtypes',
        [AuthService, core.Reflector, ConfigurationServiceToken],
        AuthGuard,
      );
      class ReportRoutesModule {}
      common.Module({
        controllers: [AuditReportsController, JobsController],
        providers: [
          { provide: AuditReportsService, useValue: reports },
          { provide: JobsService, useValue: jobs },
          { provide: JobRouteSwitch, useValue: routes },
          {
            provide: AuthService,
            useValue: {
              authenticate: async () => reportSession,
              recordDeniedRequest: async () => undefined,
            },
          },
          {
            provide: ConfigurationServiceToken,
            useValue: { auth: { publicOrigin: 'http://127.0.0.1' } },
          },
          { provide: core.Reflector, useValue: new core.Reflector() },
        ],
      })(ReportRoutesModule);
      const app = await core.NestFactory.create(ReportRoutesModule, {
        logger: false,
      });
      app.use(securityHeaders);
      app.useGlobalFilters(
        new ApplicationExceptionFilter({
          error: () => undefined,
          warn: () => undefined,
        }),
      );
      await app.listen(0, '127.0.0.1');
      const { port } = app.getHttpServer().address();
      const base = `http://127.0.0.1:${port}`;
      const sessionFor = (actorId) => ({
        identity: {
          id: actorId,
          displayName: 'Change report route tester',
          permissions: ['identity:read'],
          permissionVersion: 1,
          grants: [],
          assetCoverage: [],
          preferences: { theme: 'system', navigationCollapsed: false },
        },
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        csrfToken: 'a'.repeat(64),
      });
      reportApp = {
        location: temp,
        request: async (method, path, actorId, body) => {
          reportSession = sessionFor(actorId);
          const headers = {};
          let payload;
          if (method === 'POST') {
            headers.origin = 'http://127.0.0.1';
            headers['x-csrf-token'] = reportSession.csrfToken;
            headers['content-type'] = 'application/json';
            payload = JSON.stringify(body);
          }
          const response = await fetch(`${base}${path}`, {
            method,
            headers,
            body: payload,
          });
          const bytes = Buffer.from(await response.arrayBuffer());
          let json = null;
          try {
            json = JSON.parse(bytes.toString('utf8'));
          } catch {
            json = null;
          }
          return {
            status: response.status,
            body: json,
            bytes,
            headers: response.headers,
          };
        },
        close: async () => {
          await app.close();
          await rm(temp, { recursive: true, force: true });
        },
      };
      return reportApp;
    } catch (error) {
      await rm(temp, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  };

  const countReportJobs = async () =>
    Number(
      (
        await adminRow(
          "SELECT count(*)::int AS total FROM cc.jobs WHERE customer_id=$1 AND kind='change-report'",
          [customer],
        )
      ).total,
    );

  try {
    await check(
      'the report start route answers 403 without audit:read and creates no job',
      async () => {
        const routes = await startReportRoutes();
        const before = await countReportJobs();
        const answer = await routes.request(
          'POST',
          '/api/audit/reports',
          plainCaller,
          { entityType: 'device', entityId: `cr-refused-${tag}` },
        );
        assert.equal(answer.status, 403, JSON.stringify(answer.body));
        assert.deepEqual(answer.body, { reason: 'forbidden' });
        assert.equal(await countReportJobs(), before);
      },
    );

    await check(
      'the report start route creates an RPT job that GET /api/jobs lists with the report action',
      async () => {
        const routes = await startReportRoutes();
        const deviceId = `cr-route-device-${tag}`;
        const times = [0, 1].map((step) =>
          clockAt(43, `11:0${step}:00.000000`),
        );
        const sourceJobs = await Promise.all([
          makeJob({
            type: 'deviceUpdate',
            requestedBy: fixtureOwner,
            action: 'annotated-location',
          }),
          makeJob({
            type: 'deviceUpdate',
            requestedBy: fixtureOwner,
            action: 'annotated-location',
          }),
        ]);
        for (const [index, at] of times.entries()) {
          const source = sourceJobs[index];
          const executionId = await makeExecution(source.job_id, {
            at,
            number: 1,
            status: 'completed',
            runSubject: fixtureOwner,
          });
          await addIndexRow(executionId, source.job_id, {
            entityId: deviceId,
            itemKey: deviceId,
            outcome: 'succeeded',
            recordedAt: at,
            actorId: fixtureOwner,
          });
        }
        const answer = await routes.request(
          'POST',
          '/api/audit/reports',
          auditor,
          { entityType: 'device', entityId: deviceId },
        );
        assert.equal(answer.status, 201, JSON.stringify(answer.body));
        const receipt = contracts.auditReportReceiptSchema.parse(answer.body);
        assert.match(receipt.displayId, /^RPT-\d{3,}$/);
        const stored = await adminRow(
          `SELECT display_id,kind,type,action,target_count,workflow
             FROM cc.jobs WHERE job_id=$1`,
          [receipt.jobId],
        );
        assert.deepEqual(stored, {
          display_id: receipt.displayId,
          kind: 'change-report',
          type: 'deviceChangeReport',
          action: null,
          target_count: 2,
          workflow: 'job_execution',
        });
        const page = await routes.request(
          'GET',
          '/api/jobs?limit=100',
          auditor,
        );
        assert.equal(page.status, 200, JSON.stringify(page.body));
        const listed = contracts.jobListSchema.parse(page.body);
        const row = listed.jobs.find((job) => job.jobId === receipt.jobId);
        assert.ok(row, 'the report job is on the Jobs page');
        assert.equal(row.displayId, receipt.displayId);
        assert.equal(row.action, 'report-changes');
        assert.notEqual(row.action, 'update-device-annotations');
        assert.equal(row.entityType, 'device');
      },
    );

    await check(
      'the report jobConfig holds one item per index row of the device in row order',
      async () => {
        const routes = await startReportRoutes();
        const deviceId = `cr-config-device-${tag}`;
        const source = await makeJob({
          type: 'deviceUpdate',
          requestedBy: fixtureOwner,
          action: 'annotated-location',
        });
        const times = [
          clockAt(44, '12:00:00.000000'),
          clockAt(44, '12:01:00.000000'),
          clockAt(44, '12:02:00.000000'),
        ];
        const rows = [
          { at: times[0], outcome: 'failed', batch: 2, actorId: null },
          {
            at: times[1],
            outcome: 'succeeded',
            batch: null,
            actorId: fixtureOwner,
          },
          {
            at: times[2],
            outcome: 'succeeded',
            batch: 0,
            actorId: fixtureOwner,
          },
        ];
        const executionIds = [];
        for (const [index, row] of rows.entries()) {
          const executionId = await makeExecution(source.job_id, {
            at: row.at,
            number: index + 1,
            status: 'completed',
            runSubject: fixtureOwner,
          });
          executionIds.push(executionId);
          await addIndexRow(executionId, source.job_id, {
            entityId: deviceId,
            itemKey: deviceId,
            outcome: row.outcome,
            batch: row.batch,
            recordedAt: row.at,
            actorId: row.actorId,
          });
        }
        const answer = await routes.request(
          'POST',
          '/api/audit/reports',
          auditor,
          { entityType: 'device', entityId: deviceId },
        );
        assert.equal(answer.status, 201, JSON.stringify(answer.body));
        const receipt = contracts.auditReportReceiptSchema.parse(answer.body);
        const stored = await adminRow(
          'SELECT target_count FROM cc.jobs WHERE job_id=$1',
          [receipt.jobId],
        );
        assert.equal(stored.target_count, 3);
        const store = await createJobFileStore({ location: routes.location });
        const config = await store.readJson(
          jobConfigPath(receipt.jobId),
          64 * 1024 * 1024,
        );
        assert.equal(config.type, 'deviceChangeReport');
        // Newest recorded time first, as cc.read_entity_history orders the rows.
        const ordered = [
          { index: 2, row: rows[2] },
          { index: 1, row: rows[1] },
          { index: 0, row: rows[0] },
        ];
        const expected = ordered.map(({ index, row }, ordinal) => ({
          [String(ordinal)]: {
            jobId: source.job_id,
            executionId: executionIds[index],
            displayId: source.display_id,
            type: 'deviceUpdate',
            itemKey: deviceId,
            batch: row.batch,
            outcome: row.outcome,
            recordedAt: row.at,
            begunAt: row.at,
            actorId: row.actorId,
          },
        }));
        assert.deepEqual(
          config.data[contracts.AUDIT_REPORT_DATA_KEYS.deviceChangeReport],
          expected,
        );
        const items =
          config.data[contracts.AUDIT_REPORT_DATA_KEYS.deviceChangeReport];
        assert.equal(items.length, rows.length);
        for (const item of items) {
          assert.equal(
            contracts.auditReportItemSchema.safeParse(Object.values(item)[0])
              .success,
            true,
          );
        }
        assert.equal(
          contracts.auditReportJobItemsSchema.safeParse(items).success,
          true,
        );
      },
    );

    await check(
      'the report start route creates no job for an entity with no history',
      async () => {
        const routes = await startReportRoutes();
        const before = await countReportJobs();
        const answer = await routes.request(
          'POST',
          '/api/audit/reports',
          auditor,
          { entityType: 'user', entityId: `cr-no-history-${tag}` },
        );
        assert.equal(answer.status, 409, JSON.stringify(answer.body));
        assert.deepEqual(answer.body, { reason: 'no-history' });
        assert.equal(await countReportJobs(), before);
      },
    );

    await check(
      'the report file route answers 403 without audit:read, 404 for an export job, and 200 with the report bytes',
      async () => {
        const routes = await startReportRoutes();
        const deviceId = `cr-file-device-${tag}`;
        const source = await makeJob({
          type: 'deviceUpdate',
          requestedBy: fixtureOwner,
          action: 'annotated-location',
        });
        const historyAt = clockAt(45, '13:00:00.000000');
        const historyExecution = await makeExecution(source.job_id, {
          at: historyAt,
          runSubject: fixtureOwner,
        });
        await addIndexRow(historyExecution, source.job_id, {
          entityId: deviceId,
          itemKey: deviceId,
          recordedAt: historyAt,
        });
        const created = await routes.request(
          'POST',
          '/api/audit/reports',
          auditor,
          { entityType: 'device', entityId: deviceId },
        );
        assert.equal(created.status, 201, JSON.stringify(created.body));
        const receipt = contracts.auditReportReceiptSchema.parse(created.body);
        const executionId = await makeExecution(receipt.jobId, {
          at: clockAt(45, '13:05:00.000000'),
          number: 1,
          status: 'completed',
          success: 1,
          failure: 0,
          runSubject: auditor,
        });
        const bytes = Buffer.from(
          '{"rows":[{"displayId":"UPD-001"}]}\n',
          'utf8',
        );
        const store = await createJobFileStore({ location: routes.location });
        await store.write(
          reportPath(receipt.jobId, executionId),
          bytes,
          1024 * 1024,
        );

        const denied = await routes.request(
          'GET',
          `/api/audit/reports/${receipt.displayId}/file`,
          plainCaller,
        );
        assert.equal(denied.status, 403, JSON.stringify(denied.body));
        assert.deepEqual(denied.body, { reason: 'forbidden' });

        const file = await routes.request(
          'GET',
          `/api/audit/reports/${receipt.displayId}/file`,
          auditor,
        );
        assert.equal(file.status, 200, file.bytes.toString('utf8'));
        assert.equal(
          file.headers.get('content-type'),
          'application/json; charset=utf-8',
        );
        assert.equal(
          file.headers.get('content-disposition'),
          `attachment; filename="change-report-${receipt.displayId}.json"`,
        );
        assert.equal(file.headers.get('content-length'), String(bytes.length));
        assert.deepEqual(file.bytes, bytes);

        // An earlier execution serves its own file through the optional execution query.
        await makeExecution(receipt.jobId, {
          at: clockAt(45, '13:15:00.000000'),
          number: 2,
          status: 'failed',
          success: 0,
          failure: 1,
          runSubject: auditor,
        });
        const earlier = await routes.request(
          'GET',
          `/api/audit/reports/${receipt.displayId}/file?execution=1`,
          auditor,
        );
        assert.equal(earlier.status, 200, earlier.bytes.toString('utf8'));
        assert.deepEqual(earlier.bytes, bytes);

        // The latest execution holds no report file yet.
        const missingFile = await routes.request(
          'GET',
          `/api/audit/reports/${receipt.displayId}/file`,
          auditor,
        );
        assert.equal(missingFile.status, 404, JSON.stringify(missingFile.body));
        assert.deepEqual(missingFile.body, { reason: 'report-not-found' });

        const badQuery = await routes.request(
          'GET',
          `/api/audit/reports/${receipt.displayId}/file?execution=zero`,
          auditor,
        );
        assert.equal(badQuery.status, 400, JSON.stringify(badQuery.body));
        assert.deepEqual(badQuery.body, { reason: 'invalid-report' });

        const exportJob = await makeJob({
          type: 'deviceExport',
          requestedBy: fixtureOwner,
          action: 'export-devices',
        });
        const foreign = await routes.request(
          'GET',
          `/api/audit/reports/${exportJob.display_id}/file`,
          auditor,
        );
        assert.equal(foreign.status, 404, JSON.stringify(foreign.body));
        assert.deepEqual(foreign.body, { reason: 'job-not-found' });

        const missingJob = await routes.request(
          'GET',
          '/api/audit/reports/RPT-999/file',
          auditor,
        );
        assert.equal(missingJob.status, 404, JSON.stringify(missingJob.body));
        assert.deepEqual(missingJob.body, { reason: 'job-not-found' });
      },
    );
  } finally {
    if (reportApp) await reportApp.close().catch(() => undefined);
  }

  if (failures.length > 0)
    throw new Error(`Change report job checks failed: ${failures.join(' | ')}`);
  return results;
}
