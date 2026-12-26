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
  deviceExportFileName,
  userAttributeCategoriesSchema,
  userExportFileName,
  userEditGuardCell,
  userEditUnguardCell,
  userEditChecksumIsWellFormed,
} from '@campus/application-contracts';
import {
  createJobFileStore,
  exportPath,
  jobConfigPath,
  resultsPath,
} from '@campus/job-files';
import { proxyApplication } from '../bootstrap/application-edge.mjs';
import { JobStepFrame } from '../../worker/src/job-steps.ts';
import { userExportJobTypes } from '../../worker/src/user-export-steps.ts';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

const require = createRequire(import.meta.url);
const digest = (text) => createHash('sha256').update(text).digest('hex');
const skippedEntry = { error: 'skipped', reason: 'permission-changed' };

/** The records of one CSV file. */
const recordsOf = (text) => {
  const reader = createCsvReader();
  return [...reader.push(text), ...reader.end()].map(({ cells }) => cells);
};
const same = (actual, expected, message) =>
  assert.ok(isDeepStrictEqual(actual, expected), message);

/**
 * The two user export routes against PostgreSQL (Users S5-B5, design sections 4, 5, 10, and 13).
 *
 * Each request passes the production edge, body parser, guard, controller, service, and filter,
 * and the functions of migrations 083, 084, 091, and 093 decide as the runtime role. A double
 * replaces Kestra and records each start. The suite then runs the steps with the real
 * `JobStepFrame`, `userExportJobTypes`, and a real job file store. Redis is a map. All users,
 * devices, and names are made up.
 */
