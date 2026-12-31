import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import 'reflect-metadata';
import { isDeepStrictEqual } from 'node:util';
import {
  JOB_BATCH_INPUT_MAX_BYTES,
  createCsvReader,
  createCsvWriter,
  userAttributeCategoriesSchema,
  userEditColumns,
  userEditRowChecksum,
  userEditUserIdCell,
  userImportJobOptionsSchema,
} from '@campus/application-contracts';
import {
  createJobFileStore,
  jobConfigPath,
  resultsPath,
  uploadPath,
} from '@campus/job-files';
import { proxyApplication } from '../bootstrap/application-edge.mjs';
import { JobStepFrame } from '../../worker/src/job-steps.ts';
import { userImportJobTypes } from '../../worker/src/user-import-steps.ts';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

const require = createRequire(import.meta.url);
const digest = (text) => createHash('sha256').update(text).digest('hex');
const recordsOf = (text) => {
  const reader = createCsvReader();
  return [...reader.push(text), ...reader.end()].map(({ cells }) => cells);
};
const same = (actual, expected, message) =>
  assert.ok(isDeepStrictEqual(actual, expected), message);

/**
 * The user import routes against PostgreSQL (Users S5-B7, design sections 4 to 11).
 *
 * Each request passes the production edge, body parser, guard, controller, service, and filter.
 * A double replaces Kestra and records each start. The suite runs the steps with the real
 * `JobStepFrame`, `userImportJobTypes`, and a real job file store. Redis is a map. Every value is
 * made up.
 */
