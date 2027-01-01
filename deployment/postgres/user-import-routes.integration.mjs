import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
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
  userEditGuardCell,
  userEditRowChecksum,
  userEditUserIdCell,
  userImportJobOptionsSchema,
} from '@campus/application-contracts';
import {
  createJobFileStore,
  importNotRunPath,
  importUsersPath,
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
    { UserImportExecute },
    { UsersService },
    { JOB_WORKFLOWS },
    { OrchestrationStartError },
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
    import(`${api}/users/user-import-execute.ts`),
    import(`${api}/users/users.service.ts`),
    import(`${api}/jobs/job-workflows.ts`),
    import(`${api}/orchestration/orchestration-start-error.ts`),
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
  const executeService = new UserImportExecute(database, jobStart, files, {
    clock: () => Date.now(),
  });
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
    [
      [UsersService, UserImports, UserImportExecute, AuthService],
      UserImportsController,
    ],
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
      { provide: UserImportExecute, useValue: executeService },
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
  let origin = '';
  await app.listen(0, '127.0.0.1');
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
    const requestId = response.headers.get('x-correlation-id') ?? null;
    const headers = Object.fromEntries(response.headers);
    delete headers['x-correlation-id'];
    delete headers['date'];
    const type = headers['content-type'] ?? '';
    const answer =
      type.includes('application/json') && text ? JSON.parse(text) : text;
    return { status: response.status, text, headers, answer, requestId };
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
  const execute = (caller, displayId, body) =>
    call(caller, 'POST', `users/imports/${displayId}/execute`, body);
  const deviceExecuteCall = (caller, displayId, body) =>
    call(caller, 'POST', `devices/imports/${displayId}/execute`, body);
  const deviceReport = (caller, displayId) =>
    call(caller, 'GET', `devices/imports/${displayId}/report`);
  const deviceFile = (caller, displayId) =>
    call(caller, 'GET', `devices/imports/${displayId}/rejected`);
  const deviceCancel = (caller, displayId, body) =>
    call(caller, 'POST', `devices/imports/${displayId}/cancel`, body);
  const deviceRevalidate = (caller, displayId, body = {}) =>
    call(caller, 'POST', `devices/imports/${displayId}/revalidate`, body);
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
  const reader = new Proxy(
    {
      async userStates(_credential, ids) {
        return { values: new Map(), missing: [...ids], failed: new Map() };
      },
    },
    {
      get(target, property, receiver) {
        if (property === 'userStates') {
          return async (...args) => {
            googleCalls.push({
              method: 'GET',
              operation: String(property),
              ids: [...args[1]],
            });
            return await target.userStates(...args);
          };
        }
        if (
          typeof property === 'string' &&
          property !== 'then' &&
          property !== 'constructor' &&
          property !== 'toString'
        ) {
          return () => {
            googleCalls.push({
              method: 'WRITE',
              operation: property,
              ids: [],
            });
            throw new Error(`Unexpected Google call ${property}`);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    },
  );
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
  const statsOf = async (who) => ({
    jobs: (
      await adminRow(
        'SELECT count(*)::int AS n FROM cc.jobs WHERE requested_by=$1',
        [who.id],
      )
    ).n,
    live: (
      await adminRow(
        'SELECT count(*)::int AS n FROM cc.jobs WHERE requested_by=$1 AND deleted_at IS NULL',
        [who.id],
      )
    ).n,
    publications: (
      await adminRow(
        `SELECT count(*)::int AS n FROM cc.job_publications p
         JOIN cc.jobs j USING(job_id) WHERE j.requested_by=$1`,
        [who.id],
      )
    ).n,
  });
  const filesUnder = async () =>
    (await readdir(artifactDir, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath ?? artifactDir, entry.name))
      .sort();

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
          const before = await statsOf(who);
          const filesBefore = await filesUnder();
          const startsBefore = starts.length;
          const refused = await upload(who, csvMain);
          assert.equal(refused.status, 403, name);
          same(before, await statsOf(who), `${name}: no job or publication.`);
          same(filesBefore, await filesUnder(), `${name}: no file.`);
          assert.equal(starts.length, startsBefore, name);
          const cancelRefused = await cancel(who, mainDisplayId, {
            planId: mainExecution,
            planRevision: 1,
          });
          assert.equal(cancelRefused.status, 403, `${name} cancel`);
          const repeatRefused = await revalidate(who, mainDisplayId);
          assert.equal(repeatRefused.status, 403, `${name} repeat`);
          same(
            before,
            await statsOf(who),
            `${name}: cancel and repeat write nothing.`,
          );
          same(filesBefore, await filesUnder(), `${name}: cancel no file.`);
          assert.equal(starts.length, startsBefore, `${name} later`);
        }
        // A missing connection refuses before any job row, file, or start.
        {
          const before = await statsOf(A);
          const filesBefore = await filesUnder();
          const startsBefore = starts.length;
          const savedSync = usersService.sync;
          let refused;
          try {
            usersService.sync = async () => null;
            refused = await upload(A, csvMain);
          } finally {
            usersService.sync = savedSync;
          }
          assert.equal(refused.status, 409, refused.text);
          assert.equal(refused.answer.reason, 'connection-required');
          same(
            before,
            await statsOf(A),
            'No connection: no job or publication.',
          );
          same(filesBefore, await filesUnder(), 'No connection: no file.');
          assert.equal(starts.length, startsBefore, 'No connection: no start.');
        }
        // Bad query and a wrong body type leave no job row, publication, file, or start.
        for (const [name, query, body] of [
          ['query', 'mode=secret-marker&name=upload.csv', csvMain],
          ['body', 'mode=sync-changes&name=upload.csv', {}],
        ]) {
          const before = await statsOf(A);
          const filesBefore = await filesUnder();
          const startsBefore = starts.length;
          const refused = await upload(A, body, query);
          assert.equal(
            refused.status,
            name === 'query' ? 400 : 403,
            refused.text,
          );
          if (name === 'query')
            assert.equal(refused.text.includes('secret-marker'), false);
          same(before, await statsOf(A), `${name}: no job or publication.`);
          same(filesBefore, await filesUnder(), `${name}: no file.`);
          assert.equal(starts.length, startsBefore, `${name}: no start.`);
        }
        // Each permission taken away alone between the checks and cc.create_job.
        for (const action of [
          'users:read',
          'users:write',
          'users:bulk-actions',
        ]) {
          const who = await person({
            roles: [
              {
                actions: ['users:read', 'users:write', 'users:bulk-actions'],
                paths: [inside],
              },
            ],
          });
          const before = await statsOf(who);
          const filesBefore = await filesUnder();
          const startsBefore = starts.length;
          const savedCreate = jobStart.create;
          let removed = false;
          jobStart.create = async function (...args) {
            if (!removed) {
              removed = true;
              await admin(
                'DELETE FROM cc.access_role_actions WHERE role_id=$1 AND action=$2',
                [who.roles[0].role, action],
              );
              await recompute(who);
              // `users:bulk-actions` includes `users:read`, so the scope path restores read.
              // Clear the path of the named action alone to remove that one coverage.
              await admin(
                'DELETE FROM cc.access_scope_paths WHERE principal_id=$1 AND action=$2',
                [who.id, action],
              );
            }
            return await savedCreate.apply(jobStart, args);
          };
          let refused;
          try {
            refused = await upload(who, csvMain);
          } finally {
            jobStart.create = savedCreate;
          }
          assert.equal(refused.status, 403, `${action}: ${refused.text}`);
          assert.equal(refused.answer.reason, 'permission-changed');
          same(before, await statsOf(who), `${action}: no job or publication.`);
          same(filesBefore, await filesUnder(), `${action}: no file.`);
          assert.equal(starts.length, startsBefore, `${action}: no start.`);
        }
        // A store fault removes the row and leaves no file or start.
        {
          const before = await statsOf(A);
          const startsBefore = starts.length;
          const savedWrite = files.write;
          let faulted = false;
          files.write = async function (...args) {
            if (!faulted) {
              faulted = true;
              throw new Error('store fault');
            }
            return await savedWrite.apply(files, args);
          };
          let refused;
          try {
            refused = await upload(A, csvMain);
          } finally {
            files.write = savedWrite;
          }
          assert.equal(refused.status, 503, refused.text);
          assert.equal(refused.answer.reason, 'storage-unavailable');
          const after = await statsOf(A);
          assert.equal(after.jobs, before.jobs + 1, 'One row was created.');
          assert.equal(after.live, before.live, 'The row was removed.');
          assert.equal(
            after.publications,
            before.publications,
            'No publication stays.',
          );
          assert.equal(starts.length, startsBefore, 'No start runs.');
          const abandoned = await adminRow(
            `SELECT job_id,deleted_at FROM cc.jobs WHERE requested_by=$1
             ORDER BY created_at DESC LIMIT 1`,
            [A.id],
          );
          assert.ok(abandoned?.deleted_at, 'The store fault row is removed.');
          assert.equal(
            await jobStore.exists(uploadPath(abandoned.job_id)),
            false,
            'No upload.csv stays.',
          );
          assert.equal(
            await jobStore.exists(jobConfigPath(abandoned.job_id)),
            false,
            'No jobConfig.json stays.',
          );
          assert.equal(
            (await filesUnder()).some((name) =>
              name.includes(abandoned.job_id),
            ),
            false,
            'The refused folder holds no file.',
          );
        }
        // A definite start refusal removes the row and starts nothing. The stored upload and
        // config stay, as scope 8 and the exclusions say (not the AC1 wording; flagged in hand-off).
        {
          const before = await statsOf(A);
          const startsBefore = starts.length;
          const savedStart = orchestration.startJobExecution;
          orchestration.startJobExecution = async () => {
            throw new OrchestrationStartError(true);
          };
          let refused;
          try {
            refused = await upload(A, csvMain);
          } finally {
            orchestration.startJobExecution = savedStart;
          }
          assert.equal(refused.status, 503, refused.text);
          assert.equal(refused.answer.reason, 'orchestration-unavailable');
          const after = await statsOf(A);
          assert.equal(after.jobs, before.jobs + 1, 'One row was created.');
          assert.equal(
            after.live,
            before.live,
            'The definite refusal removes it.',
          );
          assert.equal(
            after.publications,
            before.publications,
            'No publication stays.',
          );
          assert.equal(starts.length, startsBefore, 'No start runs.');
          const definite = await adminRow(
            `SELECT job_id,deleted_at FROM cc.jobs WHERE requested_by=$1
             ORDER BY created_at DESC LIMIT 1`,
            [A.id],
          );
          assert.ok(definite?.deleted_at, 'The definite fault row is removed.');
          assert.equal(
            await jobStore.exists(uploadPath(definite.job_id)),
            true,
            'The stored upload stays under scope 8.',
          );
          assert.equal(
            await jobStore.exists(jobConfigPath(definite.job_id)),
            true,
            'The published config stays under scope 8.',
          );
        }
        // An uncertain start fault keeps the live row, upload, and config, and starts nothing.
        {
          const before = await statsOf(A);
          const startsBefore = starts.length;
          const savedStart = orchestration.startJobExecution;
          orchestration.startJobExecution = async () => {
            throw new OrchestrationStartError(false);
          };
          let refused;
          try {
            refused = await upload(A, csvMain);
          } finally {
            orchestration.startJobExecution = savedStart;
          }
          assert.equal(refused.status, 503, refused.text);
          assert.equal(refused.answer.reason, 'orchestration-unavailable');
          const after = await statsOf(A);
          assert.equal(after.jobs, before.jobs + 1, 'One row was created.');
          assert.equal(
            after.live,
            before.live + 1,
            'The uncertain row stays live.',
          );
          assert.equal(
            after.publications,
            before.publications + 1,
            'The live row keeps its publication.',
          );
          assert.equal(starts.length, startsBefore, 'No start runs.');
          const uncertain = await adminRow(
            `SELECT job_id,deleted_at FROM cc.jobs WHERE requested_by=$1
             ORDER BY created_at DESC LIMIT 1`,
            [A.id],
          );
          assert.equal(uncertain?.deleted_at, null, 'The uncertain row stays.');
          assert.equal(
            await jobStore.exists(uploadPath(uncertain.job_id)),
            true,
            'The uncertain upload stays.',
          );
          assert.equal(
            await jobStore.exists(jobConfigPath(uncertain.job_id)),
            true,
            'The uncertain config stays.',
          );
        }
        // A body that stops halfway abandons its row and leaves no upload or config.
        {
          const before = await statsOf(A);
          const startsBefore = starts.length;
          let outgoing;
          await new Promise((resolve) => {
            outgoing = http.request(
              `${origin}/api/users/imports?mode=sync-changes&name=cut.csv`,
              {
                method: 'POST',
                agent: false,
                headers: {
                  ...A.headers,
                  origin,
                  'content-type': 'text/csv',
                  'transfer-encoding': 'chunked',
                },
              },
            );
            outgoing.on('error', () => undefined);
            outgoing.write('User ID,Name\r\nid:cut');
            resolve();
          });
          // Let the route create and accept the row, then stop the body.
          for (let turn = 0; turn < 400; turn += 1) {
            if ((await statsOf(A)).live > before.live) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          outgoing.destroy();
          for (let turn = 0; turn < 400; turn += 1) {
            const row = await adminRow(
              `SELECT job_id,deleted_at FROM cc.jobs WHERE requested_by=$1
               ORDER BY created_at DESC LIMIT 1`,
              [A.id],
            );
            if (row && row.deleted_at) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          const after = await statsOf(A);
          assert.equal(
            after.jobs,
            before.jobs + 1,
            'The cut body made one row.',
          );
          assert.equal(after.live, before.live, 'The cut body row is removed.');
          assert.equal(
            after.publications,
            before.publications,
            'The cut body leaves no publication.',
          );
          assert.equal(
            starts.length,
            startsBefore,
            'The cut body starts nothing.',
          );
          const cut = await adminRow(
            `SELECT job_id,deleted_at FROM cc.jobs WHERE requested_by=$1
             ORDER BY created_at DESC LIMIT 1`,
            [A.id],
          );
          assert.ok(cut?.deleted_at, 'The cut body row is abandoned.');
          assert.equal(
            await jobStore.exists(uploadPath(cut.job_id)),
            false,
            'The cut body leaves no upload.csv.',
          );
          assert.equal(
            await jobStore.exists(jobConfigPath(cut.job_id)),
            false,
            'The cut body leaves no config.',
          );
        }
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
      const auditMissingFile = await rejectedFile(D, unknown);
      assert.equal(auditFile.status, 403);
      assert.equal(
        auditMissingFile.status,
        403,
        'Audit alone answers 403 on the file for an unknown ID.',
      );
      assert.equal(auditFile.text, auditMissingFile.text);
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
      const onDeviceCancel = await deviceCancel(deviceActor, mainDisplayId, {
        planId: mainExecution,
        planRevision: 1,
      });
      assert.equal(onDeviceCancel.status, 404, onDeviceCancel.text);
      const onDeviceRevalidate = await deviceRevalidate(
        deviceActor,
        mainDisplayId,
      );
      assert.equal(onDeviceRevalidate.status, 404, onDeviceRevalidate.text);

      // G holds each right of A and of B and owns a validation job too.
      const gUpload = await upload(G, csvMain);
      assert.equal(gUpload.status, 201, gUpload.text);
      const gJob = await jobOf(gUpload.answer.jobId);
      assert.ok(gJob, 'G owns a validation job.');
      await runFlow(gJob.job_id);
      const gDisplayId = gJob.display_id;
      const gRead = await report(G, gDisplayId, 'proposed');
      assert.equal(gRead.status, 200, gRead.text);
      const gFile = await rejectedFile(G, gDisplayId);
      assert.equal(gFile.status, 200, gFile.text);
      const gOwns = await report(G, mainDisplayId, 'proposed');
      assert.equal(gOwns.status, 200, gOwns.text);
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
      assert.equal((await report(A, gDisplayId)).status, 404);
      assert.equal((await rejectedFile(A, gDisplayId)).status, 404);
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
      const stillFile = await rejectedFile(B, changeDisplay);
      assert.equal(stillFile.status, 200, `B file: ${stillFile.text}`);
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
      const executedFile = await rejectedFile(A, mainDisplayId);
      assert.equal(executedFile.status, 200, executedFile.text);
      const executedFileB = await rejectedFile(B, mainDisplayId);
      assert.equal(executedFileB.status, 200, executedFileB.text);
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
      const uploadRecords = recordsOf(hiddenCsv);
      const fixedColumns = userEditColumns([]);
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
        same(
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
        const fileRecords = recordsOf(file.text);
        assert.equal(
          fileRecords.length,
          4,
          'The header and three rejected rows.',
        );
        same(
          fileRecords[0],
          [...fixedColumns.map(({ header }) => header), 'Row', 'Reason'],
          'The rejected file header holds the fixed columns and Row and Reason.',
        );
        const csvByRow = new Map();
        for (const record of fileRecords.slice(1)) {
          const rowCell = record.at(-2);
          const rowText = String(rowCell).replace(/^\t/, '');
          csvByRow.set(Number(rowText), record);
        }
        assert.equal(csvByRow.size, 3, 'Each rejected row stands once.');
        for (const row of rejected.answer.rows) {
          const record = csvByRow.get(row.row);
          assert.ok(record, `The file holds rejected row ${row.row}.`);
          const submitted = uploadRecords[row.row - 1];
          same(
            record.slice(0, -2),
            fixedColumns.map((column, index) =>
              userEditGuardCell(submitted[index], column.kind),
            ),
            `Row ${row.row}: the file cells match the upload.`,
          );
          assert.equal(
            record.at(-2),
            userEditGuardCell(String(row.row)),
            `Row ${row.row}: the Row cell takes the guard.`,
          );
          assert.equal(
            record.at(-1),
            userEditGuardCell(row.reasons.map(({ text }) => text).join(' ')),
            `Row ${row.row}: the Reason cell carries the reasons.`,
          );
        }
        const hiddenRecord = csvByRow.get(hidden.row);
        const unknownRecord = csvByRow.get(unknown.row);
        const removedRecord = csvByRow.get(removed.row);
        assert.equal(
          hiddenRecord.at(-1),
          unknownRecord.at(-1),
          'The hidden and unknown rows carry the same reason.',
        );
        assert.equal(
          unknownRecord.at(-1),
          removedRecord.at(-1),
          'The unknown and removed rows carry the same reason.',
        );
        assert.notEqual(
          hiddenRecord.at(-2),
          unknownRecord.at(-2),
          'The hidden and unknown rows differ in the row number cell.',
        );
        const storedText = who === A ? 'Stored Staff' : 'Stored Student';
        const storedEmail =
          who === A ? 'stored.staff@example.org' : 'stored.student@example.org';
        assert.equal(file.text.includes(storedText), false);
        assert.equal(file.text.includes(storedEmail), false);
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
      const views = ['proposed', 'rejected', 'warnings', 'not-run'];
      const markedQuery = `mode=sync-changes&name=${fileMarker}.csv`;
      const expectedRefusals = [
        'upload:permission:read-missing',
        'upload:permission:write-missing',
        'upload:permission:bulk-missing',
        'cancel:permission:read-missing',
        'cancel:permission:write-missing',
        'cancel:permission:bulk-missing',
        'revalidate:permission:read-missing',
        'revalidate:permission:write-missing',
        'revalidate:permission:bulk-missing',
        'upload:connection-missing',
        'upload:categories-fault',
        'upload:query-mode-marker',
        'upload:query-unknown-key',
        'upload:query-name-too-long',
        'upload:body-type',
        'upload:permission-removed:users:read',
        'upload:permission-removed:users:write',
        'upload:permission-removed:users:bulk-actions',
        'upload:store-fault',
        'upload:start-definite',
        'upload:start-uncertain',
        'cancel:plan-conflict',
        'report:query-view-marker',
        'report:query-page-marker',
        'report:unknown-id',
        'file:unknown-id',
        'revalidate:validation-running',
        'revalidate:source-expired-missing-upload',
        'revalidate:source-expired-removed-later',
        ...views.flatMap((view) => [
          `report:${view}:C:known`,
          `report:${view}:C:unknown`,
          `report:${view}:F:known`,
          `report:${view}:F:unknown`,
          `report:${view}:D:known`,
          `report:${view}:D:unknown`,
        ]),
        'file:C:known',
        'file:C:unknown',
        'file:F:known',
        'file:F:unknown',
        'file:D:known',
        'file:D:unknown',
        'user-route:device-id:report',
        'user-route:device-id:file',
        'user-route:device-id:cancel',
        'user-route:device-id:revalidate',
        'device-route:user-id:report',
        'device-route:user-id:file',
        'device-route:user-id:cancel',
        'device-route:user-id:revalidate',
        'ownership:G-cancel:A-job',
        'ownership:G-revalidate:A-job',
        'ownership:A-report:G-job',
        'ownership:A-file:G-job',
        'ownership:A-cancel:G-job',
        'ownership:A-revalidate:G-job',
        ...views.map((view) => `report:${view}:A:scope-changed`),
        'file:A:scope-changed',
      ];
      const refusals = new Map();
      const expectRefusal = async (name, expected, promise) => {
        assert.equal(
          refusals.has(name),
          false,
          `The refusal case ${name} runs once.`,
        );
        const answer = await promise;
        assert.equal(
          answer.status,
          expected.status,
          `${name}: expected ${expected.status} in ${answer.status} ${answer.text}`,
        );
        assert.ok(
          answer.status >= 400 && answer.status < 600,
          `${name}: a refusal answers 4xx or 5xx.`,
        );
        if (expected.reason !== undefined)
          assert.equal(
            answer.answer?.reason,
            expected.reason,
            `${name}: expected reason ${expected.reason} in ${answer.text}`,
          );
        if (expected.code !== undefined)
          assert.equal(
            answer.answer?.code,
            expected.code,
            `${name}: expected code ${expected.code} in ${answer.text}`,
          );
        if (expected.message !== undefined)
          assert.equal(
            answer.answer?.message,
            expected.message,
            `${name}: expected message ${expected.message} in ${answer.text}`,
          );
        assert.ok(answer.text.length > 0, `${name}: a refusal has a body.`);
        for (const planted of markers)
          assert.equal(
            answer.text.includes(planted),
            false,
            `${name}: the answer repeats a marker.`,
          );
        refusals.set(name, answer);
        return answer;
      };
      const plantedUnknown = `UR-UNKNOWN-${tag}`;
      const schemaId = `ur-planted-${tag}`;
      const schemaName = `URPlanted${tag}`;
      const plantedCategory = {
        schemaId,
        schemaName,
        displayName: 'UR Planted',
        etag: `"ur-${tag}"`,
        fields: [
          {
            fieldId: `fld-ur-${tag}`,
            fieldName: 'Room',
            displayName: 'Room',
            fieldType: 'STRING',
            multiValued: false,
            indexed: true,
            readAccessType: 'ADMINS_AND_SELF',
            numericIndexingSpec: null,
            holders: 0,
          },
        ],
        holders: 0,
        readAt: null,
      };
      made.categories.push(schemaId);
      await admin(
        `INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,
          etag,fields,read_at)
         VALUES($1,$2,$3,$4,$5,$6::jsonb,
           (SELECT read_at FROM cc.user_attribute_category_state WHERE customer_id=$1))`,
        [
          customer,
          schemaId,
          schemaName,
          plantedCategory.displayName,
          plantedCategory.etag,
          JSON.stringify(plantedCategory.fields),
        ],
      );
      const logStart = logs.length;
      const savedWrite = files.write;
      const savedSync = usersService.sync;
      const savedCategories = usersService.attributeCategories;
      const savedCreate = jobStart.create;
      const savedStart = orchestration.startJobExecution;
      try {
        const columns = userEditColumns([plantedCategory]);
        const attributeColumn = columns.find(
          (column) => column.attribute !== null,
        );
        assert.ok(attributeColumn, 'A recognized attribute column stands.');
        const attrKey = attributeColumn.key;
        const ownChecksum = await userEditRowChecksum({
          userId: userEditUserIdCell(student),
          newStatus: 'ACTIVE',
          orgUnitPath: inside,
          attributes: [[attrKey, attrMarker]],
        });
        const ownFixed = {
          userId: userEditUserIdCell(student),
          name: 'File Student Planted',
          primaryEmail: 'file.student.planted@example.org',
          currentStatus: 'ACTIVE',
          newStatus: 'SUSPENDED',
          orgUnitPath: inside,
          [attrKey]: attrMarker,
          checksum: ownChecksum,
        };
        const unknownChecksum = await userEditRowChecksum({
          userId: userEditUserIdCell(plantedUnknown),
          newStatus: 'ACTIVE',
          orgUnitPath: inside,
          attributes: [[attrKey, attrMarker]],
        });
        const unknownFixed = {
          userId: userEditUserIdCell(plantedUnknown),
          name: nameMarker,
          primaryEmail: `${marker.toLowerCase()}@example.org`,
          currentStatus: 'ACTIVE',
          newStatus: 'SUSPENDED',
          orgUnitPath: inside,
          [attrKey]: attrMarker,
          checksum: unknownChecksum,
        };
        const writer = createCsvWriter();
        const plantedCsv =
          writer.start() +
          writer.row([...columns.map(({ header }) => header), headerMarker]) +
          writer.row([
            ...columns.map(({ key }) => ownFixed[key] ?? ''),
            'unknown-cell',
          ]) +
          writer.row([
            ...columns.map(({ key }) => unknownFixed[key] ?? ''),
            'unknown-cell',
          ]);
        const uploaded = await upload(
          A,
          plantedCsv,
          `mode=sync-changes&name=${fileMarker}.csv`,
        );
        assert.equal(uploaded.status, 201, uploaded.text);
        const job = uploaded.answer.jobId;
        const displayId = uploaded.answer.displayId;
        const executionId = await runFlow(job);
        for (const view of ['proposed', 'rejected', 'warnings', 'not-run']) {
          const viewed = await report(A, displayId, view);
          assert.equal(viewed.status, 200, `${view}: ${viewed.text}`);
        }
        const proposed = await report(A, displayId, 'proposed');
        assert.equal(proposed.status, 200, proposed.text);
        assert.ok(proposed.answer.plan, 'The workflow holds a real plan.');
        const file = await rejectedFile(A, displayId);
        assert.equal(file.status, 200, file.text.slice(0, 200));
        assert.ok(recordsOf(file.text).length >= 1);
        const cancelled = await cancel(A, displayId, {
          planId: proposed.answer.plan.planId,
          planRevision: proposed.answer.plan.revision,
        });
        assert.equal(cancelled.status, 201, cancelled.text);
        assert.equal(cancelled.answer.plan.state, 'cancelled');
        const repeated = await revalidate(A, displayId);
        assert.equal(repeated.status, 201, repeated.text);
        assert.equal(repeated.answer.status, 'accepted');
        assert.ok(repeated.answer.jobId);
        // A store fault on the marked workflow writes an error answer and a real log line.
        let faulted = false;
        files.write = async function (...args) {
          if (!faulted) {
            faulted = true;
            throw new Error('marked store fault');
          }
          return await savedWrite.apply(files, args);
        };
        try {
          await expectRefusal(
            'upload:store-fault',
            { status: 503, reason: 'storage-unavailable' },
            upload(A, plantedCsv, markedQuery),
          );
        } finally {
          files.write = savedWrite;
        }
        // Three persons each lack exactly one of the three permissions, on all three routes.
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
        const missingBodies = {
          read: { status: 403, reason: 'forbidden' },
          write: {
            status: 403,
            message: 'This action requires additional permission.',
          },
          bulk: {
            status: 403,
            message: 'This action requires additional permission.',
          },
        };
        const planBody = {
          planId: cancelled.answer.plan.planId,
          planRevision: cancelled.answer.plan.revision,
        };
        for (const [name, who] of Object.entries(missing)) {
          const expected = missingBodies[name];
          await expectRefusal(
            `upload:permission:${name}-missing`,
            expected,
            upload(who, plantedCsv, markedQuery),
          );
          await expectRefusal(
            `cancel:permission:${name}-missing`,
            expected,
            cancel(who, displayId, planBody),
          );
          await expectRefusal(
            `revalidate:permission:${name}-missing`,
            expected,
            revalidate(who, displayId),
          );
        }
        // A missing connection refuses before the categories read or the job row.
        usersService.sync = async () => null;
        try {
          await expectRefusal(
            'upload:connection-missing',
            { status: 409, reason: 'connection-required' },
            upload(A, plantedCsv, markedQuery),
          );
        } finally {
          usersService.sync = savedSync;
        }
        // A categories read fault refuses before the job row.
        usersService.attributeCategories = async () => {
          throw new common.ServiceUnavailableException({
            reason: 'user-schema-read-failed',
            failure: 'request-failed',
          });
        };
        try {
          await expectRefusal(
            'upload:categories-fault',
            { status: 503, reason: 'user-schema-read-failed' },
            upload(A, plantedCsv, markedQuery),
          );
        } finally {
          usersService.attributeCategories = savedCategories;
        }
        // The query and body refusals answer 400 or 403 and repeat no query value.
        const invalidRequest = {
          status: 400,
          code: 'invalid-request',
          message: 'The request is invalid. Check the values and retry.',
        };
        await expectRefusal(
          'upload:query-mode-marker',
          invalidRequest,
          upload(A, plantedCsv, `mode=${marker}&name=${fileMarker}.csv`),
        );
        await expectRefusal(
          'upload:query-unknown-key',
          invalidRequest,
          upload(A, plantedCsv, `${markedQuery}&x=${headerMarker}`),
        );
        await expectRefusal(
          'upload:query-name-too-long',
          invalidRequest,
          upload(
            A,
            plantedCsv,
            `mode=sync-changes&name=${'n'.repeat(250)}${fileMarker}.csv`,
          ),
        );
        await expectRefusal(
          'upload:body-type',
          {
            status: 403,
            message: 'The request failed browser security checks.',
          },
          call(A, 'POST', `users/imports?${markedQuery}`, {}),
        );
        // Each permission taken away alone between the checks and cc.create_job.
        for (const action of [
          'users:read',
          'users:write',
          'users:bulk-actions',
        ]) {
          const who = await person({
            roles: [
              {
                actions: ['users:read', 'users:write', 'users:bulk-actions'],
                paths: [inside],
              },
            ],
          });
          let removed = false;
          jobStart.create = async function (...args) {
            if (!removed) {
              removed = true;
              await admin(
                'DELETE FROM cc.access_role_actions WHERE role_id=$1 AND action=$2',
                [who.roles[0].role, action],
              );
              await recompute(who);
              await admin(
                'DELETE FROM cc.access_scope_paths WHERE principal_id=$1 AND action=$2',
                [who.id, action],
              );
            }
            return await savedCreate.apply(jobStart, args);
          };
          try {
            await expectRefusal(
              `upload:permission-removed:${action}`,
              { status: 403, reason: 'permission-changed' },
              upload(who, plantedCsv, markedQuery),
            );
          } finally {
            jobStart.create = savedCreate;
          }
        }
        // Definite and uncertain start faults both answer 503 orchestration-unavailable.
        orchestration.startJobExecution = async () => {
          throw new OrchestrationStartError(true);
        };
        try {
          await expectRefusal(
            'upload:start-definite',
            { status: 503, reason: 'orchestration-unavailable' },
            upload(A, plantedCsv, markedQuery),
          );
        } finally {
          orchestration.startJobExecution = savedStart;
        }
        orchestration.startJobExecution = async () => {
          throw new OrchestrationStartError(false);
        };
        try {
          await expectRefusal(
            'upload:start-uncertain',
            { status: 503, reason: 'orchestration-unavailable' },
            upload(A, plantedCsv, markedQuery),
          );
        } finally {
          orchestration.startJobExecution = savedStart;
        }
        // A body that stops halfway abandons its row, leaves no file, and starts nothing.
        {
          const before = await statsOf(A);
          const beforeIds = new Set(
            (
              await admin('SELECT job_id FROM cc.jobs WHERE requested_by=$1', [
                A.id,
              ])
            ).map((row) => row.job_id),
          );
          const startsBefore = starts.length;
          let outgoing;
          await new Promise((resolve) => {
            outgoing = http.request(
              `${origin}/api/users/imports?${markedQuery}`,
              {
                method: 'POST',
                agent: false,
                headers: {
                  ...A.headers,
                  origin,
                  'content-type': 'text/csv',
                  'transfer-encoding': 'chunked',
                },
              },
            );
            outgoing.on('error', () => undefined);
            outgoing.write(plantedCsv.slice(0, -8));
            resolve();
          });
          for (let turn = 0; turn < 400; turn += 1) {
            if ((await statsOf(A)).live > before.live) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          outgoing.destroy();
          let cut;
          for (let turn = 0; turn < 400; turn += 1) {
            cut = await adminRow(
              `SELECT job_id,deleted_at FROM cc.jobs
               WHERE requested_by=$1 AND NOT (job_id=ANY($2::uuid[]))
               ORDER BY created_at DESC LIMIT 1`,
              [A.id, [...beforeIds]],
            );
            if (cut && cut.deleted_at) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          const after = await statsOf(A);
          assert.equal(
            after.jobs,
            before.jobs + 1,
            'The cut body made one row.',
          );
          assert.equal(after.live, before.live, 'The cut body row is removed.');
          assert.equal(
            after.publications,
            before.publications,
            'The cut body leaves no publication.',
          );
          assert.equal(
            starts.length,
            startsBefore,
            'The cut body starts nothing.',
          );
          assert.ok(cut?.deleted_at, 'The cut body row is abandoned.');
          assert.equal(
            await jobStore.exists(uploadPath(cut.job_id)),
            false,
            'The cut body leaves no upload.csv.',
          );
          assert.equal(
            await jobStore.exists(jobConfigPath(cut.job_id)),
            false,
            'The cut body leaves no config.',
          );
        }
        // The cancel conflict and the report query refusals.
        await expectRefusal(
          'cancel:plan-conflict',
          { status: 409, reason: 'plan-conflict' },
          cancel(A, displayId, { planId: randomUUID(), planRevision: 1 }),
        );
        await expectRefusal(
          'report:query-view-marker',
          invalidRequest,
          report(A, displayId, marker),
        );
        await expectRefusal(
          'report:query-page-marker',
          invalidRequest,
          report(A, displayId, 'proposed', marker),
        );
        await expectRefusal(
          'report:unknown-id',
          { status: 404, reason: 'job-not-found' },
          report(A, 'IMP-999999', 'proposed'),
        );
        await expectRefusal(
          'file:unknown-id',
          { status: 404, reason: 'job-not-found' },
          rejectedFile(A, 'IMP-999999'),
        );
        // A not-ended validation answers 409 validation-running.
        await expectRefusal(
          'revalidate:validation-running',
          { status: 409, reason: 'validation-running' },
          revalidate(A, repeated.answer.displayId),
        );
        // A missing upload and a removed later job each answer 410 source-expired.
        {
          const expiredUpload = await upload(A, plantedCsv, markedQuery);
          assert.equal(expiredUpload.status, 201, expiredUpload.text);
          await runFlow(expiredUpload.answer.jobId);
          await rm(
            join(artifactDir, 'jobs', uploadPath(expiredUpload.answer.jobId)),
            { force: true },
          );
          assert.equal(
            await jobStore.exists(uploadPath(expiredUpload.answer.jobId)),
            false,
            'The missing-upload case removed upload.csv.',
          );
          await expectRefusal(
            'revalidate:source-expired-missing-upload',
            { status: 410, reason: 'source-expired' },
            revalidate(A, expiredUpload.answer.displayId),
          );
        }
        {
          const sourceUpload = await upload(A, plantedCsv, markedQuery);
          assert.equal(sourceUpload.status, 201, sourceUpload.text);
          await runFlow(sourceUpload.answer.jobId);
          const firstRepeat = await revalidate(
            A,
            sourceUpload.answer.displayId,
          );
          assert.equal(firstRepeat.status, 201, firstRepeat.text);
          const abandon = await runtime.query(
            'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
            [A.id, 1, customer, firstRepeat.answer.jobId],
          );
          assert.equal(
            abandon.rows[0]?.result?.outcome,
            'abandoned',
            'The later job is removed for the source-expired case.',
          );
          await expectRefusal(
            'revalidate:source-expired-removed-later',
            { status: 410, reason: 'source-expired' },
            revalidate(A, sourceUpload.answer.displayId),
          );
        }
        // Who reads the report and the file: A and B read, C and F get 404, D gets 403.
        for (const view of views) {
          await expectRefusal(
            `report:${view}:C:known`,
            { status: 404, reason: 'job-not-found' },
            report(C, displayId, view),
          );
          await expectRefusal(
            `report:${view}:C:unknown`,
            { status: 404, reason: 'job-not-found' },
            report(C, 'IMP-999', view),
          );
          await expectRefusal(
            `report:${view}:F:known`,
            { status: 404, reason: 'job-not-found' },
            report(F, displayId, view),
          );
          await expectRefusal(
            `report:${view}:F:unknown`,
            { status: 404, reason: 'job-not-found' },
            report(F, 'IMP-999', view),
          );
          await expectRefusal(
            `report:${view}:D:known`,
            { status: 403, reason: 'forbidden' },
            report(D, displayId, view),
          );
          await expectRefusal(
            `report:${view}:D:unknown`,
            { status: 403, reason: 'forbidden' },
            report(D, 'IMP-999', view),
          );
          for (const who of ['C', 'F'])
            assert.equal(
              refusals.get(`report:${view}:${who}:known`).text,
              refusals.get(`report:${view}:${who}:unknown`).text,
              `${who} answers the same for a real and an unknown ID.`,
            );
          assert.equal(
            refusals.get(`report:${view}:D:known`).text,
            refusals.get(`report:${view}:D:unknown`).text,
            'D answers the same for a real and an unknown ID.',
          );
        }
        for (const [who, actor] of [
          ['C', C],
          ['F', F],
        ]) {
          await expectRefusal(
            `file:${who}:known`,
            { status: 404, reason: 'job-not-found' },
            rejectedFile(actor, displayId),
          );
          await expectRefusal(
            `file:${who}:unknown`,
            { status: 404, reason: 'job-not-found' },
            rejectedFile(actor, 'IMP-999'),
          );
          assert.equal(
            refusals.get(`file:${who}:known`).text,
            refusals.get(`file:${who}:unknown`).text,
            `${who} answers the file route the same for a real and an unknown ID.`,
          );
        }
        await expectRefusal(
          'file:D:known',
          { status: 403, reason: 'forbidden' },
          rejectedFile(D, displayId),
        );
        await expectRefusal(
          'file:D:unknown',
          { status: 403, reason: 'forbidden' },
          rejectedFile(D, 'IMP-999'),
        );
        assert.equal(
          refusals.get('file:D:known').text,
          refusals.get('file:D:unknown').text,
          'D answers the file route the same for a real and an unknown ID.',
        );
        // A device IMP ID on each user route, and a user IMP ID on each device route.
        const deviceDisplayId = deviceJob.display_id;
        await expectRefusal(
          'user-route:device-id:report',
          { status: 404, reason: 'job-not-found' },
          report(A, deviceDisplayId, 'proposed'),
        );
        await expectRefusal(
          'user-route:device-id:file',
          { status: 404, reason: 'job-not-found' },
          rejectedFile(A, deviceDisplayId),
        );
        await expectRefusal(
          'user-route:device-id:cancel',
          { status: 404, reason: 'job-not-found' },
          cancel(A, deviceDisplayId, planBody),
        );
        await expectRefusal(
          'user-route:device-id:revalidate',
          { status: 404, reason: 'job-not-found' },
          revalidate(A, deviceDisplayId),
        );
        await expectRefusal(
          'device-route:user-id:report',
          { status: 404, reason: 'job-not-found' },
          deviceReport(deviceActor, displayId),
        );
        await expectRefusal(
          'device-route:user-id:file',
          { status: 404, reason: 'job-not-found' },
          deviceFile(deviceActor, displayId),
        );
        await expectRefusal(
          'device-route:user-id:cancel',
          { status: 404, reason: 'job-not-found' },
          deviceCancel(deviceActor, displayId, planBody),
        );
        await expectRefusal(
          'device-route:user-id:revalidate',
          { status: 404, reason: 'job-not-found' },
          deviceRevalidate(deviceActor, displayId),
        );
        // G holds each right of A and of B and owns a validation job too.
        const gUploaded = await upload(G, plantedCsv, markedQuery);
        assert.equal(gUploaded.status, 201, gUploaded.text);
        const gDisplayId = gUploaded.answer.displayId;
        await runFlow(gUploaded.answer.jobId);
        const gOwn = await report(G, gDisplayId, 'proposed');
        assert.equal(gOwn.status, 200, gOwn.text);
        const gOwnFile = await rejectedFile(G, gDisplayId);
        assert.equal(gOwnFile.status, 200, gOwnFile.text.slice(0, 200));
        const gReadsA = await report(G, displayId, 'proposed');
        assert.equal(gReadsA.status, 200, gReadsA.text);
        await expectRefusal(
          'ownership:G-cancel:A-job',
          { status: 404, reason: 'job-not-found' },
          cancel(G, displayId, planBody),
        );
        await expectRefusal(
          'ownership:G-revalidate:A-job',
          { status: 404, reason: 'job-not-found' },
          revalidate(G, displayId),
        );
        await expectRefusal(
          'ownership:A-report:G-job',
          { status: 404, reason: 'job-not-found' },
          report(A, gDisplayId, 'proposed'),
        );
        await expectRefusal(
          'ownership:A-file:G-job',
          { status: 404, reason: 'job-not-found' },
          rejectedFile(A, gDisplayId),
        );
        await expectRefusal(
          'ownership:A-cancel:G-job',
          { status: 404, reason: 'job-not-found' },
          cancel(A, gDisplayId, { planId: randomUUID(), planRevision: 1 }),
        );
        await expectRefusal(
          'ownership:A-revalidate:G-job',
          { status: 404, reason: 'job-not-found' },
          revalidate(A, gDisplayId),
        );
        // An access save changes the scope revision of A. B still reads; cancel and the repeat
        // still work, and the new job answers its report. An executed plan skips the compare.
        const changeUploaded = await upload(A, plantedCsv, markedQuery);
        assert.equal(changeUploaded.status, 201, changeUploaded.text);
        const changeDisplay = changeUploaded.answer.displayId;
        const changeJob = changeUploaded.answer.jobId;
        await runFlow(changeJob);
        const changeProposed = await report(A, changeDisplay, 'proposed');
        assert.equal(changeProposed.status, 200, changeProposed.text);
        const changePlan = changeProposed.answer.plan;
        assert.ok(changePlan, 'The scope-change job holds an open plan.');
        const plantedExtra = `${inside}-planted`;
        units[plantedExtra] = `ur-${randomUUID().slice(0, 12)}`;
        made.units.push(units[plantedExtra]);
        await admin(
          `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'UR')`,
          [customer, units[plantedExtra], plantedExtra],
        );
        const [{ collection: aCollection }] = A.roles;
        await admin(
          `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
           VALUES($1,$2,false,$3)`,
          [aCollection, units[plantedExtra], plantedExtra],
        );
        await recompute(A);
        for (const view of views) {
          await expectRefusal(
            `report:${view}:A:scope-changed`,
            { status: 409, reason: 'scope-changed' },
            report(A, changeDisplay, view),
          );
          const still = await report(B, changeDisplay, view);
          assert.equal(still.status, 200, `B ${view}: ${still.text}`);
        }
        await expectRefusal(
          'file:A:scope-changed',
          { status: 409, reason: 'scope-changed' },
          rejectedFile(A, changeDisplay),
        );
        const stillFile = await rejectedFile(B, changeDisplay);
        assert.equal(stillFile.status, 200, stillFile.text.slice(0, 200));
        const cancelledChange = await cancel(A, changeDisplay, {
          planId: changePlan.planId,
          planRevision: changePlan.revision,
        });
        assert.equal(cancelledChange.status, 201, cancelledChange.text);
        const repeatedChange = await revalidate(A, changeDisplay);
        assert.equal(repeatedChange.status, 201, repeatedChange.text);
        await runFlow(repeatedChange.answer.jobId);
        const newReport = await report(
          A,
          repeatedChange.answer.displayId,
          'proposed',
        );
        assert.equal(newReport.status, 200, newReport.text);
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
          [changeJob, A.id, applyId],
        );
        const executedReport = await report(A, changeDisplay, 'proposed');
        assert.equal(executedReport.status, 200, executedReport.text);
        const executedFile = await rejectedFile(A, changeDisplay);
        assert.equal(executedFile.status, 200, executedFile.text.slice(0, 200));
        // Every listed refusal case ran once; each answer passed its control at its call.
        assert.equal(
          new Set(expectedRefusals).size,
          expectedRefusals.length,
          'The refusal manifest holds no duplicate name.',
        );
        for (const name of expectedRefusals)
          assert.ok(refusals.has(name), `The marked refusal case ${name} ran.`);
        assert.equal(
          refusals.size,
          expectedRefusals.length,
          'No refusal runs outside the manifest.',
        );
        // Every table search finds a control row in the same table and no marker.
        const tableText = async (table) =>
          (
            await adminRow(
              `SELECT COALESCE(string_agg(to_jsonb(t)::text, E'\n'), '') AS text
               FROM cc.${table} t`,
            )
          ).text ?? '';
        for (const [table, control] of [
          ['jobs', job],
          ['job_executions', job],
          ['job_execution_steps', executionId],
          ['job_execution_batches', executionId],
          ['job_publications', job],
          ['import_plans', job],
        ]) {
          const text = await tableText(table);
          assert.ok(
            text.includes(control),
            `${table} holds the control ${control}.`,
          );
          for (const planted of markers)
            assert.equal(
              text.includes(planted),
              false,
              `${table} holds the marker.`,
            );
        }
        // The no-write check reads the actual log sink of the exception filter.
        log(`control-line ${job}`);
        const lines = logs.slice(logStart);
        const filtered = lines.filter(
          (line) =>
            line.includes('"status":503') &&
            line.includes('"path":"/api/users/imports"') &&
            line.includes('"method":"POST"'),
        );
        assert.ok(
          filtered.length >= 4,
          'The actual log sink records each marked 5xx refusal.',
        );
        for (const name of [
          'upload:categories-fault',
          'upload:store-fault',
          'upload:start-definite',
          'upload:start-uncertain',
        ]) {
          const answer = refusals.get(name);
          assert.ok(
            typeof answer.requestId === 'string' && answer.requestId.length > 0,
            `${name}: the refusal carries its correlation id.`,
          );
          const line = lines.find(
            (entry) =>
              entry.includes(answer.requestId) &&
              entry.includes('"status":503'),
          );
          assert.ok(
            line,
            `${name}: the filter log line stands for its request.`,
          );
          for (const planted of markers)
            assert.equal(
              line.includes(planted),
              false,
              `${name}: its filter log line holds a marker.`,
            );
        }
        const allLogs = lines.join('\n');
        for (const planted of markers)
          assert.equal(
            allLogs.includes(planted),
            false,
            'The log holds a marker.',
          );
        assert.ok(
          allLogs.includes(job),
          'The log control line holds the job ID.',
        );
        assert.ok(
          allLogs.includes('control-line'),
          'The suite control line stands in the log.',
        );
      } finally {
        files.write = savedWrite;
        usersService.sync = savedSync;
        usersService.attributeCategories = savedCategories;
        jobStart.create = savedCreate;
        orchestration.startJobExecution = savedStart;
        await admin(
          'DELETE FROM cc.user_attribute_categories WHERE customer_id=$1 AND schema_id=$2',
          [customer, schemaId],
        );
      }
    });

    await check('S5-B7 no write for the validation alone', async () => {
      // A synthetic stale in-scope user makes the Google double take one positive read.
      const staleUser = await addUser({ org_unit_path: inside });
      await admin(
        `UPDATE cc.users SET last_entity_sync=clock_timestamp()-interval '2 days'
         WHERE customer_id=$1 AND user_id=$2`,
        [customer, staleUser],
      );
      const staleCsv = await csvFor([
        {
          userId: staleUser,
          name: 'Stale User',
          email: 'stale.user@example.org',
          path: inside,
          newStatus: 'SUSPENDED',
        },
      ]);
      const staleUpload = await upload(A, staleCsv);
      assert.equal(staleUpload.status, 201, staleUpload.text);
      await runFlow(staleUpload.answer.jobId);
      assert.ok(
        googleCalls.length > 0,
        'The Google double took a positive read.',
      );
      for (const entry of googleCalls) {
        assert.equal(entry.method, 'GET', 'The Google double sees GET alone.');
        assert.equal(
          entry.operation,
          'userStates',
          'The Google double saw its read method alone.',
        );
      }
      assert.equal(
        googleCalls.some((entry) => entry.ids.includes(staleUser)),
        true,
        'The stale in-scope user was read from Google.',
      );
      assert.equal(
        googleCalls.some((entry) => entry.ids.includes(staffUser)),
        false,
        'The staff user stays unread.',
      );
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
      const executeSource = await import('node:fs/promises').then((m) =>
        m.readFile(
          new URL(
            '../../api/src/app/users/user-import-execute.ts',
            import.meta.url,
          ),
          'utf8',
        ),
      );
      for (const name of [
        'cc.lock_import_plan',
        'cc.execute_import_plan',
        'userImportApply',
      ])
        assert.equal(executeSource.includes(name), true, name);
    });

    await check('S5-B7 two requests', async () => {
      assert.ok(mainDisplayId);
      // Two cancels at one time answer the same cancelled plan.
      const cancelUpload = await upload(A, csvMain);
      assert.equal(cancelUpload.status, 201, cancelUpload.text);
      await runFlow(cancelUpload.answer.jobId);
      const cancelPlan = (
        await report(A, cancelUpload.answer.displayId, 'proposed')
      ).answer.plan;
      assert.ok(cancelPlan, 'The cancel job holds an open plan.');
      const startsBeforeCancel = starts.length;
      const cancels = await Promise.all([
        cancel(A, cancelUpload.answer.displayId, {
          planId: cancelPlan.planId,
          planRevision: cancelPlan.revision,
        }),
        cancel(A, cancelUpload.answer.displayId, {
          planId: cancelPlan.planId,
          planRevision: cancelPlan.revision,
        }),
      ]);
      for (const answer of cancels)
        assert.equal(answer.status, 201, answer.text);
      same(
        cancels[0].answer.plan,
        cancels[1].answer.plan,
        'Two cancels at one time answer the same plan.',
      );
      assert.equal(cancels[0].answer.plan.state, 'cancelled');
      assert.equal(cancels[0].answer.plan.revision, 2);
      assert.equal(
        starts.length,
        startsBeforeCancel,
        'A cancel starts nothing.',
      );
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
      same(
        repeats[0].answer,
        repeats[1].answer,
        'Two repeats return equal complete receipts.',
      );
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

    await check(
      'S5-B8 execute through the edge runs one job and pages its not-run rows',
      async () => {
        const first = await addUser();
        const second = await addUser();
        const csv = await csvFor([
          {
            userId: first,
            name: 'Exec One',
            email: 'exec1@example.org',
            path: inside,
            newStatus: 'SUSPENDED',
          },
          {
            userId: second,
            name: 'Exec Two',
            email: 'exec2@example.org',
            path: inside,
            newStatus: 'SUSPENDED',
          },
        ]);
        const uploaded = await upload(A, csv);
        assert.equal(uploaded.status, 201, uploaded.text);
        const validationJob = uploaded.answer.jobId;
        const displayId = uploaded.answer.displayId;
        await runFlow(validationJob);
        const proposed = await report(A, displayId, 'proposed');
        assert.equal(proposed.status, 200, proposed.text);
        const plan = proposed.answer.plan;
        assert.ok(plan, 'The validation holds a plan.');
        assert.equal(proposed.answer.counts.proposed, 2);
        assert.equal(proposed.answer.summary.suspensions, 2);
        const body = {
          planId: plan.planId,
          planRevision: plan.revision,
          typedPhrase: 'SUSPEND',
        };
        const startsBefore = starts.length;
        const wrongWord = await execute(A, displayId, {
          ...body,
          typedPhrase: 'suspend',
        });
        assert.equal(wrongWord.status, 422, wrongWord.text);
        assert.equal(starts.length, startsBefore);
        const otherG = await execute(G, displayId, body);
        assert.equal(otherG.status, 404, otherG.text);
        const otherWrong = await execute(G, displayId, {
          ...body,
          typedPhrase: 'wrong',
        });
        assert.equal(otherWrong.status, 404, otherWrong.text);
        const missingBulk = await person({
          roles: [{ actions: ['users:read', 'users:write'], paths: [inside] }],
        });
        const refusedBulk = await execute(missingBulk, displayId, body);
        assert.equal(refusedBulk.status, 403, refusedBulk.text);
        assert.equal(starts.length, startsBefore);
        const deviceDisplayId = deviceJob.display_id;
        const cross = await person({
          roles: [
            {
              actions: [
                'users:read',
                'users:write',
                'users:bulk-actions',
                'devices:read',
                'devices:write',
                'devices:bulk-actions',
              ],
              paths: [inside],
            },
          ],
        });
        const userOnDevice = await deviceExecuteCall(cross, displayId, body);
        assert.ok(userOnDevice.status === 404, userOnDevice.text);
        const deviceOnUser = await execute(A, deviceDisplayId, body);
        assert.equal(deviceOnUser.status, 404, deviceOnUser.text);
        // Between validation and execution one user changes its unit and must drop out.
        await admin('UPDATE cc.users SET org_unit_path=$1 WHERE user_id=$2', [
          staff,
          second,
        ]);
        const answered = await execute(A, displayId, body);
        assert.equal(answered.status, 200, answered.text);
        assert.equal(answered.answer.receipt.action, 'apply-user-import');
        assert.equal(answered.answer.receipt.status, 'accepted');
        assert.equal(answered.answer.receipt.userCount, 1);
        assert.equal(answered.answer.notRunCount, 1);
        assert.match(answered.answer.receipt.displayId, /^CHG-/);
        assert.equal(answered.answer.plan.state, 'executed');
        assert.equal(answered.answer.plan.revision, 2);
        assert.equal(starts.length, startsBefore + 1);
        const changeJob = answered.answer.receipt.jobId;
        assert.equal(starts.at(-1).jobId, changeJob);
        assert.equal(await jobStore.exists(importUsersPath(changeJob)), true);
        assert.equal(await jobStore.exists(importNotRunPath(changeJob)), true);
        const changeRow = await jobOf(changeJob);
        assert.equal(changeRow.requested_by, A.id);
        assert.equal(changeRow.type, 'userImportApply');
        assert.equal(changeRow.action, 'apply-user-import');
        const again = await execute(A, displayId, body);
        assert.equal(again.status, 200, again.text);
        same(again.answer, answered.answer, 'The stored receipt is equal.');
        assert.equal(starts.length, startsBefore + 1);
        const notRun = await report(A, displayId, 'not-run');
        assert.equal(notRun.status, 200, notRun.text);
        assert.equal(notRun.answer.total, 1);
        assert.equal(notRun.answer.rows.length, 1);
        assert.equal(notRun.answer.rows[0].userId, second);
        assert.equal(
          notRun.answer.rows[0].notRun?.reason,
          'changed-after-validation',
        );
        assert.equal(
          JSON.stringify(notRun.answer).includes(
            answered.answer.receipt.displayId,
          ),
          false,
        );
      },
    );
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
