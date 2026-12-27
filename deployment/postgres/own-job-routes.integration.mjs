import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import 'reflect-metadata';
import * as batchDouble from '../../libs/google-connection/src/lib/batch-fake.mjs';
import {
  accountDirectory,
  startAccountRun,
} from '../../worker/src/user-account-job.fixture.mjs';
import { proxyApplication } from '../bootstrap/application-edge.mjs';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

const require = createRequire(import.meta.url);

/**
 * The requester cancels an own job, and uses Reconcile on it without a job permission
 * (docs/workflow-gaps.md G17, and the owner answer of 2026-12-24 in
 * docs/workflows/ou-scoped-access.md).
 *
 * Each request passes the production edge, guard, session read, controller, and services, and
 * PostgreSQL decides as the runtime role. Redis is a map, Google is a double, and no flow starts.
 */
export async function qualifyOwnJobRoutes({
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
    { deviceDescriptor },
    { EntityRefresh },
    { translate },
    { JobsController },
    { JobsService },
    { JobRouteSwitch },
    { JobExecutionCancel },
    { JobExecutionItemReads },
    { JobExecutionItemLoader },
    { JobSchedulesController },
    { JobSchedulesService },
    { createJobFileStore },
  ] = await Promise.all([
    import(`${api}/auth/auth.guard.ts`),
    import(`${api}/auth/auth.service.ts`),
    import(`${api}/database/database.service.ts`),
    import(`${api}/security.ts`),
    import(`${api}/devices/device-query.ts`),
    import(`${api}/entity-kit/entity-refresh.ts`),
    import(`${api}/jobs/jobs.ts`),
    import(`${api}/jobs/jobs.controller.ts`),
    import(`${api}/jobs/jobs.service.ts`),
    import(`${api}/jobs/job-route-switch.ts`),
    import(`${api}/jobs/job-execution-cancel.ts`),
    import(`${api}/jobs/job-execution-item-reads.ts`),
    import(`${api}/jobs/job-execution-items.ts`),
    import(`${api}/jobs/job-schedules.controller.ts`),
    import(`${api}/jobs/job-schedules.ts`),
    import('../../libs/job-files/src/index.ts'),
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
    devices: [],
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
    `SELECT c.customer_id AS customer,c.active,c.credential_id AS credential,g.envelope
      FROM cc.google_connection c JOIN cc.google_credentials g ON g.id=c.credential_id WHERE c.singleton`,
  );
  const { customer } = connection;
  // A later suite names the first number of a job type, so this suite gives its numbers back.
  const numbers = await admin(
    `SELECT format('%I.%I',schemaname,sequencename) AS name,last_value AS last FROM pg_sequences
      WHERE schemaname='cc' AND sequencename LIKE 'job\\_number\\_%'`,
  );
  const setConnection = async (active, envelope) => {
    await admin('UPDATE cc.google_connection SET active=$1 WHERE singleton', [
      active,
    ]);
    await admin(
      'UPDATE cc.google_credentials SET envelope=$2::jsonb WHERE id=$1',
      [connection.credential, envelope],
    );
  };
  const inside = `/OJ-${randomUUID().slice(0, 8)}`;
  const outside = `${inside}-out`;

  /** The sessions and the refresh claims. Redis holds them in production. */
  const entries = new Map();
  const cache = {
    get: async (key) => entries.get(key) ?? null,
    expire: async (key) => (entries.has(key) ? 1 : 0),
    swap: async (key, _old, next) => entries.set(key, next),
    replace: async (key, _old, next) => entries.set(key, next),
    addMembers: async (_key, ids) => [...ids],
    removeMembers: async () => undefined,
  };

  /** One person with platform grants and with one role over the unit `inside`. */
  const person = async (label, { platform = [], scoped = [] } = {}) => {
    const id = randomUUID();
    made.principals.push(id);
    await admin(
      'INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)',
      [id, issuer, `oj-${id}`, `OJ ${label}`],
    );
    for (const action of platform)
      await admin(
        `INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,'{"kind":"platform"}')`,
        [id, action],
      );
    if (scoped.length) {
      const [role, collection, assignment] = [1, 2, 3].map(() => randomUUID());
      made.roles.push(role);
      made.collections.push(collection);
      made.assignments.push(assignment);
      await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
        role,
        `OJ ${role}`,
      ]);
      await admin(
        'INSERT INTO cc.access_role_actions(role_id,action) SELECT $1,unnest($2::text[])',
        [role, scoped],
      );
      await admin(
        'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
        [collection, customer, `OJ ${collection}`],
      );
      await admin(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
         VALUES($1,$2,false,$3)`,
        [collection, made.units[0], inside],
      );
      await admin(
        'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
        [assignment, id, role, collection],
      );
      await admin('SELECT cc.recompute_access_scope(ARRAY[$1::uuid])', [id]);
    }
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
    return { id, cookie, headers: { cookie, 'x-csrf-token': csrfToken } };
  };

  /** One job of a type. The requester holds each start right for this one transaction alone. */
  const createJob = async (
    requester,
    type,
    action = null,
    { count = 1, paths = [inside] } = {},
  ) => {
    const jobId = randomUUID();
    made.jobs.push(jobId);
    await admin('BEGIN');
    try {
      const lent = await admin(
        `INSERT INTO cc.application_grants(principal_id,action,scope)
          SELECT $1,r.action,'{"kind":"platform"}'
          FROM (SELECT action FROM cc.asset_actions UNION SELECT 'audit:read') r
          ON CONFLICT DO NOTHING RETURNING action`,
        [requester.id],
      );
      const { job } = await adminRow(
        `SELECT cc.create_job($1,1,$2,$3,$4,'job_execution',$5,$6::text[],$7,NULL,$8) AS job`,
        [
          requester.id,
          customer,
          jobId,
          type,
          count,
          paths,
          randomUUID(),
          action,
        ],
      );
      await admin(
        'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=ANY($2)',
        [requester.id, lent.map((row) => row.action)],
      );
      await admin('COMMIT');
      return job;
    } catch (error) {
      await admin('ROLLBACK');
      throw error;
    }
  };
  /** The one execution of a job. A `needs-review` execution has ended. */
  const execute = async (requester, { jobId }, status = 'queued') => {
    const executionId = randomUUID();
    await admin(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,folder_path,
         run_subject,status,started_at,finished_at)
       VALUES($1,$2,1,'start',$3,$4,$5,$6,clock_timestamp(),
         CASE WHEN $6='needs-review' THEN clock_timestamp() END)`,
      [
        executionId,
        jobId,
        `oj-${executionId}`,
        `${jobId}/${executionId}`,
        requester.id,
        status,
      ],
    );
    return executionId;
  };
  const queuedJob = async (requester, ...shape) => {
    const job = await createJob(requester, ...shape);
    await execute(requester, job);
    return job;
  };

  // The password is not enumerable, so a spread of the parameters drops it.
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
  const folder = await mkdtemp(join(tmpdir(), 'cc-oj-'));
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
  /** The IDs of each device refresh that a Reconcile started. */
  const refreshes = [];
  const routes = new JobRouteSwitch({
    jobs,
    reads: {
      activity: async () => assert.fail('No check reads the activity.'),
    },
    executionCancel: new JobExecutionCancel({ database, jobs }),
    executionReads: new JobExecutionItemReads({
      database,
      jobs,
      loader: new JobExecutionItemLoader({
        ...files,
        transaction: (run) => database.transaction(run),
      }),
      refresh: new EntityRefresh(
        deviceDescriptor,
        cache,
        {
          start: async ({ data }) => {
            refreshes.push(data.devices.flatMap(Object.keys));
            return { jobId: randomUUID() };
          },
        },
        (text, values) =>
          database.connection
            .query(text, values)
            .then(({ rows }) => rows[0]?.result)
            .catch(translate),
      ),
    }),
  });

  // esbuild emits no decorator metadata, so the suite names the constructor tokens.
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
  Reflect.defineMetadata(
    'design:paramtypes',
    [JobSchedulesService],
    JobSchedulesController,
  );
  // The two reads alone, so the start of the application starts no schedule work.
  const schedules = new JobSchedulesService(
    configuration,
    database,
    undefined,
    {},
  );
  class OwnJobRoutesModule {}
  common.Module({
    controllers: [JobsController, JobSchedulesController],
    providers: [
      { provide: JobsService, useValue: jobs },
      {
        provide: JobSchedulesService,
        useValue: {
          customer: (session) => schedules.customer(session),
          read: (...values) => schedules.read(...values),
        },
      },
      { provide: AuthService, useValue: auth },
      { provide: JobRouteSwitch, useValue: routes },
      { provide: ConfigurationServiceToken, useValue: configuration },
      { provide: core.Reflector, useValue: new core.Reflector() },
    ],
  })(OwnJobRoutesModule);
  const app = await core.NestFactory.create(OwnJobRoutesModule, {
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

  /** One request of a person through the edge. `plain` holds what the person can compare. */
  const call = async (caller, method, path) => {
    const response = await fetch(`${origin}/api/jobs/${path}`, {
      method,
      headers: {
        ...caller.headers,
        origin,
        'content-type': 'application/json',
      },
      ...(method === 'POST' ? { body: '{}' } : {}),
    });
    const text = await response.text();
    const headers = Object.fromEntries(response.headers);
    const correlationId = headers['x-correlation-id'];
    delete headers['x-correlation-id'];
    delete headers['date'];
    const { status } = response;
    return {
      plain: { status, text, headers },
      status,
      body: JSON.parse(text),
      correlationId,
    };
  };
  const cancel = (caller, displayId) =>
    call(caller, 'POST', `${displayId}/cancel`);
  const reconcile = (caller, displayId) =>
    call(caller, 'POST', `${displayId}/operations/1/reconcile`);
  /** The session of a person, as the guard reads it for each request. */
  const sessionOf = ({ cookie }) =>
    auth.authenticate(cookie, 'identity:read', randomUUID());
  /** The person who asked to cancel the latest execution of a job. */
  const cancelledBy = async ({ jobId }) =>
    (
      await adminRow(
        'SELECT cancel_requested_by AS id FROM cc.job_executions WHERE job_id=$1',
        [jobId],
      )
    ).id;
  /** The audit rows of one request. */
  const auditRows = ({ correlationId }) =>
    admin(
      `SELECT event,actor_id AS actor,target_id AS target,resource_scope AS scope,detail
        FROM cc.security_events WHERE correlation_id=$1`,
      [correlationId],
    );
  const denied = (actor, detail) => [
    {
      event: 'access-denied',
      actor: actor.id,
      target: null,
      scope: null,
      detail,
    },
  ];
  const permissionRefusal = JSON.stringify({
    message: 'This action requires additional permission.',
    error: 'Forbidden',
    statusCode: 403,
  });

  const userRights = ['users:write', 'users:bulk-actions'];
  const deviceRights = ['devices:write', 'devices:bulk-actions'];
  const missing = 'UPD-999999999';

  try {
    await setConnection(true, {
      format: 1,
      keyId: 'fixture-key',
      iv: '0123456789abcdef',
      tag: '0123456789abcdefghijkl',
      ciphertext: 'Zml4dHVyZQ',
    });
    for (const path of [inside, outside]) {
      const id = `oj-${randomUUID().slice(0, 12)}`;
      made.units.push(id);
      await admin(
        `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'OJ')`,
        [customer, id, path],
      );
    }
    await app.listen(0, '127.0.0.1');
    await new Promise((resolve) => edge.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${edge.address().port}`;
    configuration.auth.publicOrigin = origin;

    for (const [family, type, action, method] of [
      ['account', 'userAccountAction', 'suspend', 'writeAccounts'],
      ['value', 'userAttributeUpdate', null, 'writeValues'],
    ])
      await check(
        `OJ a requester with user rights alone stops an own running ${family} job, and the user that was not sent stays unchanged`,
        async () => {
          const requester = await person(family, { scoped: userRights });
          const userIds = [1, 2].map(() => `oj-${randomUUID()}`);
          made.users.push(...userIds);
          await admin(
            `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,
               two_step_enrolled,custom_schemas,last_entity_sync)
             SELECT $1,u,u||'@example.org',$3,false,false,false,'{"StudentInfo":{"Homeroom":"B11"}}',
               clock_timestamp()-interval '1 day' FROM unnest($2::text[]) u`,
            [customer, userIds, inside],
          );
          const [sent, waiting] = userIds;
          const stored = () =>
            adminRow(
              'SELECT to_jsonb(u) AS row FROM cc.users u WHERE user_id=$1',
              [waiting],
            );
          const directory = accountDirectory(batchDouble, userIds, {
            orgUnitPath: inside,
          });
          const google = structuredClone(directory.users.get(waiting));
          const before = await stored();
          const job = await createJob(requester, type, action, { count: 2 });

          // Google answers the first user. The requester cancels before the next request leaves.
          const write = directory.writer[method].bind(directory.writer);
          let answer;
          directory.writer[method] = async (...values) => {
            const result = await write(...values);
            answer ??= await cancel(requester, job.displayId);
            return result;
          };
          const run = await startAccountRun(folder, {
            family,
            action,
            userIds,
            directory,
            recorded: Object.fromEntries(userIds.map((id) => [id, inside])),
            options: { roundSize: 1 },
            job: { ...job, customerId: customer },
            database: {
              query: (text, values) => pool.query(text, values),
              transaction: (work) => database.transaction(work),
            },
          });
          const summary = await run.complete();

          assert.equal(answer.status, 200, answer.plain.text);
          assert.equal(answer.body.cancelRequest.by.id, requester.id);
          assert.equal(await cancelledBy(job), requester.id);
          assert.equal(summary.status, 'cancelled');
          const outcomes = await run.entries();
          assert.equal(outcomes[sent].outcome, 'succeeded');
          assert.notEqual(outcomes[waiting].outcome, 'succeeded');
          assert.deepEqual(
            directory.patches().map((part) => part.key),
            [sent],
            'one request left',
          );
          assert.deepEqual(directory.users.get(waiting), google);
          assert.deepEqual(await stored(), before);

          // Each read of the job page, its rows, its schedule, and its live events opens too.
          const other = await person(`${family} other`, { scoped: userRights });
          for (const [part, status] of [
            ['', 200],
            ['/operations', 200],
            [family === 'value' ? '/attribute-rows' : '/account-rows', 200],
            ['/executions', 200],
            ['/schedule', 200],
            // A user job holds no device targets, so its requester passes the access check alone.
            ['/targets', 409],
          ]) {
            const own = await call(requester, 'GET', `${job.displayId}${part}`);
            assert.equal(own.status, status, `${part}: ${own.plain.text}`);
            const hidden = await call(other, 'GET', `${job.displayId}${part}`);
            assert.equal(hidden.status, 404, `${part}: ${hidden.plain.text}`);
            const unknown = await call(other, 'GET', `${missing}${part}`);
            assert.deepEqual(hidden.plain, unknown.plain, part);
          }
          for (const [caller, seen] of [
            [requester, true],
            [other, false],
          ]) {
            const session = await sessionOf(caller);
            // The stream opens on the Users gate, and asks this read for each job event.
            await runtime.query('SELECT cc.read_user_sync($1,$2)', [
              caller.id,
              1,
            ]);
            assert.equal(
              await jobs.visible(session, customer, job.jobId),
              seen,
            );
          }
        },
      );

    await check(
      'OJ canCancel and the cancel route agree for each kind of person, and a hidden job answers as an unknown ID',
      async () => {
        const starter = await person('starter');
        const audit = { platform: ['audit:read'] };
        const refused = [403, 'forbidden'];
        for (const [label, own, rights, page, [status, reason]] of [
          ['requester, user rights', true, { scoped: userRights }, 200, [200]],
          [
            'requester, Device Read',
            true,
            { scoped: ['devices:read'] },
            200,
            [200],
          ],
          ['requester, Audit alone', true, audit, 200, [200]],
          ['requester without a right', true, {}, 403, refused],
          ['same user rights', false, { scoped: userRights }, 404, refused],
          [
            'Device Read',
            false,
            { scoped: ['devices:read'] },
            404,
            [404, 'job-not-found'],
          ],
          [
            'Job Read',
            false,
            { scoped: ['jobs:read'] },
            200,
            [403, 'cancel-not-permitted'],
          ],
          ['Job Manage', false, { scoped: ['jobs:manage'] }, 200, [200]],
          ['Audit alone', false, audit, 200, refused],
          ['no right', false, {}, 403, refused],
        ]) {
          const caller = await person(label, rights);
          const job = await queuedJob(
            own ? caller : starter,
            'userAccountAction',
            'suspend',
          );
          const read = await call(caller, 'GET', job.displayId);
          const answer = await cancel(caller, job.displayId);
          assert.equal(read.status, page, `${label}: ${read.plain.text}`);
          assert.equal(answer.status, status, `${label}: ${answer.plain.text}`);
          assert.equal(answer.body.reason, reason, label);
          assert.equal(
            await cancelledBy(job),
            status === 200 ? caller.id : null,
            label,
          );
          if (page === 200)
            assert.equal(read.body.canCancel, status === 200, label);
          else {
            const other = await cancel(caller, missing);
            assert.deepEqual(answer.plain, other.plain, label);
            const unknown = await call(caller, 'GET', missing);
            assert.deepEqual(read.plain, unknown.plain, label);
          }
        }
      },
    );

    await check(
      'OJ a requester with user rights alone cancels an own job of each type that a request can stop',
      async () => {
        const requester = await person('types', { scoped: userRights });
        const session = await sessionOf(requester);
        const actions = {
          deviceUpdate: 'annotated-location',
          deviceStatus: 'disable',
          deviceCommand: 'reboot',
          deviceImportValidate: 'sync-changes',
          userImportValidate: 'sync-changes',
          userAccountAction: 'suspend',
          userPasswordReset: 'reset-password',
        };
        const types = await admin(
          'SELECT type,audit_entity_type IS NOT NULL AS writes FROM cc.job_type_kinds ORDER BY type',
        );
        assert.ok(types.length >= 18, 'the type rows');
        for (const { type } of types) {
          const report = type.endsWith('ChangeReport');
          const job = await queuedJob(requester, type, actions[type], {
            paths: report ? null : [inside],
          });
          const header = await jobs.header(session, customer, job.displayId);
          // No request stops a reset (Users S4 design section 1).
          const reset = type === 'userPasswordReset';
          assert.equal(header.can_cancel, !reset, type);
          const answer = await cancel(requester, job.displayId);
          assert.equal(
            answer.status,
            reset ? 409 : 200,
            `${type}: ${answer.plain.text}`,
          );
          assert.equal(
            answer.body.reason,
            reset ? 'nothing-to-stop' : undefined,
          );
        }
      },
    );

    /** One device, and one ended job with one `unknown` operation for it. */
    const unknownJob = async (
      requester,
      path = inside,
      [type, action, field, value] = [
        'deviceUpdate',
        'annotated-location',
        'annotatedLocation',
        'North lab',
      ],
    ) => {
      const device = `oj-${randomUUID()}`;
      made.devices.push(device);
      await admin(
        `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,last_entity_sync)
         VALUES($1,$2,$2,$3,clock_timestamp())`,
        [customer, device, path],
      );
      const job = await createJob(requester, type, action);
      const executionId = await execute(requester, job, 'needs-review');
      // The rows of an ended execution are loaded, so the read opens no job file.
      await admin(
        `INSERT INTO cc.job_execution_detail_loads(job_id,batch,execution_id,state) VALUES($1,0,$2,'final')`,
        [job.jobId, executionId],
      );
      await admin(
        `INSERT INTO cc.job_detail_items(job_id,operation_number,field_position,batch,entity_id,
           serial_number,org_unit_path,field,requested_value,outcome,updated_at)
         VALUES($1,1,CASE WHEN $4::text IS NULL THEN 0 ELSE 1 END,0,$2,$2,$3,$4,$5,'unknown',clock_timestamp())`,
        [job.jobId, device, inside, field, value],
      );
      return { ...job, device };
    };
    const starter = await person('device starter', { scoped: deviceRights });

    await check(
      'OJ the requester reconciles an own job with the write permission of the operation alone',
      async () => {
        const update = undefined;
        const disable = ['deviceStatus', 'disable', null, 'DISABLED'];
        const deprovision = [
          'deviceStatus',
          'deprovision',
          null,
          'DEPROVISIONED',
        ];
        const kinds = [
          ['devices:write', update],
          ['devices:status', disable],
          ['devices:deprovision', deprovision],
        ];
        for (const [right] of kinds) {
          const requester = await person(right, { scoped: [right] });
          for (const [needed, operation] of kinds) {
            const label = `${right} on ${needed}`;
            const job = await unknownJob(requester, inside, operation);
            refreshes.length = 0;
            const answer = await reconcile(requester, job.displayId);
            if (right === needed) {
              assert.equal(answer.status, 202, `${label} ${answer.plain.text}`);
              assert.equal(answer.body.outcome, 'unknown', label);
              assert.deepEqual(refreshes, [[job.device]], label);
              assert.deepEqual(await auditRows(answer), [], label);
            } else {
              assert.equal(answer.status, 403, label);
              assert.equal(answer.plain.text, permissionRefusal, label);
              assert.deepEqual(refreshes, [], label);
              assert.deepEqual(
                await auditRows(answer),
                denied(requester, needed),
                label,
              );
            }
          }
        }
      },
    );

    await check(
      'OJ Reconcile refuses each other person without a job permission alike for a hidden, a removed, and an unknown job',
      async () => {
        const hidden = await unknownJob(starter);
        const removed = await unknownJob(starter);
        await admin(
          'UPDATE cc.jobs SET deleted_at=clock_timestamp(),deleted_by=requested_by WHERE job_id=$1',
          [removed.jobId],
        );
        refreshes.length = 0;
        for (const [label, rights, page] of [
          ['same device rights', { scoped: deviceRights }, 404],
          // Audit shows the job of another person, and seeing a job is not requesting it.
          ['Audit', { platform: ['audit:read'], scoped: deviceRights }, 200],
        ]) {
          const caller = await person(label, rights);
          const read = await call(caller, 'GET', hidden.displayId);
          assert.equal(read.status, page, label);
          const unknown = await reconcile(caller, missing);
          assert.equal(unknown.status, 403, label);
          assert.equal(unknown.plain.text, permissionRefusal, label);
          assert.deepEqual(
            await auditRows(unknown),
            denied(caller, 'jobs:read'),
          );
          for (const { displayId } of [hidden, removed]) {
            const answer = await reconcile(caller, displayId);
            assert.deepEqual(answer.plain, unknown.plain, label);
            assert.deepEqual(await auditRows(answer), await auditRows(unknown));
          }
        }
        // The requester of a removed job reads the same refusal.
        const own = await reconcile(starter, removed.displayId);
        assert.deepEqual(own.plain, (await reconcile(starter, missing)).plain);
        assert.deepEqual(refreshes, []);
        const reader = await person('Job Read', {
          scoped: [...deviceRights, 'jobs:read'],
        });
        assert.equal((await reconcile(reader, hidden.displayId)).status, 202);
        assert.deepEqual(refreshes, [[hidden.device]]);
      },
    );

    await check(
      'OJ the write permission and the device access still decide for the requester',
      async () => {
        const reader = await person('Device Read', {
          scoped: ['devices:read'],
        });
        refreshes.length = 0;
        const own = await unknownJob(reader);
        const unwritten = await reconcile(reader, own.displayId);
        assert.equal(unwritten.status, 403);
        assert.equal(unwritten.plain.text, permissionRefusal);
        assert.deepEqual(
          await auditRows(unwritten),
          denied(reader, 'devices:write'),
        );

        const moved = await unknownJob(starter, outside);
        const left = await reconcile(starter, moved.displayId);
        assert.equal(left.status, 403);
        assert.deepEqual(left.body, { reason: 'forbidden' });
        assert.deepEqual(refreshes, []);
        await admin(
          'UPDATE cc.devices SET org_unit_path=$2 WHERE device_id=$1',
          [moved.device, inside],
        );
        assert.equal((await reconcile(starter, moved.displayId)).status, 202);
        assert.deepEqual(refreshes, [[moved.device]]);
      },
    );

    await check(
      'OJ a disabled requester and an old permission version stay refused',
      async () => {
        const controller = app.get(JobsController);
        for (const [rights, make] of [
          [userRights, (who) => queuedJob(who, 'userAccountAction', 'suspend')],
          [deviceRights, (who) => unknownJob(who)],
        ])
          for (const [change, page] of [
            ['permission_version=2', 200],
            ['enabled=false', 401],
          ]) {
            const label = `${rights[0]} ${change}`;
            const requester = await person(label, { scoped: rights });
            const job = await make(requester);
            const session = await sessionOf(requester);
            const asked = () =>
              jobs.requested(session, customer, job.displayId);
            assert.equal(await asked(), true, label);
            await admin(
              `UPDATE cc.application_principals SET ${change} WHERE id=$1`,
              [requester.id],
            );
            // The session of a request that started before the change.
            const request = { session, correlationId: randomUUID() };
            assert.equal(await asked(), false, label);
            for (const attempt of [
              () => controller.cancel(request, job.displayId, {}),
              () => controller.reconcile(request, job.displayId, '1'),
            ])
              await assert.rejects(attempt, (error) => {
                assert.equal(error.getStatus(), 403, label);
                assert.deepEqual(error.getResponse(), { reason: 'forbidden' });
                return true;
              });
            assert.equal(await cancelledBy(job), null, label);
            // The next request reads the person again, so a new version continues.
            const next = await call(requester, 'GET', job.displayId);
            assert.equal(next.status, page, label);
          }
      },
    );
  } finally {
    edge.closeAllConnections();
    await new Promise((resolve) => edge.close(resolve));
    await app.close();
    await pool.end();
    await rm(folder, { recursive: true, force: true });
    await setConnection(connection.active, connection.envelope);
    // The audit rows refuse every delete, so a replica session removes the rows of this suite.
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
    await admin('DELETE FROM cc.devices WHERE device_id=ANY($1)', [
      made.devices,
    ]);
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
    throw new Error(`Own job route checks failed: ${failures.join(' | ')}`);
  return results;
}
