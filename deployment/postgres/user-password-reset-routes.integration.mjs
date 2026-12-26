import assert from 'node:assert/strict';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomInt,
  randomUUID,
} from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import 'reflect-metadata';
import { CredentialCipher } from '../../libs/google-connection/src/lib/credential.ts';
import { fakeGoogleTransport } from '../../libs/google-connection/src/lib/transport-fake.mjs';
import { proxyApplication } from '../bootstrap/application-edge.mjs';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

const require = createRequire(import.meta.url);
const GOOGLE_ISSUER = 'https://accounts.google.com';
const RESET = 'users:reset-password';
const stored = (outcome, reason = null, refusal = null) => ({
  outcome,
  reason,
  refusal,
});
const digest = (text) => createHash('sha256').update(text).digest('hex');
/** Wait until a condition holds, and fail after 10 seconds. */
const until = async (condition) => {
  const end = Date.now() + 10_000;
  while (!condition()) {
    assert.ok(Date.now() < end, 'The condition never held.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
/** One made-up password of printable ASCII. No file and no log of a run holds one. */
const madeUpPassword = () =>
  Array.from({ length: 24 }, () =>
    String.fromCharCode(randomInt(33, 127)),
  ).join('');

/**
 * The password reset of one user against PostgreSQL (Users S4-R2, design sections 3, 4, 6, and 10).
 *
 * Each request passes the production edge, body parser, guard, controller, service, and filter, and
 * the functions of migrations 087 and 089 decide as the runtime role. A double replaces the transport
 * of Google. Redis is a map, and no job file exists.
 */
export async function qualifyUserPasswordResetRoutes({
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
    { JobsController },
    { JobsService },
    { JobRouteSwitch },
    { JobService },
    { UserPasswordResets },
    { UserPasswordResetsController },
  ] = await Promise.all([
    import(`${api}/auth/auth.guard.ts`),
    import(`${api}/auth/auth.service.ts`),
    import(`${api}/database/database.service.ts`),
    import(`${api}/security.ts`),
    import(`${api}/request-body.ts`),
    import(`${api}/jobs/jobs.controller.ts`),
    import(`${api}/jobs/jobs.service.ts`),
    import(`${api}/jobs/job-route-switch.ts`),
    import(`${api}/jobs/job-service.ts`),
    import(`${api}/users/user-password-resets.ts`),
    import(`${api}/users/user-password-resets.controller.ts`),
  ]);

  const results = [];
  const failures = [];
  const made = {
    principals: [],
    roles: [],
    collections: [],
    assignments: [],
    invitations: [],
    units: [],
    users: [],
  };
  const admin = async (text, values = []) =>
    (await migrator.query(text, values)).rows;
  const adminRow = async (text, values = []) => (await admin(text, values))[0];

  const connection = await adminRow(
    `SELECT c.customer_id AS customer,c.generation,c.active,c.credential_id AS credential,g.envelope,
       g.delegated_subject AS subject
      FROM cc.google_connection c JOIN cc.google_credentials g ON g.id=c.credential_id WHERE c.singleton`,
  );
  const { customer, generation, credential, subject } = connection;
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
      [credential, envelope && JSON.stringify(envelope)],
    );
  };

  const inside = `/RR-${randomUUID().slice(0, 8)}`;
  const outside = `${inside}-out`;
  const units = {};
  /** The sessions. Redis holds them in production. */
  const entries = new Map();
  const cache = {
    get: async (key) => entries.get(key) ?? null,
    expire: async (key) => (entries.has(key) ? 1 : 0),
    swap: async (key, _old, next) => entries.set(key, next),
    replace: async (key, _old, next) => entries.set(key, next),
  };
  const recompute = ({ id }) =>
    admin('SELECT cc.recompute_access_scope(ARRAY[$1::uuid])', [id]);
  const assign = async ({ id }, role, collection = null) => {
    const assignment = randomUUID();
    made.assignments.push(assignment);
    await admin(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [assignment, id, role, collection],
    );
  };
  const setRole = async ({ role }, actions) => {
    await admin('DELETE FROM cc.access_role_actions WHERE role_id=$1', [role]);
    await admin(
      'INSERT INTO cc.access_role_actions(role_id,action) SELECT $1,unnest($2::text[])',
      [role, actions],
    );
  };
  /** One person with platform grants and with one role over a unit. */
  const person = async ({
    platform = [],
    scoped = [],
    unit = inside,
    from = issuer,
    subject: signsIn,
  } = {}) => {
    const id = randomUUID();
    made.principals.push(id);
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,'RR')`,
      [id, from, signsIn ?? `rr-${id}`],
    );
    await admin(
      `INSERT INTO cc.application_grants(principal_id,action,scope)
        SELECT $1,unnest($2::text[]),'{"kind":"platform"}'`,
      [id, platform],
    );
    const [role, collection] = [randomUUID(), randomUUID()];
    if (scoped.length) {
      made.roles.push(role);
      made.collections.push(collection);
      await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
        role,
        `RR ${role}`,
      ]);
      await setRole({ role }, scoped);
      await admin(
        'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
        [collection, customer, `RR ${collection}`],
      );
      await admin(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
         VALUES($1,$2,false,$3)`,
        [collection, units[unit], unit],
      );
      await assign({ id }, role, collection);
      await recompute({ id });
    }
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
    const cookie = `__Host-cc-session=${token}`;
    return { id, role, headers: { cookie, 'x-csrf-token': csrfToken } };
  };
  const addUser = async (columns = {}) => {
    const id = `rr-${randomUUID()}`;
    made.users.push(id);
    const row = {
      customer_id: customer,
      user_id: id,
      primary_email: `${id}@example.org`,
      org_unit_path: inside,
      full_name: 'RR Name',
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

  /** Google: the live values that differ from the default user, the roles, and the answer. */
  let google;
  const google0 = () => {
    google = { live: {}, roles: {}, patch: undefined, onRoles: undefined };
  };
  const sent = [];
  const answers = {
    GET: ({ key }) => ({
      body: {
        id: key,
        primaryEmail: `${key}@example.org`,
        orgUnitPath: inside,
        isAdmin: false,
        isDelegatedAdmin: false,
        ...google.live,
      },
    }),
    roles: async () => {
      await google.onRoles?.();
      return {
        body: { kind: 'admin#directory#roleAssignments', ...google.roles },
      };
    },
    PATCH: async (request) => {
      sent.push(request);
      return (await google.patch?.(request)) ?? { body: { id: request.key } };
    },
  };
  const check = async (name, body) => {
    google0();
    sent.length = 0;
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.message}`);
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };

  // The password of the role is not enumerable, so a spread of the parameters drops it.
  const { host, port, user, password } = runtime.connectionParameters;
  const { database: name } = runtime.connectionParameters;
  const pool = new Pool({
    ...{ host, port, user, password },
    database: name,
    max: 4,
  });
  pool.on('error', () => undefined);
  const database = new DatabaseService({ deployment: undefined });
  database.pool = pool;
  const key = randomBytes(32);
  const configuration = {
    deployment: {
      phase: 3,
      googleConnection: { keyId: 'rr-key', encryptionKeySecretRef: 'rr' },
    },
    auth: { publicOrigin: '', sessionIdleSeconds: 3_600 },
    secret: () => Buffer.from(key),
  };
  const auth = new AuthService(configuration, database, cache);
  const jobs = new JobsService(database, {
    location: 'none',
    store: async () => assert.fail('A reset has no job file.'),
  });
  const timer = new JobService({ database, cache: {} });
  const unread = new Proxy(
    {},
    { get: () => () => assert.fail('No check uses this route.') },
  );

  // esbuild emits no decorator metadata, so the suite names the constructor tokens.
  class ConfigurationServiceToken {}
  for (const [tokens, target] of [
    [[JobsService, AuthService, JobRouteSwitch], JobsController],
    [[UserPasswordResets, AuthService], UserPasswordResetsController],
    [[AuthService, core.Reflector, ConfigurationServiceToken], AuthGuard],
  ])
    Reflect.defineMetadata('design:paramtypes', tokens, target);
  class ResetRoutesModule {}
  common.Module({
    controllers: [JobsController, UserPasswordResetsController],
    providers: [
      { provide: JobsService, useValue: jobs },
      { provide: AuthService, useValue: auth },
      {
        provide: JobRouteSwitch,
        useValue: new JobRouteSwitch({
          jobs,
          reads: unread,
          executionCancel: unread,
          executionReads: unread,
        }),
      },
      {
        provide: UserPasswordResets,
        useValue: new UserPasswordResets(database, configuration),
      },
      { provide: ConfigurationServiceToken, useValue: configuration },
      { provide: core.Reflector, useValue: new core.Reflector() },
    ],
  })(ResetRoutesModule);
  const app = await core.NestFactory.create(ResetRoutesModule, {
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
  const call = async (caller, method, path, body) => {
    const response = await fetch(`${origin}/api/${path}`, {
      method,
      headers: {
        ...caller.headers,
        origin,
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const headers = Object.fromEntries(response.headers);
    const correlationId = headers['x-correlation-id'];
    delete headers['x-correlation-id'];
    delete headers['date'];
    const { status } = response;
    if (body?.password)
      for (const held of [text, JSON.stringify(headers), ...logs])
        assert.ok(!held.includes(body.password), 'An answer holds a password.');
    return {
      plain: { status, text, headers },
      answer: [status, JSON.parse(text)],
      correlationId,
    };
  };
  const bodyOf = (userId, more = {}) => ({
    requestId: randomUUID(),
    userId,
    password: madeUpPassword(),
    changeAtNextSignIn: true,
    ...more,
  });
  const post = (caller, body) =>
    call(caller, 'POST', 'users/password-resets', body);
  const reset = (caller, userId, more) => post(caller, bodyOf(userId, more));
  const read = (caller, requestId) =>
    call(caller, 'GET', `users/password-resets/${requestId}`);
  const refusal = (reason, refused) => ({
    reason,
    ...(refused ? { refusal: refused } : {}),
  });
  const protectedBy = (fact) => refusal('account-protected', fact);
  const jobsOf = ({ id }) =>
    admin('SELECT * FROM cc.jobs WHERE requested_by=$1', [id]);

  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' },
  });
  const transport = fakeGoogleTransport((request) =>
    answers[request.kind]?.(request),
  );
  try {
    await setConnection(
      true,
      new CredentialCipher('rr-key', key).seal(
        {
          subject,
          serviceAccount: {
            type: 'service_account',
            client_id: '100000000000000000001',
            client_email: 'fixture@project.iam.gserviceaccount.com',
            ['private_key']: privateKey,
            private_key_id: 'fixture',
            token_uri: 'https://oauth2.googleapis.com/token',
          },
        },
        { recordId: credential, customerId: customer, generation },
      ),
    );
    for (const path of [inside, outside]) {
      units[path] = `rr-${randomUUID().slice(0, 12)}`;
      made.units.push(units[path]);
      await admin(
        `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'RR')`,
        [customer, units[path], path],
      );
    }
    await app.listen(0, '127.0.0.1');
    await new Promise((resolve) => edge.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${edge.address().port}`;
    configuration.auth.publicOrigin = origin;

    const catalog = await admin('SELECT action FROM cc.application_actions');
    const writes = ['users:write', 'users:bulk-actions'];
    /** The one right of these persons is User Password Reset, over one unit. */
    const resetter = await person({ scoped: [RESET] });
    const other = await person({ scoped: [RESET] });
    const full = await person({
      platform: catalog.map(({ action }) => action),
      from: GOOGLE_ISSUER,
    });
    const superAdmin = await person();
    const { role_id: superRole } = await adminRow(
      "SELECT role_id FROM cc.access_roles WHERE builtin='asset-super-admin'",
    );
    await assign(superAdmin, superRole);
    await recompute(superAdmin);

    await check(
      'RR a reset needs User Password Reset: a person with User Write, User Bulk Actions, and Audit gets 403, and no job exists',
      async () => {
        const target = await addUser();
        const rights = { platform: ['audit:read'], scoped: writes };
        for (const writer of [
          await person(rights),
          await person({ platform: ['users:read', ...writes, 'audit:read'] }),
        ]) {
          const refused = await reset(writer, target);
          assert.equal(refused.plain.status, 403, refused.plain.text);
          assert.deepEqual(
            await admin(
              'SELECT event,actor_id AS actor,detail FROM cc.security_events WHERE correlation_id=$1',
              [refused.correlationId],
            ),
            [{ event: 'access-denied', actor: writer.id, detail: RESET }],
          );
          assert.deepEqual(await jobsOf(writer), []);
        }
        assert.deepEqual(sent, []);
        // The one right alone is enough. The job names the action and the request, and no value.
        const done = await reset(resetter, target);
        assert.deepEqual(done.answer, [200, stored('done')]);
        const [job] = await jobsOf(resetter);
        assert.deepEqual(
          [job.type, job.action, job.correlation_id, job.target_org_unit_paths],
          ['userPasswordReset', 'reset-password', done.correlationId, [inside]],
        );
        assert.deepEqual(
          sent.map((part) => [part.key, Object.keys(part.body).toSorted()]),
          [[target, ['changePasswordAtNextLogin', 'password']]],
        );
      },
    );

    await check(
      'RR a user outside, a removed user, and an unknown ID answer the same bytes, and none of them writes a job',
      async () => {
        const before = await jobsOf(resetter);
        const refused = [];
        for (const target of [
          await addUser({ org_unit_path: outside }),
          await addUser({ removed_at: new Date() }),
          `rr-${randomUUID()}`,
        ])
          refused.push((await reset(resetter, target)).plain);
        assert.deepEqual(refused[1], refused[0]);
        assert.deepEqual(refused[2], refused[0]);
        assert.deepEqual(
          [refused[0].status, JSON.parse(refused[0].text)],
          [404, refusal('user-not-found')],
        );
        assert.deepEqual(await jobsOf(resetter), before);
        assert.deepEqual(sent, []);
      },
    );

    await check(
      'RR two equal requests at one time give one send, and a changed request with the same ID gives 409 and no send',
      async () => {
        const [target, another] = [await addUser(), await addUser()];
        const body = bodyOf(target);
        let release;
        google.patch = () => new Promise((resolve) => (release = resolve));
        const both = [post(resetter, body), post(resetter, body)];
        // Google holds the send, so the first answer belongs to the repeated request.
        const repeated = await Promise.race(both);
        assert.deepEqual(repeated.answer, [200, stored('running')]);
        const running = await reset(other, target);
        assert.deepEqual(running.answer, [409, refusal('reset-running')]);
        await until(() => release);
        release();
        const answered = (await Promise.all(both)).map(({ answer }) => answer);
        // Either request can win, so the outcome gives the order.
        const byOutcome = ([, one], [, two]) =>
          String(one.outcome).localeCompare(two.outcome);
        assert.deepEqual(answered.toSorted(byOutcome), [
          [200, stored('done')],
          [200, stored('running')],
        ]);
        google.patch = undefined;
        assert.deepEqual((await post(resetter, body)).answer, [
          200,
          stored('done'),
        ]);
        for (const [caller, more] of [
          [other, {}],
          [resetter, { userId: another }],
          [resetter, { changeAtNextSignIn: false }],
        ]) {
          const changed = await post(caller, { ...body, ...more });
          assert.deepEqual(changed.answer, [409, refusal('request-conflict')]);
        }
        assert.equal(sent.length, 1);
        assert.ok(sent[0].body.password === body.password);
      },
    );

    await check(
      'RR each live value of Google stops the send, and the cached value does not',
      async () => {
        const administrator = ['account-protected', 'google-administrator'];
        const connected = ['account-protected', 'connection-account'];
        for (const [label, live, [reason, fact = null], roles = {}] of [
          ['orgUnitPath', { orgUnitPath: outside }, ['permission-changed']],
          ['primaryEmail', { primaryEmail: subject }, connected],
          ['aliases', { aliases: ['a@example.org', subject] }, connected],
          // The address of the connection in an alias domain. No sync reads this list.
          [
            'nonEditableAliases',
            { nonEditableAliases: [subject.toUpperCase()] },
            connected,
          ],
          ['isAdmin', { isAdmin: true }, administrator],
          ['isDelegatedAdmin', { isDelegatedAdmin: true }, administrator],
          ['hasAdminRole', {}, administrator, { items: [{ roleId: '1' }] }],
        ]) {
          const target = await addUser();
          Object.assign(google, { live, roles });
          const body = bodyOf(target);
          const expected = [200, stored('failed', reason, fact)];
          assert.deepEqual(
            (await post(resetter, body)).answer,
            expected,
            label,
          );
          assert.deepEqual(
            (await read(resetter, body.requestId)).answer,
            expected,
            label,
          );
        }
        assert.deepEqual(sent, []);
        google0();
        // An old cached flag refuses before the job. The live value decides the other direction.
        const flagged = await addUser({ is_delegated_admin: true });
        assert.deepEqual((await reset(resetter, flagged)).answer, [
          409,
          protectedBy('google-administrator'),
        ]);
        // A right that ends between the reads and the admission.
        const leaver = await person({ scoped: [RESET] });
        google.onRoles = async () => {
          await setRole(leaver, ['users:read']);
          await recompute(leaver);
        };
        assert.deepEqual((await reset(leaver, await addUser())).answer, [
          200,
          stored('failed', 'permission-changed'),
        ]);
        assert.deepEqual(sent, []);
      },
    );

    await check(
      'RR a Campus Commander account and a person with an invitation are open to a full platform administrator alone',
      async () => {
        const member = await addUser();
        await person({ from: GOOGLE_ISSUER, subject: member });
        const invited = await addUser();
        const [tokenHash, browserHash] = [1, 2].map(() =>
          digest(randomBytes(16)),
        );
        const run = async (text, values) =>
          (await pool.query(`SELECT ${text} AS result`, values)).rows[0].result;
        const invitation = await run(
          `cc.create_invitation($1,1,'RR',$2,$3,'[]',24,$4)`,
          [full.id, invited, tokenHash, randomUUID()],
        );
        made.invitations.push(invitation);
        const refuses = async (label, target) => {
          for (const caller of [resetter, superAdmin])
            assert.deepEqual(
              (await reset(caller, target)).answer,
              [409, protectedBy('campus-commander-account')],
              label,
            );
        };
        await refuses('a Campus Commander account', member);
        // The person of the invitation gets the link, signs in, and waits for the confirmation.
        await refuses('an issued invitation', invited);
        assert.equal(
          await run('cc.claim_invitation($1,$2,$3,$4)', [
            ...[tokenHash, browserHash, GOOGLE_ISSUER, randomUUID()],
          ]),
          invitation,
        );
        await refuses('an open sign-in', invited);
        assert.equal(
          await run(`cc.verify_invitation($1,$2,$3,$4,'RR',$5)`, [
            ...[invitation, browserHash, GOOGLE_ISSUER, invited, randomUUID()],
          ]),
          true,
        );
        await refuses('a sign-in without a confirmation', invited);
        assert.deepEqual(sent, []);
        for (const target of [member, invited])
          assert.deepEqual((await reset(full, target)).answer, [
            200,
            stored('done'),
          ]);
        // An ended invitation protects nobody.
        assert.equal(
          await run('cc.revoke_invitation($1,1,$2,3,$3)', [
            ...[full.id, invitation, randomUUID()],
          ]),
          true,
        );
        assert.deepEqual((await reset(resetter, invited)).answer, [
          200,
          stored('done'),
        ]);
        assert.equal(sent.length, 3);
      },
    );

    await check(
      'RR the person who started a reset reads it after a lost permission, and another person gets the answer of an unknown ID',
      async () => {
        const starter = await person({ scoped: [RESET] });
        const body = bodyOf(await addUser());
        assert.deepEqual((await post(starter, body)).answer, [
          200,
          stored('done'),
        ]);
        await setRole(starter, ['devices:read']);
        await recompute(starter);
        assert.equal((await post(starter, body)).plain.status, 403);
        const own = await read(starter, body.requestId);
        assert.deepEqual(own.answer, [200, stored('done')]);
        const unknown = await read(starter, randomUUID());
        assert.deepEqual(unknown.answer, [
          404,
          refusal('password-reset-not-found'),
        ]);
        for (const caller of [other, full])
          assert.deepEqual(
            (await read(caller, body.requestId)).plain,
            unknown.plain,
          );
      },
    );

    await check(
      'RR the job page of a reset opens without a job file: one row, no targets, and no cancel',
      async () => {
        const starter = await person({ scoped: [RESET] });
        const viewer = await person({ scoped: ['jobs:read'] });
        const manager = await person({
          platform: ['jobs:read', 'jobs:manage'],
        });
        const auditor = await person({ platform: ['audit:read'] });
        const stranger = await person({ scoped: ['jobs:read'], unit: outside });
        const target = await addUser();
        google.patch = () => ({
          status: 400,
          body: { error: { errors: [{ reason: 'invalid' }] } },
        });
        await reset(starter, target);
        const [{ display_id: id }] = await jobsOf(starter);
        const row = {
          operation: 1,
          userId: target,
          userName: 'RR Name',
          primaryEmail: `${target}@example.org`,
          currentValue: null,
          newValue: null,
          outcome: 'failed',
          failureText: 'Google refused the change.',
        };
        for (const [label, caller] of Object.entries({
          starter,
          viewer,
          manager,
          auditor,
        })) {
          const [status, page] = (
            await call(caller, 'GET', `jobs/${id}/account-rows`)
          ).answer;
          assert.deepEqual([status, page.rows], [200, [row]], label);
          assert.deepEqual([page.totals.all, page.totals.failed], [1, 1]);
          const targets = await call(caller, 'GET', `jobs/${id}/targets`);
          assert.deepEqual(
            targets.answer,
            [409, refusal('job-targets-unavailable')],
            label,
          );
          const [opened, detail] = (await call(caller, 'GET', `jobs/${id}`))
            .answer;
          assert.deepEqual([opened, detail.canCancel], [200, false], label);
        }
        for (const path of [`jobs/${id}`, `jobs/${id}/account-rows`])
          assert.deepEqual((await call(stranger, 'GET', path)).answer, [
            404,
            refusal('job-not-found'),
          ]);
      },
    );

    await check(
      'RR an Unknown reset names no refusal on its job page',
      async () => {
        const starter = await person({ scoped: [RESET] });
        const viewer = await person({ scoped: ['jobs:read'] });
        const target = await addUser();
        google.patch = () => ({
          status: 403,
          body: { error: { errors: [{ reason: 'backendError' }] } },
        });
        const body = bodyOf(target);
        const storedRow = [200, stored('unknown', 'permission-denied')];
        assert.deepEqual((await post(starter, body)).answer, storedRow);
        assert.deepEqual(
          (await read(starter, body.requestId)).answer,
          storedRow,
        );
        const [{ display_id: id }] = await jobsOf(starter);
        const [status, page] = (
          await call(viewer, 'GET', `jobs/${id}/account-rows`)
        ).answer;
        assert.deepEqual(
          [status, page.rows],
          [
            200,
            [
              {
                operation: 1,
                userId: target,
                userName: 'RR Name',
                primaryEmail: `${target}@example.org`,
                currentValue: null,
                newValue: null,
                outcome: 'unknown',
                failureText: 'Google did not confirm the new password.',
              },
            ],
          ],
        );
      },
    );

    await check(
      'RR the timer settles a lost reset, and a late answer of Google changes nothing',
      async () => {
        const target = await addUser();
        const body = bodyOf(target);
        let release;
        google.patch = () => new Promise((resolve) => (release = resolve));
        const late = post(resetter, body);
        await until(() => release);
        const settled = async () =>
          (await timer.settleLostPasswordResets()) &&
          (await read(resetter, body.requestId)).answer;
        // The reset still runs, so the timer keeps it open.
        assert.deepEqual(await settled(), [200, stored('running')]);
        await admin(
          `UPDATE cc.user_password_resets SET created_at=created_at-interval '1 hour',
             send_started_at=clock_timestamp()-interval '41 seconds' WHERE request_id=$1`,
          [body.requestId],
        );
        const lost = [200, stored('unknown', 'interrupted')];
        assert.deepEqual(await settled(), lost);
        release();
        assert.deepEqual((await late).answer, lost);
        google.patch = undefined;
        assert.deepEqual((await reset(resetter, target)).answer, [
          200,
          stored('done'),
        ]);
        assert.equal(sent.length, 2);
      },
    );
  } finally {
    transport.mock.restore();
    edge.closeAllConnections();
    await new Promise((resolve) => edge.close(resolve));
    await app.close();
    await pool.end();
    await setConnection(connection.active, connection.envelope);
    const started = await admin(
      'SELECT job_id FROM cc.jobs WHERE requested_by=ANY($1::uuid[])',
      [made.principals],
    );
    const ids = started.map((row) => row.job_id);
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
        [made.principals, made.invitations],
      );
      await superuser.query('COMMIT');
    } finally {
      await close(superuser);
    }
    for (const table of [
      'user_password_resets',
      'job_publications',
      'job_detail_items',
    ])
      await admin(`DELETE FROM cc.${table} WHERE job_id=ANY($1::uuid[])`, [
        ids,
      ]);
    await clearJobs(admin, 'j.job_id=ANY($1::uuid[])', [ids]);
    for (const { name: sequence, last } of numbers)
      await admin(
        'SELECT setval($1::regclass,COALESCE($2::bigint,1),$2::bigint IS NOT NULL)',
        [sequence, last],
      );
    await admin('DELETE FROM cc.users WHERE user_id=ANY($1)', [made.users]);
    await clearAccessRows(admin, made);
    await admin('DELETE FROM cc.org_units WHERE org_unit_id=ANY($1)', [
      made.units,
    ]);
    for (const [table, column] of [
      ['application_invitations', 'created_by'],
      ['application_grants', 'principal_id'],
      ['application_principals', 'id'],
    ])
      await admin(`DELETE FROM cc.${table} WHERE ${column}=ANY($1::uuid[])`, [
        made.principals,
      ]);
  }
  if (failures.length)
    throw new Error(
      `Password reset route checks failed: ${failures.join(' | ')}`,
    );
  return results;
}
