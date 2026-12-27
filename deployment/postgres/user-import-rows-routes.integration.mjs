import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import 'reflect-metadata';
import {
  batchPath,
  createJobFileStore,
  importUsersPath,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';
import { proxyApplication } from '../bootstrap/application-edge.mjs';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

const require = createRequire(import.meta.url);
const MAX_BYTES = 16 * 1024 * 1024;

/**
 * S5-B6 acceptance 3: who reads the change job and the validation job of a user import, over HTTP
 * through the production edge, guard, controller, services, and the functions of PostgreSQL.
 * E holds Job Read over the units of the running rows alone. E reads the change job and gets 404
 * for the validation job. A person with Job Read in one of two target units gets 404 for both.
 * A person with Audit reads both. No answer of E holds the ID, the name, the reason, or the count
 * of a row that does not run.
 */
export async function qualifyUserImportRowsRoutes({
  runtime,
  migrator,
  connect,
  close,
  issuer,
}) {
  const common = require('@nestjs/common');
  const core = require('@nestjs/core');
  const { Pool } = require('pg');
  const api = '../../api/src/app';
  const [
    { AuthGuard },
    { AuthService },
    { DatabaseService },
    { ApplicationExceptionFilter, securityHeaders },
    { Jobs },
    { JobsController },
    { JobsService },
    { JobRouteSwitch },
    { JobDetailReads },
  ] = await Promise.all([
    import(`${api}/auth/auth.guard.ts`),
    import(`${api}/auth/auth.service.ts`),
    import(`${api}/database/database.service.ts`),
    import(`${api}/security.ts`),
    import(`${api}/jobs/jobs.ts`),
    import(`${api}/jobs/jobs.controller.ts`),
    import(`${api}/jobs/jobs.service.ts`),
    import(`${api}/jobs/job-route-switch.ts`),
    import(`${api}/jobs/job-detail-reads.ts`),
  ]);

  const results = [];
  const failures = [];
  const made = {
    principals: [],
    roles: [],
    collections: [],
    assignments: [],
    units: [],
    users: [],
    jobs: [],
  };
  const admin = async (text, values = []) =>
    (await migrator.query(text, values)).rows;
  const adminRow = async (text, values = []) => (await admin(text, values))[0];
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

  const connection = await adminRow(
    'SELECT customer_id AS customer,active,generation FROM cc.google_connection WHERE singleton',
  );
  const { customer } = connection;
  const numbers = await admin(
    `SELECT format('%I.%I',schemaname,sequencename) AS name,last_value AS last FROM pg_sequences
      WHERE schemaname='cc' AND sequencename LIKE 'job\\_number\\_%'`,
  );
  const inside = `/UIR-${randomBytes(4).toString('hex')}`;
  const pathA = `${inside}/A`;
  const pathB = `${inside}/B`;
  const pathC = `${inside}/C`;
  const unitIds = {};

  const entries = new Map();
  const cache = {
    get: async (key) => entries.get(key) ?? null,
    expire: async (key) => (entries.has(key) ? 1 : 0),
    swap: async (key, _old, next) => entries.set(key, next),
    replace: async (key, _old, next) => entries.set(key, next),
  };
  const newCollection = async (paths) => {
    const collection = randomUUID();
    made.collections.push(collection);
    await admin(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [collection, customer, `UIR ${collection}`],
    );
    for (const path of paths)
      await admin(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
         VALUES($1,$2,false,$3)`,
        [collection, unitIds[path], path],
      );
    return collection;
  };
  const person = async (label, { platform = [], roles = [] } = {}) => {
    const id = randomUUID();
    made.principals.push(id);
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)`,
      [id, issuer, `uir-${id}`, `UIR ${label}`],
    );
    for (const action of platform)
      await admin(
        `INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,'{"kind":"platform"}')`,
        [id, action],
      );
    for (const { actions, paths } of roles) {
      const role = randomUUID();
      made.roles.push(role);
      const collection = await newCollection(paths);
      await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
        role,
        `UIR ${role}`,
      ]);
      await admin(
        'INSERT INTO cc.access_role_actions(role_id,action) SELECT $1,unnest($2::text[])',
        [role, actions],
      );
      const assignment = randomUUID();
      made.assignments.push(assignment);
      await admin(
        'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
        [assignment, id, role, collection],
      );
    }
    await admin('SELECT cc.recompute_access_scope(ARRAY[$1::uuid])', [id]);
    const [token, csrfToken] = [1, 2].map(() =>
      randomBytes(32).toString('hex'),
    );
    entries.set(
      `cc:auth:session:${createHash('sha256').update(token).digest('hex')}`,
      JSON.stringify({
        principalId: id,
        permissionVersion: 1,
        expiresAt: Date.now() + 3_600_000,
        csrfToken,
      }),
    );
    const cookie = `__Host-cc-session=${token}`;
    return { id, headers: { cookie, 'x-csrf-token': csrfToken } };
  };

  const createJob = async (
    requester,
    type,
    action,
    { count = null, paths = null } = {},
  ) => {
    const jobId = randomUUID();
    made.jobs.push(jobId);
    const { job } = await adminRow(
      `SELECT cc.create_job($1,1,$2,$3,$4,'job_execution',$5,$6::text[],$7,NULL,$8) AS job`,
      [requester.id, customer, jobId, type, count, paths, randomUUID(), action],
    );
    return job;
  };
  const addExecution = async (
    job,
    { status, finished = false, success = 0 },
  ) => {
    const executionId = randomUUID();
    await admin(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
         folder_path,run_subject,status,started_at,finished_at,success_count,failure_count)
       VALUES($1,$2,1,'start',$3,$4,$5,$6,clock_timestamp(),
         CASE WHEN $7 THEN clock_timestamp() END,$8,0)`,
      [
        executionId,
        job.jobId,
        `uir-${executionId}`,
        `${job.jobId}/${executionId}`,
        job.requesterId,
        status,
        finished,
        success,
      ],
    );
    return executionId;
  };

  const { host, port, user, password } = runtime.connectionParameters;
  const pool = new Pool({
    host,
    port,
    user,
    password,
    database: runtime.connectionParameters.database,
    max: 4,
  });
  pool.on('error', () => undefined);
  const database = new DatabaseService({ deployment: undefined });
  database.pool = pool;
  const folder = await mkdtemp(join(tmpdir(), 'cc-uir-'));
  const files = {
    location: folder,
    store: (location) => createJobFileStore({ location }),
  };
  const configuration = {
    deployment: { phase: 3 },
    auth: { publicOrigin: '', sessionIdleSeconds: 3_600 },
  };
  const auth = new AuthService(configuration, database, cache);
  const jobs = new JobsService(database, files);
  const reads = new JobDetailReads({ database, ...files });
  const routes = new JobRouteSwitch({ jobs, reads });
  class ConfigurationServiceToken {}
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
  class UserImportRowsRoutesModule {}
  common.Module({
    controllers: [JobsController],
    providers: [
      { provide: JobsService, useValue: jobs },
      { provide: JobRouteSwitch, useValue: routes },
      { provide: AuthService, useValue: auth },
      { provide: ConfigurationServiceToken, useValue: configuration },
      { provide: core.Reflector, useValue: new core.Reflector() },
    ],
  })(UserImportRowsRoutesModule);
  const app = await core.NestFactory.create(UserImportRowsRoutesModule, {
    logger: false,
  });
  app.use(securityHeaders);
  app.useGlobalFilters(new ApplicationExceptionFilter());
  let origin;
  const edge = http.createServer((request, response) => {
    const url = new URL(
      `http://127.0.0.1:${app.getHttpServer().address().port}`,
    );
    void proxyApplication(
      request,
      response,
      { frontend: { url }, api: { url } },
      origin,
      3,
    );
  });
  const get = async (caller, path) => {
    const response = await fetch(`${origin}/api/jobs${path}`, {
      headers: { ...caller.headers, origin },
    });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  };

  try {
    await admin('UPDATE cc.google_connection SET active=true WHERE singleton');
    for (const path of [pathA, pathB, pathC]) {
      const id = `uir-${randomUUID().slice(0, 12)}`;
      unitIds[path] = id;
      made.units.push(id);
      await admin(
        `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'UIR')`,
        [customer, id, path],
      );
    }
    const requester = await person('requester', {
      platform: ['users:read', 'users:write', 'users:bulk-actions'],
    });
    const jobReadA = await person('job read A', {
      roles: [{ actions: ['jobs:read'], paths: [pathA] }],
    });
    const jobReadBoth = await person('job read both', {
      roles: [{ actions: ['jobs:read'], paths: [pathA, pathB] }],
    });
    const audit = await person('audit', { platform: ['audit:read'] });

    const validation = await createJob(
      requester,
      'userImportValidate',
      'sync-changes',
      { count: null, paths: null },
    );
    validation.requesterId = requester.id;
    await addExecution(validation, { status: 'queued' });
    const validationStore = files.store(folder);
    await (
      await validationStore
    ).writeJson(
      jobConfigPath(validation.jobId),
      {
        type: 'userImportValidate',
        jobId: validation.jobId,
        customerId: customer,
        batchSize: 250,
        correlationId: randomUUID(),
        options: {
          mode: 'sync-changes',
          source: {
            type: 'csv',
            name: 'upload.csv',
            path: `${validation.jobId}/upload.csv`,
            sizeBytes: 100,
          },
          categories: [],
        },
        data: { users: [] },
      },
      MAX_BYTES,
    );

    const change = await createJob(
      requester,
      'userImportApply',
      'apply-user-import',
      {
        count: 2,
        paths: [pathA, pathB],
      },
    );
    change.requesterId = requester.id;
    const changeExecution = await addExecution(change, {
      status: 'completed',
      finished: true,
      success: 2,
    });
    const store = await files.store(folder);
    const notRunId = `notrun-${randomUUID().slice(0, 8)}`;
    const notRunName = `Not Run ${randomUUID().slice(0, 8)}`;
    const notRunReason = 'already-matches';
    const notRunCount = 12345;
    const userA = `uir-a-${randomUUID().slice(0, 8)}`;
    const userB = `uir-b-${randomUUID().slice(0, 8)}`;
    made.users.push(userA, userB, notRunId);
    await admin(
      `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,
         archived,two_step_enrolled,last_entity_sync)
       VALUES($1,$2,$3,$4,false,false,false,clock_timestamp())`,
      [customer, userA, `${userA}@example.org`, pathA],
    );
    await admin(
      `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,
         archived,two_step_enrolled,last_entity_sync)
       VALUES($1,$2,$3,$4,false,false,false,clock_timestamp())`,
      [customer, userB, `${userB}@example.org`, pathB],
    );
    const changeOf = () => [
      { type: 'status', currentValue: 'active', newValue: 'suspended' },
      { type: 'org-unit', currentValue: pathA, newValue: '/Schools/Next' },
    ];
    // The planted jobConfig holds the row that does not run. A read with batch rows opens none.
    await store.writeJson(
      jobConfigPath(change.jobId),
      {
        type: 'userImportApply',
        jobId: change.jobId,
        customerId: customer,
        batchSize: 250,
        correlationId: randomUUID(),
        options: { roundSize: 250, fields: [] },
        data: {
          users: [
            {
              [userA]: {
                row: 2,
                primaryEmail: `${userA}@example.org`,
                changes: changeOf(),
              },
            },
            {
              [userB]: {
                row: 3,
                primaryEmail: `${userB}@example.org`,
                changes: changeOf(),
              },
            },
            {
              [notRunId]: {
                row: 4,
                primaryEmail: `${notRunId}@example.org`,
                changes: [
                  {
                    type: 'status',
                    currentValue: 'active',
                    newValue: notRunReason,
                  },
                ],
              },
            },
          ],
        },
      },
      MAX_BYTES,
    );
    await store.writeJson(
      importUsersPath(change.jobId),
      {
        version: 1,
        notRun: notRunCount,
        users: [
          { userId: userA, userName: 'Worker A Example', changes: 2 },
          { userId: userB, userName: null, changes: 2 },
        ],
      },
      MAX_BYTES,
    );
    await store.writeJson(
      batchPath(change.jobId, changeExecution, 'updateApiData', 0),
      {
        batch: 0,
        users: [
          {
            [userA]: {
              row: 2,
              primaryEmail: `${userA}@example.org`,
              changes: changeOf(),
            },
          },
          {
            [userB]: {
              row: 3,
              primaryEmail: `${userB}@example.org`,
              changes: changeOf(),
            },
          },
        ],
      },
      MAX_BYTES,
    );
    await store.writeJson(
      resultsPath(change.jobId, changeExecution),
      {
        jobId: change.jobId,
        executionId: changeExecution,
        status: 'completed',
        success: [
          { [userA]: { outcome: 'succeeded' } },
          { [userB]: { outcome: 'succeeded' } },
        ],
        failure: [],
      },
      MAX_BYTES,
    );
    await admin(
      `INSERT INTO cc.job_execution_steps(execution_id,step_name,position,status,started_at,finished_at)
       VALUES($1,'updateApiData',0,'succeeded',clock_timestamp(),clock_timestamp())`,
      [changeExecution],
    );
    await admin(
      `INSERT INTO cc.job_execution_batches(execution_id,step_name,batch,status,
         attempt,item_count,success_count,failure_count,finished_at)
       VALUES($1,'updateApiData',0,'succeeded',1,2,2,0,clock_timestamp())`,
      [changeExecution],
    );
    await admin(
      `INSERT INTO cc.import_plans(job_id,revision,state,changed_by,changed_at,apply_job_id)
       VALUES($1,2,'executed',$2,clock_timestamp(),$3)
       ON CONFLICT(job_id) DO UPDATE SET revision=2,state='executed',
         changed_by=$2,changed_at=clock_timestamp(),apply_job_id=$3,
         deleted_at=NULL,deleted_by=NULL`,
      [validation.jobId, requester.id, change.jobId],
    );
    await app.listen(0, '127.0.0.1');
    await new Promise((resolve) => edge.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${edge.address().port}`;
    configuration.auth.publicOrigin = origin;

    await check(
      'S5-B6 E with Job Read over the units of the running rows reads the change job and gets 404 for the validation job',
      async () => {
        const detail = await get(jobReadBoth, `/${change.displayId}`);
        assert.equal(detail.status, 200, detail.text);
        assert.equal(detail.body.importDisplayId, null);
        const rows = await get(
          jobReadBoth,
          `/${change.displayId}/user-import-rows?view=all`,
        );
        assert.equal(rows.status, 200, rows.text);
        assert.equal(rows.body.rows.length, 2);
        assert.equal(
          (await get(jobReadBoth, `/${validation.displayId}`)).status,
          404,
        );
        assert.equal(
          (
            await get(
              jobReadBoth,
              `/${validation.displayId}/user-import-rows?view=all`,
            )
          ).status,
          404,
        );
        const failed = await get(
          jobReadBoth,
          `/${change.displayId}/user-import-rows?view=failed`,
        );
        assert.equal(failed.status, 200, failed.text);
        assert.equal(failed.body.rows.length, 0);
        const list = await get(jobReadBoth, '');
        assert.equal(list.status, 200, list.text);
        const activity = await get(jobReadBoth, '/activity');
        assert.equal(activity.status, 200, activity.text);
        const executions = await get(
          jobReadBoth,
          `/${change.displayId}/executions`,
        );
        assert.equal(executions.status, 200, executions.text);
        const allText = [
          detail.text,
          rows.text,
          failed.text,
          list.text,
          activity.text,
          executions.text,
        ].join('\n');
        for (const planted of [
          notRunId,
          notRunName,
          notRunReason,
          String(notRunCount),
          'notRun',
        ])
          assert.equal(
            allText.includes(planted),
            false,
            `answer leaks ${planted}`,
          );
      },
    );

    await check(
      'S5-B6 a person with Job Read in one of two target units gets 404 for both jobs',
      async () => {
        assert.equal((await get(jobReadA, `/${change.displayId}`)).status, 404);
        assert.equal(
          (
            await get(
              jobReadA,
              `/${change.displayId}/user-import-rows?view=all`,
            )
          ).status,
          404,
        );
        assert.equal(
          (await get(jobReadA, `/${validation.displayId}`)).status,
          404,
        );
        assert.equal(
          (
            await get(
              jobReadA,
              `/${validation.displayId}/user-import-rows?view=all`,
            )
          ).status,
          404,
        );
      },
    );

    await check(
      'S5-B6 a person with Audit reads both jobs and both user import pages',
      async () => {
        for (const job of [change, validation]) {
          const detail = await get(audit, `/${job.displayId}`);
          assert.equal(detail.status, 200, detail.text);
          if (job === change)
            assert.equal(detail.body.importDisplayId, validation.displayId);
          const rows = await get(
            audit,
            `/${job.displayId}/user-import-rows?view=all`,
          );
          assert.equal(rows.status, 200, rows.text);
        }
      },
    );

    await check(
      'S5-B6 the requester reads both jobs and the validation link',
      async () => {
        for (const job of [change, validation]) {
          assert.equal((await get(requester, `/${job.displayId}`)).status, 200);
        }
        const detail = await get(requester, `/${change.displayId}`);
        assert.equal(detail.status, 200, detail.text);
        assert.equal(detail.body.importDisplayId, validation.displayId);
      },
    );
  } finally {
    edge.closeAllConnections();
    await new Promise((resolve) => edge.close(resolve));
    await app.close();
    await pool.end();
    await rm(folder, { recursive: true, force: true });
    await admin('UPDATE cc.google_connection SET active=$1 WHERE singleton', [
      connection.active,
    ]);
    const superuser = await connect('postgres', 'cc-app');
    try {
      await superuser.query('BEGIN');
      await superuser.query('SET LOCAL session_replication_role=replica');
      await superuser.query(
        'DELETE FROM cc.entity_job_index WHERE job_id=ANY($1::uuid[])',
        [made.jobs],
      );
      await superuser.query(
        'DELETE FROM cc.security_events WHERE actor_id=ANY($1::uuid[])',
        [made.principals],
      );
      await superuser.query('COMMIT');
    } finally {
      await close(superuser);
    }
    for (const table of ['job_publications', 'job_detail_items'])
      await admin(`DELETE FROM cc.${table} WHERE job_id=ANY($1::uuid[])`, [
        made.jobs,
      ]);
    await clearJobs(admin, 'j.job_id=ANY($1::uuid[])', [made.jobs]);
    for (const { name, last } of numbers)
      await admin(
        'SELECT setval($1::regclass,COALESCE($2::bigint,1),$2::bigint IS NOT NULL)',
        [name, last],
      );
    await admin('DELETE FROM cc.users WHERE user_id=ANY($1)', [made.users]);
    await clearAccessRows(admin, made);
    await admin('DELETE FROM cc.org_units WHERE org_unit_id=ANY($1)', [
      made.units,
    ]);
    await admin(
      'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
      [made.principals],
    );
    await admin(
      'DELETE FROM cc.application_principals WHERE id=ANY($1::uuid[])',
      [made.principals],
    );
  }
  if (failures.length)
    throw new Error(
      `User import rows route checks failed: ${failures.join(' | ')}`,
    );
  return results;
}