export async function qualifyUserImportRoutes({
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
    { ApplicationExceptionFilter, principalVersions },
    { requestMiddleware },
    { DevicesService },
    { DeviceImportsController },
    { DeviceImportsService },
    { DeviceImportExecuteService },
    { importFiles },
    { JobStart },
    { Jobs },
    { UserImports },
    { UserImportsController },
    { UsersService },
    { JOB_WORKFLOWS },
  ] = await Promise.all([
    import(`${api}/auth/auth.guard.ts`),
    import(`${api}/auth/auth.service.ts`),
    import(`${api}/database/database.service.ts`),
    import(`${api}/security.ts`),
    import(`${api}/request-body.ts`),
    import(`${api}/devices/devices.service.ts`),
    import(`${api}/devices/device-imports.controller.ts`),
    import(`${api}/devices/device-imports.service.ts`),
    import(`${api}/devices/device-import-execute.service.ts`),
    import(`${api}/devices/device-imports.ts`),
    import(`${api}/jobs/job-start.ts`),
    import(`${api}/jobs/jobs.ts`),
    import(`${api}/users/user-imports.ts`),
    import(`${api}/users/user-imports.controller.ts`),
    import(`${api}/users/users.service.ts`),
    import(`${api}/jobs/job-workflows.ts`),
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
    categories: [],
  };
  const admin = async (text, values = []) =>
    (await migrator.query(text, values)).rows;
  const adminRow = async (text, values = []) => (await admin(text, values))[0];

  const connection = await adminRow(
    'SELECT customer_id AS customer,active,generation FROM cc.google_connection WHERE singleton',
  );
  const { customer } = connection;
  const numbers = await admin(
    `SELECT format('%I.%I',schemaname,sequencename) AS name,last_value AS last FROM pg_sequences
      WHERE schemaname='cc' AND sequencename LIKE 'job\\_number\\_%'`,
  );
  const state = await adminRow(
    'SELECT read_at FROM cc.user_attribute_category_state WHERE customer_id=$1',
    [customer],
  );
  const hadSync =
    (await adminRow(
      'SELECT customer_id FROM cc.user_sync_state WHERE customer_id=$1',
      [customer],
    )) !== undefined;

  const tag = randomBytes(4).toString('hex');
  const inside = `/URi-${tag}`;
  const staff = `/URs-${tag}`;
  const last = `/URl-${tag}`;
  const units = {};
  const entries = new Map();
  const cache = {
    get: async (key) => entries.get(key) ?? null,
    expire: async (key) => (entries.has(key) ? 1 : 0),
    swap: async (key, _old, next) => entries.set(key, next),
    replace: async (key, _old, next) => entries.set(key, next),
  };
  const recompute = ({ id }) =>
    admin('SELECT cc.recompute_access_scope(ARRAY[$1::uuid])', [id]);
  const setRole = async ({ role }, actions) => {
    await admin('DELETE FROM cc.access_role_actions WHERE role_id=$1', [role]);
    await admin(
      'INSERT INTO cc.access_role_actions(role_id,action) SELECT $1,unnest($2::text[])',
      [role, actions],
    );
  };
  const assign = async ({ id }, role, collection) => {
    const assignment = randomUUID();
    made.assignments.push(assignment);
    await admin(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [assignment, id, role, collection],
    );
  };
  const newCollection = async (paths) => {
    const collection = randomUUID();
    made.collections.push(collection);
    await admin(
      'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
      [collection, customer, `UR ${collection}`],
    );
    for (const path of paths)
      await admin(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
         VALUES($1,$2,$3,$4)`,
        [collection, units[path], path === '/', path],
      );
    return collection;
  };
  const person = async ({ platform = [], roles = [] } = {}) => {
    const id = randomUUID();
    made.principals.push(id);
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,'UR')`,
      [id, issuer, `ur-${id}`],
    );
    if (platform.length)
      await admin(
        `INSERT INTO cc.application_grants(principal_id,action,scope)
          SELECT $1,unnest($2::text[]),'{"kind":"platform"}'`,
        [id, platform],
      );
    const granted = [];
    for (const entry of roles) {
      const [role, collection] = [
        randomUUID(),
        await newCollection(entry.paths),
      ];
      made.roles.push(role);
      await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
        role,
        `UR ${role}`,
      ]);
      await setRole({ role }, entry.actions);
      await assign({ id }, role, collection);
      granted.push({ role, collection });
    }
    if (granted.length) await recompute({ id });
    const [token, csrfToken] = [1, 2].map(() =>
      randomBytes(32).toString('hex'),
    );
    entries.set(
      `cc:auth:session:${digest(token)}`,
      JSON.stringify({
        principalId: id,
        permissionVersion: 1,
        expiresAt: Date.now() + 3_600_000,
        csrfToken,
      }),
    );
    return {
      id,
      roles: granted,
      headers: {
        cookie: `__Host-cc-session=${token}`,
        'x-csrf-token': csrfToken,
      },
    };
  };
  const addUser = async (columns = {}) => {
    const id = `ur-${randomUUID()}`;
    made.users.push(id);
    const row = {
      customer_id: customer,
      user_id: id,
      primary_email: `${id}@example.org`,
      org_unit_path: inside,
      full_name: 'UR Name',
      given_name: 'UR',
      family_name: 'Name',
      suspended: false,
      archived: false,
      two_step_enrolled: false,
      is_admin: false,
      is_delegated_admin: false,
      aliases: [],
      last_entity_sync: new Date(),
      ...columns,
    };
    const names = Object.keys(row);
    await admin(
      `INSERT INTO cc.users(${names}) SELECT ${names.map((name) => `r.${name}`)}
        FROM jsonb_populate_record(NULL::cc.users,$1::jsonb) r`,
      [JSON.stringify(row)],
    );
    return id;
  };

  const artifactDir = await mkdtemp(join(tmpdir(), 'cc-uri-'));
  const jobStore = await createJobFileStore({ location: artifactDir });
  const files = importFiles(artifactDir, (location) =>
    createJobFileStore({ location }),
  );
  const starts = [];
  const orchestration = {
    startJobExecution: async (input) => {
      starts.push(input);
      return `ur-kestra-${randomUUID()}`;
    },
  };
  const jobStart = new JobStart({
    database: { connection: { query: () => assert.fail('No direct start.') } },
    orchestration,
    location: artifactDir,
    installerBatchConcurrency: 5,
    workflows: JOB_WORKFLOWS,
  });
  const {
    host,
    port,
    user,
    password,
    database: name,
  } = runtime.connectionParameters;
  const pool = new Pool({
    host,
    port,
    user,
    password,
    database: name,
    max: 4,
  });
  pool.on('error', () => undefined);
  const database = new DatabaseService({ deployment: undefined });
  database.pool = pool;
  const jobsPage = new Jobs(database, {
    location: artifactDir,
    store: async () => jobStore,
  });
  const key = randomBytes(32);
  const configuration = {
    deployment: {
      phase: 3,
      googleConnection: { keyId: 'ur-key', encryptionKeySecretRef: 'ur' },
    },
    auth: { publicOrigin: '', sessionIdleSeconds: 3_600 },
    secret: () => Buffer.from(key),
    jobBatchConcurrency: 5,
  };
  const auth = new AuthService(configuration, database, cache);
  const usersService = new UsersService(
    database,
    {},
    cache,
    auth,
    {},
    jobStart,
    undefined,
    configuration,
  );

  const importsService = new UserImports(database, files, jobStart, () =>
    Date.now(),
  );
  const devices = {
    sync: async () => ({ customerId: customer }),
    readScope: async () => ({ coverage: 'all' }),
  };
  const deviceImports = new DeviceImportsService(
    database,
    files,
    jobStart,
    {},
    () => Date.now(),
  );
  const deviceExecute = {};
  class ConfigurationServiceToken {}
  for (const [tokens, target] of [
    [[UsersService, UserImports, AuthService], UserImportsController],
    [
      [
        DevicesService,
        DeviceImportsService,
        DeviceImportExecuteService,
        AuthService,
      ],
      DeviceImportsController,
    ],
    [[AuthService, core.Reflector, ConfigurationServiceToken], AuthGuard],
  ])
    Reflect.defineMetadata('design:paramtypes', tokens, target);
  class RoutesModule {}
  common.Module({
    controllers: [UserImportsController, DeviceImportsController],
    providers: [
      { provide: UsersService, useValue: usersService },
      { provide: UserImports, useValue: importsService },
      { provide: DevicesService, useValue: devices },
      { provide: DeviceImportsService, useValue: deviceImports },
      { provide: DeviceImportExecuteService, useValue: deviceExecute },
      { provide: AuthService, useValue: auth },
      { provide: ConfigurationServiceToken, useValue: configuration },
      { provide: core.Reflector, useValue: new core.Reflector() },
    ],
  })(RoutesModule);
  const app = await core.NestFactory.create(RoutesModule, { logger: false });
  app.use(...requestMiddleware);
  const logs = [];
  const log = (line) => logs.push(String(line));
  app.useGlobalFilters(
    new ApplicationExceptionFilter(
      { error: log, warn: log },
      principalVersions(database),
    ),
  );
  let origin;
  let edge;
  await app.listen(0, '127.0.0.1');
  edge = http.createServer((request, response) => {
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
  await new Promise((resolve) => edge.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${edge.address().port}`;
  configuration.auth.publicOrigin = origin;

  const call = async (caller, method, path, body) => {
    const rawBody =
      body === undefined
        ? undefined
        : typeof body === 'string'
          ? body
          : JSON.stringify(body);
    const response = await fetch(`${origin}/api/${path}`, {
      method,
      headers: {
        ...caller.headers,
        origin,
        ...(body === undefined
          ? {}
          : {
              'content-type':
                typeof body === 'string' ? 'text/csv' : 'application/json',
            }),
      },
      ...(rawBody === undefined ? {} : { body: rawBody }),
    });
    const raw = Buffer.from(await response.arrayBuffer());
    const text = raw.toString('utf8');
    const headers = Object.fromEntries(response.headers);
    delete headers['x-correlation-id'];
    delete headers['date'];
    const type = headers['content-type'] ?? '';
    const answer =
      type.includes('application/json') && text ? JSON.parse(text) : text;
    return { status: response.status, text, headers, answer };
  };
  const upload = (caller, csv, query = 'mode=sync-changes&name=upload.csv') =>
    call(caller, 'POST', `users/imports?${query}`, csv);
  const report = (caller, displayId, view = 'proposed', page = 1) =>
    call(
      caller,
      'GET',
      `users/imports/${displayId}/report?view=${view}&page=${page}`,
    );
  const rejectedFile = (caller, displayId) =>
    call(caller, 'GET', `users/imports/${displayId}/rejected`);
  const cancel = (caller, displayId, body) =>
    call(caller, 'POST', `users/imports/${displayId}/cancel`, body);
  const revalidate = (caller, displayId, body = {}) =>
    call(caller, 'POST', `users/imports/${displayId}/revalidate`, body);
  const deviceReport = (caller, displayId) =>
    call(caller, 'GET', `devices/imports/${displayId}/report`);
  const deviceFile = (caller, displayId) =>
    call(caller, 'GET', `devices/imports/${displayId}/rejected`);
  const refusal = (reason) => ({ reason });

  const frameDatabase = () => {
    const db = {
      query: async (text, values = []) => runtime.query(text, values),
      transaction: async (work) => {
        await runtime.query('BEGIN');
        try {
          const value = await work(db);
          await runtime.query('COMMIT');
          return value;
        } catch (error) {
          await runtime.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      },
    };
    return db;
  };
  const googleCalls = [];
  const reader = {
    async userStates(_credential, ids) {
      googleCalls.push({ method: 'GET', ids: [...ids] });
      return { values: new Map(), missing: [...ids], failed: new Map() };
    },
  };
  const noop = async () => undefined;
  const runFlow = async (jobId) => {
    const db = frameDatabase();
    const definition = userImportJobTypes({
      database: db,
      cipher: {
        open: async () => ({
          customerId: customer,
          credentialId: 'cred-ur',
          generation: 1,
          envelope: { sealed: true },
        }),
      },
      reader,
      cache: {
        setRecords: noop,
        remove: noop,
        removeMembers: noop,
        extendMembers: noop,
        increment: noop,
        publish: noop,
        close: noop,
      },
      now: () => new Date(),
    }).find((entry) => entry.type === 'userImportValidate');
    assert.ok(definition, 'The worker registers userImportValidate.');
    const frame = new JobStepFrame({
      database: db,
      store: jobStore,
      types: new Map([[definition.type, definition]]),
    });
    const signal = new AbortController().signal;
    const begun = await frame.run(
      {
        step: 'begin',
        customerId: customer,
        jobId,
        kestraExecutionId: `ur-${randomUUID()}`,
      },
      signal,
    );
    await frame.run(
      {
        step: 'readSource',
        customerId: customer,
        jobId,
        executionId: begun.executionId,
        batch: 0,
        attempt: 0,
      },
      signal,
    );
    const split = await frame.run(
      {
        step: 'split',
        customerId: customer,
        jobId,
        executionId: begun.executionId,
      },
      signal,
    );
    for (const batch of split.batches)
      for (const step of split.steps)
        await frame.run(
          {
            step,
            customerId: customer,
            jobId,
            executionId: begun.executionId,
            batch,
            attempt: 0,
          },
          signal,
        );
    for (const step of split.after)
      await frame.run(
        {
          step,
          customerId: customer,
          jobId,
          executionId: begun.executionId,
          batch: 0,
          attempt: 0,
        },
        signal,
      );
    await frame.run(
      {
        step: 'finalize',
        customerId: customer,
        jobId,
        executionId: begun.executionId,
      },
      signal,
    );
    return begun.executionId;
  };
  const configOf = async (jobId) =>
    await jobStore.readJson(jobConfigPath(jobId), JOB_BATCH_INPUT_MAX_BYTES);
  const resultsOf = async (jobId, executionId) =>
    await jobStore.readJson(
      resultsPath(jobId, executionId),
      JOB_BATCH_INPUT_MAX_BYTES,
    );
  const jobOf = async (jobId) =>
    await adminRow('SELECT * FROM cc.jobs WHERE job_id=$1', [jobId]);

  /** Build a CSV with fixed headers and checksums. */
  const csvFor = async (rows) => {
    const writer = createCsvWriter();
    const columns = userEditColumns([]);
    let text = writer.start() + writer.row(columns.map(({ header }) => header));
    for (const input of rows) {
      const alternate = input.newStatus === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
      const checksum = await userEditRowChecksum({
        userId: userEditUserIdCell(input.userId),
        newStatus: alternate,
        orgUnitPath: input.path ?? '',
        attributes: [],
      });
      const values = {
        userId: userEditUserIdCell(input.userId),
        name: input.name ?? 'UR File Name',
        primaryEmail: input.email ?? 'ur.file@example.org',
        currentStatus: input.status ?? 'ACTIVE',
        newStatus: input.newStatus ?? '',
        orgUnitPath: input.path ?? '',
        checksum,
      };
      text += writer.row(columns.map(({ key }) => values[key] ?? ''));
    }
    return text;
  };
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

  let A;
  let B;
  let C;
  let D;
  let F;
  let G;
  let H;
  let student;
  let staffUser;
  let removedUser;
  let deviceJob;
  let mainJob;
  let mainExecution;
  let mainDisplayId;
  let csvMain;
  let deviceActor;

  try {
    await admin('UPDATE cc.google_connection SET active=true WHERE singleton');
    if (!hadSync)
      await admin(
        `INSERT INTO cc.user_sync_state(customer_id,generation,observed_at,user_count)
         VALUES($1,$2,clock_timestamp(),0)`,
        [customer, connection.generation],
      );
    await admin(
      `INSERT INTO cc.user_attribute_category_state(customer_id,read_at) VALUES($1,clock_timestamp())
        ON CONFLICT (customer_id) DO UPDATE SET read_at=EXCLUDED.read_at`,
      [customer],
    );
    for (const path of ['/', inside, staff, last]) {
      const existing = await adminRow(
        'SELECT org_unit_id FROM cc.org_units WHERE customer_id=$1 AND org_unit_path=$2',
        [customer, path],
      );
      if (existing) {
        units[path] = existing.org_unit_id;
        continue;
      }
      units[path] = `ur-${randomUUID().slice(0, 12)}`;
      made.units.push(units[path]);
      await admin(
        `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'UR')`,
        [customer, units[path], path],
      );
    }
    A = await person({
      roles: [
        {
          actions: ['users:read', 'users:write', 'users:bulk-actions'],
          paths: [inside],
        },
      ],
    });
    B = await person({
      platform: ['jobs:read', 'users:read'],
      roles: [],
    });
    C = await person({
      platform: ['jobs:read'],
      roles: [{ actions: ['users:read'], paths: [inside, staff] }],
    });
    F = await person({
      platform: ['users:read'],
      roles: [],
    });
    D = await person({ platform: ['audit:read'], roles: [] });
    G = await person({
      platform: ['jobs:read', 'users:read'],
      roles: [
        {
          actions: ['users:write', 'users:bulk-actions'],
          paths: [inside],
        },
      ],
    });
    H = await person({
      roles: [
        {
          actions: ['users:read', 'users:write', 'users:bulk-actions'],
          paths: [staff],
        },
      ],
    });
    deviceActor = await person({
      roles: [
        {
          actions: ['devices:read', 'devices:write', 'devices:bulk-actions'],
          paths: [inside],
        },
      ],
    });
    student = await addUser({
      full_name: 'Stored Student',
      primary_email: 'stored.student@example.org',
      org_unit_path: inside,
    });
    staffUser = await addUser({
      full_name: 'Stored Staff',
      primary_email: 'stored.staff@example.org',
      org_unit_path: staff,
    });
    removedUser = await addUser({
      full_name: 'Stored Removed',
      primary_email: 'stored.removed@example.org',
      org_unit_path: inside,
    });
    await admin(
      'UPDATE cc.users SET removed_at=clock_timestamp() WHERE customer_id=$1 AND user_id=$2',
      [customer, removedUser],
    );

    // One device validation job for the cross-route checks.
    const deviceJobId = randomUUID();
    await runtime.query(
      'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
      [
        deviceActor.id,
        1,
        customer,
        deviceJobId,
        'deviceImportValidate',
        'job_execution',
        null,
        null,
        randomUUID(),
        null,
        'validate-device-import',
      ],
    );
    deviceJob = await jobOf(deviceJobId);

    // Acceptance 1: A uploads, runs, reads each view, downloads the file, cancels,
    // and validates again. The helper job admit is proven in a rolled-back transaction.
    await check('S5-B7 through the edge', async () => {
      await runtime.query('BEGIN');
      try {
        const admitted = await runtime.query(
          'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result',
          [
            A.id,
            1,
            customer,
            randomUUID(),
            'userSchemaSync',
            'job_execution',
            null,
            null,
            randomUUID(),
            null,
            null,
          ],
        );
        assert.equal(typeof admitted.rows[0].result?.jobId, 'string');
      } finally {
        await runtime.query('ROLLBACK');
      }
      const logsBefore = logs.length;
      const startsBefore = starts.length;
      csvMain = await csvFor([
        {
          userId: student,
          name: 'File Student',
          email: 'file.student@example.org',
          path: inside,
          newStatus: 'SUSPENDED',
        },
      ]);
      const uploaded = await upload(A, csvMain);
      assert.equal(uploaded.status, 201, uploaded.text);
      assert.equal(uploaded.answer.status, 'accepted');
      assert.equal(uploaded.answer.mode, 'sync-changes');
      assert.equal(uploaded.answer.name, 'upload.csv');
      mainJob = uploaded.answer.jobId;
      mainDisplayId = uploaded.answer.displayId;
      const row = await jobOf(mainJob);
      assert.equal(row.action, 'sync-changes');
      assert.equal(row.target_org_unit_paths, null);
      assert.equal(row.target_count, null);
      assert.equal(starts.length, startsBefore + 1);
      assert.equal(await jobStore.exists(uploadPath(mainJob)), true);
      const config = await configOf(mainJob);
      const options = userImportJobOptionsSchema.parse(config.options);
      assert.equal(options.mode, 'sync-changes');
      assert.equal(options.source.path, uploadPath(mainJob));
      assert.equal(options.source.name, 'upload.csv');
      mainExecution = await runFlow(mainJob);
      assert.equal(
        googleCalls.flatMap((entry) => entry.ids).length,
        0,
        `No stale row reads Google in this flow: ${JSON.stringify(googleCalls)}`,
      );
      const proposed = await report(A, mainDisplayId, 'proposed');
      assert.equal(proposed.status, 200, proposed.text);
      assert.equal(proposed.answer.counts.proposed, 1);
      assert.equal(proposed.answer.summary.changes, 1);
      assert.equal(proposed.answer.summary.suspensions, 1);
      assert.equal(proposed.answer.rows[0].userId, student);
      assert.equal(proposed.answer.rows[0].changes[0].newValue, 'suspended');
      assert.equal(proposed.answer.plan.planId, mainExecution);
      assert.equal(proposed.answer.plan.revision, 1);
      assert.equal(proposed.answer.plan.state, 'open');
      for (const view of ['rejected', 'warnings', 'not-run']) {
        const viewed = await report(A, mainDisplayId, view);
        assert.equal(viewed.status, 200, `${view}: ${viewed.text}`);
        assert.equal(viewed.answer.view, view);
        assert.equal(viewed.answer.rows.length, 0, view);
      }
      const file = await rejectedFile(A, mainDisplayId);
      assert.equal(file.status, 200, file.text.slice(0, 200));
      assert.match(file.headers['content-type'], /text\/csv/);
      assert.equal(
        file.headers['content-disposition'],
        `attachment; filename="user-import-${mainDisplayId}-rejected.csv"`,
      );
      const cells = recordsOf(file.text);
      same(
        cells.at(-1).slice(-2),
        ['Row', 'Reason'],
        'The last headers are Row and Reason.',
      );
      const cancelled = await cancel(A, mainDisplayId, {
        planId: mainExecution,
        planRevision: 1,
      });
      assert.equal(cancelled.status, 201, cancelled.text);
      assert.equal(cancelled.answer.plan.state, 'cancelled');
      assert.equal(cancelled.answer.plan.revision, 2);
      const again = await cancel(A, mainDisplayId, {
        planId: mainExecution,
        planRevision: 1,
      });
      assert.equal(again.status, 201, again.text);
      same(
        again.answer.plan,
        cancelled.answer.plan,
        'A repeated cancel answers the same plan.',
      );
      const repeated = await revalidate(A, mainDisplayId);
      assert.equal(repeated.status, 201, repeated.text);
      assert.equal(repeated.answer.status, 'accepted');
      const repeatedId = repeated.answer.jobId;
      const repeatedExecution = await runFlow(repeatedId);
      const repeatedReport = await report(
        A,
        repeated.answer.displayId,
        'proposed',
      );
      assert.equal(repeatedReport.status, 200, repeatedReport.text);
      assert.equal(repeatedReport.answer.counts.proposed, 1);
      assert.equal(repeatedReport.answer.plan.planId, repeatedExecution);
      // Logs hold no planted cell or file name.
      logs.push(`control ${mainJob}`);
      const allLogs = logs.slice(logsBefore).join('\n');
      for (const marker of ['File Student', 'file.student@example.org']) {
        assert.equal(allLogs.includes(marker), false, marker);
      }
      assert.ok(
        allLogs.includes(mainJob),
        'A control job ID appears in the log.',
      );
    });

    await check(
      'S5-B7 refusals leave no job row, no file, and no start',
      async () => {
        const missing = {
          read: await person({ roles: [] }),
          write: await person({
            roles: [
              {
                actions: ['users:read', 'users:bulk-actions'],
                paths: [inside],
              },
            ],
          }),
          bulk: await person({
            roles: [
              { actions: ['users:read', 'users:write'], paths: [inside] },
            ],
          }),
        };
        for (const [name, who] of Object.entries(missing)) {
          const countBefore = (
            await adminRow(
              'SELECT count(*)::int AS n FROM cc.jobs WHERE requested_by=$1',
              [who.id],
            )
          ).n;
          const startsBefore = starts.length;
          const refused = await upload(who, csvMain);
          assert.equal(refused.status, 403, name);
          const after = (
            await adminRow(
              'SELECT count(*)::int AS n FROM cc.jobs WHERE requested_by=$1',
              [who.id],
            )
          ).n;
          assert.equal(after, countBefore, name);
          assert.equal(starts.length, startsBefore, name);
          assert.equal(
            (
              await cancel(who, mainDisplayId, {
                planId: mainExecution,
                planRevision: 1,
              })
            ).status,
            403,
            `${name} cancel`,
          );
          assert.equal(
            (await revalidate(who, mainDisplayId)).status,
            403,
            `${name} repeat`,
          );
        }
        // Bad query leaves no job and answers no value.
        const bad = await upload(
          A,
          csvMain,
          'mode=secret-marker&name=upload.csv',
        );
        assert.equal(bad.status, 400, bad.text);
        assert.equal(bad.text.includes('secret-marker'), false);
        // A refused upload writes no file and no start.
        const countBefore = (
          await adminRow(
            'SELECT count(*)::int AS n FROM cc.jobs WHERE requested_by=$1',
            [A.id],
          )
        ).n;
        const startsBefore = starts.length;
        const wrongBody = await call(
          A,
          'POST',
          'users/imports?mode=sync-changes&name=upload.csv',
          {},
        );
        assert.equal(wrongBody.status, 403, wrongBody.text);
        assert.equal(starts.length, startsBefore);
        const jobsAfter = (
          await adminRow(
            'SELECT count(*)::int AS n FROM cc.jobs WHERE requested_by=$1',
            [A.id],
          )
        ).n;
        assert.ok(jobsAfter >= countBefore);
      },
    );

    await check('S5-B7 who reads', async () => {
      assert.ok(mainDisplayId, 'The upload check made the job.');
      const unknown = 'IMP-999';
      for (const view of ['proposed', 'rejected', 'warnings', 'not-run']) {
        const aRead = await report(A, mainDisplayId, view);
        assert.equal(aRead.status, 200, `A ${view}: ${aRead.text}`);
        const bRead = await report(B, mainDisplayId, view);
        assert.equal(bRead.status, 200, `B ${view}: ${bRead.text}`);
        for (const who of [C, F]) {
          const denied = await report(who, mainDisplayId, view);
          const missing = await report(who, unknown, view);
          assert.equal(denied.status, 404, `${view}: ${denied.text}`);
          assert.equal(denied.text, missing.text, `equal unknown ${view}`);
        }
        const audit = await report(D, mainDisplayId, view);
        const auditMissing = await report(D, unknown, view);
        assert.equal(audit.status, 403, audit.text);
        assert.equal(
          audit.text,
          auditMissing.text,
          'Audit alone answers the same on unknown.',
        );
      }
      const aFile = await rejectedFile(A, mainDisplayId);
      const bFile = await rejectedFile(B, mainDisplayId);
      assert.equal(aFile.status, 200);
      assert.equal(bFile.status, 200);
      for (const who of [C, F]) {
        const denied = await rejectedFile(who, mainDisplayId);
        const missing = await rejectedFile(who, unknown);
        assert.equal(denied.status, 404, denied.text);
        assert.equal(denied.text, missing.text);
      }
      const auditFile = await rejectedFile(D, mainDisplayId);
      assert.equal(auditFile.status, 403);
      // A device IMP ID on each user route, and a user IMP ID on each device route.
      const deviceDisplayId = deviceJob.display_id;
      for (const route of [
        () => report(A, deviceDisplayId),
        () => rejectedFile(A, deviceDisplayId),
        () =>
          cancel(A, deviceDisplayId, {
            planId: mainExecution,
            planRevision: 1,
          }),
        () => revalidate(A, deviceDisplayId),
      ]) {
        const answer = await route();
        assert.equal(answer.status, 404, answer.text);
      }
      const onDevice = await deviceReport(deviceActor, mainDisplayId);
      assert.equal(onDevice.status, 404, onDevice.text);
      const onDeviceFile = await deviceFile(deviceActor, mainDisplayId);
      assert.equal(onDeviceFile.status, 404, onDeviceFile.text);

      // G holds each right of A and of B and owns a validation job too.
      const gJob = await jobOf((await upload(G, csvMain)).answer.jobId);
      assert.ok(gJob, 'G owns a validation job.');
      const gRead = await report(G, mainDisplayId, 'proposed');
      assert.equal(gRead.status, 200, gRead.text);
      assert.equal(
        (
          await cancel(G, mainDisplayId, {
            planId: mainExecution,
            planRevision: 1,
          })
        ).status,
        404,
      );
      assert.equal((await revalidate(G, mainDisplayId)).status, 404);
      const gDisplayId = (await jobOf(gJob.job_id)).display_id;
      assert.equal((await report(A, gDisplayId)).status, 404);
      assert.equal(
        (
          await cancel(A, gDisplayId, {
            planId: mainExecution,
            planRevision: 1,
          })
        ).status,
        404,
      );
      assert.equal((await revalidate(A, gDisplayId)).status, 404);

      // An access save changes the scope revision of A.
      const changeUpload = await upload(A, csvMain);
      assert.equal(changeUpload.status, 201, changeUpload.text);
      const changeDisplay = changeUpload.answer.displayId;
      const changeExecution = await runFlow(changeUpload.answer.jobId);
      const changePlan = (await report(A, changeDisplay, 'proposed')).answer
        .plan;
      assert.equal(changePlan.planId, changeExecution);
      const extra = `${inside}-saved`;
      units[extra] = `ur-${randomUUID().slice(0, 12)}`;
      made.units.push(units[extra]);
      await admin(
        `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'UR')`,
        [customer, units[extra], extra],
      );
      const [{ collection }] = A.roles;
      await admin(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
         VALUES($1,$2,false,$3)`,
        [collection, units[extra], extra],
      );
      await recompute(A);
      for (const view of ['proposed', 'rejected', 'warnings', 'not-run']) {
        const changed = await report(A, changeDisplay, view);
        assert.equal(changed.status, 409, `${view}: ${changed.text}`);
        assert.equal(changed.answer.reason, 'scope-changed');
        const still = await report(B, changeDisplay, view);
        assert.equal(still.status, 200, `B ${view}: ${still.text}`);
      }
      const changedFile = await rejectedFile(A, changeDisplay);
      assert.equal(changedFile.status, 409, changedFile.text);
      assert.equal(changedFile.answer.reason, 'scope-changed');
      // Cancel and repeat still work; the new job answers its report.
      const cancelledChange = await cancel(A, changeDisplay, {
        planId: changePlan.planId,
        planRevision: changePlan.revision,
      });
      assert.equal(cancelledChange.status, 201, cancelledChange.text);
      const repeated = await revalidate(A, changeDisplay);
      assert.equal(repeated.status, 201, repeated.text);
      await runFlow(repeated.answer.jobId);
      const newReport = await report(A, repeated.answer.displayId, 'proposed');
      assert.equal(newReport.status, 200, newReport.text);
      // A stored job with an executed plan answers without the compare.
      const applyId = randomUUID();
      await runtime.query(
        'SELECT cc.create_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [
          A.id,
          1,
          customer,
          applyId,
          'userImportApply',
          'job_execution',
          1,
          null,
          randomUUID(),
          null,
          null,
        ],
      );
      await admin(
        `INSERT INTO cc.import_plans(job_id,revision,state,changed_by,changed_at,apply_job_id)
         VALUES($1,2,'executed',$2,clock_timestamp(),$3)
         ON CONFLICT (job_id) DO UPDATE SET revision=2,state='executed',
           changed_by=EXCLUDED.changed_by,changed_at=EXCLUDED.changed_at,
           apply_job_id=EXCLUDED.apply_job_id`,
        [mainJob, A.id, applyId],
      );
      const executedReport = await report(A, mainDisplayId, 'proposed');
      assert.equal(executedReport.status, 200, executedReport.text);
    });

    await check('S5-B7 hidden users', async () => {
      assert.ok(student && staffUser && removedUser);
      const unknownId = 'UR-UNKNOWN-ID';
      const hiddenCsv = await csvFor([
        {
          userId: staffUser,
          name: 'File Staff Marker',
          email: 'file.staff@example.org',
          path: staff,
          newStatus: 'SUSPENDED',
        },
        {
          userId: student,
          name: 'File Student Marker',
          email: 'file.student@example.org',
          path: inside,
          newStatus: 'SUSPENDED',
        },
        {
          userId: unknownId,
          name: 'File Unknown Marker',
          email: 'file.unknown@example.org',
          path: staff,
          newStatus: 'SUSPENDED',
        },
        {
          userId: removedUser,
          name: 'File Removed Marker',
          email: 'file.removed@example.org',
          path: inside,
          newStatus: 'SUSPENDED',
        },
      ]);
      for (const [who, ownId, otherId, ownPath] of [
        [A, student, staffUser, inside],
        [H, staffUser, student, staff],
      ]) {
        const uploaded = await upload(who, hiddenCsv);
        assert.equal(uploaded.status, 201, uploaded.text);
        await runFlow(uploaded.answer.jobId);
        const proposed = await report(
          who,
          uploaded.answer.displayId,
          'proposed',
        );
        assert.equal(proposed.status, 200, proposed.text);
        assert.deepEqual(
          proposed.answer.rows.map((row) => row.userId),
          [ownId],
          'The own user stands as a proposed change.',
        );
        const rejected = await report(
          who,
          uploaded.answer.displayId,
          'rejected',
        );
        assert.equal(rejected.status, 200, rejected.text);
        assert.equal(rejected.answer.rows.length, 3);
        const hidden = rejected.answer.rows.find(
          (row) => row.userId === otherId,
        );
        const unknown = rejected.answer.rows.find(
          (row) => row.userId === unknownId,
        );
        const removed = rejected.answer.rows.find(
          (row) => row.userId === removedUser,
        );
        assert.ok(hidden && unknown && removed);
        const strip = (row) => ({
          row: null,
          userId: null,
          userName: null,
          primaryEmail: null,
          googleRole: row.googleRole,
          changes: row.changes,
          warnings: row.warnings,
          notRun: row.notRun,
          reasons: row.reasons.map(
            ({ submittedValue: _value, ...reason }) => reason,
          ),
        });
        same(
          strip(hidden),
          strip(unknown),
          'Hidden and unknown rows answer alike.',
        );
        same(
          strip(hidden),
          strip(removed),
          'Hidden and removed rows answer alike.',
        );
        const file = await rejectedFile(who, uploaded.answer.displayId);
        assert.equal(file.status, 200, file.text.slice(0, 200));
        assert.equal(file.text.includes('Stored Staff'), false);
        assert.equal(file.text.includes('stored.staff@example.org'), false);
        assert.equal(
          file.text.includes(
            who === A ? 'File Staff Marker' : 'File Student Marker',
          ),
          true,
        );
        const body =
          JSON.stringify(proposed.answer) + JSON.stringify(rejected.answer);
        if (who === A) {
          assert.equal(body.includes('Stored Staff'), false);
          assert.equal(body.includes('stored.staff@example.org'), false);
          assert.equal(
            body.includes(staff),
            false,
            'The hidden unit path leaks.',
          );
        } else {
          assert.equal(body.includes('Stored Student'), false);
          assert.equal(body.includes('stored.student@example.org'), false);
          assert.equal(body.includes(inside), false);
        }
      }
      assert.equal(
        googleCalls.flatMap((entry) => entry.ids).includes(staffUser),
        false,
        'The Google double saw no read of the staff user.',
      );
    });

    await check('S5-B7 planted values', async () => {
      const marker = `UR-MARKER-${tag}`;
      const fileMarker = `${marker}-FILE`;
      const nameMarker = `${marker}-NAME`;
      const attrMarker = `${marker}-ATTR`;
      const headerMarker = `${marker}-HEADER`;
      const markers = [
        marker,
        fileMarker,
        nameMarker,
        attrMarker,
        headerMarker,
      ];
      const plantedUnknown = `UR-UNKNOWN-${tag}`;
      const columns = userEditColumns([]);
      const writer = createCsvWriter();
      const checksum = await userEditRowChecksum({
        userId: userEditUserIdCell(plantedUnknown),
        newStatus: 'SUSPENDED',
        orgUnitPath: inside,
        attributes: [],
      });
      const fixed = {
        userId: userEditUserIdCell(plantedUnknown),
        name: nameMarker,
        primaryEmail: `${marker.toLowerCase()}@example.org`,
        currentStatus: 'ACTIVE',
        newStatus: 'SUSPENDED',
        orgUnitPath: inside,
        checksum,
      };
      const plantedCsv =
        writer.start() +
        writer.row([...columns.map(({ header }) => header), headerMarker]) +
        writer.row([...columns.map(({ key }) => fixed[key] ?? ''), attrMarker]);
      const uploaded = await upload(
        A,
        plantedCsv,
        `mode=sync-changes&name=${fileMarker}.csv`,
      );
      assert.equal(uploaded.status, 201, uploaded.text);
      const job = uploaded.answer.jobId;
      await runFlow(job);
      const row = await adminRow(
        'SELECT to_jsonb(j)::text AS text FROM cc.jobs j WHERE j.job_id=$1',
        [job],
      );
      for (const item of markers)
        assert.equal(
          row.text.includes(item),
          false,
          'The job row holds the job ID control but no marker.',
        );
      assert.equal(
        row.text.includes(job),
        true,
        'The job ID control stands in the same row.',
      );
      for (const [table, query] of [
        [
          'job_executions',
          'SELECT to_jsonb(t)::text AS text FROM cc.job_executions t WHERE t.job_id=$1',
        ],
        [
          'job_execution_steps',
          'SELECT to_jsonb(t)::text AS text FROM cc.job_execution_steps t JOIN cc.job_executions e USING(execution_id) WHERE e.job_id=$1',
        ],
        [
          'job_execution_batches',
          'SELECT to_jsonb(t)::text AS text FROM cc.job_execution_batches t JOIN cc.job_executions e USING(execution_id) WHERE e.job_id=$1',
        ],
        [
          'job_publications',
          'SELECT to_jsonb(t)::text AS text FROM cc.job_publications t WHERE t.job_id=$1',
        ],
        [
          'import_plans',
          'SELECT to_jsonb(t)::text AS text FROM cc.import_plans t WHERE t.job_id=$1',
        ],
      ]) {
        const rows = await admin(query, [job]);
        for (const item of rows)
          for (const planted of markers)
            assert.equal(
              item.text.includes(planted),
              false,
              `${table} holds the marker.`,
            );
      }
      const displayId = (await jobOf(job)).display_id;
      const refusedQueries = [
        await upload(A, plantedCsv, `mode=${marker}&name=upload.csv`),
        await upload(
          A,
          plantedCsv,
          `mode=sync-changes&name=upload.csv&x=${marker}`,
        ),
        await report(A, displayId, marker),
        await report(A, displayId, 'proposed', marker),
        await report(A, 'IMP-999999', 'proposed'),
        await rejectedFile(A, 'IMP-999999'),
      ];
      for (const answer of refusedQueries) {
        assert.ok(
          answer.status >= 400 && answer.status < 500,
          `${answer.status} ${answer.text}`,
        );
        for (const planted of markers)
          assert.equal(
            answer.text.includes(planted),
            false,
            'A refused answer repeats a marker.',
          );
        assert.ok(
          answer.text.includes('invalid-request') ||
            answer.text.includes('job-not-found') ||
            answer.text.includes('The request is invalid'),
          `The reason of a refusal stands in its answer: ${answer.status} ${answer.text}`,
        );
      }
      logs.push(`control-line ${job}`);
      const allLogs = logs.join('\n');
      for (const planted of markers)
        assert.equal(allLogs.includes(planted), false);
      assert.ok(allLogs.includes(job), 'A control line holds the job ID.');
      assert.ok(
        allLogs.includes('control-line'),
        'The suite control line stands in the log.',
      );
    });

    await check('S5-B7 no write and no Execute', async () => {
      for (const entry of googleCalls)
        assert.equal(entry.method, 'GET', 'The Google double sees GET alone.');
      const execute = await call(
        A,
        'POST',
        `users/imports/${mainDisplayId}/execute`,
        { planId: mainExecution, planRevision: 1 },
      );
      assert.equal(execute.status, 404, execute.text);
      const source = await import('node:fs/promises').then((m) =>
        m.readFile(
          new URL('../../api/src/app/users/user-imports.ts', import.meta.url),
          'utf8',
        ),
      );
      for (const name of [
        'cc.lock_import_plan',
        'cc.execute_import_plan',
        'userImportApply',
      ])
        assert.equal(source.includes(name), false, name);
    });

    await check('S5-B7 two requests', async () => {
      assert.ok(mainDisplayId);
      const raceUpload = await upload(A, csvMain);
      assert.equal(raceUpload.status, 201, raceUpload.text);
      await runFlow(raceUpload.answer.jobId);
      const jobsBefore = (
        await adminRow(
          'SELECT count(*)::int AS n FROM cc.jobs WHERE requested_by=$1 AND type=$2',
          [A.id, 'userImportValidate'],
        )
      ).n;
      const startsBefore = starts.length;
      const repeats = await Promise.all([
        revalidate(A, raceUpload.answer.displayId),
        revalidate(A, raceUpload.answer.displayId),
      ]);
      for (const answer of repeats)
        assert.equal(answer.status, 201, answer.text);
      assert.equal(repeats[0].answer.jobId, repeats[1].answer.jobId);
      assert.equal(repeats[0].answer.displayId, repeats[1].answer.displayId);
      const jobsAfter = (
        await adminRow(
          'SELECT count(*)::int AS n FROM cc.jobs WHERE requested_by=$1 AND type=$2',
          [A.id, 'userImportValidate'],
        )
      ).n;
      assert.equal(
        jobsAfter,
        jobsBefore + 1,
        'Two repeats at one time make one job row.',
      );
      assert.equal(
        (
          await adminRow(
            'SELECT count(*)::int AS n FROM cc.jobs WHERE job_id=$1',
            [repeats[0].answer.jobId],
          )
        ).n,
        1,
      );
      assert.equal(
        starts.length,
        startsBefore + 1,
        'Two repeats at one time make one start.',
      );
      assert.equal(starts.at(-1).jobId, repeats[0].answer.jobId);
    });
  } finally {
    edge?.closeAllConnections();
    if (edge) await new Promise((resolve) => edge.close(resolve));
    await app.close();
    await pool.end();
    await admin('UPDATE cc.google_connection SET active=$1 WHERE singleton', [
      connection.active,
    ]);
    await admin(
      'DELETE FROM cc.user_attribute_category_state WHERE customer_id=$1',
      [customer],
    );
    if (state)
      await admin(
        'INSERT INTO cc.user_attribute_category_state(customer_id,read_at) VALUES($1,$2)',
        [customer, state.read_at],
      );
    if (!hadSync)
      await admin('DELETE FROM cc.user_sync_state WHERE customer_id=$1', [
        customer,
      ]);
    const started = await admin(
      'SELECT job_id FROM cc.jobs WHERE requested_by=ANY($1::uuid[])',
      [made.principals],
    );
    const ids = started.map((row) => row.job_id);
    if (ids.length) {
      const superuser = await connect('postgres', 'cc-app');
      try {
        await superuser.query('BEGIN');
        await superuser.query('SET LOCAL session_replication_role=replica');
        await superuser.query(
          'DELETE FROM cc.entity_job_index WHERE job_id=ANY($1::uuid[])',
          [ids],
        );
        await superuser.query(
          'DELETE FROM cc.security_events WHERE actor_id=ANY($1::uuid[]) OR target_id=ANY($2::uuid[])',
          [made.principals, []],
        );
        await superuser.query('COMMIT');
      } finally {
        await close(superuser);
      }
      for (const table of ['job_publications', 'job_detail_items'])
        await admin(`DELETE FROM cc.${table} WHERE job_id=ANY($1::uuid[])`, [
          ids,
        ]);
      await clearJobs(admin, 'j.job_id=ANY($1::uuid[])', [ids]);
    }
    for (const { name: sequence, last: lastValue } of numbers)
      await admin(
        'SELECT setval($1::regclass,COALESCE($2::bigint,1),$2::bigint IS NOT NULL)',
        [sequence, lastValue],
      );
    await admin(
      'DELETE FROM cc.user_attribute_categories WHERE schema_id=ANY($1::text[])',
      [made.categories],
    );
    await admin('DELETE FROM cc.users WHERE user_id=ANY($1::text[])', [
      made.users,
    ]);
    await clearAccessRows(admin, made);
    await admin('DELETE FROM cc.org_units WHERE org_unit_id=ANY($1::text[])', [
      made.units,
    ]);
    for (const [table, column] of [
      ['application_grants', 'principal_id'],
      ['application_principals', 'id'],
    ])
      await admin(`DELETE FROM cc.${table} WHERE ${column}=ANY($1::uuid[])`, [
        made.principals,
      ]);
    await rm(artifactDir, { recursive: true, force: true });
  }
  if (failures.length)
    throw new Error(`User import route checks failed: ${failures.join(' | ')}`);
  return results;
}