export async function qualifyUserExportRoutes({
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
    { DeviceExportsController },
    { DeviceExportsService },
    { exportFiles },
    { JobStart },
    { Jobs },
    { UserExports },
    { UserExportsController },
    { UsersService },
  ] = await Promise.all([
    import(`${api}/auth/auth.guard.ts`),
    import(`${api}/auth/auth.service.ts`),
    import(`${api}/database/database.service.ts`),
    import(`${api}/security.ts`),
    import(`${api}/request-body.ts`),
    import(`${api}/devices/devices.service.ts`),
    import(`${api}/devices/device-exports.controller.ts`),
    import(`${api}/devices/device-exports.service.ts`),
    import(`${api}/devices/device-exports.ts`),
    import(`${api}/jobs/job-start.ts`),
    import(`${api}/jobs/jobs.ts`),
    import(`${api}/users/user-exports.ts`),
    import(`${api}/users/user-exports.controller.ts`),
    import(`${api}/users/users.service.ts`),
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
    categories: [],
  };
  const admin = async (text, values = []) =>
    (await migrator.query(text, values)).rows;
  const adminRow = async (text, values = []) => (await admin(text, values))[0];

  const connection = await adminRow(
    'SELECT customer_id AS customer,active,generation FROM cc.google_connection WHERE singleton',
  );
  const { customer } = connection;
  // A later suite names the first number of a job type, so this suite gives its numbers back.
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
  const inside = `/UR-${tag}`;
  const second = `${inside}-b`;
  const outside = `${inside}-out`;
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
         VALUES($1,$2,false,$3)`,
        [collection, units[path], path],
      );
    return collection;
  };
  /** One person with platform grants and one role over each requested set of units. */
  const person = async ({
    platform = [],
    roles = [],
    from = issuer,
    subject: signsIn,
  } = {}) => {
    const id = randomUUID();
    made.principals.push(id);
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,'UR')`,
      [id, from, signsIn ?? `ur-${id}`],
    );
    await admin(
      `INSERT INTO cc.application_grants(principal_id,action,scope)
        SELECT $1,unnest($2::text[]),'{"kind":"platform"}'`,
      [id, platform],
    );
    const granted = [];
    for (const { actions, paths } of roles) {
      const [role, collection] = [randomUUID(), await newCollection(paths)];
      made.roles.push(role);
      await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
        role,
        `UR ${role}`,
      ]);
      await setRole({ role }, actions);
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
  const addDevice = async (path) => {
    const id = randomUUID();
    made.devices.push(id);
    await admin(
      `INSERT INTO cc.devices(customer_id,device_id,serial_number,org_unit_path,last_entity_sync,removed_at)
       VALUES($1,$2,$3,$4,clock_timestamp(),NULL)`,
      [customer, id, `UR-${id}`, path],
    );
    return id;
  };
  const select = async (who, tab, additions) => {
    entries.set(
      `cc:user-selection:${who.id}:users:${tab}`,
      JSON.stringify({
        terms: [],
        additions,
        exceptions: [],
        changedAt: new Date().toISOString(),
      }),
    );
    return tab;
  };

  // The job file store of this suite. `exportFiles` opens the real store on first use.
  const artifactDir = await mkdtemp(join(tmpdir(), 'cc-ur-'));
  const jobStore = await createJobFileStore({ location: artifactDir });
  const files = exportFiles(artifactDir, (location) =>
    createJobFileStore({ location }),
  );

  // The Kestra double: it records each start and answers one execution name.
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
  });

  // The password of the role is not enumerable, so a spread of the parameters drops it.
  const {
    host,
    port,
    user,
    password,
    database: name,
  } = runtime.connectionParameters;
  const pool = new Pool({
    ...{ host, port, user, password },
    database: name,
    max: 4,
  });
  pool.on('error', () => undefined);
  const database = new DatabaseService({ deployment: undefined });
  database.pool = pool;
  /** The job page of the suite: the export file rule of `canDownload` reads the job store. */
  const jobsPage = new Jobs(database, {
    location: artifactDir,
    store: async () => jobStore,
  });
  const sessionOf = (caller) => ({
    identity: {
      id: caller.id,
      displayName: 'UR',
      permissions: ['identity:read'],
      permissionVersion: 1,
      grants: [],
      assetCoverage: [],
      scopeRevision: 1,
      preferences: { theme: 'light', navigationCollapsed: false },
    },
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    csrfToken: 'a'.repeat(64),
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
  const exportsService = new UserExports(
    database,
    cache,
    files,
    jobStart,
    usersService,
    5,
  );
  const deviceExports = new DeviceExportsService(
    database,
    cache,
    files,
    jobStart,
    {},
  );
  const devices = {
    sync: async () => ({ customerId: customer }),
    readScope: async () => ({ coverage: 'all' }),
  };

  // esbuild emits no decorator metadata, so the suite names the constructor tokens.
  class ConfigurationServiceToken {}
  for (const [tokens, target] of [
    [[UsersService, UserExports, AuthService], UserExportsController],
    [
      [DevicesService, DeviceExportsService, AuthService],
      DeviceExportsController,
    ],
    [[AuthService, core.Reflector, ConfigurationServiceToken], AuthGuard],
  ])
    Reflect.defineMetadata('design:paramtypes', tokens, target);
  class ExportRoutesModule {}
  common.Module({
    controllers: [UserExportsController, DeviceExportsController],
    providers: [
      { provide: UsersService, useValue: usersService },
      { provide: UserExports, useValue: exportsService },
      { provide: DevicesService, useValue: devices },
      { provide: DeviceExportsService, useValue: deviceExports },
      { provide: AuthService, useValue: auth },
      { provide: ConfigurationServiceToken, useValue: configuration },
      { provide: core.Reflector, useValue: new core.Reflector() },
    ],
  })(ExportRoutesModule);
  const app = await core.NestFactory.create(ExportRoutesModule, {
    logger: false,
  });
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
  const startEdge = async () => {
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
  };

  /** One request of a person through the edge. `plain` holds what the person can compare. */
  const call = async (caller, method, path, body) => {
    const response = await fetch(`${origin}/api/${path}`, {
      method,
      headers: {
        ...caller.headers,
        origin,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const raw = Buffer.from(await response.arrayBuffer());
    const text = raw.toString('utf8');
    const headers = Object.fromEntries(response.headers);
    const correlationId = headers['x-correlation-id'];
    delete headers['x-correlation-id'];
    delete headers['date'];
    const type = headers['content-type'] ?? '';
    const answer =
      type.includes('application/json') && text ? JSON.parse(text) : text;
    return { status: response.status, text, headers, answer, correlationId };
  };
  const postExport = (caller, body) =>
    call(caller, 'POST', 'users/exports', body);
  const userFile = (caller, displayId, query = '') =>
    call(caller, 'GET', `users/exports/${displayId}/file${query}`);
  const deviceFile = (caller, displayId, query = '') =>
    call(caller, 'GET', `devices/exports/${displayId}/file${query}`);
  const refusal = (reason) => ({ reason });

  /** The step database of one run: the runtime role and a copy of a transaction. */
  const frameDatabase = (hook) => {
    const db = {
      query: async (text, values = []) => {
        const result = await runtime.query(text, values);
        if (hook) await hook(text, values, result);
        return result;
      },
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
  const definitionsOf = (db) =>
    new Map(
      userExportJobTypes({ database: db }).map((entry) => [entry.type, entry]),
    );
  /** Run the user export flow of one job as Kestra would: begin, split, batches, after, finalize. */
  const runFlow = async (jobId, hook) => {
    const db = frameDatabase(hook);
    const frame = new JobStepFrame({
      database: db,
      store: jobStore,
      types: definitionsOf(db),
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
    const { executionId } = begun;
    assert.ok(executionId, 'The begin step answers an execution.');
    const split = await frame.run(
      { step: 'split', customerId: customer, jobId, executionId },
      signal,
    );
    for (const batch of split.batches)
      for (const step of split.steps)
        await frame.run(
          {
            step,
            customerId: customer,
            jobId,
            executionId,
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
          executionId,
          batch: 0,
          attempt: 0,
        },
        signal,
      );
    const finalized = await frame.run(
      { step: 'finalize', customerId: customer, jobId, executionId },
      signal,
    );
    return { executionId, split, finalized };
  };
  const configOf = async (jobId) =>
    await jobStore.readJson(jobConfigPath(jobId), JOB_BATCH_INPUT_MAX_BYTES);
  const resultsOf = async (jobId, executionId) =>
    await jobStore.readJson(
      resultsPath(jobId, executionId),
      JOB_BATCH_INPUT_MAX_BYTES,
    );
  const categoriesOf = async (actor) =>
    userAttributeCategoriesSchema.parse(
      (
        await adminRow(
          'SELECT cc.read_user_attribute_categories($1,$2) AS result',
          [actor.id, 1],
        )
      ).result,
    ).categories;
  const jobOf = async (jobId) =>
    await adminRow('SELECT * FROM cc.jobs WHERE job_id=$1', [jobId]);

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

  try {
    await admin('UPDATE cc.google_connection SET active=true WHERE singleton');
    // The grid and export reads join the sync state row of the customer.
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
    for (const path of [inside, second, outside]) {
      units[path] = `ur-${randomUUID().slice(0, 12)}`;
      made.units.push(units[path]);
      await admin(
        `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'UR')`,
        [customer, units[path], path],
      );
    }
    await startEdge();

    // The people of the matrix (ruling R8).
    const A = await person({
      roles: [
        {
          actions: [
            'users:read',
            'users:bulk-actions',
            'users:export',
            'devices:read',
            'devices:bulk-actions',
            'devices:export',
          ],
          paths: [inside, second],
        },
      ],
    });
    const B = await person({
      roles: [
        {
          actions: ['jobs:read', 'users:read', 'devices:read'],
          paths: [inside, second],
        },
      ],
    });
    // C reads one OrgUnit and Job Read over both, so C sees both jobs but no file (ruling R8).
    const C = await person({
      roles: [
        { actions: ['jobs:read'], paths: [inside, second] },
        { actions: ['users:read', 'devices:read'], paths: [inside] },
      ],
    });
    const F = await person({
      roles: [
        { actions: ['users:read', 'devices:read'], paths: [inside, second] },
      ],
    });
    const D = await person({ platform: ['audit:read'], roles: [] });
    const scoped = await person({
      roles: [
        {
          actions: ['users:read', 'users:bulk-actions', 'users:export'],
          paths: [inside],
        },
        { actions: ['users:read'], paths: [inside, second] },
      ],
    });
    const moverPerson = await person({
      roles: [
        {
          actions: ['users:read', 'users:bulk-actions', 'users:export'],
          paths: [inside],
        },
      ],
    });

    // The users. Every name is made up.
    const alpha = await addUser({ full_name: 'Alpha', title: 'Teacher' });
    const beta = await addUser({ full_name: 'Beta' });
    const gamma = await addUser({ full_name: 'Gamma' });
    const echo = await addUser({ full_name: 'Echo', org_unit_path: second });
    const outsideUser = await addUser({
      full_name: 'Outside',
      org_unit_path: outside,
    });
    const vanishing = await addUser({ full_name: 'Vanishing' });
    const keep = await addUser({ full_name: 'Keep' });
    const leaver = await addUser({ full_name: 'Leaver' });

    await check(
      'S5-B5 export a scoped person exports a selection in a descending grid sort and downloads the file',
      async () => {
        const tab = randomUUID();
        await select(scoped, tab, [beta, alpha, echo, gamma, outsideUser]);
        const response = await postExport(scoped, {
          gridId: 'users',
          tabId: tab,
          purpose: 'edit',
          sort: { field: 'fullName', direction: 'desc' },
          columns: [],
        });
        assert.equal(response.status, 201, response.text);
        const receipt = response.answer;
        assert.equal(receipt.status, 'accepted');
        assert.equal(receipt.rows, 3);
        assert.equal(receipt.omittedCount, 1);
        assert.match(receipt.displayId, /^EXP-\d{3,}$/);
        assert.match(receipt.jobId, /^[0-9a-f-]{36}$/);
        // Kestra got one start with the value that JobStart passes.
        assert.equal(starts.length, 1);
        same(
          starts[0],
          {
            customerId: customer,
            jobId: receipt.jobId,
            correlationId: response.correlationId,
            batchConcurrency: 5,
            workflow: 'job_execution',
          },
          'The start names the job, the workflow, and the installer value.',
        );
        // The job row and the jobConfig hold the kept users in grid order.
        const job = await jobOf(receipt.jobId);
        assert.equal(job.customer_id, customer);
        assert.equal(job.requested_by, scoped.id);
        assert.equal(job.type, 'userExport');
        assert.equal(job.workflow, 'job_execution');
        assert.equal(job.scope_kind, 'rows');
        assert.equal(job.target_count, 3);
        same(
          job.target_org_unit_paths,
          [inside],
          'The job holds the kept OrgUnit.',
        );
        const config = await configOf(receipt.jobId);
        assert.equal(config.type, 'userExport');
        assert.equal(config.jobId, receipt.jobId);
        assert.equal(config.customerId, customer);
        assert.ok(
          Number.isSafeInteger(config.batchSize) && config.batchSize > 0,
          'The jobConfig holds a batch size.',
        );
        same(
          config.data.users.map((item) => Object.keys(item)[0]),
          [gamma, beta, alpha],
          'The step data of the function follows the descending grid sort.',
        );
        same(
          config.data.recorded,
          {
            [alpha]: { orgUnitPath: inside },
            [beta]: { orgUnitPath: inside },
            [gamma]: { orgUnitPath: inside },
          },
          'The recorded paths of the kept users are inside.',
        );
        same(
          config.options,
          {
            purpose: 'edit',
            columns: [],
            categories: await categoriesOf(scoped),
          },
          'The job options hold the parsed schema and the categories of the request.',
        );
        // The flow runs with the real frame and type, and its file follows the sort order.
        const run = await runFlow(receipt.jobId);
        assert.equal(run.finalized.status, 'completed', run.finalized.status);
        assert.equal(run.finalized.successCount, 3);
        assert.equal(run.finalized.failureCount, 0);
        const download = await userFile(scoped, receipt.displayId);
        assert.equal(download.status, 200, download.text.slice(0, 300));
        assert.equal(
          download.headers['content-disposition'],
          `attachment; filename="${userExportFileName('edit', receipt.displayId)}"`,
        );
        assert.equal(download.headers['cache-control'], 'no-store');
        assert.equal(download.text.startsWith('\ufeff'), true);
        const [headers, ...rows] = recordsOf(download.text);
        same(
          headers.slice(0, 6),
          [
            'User ID',
            'Name',
            'Primary email',
            'Current status',
            'New status',
            'Organization unit',
          ],
          'The edit file starts with the template columns.',
        );
        same(
          rows.map((cells) => [cells[0], cells[1], cells[5]]),
          [
            [`ID-${gamma}`, 'Gamma', userEditGuardCell(inside)],
            [`ID-${beta}`, 'Beta', userEditGuardCell(inside)],
            [`ID-${alpha}`, 'Alpha', userEditGuardCell(inside)],
          ],
          'The rows are the kept users in the descending grid sort.',
        );
        assert.doesNotMatch(download.text, /Echo|Outside/);
        for (const cells of rows)
          assert.equal(
            userEditChecksumIsWellFormed(
              userEditUnguardCell(cells.at(-1), 'checksum'),
            ),
            true,
            'The row holds a well-formed checksum.',
          );
      },
    );

    // The 100-field category of the report check: each key is at its longest.
    const longSchema = `S${'a'.repeat(199)}`;
    const longFields = Array.from({ length: 100 }, (_, index) => ({
      fieldId: `field-${index}`,
      fieldName: `F${String(index).padStart(3, '0')}`.padEnd(200, 'b'),
      displayName: `Field ${index}`,
      fieldType: 'STRING',
      multiValued: false,
      indexed: false,
      readAccessType: 'ADMINS_AND_SELF',
      numericIndexingSpec: null,
    }));
    const longSchemaId = `ur-schema-${randomUUID()}`;
    made.categories.push(longSchemaId);
    await admin(
      `INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,etag,fields,read_at)
       VALUES($1,$2,$3,'Long schema','etag-ur',$4::jsonb,clock_timestamp())`,
      [customer, longSchemaId, longSchema, JSON.stringify(longFields)],
    );
    const longColumns = longFields.map(
      ({ fieldName }) => `attr:${longSchema}.${fieldName}`,
    );

    await check(
      'S5-B5 export a report with 100 attribute columns at the longest key passes',
      async () => {
        const tab = randomUUID();
        await select(A, tab, [alpha]);
        const body = {
          gridId: 'users',
          tabId: tab,
          purpose: 'report',
          sort: { field: 'fullName', direction: 'asc' },
          columns: longColumns,
        };
        assert.ok(
          JSON.stringify(body).length > 40_000,
          'The report body is above 40 KB.',
        );
        assert.ok(
          JSON.stringify(body).length < 98_304,
          'The report body is under the edge cap.',
        );
        const response = await postExport(A, body);
        assert.equal(response.status, 201, response.text.slice(0, 400));
        const receipt = response.answer;
        assert.equal(receipt.rows, 1, `report rows ${receipt.rows}`);
        assert.equal(
          receipt.omittedCount,
          0,
          `report omitted ${receipt.omittedCount}`,
        );
        const config = await configOf(receipt.jobId);
        assert.equal(
          config.options.columns.length,
          100,
          `option columns ${config.options.columns.length}`,
        );
        assert.equal(
          config.options.columns[0],
          longColumns[0],
          'first column key',
        );
        assert.equal(
          config.options.columns.at(-1),
          longColumns.at(-1),
          'last column key',
        );
        assert.equal(
          config.options.categories.some(
            (one) => one.schemaName === longSchema,
          ),
          true,
          'the category cache holds the 100 fields',
        );
        const run = await runFlow(receipt.jobId);
        assert.equal(run.finalized.status, 'completed', run.finalized.status);
        assert.equal(
          run.finalized.failureCount,
          0,
          `report failures ${run.finalized.failureCount}`,
        );
        const download = await userFile(A, receipt.displayId);
        assert.equal(download.status, 200, download.text.slice(0, 300));
        assert.equal(
          download.headers['content-disposition'],
          `attachment; filename="${userExportFileName('report', receipt.displayId)}"`,
        );
        const records = recordsOf(download.text);
        assert.equal(
          records.length,
          1,
          'The reader drops blank rows, so it answers the header.',
        );
        assert.equal(
          records[0].length,
          100,
          'The report header holds 100 cells.',
        );
        const lines = download.text.replace(/^\ufeff/, '').split('\r\n');
        assert.equal(
          lines.length,
          3,
          'The report holds the header, the user row, and the end.',
        );
        assert.equal(
          lines[1].split(',').length,
          100,
          'The user row holds 100 cells.',
        );
        assert.match(
          lines[1],
          /^,*$/,
          'The user row holds empty cells for the attributes.',
        );
      },
    );

    await check('S5-B5 no exportable user leaves no job', async () => {
      const jobsBefore = (
        await adminRow(
          'SELECT count(*)::int AS n FROM cc.jobs WHERE customer_id=$1 AND requested_by=ANY($2::uuid[])',
          [customer, made.principals],
        )
      ).n;
      const startsBefore = starts.length;
      // The selection names a user that the person reads but cannot export.
      const unexportableTab = randomUUID();
      await select(scoped, unexportableTab, [echo]);
      const refused = await postExport(scoped, {
        gridId: 'users',
        tabId: unexportableTab,
        purpose: 'edit',
        sort: { field: 'fullName', direction: 'asc' },
        columns: [],
      });
      assert.equal(refused.status, 422, refused.text);
      same(
        refused.answer,
        refusal('nothing-to-export'),
        'No exportable user answers nothing-to-export.',
      );
      // A selection whose users run out between the button click and the export.
      const goneTab = randomUUID();
      await select(scoped, goneTab, [vanishing]);
      await admin(
        'UPDATE cc.users SET org_unit_path=$3 WHERE customer_id=$1 AND user_id=$2',
        [customer, vanishing, outside],
      );
      const emptied = await postExport(scoped, {
        gridId: 'users',
        tabId: goneTab,
        purpose: 'edit',
        sort: { field: 'fullName', direction: 'asc' },
        columns: [],
      });
      assert.equal(emptied.status, 422, emptied.text);
      same(
        emptied.answer,
        refusal('nothing-selected'),
        'An emptied selection answers nothing-selected.',
      );
      const jobsAfter = (
        await adminRow(
          'SELECT count(*)::int AS n FROM cc.jobs WHERE customer_id=$1 AND requested_by=ANY($2::uuid[])',
          [customer, made.principals],
        )
      ).n;
      assert.equal(jobsAfter, jobsBefore);
      assert.equal(starts.length, startsBefore);
    });

    await check(
      'S5-B5 access change one user leaves the access before the step statement',
      async () => {
        const tab = randomUUID();
        await select(moverPerson, tab, [keep, leaver]);
        const response = await postExport(moverPerson, {
          gridId: 'users',
          tabId: tab,
          purpose: 'edit',
          sort: { field: 'fullName', direction: 'asc' },
          columns: [],
        });
        assert.equal(response.status, 201, response.text);
        const receipt = response.answer;
        assert.equal(receipt.rows, 2);
        // After the screen of the frame, the user moves out of the access.
        let moved = false;
        const run = await runFlow(receipt.jobId, async (text, values) => {
          if (
            moved ||
            values.length !== 3 ||
            !text.includes('cc.screen_job_batch_scope')
          )
            return;
          moved = true;
          await admin(
            'UPDATE cc.users SET org_unit_path=$3 WHERE customer_id=$1 AND user_id=$2',
            [customer, leaver, outside],
          );
        });
        assert.equal(
          moved,
          true,
          'The frame screened the batch before the step statement.',
        );
        assert.equal(
          run.finalized.status,
          'completed-with-errors',
          run.finalized.status,
        );
        assert.equal(run.finalized.successCount, 1);
        assert.equal(run.finalized.failureCount, 1);
        const file = await resultsOf(receipt.jobId, run.executionId);
        same(
          file.failure,
          [{ [leaver]: skippedEntry }],
          'The held-back user is one skipped entry.',
        );
        same(
          file.success,
          [{ [keep]: {} }],
          'The kept user is one success entry.',
        );
        assert.equal(file.outputs.rows, 1);
        const download = await userFile(moverPerson, receipt.displayId);
        assert.equal(download.status, 200, download.text.slice(0, 300));
        const [, ...rows] = recordsOf(download.text);
        same(
          rows.map((cells) => cells[1]),
          ['Keep'],
          'The file holds no value of the user that left the access.',
        );
        assert.doesNotMatch(download.text, /Leaver/);
        assert.equal(
          download.text.includes(leaver),
          false,
          'No value of the leaver is in the file.',
        );
        assert.equal(download.text.includes(`${leaver}@example.org`), false);
        const execution = await adminRow(
          'SELECT status,success_count,failure_count FROM cc.job_executions WHERE execution_id=$1',
          [run.executionId],
        );
        same(
          [execution.status, execution.success_count, execution.failure_count],
          ['completed-with-errors', 1, 1],
          'The execution counts one skipped user.',
        );
      },
    );

    let deviceJob;
    let userJob;
    const unknownDisplay = 'EXP-999999999';
    await check('S5-B5 file rule who gets the file', async () => {
      // One completed user export of A with two target OrgUnits.
      const tab = randomUUID();
      await select(A, tab, [alpha, gamma, echo]);
      const response = await postExport(A, {
        gridId: 'users',
        tabId: tab,
        purpose: 'edit',
        sort: { field: 'fullName', direction: 'desc' },
        columns: [],
      });
      assert.equal(response.status, 201, response.text);
      const receipt = response.answer;
      assert.equal(receipt.rows, 3);
      assert.equal(receipt.omittedCount, 0);
      const job = await jobOf(receipt.jobId);
      same(
        job.target_org_unit_paths,
        [inside, second],
        'The export targets both OrgUnits.',
      );
      const userRun = await runFlow(receipt.jobId);
      assert.equal(
        userRun.finalized.status,
        'completed',
        userRun.finalized.status,
      );
      userJob = {
        jobId: receipt.jobId,
        displayId: receipt.displayId,
        executionId: userRun.executionId,
        text: (await userFile(A, receipt.displayId)).text,
      };
      assert.ok(userJob.text.startsWith('\ufeff'));

      // One device export of A with the same two target OrgUnits.
      const devOne = await addDevice(inside);
      const devTwo = await addDevice(second);
      const jobId = randomUUID();
      const madeDevice = await adminRow(
        `SELECT cc.create_export_job($1,$2,$3,$4,'edit','csv','serialNumber','asc','{}',
             $5::jsonb,$6,NULL,5) AS result`,
        [
          A.id,
          1,
          customer,
          jobId,
          JSON.stringify([devOne, devTwo]),
          randomUUID(),
        ],
      );
      assert.equal(madeDevice.result.outcome, 'created');
      const devDisplay = madeDevice.result.receipt.displayId;
      const execId = randomUUID();
      await admin(
        `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
             folder_path,run_subject,status,started_at,finished_at)
           VALUES($1,$2,1,'start',$3,$4,$5,'completed',clock_timestamp(),clock_timestamp())`,
        [execId, jobId, `ur-${execId}`, `${jobId}/${execId}`, A.id],
      );
      await jobStore.writeJson(
        jobConfigPath(jobId),
        {
          type: 'deviceExport',
          jobId,
          customerId: customer,
          createdBy: A.id,
          createdOn: new Date().toISOString(),
          batchSize: 100,
          correlationId: randomUUID(),
          options: { purpose: 'edit', format: 'csv' },
          data: { devices: [devOne, devTwo], recorded: {} },
        },
        JOB_BATCH_INPUT_MAX_BYTES,
      );
      const deviceText = '\ufeffSerial number,Name\nUR device\n';
      await jobStore.write(
        exportPath(jobId, execId),
        Buffer.from(deviceText, 'utf8'),
        1_048_576,
      );
      // A completed export whose job page reads its results file, as the real flow writes it.
      await jobStore.writeJson(
        resultsPath(jobId, execId),
        {
          status: 'completed',
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          success: [],
          failure: [],
          outputs: {
            exportPath: exportPath(jobId, execId),
            sizeBytes: Buffer.byteLength(deviceText, 'utf8'),
            rows: 2,
            columns: 2,
            sheetUrl: null,
          },
        },
        JOB_BATCH_INPUT_MAX_BYTES,
      );
      deviceJob = {
        jobId,
        displayId: devDisplay,
        executionId: execId,
        text: deviceText,
      };

      const notFound = refusal('job-not-found');
      const forbidden = refusal('forbidden');
      for (const [label, caller] of [
        ['A', A],
        ['B', B],
      ]) {
        const user = await userFile(caller, userJob.displayId);
        assert.equal(
          user.status,
          200,
          `${label} user ${user.text.slice(0, 200)}`,
        );
        assert.equal(
          user.headers['content-disposition'],
          `attachment; filename="${userExportFileName('edit', userJob.displayId)}"`,
        );
        assert.equal(user.headers['cache-control'], 'no-store');
        assert.equal(user.text, userJob.text, `${label} user holds the file`);
        const device = await deviceFile(caller, deviceJob.displayId);
        assert.equal(
          device.status,
          200,
          `${label} device ${device.text.slice(0, 200)}`,
        );
        assert.equal(
          device.headers['content-disposition'],
          `attachment; filename="${deviceExportFileName('edit', deviceJob.displayId)}"`,
        );
        assert.equal(device.headers['cache-control'], 'no-store');
        assert.equal(
          device.text,
          deviceJob.text,
          `${label} device holds the file`,
        );
      }
      // C reads one OrgUnit, F reads both without Job Read: both answer 404 as an unknown ID.
      for (const [label, caller] of [
        ['C', C],
        ['F', F],
      ]) {
        for (const [kind, displayId] of [
          ['user', userJob.displayId],
          ['device', deviceJob.displayId],
        ]) {
          const denied =
            kind === 'user'
              ? await userFile(caller, displayId)
              : await deviceFile(caller, displayId);
          const unknown =
            kind === 'user'
              ? await userFile(caller, unknownDisplay)
              : await deviceFile(caller, unknownDisplay);
          assert.equal(denied.status, 404, `${label} ${kind} ${denied.text}`);
          assert.equal(
            denied.text,
            JSON.stringify(notFound),
            `${label} ${kind} body`,
          );
          assert.equal(unknown.status, 404, `${label} ${kind} unknown`);
          assert.equal(
            denied.text,
            unknown.text,
            `${label} ${kind} reads the same as an unknown ID`,
          );
        }
      }
      // C holds Job Read in both targets: the job page of each export shows its file with
      // `canDownload` false, so the 404 above is the file rule and not a hidden job.
      for (const [kind, displayId] of [
        ['user', userJob.displayId],
        ['device', deviceJob.displayId],
      ]) {
        const page = await jobsPage.detail(sessionOf(C), customer, displayId);
        assert.equal(page.displayId, displayId, `C sees the ${kind} job`);
        assert.equal(
          page.exportFile?.name,
          `${kind}s-for-editing-${displayId}.csv`,
          `C ${kind} export file name`,
        );
        assert.equal(
          page.exportFile?.canDownload,
          false,
          `C ${kind} canDownload`,
        );
      }
      // F has no Job Read, so the job page hides both jobs from F.
      for (const displayId of [userJob.displayId, deviceJob.displayId]) {
        await assert.rejects(
          jobsPage.detail(sessionOf(F), customer, displayId),
          (error) => error.getStatus() === 404,
          'F sees no job without Job Read.',
        );
      }
      // D reads Audit alone: 403, the same as an unknown ID, on both routes.
      for (const [kind, displayId] of [
        ['user', userJob.displayId],
        ['device', deviceJob.displayId],
      ]) {
        const denied =
          kind === 'user'
            ? await userFile(D, displayId)
            : await deviceFile(D, displayId);
        const unknown =
          kind === 'user'
            ? await userFile(D, unknownDisplay)
            : await deviceFile(D, unknownDisplay);
        assert.equal(denied.status, 403, `D ${kind} ${denied.text}`);
        if (kind === 'user')
          assert.equal(
            denied.text,
            JSON.stringify(forbidden),
            `D ${kind} body`,
          );
        else
          assert.equal(
            denied.answer?.statusCode ?? denied.status,
            403,
            `D ${kind} body ${denied.text}`,
          );
        assert.equal(unknown.status, 403, `D ${kind} unknown`);
        assert.equal(
          denied.text,
          unknown.text,
          `D ${kind} reads the same as an unknown ID`,
        );
      }
    });

    await check(
      'S5-B5 one type for each route a device EXP ID and a user EXP ID cross as 404',
      async () => {
        assert.ok(userJob && deviceJob, 'The two exports exist.');
        // A device EXP ID on the user route and a user EXP ID on the device route answer 404.
        for (const [route, displayId] of [
          ['user', deviceJob.displayId],
          ['device', userJob.displayId],
        ]) {
          const answer =
            route === 'user'
              ? await userFile(A, displayId)
              : await deviceFile(A, displayId);
          assert.equal(answer.status, 404, `${route} cross ${answer.text}`);
          assert.equal(
            answer.text,
            JSON.stringify(refusal('job-not-found')),
            `${route} cross body`,
          );
        }
      },
    );

    await check(
      'S5-B5 run of another person follows its run subject',
      async () => {
        assert.ok(userJob, 'The user export job of the previous check exists.');
        // A second run of the job, with the access of another person.
        const secondExecution = randomUUID();
        await admin(
          `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
             folder_path,run_subject,status,started_at,finished_at)
           VALUES($1,$2,2,'start',$3,$4,$5,'completed',clock_timestamp(),clock_timestamp())`,
          [
            secondExecution,
            userJob.jobId,
            `ur-${secondExecution}`,
            `${userJob.jobId}/${secondExecution}`,
            B.id,
          ],
        );
        const secondText = '\ufeffUser ID,Name\nsecond run\n';
        await jobStore.write(
          exportPath(userJob.jobId, secondExecution),
          Buffer.from(secondText, 'utf8'),
          1_048_576,
        );
        // A loses the read action in the second target OrgUnit.
        const [{ collection }] = A.roles;
        await admin(
          'DELETE FROM cc.org_unit_collection_entries WHERE collection_id=$1 AND org_unit_id=$2',
          [collection, units[second]],
        );
        await recompute(A);
        const notFound = JSON.stringify(refusal('job-not-found'));
        // The requester gets its own run, and not the run of the other person.
        const own = await userFile(A, userJob.displayId, '?execution=1');
        assert.equal(own.status, 200, own.text.slice(0, 200));
        assert.equal(own.text, userJob.text);
        const other = await userFile(A, userJob.displayId);
        assert.equal(other.status, 404, other.text.slice(0, 200));
        assert.equal(other.text, notFound);
        const missing = await userFile(A, userJob.displayId, '?execution=99');
        assert.equal(missing.status, 409, missing.text);
        assert.equal(missing.text, JSON.stringify(refusal('export-not-ready')));
        // B, who is not the requester and reads both OrgUnits, gets both runs.
        const latest = await userFile(B, userJob.displayId);
        assert.equal(latest.status, 200, latest.text.slice(0, 200));
        assert.equal(latest.text, secondText);
        const earlier = await userFile(B, userJob.displayId, '?execution=1');
        assert.equal(earlier.status, 200, earlier.text.slice(0, 200));
        assert.equal(earlier.text, userJob.text);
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
      // The audit rows refuse every delete, so a replica session removes the rows of this suite.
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
          [made.principals, made.devices],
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
    for (const { name: sequence, last } of numbers)
      await admin(
        'SELECT setval($1::regclass,COALESCE($2::bigint,1),$2::bigint IS NOT NULL)',
        [sequence, last],
      );
    await admin(
      'DELETE FROM cc.user_attribute_categories WHERE schema_id=ANY($1::text[])',
      [made.categories],
    );
    await admin('DELETE FROM cc.devices WHERE device_id=ANY($1::text[])', [
      made.devices,
    ]);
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
    throw new Error(`User export route checks failed: ${failures.join(' | ')}`);
  return results;
}
