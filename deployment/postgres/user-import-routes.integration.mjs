import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, readdir, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import 'reflect-metadata';
import { isDeepStrictEqual } from 'node:util';
import {
  JOB_BATCH_INPUT_MAX_BYTES,
  USER_IMPORT_CONFIRM_PHRASE,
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
  batchPath,
  batchResultsPath,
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
import { userImportApplyJobTypes } from '../../worker/src/user-import-apply-job-types.ts';
import * as batchDouble from '../../libs/google-connection/src/lib/batch-fake.mjs';
import { accountDirectory } from '../../worker/src/user-account-job.fixture.mjs';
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
  const b8Credential = await adminRow(
    `SELECT g.id AS credential,g.envelope,g.delegated_subject
       FROM cc.google_connection c JOIN cc.google_credentials g ON g.id=c.credential_id
      WHERE c.singleton`,
  );
  const b8Envelope = {
    format: 1,
    keyId: 'fixture-key',
    iv: '0123456789abcdef',
    tag: '0123456789abcdefghijkl',
    ciphertext: 'Zml4dHVyZQ',
  };
  if (b8Credential?.envelope === null)
    await admin(
      'UPDATE cc.google_credentials SET envelope=$2::jsonb WHERE id=$1',
      [b8Credential.credential, JSON.stringify(b8Envelope)],
    );
  if (b8Credential?.delegated_subject === null)
    await admin(
      'UPDATE cc.google_credentials SET delegated_subject=$2 WHERE id=$1',
      [b8Credential.credential, 'fixture@example.org'],
    );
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
  const storeFault = { match: null };
  const storeProxy = {
    write: async (path, source, maxBytes) => {
      if (storeFault.match !== null && storeFault.match(path)) {
        storeFault.match = null;
        throw new Error('fixture jobConfig write fault');
      }
      return await jobStore.write(path, source, maxBytes);
    },
    writeJson: async (path, value, maxBytes) => {
      if (storeFault.match !== null && storeFault.match(path)) {
        storeFault.match = null;
        throw new Error('fixture jobConfig write fault');
      }
      return await jobStore.writeJson(path, value, maxBytes);
    },
    openRead: async (path) => await jobStore.openRead(path),
    readJson: async (path, maxBytes) => await jobStore.readJson(path, maxBytes),
    exists: async (path) => await jobStore.exists(path),
  };
  const files = importFiles(artifactDir, (location) =>
    createJobFileStore({ location }),
  );
  const starts = [];
  const startAttempts = [];
  const startFault = { before: null };
  const orchestration = {
    startJobExecution: async (input) => {
      startAttempts.push(input);
      if (startFault.before !== null) await startFault.before(input);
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
    store: async () => storeProxy,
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
    application_name: 'ur-race-api',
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
  const runFlow = async (jobId, options = {}) => {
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
    if (!options.stopAfterSource) {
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
    }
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
  const newCategory = async (label, fields) => {
    const schemaId = `ur-b8-${label}-${randomUUID().slice(0, 8)}`;
    const schemaName = `URB8${label}${tag}`;
    const rows = fields.map((field, index) => ({
      fieldId: `fld-${schemaId}-${index}`,
      fieldName: field.fieldName,
      displayName: field.displayName ?? field.fieldName,
      fieldType: field.fieldType ?? 'STRING',
      multiValued: field.multiValued ?? false,
      indexed: true,
      readAccessType: 'ADMINS_AND_SELF',
      numericIndexingSpec: null,
      holders: 0,
    }));
    const etag = `"ur-b8-${label}-${tag}"`;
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
        `UR B8 ${label}`,
        etag,
        JSON.stringify(rows),
      ],
    );
    return {
      schemaId,
      schemaName,
      displayName: `UR B8 ${label}`,
      etag,
      fields: rows,
      holders: 0,
      readAt: null,
    };
  };
  /** The real worker frame, job type, and Google writer against one directory double. */
  const runApplyFlow = async (jobId, directory) => {
    const clock = directory.clock;
    const correlationId = randomUUID();
    const db = frameDatabase();
    const [definition] = userImportApplyJobTypes({
      database: db,
      credential: {
        open: async () => ({
          subject: 'connection@example.org',
          serviceAccount: {
            client_email: 'fixture@project.iam.gserviceaccount.com',
            private_key: 'synthetic-private-key',
            private_key_id: 'fixture',
          },
        }),
      },
      writer: directory.writer,
      reader: directory.writer,
      cache: { increment: noop, publish: noop },
      now: () => new Date(clock.time),
    });
    assert.ok(definition, 'The worker registers userImportApply.');
    const frame = new JobStepFrame({
      database: db,
      store: jobStore,
      types: new Map([[definition.type, definition]]),
      now: () => new Date(clock.time),
    });
    const call = (step, extra) =>
      frame.run(
        { step, customerId: customer, jobId, correlationId, ...extra },
        AbortSignal.timeout(60_000),
      );
    const begun = await call('begin', {
      kestraExecutionId: `ur-apply-${randomUUID()}`,
    });
    const split = await call('split', { executionId: begun.executionId });
    for (const batch of split.batches)
      await call('updateApiData', {
        executionId: begun.executionId,
        batch,
        attempt: 0,
      });
    let round = 0;
    for (;;) {
      const answer = await call('verifyApiData', {
        executionId: begun.executionId,
        round,
        attempt: 0,
      });
      round += 1;
      if (answer.done) break;
      clock.time += answer.waitSeconds * 1000;
    }
    const finalize = await call('finalize', {
      executionId: begun.executionId,
    });
    return { executionId: begun.executionId, split, finalize, round };
  };
  const makeDirectory = (ids, stateById, hooks = {}) => {
    const directory = accountDirectory(batchDouble, ids, {
      orgUnitPath: inside,
      ...hooks,
    });
    for (const [id, state] of Object.entries(stateById)) {
      const user = directory.users.get(id);
      assert.ok(user, `The directory holds ${id}.`);
      user.orgUnitPath = state.orgUnitPath ?? inside;
      user.suspended = state.suspended ?? false;
      if (state.customSchemas !== undefined)
        user.customSchemas = structuredClone(state.customSchemas);
    }
    return directory;
  };
  const jobDetail = async (who, displayId) =>
    await jobsPage.detail(
      { identity: { id: who.id, permissionVersion: 1 } },
      customer,
      displayId,
    );
  const rowsOf = async (who, displayId, view = 'all', page = 1) =>
    await jobsPage.userImportRows(
      { identity: { id: who.id, permissionVersion: 1 } },
      customer,
      displayId,
      { view, page },
    );
  /** Upload, validate, and return the open plan of one row. */
  const planFor = async (actor, name, options = {}) => {
    const user = await addUser({
      full_name: name,
      ...(options.user ?? {}),
    });
    const row = options.row
      ? options.row(user)
      : {
          userId: user,
          name,
          email: `${user}@example.org`,
          path: options.path ?? inside,
          ...(options.newStatus === undefined
            ? { newStatus: 'SUSPENDED' }
            : options.newStatus === null
              ? {}
              : { newStatus: options.newStatus }),
        };
    const csv = options.categories
      ? await csvWith([row], options.categories)
      : await csvFor([row]);
    const uploaded = await upload(actor, csv);
    assert.equal(uploaded.status, 201, uploaded.text);
    await runFlow(uploaded.answer.jobId);
    const proposed = await report(actor, uploaded.answer.displayId, 'proposed');
    assert.equal(proposed.status, 200, proposed.text);
    assert.ok(proposed.answer.plan, 'The validation holds a plan.');
    return {
      user,
      jobId: uploaded.answer.jobId,
      displayId: uploaded.answer.displayId,
      plan: proposed.answer.plan,
    };
  };
  const linkedApplyJobs = async (planJobId, activeOnly = true) =>
    await admin(
      `SELECT j.job_id,j.display_id,j.status,j.deleted_at
         FROM cc.jobs j JOIN cc.import_plans p ON p.apply_job_id=j.job_id
        WHERE p.job_id=$1${activeOnly ? ' AND p.deleted_at IS NULL AND j.deleted_at IS NULL' : ''}`,
      [planJobId],
    );
  const applyJobCount = async (who) =>
    (
      await adminRow(
        `SELECT count(*)::int AS n FROM cc.jobs
          WHERE requested_by=$1 AND type='userImportApply'`,
        [who.id],
      )
    ).n;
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
  const csvWith = async (rows, categories = []) => {
    const writer = createCsvWriter();
    const columns = userEditColumns(categories);
    let text = writer.start() + writer.row(columns.map(({ header }) => header));
    for (const input of rows) {
      const alternate = input.newStatus === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
      const attributes = Object.entries(input.attributes ?? {});
      const checksum = await userEditRowChecksum({
        userId: userEditUserIdCell(input.userId),
        newStatus: alternate,
        orgUnitPath: input.path ?? '',
        attributes,
      });
      const values = {
        userId: userEditUserIdCell(input.userId),
        name: input.name ?? 'UR File Name',
        primaryEmail: input.email ?? 'ur.file@example.org',
        currentStatus: input.status ?? 'ACTIVE',
        newStatus: input.newStatus ?? '',
        orgUnitPath: input.path ?? '',
        checksum,
        ...Object.fromEntries(attributes),
      };
      text += writer.row(columns.map(({ key }) => values[key] ?? ''));
    }
    return text;
  };
  const csvFor = (rows) => csvWith(rows);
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
  let b8;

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

    await check(
      'S5-B8 apply through the edge writes each user once and reconciles the job, rows, and not-run counts',
      async () => {
        const cat = await newCategory('A', [
          { fieldName: 'Club', multiValued: true },
          { fieldName: 'Room' },
        ]);
        const target = `${inside}/Next`;
        units[target] = `ur-${randomUUID().slice(0, 12)}`;
        made.units.push(units[target]);
        await admin(
          `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'UR')`,
          [customer, units[target], target],
        );
        const actor = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside, target],
            },
          ],
        });
        const suspendUser = await addUser({ full_name: 'Sus Pend' });
        const reactivateUser = await addUser({
          suspended: true,
          full_name: 'Re Activate',
        });
        const moveUser = await addUser({ full_name: 'Move Me' });
        const listUser = await addUser({
          full_name: 'List Me',
          custom_schemas: {
            [cat.schemaName]: { Club: ['Chess', 'Art'], Room: 'R1' },
          },
        });
        const clearUser = await addUser({
          full_name: 'Clear Me',
          custom_schemas: { [cat.schemaName]: { Room: 'R4' } },
        });
        const dropUser = await addUser({ full_name: 'Drop Me' });
        const csv = await csvWith(
          [
            {
              userId: suspendUser,
              name: 'Sus Pend',
              email: `${suspendUser}@example.org`,
              path: inside,
              newStatus: 'SUSPENDED',
            },
            {
              userId: reactivateUser,
              name: 'Re Activate',
              email: `${reactivateUser}@example.org`,
              path: inside,
              status: 'SUSPENDED',
              newStatus: 'ACTIVE',
            },
            {
              userId: moveUser,
              name: 'Move Me',
              email: `${moveUser}@example.org`,
              path: target,
            },
            {
              userId: listUser,
              name: 'List Me',
              email: `${listUser}@example.org`,
              path: inside,
              attributes: { [`${cat.schemaName}.Club`]: 'Robotics\nChess' },
            },
            {
              userId: clearUser,
              name: 'Clear Me',
              email: `${clearUser}@example.org`,
              path: inside,
              attributes: { [`${cat.schemaName}.Room`]: '[clear]' },
            },
            {
              userId: dropUser,
              name: 'Drop Me',
              email: `${dropUser}@example.org`,
              path: inside,
              newStatus: 'SUSPENDED',
            },
          ],
          [cat],
        );
        const uploaded = await upload(actor, csv);
        assert.equal(uploaded.status, 201, uploaded.text);
        const validationJob = uploaded.answer.jobId;
        const displayId = uploaded.answer.displayId;
        await runFlow(validationJob);
        const proposed = await report(actor, displayId, 'proposed');
        assert.equal(proposed.status, 200, proposed.text);
        const plan = proposed.answer.plan;
        assert.ok(plan, 'The validation holds an open plan.');
        assert.equal(proposed.answer.counts.proposed, 6);
        assert.ok(proposed.answer.summary.suspensions > 0);
        // Move one validated row out of scope before Execute: its row does not run.
        await admin(
          'UPDATE cc.users SET org_unit_path=$1 WHERE customer_id=$2 AND user_id=$3',
          [staff, customer, dropUser],
        );
        const body = {
          planId: plan.planId,
          planRevision: plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        };
        const startsBefore = starts.length;
        const answered = await execute(actor, displayId, body);
        assert.equal(answered.status, 200, answered.text);
        assert.equal(answered.answer.receipt.action, 'apply-user-import');
        assert.equal(answered.answer.receipt.status, 'accepted');
        assert.equal(answered.answer.receipt.userCount, 5);
        assert.equal(answered.answer.notRunCount, 1);
        assert.equal(starts.length, startsBefore + 1);
        const changeJob = answered.answer.receipt.jobId;
        const changeRow = await jobOf(changeJob);
        assert.equal(changeRow.type, 'userImportApply');
        assert.equal(changeRow.action, 'apply-user-import');
        assert.equal(changeRow.requested_by, actor.id);
        const config = await configOf(changeJob);
        assert.equal(config.type, 'userImportApply');
        assert.equal(config.data.users.length, 5);
        const importUsers = await jobStore.readJson(
          importUsersPath(changeJob),
          JOB_BATCH_INPUT_MAX_BYTES,
        );
        assert.equal(importUsers.users.length, 5);
        assert.equal(importUsers.notRun, 1);
        const importNotRun = await jobStore.readJson(
          importNotRunPath(changeJob),
          JOB_BATCH_INPUT_MAX_BYTES,
        );
        same(
          importNotRun.rows,
          [{ batch: 0, row: 7, reason: 'changed-after-validation' }],
          'The not-run file names only the dropped row.',
        );
        assert.equal(JSON.stringify(importNotRun).includes(dropUser), false);
        assert.equal(
          config.data.users.some((item) => dropUser in item),
          false,
        );

        const directory = makeDirectory(
          [suspendUser, reactivateUser, moveUser, listUser, clearUser],
          {
            [suspendUser]: { orgUnitPath: inside, suspended: false },
            [reactivateUser]: { orgUnitPath: inside, suspended: true },
            [moveUser]: { orgUnitPath: inside, suspended: false },
            [listUser]: {
              orgUnitPath: inside,
              suspended: false,
              customSchemas: {
                [cat.schemaName]: { Club: ['Chess', 'Art'], Room: 'R1' },
              },
            },
            [clearUser]: {
              orgUnitPath: inside,
              suspended: false,
              customSchemas: { [cat.schemaName]: { Room: 'R4' } },
            },
          },
        );
        const applied = await runApplyFlow(changeJob, directory);
        const appliedResults =
          applied.finalize.failureCount > 0
            ? await jobStore
                .readJson(
                  batchResultsPath(
                    changeJob,
                    applied.executionId,
                    'updateApiData',
                    0,
                  ),
                  JOB_BATCH_INPUT_MAX_BYTES,
                )
                .catch(() => null)
            : null;
        assert.equal(
          applied.finalize.status,
          'completed',
          JSON.stringify(appliedResults).slice(0, 2500),
        );
        assert.equal(applied.finalize.successCount, 5);
        assert.equal(applied.finalize.failureCount, 0);
        const writes = directory.writes();
        assert.equal(writes.length, 5, JSON.stringify(writes));
        const writeOf = new Map(writes.map((part) => [part.key, part]));
        assert.equal(writeOf.size, 5, 'One write per user.');
        same(writeOf.get(suspendUser).method, 'PATCH');
        same(
          writeOf.get(suspendUser).path,
          `/admin/directory/v1/users/${suspendUser}`,
        );
        same(writeOf.get(suspendUser).body, { suspended: true });
        same(writeOf.get(reactivateUser).body, { suspended: false });
        same(writeOf.get(moveUser).body, { orgUnitPath: target });
        same(writeOf.get(listUser).body, {
          customSchemas: {
            [cat.schemaName]: { Club: [{ value: 'Robotics' }, 'Chess'] },
          },
        });
        same(writeOf.get(clearUser).method, 'PUT');
        same(writeOf.get(clearUser).body, {
          customSchemas: { [cat.schemaName]: { Room: null } },
        });

        const rowsPage = await rowsOf(actor, changeRow.display_id);
        assert.equal(rowsPage.view, 'all');
        assert.equal(rowsPage.total, 5);
        assert.equal(rowsPage.totals.users.all, 5);
        assert.equal(rowsPage.totals.users.succeeded, 5);
        assert.equal(rowsPage.totals.changes.all, 5);
        assert.equal(rowsPage.totals.changes.succeeded, 5);
        assert.equal(rowsPage.rows.length, 5);
        same(
          rowsPage.rows.map((row) => row.userId).sort(),
          [suspendUser, reactivateUser, moveUser, listUser, clearUser].sort(),
        );
        const detail = await jobDetail(actor, displayId);
        assert.equal(detail.plan.state, 'executed');
        assert.equal(detail.planJobs.length, 1);
        assert.equal(detail.planJobs[0].displayId, changeRow.display_id);
        assert.equal(detail.executionCounts.succeeded, 5);
        assert.equal(detail.executionCounts.notRun, 1);
        const changeDetail = await jobDetail(actor, changeRow.display_id);
        assert.equal(changeDetail.action, 'apply-user-import');
        assert.equal(changeDetail.importDisplayId, displayId);
        assert.equal(JSON.stringify(changeDetail).includes('notRun'), false);
        const notRunView = await report(actor, displayId, 'not-run');
        assert.equal(notRunView.status, 200, notRunView.text);
        assert.equal(notRunView.answer.total, 1);
        assert.equal(notRunView.answer.rows.length, 1);
        assert.equal(notRunView.answer.rows[0].userId, dropUser);
        assert.equal(
          notRunView.answer.rows[0].notRun?.reason,
          'changed-after-validation',
        );
        // The database rows carry the applied values.
        const stored = await adminRow(
          'SELECT suspended, org_unit_path, custom_schemas FROM cc.users WHERE user_id=$1',
          [listUser],
        );
        same(stored.custom_schemas[cat.schemaName].Club, [
          { value: 'Robotics' },
          'Chess',
        ]);
        const clearedRow = await adminRow(
          'SELECT custom_schemas FROM cc.users WHERE user_id=$1',
          [clearUser],
        );
        assert.equal(
          clearedRow.custom_schemas[cat.schemaName]?.Room,
          undefined,
        );
        const movedRow = await adminRow(
          'SELECT org_unit_path FROM cc.users WHERE user_id=$1',
          [moveUser],
        );
        assert.equal(movedRow.org_unit_path, target);
        b8 = {
          cat,
          target,
          actor,
          displayId,
          validationJob,
          changeJob,
          changeDisplayId: changeRow.display_id,
          suspendUser,
          reactivateUser,
          moveUser,
          listUser,
          clearUser,
          dropUser,
        };
      },
    );

    await check(
      'S5-B8 compare drops changed, in-place, mixed, moved, removed, and archived rows and refuses a changed category',
      async () => {
        const catUsed = await newCategory('C', [
          { fieldName: 'Room' },
          { fieldName: 'Site' },
        ]);
        const catUnused = await newCategory('U', [{ fieldName: 'Other' }]);
        const target = `${inside}/Cmp`;
        units[target] = `ur-${randomUUID().slice(0, 12)}`;
        made.units.push(units[target]);
        await admin(
          `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'UR')`,
          [customer, units[target], target],
        );
        const actor = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside, staff, target],
            },
          ],
        });
        const schemasOf = (value) =>
          JSON.stringify({ [catUsed.schemaName]: value });
        const changedField = await addUser({
          full_name: 'Changed Field',
          custom_schemas: { [catUsed.schemaName]: { Room: 'R1' } },
        });
        const valueInPlace = await addUser({
          full_name: 'Value In Place',
          custom_schemas: { [catUsed.schemaName]: { Room: 'P1' } },
        });
        const mixed = await addUser({
          full_name: 'Mixed Row',
          custom_schemas: {
            [catUsed.schemaName]: { Room: 'M1', Site: 'S1' },
          },
        });
        const moved = await addUser({ full_name: 'Moved Row' });
        const removed = await addUser({ full_name: 'Removed Row' });
        const archived = await addUser({
          full_name: 'Archived Row',
          archived: true,
          custom_schemas: { [catUsed.schemaName]: { Room: 'A1' } },
        });
        const control = await addUser({ full_name: 'Control Row' });
        const csv = await csvWith(
          [
            {
              userId: changedField,
              name: 'Changed Field',
              email: `${changedField}@example.org`,
              path: inside,
              attributes: { [`${catUsed.schemaName}.Room`]: 'R2' },
            },
            {
              userId: valueInPlace,
              name: 'Value In Place',
              email: `${valueInPlace}@example.org`,
              path: inside,
              attributes: { [`${catUsed.schemaName}.Room`]: 'P2' },
            },
            {
              userId: mixed,
              name: 'Mixed Row',
              email: `${mixed}@example.org`,
              path: inside,
              attributes: {
                [`${catUsed.schemaName}.Room`]: 'M2',
                [`${catUsed.schemaName}.Site`]: 'S2',
              },
            },
            {
              userId: moved,
              name: 'Moved Row',
              email: `${moved}@example.org`,
              path: target,
            },
            {
              userId: removed,
              name: 'Removed Row',
              email: `${removed}@example.org`,
              path: inside,
              newStatus: 'SUSPENDED',
            },
            {
              userId: archived,
              name: 'Archived Row',
              email: `${archived}@example.org`,
              path: inside,
              attributes: { [`${catUsed.schemaName}.Room`]: 'A2' },
            },
            {
              userId: control,
              name: 'Control Row',
              email: `${control}@example.org`,
              path: inside,
              newStatus: 'SUSPENDED',
            },
          ],
          [catUsed],
        );
        const uploaded = await upload(actor, csv);
        assert.equal(uploaded.status, 201, uploaded.text);
        const validationJob = uploaded.answer.jobId;
        const displayId = uploaded.answer.displayId;
        await runFlow(validationJob);
        const proposed = await report(actor, displayId, 'proposed');
        assert.equal(proposed.status, 200, proposed.text);
        assert.equal(proposed.answer.counts.proposed, 7);
        assert.equal(proposed.answer.summary.suspensions, 2);
        assert.equal(proposed.answer.counts.rejected, 0);
        const plan = proposed.answer.plan;
        assert.ok(plan, 'The validation holds a plan.');
        // Between validation and Execute: values change, fill, move, remove, and an unused
        // category changes its etag.
        await admin(
          'UPDATE cc.users SET custom_schemas=$3::jsonb WHERE customer_id=$1 AND user_id=$2',
          [customer, changedField, schemasOf({ Room: 'R3' })],
        );
        await admin(
          'UPDATE cc.users SET custom_schemas=$3::jsonb WHERE customer_id=$1 AND user_id=$2',
          [customer, valueInPlace, schemasOf({ Room: 'P2' })],
        );
        await admin(
          'UPDATE cc.users SET custom_schemas=$3::jsonb WHERE customer_id=$1 AND user_id=$2',
          [customer, mixed, schemasOf({ Room: 'M2', Site: 'S1' })],
        );
        await admin(
          'UPDATE cc.users SET org_unit_path=$2, full_name=$3, primary_email=$4, custom_schemas=$5::jsonb WHERE customer_id=$1 AND user_id=$6',
          [
            customer,
            staff,
            'Moved Hidden Name',
            `hidden-${moved}@example.org`,
            schemasOf({ Room: 'MV3' }),
            moved,
          ],
        );
        await admin(
          'UPDATE cc.users SET removed_at=clock_timestamp() WHERE customer_id=$1 AND user_id=$2',
          [customer, removed],
        );
        await admin(
          'UPDATE cc.user_attribute_categories SET etag=$3 WHERE customer_id=$1 AND schema_id=$2',
          [customer, catUnused.schemaId, '"etag-unused-2"'],
        );
        const startsBefore = starts.length;
        const filesBefore = await filesUnder();
        const answered = await execute(actor, displayId, {
          planId: plan.planId,
          planRevision: plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        });
        assert.equal(answered.status, 200, answered.text);
        assert.equal(answered.answer.receipt.userCount, 3);
        assert.equal(answered.answer.notRunCount, 4);
        assert.equal(starts.length, startsBefore + 1);
        const changeJob = answered.answer.receipt.jobId;
        const changeRow = await jobOf(changeJob);
        const configText = JSON.stringify(await configOf(changeJob));
        const usersFile = await jobStore.readJson(
          importUsersPath(changeJob),
          JOB_BATCH_INPUT_MAX_BYTES,
        );
        const notRunFile = await jobStore.readJson(
          importNotRunPath(changeJob),
          JOB_BATCH_INPUT_MAX_BYTES,
        );
        assert.equal(usersFile.notRun, 5);
        same(
          notRunFile.rows,
          [
            { batch: 0, row: 2, reason: 'changed-after-validation' },
            { batch: 0, row: 3, reason: 'no-change-needed' },
            { batch: 0, row: 5, reason: 'changed-after-validation' },
            { batch: 0, row: 6, reason: 'changed-after-validation' },
          ],
          'The not-run file names the four rows in file order.',
        );
        assert.equal(starts.at(-1).jobId, changeJob);
        const serializedFiles = JSON.stringify({
          config: configText,
          users: usersFile,
          notRun: notRunFile,
        });
        // A running user's validated value is the control for every hidden-value search.
        assert.ok(serializedFiles.includes(control));
        for (const hidden of [
          staff,
          'Moved Hidden Name',
          `hidden-${moved}@example.org`,
          'MV3',
          'R3',
        ])
          assert.equal(
            serializedFiles.includes(hidden),
            false,
            `The job files hold the hidden value ${hidden}.`,
          );
        assert.equal(JSON.stringify(answered.answer).includes(staff), false);
        assert.equal(JSON.stringify(answered.answer).includes('MV3'), false);
        const notRunView = await report(actor, displayId, 'not-run');
        assert.equal(notRunView.status, 200, notRunView.text);
        assert.equal(notRunView.answer.total, 4);
        const byRow = new Map(
          notRunView.answer.rows.map((row) => [row.row, row]),
        );
        same(byRow.get(2).notRun.reason, 'changed-after-validation');
        same(byRow.get(3).notRun.reason, 'no-change-needed');
        same(byRow.get(5).notRun.reason, 'changed-after-validation');
        same(byRow.get(6).notRun.reason, 'changed-after-validation');
        for (const rowNumber of [2, 5, 6]) {
          const row = byRow.get(rowNumber);
          same(row.reasons, [], `Row ${rowNumber} keeps no rejection reasons.`);
          same(row.warnings, [], `Row ${rowNumber} keeps no warnings.`);
          assert.equal(row.googleRole, null);
          assert.equal(row.changes.length, 1);
        }
        same(byRow.get(5).changes[0], {
          type: 'org-unit',
          currentValue: inside,
          newValue: target,
        });
        same(byRow.get(6).changes[0], {
          type: 'status',
          currentValue: 'active',
          newValue: 'suspended',
        });
        same(byRow.get(2).changes[0], {
          type: 'attribute',
          attribute: `attr:${catUsed.schemaName}.Room`,
          label: 'Room',
          currentValue: 'R1',
          newValue: 'R2',
        });
        const notRunText = JSON.stringify(notRunView.answer);
        for (const hidden of [
          staff,
          'Moved Hidden Name',
          `hidden-${moved}@example.org`,
          'MV3',
          'R3',
        ])
          assert.equal(
            notRunText.includes(hidden),
            false,
            `The not-run view holds the hidden value ${hidden}.`,
          );

        // The three open changes reach Google alone.
        const directory = makeDirectory([mixed, archived, control], {
          [mixed]: {
            orgUnitPath: inside,
            suspended: false,
            customSchemas: {
              [catUsed.schemaName]: { Room: 'M2', Site: 'S1' },
            },
          },
          [archived]: {
            orgUnitPath: inside,
            suspended: true,
            customSchemas: { [catUsed.schemaName]: { Room: 'A1' } },
          },
          [control]: { orgUnitPath: inside, suspended: false },
        });
        const applied = await runApplyFlow(changeJob, directory);
        assert.equal(applied.finalize.status, 'completed');
        assert.equal(applied.finalize.successCount, 3);
        assert.equal(applied.finalize.failureCount, 0);
        const writes = directory.writes();
        assert.equal(writes.length, 3);
        const writeOf = new Map(writes.map((part) => [part.key, part]));
        same(writeOf.get(mixed).body, {
          customSchemas: { [catUsed.schemaName]: { Site: 'S2' } },
        });
        same(writeOf.get(archived).body, {
          customSchemas: { [catUsed.schemaName]: { Room: 'A2' } },
        });
        same(writeOf.get(control).body, { suspended: true });
        const rowsPage = await rowsOf(actor, changeRow.display_id);
        assert.equal(rowsPage.totals.users.succeeded, 3);
        assert.equal(rowsPage.totals.changes.succeeded, 3);

        // A changed used category refuses Execute before any file or job row.
        const categoryUser = await addUser({
          full_name: 'Category Row',
          custom_schemas: { [catUsed.schemaName]: { Room: 'K1' } },
        });
        const categoryCsv = await csvWith(
          [
            {
              userId: categoryUser,
              name: 'Category Row',
              email: `${categoryUser}@example.org`,
              path: inside,
              attributes: { [`${catUsed.schemaName}.Room`]: 'K2' },
            },
          ],
          [catUsed],
        );
        const categoryUpload = await upload(actor, categoryCsv);
        assert.equal(categoryUpload.status, 201, categoryUpload.text);
        await runFlow(categoryUpload.answer.jobId);
        const categoryProposed = await report(
          actor,
          categoryUpload.answer.displayId,
          'proposed',
        );
        assert.equal(categoryProposed.status, 200, categoryProposed.text);
        await admin(
          'UPDATE cc.user_attribute_categories SET etag=$3 WHERE customer_id=$1 AND schema_id=$2',
          [customer, catUsed.schemaId, '"etag-used-2"'],
        );
        const filesBeforeRefusal = await filesUnder();
        const startsBeforeRefusal = starts.length;
        const refused = await execute(actor, categoryUpload.answer.displayId, {
          planId: categoryProposed.answer.plan.planId,
          planRevision: categoryProposed.answer.plan.revision,
          typedPhrase: null,
        });
        assert.equal(refused.status, 409, refused.text);
        assert.equal(refused.answer.reason, 'category-changed');
        same(
          await filesUnder(),
          filesBeforeRefusal,
          'A changed category writes no file.',
        );
        assert.equal(starts.length, startsBeforeRefusal);
        const stillOpen = await report(
          actor,
          categoryUpload.answer.displayId,
          'proposed',
        );
        assert.equal(stillOpen.status, 200, stillOpen.text);
        assert.equal(stillOpen.answer.plan.state, 'open');
        assert.equal(stillOpen.answer.plan.revision, 1);

        // A category cache write that commits between the compare and the write transaction
        // still refuses Execute: the category test runs under the category lock.
        await admin(
          'UPDATE cc.user_attribute_categories SET etag=$3 WHERE customer_id=$1 AND schema_id=$2',
          [customer, catUsed.schemaId, catUsed.etag],
        );
        const lockUser = await addUser({
          full_name: 'Lock Row',
          custom_schemas: { [catUsed.schemaName]: { Room: 'L1' } },
        });
        const lockCsv = await csvWith(
          [
            {
              userId: lockUser,
              name: 'Lock Row',
              email: `${lockUser}@example.org`,
              path: inside,
              attributes: { [`${catUsed.schemaName}.Room`]: 'L2' },
            },
          ],
          [catUsed],
        );
        const lockUpload = await upload(actor, lockCsv);
        assert.equal(lockUpload.status, 201, lockUpload.text);
        await runFlow(lockUpload.answer.jobId);
        const lockProposed = await report(
          actor,
          lockUpload.answer.displayId,
          'proposed',
        );
        assert.equal(lockProposed.status, 200, lockProposed.text);

        const lockStartsBefore = starts.length;
        const holder = await connect('postgres', 'cc-app');
        try {
          await holder.query('BEGIN');
          await holder.query(
            `SELECT pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext($1))`,
            [customer],
          );
          const pending = execute(actor, lockUpload.answer.displayId, {
            planId: lockProposed.answer.plan.planId,
            planRevision: lockProposed.answer.plan.revision,
            typedPhrase: null,
          });
          let blocked = false;
          for (let attempt = 0; attempt < 400 && !blocked; attempt += 1) {
            const row = await holder.query(
              `SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted`,
            );
            blocked = row.rows[0].n > 0;
            if (!blocked)
              await new Promise((resolve) => setTimeout(resolve, 10));
          }
          assert.ok(
            blocked,
            'Execute waits on the category lock in its write transaction.',
          );
          await holder.query(
            'UPDATE cc.user_attribute_categories SET etag=$3 WHERE customer_id=$1 AND schema_id=$2',
            [customer, catUsed.schemaId, '"etag-lock-2"'],
          );
          await holder.query('COMMIT');
          const locked = await pending;
          assert.equal(locked.status, 409, locked.text);
          assert.equal(locked.answer.reason, 'category-changed');
          assert.equal(starts.length, lockStartsBefore);
          const openAfterLock = await report(
            actor,
            lockUpload.answer.displayId,
            'proposed',
          );
          assert.equal(openAfterLock.status, 200, openAfterLock.text);
          assert.equal(openAfterLock.answer.plan.state, 'open');
          assert.equal(openAfterLock.answer.plan.revision, 1);
        } finally {
          await close(holder);
          await admin(
            'UPDATE cc.user_attribute_categories SET etag=$3 WHERE customer_id=$1 AND schema_id=$2',
            [customer, catUsed.schemaId, catUsed.etag],
          );
        }
      },
    );

    await check(
      'S5-B8 compare a moved user outside coverage with the proposed value already in place reads changed-after-validation',
      async () => {
        const cat = await newCategory('O', [{ fieldName: 'Room' }]);
        const actor = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside],
            },
          ],
        });
        const outside = await addUser({
          full_name: 'Outside Moved',
          custom_schemas: { [cat.schemaName]: { Room: 'X1' } },
        });
        const control = await addUser({
          full_name: 'Outside Control',
          custom_schemas: { [cat.schemaName]: { Room: 'C1' } },
        });
        const csv = await csvWith(
          [
            {
              userId: outside,
              name: 'Outside Moved',
              email: `${outside}@example.org`,
              path: inside,
              attributes: { [`${cat.schemaName}.Room`]: 'X2' },
            },
            {
              userId: control,
              name: 'Outside Control',
              email: `${control}@example.org`,
              path: inside,
              attributes: { [`${cat.schemaName}.Room`]: 'C2' },
            },
          ],
          [cat],
        );
        const uploaded = await upload(actor, csv);
        assert.equal(uploaded.status, 201, uploaded.text);
        await runFlow(uploaded.answer.jobId);
        const proposed = await report(
          actor,
          uploaded.answer.displayId,
          'proposed',
        );
        assert.equal(proposed.status, 200, proposed.text);
        // The user leaves actor coverage and already holds the proposed value.
        await admin(
          `UPDATE cc.users
              SET org_unit_path=$2,full_name=$3,primary_email=$4,custom_schemas=$5::jsonb
            WHERE customer_id=$1 AND user_id=$6`,
          [
            customer,
            staff,
            'Outside Hidden Name',
            `hidden-${outside}@example.org`,
            JSON.stringify({ [cat.schemaName]: { Room: 'X2' } }),
            outside,
          ],
        );
        const logStart = logs.length;
        const startsBefore = starts.length;
        const answered = await execute(actor, uploaded.answer.displayId, {
          planId: proposed.answer.plan.planId,
          planRevision: proposed.answer.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        });
        assert.equal(answered.status, 200, answered.text);
        assert.equal(answered.answer.receipt.userCount, 1);
        assert.equal(answered.answer.notRunCount, 1);
        assert.equal(starts.length, startsBefore + 1);
        const changeJob = answered.answer.receipt.jobId;
        const changeRow = await jobOf(changeJob);
        const config = await configOf(changeJob);
        const usersFile = await jobStore.readJson(
          importUsersPath(changeJob),
          JOB_BATCH_INPUT_MAX_BYTES,
        );
        const notRunFile = await jobStore.readJson(
          importNotRunPath(changeJob),
          JOB_BATCH_INPUT_MAX_BYTES,
        );
        assert.equal(usersFile.notRun, 1);
        same(
          notRunFile.rows,
          [{ batch: 0, row: 2, reason: 'changed-after-validation' }],
          'The moved row stays out in file order.',
        );
        const detail = await jobDetail(actor, changeRow.display_id);
        const page = await rowsOf(actor, changeRow.display_id);
        assert.equal(page.rows.length, 1);
        assert.equal(page.rows[0].userId, control);
        const detailText = JSON.stringify(detail);
        const pageText = JSON.stringify(page);
        assert.equal(
          detail.displayId,
          answered.answer.receipt.displayId,
          'The job detail names the change job.',
        );
        assert.ok(
          detailText.includes(answered.answer.receipt.displayId),
          'The change job display ID appears in the job detail.',
        );
        assert.ok(
          pageText.includes(control),
          'The running user ID appears in the rows answer.',
        );
        const changeText = JSON.stringify({
          answered: answered.answer,
          config,
          usersFile,
          notRunFile,
          detail,
          page,
        });
        assert.ok(
          changeText.includes(control),
          'The running control appears in the change job.',
        );
        for (const hidden of [
          staff,
          'Outside Hidden Name',
          `hidden-${outside}@example.org`,
          'X2',
        ])
          assert.equal(
            changeText.includes(hidden),
            false,
            `The change job holds the hidden value ${hidden}.`,
          );
        const logWindow = logs.slice(logStart).join('\n');
        for (const hidden of [
          staff,
          'Outside Hidden Name',
          `hidden-${outside}@example.org`,
          'X2',
        ])
          assert.equal(
            logWindow.includes(hidden),
            false,
            `The captured logs hold the hidden value ${hidden}.`,
          );
        const notRunView = await report(
          actor,
          uploaded.answer.displayId,
          'not-run',
        );
        assert.equal(notRunView.status, 200, notRunView.text);
        assert.equal(notRunView.answer.total, 1);
        const row = notRunView.answer.rows[0];
        assert.equal(row.row, 2);
        same(row.notRun.reason, 'changed-after-validation');
        same(row.changes[0], {
          type: 'attribute',
          attribute: `attr:${cat.schemaName}.Room`,
          label: 'Room',
          currentValue: 'X1',
          newValue: 'X2',
        });
        for (const hidden of [
          staff,
          'Outside Hidden Name',
          `hidden-${outside}@example.org`,
        ])
          assert.equal(
            notRunView.text.includes(hidden),
            false,
            `The not-run view holds the hidden value ${hidden}.`,
          );
      },
    );

    await check(
      'S5-B8 omitted counts do not appear in the change job answers of a job reader',
      async () => {
        const running = await addUser({ full_name: 'Reader Run' });
        const omitted = [];
        for (let index = 0; index < 9; index += 1) {
          const id = await addUser({
            full_name: `Reader Omit ${index}`,
            org_unit_path: staff,
          });
          omitted.push(id);
        }
        const actor = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside, staff],
            },
          ],
        });
        const csv = await csvFor([
          {
            userId: running,
            name: 'Reader Run',
            email: `${running}@example.org`,
            path: inside,
            newStatus: 'SUSPENDED',
          },
          ...omitted.map((id, index) => ({
            userId: id,
            name: `Reader Omit ${index}`,
            email: `${id}@example.org`,
            path: staff,
            newStatus: 'SUSPENDED',
          })),
        ]);
        const uploaded = await upload(actor, csv);
        assert.equal(uploaded.status, 201, uploaded.text);
        await runFlow(uploaded.answer.jobId);
        const proposed = await report(
          actor,
          uploaded.answer.displayId,
          'proposed',
        );
        assert.equal(proposed.status, 200, proposed.text);
        for (const id of omitted)
          await admin(
            'UPDATE cc.users SET org_unit_path=$1 WHERE customer_id=$2 AND user_id=$3',
            [last, customer, id],
          );
        const startsBefore = starts.length;
        const answered = await execute(actor, uploaded.answer.displayId, {
          planId: proposed.answer.plan.planId,
          planRevision: proposed.answer.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        });
        assert.equal(answered.status, 200, answered.text);
        assert.equal(answered.answer.receipt.userCount, 1);
        assert.equal(answered.answer.notRunCount, 9);
        assert.equal(starts.length, startsBefore + 1);
        const changeDisplayId = answered.answer.receipt.displayId;
        const reader = await person({
          platform: ['jobs:read'],
          roles: [{ actions: ['users:read'], paths: [inside] }],
        });
        const reportRefused = await report(
          reader,
          uploaded.answer.displayId,
          'not-run',
        );
        assert.equal(reportRefused.status, 404, reportRefused.text);
        const rejectedRefused = await rejectedFile(
          reader,
          uploaded.answer.displayId,
        );
        assert.equal(rejectedRefused.status, 404, rejectedRefused.text);
        const detail = await jobDetail(reader, changeDisplayId);
        const page = await rowsOf(reader, changeDisplayId);
        const detailText = JSON.stringify(detail);
        const pageText = JSON.stringify(page);
        const bodies = {
          report: reportRefused.text,
          rejected: rejectedRefused.text,
          detail: detailText,
          rows: pageText,
        };
        assert.ok(
          `${detailText}${pageText}`.includes(running),
          'The control running user appears in the job answers.',
        );
        for (const [name, text] of Object.entries(bodies)) {
          for (const id of omitted)
            assert.equal(
              text.includes(id),
              false,
              `An omitted ID appears in the ${name} body.`,
            );
          for (let index = 0; index < 9; index += 1)
            assert.equal(
              text.includes(`Reader Omit ${index}`),
              false,
              `An omitted name appears in the ${name} body.`,
            );
          for (const hidden of [last, staff, 'changed-after-validation'])
            assert.equal(
              text.includes(hidden),
              false,
              `The hidden ${hidden} appears in the ${name} body.`,
            );
        }
        const numbersOf = (value) => {
          const numbers = [];
          const walk = (item) => {
            if (typeof item === 'number') numbers.push(item);
            else if (Array.isArray(item)) for (const child of item) walk(child);
            else if (item !== null && typeof item === 'object')
              for (const child of Object.values(item)) walk(child);
          };
          walk(value);
          return numbers;
        };
        const detailNumbers = numbersOf(detail);
        const pageNumbers = numbersOf(page);
        assert.equal(
          detailNumbers.includes(1),
          true,
          'The running count is 1.',
        );
        assert.equal(pageNumbers.includes(1), true, 'The running count is 1.');
        for (const [name, answer] of [
          ['report', reportRefused.answer],
          ['rejected', rejectedRefused.answer],
          ['detail', detail],
          ['rows', page],
        ])
          assert.equal(
            numbersOf(answer).includes(9),
            false,
            `The omitted count 9 appears in the ${name} body.`,
          );
        const rowText = JSON.stringify(page.rows);
        const planted = [...rowText.matchAll(/"(\d+)"/g)].map((match) =>
          Number(match[1]),
        );
        assert.equal(planted.includes(9), false);
      },
    );

    await check(
      'S5-B8 validation detail hides the refusal text and execution counts from readers without the file',
      async () => {
        const headerMarker = `HiddenCell${randomUUID().slice(0, 8)}`;
        const baseCsv = await csvFor([
          {
            userId: student,
            name: 'File Student',
            email: 'file.student@example.org',
            path: inside,
            newStatus: 'SUSPENDED',
          },
        ]);
        const uploaded = await upload(A, baseCsv);
        assert.equal(uploaded.status, 201, uploaded.text);
        const refusedId = uploaded.answer.jobId;
        const refusedDisplay = uploaded.answer.displayId;
        const records = recordsOf(baseCsv);
        const writer = createCsvWriter();
        const refusedCsv =
          writer.start() +
          writer.row([...records[0], headerMarker, headerMarker]) +
          writer.row([...records[1], 'left', 'right']);
        await unlink(join(artifactDir, 'jobs', uploadPath(refusedId)));
        await jobStore.write(
          uploadPath(refusedId),
          Buffer.from(refusedCsv, 'utf8'),
          JOB_BATCH_INPUT_MAX_BYTES,
        );
        await runFlow(refusedId, { stopAfterSource: true });
        const requesterDetail = await jobDetail(A, refusedDisplay);
        assert.equal(
          typeof requesterDetail.importSource?.refusalText,
          'string',
        );
        assert.ok(
          requesterDetail.importSource.refusalText.includes(headerMarker),
          'The requester reads the refusal text with its header cell.',
        );
        assert.equal(
          JSON.stringify(requesterDetail).includes(headerMarker),
          true,
          'The requester control holds the planted header cell.',
        );
        const readerDetail = await jobDetail(B, refusedDisplay);
        assert.ok(
          readerDetail.importSource?.refusalText?.includes(headerMarker),
          'B with whole-domain User Read reads the refusal text.',
        );
        for (const [label, who] of [
          ['C', C],
          ['D with Audit alone', D],
        ]) {
          const hidden = await jobDetail(who, refusedDisplay);
          assert.equal(
            hidden.importSource?.refusalText,
            null,
            `${label}: the refusal text stays hidden.`,
          );
          assert.equal(
            JSON.stringify(hidden).includes(headerMarker),
            false,
            `${label}: the detail body holds no refusal header cell.`,
          );
        }

        const executedDisplay = b8.displayId;
        const executedRequester = await jobDetail(b8.actor, executedDisplay);
        assert.equal(executedRequester.executionCounts?.succeeded, 5);
        assert.equal(executedRequester.executionCounts?.notRun, 1);
        const executedReader = await jobDetail(B, executedDisplay);
        assert.equal(executedReader.executionCounts?.succeeded, 5);
        assert.equal(executedReader.executionCounts?.notRun, 1);
        for (const [label, who] of [
          ['C', C],
          ['D with Audit alone', D],
        ]) {
          const hidden = await jobDetail(who, executedDisplay);
          assert.equal(
            hidden.executionCounts,
            null,
            `${label}: the execution counts stay hidden.`,
          );
          assert.equal(hidden.importSource?.refusalText, null);
        }
      },
    );

    await check(
      'S5-B8 who executes checks each permission and ownership and leaves the plan open on refusal',
      async () => {
        const actor = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside],
            },
          ],
        });
        const other = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside],
            },
          ],
        });
        const user = await addUser({ full_name: 'Who Executes' });
        const csv = await csvFor([
          {
            userId: user,
            name: 'Who Executes',
            email: `${user}@example.org`,
            path: inside,
            newStatus: 'SUSPENDED',
          },
        ]);
        const uploaded = await upload(actor, csv);
        assert.equal(uploaded.status, 201, uploaded.text);
        await runFlow(uploaded.answer.jobId);
        const displayId = uploaded.answer.displayId;
        const proposed = await report(actor, displayId, 'proposed');
        assert.equal(proposed.status, 200, proposed.text);
        assert.equal(proposed.answer.plan.state, 'open');
        const body = {
          planId: proposed.answer.plan.planId,
          planRevision: proposed.answer.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        };
        const otherUser = await addUser({ full_name: 'Other Owner' });
        const otherCsv = await csvFor([
          {
            userId: otherUser,
            name: 'Other Owner',
            email: `${otherUser}@example.org`,
            path: inside,
            newStatus: 'SUSPENDED',
          },
        ]);
        const otherUpload = await upload(other, otherCsv);
        assert.equal(otherUpload.status, 201, otherUpload.text);
        await runFlow(otherUpload.answer.jobId);
        const otherProposed = await report(
          other,
          otherUpload.answer.displayId,
          'proposed',
        );
        assert.equal(otherProposed.status, 200, otherProposed.text);

        const missingRead = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside],
            },
          ],
        });
        await admin(
          `DELETE FROM cc.access_scope_paths WHERE principal_id=$1 AND action='users:read'`,
          [missingRead.id],
        );
        const missingWrite = await person({
          roles: [
            {
              actions: ['users:read', 'users:bulk-actions'],
              paths: [inside],
            },
          ],
        });
        const missingBulk = await person({
          roles: [
            {
              actions: ['users:read', 'users:write'],
              paths: [inside],
            },
          ],
        });
        const watch = [
          actor.id,
          other.id,
          missingRead.id,
          missingWrite.id,
          missingBulk.id,
        ];
        const assertOpen = async (label, startsBefore) => {
          const plan = await adminRow(
            'SELECT state,revision,apply_job_id,deleted_at FROM cc.import_plans WHERE job_id=$1',
            [uploaded.answer.jobId],
          );
          assert.ok(
            plan === undefined ||
              (plan.state === 'open' && plan.deleted_at === null),
            `${label}: the plan stays open.`,
          );
          const jobs = await adminRow(
            `SELECT count(*)::int AS n FROM cc.jobs
              WHERE type='userImportApply' AND requested_by=ANY($1::uuid[]) AND deleted_at IS NULL`,
            [watch],
          );
          assert.equal(jobs.n, 0, `${label}: no change job row exists.`);
          assert.equal(starts.length, startsBefore, `${label}: no start.`);
        };
        let startsBefore = starts.length;
        const wrong = await execute(actor, displayId, {
          ...body,
          typedPhrase: 'wrong',
        });
        assert.equal(wrong.status, 422, wrong.text);
        assert.equal(wrong.answer.reason, 'phrase-mismatch');
        await assertOpen('wrong phrase', startsBefore);
        for (const [label, who] of [
          ['missing read', missingRead],
          ['missing write', missingWrite],
          ['missing bulk', missingBulk],
        ]) {
          startsBefore = starts.length;
          const refused = await execute(who, displayId, body);
          assert.equal(refused.status, 403, `${label}: ${refused.text}`);
          await assertOpen(label, startsBefore);
        }
        startsBefore = starts.length;
        const otherRight = await execute(other, displayId, body);
        assert.equal(otherRight.status, 404, otherRight.text);
        assert.equal(otherRight.answer.reason, 'job-not-found');
        await assertOpen('other owner right word', startsBefore);
        startsBefore = starts.length;
        const otherWrong = await execute(other, displayId, {
          ...body,
          typedPhrase: 'wrong',
        });
        assert.equal(otherWrong.status, 404, otherWrong.text);
        assert.equal(otherWrong.answer.reason, 'job-not-found');
        await assertOpen('other owner wrong word', startsBefore);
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
        startsBefore = starts.length;
        const onDevice = await deviceExecuteCall(cross, displayId, body);
        assert.equal(onDevice.status, 404, onDevice.text);
        const deviceOnUser = await execute(actor, deviceJob.display_id, body);
        assert.equal(deviceOnUser.status, 404, deviceOnUser.text);
        await assertOpen('cross routes', startsBefore);
        // A changed access answers scope-changed, not a new job.
        const extra = `${inside}/Extra`;
        units[extra] = `ur-${randomUUID().slice(0, 12)}`;
        made.units.push(units[extra]);
        await admin(
          `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'UR')`,
          [customer, units[extra], extra],
        );
        const [{ collection }] = actor.roles;
        await admin(
          `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
           VALUES($1,$2,false,$3)`,
          [collection, units[extra], extra],
        );
        await recompute(actor);
        startsBefore = starts.length;
        const changedAccess = await execute(actor, displayId, body);
        assert.equal(changedAccess.status, 409, changedAccess.text);
        assert.equal(changedAccess.answer.reason, 'scope-changed');
        await assertOpen('scope changed', startsBefore);
        const stillOther = await execute(other, otherUpload.answer.displayId, {
          planId: otherProposed.answer.plan.planId,
          planRevision: otherProposed.answer.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        });
        assert.equal(stillOther.status, 200, stillOther.text);
      },
    );

    await check(
      'S5-B8 one service and two services give one job and one start for simultaneous calls',
      async () => {
        const racer = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside],
            },
          ],
        });
        const first = await planFor(racer, 'One Service Race');
        const body1 = {
          planId: first.plan.planId,
          planRevision: first.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        };
        const startsBefore1 = starts.length;
        const applyBefore1 = await applyJobCount(racer);
        const [oneA, oneB] = await Promise.all([
          execute(racer, first.displayId, body1),
          execute(racer, first.displayId, body1),
        ]);
        for (const answer of [oneA, oneB])
          assert.equal(answer.status, 200, answer.text);
        same(oneA.answer, oneB.answer, 'Two calls answer equal receipts.');
        let linked = await linkedApplyJobs(first.jobId);
        assert.equal(linked.length, 1, 'One plan gives one change job row.');
        assert.equal(linked[0].job_id, oneA.answer.receipt.jobId);
        assert.equal(
          await applyJobCount(racer),
          applyBefore1 + 1,
          'One service pair adds one apply job row for the requester.',
        );
        assert.equal(starts.length, startsBefore1 + 1, 'Two calls start once.');
        assert.equal(starts.at(-1).jobId, oneA.answer.receipt.jobId);
        assert.equal(
          await jobStore.exists(importUsersPath(oneA.answer.receipt.jobId)),
          true,
        );
        assert.equal(
          await jobStore.exists(importNotRunPath(oneA.answer.receipt.jobId)),
          true,
        );

        const second = await planFor(racer, 'Two Services Race');
        const body2 = {
          planId: second.plan.planId,
          planRevision: second.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        };
        const session2 = await auth.authenticate(
          racer.headers.cookie,
          'identity:read',
          randomUUID(),
        );
        const current2 = await usersService.sync(session2);
        const otherService = new UserImportExecute(database, jobStart, files, {
          clock: () => Date.now(),
        });
        const startsBefore2 = starts.length;
        const applyBefore2 = await applyJobCount(racer);
        const [httpAnswer, serviceAnswer] = await Promise.all([
          execute(racer, second.displayId, body2),
          otherService.execute(
            session2,
            current2,
            second.displayId,
            body2,
            randomUUID(),
          ),
        ]);
        assert.equal(httpAnswer.status, 200, httpAnswer.text);
        same(
          httpAnswer.answer,
          serviceAnswer,
          'Two services answer equal receipts.',
        );
        linked = await linkedApplyJobs(second.jobId);
        assert.equal(linked.length, 1, 'Two services make one job row.');
        assert.equal(linked[0].job_id, httpAnswer.answer.receipt.jobId);
        assert.equal(
          await applyJobCount(racer),
          applyBefore2 + 1,
          'Two services add one apply job row for the requester.',
        );
        assert.equal(
          starts.length,
          startsBefore2 + 1,
          'Two services start once.',
        );
        assert.equal(
          await jobStore.exists(
            importUsersPath(httpAnswer.answer.receipt.jobId),
          ),
          true,
        );
        assert.equal(
          await jobStore.exists(
            importNotRunPath(httpAnswer.answer.receipt.jobId),
          ),
          true,
        );
      },
    );

    await check(
      'S5-B8 session lock an uncertain lock request discards its client and no idle client keeps the lock',
      async () => {
        const grantedLocks = async () =>
          (
            await adminRow(
              `SELECT count(*)::int AS n FROM pg_locks
                WHERE locktype='advisory'
                  AND ((classid::bigint << 32) | objid::bigint) = 7240173008`,
            )
          ).n;
        // The password of `connectionParameters` is non-enumerable, so name each field.
        const {
          host: dbHost,
          port: dbPort,
          user: dbUser,
          password: dbPassword,
          database: dbName,
        } = runtime.connectionParameters;
        const connection = {
          host: dbHost,
          port: dbPort,
          user: dbUser,
          password: dbPassword,
          database: dbName,
        };
        // The holder keeps the access lock while the service waits for it and times out.
        const holder = await connect('postgres', 'cc-app');
        const lockPool = new Pool({
          ...connection,
          max: 1,
          query_timeout: 400,
          statement_timeout: 5000,
          idle_in_transaction_session_timeout: 5000,
          application_name: 'ur-lock-uncertain',
        });
        lockPool.on('error', () => undefined);
        const lockDatabase = new DatabaseService({ deployment: undefined });
        lockDatabase.pool = lockPool;
        try {
          await holder.query('SELECT pg_advisory_lock(7240173008)');
          let ran = false;
          let failure = null;
          try {
            await lockDatabase.transaction(
              async () => {
                ran = true;
              },
              { sessionLockKey: '7240173008' },
            );
          } catch (error) {
            failure = error;
          }
          assert.ok(failure, 'The uncertain lock request answers an error.');
          assert.equal(failure.message, 'Query read timeout');
          assert.equal(ran, false, 'The transaction callback never runs.');
          assert.equal(
            lockPool.idleCount,
            0,
            'No client waits idle in the pool.',
          );
          assert.equal(lockPool.totalCount, 0, 'The client is discarded.');
          // Releasing the holder ends the closed waiter: the backend exits and takes no lock.
          await holder.query('SELECT pg_advisory_unlock(7240173008)');
          let settled = false;
          for (let attempt = 0; attempt < 800 && !settled; attempt += 1) {
            const row = await adminRow(
              `SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE application_name='ur-lock-uncertain'`,
            );
            settled = row.n === 0 && (await grantedLocks()) === 0;
            if (!settled)
              await new Promise((resolve) => setTimeout(resolve, 10));
          }
          assert.equal(
            settled,
            true,
            'The discarded session is closed and holds no lock.',
          );
        } finally {
          await holder
            .query('SELECT pg_advisory_unlock(7240173008)')
            .catch(() => undefined);
          await close(holder);
          await lockPool.end().catch(() => undefined);
        }
        // A commit, a rollback, and a thrown beforeBegin each unlock and return one clean client.
        const normalPool = new Pool({
          ...connection,
          max: 1,
          application_name: 'ur-lock-normal',
        });
        normalPool.on('error', () => undefined);
        const normalDatabase = new DatabaseService({ deployment: undefined });
        normalDatabase.pool = normalPool;
        try {
          for (const [label, work, beforeBegin] of [
            [
              'commit',
              async (client) => (await client.query('SELECT 1 AS one')).rows[0],
              undefined,
            ],
            [
              'rollback',
              async () => {
                throw new Error('rollback case');
              },
              undefined,
            ],
            [
              'beforeBegin',
              async () => 'never',
              async () => {
                throw new Error('beforeBegin case');
              },
            ],
          ]) {
            const outcome = await normalDatabase
              .transaction(work, {
                sessionLockKey: '7240173008',
                ...(beforeBegin === undefined ? {} : { beforeBegin }),
              })
              .then(
                (value) => ({ value }),
                (error) => ({ error }),
              );
            if (label === 'commit') assert.equal(outcome.value.one, 1);
            else assert.equal(outcome.error?.message, `${label} case`);
            assert.equal(
              normalPool.idleCount,
              1,
              `${label}: one clean client.`,
            );
            assert.equal(
              normalPool.totalCount,
              1,
              `${label}: no extra client.`,
            );
            assert.equal(
              await grantedLocks(),
              0,
              `${label}: no client holds the access lock.`,
            );
          }
        } finally {
          await normalPool.end();
        }
      },
    );

    await check(
      'S5-B8 both orders against cancel, abandon, access save, and category cache write never deadlock',
      async () => {
        const racer = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside],
            },
          ],
        });
        const category = await newCategory('R', [{ fieldName: 'Room' }]);
        const makePlan = async (name, withCategory = false) =>
          await planFor(
            racer,
            name,
            withCategory
              ? {
                  user: {
                    custom_schemas: {
                      [category.schemaName]: { Room: 'R1' },
                    },
                  },
                  categories: [category],
                  row: (user) => ({
                    userId: user,
                    name,
                    email: `${user}@example.org`,
                    path: inside,
                    attributes: { [`${category.schemaName}.Room`]: 'R2' },
                  }),
                }
              : {},
          );
        const verify = async (
          label,
          plan,
          executed,
          startsBefore,
          allowed,
          jobsBefore,
        ) => {
          assert.ok(
            allowed.includes(executed.status),
            `${label}: status ${executed.status} ${executed.text}`,
          );
          const planRow = await adminRow(
            'SELECT state,apply_job_id FROM cc.import_plans WHERE job_id=$1 AND deleted_at IS NULL',
            [plan.jobId],
          );
          const linked = await linkedApplyJobs(plan.jobId);
          const jobsAfter = await countApplyJobs();
          if (executed.status === 200) {
            assert.equal(
              planRow?.state,
              'executed',
              `${label}: plan executed.`,
            );
            assert.equal(linked.length, 1, `${label}: one change job row.`);
            assert.equal(
              linked[0].job_id,
              executed.answer.receipt.jobId,
              `${label}: receipt names the job.`,
            );
            assert.equal(
              jobsAfter,
              jobsBefore + 1,
              `${label}: one new apply job row exists.`,
            );
            assert.equal(
              await jobStore.exists(
                importUsersPath(executed.answer.receipt.jobId),
              ),
              true,
              `${label}: importUsers file exists.`,
            );
            assert.equal(
              await jobStore.exists(
                importNotRunPath(executed.answer.receipt.jobId),
              ),
              true,
              `${label}: importNotRun file exists.`,
            );
            assert.equal(
              starts.length,
              startsBefore + 1,
              `${label}: one start leaves.`,
            );
            assert.equal(
              starts.at(-1).jobId,
              executed.answer.receipt.jobId,
              `${label}: the start names the job.`,
            );
          } else {
            assert.equal(linked.length, 0, `${label}: no change job row.`);
            assert.equal(
              jobsAfter,
              jobsBefore,
              `${label}: no new apply job row exists.`,
            );
            assert.ok(
              planRow === undefined || planRow.state !== 'executed',
              `${label}: no executed plan.`,
            );
            assert.equal(
              starts.length,
              startsBefore,
              `${label}: no start leaves.`,
            );
          }
        };
        const waitFor = async (label, probe) => {
          for (let attempt = 0; attempt < 10_000; attempt += 1) {
            const value = await probe();
            if (value) return value;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          throw new Error(`No observed lock overlap: ${label}`);
        };
        const openSession = async (name) => {
          const client = await connect('postgres', 'cc-app');
          await client.query("SELECT set_config('application_name',$1,false)", [
            name,
          ]);
          const answer = await client.query('SELECT pg_backend_pid() AS pid');
          return { client, pid: Number(answer.rows[0].pid) };
        };
        const closeSession = async (session) => {
          if (!session) return;
          await session.client.query('ROLLBACK').catch(() => undefined);
          await close(session.client);
        };
        const blockedBy = async (holderPid, waiterName) => {
          const rows = await admin(
            `SELECT pid FROM pg_stat_activity
              WHERE $1::int = ANY(pg_blocking_pids(pid)) AND application_name=$2`,
            [holderPid, waiterName],
          );
          return rows.length > 0 ? Number(rows[0].pid) : null;
        };
        const competitorBlockedBy = async (session, executePid) => {
          const row = await adminRow(
            'SELECT pg_blocking_pids($1::int) AS blockers',
            [session.pid],
          );
          return (row.blockers ?? []).map(Number).includes(executePid);
        };
        const countApplyJobs = async () =>
          (
            await adminRow(
              `SELECT count(*)::int AS n FROM cc.jobs
                WHERE requested_by=$1 AND type='userImportApply'`,
              [racer.id],
            )
          ).n;
        const executeBody = (plan) => ({
          planId: plan.plan.planId,
          planRevision: plan.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        });
        const runCompetitorFirst = async (plan, statement) => {
          const session = await openSession('ur-race-competitor');
          try {
            await session.client.query('BEGIN');
            const answer = await session.client.query(
              statement.text,
              statement.values,
            );
            const value = answer.rows[0]?.result ?? null;
            const pending = execute(racer, plan.displayId, executeBody(plan));
            await waitFor(
              `${statement.label} first: Execute waits`,
              async () => await blockedBy(session.pid, 'ur-race-api'),
            );
            await session.client.query('COMMIT');
            return { executed: await pending, value };
          } finally {
            await closeSession(session);
          }
        };
        const runExecuteFirst = async (plan, statement) => {
          const blocker = await openSession('ur-race-blocker');
          const competitor = await openSession('ur-race-competitor');
          try {
            await blocker.client.query('BEGIN');
            await blocker.client.query(
              "SELECT pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext($1::text))",
              [customer],
            );
            const pending = execute(racer, plan.displayId, executeBody(plan));
            const executePid = await waitFor(
              `${statement.label} second: Execute waits on the category blocker`,
              async () => await blockedBy(blocker.pid, 'ur-race-api'),
            );
            await competitor.client.query('BEGIN');
            let competitorFailure = null;
            const pendingCompetitor = competitor.client
              .query(statement.text, statement.values)
              .catch((error) => {
                competitorFailure = error;
                return null;
              });
            await waitFor(
              `${statement.label} second: competitor waits on Execute`,
              async () =>
                (await competitorBlockedBy(competitor, executePid))
                  ? true
                  : null,
            );
            await blocker.client.query('COMMIT');
            const executed = await pending;
            const answer = await pendingCompetitor;
            await competitor.client.query('COMMIT');
            if (competitorFailure !== null) throw competitorFailure;
            return { executed, value: answer?.rows[0]?.result ?? null };
          } finally {
            await closeSession(blocker);
            await closeSession(competitor);
          }
        };
        for (const executeFirst of [false, true]) {
          const plan = await makePlan(`Cancel ${executeFirst ? 'E' : 'C'}`);
          const jobsBefore = await countApplyJobs();
          const startsBefore = starts.length;
          const statement = {
            label: 'cancel',
            text: "SELECT cc.cancel_import_plan($1::uuid,$2::integer,$3::text,$4::uuid,$5::uuid,$6::integer,'userImportValidate') AS result",
            values: [
              racer.id,
              1,
              customer,
              plan.jobId,
              plan.plan.planId,
              plan.plan.revision,
            ],
          };
          const race = executeFirst
            ? await runExecuteFirst(plan, statement)
            : await runCompetitorFirst(plan, statement);
          await verify(
            `cancel ${executeFirst}`,
            plan,
            race.executed,
            startsBefore,
            executeFirst ? [200] : [409],
            jobsBefore,
          );
          if (!executeFirst) {
            assert.equal(race.value.outcome, 'cancelled');
            assert.equal(race.executed.answer.reason, 'plan-conflict');
          } else {
            assert.equal(race.value.outcome, 'conflict');
          }
        }
        for (const executeFirst of [false, true]) {
          const plan = await makePlan(
            `Abandon linked ${executeFirst ? 'E' : 'C'}`,
          );
          const initialJobs = await countApplyJobs();
          const initialStarts = starts.length;
          const initial = await execute(
            racer,
            plan.displayId,
            executeBody(plan),
          );
          assert.equal(initial.status, 200, initial.text);
          const oldJob = initial.answer.receipt.jobId;
          assert.equal(await countApplyJobs(), initialJobs + 1);
          assert.equal(starts.length, initialStarts + 1);
          assert.equal(await jobStore.exists(importUsersPath(oldJob)), true);
          assert.equal(await jobStore.exists(importNotRunPath(oldJob)), true);
          const abandonStatement = {
            label: 'abandon linked change job',
            text: 'SELECT cc.abandon_job($1::uuid,$2::integer,$3::text,$4::uuid) AS result',
            values: [racer.id, 1, customer, oldJob],
          };
          const jobsBeforeRace = await countApplyJobs();
          const startsBeforeRace = starts.length;
          if (executeFirst) {
            const blocker = await openSession('ur-race-blocker');
            const competitor = await openSession('ur-race-competitor');
            try {
              await blocker.client.query('BEGIN');
              await blocker.client.query(
                'SELECT 1 FROM cc.google_connection WHERE singleton FOR UPDATE',
              );
              const pending = execute(racer, plan.displayId, executeBody(plan));
              const executePid = await waitFor(
                'repeat Execute waits on the connection row blocker',
                async () => await blockedBy(blocker.pid, 'ur-race-api'),
              );
              await competitor.client.query('BEGIN');
              const pendingAbandon = competitor.client
                .query(abandonStatement.text, abandonStatement.values)
                .then(
                  (answer) => ({ answer }),
                  (error) => ({ error }),
                );
              await waitFor(
                'abandon waits on the repeat Execute plan row',
                async () =>
                  (await competitorBlockedBy(competitor, executePid))
                    ? true
                    : null,
              );
              await blocker.client.query('COMMIT');
              const executed = await pending;
              const abandonResult = await pendingAbandon;
              if (abandonResult.error) throw abandonResult.error;
              await competitor.client.query('COMMIT');
              assert.equal(executed.status, 200, executed.text);
              assert.equal(executed.answer.receipt.jobId, oldJob);
              assert.equal(
                abandonResult.answer.rows[0].result.outcome,
                'abandoned',
              );
              assert.equal(starts.length, startsBeforeRace);
              assert.equal(await countApplyJobs(), jobsBeforeRace);
              const oldRow = await jobOf(oldJob);
              assert.ok(oldRow?.deleted_at instanceof Date);
              const planRow = await adminRow(
                'SELECT deleted_at FROM cc.import_plans WHERE job_id=$1',
                [plan.jobId],
              );
              assert.ok(planRow?.deleted_at instanceof Date);
              assert.equal((await linkedApplyJobs(plan.jobId)).length, 0);
              assert.equal(
                await jobStore.exists(importUsersPath(oldJob)),
                true,
              );
              assert.equal(
                await jobStore.exists(importNotRunPath(oldJob)),
                true,
              );
            } finally {
              await closeSession(blocker);
              await closeSession(competitor);
            }
          } else {
            const competitor = await openSession('ur-race-competitor');
            try {
              await competitor.client.query('BEGIN');
              const abandonAnswer = await competitor.client.query(
                abandonStatement.text,
                abandonStatement.values,
              );
              assert.equal(abandonAnswer.rows[0].result.outcome, 'abandoned');
              const pending = execute(racer, plan.displayId, executeBody(plan));
              await waitFor(
                'repeat Execute waits on the abandoning transaction',
                async () => await blockedBy(competitor.pid, 'ur-race-api'),
              );
              await competitor.client.query('COMMIT');
              const executed = await pending;
              assert.equal(executed.status, 200, executed.text);
              const newJob = executed.answer.receipt.jobId;
              assert.notEqual(newJob, oldJob);
              assert.equal(starts.length, startsBeforeRace + 1);
              assert.equal(starts.at(-1).jobId, newJob);
              assert.equal(await countApplyJobs(), jobsBeforeRace + 1);
              const linked = await linkedApplyJobs(plan.jobId);
              assert.equal(linked.length, 1);
              assert.equal(linked[0].job_id, newJob);
              const planRow = await adminRow(
                `SELECT state,apply_job_id,deleted_at FROM cc.import_plans
                  WHERE job_id=$1 AND deleted_at IS NULL`,
                [plan.jobId],
              );
              assert.equal(planRow?.state, 'executed');
              assert.equal(planRow?.apply_job_id, newJob);
              assert.equal(
                await jobStore.exists(importUsersPath(newJob)),
                true,
              );
              assert.equal(
                await jobStore.exists(importNotRunPath(newJob)),
                true,
              );
              const oldRow = await jobOf(oldJob);
              assert.ok(oldRow?.deleted_at instanceof Date);
            } finally {
              await closeSession(competitor);
            }
          }
        }
        const extra = `${inside}/RaceExtra`;
        units[extra] = `ur-${randomUUID().slice(0, 12)}`;
        made.units.push(units[extra]);
        await admin(
          `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'UR')`,
          [customer, units[extra], extra],
        );
        const [{ collection }] = racer.roles;
        await admin(
          `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
           VALUES($1,$2,false,$3)`,
          [collection, units[extra], extra],
        );
        for (const executeFirst of [false, true]) {
          const plan = await makePlan(`Access ${executeFirst ? 'E' : 'C'}`);
          const jobsBefore = await countApplyJobs();
          const startsBefore = starts.length;
          const statement = {
            label: 'access save',
            text: 'SELECT cc.recompute_access_scope(ARRAY[$1::uuid]) AS result',
            values: [racer.id],
          };
          const race = executeFirst
            ? await runExecuteFirst(plan, statement)
            : await runCompetitorFirst(plan, statement);
          await verify(
            `access ${executeFirst}`,
            plan,
            race.executed,
            startsBefore,
            executeFirst ? [200, 409] : [409],
            jobsBefore,
          );
          if (!executeFirst)
            assert.equal(race.executed.answer.reason, 'scope-changed');
        }
        for (const executeFirst of [false, true]) {
          const plan = await makePlan(
            `Category ${executeFirst ? 'E' : 'C'}`,
            true,
          );
          const live = await admin(
            `SELECT schema_id,schema_name,display_name,etag,fields
               FROM cc.user_attribute_categories
              WHERE customer_id=$1 AND removed_at IS NULL`,
            [customer],
          );
          const categoriesPayload = live.map((row) => ({
            schemaId: row.schema_id,
            schemaName: row.schema_name,
            displayName: row.display_name,
            etag: row.etag,
            fields: row.fields,
          }));
          const jobsBefore = await countApplyJobs();
          const startsBefore = starts.length;
          const statement = {
            label: 'category cache write',
            text: 'SELECT cc.replace_user_attribute_categories($1::uuid,$2::integer,$3::text,$4::jsonb,clock_timestamp()) AS result',
            values: [racer.id, 1, customer, JSON.stringify(categoriesPayload)],
          };
          const race = executeFirst
            ? await runExecuteFirst(plan, statement)
            : await runCompetitorFirst(plan, statement);
          assert.ok(race.value, 'The category cache write answered.');
          await verify(
            `category ${executeFirst}`,
            plan,
            race.executed,
            startsBefore,
            [200],
            jobsBefore,
          );
        }
      },
    );

    await check(
      'S5-B8 between Execute and the send a lost permission, a move, and an alias leave no write',
      async () => {
        const noWriteActor = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside],
            },
          ],
        });
        const plan1 = await planFor(noWriteActor, 'No Write User');
        const answered1 = await execute(noWriteActor, plan1.displayId, {
          planId: plan1.plan.planId,
          planRevision: plan1.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        });
        assert.equal(answered1.status, 200, answered1.text);
        const [{ role }] = noWriteActor.roles;
        await admin(
          `DELETE FROM cc.access_role_actions WHERE role_id=$1 AND action='users:write'`,
          [role],
        );
        await recompute(noWriteActor);
        const job1 = answered1.answer.receipt.jobId;
        const directory1 = makeDirectory([plan1.user], {
          [plan1.user]: { orgUnitPath: inside, suspended: false },
        });
        let flowResult1 = null;
        let flowError1 = null;
        try {
          flowResult1 = await runApplyFlow(job1, directory1);
        } catch (error) {
          flowError1 = error;
        }
        assert.equal(
          directory1.writes().length,
          0,
          'No write leaves after User Write is gone.',
        );
        const exec1 = await adminRow(
          'SELECT execution_id,failure,status FROM cc.job_executions WHERE job_id=$1 ORDER BY number DESC LIMIT 1',
          [job1],
        );
        assert.ok(exec1, 'The refused run is recorded.');
        assert.equal(exec1.failure, 'permission-changed');
        assert.equal(exec1.status, 'failed');
        const results1 = await jobStore.readJson(
          resultsPath(job1, exec1.execution_id),
          JOB_BATCH_INPUT_MAX_BYTES,
        );
        assert.equal(results1.status, 'failed');
        assert.equal(results1.failureCode, 'permission-changed');
        assert.equal(results1.success.length, 0);
        assert.equal(results1.failure.length, 1);
        assert.ok(
          flowError1 !== null || flowResult1?.finalize?.status === 'failed',
          'The refused flow ends with the recorded refusal.',
        );

        const dest = `${inside}/SendDest`;
        units[dest] = `ur-${randomUUID().slice(0, 12)}`;
        made.units.push(units[dest]);
        await admin(
          `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'UR')`,
          [customer, units[dest], dest],
        );
        const sendActor = await person({
          roles: [
            {
              actions: ['users:read', 'users:bulk-actions'],
              paths: [inside, dest],
            },
            { actions: ['users:write'], paths: [inside, dest] },
          ],
        });
        const normal = await addUser({ full_name: 'Send Normal' });
        const movedUser = await addUser({ full_name: 'Send Moved' });
        const aliased = await addUser({ full_name: 'Send Alias' });
        const destUser = await addUser({ full_name: 'Send Dest' });
        const csv = await csvFor([
          {
            userId: normal,
            name: 'Send Normal',
            email: `${normal}@example.org`,
            path: inside,
            newStatus: 'SUSPENDED',
          },
          {
            userId: movedUser,
            name: 'Send Moved',
            email: `${movedUser}@example.org`,
            path: inside,
            newStatus: 'SUSPENDED',
          },
          {
            userId: aliased,
            name: 'Send Alias',
            email: `${aliased}@example.org`,
            path: inside,
            newStatus: 'SUSPENDED',
          },
          {
            userId: destUser,
            name: 'Send Dest',
            email: `${destUser}@example.org`,
            path: dest,
          },
        ]);
        const uploaded = await upload(sendActor, csv);
        assert.equal(uploaded.status, 201, uploaded.text);
        await runFlow(uploaded.answer.jobId);
        const sendProposed = await report(
          sendActor,
          uploaded.answer.displayId,
          'proposed',
        );
        assert.equal(sendProposed.status, 200, sendProposed.text);
        const sent = await execute(sendActor, uploaded.answer.displayId, {
          planId: sendProposed.answer.plan.planId,
          planRevision: sendProposed.answer.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        });
        assert.equal(sent.status, 200, sent.text);
        assert.equal(sent.answer.receipt.userCount, 4);
        const sendJob = sent.answer.receipt.jobId;
        const sendConfig = await configOf(sendJob);
        const sendRow = await jobOf(sendJob);
        assert.equal(
          sendConfig.data.recorded[destUser].orgUnitPath,
          inside,
          'The recorded current unit of the move user stays inside.',
        );
        assert.ok(
          Array.isArray(sendRow.target_org_unit_paths) &&
            sendRow.target_org_unit_paths.includes(dest),
          'The planned destination stands in the job targets.',
        );
        assert.ok(
          sendRow.target_org_unit_paths.includes(inside),
          'The recorded target unit stands in the job targets.',
        );
        assert.ok(
          sendConfig.data.users.some((item) =>
            isDeepStrictEqual(item[destUser]?.changes, [
              {
                type: 'org-unit',
                currentValue: inside,
                newValue: dest,
              },
            ]),
          ),
          'The planned destination is the user move.',
        );
        const subjectRow = await adminRow(
          `SELECT g.delegated_subject AS subject
             FROM cc.google_connection c JOIN cc.google_credentials g ON g.id=c.credential_id
            WHERE c.singleton`,
        );
        assert.ok(
          subjectRow.subject,
          'The connection has a delegated subject.',
        );
        await admin(
          'UPDATE cc.users SET org_unit_path=$1 WHERE customer_id=$2 AND user_id=$3',
          [staff, customer, movedUser],
        );
        await admin(
          'UPDATE cc.users SET aliases=$1::jsonb WHERE customer_id=$2 AND user_id=$3',
          [JSON.stringify([subjectRow.subject]), customer, aliased],
        );
        // Take away User Write at the planned destination alone. The current unit stays inside,
        // and the read scope keeps the job visible.
        await admin(
          `DELETE FROM cc.org_unit_collection_entries
            WHERE collection_id=$1 AND org_unit_id=$2`,
          [sendActor.roles[1].collection, units[dest]],
        );
        await recompute(sendActor);
        const directory = makeDirectory(
          [normal, movedUser, aliased, destUser],
          {
            [normal]: { orgUnitPath: inside, suspended: false },
            [movedUser]: { orgUnitPath: inside, suspended: false },
            [aliased]: { orgUnitPath: inside, suspended: false },
            [destUser]: { orgUnitPath: inside, suspended: false },
          },
        );
        const applied = await runApplyFlow(sendJob, directory);
        assert.equal(applied.finalize.successCount, 1);
        assert.equal(applied.finalize.failureCount, 3);
        assert.equal(applied.finalize.status, 'completed-with-errors');
        const writes = directory.writes();
        assert.equal(
          writes.length,
          1,
          'Only the normal user receives a write.',
        );
        assert.equal(writes[0].key, normal);
        const rowsPage = await rowsOf(sendActor, sendRow.display_id);
        const byUser = new Map(rowsPage.rows.map((row) => [row.userId, row]));
        assert.equal(byUser.get(normal).outcome, 'succeeded');
        assert.notEqual(byUser.get(movedUser).outcome, 'succeeded');
        assert.notEqual(byUser.get(aliased).outcome, 'succeeded');
        assert.notEqual(byUser.get(destUser).outcome, 'succeeded');
      },
    );

    await check(
      'S5-B8 scope-6 faults abandon or keep the row and never start a job twice',
      async () => {
        const faultActor = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside],
            },
          ],
        });
        const session = await auth.authenticate(
          faultActor.headers.cookie,
          'identity:read',
          randomUUID(),
        );
        const current = await usersService.sync(session);
        const revalidateState = async (displayId, label, expectStarts = 1) => {
          const before = starts.length;
          const answer = await revalidate(faultActor, displayId);
          assert.equal(answer.status, 201, `${label}: ${answer.text}`);
          assert.equal(answer.answer.status, 'accepted');
          assert.equal(
            starts.length,
            before + expectStarts,
            `${label}: the validation starts as the plan state allows.`,
          );
          const row = await adminRow(
            'SELECT status FROM cc.jobs WHERE job_id=$1',
            [answer.answer.jobId],
          );
          assert.ok(row, `${label}: the validation job row exists.`);
          return answer;
        };
        // 1. Definite start refusal: the job and its plan row go, the plan is open again.
        const definite = await planFor(faultActor, 'Definite Refusal');
        const definiteBody = {
          planId: definite.plan.planId,
          planRevision: definite.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        };
        let startsBefore = starts.length;
        startFault.before = async () => {
          throw new OrchestrationStartError(true);
        };
        const definiteRefused = await execute(
          faultActor,
          definite.displayId,
          definiteBody,
        );
        startFault.before = null;
        assert.equal(definiteRefused.status, 503, definiteRefused.text);
        assert.equal(
          definiteRefused.answer.reason,
          'orchestration-unavailable',
        );
        assert.equal(starts.length, startsBefore);
        assert.equal((await linkedApplyJobs(definite.jobId)).length, 0);
        const deletedPlan = await adminRow(
          'SELECT deleted_at FROM cc.import_plans WHERE job_id=$1',
          [definite.jobId],
        );
        assert.ok(deletedPlan?.deleted_at instanceof Date);
        const openAgain = await report(
          faultActor,
          definite.displayId,
          'proposed',
        );
        assert.equal(openAgain.status, 200, openAgain.text);
        assert.equal(openAgain.answer.plan.state, 'open');
        assert.equal(openAgain.answer.plan.revision, 1);
        await revalidateState(definite.displayId, 'definite refusal open plan');
        startsBefore = starts.length;
        const nextDefinite = await execute(
          faultActor,
          definite.displayId,
          definiteBody,
        );
        assert.equal(nextDefinite.status, 200, nextDefinite.text);
        const definiteJobs = await linkedApplyJobs(definite.jobId);
        assert.equal(definiteJobs.length, 1);
        assert.equal(definiteJobs[0].job_id, nextDefinite.answer.receipt.jobId);
        assert.equal(starts.length, startsBefore + 1);
        assert.equal(
          await jobStore.exists(
            importUsersPath(nextDefinite.answer.receipt.jobId),
          ),
          true,
        );
        assert.equal(
          await jobStore.exists(
            importNotRunPath(nextDefinite.answer.receipt.jobId),
          ),
          true,
        );
        await revalidateState(
          definite.displayId,
          'definite refusal executed plan',
          0,
        );

        // 2. The write of jobConfig.json fails: same removal and next Execute.
        const fileFault = await planFor(faultActor, 'File Fault');
        const fileBody = {
          planId: fileFault.plan.planId,
          planRevision: fileFault.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        };
        startsBefore = starts.length;
        storeFault.match = (path) => path.endsWith('jobConfig.json');
        const fileRefused = await execute(
          faultActor,
          fileFault.displayId,
          fileBody,
        );
        storeFault.match = null;
        assert.equal(fileRefused.status, 503, fileRefused.text);
        assert.equal(fileRefused.answer.reason, 'job-store-unavailable');
        assert.equal(starts.length, startsBefore);
        assert.equal((await linkedApplyJobs(fileFault.jobId)).length, 0);
        const fileOpen = await report(
          faultActor,
          fileFault.displayId,
          'proposed',
        );
        assert.equal(fileOpen.answer.plan.state, 'open');
        assert.equal(fileOpen.answer.plan.revision, 1);
        await revalidateState(fileFault.displayId, 'file fault open plan');
        startsBefore = starts.length;
        const nextFile = await execute(
          faultActor,
          fileFault.displayId,
          fileBody,
        );
        assert.equal(nextFile.status, 200, nextFile.text);
        const fileJobs = await linkedApplyJobs(fileFault.jobId);
        assert.equal(fileJobs.length, 1);
        assert.equal(fileJobs[0].job_id, nextFile.answer.receipt.jobId);
        assert.equal(starts.length, startsBefore + 1);
        await revalidateState(
          fileFault.displayId,
          'file fault executed plan',
          0,
        );

        // 3. The answer of the start is lost: the row stays and the next Execute reads the
        // stored receipt without a second start.
        const lostAnswer = await planFor(faultActor, 'Lost Answer');
        const lostBody = {
          planId: lostAnswer.plan.planId,
          planRevision: lostAnswer.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        };
        startsBefore = starts.length;
        startFault.before = async (input) => {
          starts.push(input);
          throw new OrchestrationStartError(false);
        };
        const lostRefused = await execute(
          faultActor,
          lostAnswer.displayId,
          lostBody,
        );
        startFault.before = null;
        assert.equal(lostRefused.status, 503, lostRefused.text);
        assert.equal(lostRefused.answer.reason, 'orchestration-unavailable');
        assert.equal(starts.length, startsBefore + 1);
        const lostJobs = await linkedApplyJobs(lostAnswer.jobId);
        assert.equal(lostJobs.length, 1);
        const lostJobId = lostJobs[0].job_id;
        assert.equal(
          (
            await adminRow(
              'SELECT state FROM cc.import_plans WHERE job_id=$1 AND deleted_at IS NULL',
              [lostAnswer.jobId],
            )
          ).state,
          'executed',
        );
        assert.equal(await jobStore.exists(importUsersPath(lostJobId)), true);
        assert.equal(await jobStore.exists(importNotRunPath(lostJobId)), true);
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS n FROM cc.job_executions WHERE job_id=$1',
              [lostJobId],
            )
          ).n,
          0,
        );
        await revalidateState(
          lostAnswer.displayId,
          'lost start answer executed plan',
        );
        const lostStartsAfterRevalidate = starts.length;
        const lostNext = await execute(
          faultActor,
          lostAnswer.displayId,
          lostBody,
        );
        assert.equal(lostNext.status, 200, lostNext.text);
        assert.equal(lostNext.answer.receipt.jobId, lostJobId);
        assert.equal(starts.length, lostStartsAfterRevalidate);
        assert.equal((await linkedApplyJobs(lostAnswer.jobId)).length, 1);

        // 4. The COMMIT answer is lost: the commit stands, no start leaves, the next Execute
        // answers the stored receipt.
        const lostCommit = await planFor(faultActor, 'Lost Commit');
        const commitBody = {
          planId: lostCommit.plan.planId,
          planRevision: lostCommit.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        };
        startsBefore = starts.length;
        let commitArmed = true;
        let commitCalls = 0;
        const commitLostService = new UserImportExecute(
          {
            connection: database.connection,
            transaction: async (run) => {
              const result = await database.transaction(run);
              commitCalls += 1;
              if (commitArmed && commitCalls === 2) {
                commitArmed = false;
                throw new Error('fixture commit answer lost');
              }
              return result;
            },
          },
          jobStart,
          files,
          { clock: () => Date.now() },
        );
        let commitError = null;
        try {
          await commitLostService.execute(
            session,
            current,
            lostCommit.displayId,
            commitBody,
            randomUUID(),
          );
        } catch (error) {
          commitError = error;
        }
        assert.ok(commitError, 'The lost commit answer throws.');
        assert.equal(commitError.getStatus?.(), 503);
        assert.equal(
          commitError.getResponse?.().reason,
          'job-store-unavailable',
        );
        assert.equal(starts.length, startsBefore);
        const commitJobs = await linkedApplyJobs(lostCommit.jobId);
        assert.equal(commitJobs.length, 1);
        const commitJobId = commitJobs[0].job_id;
        assert.equal(commitJobs[0].status, 'accepted');
        assert.equal(
          (
            await adminRow(
              'SELECT count(*)::int AS n FROM cc.job_executions WHERE job_id=$1',
              [commitJobId],
            )
          ).n,
          0,
        );
        const commitNext = await execute(
          faultActor,
          lostCommit.displayId,
          commitBody,
        );
        assert.equal(commitNext.status, 200, commitNext.text);
        assert.equal(commitNext.answer.receipt.jobId, commitJobId);
        assert.equal(starts.length, startsBefore);
        assert.equal((await linkedApplyJobs(lostCommit.jobId)).length, 1);
        assert.equal(await jobStore.exists(importUsersPath(commitJobId)), true);
        assert.equal(
          await jobStore.exists(importNotRunPath(commitJobId)),
          true,
        );
        await revalidateState(
          lostCommit.displayId,
          'lost commit answer executed plan',
        );

        // 5. The removal fails after a definite refusal: the row stays, the plan stays
        // executed, no start leaves, and the next Execute reads the stored receipt.
        const lostAbandon = await planFor(faultActor, 'Lost Abandon');
        const abandonBody = {
          planId: lostAbandon.plan.planId,
          planRevision: lostAbandon.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        };
        startsBefore = starts.length;
        let abandonArmed = true;
        const abandonLostService = new UserImportExecute(
          {
            connection: {
              query: async (text, values) => {
                if (abandonArmed && text.includes('cc.abandon_job')) {
                  abandonArmed = false;
                  throw new Error('fixture abandon failed');
                }
                return await database.connection.query(text, values);
              },
            },
            transaction: (run) => database.transaction(run),
          },
          jobStart,
          files,
          { clock: () => Date.now() },
        );
        startFault.before = async () => {
          throw new OrchestrationStartError(true);
        };
        let abandonError = null;
        try {
          await abandonLostService.execute(
            session,
            current,
            lostAbandon.displayId,
            abandonBody,
            randomUUID(),
          );
        } catch (error) {
          abandonError = error;
        }
        startFault.before = null;
        assert.ok(abandonError, 'The definite start refusal throws.');
        assert.equal(abandonError.getStatus?.(), 503);
        assert.equal(
          abandonError.getResponse?.().reason,
          'orchestration-unavailable',
        );
        assert.equal(starts.length, startsBefore);
        const abandonJobs = await linkedApplyJobs(lostAbandon.jobId);
        assert.equal(abandonJobs.length, 1);
        const abandonJobId = abandonJobs[0].job_id;
        assert.equal(abandonJobs[0].status, 'accepted');
        assert.equal(
          await jobStore.exists(importUsersPath(abandonJobId)),
          true,
        );
        assert.equal(
          await jobStore.exists(importNotRunPath(abandonJobId)),
          true,
        );
        const abandonNext = await execute(
          faultActor,
          lostAbandon.displayId,
          abandonBody,
        );
        assert.equal(abandonNext.status, 200, abandonNext.text);
        assert.equal(abandonNext.answer.receipt.jobId, abandonJobId);
        assert.equal(starts.length, startsBefore);
        assert.equal((await linkedApplyJobs(lostAbandon.jobId)).length, 1);
        await revalidateState(
          lostAbandon.displayId,
          'failed removal executed plan',
        );
      },
    );

    await check(
      'S5-B8 an unproven send reads Unknown and never Failed',
      async () => {
        const actor = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside],
            },
          ],
        });
        const plan = await planFor(actor, 'Unknown User');
        const answered = await execute(actor, plan.displayId, {
          planId: plan.plan.planId,
          planRevision: plan.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
        });
        assert.equal(answered.status, 200, answered.text);
        const jobId = answered.answer.receipt.jobId;
        const directory = makeDirectory(
          [plan.user],
          { [plan.user]: { orgUnitPath: inside, suspended: false } },
          { shows: () => ({ suspended: false }) },
        );
        const applied = await runApplyFlow(jobId, directory);
        assert.equal(directory.writes().length, 1);
        assert.equal(applied.finalize.successCount, 0);
        assert.equal(applied.finalize.failureCount, 1);
        const job = await jobOf(jobId);
        const page = await rowsOf(actor, job.display_id);
        assert.equal(page.totals.users.unknown, 1);
        assert.equal(page.totals.users.failed, 0);
        assert.equal(page.totals.changes.unknown, 1);
        assert.equal(page.totals.changes.failed, 0);
        assert.equal(page.rows.length, 1);
        assert.equal(page.rows[0].outcome, 'unknown');
      },
    );

    await check(
      'S5-B8 execute refusals and faults hold no planted marker in an answer, a log, or a table',
      async () => {
        const marker = randomUUID().slice(0, 8);
        const attrMarker = `MKR-ATTR-${marker}`;
        const nameMarker = `MKR-NAME-${marker}`;
        const phraseMarker = `MKR-PHRASE-${marker}`;
        const markers = [attrMarker, nameMarker, phraseMarker];
        const markerActor = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside],
            },
          ],
        });
        const markerOther = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside],
            },
          ],
        });
        const noWriteMarker = await person({
          roles: [
            {
              actions: ['users:read', 'users:bulk-actions'],
              paths: [inside],
            },
          ],
        });
        const noBulkMarker = await person({
          roles: [
            {
              actions: ['users:read', 'users:write'],
              paths: [inside],
            },
          ],
        });
        const noReadMarker = await person({
          roles: [
            {
              actions: ['users:read', 'users:write', 'users:bulk-actions'],
              paths: [inside],
            },
          ],
        });
        await admin(
          `DELETE FROM cc.access_scope_paths WHERE principal_id=$1 AND action='users:read'`,
          [noReadMarker.id],
        );
        const category = await newCategory('M', [{ fieldName: 'Room' }]);
        const attrUser = await addUser({
          full_name: nameMarker,
          custom_schemas: { [category.schemaName]: { Room: 'Before' } },
        });
        const suspendUser = await addUser({ full_name: 'Marker Suspend DB' });
        const markerCsv = async () =>
          await csvWith(
            [
              {
                userId: attrUser,
                name: nameMarker,
                email: `${attrUser}@example.org`,
                path: inside,
                attributes: { [`${category.schemaName}.Room`]: attrMarker },
              },
              {
                userId: suspendUser,
                name: 'Marker Suspend Row',
                email: `${suspendUser}@example.org`,
                path: inside,
                newStatus: 'SUSPENDED',
              },
            ],
            [category],
          );
        const markerPlan = async (label) => {
          const uploaded = await upload(markerActor, await markerCsv());
          assert.equal(uploaded.status, 201, `${label}: ${uploaded.text}`);
          await runFlow(uploaded.answer.jobId);
          const proposed = await report(
            markerActor,
            uploaded.answer.displayId,
            'proposed',
          );
          assert.equal(proposed.status, 200, `${label}: ${proposed.text}`);
          const answerText = JSON.stringify(proposed.answer);
          assert.ok(
            answerText.includes(attrMarker),
            `${label}: the validated answer holds the attribute control.`,
          );
          assert.ok(
            answerText.includes(nameMarker),
            `${label}: the validated answer holds the name control.`,
          );
          return {
            jobId: uploaded.answer.jobId,
            displayId: uploaded.answer.displayId,
            plan: proposed.answer.plan,
          };
        };
        const bodyOf = (plan, extra = {}) => ({
          planId: plan.plan.planId,
          planRevision: plan.plan.revision,
          typedPhrase: USER_IMPORT_CONFIRM_PHRASE,
          ...extra,
        });
        const refusals = [];
        const recordRefusal = (name, result, status = result.status) => {
          const body =
            result !== null &&
            typeof result === 'object' &&
            'answer' in result &&
            'status' in result
              ? result.answer
              : result;
          refusals.push({
            name,
            status,
            body,
            requestId: result?.requestId,
            text: typeof result?.text === 'string' ? result.text : null,
          });
          assert.ok(
            status >= 400,
            `${name}: refused with ${status} ${JSON.stringify(body)}`,
          );
          const text = JSON.stringify(body);
          for (const planted of markers) {
            assert.equal(
              text.includes(planted),
              false,
              `${name}: the answer body holds a planted marker.`,
            );
            if (result?.text)
              assert.equal(
                result.text.includes(planted),
                false,
                `${name}: the answer text holds a planted marker.`,
              );
          }
        };
        // The successful execution is the table and log control for this check.
        const success = await markerPlan('success');
        const logStart = logs.length;
        const successAnswer = await execute(
          markerActor,
          success.displayId,
          bodyOf(success),
        );
        assert.equal(successAnswer.status, 200, successAnswer.text);
        const changeJobId = successAnswer.answer.receipt.jobId;
        const validationExecution = await adminRow(
          'SELECT execution_id FROM cc.job_executions WHERE job_id=$1 ORDER BY number DESC LIMIT 1',
          [success.jobId],
        );
        // Refusals on one open plan.
        const base = await markerPlan('base');
        recordRefusal(
          'unknown body key',
          await execute(markerActor, base.displayId, {
            ...bodyOf(base),
            extra: phraseMarker,
          }),
        );
        recordRefusal(
          'missing read',
          await execute(noReadMarker, base.displayId, {
            ...bodyOf(base),
            typedPhrase: phraseMarker,
          }),
        );
        assert.equal(refusals.at(-1).status, 403);
        recordRefusal(
          'missing write',
          await execute(noWriteMarker, base.displayId, {
            ...bodyOf(base),
            typedPhrase: phraseMarker,
          }),
        );
        assert.equal(refusals.at(-1).status, 403);
        recordRefusal(
          'missing bulk',
          await execute(noBulkMarker, base.displayId, {
            ...bodyOf(base),
            typedPhrase: phraseMarker,
          }),
        );
        assert.equal(refusals.at(-1).status, 403);
        recordRefusal(
          'other person',
          await execute(markerOther, base.displayId, {
            ...bodyOf(base),
            typedPhrase: phraseMarker,
          }),
        );
        recordRefusal(
          'cross type device job',
          await execute(markerActor, deviceJob.display_id, bodyOf(base)),
        );
        assert.equal(refusals.at(-1).status, 404);
        recordRefusal(
          'wrong phrase',
          await execute(markerActor, base.displayId, {
            ...bodyOf(base),
            typedPhrase: phraseMarker,
          }),
        );
        assert.equal(
          refusals.at(-1).body.reason,
          'phrase-mismatch',
          'The wrong-phrase refusal names phrase-mismatch.',
        );
        recordRefusal(
          'plan conflict',
          await execute(markerActor, base.displayId, {
            ...bodyOf(base),
            planRevision: base.plan.revision + 100,
          }),
        );
        assert.equal(
          refusals.at(-1).body.reason,
          'plan-conflict',
          'The conflict refusal names plan-conflict.',
        );
        const originalEtag = category.etag;
        await admin(
          'UPDATE cc.user_attribute_categories SET etag=$3 WHERE customer_id=$1 AND schema_id=$2',
          [customer, category.schemaId, '"etag-marker-2"'],
        );
        recordRefusal(
          'category changed',
          await execute(markerActor, base.displayId, bodyOf(base)),
        );
        assert.equal(
          refusals.at(-1).body.reason,
          'category-changed',
          'The category refusal names category-changed.',
        );
        await admin(
          'UPDATE cc.user_attribute_categories SET etag=$3 WHERE customer_id=$1 AND schema_id=$2',
          [customer, category.schemaId, originalEtag],
        );
        const scopeExtra = `${inside}/MarkerScope`;
        units[scopeExtra] = `ur-${randomUUID().slice(0, 12)}`;
        made.units.push(units[scopeExtra]);
        await admin(
          `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'UR')`,
          [customer, units[scopeExtra], scopeExtra],
        );
        const [{ collection: markerCollection }] = markerActor.roles;
        await admin(
          `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
           VALUES($1,$2,false,$3)`,
          [markerCollection, units[scopeExtra], scopeExtra],
        );
        await recompute(markerActor);
        recordRefusal(
          'changed scope',
          await execute(markerActor, base.displayId, bodyOf(base)),
        );
        assert.equal(refusals.at(-1).status, 409);
        assert.equal(refusals.at(-1).body.reason, 'scope-changed');
        const nothingPlan = await markerPlan('nothing');
        const expired = await markerPlan('expired');
        const expiredHolder = await connect('postgres', 'cc-app');
        try {
          await expiredHolder.query('BEGIN');
          await expiredHolder.query(
            'ALTER TABLE cc.job_executions DISABLE TRIGGER job_executions_state',
          );
          await expiredHolder.query(
            `UPDATE cc.job_executions SET finished_at=finished_at - interval '2 hours' WHERE execution_id=$1`,
            [expired.plan.planId],
          );
          await expiredHolder.query(
            'ALTER TABLE cc.job_executions ENABLE TRIGGER job_executions_state',
          );
          await expiredHolder.query('COMMIT');
        } catch (error) {
          await expiredHolder.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          await close(expiredHolder);
        }
        recordRefusal(
          'expired plan',
          await execute(markerActor, expired.displayId, bodyOf(expired)),
        );
        assert.equal(
          refusals.at(-1).body.reason,
          'plan-expired',
          'The expired refusal names plan-expired.',
        );
        // Scope-6 faults over HTTP.
        const definite = await markerPlan('definite');
        startFault.before = async () => {
          throw new OrchestrationStartError(true);
        };
        recordRefusal(
          'definite refusal',
          await execute(markerActor, definite.displayId, bodyOf(definite)),
        );
        startFault.before = null;
        assert.equal(refusals.at(-1).body.reason, 'orchestration-unavailable');
        const fileFault = await markerPlan('file');
        storeFault.match = (path) => path.endsWith('jobConfig.json');
        recordRefusal(
          'file fault',
          await execute(markerActor, fileFault.displayId, bodyOf(fileFault)),
        );
        storeFault.match = null;
        assert.equal(refusals.at(-1).body.reason, 'job-store-unavailable');
        const lostAnswer = await markerPlan('lost-answer');
        startFault.before = async (input) => {
          starts.push(input);
          throw new OrchestrationStartError(false);
        };
        recordRefusal(
          'lost start answer',
          await execute(markerActor, lostAnswer.displayId, bodyOf(lostAnswer)),
        );
        startFault.before = null;
        assert.equal(refusals.at(-1).body.reason, 'orchestration-unavailable');
        // The two service faults of scope 6 through a direct service call.
        const session = await auth.authenticate(
          markerActor.headers.cookie,
          'identity:read',
          randomUUID(),
        );
        const current = await usersService.sync(session);
        const lostCommit = await markerPlan('lost-commit');
        let commitArmed = true;
        let commitCalls = 0;
        const commitLostService = new UserImportExecute(
          {
            connection: database.connection,
            transaction: async (run) => {
              const result = await database.transaction(run);
              commitCalls += 1;
              if (commitArmed && commitCalls === 2) {
                commitArmed = false;
                throw new Error('fixture commit answer lost');
              }
              return result;
            },
          },
          jobStart,
          files,
          { clock: () => Date.now() },
        );
        let commitError = null;
        try {
          await commitLostService.execute(
            session,
            current,
            lostCommit.displayId,
            bodyOf(lostCommit),
            randomUUID(),
          );
        } catch (error) {
          commitError = error;
        }
        assert.ok(commitError, 'The lost commit answer throws.');
        assert.equal(commitError.getStatus?.(), 503);
        recordRefusal('lost commit answer', commitError.getResponse(), 503);
        assert.equal(
          JSON.stringify(commitError.getResponse()).includes(attrMarker) ||
            JSON.stringify(commitError.getResponse()).includes(nameMarker) ||
            JSON.stringify(commitError.getResponse()).includes(phraseMarker),
          false,
        );
        const lostAbandon = await markerPlan('lost-abandon');
        let abandonArmed = true;
        const abandonLostService = new UserImportExecute(
          {
            connection: {
              query: async (text, values) => {
                if (abandonArmed && text.includes('cc.abandon_job')) {
                  abandonArmed = false;
                  throw new Error('fixture abandon failed');
                }
                return await database.connection.query(text, values);
              },
            },
            transaction: (run) => database.transaction(run),
          },
          jobStart,
          files,
          { clock: () => Date.now() },
        );
        startFault.before = async () => {
          throw new OrchestrationStartError(true);
        };
        let abandonError = null;
        try {
          await abandonLostService.execute(
            session,
            current,
            lostAbandon.displayId,
            bodyOf(lostAbandon),
            randomUUID(),
          );
        } catch (error) {
          abandonError = error;
        }
        startFault.before = null;
        assert.ok(abandonError, 'The failed removal throws.');
        assert.equal(abandonError.getStatus?.(), 503);
        recordRefusal('failed removal', abandonError.getResponse(), 503);
        // Nothing to run: both proposals are already true at Execute.
        await admin(
          'UPDATE cc.users SET custom_schemas=$1::jsonb WHERE customer_id=$2 AND user_id=$3',
          [
            JSON.stringify({ [category.schemaName]: { Room: attrMarker } }),
            customer,
            attrUser,
          ],
        );
        await admin(
          'UPDATE cc.users SET suspended=true WHERE customer_id=$1 AND user_id=$2',
          [customer, suspendUser],
        );
        recordRefusal(
          'nothing to run',
          await execute(
            markerActor,
            nothingPlan.displayId,
            bodyOf(nothingPlan),
          ),
        );
        assert.equal(refusals.at(-1).status, 409);
        assert.equal(refusals.at(-1).body.reason, 'nothing-to-run');
        // Selection too large: 2,501 users with 100 attribute changes each exceed 250,000 changes.
        const limitFields = Array.from(
          { length: 100 },
          (_, index) => `F${String(index).padStart(2, '0')}`,
        );
        const limitCategory = await newCategory(
          'L',
          limitFields.map((fieldName) => ({ fieldName })),
        );
        const limitIds = Array.from(
          { length: 2501 },
          (_, index) => `ur-lim-${marker}-${String(index).padStart(4, '0')}`,
        );
        made.users.push(...limitIds);
        await admin(
          `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,full_name,given_name,family_name,suspended,archived,two_step_enrolled,is_admin,is_delegated_admin,aliases,last_entity_sync)
           SELECT $1, t.id, t.id || '@example.org', $2,
                  CASE WHEN t.ord=1 THEN $3 ELSE 'Limit ' || t.ord END,
                  'UR', 'Name', false, false, false, false, false, '[]'::jsonb, clock_timestamp()
             FROM unnest($4::text[]) WITH ORDINALITY AS t(id,ord)`,
          [customer, inside, nameMarker, limitIds],
        );
        const limitRows = limitIds.map((id, index) => {
          const attributes = {};
          for (const field of limitFields)
            attributes[`${limitCategory.schemaName}.${field}`] =
              index === 0 && field === 'F00' ? attrMarker : `V${index}`;
          return {
            userId: id,
            name: index === 0 ? nameMarker : `Limit ${index + 1}`,
            email: `${id}@example.org`,
            path: inside,
            attributes,
          };
        });
        const limitCsv = await csvWith(limitRows, [limitCategory]);
        const limitUploaded = await upload(markerActor, limitCsv);
        assert.equal(limitUploaded.status, 201, limitUploaded.text);
        await runFlow(limitUploaded.answer.jobId);
        const limitProposed = await report(
          markerActor,
          limitUploaded.answer.displayId,
          'proposed',
        );
        assert.equal(limitProposed.status, 200, limitProposed.text);
        assert.equal(limitProposed.answer.plan.state, 'open');
        const limitStarts = starts.length;
        recordRefusal(
          'selection too large',
          await execute(markerActor, limitUploaded.answer.displayId, {
            planId: limitProposed.answer.plan.planId,
            planRevision: limitProposed.answer.plan.revision,
            typedPhrase: phraseMarker,
          }),
        );
        assert.equal(refusals.at(-1).status, 413);
        assert.equal(refusals.at(-1).body.reason, 'selection-too-large');
        assert.equal(starts.length, limitStarts);
        assert.equal(
          (await linkedApplyJobs(limitUploaded.answer.jobId)).length,
          0,
        );
        // The log sink finds its control line and holds no marker.
        log(`control-line ${changeJobId}`);
        const window = logs.slice(logStart);
        assert.ok(
          window.some((line) => line.includes(`control-line ${changeJobId}`)),
          'The log sink holds the control line.',
        );
        for (const line of window)
          for (const planted of markers)
            assert.equal(
              line.includes(planted),
              false,
              'The log sink holds a planted marker.',
            );
        for (const refusal of refusals) {
          if (
            refusal.name === 'lost commit answer' ||
            refusal.name === 'failed removal'
          )
            continue;
          assert.ok(
            typeof refusal.requestId === 'string' &&
              refusal.requestId.length > 0,
            `${refusal.name}: the refusal carries its correlation id.`,
          );
          if (refusal.status >= 500) {
            const line = window.find(
              (entry) =>
                entry.includes(refusal.requestId) &&
                entry.includes('"status":503'),
            );
            assert.ok(
              line,
              `${refusal.name}: the filter log line stands for its request.`,
            );
          }
        }
        // Each table finds its control row and holds no marker.
        const tableText = async (table) =>
          (
            await adminRow(
              `SELECT COALESCE(string_agg(to_jsonb(t)::text, E'\\n'), '') AS text FROM cc.${table} t`,
            )
          ).text ?? '';
        for (const [table, control] of [
          ['jobs', changeJobId],
          ['job_executions', validationExecution.execution_id],
          ['job_execution_steps', validationExecution.execution_id],
          ['job_execution_batches', validationExecution.execution_id],
          ['job_publications', success.jobId],
          ['import_plans', success.jobId],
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
              `${table} holds a planted marker.`,
            );
        }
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
    if (b8Credential?.envelope === null)
      await admin(
        'UPDATE cc.google_credentials SET envelope=NULL WHERE id=$1',
        [b8Credential.credential],
      );
    if (b8Credential?.delegated_subject === null)
      await admin(
        'UPDATE cc.google_credentials SET delegated_subject=NULL WHERE id=$1',
        [b8Credential.credential],
      );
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
