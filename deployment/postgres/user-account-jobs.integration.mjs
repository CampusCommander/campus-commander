import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  USER_ACCOUNT_CONFIRM_PHRASES,
  USER_ACCOUNT_PREVIEW_ACTIONS,
} from '@campus/application-contracts';
import * as batchDouble from '../../libs/google-connection/src/lib/batch-fake.mjs';
import {
  accountDirectory,
  accountItem,
  startAccountRun,
} from '../../worker/src/user-account-job.fixture.mjs';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

/**
 * Users S4-B2: migration 088 (docs/superpowers/specs/2026-12-23-user-account-actions-design.md
 * sections 1, 2, 8, 9, and 11).
 *
 * The suite covers the type row, the grants, the freshness stamp, the account cache function, and
 * the confirm pair. The scope screen of a move is in batch-scope-screen.integration.mjs. A trial
 * that changes a shared row runs in a transaction that rolls back. The two checks that commit such
 * a change copy the rows first and write them back.
 *
 * Users S4-W2 adds the checks "UA run". Each one runs the production frame on the runtime role
 * against a Google double, so no request leaves the process.
 */
export async function qualifyUserAccountJobs({
  runtime,
  migrator,
  connect,
  close,
  issuer,
  password,
}) {
  const results = [];
  const failures = [];
  const made = {
    principals: [],
    roles: [],
    collections: [],
    assignments: [],
    users: [],
    units: [],
    jobs: [],
  };

  const admin = async (text, values = []) =>
    (await migrator.query(text, values)).rows;
  const adminRow = async (text, values = []) => (await admin(text, values))[0];
  /** Call one `cc` function on one session and answer its result. */
  const call = async (session, name, ...values) =>
    (
      await session.query(
        `SELECT cc.${name}(${values.map((_, index) => `$${index + 1}`).join(',')}) AS result`,
        values,
      )
    ).rows[0].result;

  const check = async (name, body) => {
    try {
      await body();
      results.push(`${name}: pass`);
    } catch (error) {
      failures.push(name);
      results.push(`${name}: FAIL ${error.code ?? ''} ${error.message}`);
    }
    process.stderr.write(`check ${results.at(-1)}\n`);
  };
  const refuses = (promise, code, message, label = '') =>
    assert.rejects(
      promise,
      (error) => {
        assert.equal(error.code, code, `${label} ${error.message}`);
        if (message !== undefined) assert.equal(error.message, message, label);
        return true;
      },
      label,
    );

  /** Run a body on the migrator session and roll every change back. */
  const trial = async (body) => {
    await migrator.query('BEGIN');
    try {
      return await body();
    } finally {
      await migrator.query('ROLLBACK');
    }
  };
  /** Run a body on new sessions. Each one holds an open transaction, and none outlives the body. */
  const sessions = async (roles, body) => {
    const open = [];
    try {
      for (const role of roles) {
        const session = await connect(role, 'cc-app');
        open.push(session);
        await session.query('BEGIN');
        await session.query("SET LOCAL statement_timeout='20s'");
      }
      return await body(...open);
    } finally {
      // A blocked session ends its call when the rollback of its holder releases the lock.
      await Promise.allSettled(open.map((one) => one.query('ROLLBACK')));
      await Promise.allSettled(open.map(close));
    }
  };
  const pidOf = async (session) =>
    (await session.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  /** Run a call, end its transaction, and answer its result or its error. It never rejects. */
  const settle = async (session, work) => {
    try {
      const result = await work(session);
      await session.query('COMMIT');
      return { result };
    } catch (error) {
      await session.query('ROLLBACK').catch(() => undefined);
      return { code: error.code, message: error.message };
    }
  };
  /** Start a call that another session must block. The answer holds the settled call. */
  const blocked = async (session, work, holder) => {
    const pid = await pidOf(session);
    const by = holder === undefined ? null : await pidOf(holder);
    const settled = settle(session, work);
    for (let round = 0; round < 250; round += 1) {
      const { waits } = await adminRow(
        `SELECT CASE WHEN $2::int IS NULL THEN cardinality(pg_blocking_pids($1::int))>0
           ELSE $2::int=ANY(pg_blocking_pids($1::int)) END AS waits`,
        [pid, by],
      );
      if (waits) return { settled };
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('The call does not wait for the other session.');
  };

  /** One time on the database clock, in the text form of `to_jsonb`. It keeps the microseconds. */
  const at = async (offset, from = null) =>
    (
      await adminRow(
        'SELECT to_jsonb(COALESCE($2::timestamptz,clock_timestamp())+$1::interval) AS at',
        [offset, from],
      )
    ).at;

  /** Copy the rows of one table, and answer the call that writes them back. */
  const keep = async (table, where, values = []) => {
    const { rows } = await adminRow(
      `SELECT COALESCE(jsonb_agg(to_jsonb(t)),'[]'::jsonb)::text AS rows FROM ${table} t WHERE ${where}`,
      values,
    );
    return async () => {
      await admin(`DELETE FROM ${table} t WHERE ${where}`, values);
      await admin(
        `INSERT INTO ${table} SELECT * FROM jsonb_populate_recordset(NULL::${table},$1::jsonb)`,
        [rows],
      );
    };
  };
  /** Copy one column of each row, and answer the call that writes it back. */
  const keepColumn = async (table, key, column) => {
    const { rows } = await adminRow(
      `SELECT COALESCE(jsonb_agg(jsonb_build_object('${key}',t.${key},'${column}',t.${column})),'[]'::jsonb)::text AS rows FROM ${table} t`,
    );
    return () =>
      admin(
        `UPDATE ${table} t SET ${column}=s.${column} FROM jsonb_populate_recordset(NULL::${table},$1::jsonb) s
          WHERE s.${key}=t.${key} AND s.${column} IS DISTINCT FROM t.${column}`,
        [rows],
      );
  };
  const restoreAll = async (restores) => {
    const errors = [];
    for (const restore of restores)
      await restore().catch((error) => errors.push(error.message));
    if (errors.length)
      throw new Error(`The restore failed: ${errors.join(' | ')}`);
  };

  const connection = await adminRow(
    'SELECT customer_id,generation,active FROM cc.google_connection WHERE singleton',
  );
  assert.ok(connection, 'The account jobs suite needs a Google connection.');
  const { customer_id: customer, generation } = connection;
  const setActive = (active) =>
    admin('UPDATE cc.google_connection SET active=$1 WHERE singleton', [
      active,
    ]);
  const { credential, envelope, subject } = await adminRow(
    `SELECT g.id AS credential,g.envelope,g.delegated_subject AS subject
      FROM cc.google_connection c JOIN cc.google_credentials g ON g.id=c.credential_id WHERE c.singleton`,
  );
  const setEnvelope = (value) =>
    admin('UPDATE cc.google_credentials SET envelope=$2::jsonb WHERE id=$1', [
      credential,
      value,
    ]);
  /** The job files of the runs. */
  const folder = await mkdtemp(join(tmpdir(), 'cc-ua-'));

  const root = `/UA-${randomUUID().slice(0, 8)}`;
  const inside = `${root}/In`;
  const outside = `${root}/Out`;
  const unit = async (path) => {
    const id = `ua-${randomUUID().slice(0, 12)}`;
    made.units.push(id);
    await admin(
      `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'UA')`,
      [customer, id, path],
    );
    return id;
  };

  /** One person with platform grants, or with one role over `inside` and one over `outside`. */
  const person = async (
    label,
    grants,
    { scoped = [], elsewhere = [] } = {},
  ) => {
    const id = randomUUID();
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,$4)`,
      [id, issuer, `ua-${id}`, `UA ${label}`],
    );
    made.principals.push(id);
    for (const action of grants)
      await admin(
        `INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,'{"kind":"platform"}')`,
        [id, action],
      );
    for (const [actions, unitId, path] of [
      [scoped, insideUnit, inside],
      [elsewhere, outsideUnit, outside],
    ]) {
      if (!actions.length) continue;
      const [role, collection, assignment] = [1, 2, 3].map(() => randomUUID());
      await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
        role,
        `UA ${role}`,
      ]);
      made.roles.push(role);
      for (const action of actions)
        await admin(
          'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
          [role, action],
        );
      await admin(
        'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
        [collection, customer, `UA ${collection}`],
      );
      made.collections.push(collection);
      await admin(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
         VALUES($1,$2,false,$3)`,
        [collection, unitId, path],
      );
      await admin(
        'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
        [assignment, id, role, collection],
      );
      made.assignments.push(assignment);
    }
    if (scoped.length || elsewhere.length)
      await admin('SELECT cc.recompute_access_scope(ARRAY[$1::uuid])', [id]);
    return id;
  };

  const createJob = async (
    session,
    actor,
    type,
    action,
    job = randomUUID(),
  ) => {
    made.jobs.push(job);
    return call(
      session,
      'create_job',
      actor,
      1,
      customer,
      job,
      type,
      'job_execution',
      1,
      [inside],
      randomUUID(),
      null,
      action,
    );
  };
  /** Abandon an accepted job, as an export does after a definite start refusal. */
  const abandon = async (session, actor, job) =>
    assert.deepEqual(
      await call(session, 'abandon_job', actor, 1, customer, job),
      { outcome: 'abandoned' },
    );
  /** One running job of a type, and its execution ID. */
  const execution = async (actor, type, action) => {
    const { jobId } = await createJob(runtime, actor, type, action);
    const begun = await call(
      runtime,
      'begin_job_execution',
      customer,
      jobId,
      'start',
      `ua-${randomUUID()}`,
      ['updateEntityCache'],
    );
    assert.equal(begun.failure ?? null, null);
    return begun.executionId;
  };

  const addUser = async (columns = {}) => {
    const row = {
      user_id: `ua-${randomUUID()}`,
      org_unit_path: inside,
      suspended: false,
      suspension_reason: null,
      given_name: 'Given',
      custom_schemas: { UaSeed: { One: 'a' } },
      custom_schemas_changed_at: null,
      last_entity_sync: await at('-1 day'),
      account_changed_at: null,
      removed_at: null,
      ...columns,
    };
    made.users.push(row.user_id);
    await admin(
      `INSERT INTO cc.users(customer_id,primary_email,archived,two_step_enrolled,${Object.keys(row).join(',')})
       SELECT $1,$2||'@example.org',false,false,${Object.keys(row)
         .map((name) => `r.${name}`)
         .join(',')} FROM jsonb_populate_record(NULL::cc.users,$3::jsonb) r`,
      [customer, row.user_id, JSON.stringify(row)],
    );
    return row.user_id;
  };
  const userRow = async (id) =>
    (
      await adminRow(
        'SELECT to_jsonb(u) AS row FROM cc.users u WHERE u.customer_id=$1 AND u.user_id=$2',
        [customer, id],
      )
    )?.row;
  /** One observation of a user, as the worker sends it to the cache function. */
  const observation = (userId, observedAt, change = {}) => ({
    userId,
    observedAt,
    suspended: true,
    suspensionReason: 'ADMIN',
    orgUnitPath: outside,
    ...change,
  });
  const applyAccount = (session, executionId, entities, target = customer) =>
    call(
      session,
      'apply_user_account_job_values',
      target,
      executionId,
      0,
      JSON.stringify(entities),
    );
  /** One user of a sync page. It changes every column that the page holds. */
  const pageUser = (userId) => ({
    userId,
    primaryEmail: `${userId}@example.org`,
    orgUnitPath: `${root}/Page`,
    givenName: 'Page',
    familyName: 'Page',
    fullName: 'Page Page',
    suspended: true,
    suspensionReason: 'PAGE',
    archived: true,
    lastLoginTime: '2026-01-01T00:00:00Z',
    creationTime: '2026-01-02T00:00:00Z',
    twoStepEnrolled: true,
    isAdmin: true,
    isDelegatedAdmin: true,
    department: 'Page',
    title: 'Page',
    aliases: ['page@example.org'],
    customSchemas: { UaPage: { One: 'p' } },
  });
  const upsert = (session, userIds, syncedAt) =>
    call(
      session,
      'upsert_users',
      customer,
      JSON.stringify(userIds.map(pageUser)),
      syncedAt,
    );

  const insideUnit = await unit(inside);
  const outsideUnit = await unit(outside);
  /** Every asset action that the jobs of this suite need, over all users. */
  const everyone = await person('everyone', [
    'users:read',
    'users:write',
    'users:bulk-actions',
    'users:schema-manage',
  ]);
  /** A person whose two confirm rights cover the unit `inside` alone. */
  const mover = await person('mover', [], {
    scoped: ['users:write', 'users:bulk-actions'],
  });

  /** The input of one confirm: a selection move of `mover` that passes every check. */
  const confirmInput = async (preview = {}, change = {}) => ({
    actor: mover,
    version: 1,
    customer,
    generation,
    job: randomUUID(),
    digest: true,
    proposed: true,
    phrase: null,
    ...change,
    preview: {
      createdBy: change.actor ?? mover,
      permissionVersion: 1,
      scopeRevision: (
        await adminRow(
          'SELECT scope_revision AS n FROM cc.application_principals WHERE id=$1',
          [change.actor ?? mover],
        )
      ).n,
      source: 'selection',
      action: 'move-org-unit',
      destination: inside,
      expiresAt: await at('10 minutes'),
      ...preview,
    },
  });
  const begin = (session, input) =>
    call(
      session,
      'begin_user_account_confirm',
      input.actor,
      input.version,
      input.customer,
      input.generation,
      input.job,
      JSON.stringify(input.preview),
      input.digest,
      input.proposed,
      input.phrase,
    );
  const finish = (session, input, bulk) =>
    call(
      session,
      'finish_user_account_confirm',
      input.actor,
      input.version,
      input.customer,
      input.job,
      bulk,
    );
  /** The three calls of one confirm, as the API runs them in one transaction. */
  const confirm = async (session, input) => {
    const answer = await begin(session, input);
    if (answer.outcome !== 'ready') return answer;
    await createJob(
      session,
      input.actor,
      'userAccountAction',
      input.preview.action,
      input.job,
    );
    return finish(session, input, input.preview.source === 'selection');
  };
  const jobRow = (job) =>
    adminRow(
      `SELECT type,kind,entity_type,display_id,status,action,requested_by,target_org_unit_paths,generation
        FROM cc.jobs WHERE job_id=$1`,
      [job],
    );
  const confirmError = 'The account preview confirmation is invalid.';

  try {
    if (!connection.active) await setActive(true);
    // An earlier suite can leave the credential without its envelope. A run needs the form of one,
    // and no test opens it.
    if (envelope === null)
      await setEnvelope({
        format: 1,
        keyId: 'fixture-key',
        iv: '0123456789abcdef',
        tag: '0123456789abcdefghijkl',
        ciphertext: 'Zml4dHVyZQ',
      });

    await check(
      'UA types: the account type has one row, and the closed lists hold both types',
      async () => {
        const rows = await admin(
          `SELECT to_jsonb(k)||jsonb_build_object('number_sequence',k.number_sequence::text) AS row
            FROM cc.job_type_kinds k WHERE k.type='userAccountAction'`,
        );
        assert.deepEqual(
          rows.map(({ row }) => row),
          [
            {
              type: 'userAccountAction',
              kind: 'user-account-action',
              entity_type: 'user',
              audit_entity_type: 'user',
              display_prefix: 'UAC',
              number_sequence: 'cc.job_number_uac',
              start_permissions: ['users:write'],
              cancel_permission: 'jobs:manage',
              requires_write_capable: false,
              coverage_action: null,
              coverage_any_actions: null,
              coverage_all_actions: null,
            },
          ],
        );
        const { jobId } = await createJob(
          runtime,
          everyone,
          'userAccountAction',
          'suspend',
        );
        // The columns are write-once, so each case inserts a changed copy of the account job.
        const insert = (change) =>
          trial(() => {
            const copy = randomUUID();
            return admin(
              `INSERT INTO cc.jobs SELECT r.* FROM cc.jobs j,
                 jsonb_populate_record(NULL::cc.jobs,to_jsonb(j)||$2::jsonb) r WHERE j.job_id=$1`,
              [
                jobId,
                JSON.stringify({
                  job_id: copy,
                  config_path: `${copy}/jobConfig.json`,
                  display_id: 'UAC-000',
                  ...change,
                }),
              ],
            );
          });
        await insert({});
        await insert({ type: 'userPasswordReset' });
        await insert({ kind: 'user-password-reset' });
        await insert({ failure: 'account-protected' });
        for (const change of [
          { type: 'userOther' },
          { kind: 'user-other' },
          { display_id: 'UAX-001' },
          { failure: 'other' },
        ])
          await refuses(
            insert(change),
            '23514',
            undefined,
            JSON.stringify(change),
          );
      },
    );

    await check(
      'UA types: an account job needs User Write, and a stray one stays accepted with nothing to stop',
      async () => {
        const reader = await person('reader', ['users:read']);
        await refuses(
          createJob(runtime, reader, 'userAccountAction', 'suspend'),
          '22023',
          'The principal cannot create a job.',
        );
        const { jobId, displayId } = await createJob(
          runtime,
          everyone,
          'userAccountAction',
          'suspend',
        );
        assert.match(displayId, /^UAC-\d{3,}$/);
        await assert.rejects(
          call(
            runtime,
            'request_job_execution_cancel',
            everyone,
            1,
            customer,
            displayId,
            randomUUID(),
          ),
          { detail: 'nothing-to-stop' },
        );
        assert.equal((await jobRow(jobId)).status, 'accepted');
      },
    );

    await check(
      'UA grants: the runtime role alone executes the new functions, and no replaced function changed its rights',
      async () => {
        const cache =
          'cc.apply_user_account_job_values(text,uuid,integer,jsonb)';
        const beginConfirm =
          'cc.begin_user_account_confirm(uuid,integer,text,integer,uuid,jsonb,boolean,boolean,text)';
        const finishConfirm =
          'cc.finish_user_account_confirm(uuid,integer,text,uuid,boolean)';
        const administrator = 'cc.full_platform_administrator(uuid)';
        for (const [signature, volatility, granted] of [
          [cache, 'v', true],
          [beginConfirm, 'v', true],
          [finishConfirm, 'v', true],
          [administrator, 's', true],
          ['cc.upsert_users(text,jsonb,timestamptz)', 'v', true],
          ['cc.screen_job_batch_scope(text,uuid,jsonb)', 's', true],
          ['cc.job_failure_known(text)', 'i', false],
        ])
          assert.deepEqual(
            await adminRow(
              `SELECT p.prosecdef,p.provolatile,p.proconfig,ARRAY(
                  SELECT a.grantee::regrole::text FROM aclexplode(
                    COALESCE(p.proacl,acldefault('f',p.proowner))) a
                    WHERE a.privilege_type='EXECUTE' AND a.grantee<>p.proowner
                    ORDER BY 1) AS grantees
                FROM pg_proc p WHERE p.oid=$1::regprocedure`,
              [signature],
            ),
            {
              prosecdef: true,
              provolatile: volatility,
              proconfig: ['search_path=pg_catalog, cc'],
              grantees: granted ? ['"cc-app"'] : [],
            },
            signature,
          );
        const outsider = `cc-ua-${randomUUID().slice(0, 8)}`;
        const superuser = await connect('postgres', 'cc-app');
        let session;
        try {
          await superuser.query(
            `CREATE ROLE "${outsider}" LOGIN PASSWORD '${password}'`,
          );
          await superuser.query(
            `GRANT CONNECT ON DATABASE "cc-app" TO "${outsider}"`,
          );
          await superuser.query(`GRANT USAGE ON SCHEMA cc TO "${outsider}"`);
          session = await connect(outsider, 'cc-app');
          for (const signature of [
            cache,
            beginConfirm,
            finishConfirm,
            administrator,
          ])
            await refuses(
              session.query(
                `SELECT ${signature.replace(/\((.*)\)/, (_, types) => `(${types.replace(/\w+/g, 'NULL')})`)}`,
              ),
              '42501',
            );
        } finally {
          if (session !== undefined) await close(session);
          await superuser.query(`DROP OWNED BY "${outsider}"`);
          await superuser.query(`DROP ROLE "${outsider}"`);
          await close(superuser);
        }
        // The action list of S4-B4 asks the runtime role who is a full platform administrator.
        const full = await person(
          'administrator',
          (await admin('SELECT action FROM cc.application_actions')).map(
            ({ action }) => action,
          ),
        );
        assert.equal(
          await call(runtime, 'full_platform_administrator', full),
          true,
        );
        assert.equal(
          await call(runtime, 'full_platform_administrator', everyone),
          false,
        );
      },
    );

    await check(
      'UA OrgUnit refresh: a person with User Write alone starts and begins it',
      async () => {
        const { row } = await adminRow(
          `SELECT to_jsonb(k)||jsonb_build_object('number_sequence',k.number_sequence::text) AS row
            FROM cc.job_type_kinds k WHERE k.type='orgUnitSync'`,
        );
        const actions = ['platform-users:manage', 'devices:read'];
        assert.deepEqual(row, {
          type: 'orgUnitSync',
          kind: 'inventory-refresh',
          entity_type: 'device',
          audit_entity_type: null,
          display_prefix: 'REF',
          number_sequence: 'cc.job_number_ref',
          start_permissions: [...actions, 'users:write'],
          cancel_permission: 'jobs:manage',
          requires_write_capable: false,
          coverage_action: null,
          coverage_any_actions: [...actions, 'users:write'],
          coverage_all_actions: null,
        });
        const writer = await person('writer', ['users:write']);
        assert.ok(await execution(writer, 'orgUnitSync', null));
        const reader = await person('reader', ['users:read']);
        await refuses(createJob(runtime, reader, 'orgUnitSync', null), '22023');
      },
    );

    await check(
      'UA cache: one answer writes the three columns and the stamp, and no other column',
      async () => {
        const executionId = await execution(
          everyone,
          'userAccountAction',
          'suspend',
        );
        const userId = await addUser({
          custom_schemas_changed_at: await at('-1 hour'),
        });
        // One user that no call names, and one that holds the answer of Google without a stamp.
        const other = await userRow(await addUser());
        const holder = await userRow(
          await addUser({
            suspended: true,
            suspension_reason: 'ADMIN',
            org_unit_path: outside,
          }),
        );
        const before = await userRow(userId);
        const observedAt = await at('0 seconds');
        assert.deepEqual(
          await applyAccount(
            runtime,
            executionId,
            [userId, holder.user_id].map((id) => observation(id, observedAt)),
          ),
          { applied: 2, changed: [userId] },
        );
        assert.deepEqual(await userRow(other.user_id), other);
        assert.deepEqual(await userRow(holder.user_id), {
          ...holder,
          account_changed_at: observedAt,
          record_version: holder.record_version + 1,
        });
        const written = {
          ...before,
          suspended: true,
          suspension_reason: 'ADMIN',
          org_unit_path: outside,
          account_changed_at: observedAt,
          record_version: before.record_version + 1,
        };
        assert.deepEqual(await userRow(userId), written);
        // The same state read later changes no value. It moves the stamp alone.
        const later = await at('1 second', observedAt);
        assert.deepEqual(
          await applyAccount(runtime, executionId, [
            observation(userId, later),
          ]),
          { applied: 1, changed: [] },
        );
        assert.deepEqual(await userRow(userId), {
          ...written,
          account_changed_at: later,
          record_version: written.record_version + 1,
        });
        const { record } = await adminRow(
          'SELECT cc.user_record(u) AS record FROM cc.users u WHERE u.customer_id=$1 AND u.user_id=$2',
          [customer, userId],
        );
        assert.equal(record.suspended, true);
        assert.doesNotMatch(
          JSON.stringify(record),
          /accountChanged|changed_at/,
        );
      },
    );

    await check(
      'UA cache: one changed column alone is a change, and each call publishes the job once',
      async () => {
        const executionId = await execution(
          everyone,
          'userAccountAction',
          'suspend',
        );
        const published = () =>
          adminRow(
            `SELECT j.revision::int AS revision,(SELECT count(*)::int
                FROM cc.job_publications p WHERE p.job_id=j.job_id) AS publications
              FROM cc.jobs j JOIN cc.job_executions e ON e.job_id=j.job_id
              WHERE e.execution_id=$1`,
            [executionId],
          );
        for (const [key, column, value] of [
          ['suspended', 'suspended', true],
          ['suspensionReason', 'suspension_reason', 'ADMIN'],
          ['orgUnitPath', 'org_unit_path', outside],
        ]) {
          const userId = await addUser();
          const before = await userRow(userId);
          const job = await published();
          const observedAt = await at('0 seconds');
          assert.deepEqual(
            await applyAccount(runtime, executionId, [
              observation(userId, observedAt, {
                suspended: before.suspended,
                suspensionReason: before.suspension_reason,
                orgUnitPath: before.org_unit_path,
                [key]: value,
              }),
            ]),
            { applied: 1, changed: [userId] },
            column,
          );
          assert.deepEqual(
            await userRow(userId),
            {
              ...before,
              [column]: value,
              account_changed_at: observedAt,
              record_version: before.record_version + 1,
            },
            column,
          );
          assert.deepEqual(
            await published(),
            {
              revision: job.revision + 1,
              publications: job.publications + 1,
            },
            column,
          );
        }
      },
    );

    await check(
      'UA cache: an observation older than the last sync or the stamp writes nothing',
      async () => {
        const executionId = await execution(
          everyone,
          'userAccountAction',
          'suspend',
        );
        const observedAt = await at('0 seconds');
        const old = await at('-1 hour');
        const next = await at('1 microsecond', observedAt);
        for (const [label, lastSync, stamp, writes] of [
          ['a newer sync', next, null, false],
          ['a newer sync and an older stamp', next, old, false],
          ['a newer stamp', old, next, false],
          ['a sync at the same time', observedAt, null, true],
          ['a stamp at the same time', old, observedAt, true],
          ['an older sync and an older stamp', old, old, true],
        ]) {
          const userId = await addUser({
            last_entity_sync: lastSync,
            account_changed_at: stamp,
          });
          const before = await userRow(userId);
          const answer = await applyAccount(runtime, executionId, [
            observation(userId, observedAt),
          ]);
          assert.deepEqual(
            answer,
            { applied: 1, changed: writes ? [userId] : [] },
            label,
          );
          const after = await userRow(userId);
          if (writes) assert.equal(after.account_changed_at, observedAt, label);
          else assert.deepEqual(after, before, label);
        }
      },
    );

    await check(
      'UA cache: it inserts no user, clears no removal, and takes an empty batch and a full one',
      async () => {
        const executionId = await execution(
          everyone,
          'userAccountAction',
          'suspend',
        );
        const observedAt = await at('0 seconds');
        const removed = await addUser({ removed_at: await at('-1 hour') });
        const { removed_at: removedAt } = await userRow(removed);
        const batch = Array.from({ length: 999 }, (_, index) =>
          observation(`ua-absent-${index}`, observedAt),
        );
        assert.deepEqual(
          await applyAccount(runtime, executionId, [
            observation(removed, observedAt),
            ...batch,
          ]),
          { applied: 1000, changed: [removed] },
        );
        const row = await userRow(removed);
        assert.equal(row.removed_at, removedAt);
        assert.equal(row.org_unit_path, outside);
        const { count } = await adminRow(
          "SELECT count(*)::int AS count FROM cc.users WHERE user_id LIKE 'ua-absent-%'",
        );
        assert.equal(count, 0);
        assert.deepEqual(await applyAccount(runtime, executionId, []), {
          applied: 0,
          changed: [],
        });
      },
    );

    await check(
      'UA cache: another customer, another type, and an ended execution are refused before a write',
      async () => {
        const executionId = await execution(
          everyone,
          'userAccountAction',
          'suspend',
        );
        const valueExecution = await execution(
          everyone,
          'userAttributeUpdate',
          null,
        );
        const userId = await addUser();
        const before = await userRow(userId);
        const batch = [observation(userId, await at('0 seconds'))];
        const missing = 'The execution does not exist.';
        await refuses(
          applyAccount(runtime, executionId, batch, 'C0other'),
          '22023',
          missing,
        );
        await refuses(
          applyAccount(runtime, valueExecution, batch),
          '22023',
          missing,
        );
        await refuses(
          applyAccount(runtime, randomUUID(), batch),
          '22023',
          missing,
        );
        for (const status of [
          'completed',
          'completed-with-errors',
          'failed',
          'needs-review',
          'cancelled',
        ])
          await trial(async () => {
            await admin(
              "UPDATE cc.job_executions SET status='running',started_at=clock_timestamp() WHERE execution_id=$1",
              [executionId],
            );
            await admin(
              `UPDATE cc.job_executions SET status=$2,success_count=1,
                  failure_count=CASE WHEN $2='completed' THEN 0 ELSE 1 END,
                  finished_at=clock_timestamp(),cancel_requested_at=clock_timestamp(),
                  cancel_requested_by=$3 WHERE execution_id=$1`,
              [executionId, status, everyone],
            );
            await refuses(
              applyAccount(migrator, executionId, batch),
              '22023',
              'The job execution has ended.',
              status,
            );
          });
        assert.deepEqual(await userRow(userId), before);
      },
    );

    await check(
      'UA cache: another shape is refused before a lock',
      async () => {
        const executionId = await execution(
          everyone,
          'userAccountAction',
          'suspend',
        );
        const valid = observation('ua-shape', await at('0 seconds'));
        const without = (key) =>
          Object.fromEntries(
            Object.entries(valid).filter(([name]) => name !== key),
          );
        const lists = [
          ...Object.keys(valid).map((key) => [without(key)]),
          ...Object.entries({
            extra: [true],
            userId: [null, 7, '', 'a b', 'x'.repeat(129)],
            observedAt: [null, 7, '', 'soon'],
            suspended: [null, 'true', 1],
            suspensionReason: [7, false, 'x'.repeat(4097)],
            orgUnitPath: [null, 7, '', 'Out', `/${'x'.repeat(4096)}`],
          }).flatMap(([key, values]) =>
            values.map((value) => [{ ...valid, [key]: value }]),
          ),
          [valid, valid],
          ['ua-shape'],
          [null],
          [[]],
          Array.from({ length: 1001 }, (_, index) => ({
            ...valid,
            userId: `ua-${index}`,
          })),
          { ...valid },
          null,
        ];
        const calls = [
          ...lists.map((list) => [customer, executionId, 0, list]),
          [null, executionId, 0, [valid]],
          [customer, null, 0, [valid]],
          [customer, executionId, null, [valid]],
          [customer, executionId, -1, [valid]],
        ];
        // The job row is the first lock of the function. A call that reaches it waits and times out.
        await sessions(['cc-migrator', 'cc-app'], async (holder, caller) => {
          await holder.query(
            'SELECT 1 FROM cc.jobs WHERE job_id=(SELECT job_id FROM cc.job_executions WHERE execution_id=$1) FOR UPDATE',
            [executionId],
          );
          await caller.query("SET LOCAL statement_timeout='1s'");
          for (const [target, id, batch, list] of calls) {
            await caller.query('SAVEPOINT shape');
            await refuses(
              call(
                caller,
                'apply_user_account_job_values',
                target,
                id,
                batch,
                JSON.stringify(list),
              ),
              '22023',
              'The account job values are invalid.',
              JSON.stringify([target, id, batch, list])?.slice(0, 300),
            );
            await caller.query('ROLLBACK TO SAVEPOINT shape');
          }
          await refuses(applyAccount(caller, executionId, [valid]), '57014');
        });
      },
    );

    await check(
      'UA stamp: an older sync page keeps the status, the reason, and the OU, and it writes every other column',
      async () => {
        const stamp = await at('-1 hour');
        for (const [label, syncedAt, replaces] of [
          ['before the write', await at('-1 microsecond', stamp), false],
          ['at the time of the write', stamp, true],
          ['after the write', await at('1 microsecond', stamp), true],
        ]) {
          // The control user never had an account write, so the page replaces all its columns.
          const [stamped, control] = [
            await addUser({ account_changed_at: stamp }),
            await addUser(),
          ];
          const stored = await userRow(stamped);
          assert.equal(await upsert(runtime, [stamped, control], syncedAt), 2);
          const page = await userRow(control);
          assert.equal(page.suspended, true);
          assert.equal(page.given_name, 'Page');
          assert.deepEqual(
            await userRow(stamped),
            {
              ...page,
              user_id: stored.user_id,
              primary_email: stored.primary_email,
              account_changed_at: stamp,
              ...(replaces
                ? {}
                : {
                    suspended: stored.suspended,
                    suspension_reason: stored.suspension_reason,
                    org_unit_path: stored.org_unit_path,
                  }),
            },
            label,
          );
        }
      },
    );

    await check(
      'UA stamp: an account write and a value write each keep the columns and the stamp of the other',
      async () => {
        const account = await execution(
          everyone,
          'userAccountAction',
          'suspend',
        );
        const values = await execution(everyone, 'userAttributeUpdate', null);
        const userId = await addUser();
        const before = await userRow(userId);
        const [first, second, third] = [
          await at('-3 hours'),
          await at('-2 hours'),
          await at('-1 hour'),
        ];
        await applyAccount(runtime, account, [observation(userId, first)]);
        assert.deepEqual(
          await call(
            runtime,
            'apply_user_attribute_job_values',
            customer,
            values,
            0,
            JSON.stringify([
              {
                userId,
                observed: { UaSeed: { One: 'b' } },
                observedAt: third,
                covered: ['UaSeed'],
              },
            ]),
          ),
          { applied: 1, changed: [userId] },
        );
        const written = await userRow(userId);
        assert.deepEqual(written, {
          ...before,
          suspended: true,
          suspension_reason: 'ADMIN',
          org_unit_path: outside,
          account_changed_at: first,
          custom_schemas: { UaSeed: { One: 'b' } },
          custom_schemas_changed_at: third,
          record_version: before.record_version + 2,
        });
        // A page between the two writes replaces the account columns alone.
        await upsert(runtime, [userId], second);
        const row = await userRow(userId);
        assert.equal(row.org_unit_path, `${root}/Page`);
        assert.equal(row.suspension_reason, 'PAGE');
        assert.deepEqual(row.custom_schemas, written.custom_schemas);
        assert.equal(row.account_changed_at, first);
        assert.equal(row.custom_schemas_changed_at, third);
      },
    );

    await check(
      'UA confirm: each check of the outcome table answers before every later check',
      async () => {
        const past = await at('-1 second');
        const answers = (outcome) => () => ({ outcome });
        // One cause for each check. Check 11 needs a second session and has its own check below.
        const causes = [
          [2, answers('not-found'), { preview: { createdBy: randomUUID() } }],
          [
            3,
            answers('forbidden'),
            {
              run: () =>
                admin(
                  "DELETE FROM cc.access_scope_paths WHERE principal_id=$1 AND action='users:bulk-actions'",
                  [mover],
                ),
            },
          ],
          [4, answers('scope-changed'), { preview: { scopeRevision: 0 } }],
          [5, answers('forbidden'), { preview: { permissionVersion: 2 } }],
          [
            6,
            (job) => ({
              outcome: 'existing',
              jobId: job.jobId,
              displayId: job.displayId,
            }),
            {
              run: (input) =>
                createJob(
                  migrator,
                  mover,
                  'userAccountAction',
                  'move-org-unit',
                  input.job,
                ),
            },
          ],
          [
            7,
            () => ({ outcome: 'preview-expired', expiresAt: past }),
            { preview: { expiresAt: past } },
          ],
          [8, answers('preview-changed'), { input: { digest: false } }],
          [9, answers('phrase-mismatch'), { input: { phrase: 'SUSPEND' } }],
          [10, answers('nothing-to-update'), { input: { proposed: false } }],
          [
            12,
            answers('connection-changed'),
            { input: { generation: generation + 1 } },
          ],
          [
            13,
            answers('destination-outside-scope'),
            { preview: { destination: outside } },
          ],
          [
            14,
            answers('destination-not-found'),
            {
              run: () =>
                admin(
                  'UPDATE cc.org_units SET removed_at=clock_timestamp() WHERE customer_id=$1 AND org_unit_path=ANY($2)',
                  [customer, [inside, outside]],
                ),
            },
          ],
        ];
        const answerOf = (picked) =>
          trial(async () => {
            const input = await confirmInput(
              Object.assign({}, ...picked.map(([, , cause]) => cause.preview)),
              Object.assign({}, ...picked.map(([, , cause]) => cause.input)),
            );
            // The later cause runs first, because check 6 creates its job before check 3 takes the
            // right of its creator.
            let job;
            for (const [number, , cause] of [...picked].reverse()) {
              const made = await cause.run?.(input);
              if (number === 6) job = made;
            }
            return { answer: await begin(migrator, input), job };
          });
        const ready = (await answerOf([])).answer;
        assert.match(
          ready.checkedAt,
          /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/,
        );
        assert.deepEqual(ready, {
          outcome: 'ready',
          generation,
          checkedAt: ready.checkedAt,
        });
        for (const [index, first] of causes.entries())
          for (const later of [null, ...causes.slice(index + 1)]) {
            const picked = later === null ? [first] : [first, later];
            const { answer, job } = await answerOf(picked);
            assert.deepEqual(
              answer,
              first[1](job),
              `check ${picked.map(([number]) => number).join(' and check ')}`,
            );
          }
      },
    );

    await check(
      'UA confirm: every right of check 3, every cause of check 12, and a job of another type or an abandoned one',
      async () => {
        const lose = (action) =>
          `DELETE FROM cc.access_scope_paths WHERE principal_id='${mover}' AND action='${action}'`;
        const set = (columns) =>
          `UPDATE cc.application_principals SET ${columns} WHERE id='${mover}'`;
        const selection = await confirmInput();
        const one = await confirmInput({ source: 'one-user' });
        for (const [label, sql, input, outcome] of [
          ['disabled', set('enabled=false'), one, 'forbidden'],
          ['a new version', set('permission_version=2'), one, 'forbidden'],
          [
            'one user without User Write',
            lose('users:write'),
            one,
            'forbidden',
          ],
          [
            'a selection without User Write',
            lose('users:write'),
            selection,
            'forbidden',
          ],
          [
            'a selection without User Bulk Actions',
            lose('users:bulk-actions'),
            selection,
            'forbidden',
          ],
          [
            'one user without User Bulk Actions',
            lose('users:bulk-actions'),
            one,
            'ready',
          ],
          [
            'an inactive connection',
            'UPDATE cc.google_connection SET active=false',
            one,
            'connection-changed',
          ],
          [
            'another customer',
            'SELECT 1',
            { ...one, customer: 'C0other' },
            'connection-changed',
          ],
        ])
          await trial(async () => {
            await admin(sql);
            assert.equal(
              (await begin(migrator, input)).outcome,
              outcome,
              label,
            );
          });
        await trial(async () => {
          await createJob(
            migrator,
            everyone,
            'userAttributeUpdate',
            null,
            one.job,
          );
          assert.equal((await begin(migrator, one)).outcome, 'ready');
        });
        // An abandoned job is gone for every read, so check 6 never names it.
        await trial(async () => {
          await createJob(
            migrator,
            mover,
            'userAccountAction',
            'move-org-unit',
            one.job,
          );
          await abandon(migrator, mover, one.job);
          assert.equal((await begin(migrator, one)).outcome, 'ready');
        });
      },
    );

    await check(
      'UA confirm: a scoped person never learns whether a path outside the scope exists',
      async () => {
        const gone = `${root}/Gone`;
        await unit(gone);
        await admin(
          'UPDATE cc.org_units SET removed_at=clock_timestamp() WHERE customer_id=$1 AND org_unit_path=$2',
          [customer, gone],
        );
        const unknown = `${root}/Unknown`;
        const refused = 'destination-outside-scope';
        const missing = 'destination-not-found';
        // Three persons hold User Write in `inside` alone. No other right opens the destination,
        // in that OU or everywhere, and neither does the User Write of another person there.
        const writers = {
          mover,
          'other rights in the OU': await person('other rights outside', [], {
            scoped: ['users:write', 'users:bulk-actions'],
            elsewhere: ['users:read', 'users:bulk-actions', 'devices:write'],
          }),
          'other rights everywhere': await person(
            'other rights everywhere',
            ['users:read', 'users:bulk-actions', 'devices:write'],
            { scoped: ['users:write'] },
          ),
        };
        await person('writer outside', [], { elsewhere: ['users:write'] });
        for (const source of ['selection', 'one-user'])
          for (const [destination, forWriter, forEveryone] of [
            [inside, 'ready', 'ready'],
            [outside, refused, 'ready'],
            [gone, refused, missing],
            [unknown, refused, missing],
            [inside.toLowerCase(), refused, missing],
          ])
            for (const [label, actor, outcome] of [
              ...Object.entries(writers).map((entry) => [...entry, forWriter]),
              ['everyone', everyone, forEveryone],
            ])
              await trial(async () => {
                const input = await confirmInput(
                  { source, destination },
                  { actor },
                );
                assert.equal(
                  (await begin(migrator, input)).outcome,
                  outcome,
                  `${source} ${destination}: ${label}`,
                );
              });
      },
    );

    await check(
      'UA confirm: a selection types SUSPEND or SIGN OUT exactly, and every other confirm holds no phrase',
      async () => {
        const phrases = [
          null,
          '',
          'SUSPEND',
          'suspend',
          'SUSPEND ',
          ' SUSPEND',
          'SIGN OUT',
          'sign out',
          'SIGN OUT ',
          'SIGNOUT',
          'MOVE',
        ];
        for (const source of ['selection', 'one-user'])
          for (const action of USER_ACCOUNT_PREVIEW_ACTIONS) {
            const needed =
              (source === 'selection' &&
                USER_ACCOUNT_CONFIRM_PHRASES[action]) ||
              null;
            for (const phrase of phrases)
              await trial(async () => {
                // Check 10 answers next, so the case needs no connection and no destination.
                const input = await confirmInput(
                  {
                    source,
                    action,
                    destination: action === 'move-org-unit' ? inside : null,
                  },
                  { phrase, proposed: false },
                );
                assert.deepEqual(
                  await begin(migrator, input),
                  {
                    outcome:
                      phrase === needed
                        ? 'nothing-to-update'
                        : 'phrase-mismatch',
                  },
                  `${source} ${action} ${JSON.stringify(phrase)}`,
                );
              });
          }
      },
    );

    await check(
      'UA confirm: another shape is refused before the access lock',
      async () => {
        const base = await confirmInput();
        const move = base.preview;
        const suspend = { ...move, action: 'suspend', destination: null };
        const previews = [
          ...Object.keys(move).map((key) =>
            Object.fromEntries(
              Object.entries(move).filter(([name]) => name !== key),
            ),
          ),
          ...Object.entries({
            extra: [true],
            createdBy: [null, 'a', 7],
            permissionVersion: [null, 0, -1, 1.5, '1', 1e12],
            scopeRevision: [null, -1, 1.5, '1', 1e12],
            source: [null, 'edit-list', 'Selection'],
            destination: [null, '', 'In', 7, `/${'x'.repeat(4096)}`],
            expiresAt: [null, 7, '', 'soon'],
          }).flatMap(([key, values]) =>
            values.map((value) => ({ ...move, [key]: value })),
          ),
          // Another action holds no destination here, so the action list alone refuses it.
          ...[null, 'reset-password', 'archive', 'Suspend'].map((action) => ({
            ...suspend,
            action,
          })),
          ...USER_ACCOUNT_PREVIEW_ACTIONS.filter(
            (action) => action !== 'move-org-unit',
          ).map((action) => ({ ...suspend, action, destination: inside })),
          [],
          'preview',
          null,
        ];
        const inputs = [
          ...previews.map((preview) => ({ ...base, preview })),
          ...[
            'actor',
            'version',
            'customer',
            'generation',
            'job',
            'digest',
            'proposed',
          ].map((name) => ({ ...base, [name]: null })),
          { ...base, version: 0 },
          { ...base, generation: 0 },
        ];
        // The access lock is the first lock. A call that reaches it waits and times out.
        await sessions(['cc-migrator', 'cc-app'], async (holder, caller) => {
          await holder.query('SELECT pg_advisory_xact_lock(7240173008)');
          await caller.query("SET LOCAL statement_timeout='1s'");
          for (const input of inputs) {
            await caller.query('SAVEPOINT shape');
            await refuses(
              begin(caller, input),
              '22023',
              confirmError,
              JSON.stringify(input).slice(0, 500),
            );
            await caller.query('ROLLBACK TO SAVEPOINT shape');
          }
          await refuses(begin(caller, base), '57014');
        });
      },
    );

    await check(
      'UA confirm: an expiry during the wait for the connection row answers before checks 12 to 14, and check 10 never waits',
      async () => {
        await sessions(['cc-migrator', 'cc-app'], async (holder, caller) => {
          await holder.query(
            'SELECT 1 FROM cc.google_connection WHERE singleton FOR UPDATE',
          );
          const change = { generation: generation + 1 };
          const destination = `${root}/Unknown`;
          assert.deepEqual(
            await begin(
              caller,
              await confirmInput(
                { destination },
                { ...change, proposed: false },
              ),
            ),
            { outcome: 'nothing-to-update' },
          );
          const expiresAt = await at('2 seconds');
          const input = await confirmInput({ destination, expiresAt }, change);
          const { settled } = await blocked(
            caller,
            (session) => begin(session, input),
            holder,
          );
          await holder.query(
            "SELECT pg_sleep_until($1::timestamptz+interval '5 milliseconds')",
            [expiresAt],
          );
          await holder.query('ROLLBACK');
          assert.deepEqual(await settled, {
            result: { outcome: 'preview-expired', expiresAt },
          });
        });
      },
    );

    await check(
      'UA confirm: one transaction creates one job, and a right that is lost before the finish leaves none',
      async () => {
        for (const [preview, actor, target] of [
          [{}, mover, 'move-org-unit'],
          [
            { source: 'one-user', action: 'suspend', destination: null },
            await person('one user', ['users:write']),
            'suspend',
          ],
        ]) {
          const input = await confirmInput(preview, { actor });
          await sessions(['cc-app'], async (session) => {
            assert.deepEqual(
              await settle(session, () => confirm(session, input)),
              {
                result: { outcome: 'finished', jobId: input.job },
              },
            );
          });
          const { display_id: displayId, ...row } = await jobRow(input.job);
          assert.match(displayId, /^UAC-\d{3,}$/);
          assert.deepEqual(row, {
            type: 'userAccountAction',
            kind: 'user-account-action',
            entity_type: 'user',
            status: 'accepted',
            action: target,
            requested_by: actor,
            target_org_unit_paths: [inside],
            generation,
          });
        }
        const lose = (action) =>
          `DELETE FROM cc.access_scope_paths WHERE principal_id='${mover}' AND action='${action}'`;
        const set = (columns) =>
          `UPDATE cc.application_principals SET ${columns} WHERE id='${mover}'`;
        const authority = 'User write authority is required.';
        for (const sql of [
          set('enabled=false'),
          set('permission_version=2'),
          lose('users:write'),
          lose('users:bulk-actions'),
        ]) {
          const input = await confirmInput();
          await sessions(['cc-migrator'], async (session) => {
            assert.equal((await begin(session, input)).outcome, 'ready');
            await createJob(
              session,
              mover,
              'userAccountAction',
              'move-org-unit',
              input.job,
            );
            await session.query(sql);
            assert.deepEqual(
              await settle(session, () => finish(session, input, true)),
              { code: '42501', message: authority },
              sql,
            );
          });
          assert.equal(await jobRow(input.job), undefined, sql);
        }
        // One user needs no User Bulk Actions. The finish needs an account job of this customer.
        const input = await confirmInput();
        await createJob(
          runtime,
          mover,
          'userAccountAction',
          'suspend',
          input.job,
        );
        await trial(async () => {
          await admin(lose('users:bulk-actions'));
          assert.equal(
            (await finish(migrator, input, false)).outcome,
            'finished',
          );
        });
        const value = await createJob(
          runtime,
          everyone,
          'userAttributeUpdate',
          null,
        );
        const abandoned = await createJob(
          runtime,
          mover,
          'userAccountAction',
          'suspend',
        );
        await abandon(runtime, mover, abandoned.jobId);
        for (const change of [
          { job: randomUUID() },
          { job: value.jobId },
          { job: abandoned.jobId },
          { customer: 'C0other' },
        ])
          await refuses(
            finish(runtime, { ...input, ...change }, true),
            '22023',
            'The account job does not exist.',
          );
        for (const change of [
          { actor: null },
          { version: null },
          { version: 0 },
          { customer: null },
          { job: null },
        ])
          await refuses(
            finish(runtime, { ...input, ...change }, true),
            '22023',
            confirmError,
          );
        await refuses(finish(runtime, input, null), '22023', confirmError);
      },
    );

    await check(
      'UA sessions: two confirms of one preview give one job',
      async () => {
        const input = await confirmInput();
        await sessions(['cc-app', 'cc-app'], async (first, second) => {
          assert.equal((await confirm(first, input)).outcome, 'finished');
          const { settled } = await blocked(
            second,
            (session) => confirm(session, input),
            first,
          );
          await first.query('COMMIT');
          const { display_id: displayId } = await jobRow(input.job);
          assert.deepEqual(await settled, {
            result: { outcome: 'existing', jobId: input.job, displayId },
          });
        });
      },
    );

    await check(
      'UA sessions: a confirm and a publish that removes its destination run one after the other, in both orders',
      async () => {
        const restores = [
          await keep('cc.org_units', 't.customer_id=$1', [customer]),
          await keep('cc.org_unit_hierarchy', 't.customer_id=$1', [customer]),
          await keep('cc.org_unit_collection_entries', 'true'),
          await keep('cc.access_scope_paths', 'true'),
          await keepColumn('cc.jobs', 'job_id', 'target_org_unit_paths'),
          await keepColumn('cc.application_principals', 'id', 'scope_revision'),
        ];
        const tree = [
          ['ua-tree-root', '/', null],
          ['ua-tree-destination', `${root}-Destination`, 'ua-tree-root'],
        ].map(([orgUnitId, orgUnitPath, parentOrgUnitId]) => ({
          orgUnitId,
          name: 'UA',
          orgUnitPath,
          parentOrgUnitId,
        }));
        const publish = (session, units) =>
          call(
            session,
            'publish_org_units',
            customer,
            generation,
            JSON.stringify(units),
            everyone,
          );
        const input = () =>
          confirmInput(
            { destination: tree[1].orgUnitPath },
            { actor: everyone },
          );
        try {
          await publish(migrator, tree);
          const first = await input();
          await sessions(['cc-app', 'cc-migrator'], async (person, sync) => {
            assert.equal((await confirm(person, first)).outcome, 'finished');
            const { settled } = await blocked(
              sync,
              (session) => publish(session, tree.slice(0, 1)),
              person,
            );
            await person.query('COMMIT');
            assert.equal((await settled).code, undefined);
          });
          assert.equal((await jobRow(first.job)).status, 'accepted');

          await publish(migrator, tree);
          const second = await input();
          await sessions(['cc-migrator', 'cc-app'], async (sync, person) => {
            await publish(sync, tree.slice(0, 1));
            const { settled } = await blocked(
              person,
              (session) => confirm(session, second),
              sync,
            );
            await sync.query('COMMIT');
            assert.deepEqual(await settled, {
              result: { outcome: 'destination-not-found' },
            });
          });
          assert.equal(await jobRow(second.job), undefined);
        } finally {
          await restoreAll(restores);
        }
      },
    );

    /**
     * Two users whose heap order is the reverse of their ID order. Without index scans, a lock that
     * names no order takes the higher ID first.
     */
    const reversedPair = async () => {
      for (let round = 0; round < 10; round += 1) {
        const id = `ua-${randomUUID()}`;
        const [low, high] = [`${id}-a`, `${id}-b`];
        await addUser({ user_id: high });
        await addUser({ user_id: low });
        const heap = await admin(
          'SELECT user_id FROM cc.users WHERE user_id=ANY($1) ORDER BY ctid',
          [[low, high]],
        );
        if (heap[0].user_id === high) return { low, high };
      }
      throw new Error('The heap order of the two users did not reverse.');
    };
    const readHeap = (session) =>
      session.query(
        'SET LOCAL enable_indexscan=off; SET LOCAL enable_indexonlyscan=off; SET LOCAL enable_bitmapscan=off',
      );
    const lockJob =
      'SELECT 1 FROM cc.jobs WHERE job_id=(SELECT job_id FROM cc.job_executions WHERE execution_id=$1) FOR UPDATE';
    const lockExecution =
      'SELECT 1 FROM cc.job_executions WHERE execution_id=$1 FOR UPDATE';
    const lockCategories =
      "SELECT pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext($1))";
    const lockUser = 'SELECT 1 FROM cc.users WHERE user_id=$1 FOR UPDATE';
    const isFree = async (session, lock, value) => {
      await session.query('SAVEPOINT probe');
      const free = await session.query(`${lock} NOWAIT`, [value]).then(
        () => true,
        (error) => error.code,
      );
      await session.query('ROLLBACK TO SAVEPOINT probe');
      return free;
    };

    await check(
      'UA sessions: the account cache takes the job row, the execution row, the category set lock, and the users in ID order',
      async () => {
        const executionId = await execution(
          everyone,
          'userAccountAction',
          'suspend',
        );
        const { low, high } = await reversedPair();
        const observedAt = await at('0 seconds');
        const batch = [high, low].map((id) => observation(id, observedAt));
        // The call waits for the held lock. It holds each earlier lock then, and no later one.
        const taken = '55P03';
        for (const [holds, value, ...probes] of [
          [lockJob, executionId, [lockExecution, executionId, true]],
          [
            lockExecution,
            executionId,
            [lockJob, executionId, taken],
            [lockUser, low, true],
          ],
          [
            lockCategories,
            customer,
            [lockExecution, executionId, taken],
            [lockUser, low, true],
          ],
          [lockUser, high, [lockUser, low, taken]],
        ])
          await sessions(
            ['cc-migrator', 'cc-app', 'cc-migrator'],
            async (holder, caller, probe) => {
              await holder.query(holds, [value]);
              await readHeap(caller);
              const { settled } = await blocked(
                caller,
                (session) => applyAccount(session, executionId, batch),
                holder,
              );
              for (const [lock, id, free] of probes)
                assert.equal(
                  await isFree(probe, lock, id),
                  free,
                  `${holds}: ${lock}`,
                );
              await holder.query('ROLLBACK');
              assert.equal((await settled).code, undefined);
            },
          );
      },
    );

    await check(
      'UA sessions: the account cache never deadlocks with a sync page, a value write, or a category delete',
      async () => {
        const category = `Ua${randomUUID().slice(0, 8)}`;
        const [account, values, removal] = [
          await execution(everyone, 'userAccountAction', 'suspend'),
          await execution(everyone, 'userAttributeUpdate', null),
          await execution(everyone, 'userSchemaChange', 'delete-category'),
        ];
        const observedAt = await at('-1 minute');
        const older = await at('-2 minutes');
        // Each other writer names the two users in the reverse order of the account batch.
        const writers = {
          'a sync page': {
            run: (session, { low, high }) =>
              upsert(session, [low, high], older),
            columns: {
              given_name: 'Page',
              custom_schemas: { UaPage: { One: 'p' } },
            },
          },
          'a value write': {
            run: (session, { low, high }) =>
              call(
                session,
                'apply_user_attribute_job_values',
                customer,
                values,
                0,
                JSON.stringify(
                  [low, high].map((userId) => ({
                    userId,
                    observed: { [category]: { One: 'b' } },
                    observedAt,
                    covered: [category],
                  })),
                ),
              ),
            columns: { custom_schemas: { [category]: { One: 'b' } } },
          },
          'a category delete': {
            run: (session) =>
              call(
                session,
                'apply_user_category_job',
                customer,
                removal,
                0,
                JSON.stringify({
                  key: `schema:${category}`,
                  outcome: 'succeeded',
                  schemaName: category,
                  schema: null,
                  categories: null,
                  observedAt,
                  removedFields: [],
                  widenedFields: [],
                }),
              ),
            columns: { custom_schemas: {} },
          },
        };
        const restore = await keep(
          'cc.user_attribute_category_state',
          't.customer_id=$1',
          [customer],
        );
        try {
          for (const [label, writer] of Object.entries(writers))
            for (const accountFirst of [true, false])
              for (const heldRow of ['low', 'high']) {
                const pair = await reversedPair();
                await admin(
                  'UPDATE cc.users SET custom_schemas=$2 WHERE user_id=ANY($1)',
                  [Object.values(pair), { [category]: { One: 'a' } }],
                );
                const calls = [
                  (session) =>
                    applyAccount(
                      session,
                      account,
                      [pair.high, pair.low].map((id) =>
                        observation(id, observedAt),
                      ),
                    ),
                  (session) => writer.run(session, pair),
                ];
                if (!accountFirst) calls.reverse();
                const name = `${label}, ${accountFirst ? 'second' : 'first'}, held at ${heldRow}`;
                // Both calls wait in line before the held row opens. A pair without one order for
                // the two users then ends with 40P01.
                await sessions(
                  ['cc-migrator', 'cc-app', 'cc-app'],
                  async (holder, ...pairSessions) => {
                    await holder.query(lockUser, [pair[heldRow]]);
                    const settled = [];
                    for (const [index, session] of pairSessions.entries()) {
                      await readHeap(session);
                      settled.push(
                        (await blocked(session, calls[index])).settled,
                      );
                    }
                    await holder.query('ROLLBACK');
                    for (const answer of await Promise.all(settled))
                      assert.equal(
                        answer.code,
                        undefined,
                        `${name}: ${answer.message}`,
                      );
                  },
                );
                for (const userId of Object.values(pair)) {
                  const row = await userRow(userId);
                  const expected = {
                    suspended: true,
                    suspension_reason: 'ADMIN',
                    org_unit_path: outside,
                    account_changed_at: observedAt,
                    ...writer.columns,
                  };
                  for (const [column, value] of Object.entries(expected))
                    assert.deepEqual(row[column], value, `${name}: ${column}`);
                }
              }
        } finally {
          await restoreAll([restore]);
        }
      },
    );

    /** The runtime role as the database of one run. `calls` holds each statement in order. */
    const runDatabase = () => {
      const calls = [];
      const database = {
        calls,
        async query(text, values = []) {
          calls.push({ text, values });
          return await runtime.query(text, values);
        },
        async transaction(work) {
          await runtime.query('BEGIN');
          try {
            const result = await work(database);
            await runtime.query('COMMIT');
            return result;
          } catch (error) {
            await runtime.query('ROLLBACK');
            throw error;
          }
        },
      };
      return database;
    };
    /**
     * Start one job of `cc.create_job` through the production frame, job type, and Google user
     * writer. `between` runs once, after the first round has its answer and before the next round.
     */
    const accountRun = async (
      actor,
      action,
      userIds,
      {
        destination = inside,
        directory = accountDirectory(batchDouble, userIds, {
          orgUnitPath: inside,
        }),
        recorded = {},
        roundSize = 250,
        between,
      } = {},
    ) => {
      const { writer } = directory;
      let change = between;
      for (const method of ['writeAccounts', 'signOutUsers']) {
        const write = writer[method].bind(writer);
        writer[method] = async (...values) => {
          const result = await write(...values);
          await change?.();
          change = undefined;
          return result;
        };
      }
      const move =
        action === 'move-org-unit'
          ? { before: inside, after: destination }
          : undefined;
      const job = await createJob(runtime, actor, 'userAccountAction', action);
      const run = await startAccountRun(folder, {
        action,
        items: userIds.map((userId) => accountItem(userId, action, move)),
        directory,
        recorded: Object.fromEntries(
          userIds.map((userId) => [userId, recorded[userId] ?? inside]),
        ),
        options: { roundSize },
        job: { ...job, customerId: customer },
        database: runDatabase(),
      });
      const protection = () =>
        run.database.calls.filter(({ text }) =>
          text.includes('cc.user_protection('),
        );
      return Object.assign(run, {
        protection,
        /** The users that each protection read, the journal, and Google received. */
        named: async () => ({
          protection: protection().map(({ values }) =>
            JSON.parse(values[2]).map(({ userId }) => userId),
          ),
          journal: (await run.journal(Math.ceil(userIds.length / roundSize)))
            .sent,
          google: [
            ...directory.patches().map((part) => part.key),
            ...directory.signOuts(),
          ],
        }),
      });
    };
    const skipped = { error: 'skipped', reason: 'permission-changed' };
    /** The user of each read-back request, in order. */
    const readUsers = ({ directory }) =>
      directory.reads().map((part) => part.key);
    /** The default field of a user import change job in this suite. */
    const importFields = (schemaName = 'UaSeed', fieldName = 'One') => [
      {
        schemaName,
        fieldName,
        fieldType: 'STRING',
        multiValued: false,
      },
    ];
    const importChanges = {
      status: (from = 'active', to = 'suspended') => ({
        type: 'status',
        currentValue: from,
        newValue: to,
      }),
      unit: (from = inside, to = outside) => ({
        type: 'org-unit',
        currentValue: from,
        newValue: to,
      }),
      attr: ({
        category = 'UaSeed',
        field = 'One',
        from = 'a',
        to = 'b',
        label = field,
      } = {}) => ({
        type: 'attribute',
        attribute: `attr:${category}.${field}`,
        label,
        currentValue: from,
        newValue: to,
      }),
    };
    /**
     * Start one import change job through the production frame, job type, and Google user writer.
     * The directory starts with the cached state of the users. `between` runs once after the first
     * write answer and before the next round.
     */
    const importRun = async (
      actor,
      userIds,
      {
        changes = [importChanges.attr()],
        items,
        fields,
        destination = outside,
        directory,
        hooks = {},
        recorded = {},
        roundSize = 250,
        between,
        options = {},
      } = {},
    ) => {
      directory ??= accountDirectory(batchDouble, userIds, {
        orgUnitPath: inside,
        ...hooks,
      });
      for (const userId of userIds) {
        const row = await userRow(userId);
        const user = directory.users.get(userId);
        if (row === undefined || user === undefined) continue;
        Object.assign(user, {
          orgUnitPath: row.org_unit_path,
          suspended: row.suspended,
          ...(row.suspended
            ? { suspensionReason: row.suspension_reason ?? 'ADMIN' }
            : {}),
          ...(row.custom_schemas === null
            ? { customSchemas: {} }
            : { customSchemas: structuredClone(row.custom_schemas) }),
        });
      }
      const { writer } = directory;
      let change = between;
      const write = writer.writeImports.bind(writer);
      writer.writeImports = async (...values) => {
        const result = await write(...values);
        await change?.();
        change = undefined;
        return result;
      };
      const job = await createJob(
        runtime,
        actor,
        'userImportApply',
        'apply-user-import',
      );
      const list = [];
      if (items !== undefined) list.push(...items);
      else {
        let row = 2;
        for (const userId of userIds) {
          const stored = await userRow(userId);
          list.push({
            [userId]: {
              row,
              primaryEmail: stored?.primary_email ?? `${userId}@example.org`,
              changes: structuredClone(changes),
            },
          });
          row += 1;
        }
      }
      const run = await startAccountRun(folder, {
        family: 'import',
        action: 'import',
        userIds,
        items: list,
        directory,
        recorded: Object.fromEntries(
          userIds.map((userId) => [userId, recorded[userId] ?? inside]),
        ),
        options: {
          fields: fields ?? importFields(),
          roundSize,
          ...options,
        },
        job: { ...job, customerId: customer },
        database: runDatabase(),
      });
      const protection = () =>
        run.database.calls.filter(({ text }) =>
          text.includes('cc.user_protection('),
        );
      return Object.assign(run, {
        protection,
        /** The users that each protection read, the journal, and Google received. */
        named: async () => ({
          protection: protection().map(({ values }) =>
            JSON.parse(values[2]).map(({ userId }) => userId),
          ),
          journal: (await run.journal(Math.ceil(userIds.length / roundSize)))
            .sent,
          google: directory.writes().map((part) => part.key),
        }),
      });
    };
    /** One import job item of a user in this suite. */
    const importItemFor = async (userId, changes, row = 2) => {
      const stored = await userRow(userId);
      return {
        [userId]: {
          row,
          primaryEmail: stored?.primary_email ?? `${userId}@example.org`,
          changes: structuredClone(changes),
        },
      };
    };
    /** A user that carries the connection address as its primary email or as one alias. */
    const connectionAccountUser = async ({
      primaryEmail = false,
      alias = false,
    } = {}) => {
      const userId = await addUser();
      if (primaryEmail)
        await admin('UPDATE cc.users SET primary_email=$2 WHERE user_id=$1', [
          userId,
          subject.toUpperCase(),
        ]);
      if (alias)
        await admin(
          'UPDATE cc.users SET aliases=jsonb_build_array($2::text) WHERE user_id=$1',
          [userId, subject.toUpperCase()],
        );
      return userId;
    };

    await check(
      'UA run: a user inside the scope succeeds, and no call names a user outside it',
      async () => {
        const [stays, recordedOutside, nowOutside] = [
          await addUser(),
          await addUser(),
          await addUser({ org_unit_path: outside }),
        ];
        const userIds = [stays, recordedOutside, nowOutside];
        const run = await accountRun(mover, 'suspend', userIds, {
          recorded: { [recordedOutside]: outside },
        });
        assert.deepEqual(await run.complete(), {
          status: 'completed-with-errors',
          successCount: 1,
          failureCount: 2,
        });
        const entries = await run.entries();
        assert.equal(entries[stays].outcome, 'succeeded');
        assert.deepEqual(entries[recordedOutside], skipped);
        assert.deepEqual(entries[nowOutside], skipped);
        assert.deepEqual(await run.named(), {
          protection: [[stays]],
          journal: [stays],
          google: [stays],
        });
        assert.deepEqual(readUsers(run), [stays]);
        assert.deepEqual(
          await admin(
            `SELECT entity_id,outcome,actor_id FROM cc.entity_job_index
              WHERE execution_id=$1 ORDER BY array_position($2::text[],entity_id)`,
            [run.executionId, userIds],
          ),
          userIds.map((userId) => ({
            entity_id: userId,
            outcome: userId === stays ? 'succeeded' : 'skipped',
            actor_id: mover,
          })),
        );
      },
    );

    await check(
      'UA run: one read of each sent user proves Suspend, Reactivate, and Move, and the answer proves Require password change',
      async () => {
        const active = { suspended: false, suspension_reason: null };
        const blocked = { suspended: true, suspension_reason: 'ADMIN' };
        for (const [action, old, written] of [
          ['suspend', active, blocked],
          ['reactivate', blocked, active],
          ['move-org-unit', active, { org_unit_path: outside }],
          ['require-password-change', active, null],
        ]) {
          const userIds = [await addUser(old), await addUser(old)];
          const directory = accountDirectory(batchDouble, userIds, {
            orgUnitPath: inside,
          });
          if (old.suspended)
            for (const user of directory.users.values())
              Object.assign(user, {
                suspended: true,
                suspensionReason: 'ADMIN',
              });
          const run = await accountRun(everyone, action, userIds, {
            destination: outside,
            directory,
          });
          const rows = async () => {
            const found = [];
            for (const userId of userIds) found.push(await userRow(userId));
            return found;
          };
          const before = await rows();

          await run.step('updateApiData');
          const sent = await run.entries('updateApiData');
          assert.deepEqual(
            userIds.map((userId) => sent[userId].outcome),
            userIds.map(() => (written ? 'unknown' : 'succeeded')),
            action,
          );
          assert.deepEqual(await rows(), before, 'the send step writes no row');
          await run.readBack();
          assert.deepEqual(
            await run.finalize(),
            { status: 'completed', successCount: 2, failureCount: 0 },
            action,
          );
          assert.deepEqual(
            directory.patches().map((part) => part.key),
            userIds,
            action,
          );
          assert.deepEqual(readUsers(run), written ? userIds : [], action);

          const { [userIds[0]]: entry } = await run.entries();
          const readAt = await at('0 seconds', entry.observedAt);
          assert.deepEqual(
            await rows(),
            before.map((row) => ({
              ...row,
              ...(written && {
                ...written,
                account_changed_at: readAt,
                record_version: row.record_version + 1,
              }),
            })),
            action,
          );
          assert.deepEqual(
            await adminRow(
              `SELECT status,success_count,failure_count,skipped_count,cancelled_count,
                 unknown_count,expired_count FROM cc.job_executions WHERE execution_id=$1`,
              [run.executionId],
            ),
            {
              status: 'completed',
              success_count: 2,
              failure_count: 0,
              skipped_count: 0,
              cancelled_count: 0,
              unknown_count: 0,
              expired_count: 0,
            },
            action,
          );
          assert.deepEqual(
            await admin(
              `SELECT entity_id,outcome FROM cc.entity_job_index
                WHERE execution_id=$1 ORDER BY array_position($2::text[],entity_id)`,
              [run.executionId, userIds],
            ),
            userIds.map((userId) => ({
              entity_id: userId,
              outcome: 'succeeded',
            })),
            action,
          );
        }
      },
    );

    await check(
      'UA run: a sign-out names no user outside the scope, protects the connection account, and changes no user row',
      async () => {
        const [stays, recordedOutside, nowOutside, byAlias, byEmail] = [
          await addUser(),
          await addUser(),
          await addUser({ org_unit_path: outside }),
          await addUser({ aliases: ['a@example.org', subject.toUpperCase()] }),
          await addUser(),
        ];
        await admin('UPDATE cc.users SET primary_email=$2 WHERE user_id=$1', [
          byEmail,
          subject.toUpperCase(),
        ]);
        const userIds = [stays, recordedOutside, nowOutside, byAlias, byEmail];
        const rows = async () =>
          await admin(
            'SELECT to_jsonb(u) AS row FROM cc.users u WHERE user_id=ANY($1) ORDER BY user_id',
            [userIds],
          );
        const before = await rows();
        const run = await accountRun(mover, 'sign-out', userIds, {
          recorded: { [recordedOutside]: outside },
        });
        assert.deepEqual(await run.complete(), {
          status: 'completed-with-errors',
          successCount: 1,
          failureCount: 4,
        });
        const entries = await run.entries();
        assert.deepEqual(
          [entries[stays].outcome, entries[stays].verifiedBy],
          ['succeeded', 'write-response'],
        );
        for (const userId of [recordedOutside, nowOutside])
          assert.deepEqual(entries[userId], skipped);
        for (const userId of [byAlias, byEmail])
          assert.deepEqual(
            [entries[userId].outcome, entries[userId].error],
            ['failed', 'account-protected'],
          );
        assert.deepEqual(await run.named(), {
          protection: [[stays, byAlias, byEmail]],
          journal: [stays],
          google: [stays],
        });
        assert.deepEqual(run.directory.sessionsEnded, { [stays]: 1 });
        assert.deepEqual(run.directory.reads(), []);
        assert.deepEqual(await rows(), before);
      },
    );

    await check(
      'UA run: a right that the person loses between two rounds stops the second round',
      async () => {
        const lose = (where) =>
          `DELETE FROM cc.access_scope_paths WHERE principal_id=$1 AND ${where}`;
        const losses = {
          'the OU of the users': lose(`org_unit_path='${inside}'`),
          'the destination': lose(`org_unit_path='${outside}'`),
          'User Write': lose("action='users:write'"),
          'User Bulk Actions': lose("action='users:bulk-actions'"),
          'the account':
            'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
        };
        const { 'the destination': _destination, ...own } = losses;
        for (const [action, label, sql] of [
          ...Object.entries(losses).map((loss) => ['move-org-unit', ...loss]),
          ...Object.entries(own).map((loss) => ['sign-out', ...loss]),
        ]) {
          const rights = ['users:write', 'users:bulk-actions'];
          const actor = await person(label, [], {
            scoped: rights,
            elsewhere: rights,
          });
          const [first, second] = [await addUser(), await addUser()];
          const run = await accountRun(actor, action, [first, second], {
            destination: outside,
            roundSize: 1,
            between: () => admin(sql, [actor]),
          });
          await run.step('updateApiData');
          const entries = await run.entries('updateApiData');
          const name = `${action}: ${label}`;
          assert.equal(
            entries[first].outcome,
            action === 'sign-out' ? 'succeeded' : 'unknown',
            name,
          );
          assert.deepEqual(entries[second], skipped, name);
          assert.deepEqual(
            await run.named(),
            { protection: [[first]], journal: [first], google: [first] },
            name,
          );
        }
      },
    );

    await check(
      'UA run: the connection address that arrives in the cache after the start protects its user',
      async () => {
        for (const [label, column] of [
          ['an alias', 'aliases=jsonb_build_array($2::text)'],
          ['the primary email', 'primary_email=$2'],
        ])
          for (const actor of [everyone, mover])
            for (const action of USER_ACCOUNT_PREVIEW_ACTIONS) {
              const name = `${label}, ${actor === mover ? 'scoped' : 'all'}, ${action}`;
              const [free, owner] = [await addUser(), await addUser()];
              const run = await accountRun(actor, action, [free, owner]);
              await admin(`UPDATE cc.users SET ${column} WHERE user_id=$1`, [
                owner,
                subject.toUpperCase(),
              ]);
              const before = await userRow(owner);
              await run.complete();
              const entry = (await run.entries())[owner];
              assert.deepEqual(
                [entry.outcome, entry.error],
                ['failed', 'account-protected'],
                name,
              );
              assert.deepEqual(
                await run.named(),
                {
                  protection: [[free, owner]],
                  journal: [free],
                  google: [free],
                },
                name,
              );
              assert.deepEqual(await userRow(owner), before, name);
            }
      },
    );

    await check(
      'UA run: a replaced connection stops the next round with connection-changed',
      async () => {
        const [first, second] = [await addUser(), await addUser()];
        const replacement = randomUUID();
        const point = (id) =>
          admin(
            `UPDATE cc.google_connection c SET credential_id=g.id,generation=g.generation
              FROM cc.google_credentials g WHERE g.id=$1 AND c.singleton`,
            [id],
          );
        try {
          const run = await accountRun(everyone, 'suspend', [first, second], {
            roundSize: 1,
            between: async () => {
              await admin(
                `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
                 SELECT $1,(SELECT max(generation)+1 FROM cc.google_credentials),g.customer_id,g.envelope,
                   g.client_id,g.delegated_subject FROM cc.google_credentials g WHERE g.id=$2`,
                [replacement, credential],
              );
              await point(replacement);
            },
          });
          await run.step('updateApiData');
          const entries = await run.entries('updateApiData');
          assert.equal(entries[first].outcome, 'unknown');
          assert.deepEqual(
            [entries[second].outcome, entries[second].error],
            ['failed', 'connection-changed'],
          );
          assert.deepEqual(await run.named(), {
            protection: [[first]],
            journal: [first],
            google: [first],
          });
        } finally {
          await point(credential);
          await admin('DELETE FROM cc.google_credentials WHERE id=$1', [
            replacement,
          ]);
        }
      },
    );

    await check(
      'UA run: a write step that fails in each repeat never reads a sent user as Failed, and the file, the index, the counts, and the status agree',
      async () => {
        for (const cancelled of [false, true]) {
          const userIds = [];
          for (let count = 0; count < 5; count += 1)
            userIds.push(await addUser());
          const [done, lost, silent, answered, waiting] = userIds;
          const directory = accountDirectory(batchDouble, userIds, {
            orgUnitPath: inside,
            // Google stores the change of `lost`, and its answer never arrives.
            answer: (part, serve) => {
              const reply = serve();
              return part.key === lost ? null : reply;
            },
          });
          const run = await accountRun(everyone, 'suspend', userIds, {
            directory,
            roundSize: 2,
          });
          const before = await userRow(done);
          // Round 1 completes. The requests of round 2 leave, and its file never lands.
          run.refuseWrites(
            (path, value) =>
              path.endsWith('/batchResults0.round2.json') ||
              value.answer?.deviceId === silent,
          );
          for (const attempt of [0, 0, 1])
            await assert.rejects(run.step('updateApiData', { attempt }), {
              message: 'job-step-unavailable',
            });
          if (cancelled)
            await admin(
              `UPDATE cc.job_executions SET cancel_requested_at=clock_timestamp(),
                 cancel_requested_by=$2 WHERE execution_id=$1`,
              [run.executionId, everyone],
            );
          assert.deepEqual(await run.finalize({ failed: true }), {
            status: 'needs-review',
            successCount: 0,
            failureCount: 5,
          });
          const file = await run.results();
          assert.deepEqual(file.success, []);
          assert.deepEqual(
            file.failure.map((entry) => {
              const [[userId, { error, fallback }]] = Object.entries(entry);
              return [userId, error, fallback];
            }),
            [
              // No read followed the two answers of Google, so they prove nothing.
              [done, 'unknown', 'invalid-response'],
              // Both users got no answer of Google, so both read the same code.
              [lost, 'unknown', 'network-failure'],
              [silent, 'unknown', 'network-failure'],
              [answered, 'unknown', 'invalid-response'],
              [waiting, cancelled ? 'cancelled' : 'interrupted', undefined],
            ],
          );
          assert.deepEqual(
            await adminRow(
              `SELECT status,success_count,failure_count,skipped_count,cancelled_count,
                 unknown_count,expired_count FROM cc.job_executions WHERE execution_id=$1`,
              [run.executionId],
            ),
            {
              status: file.status,
              success_count: file.success.length,
              failure_count: file.failure.length,
              skipped_count: 0,
              cancelled_count: cancelled ? 1 : 0,
              unknown_count: 4,
              expired_count: 0,
            },
          );
          // An interrupted user is a failed user. The other codes name their own outcome.
          const outcomes = {
            [done]: 'unknown',
            [answered]: 'unknown',
            [lost]: 'unknown',
            [silent]: 'unknown',
            [waiting]: cancelled ? 'cancelled' : 'failed',
          };
          assert.deepEqual(
            await admin(
              `SELECT entity_id,outcome FROM cc.entity_job_index
                WHERE execution_id=$1 ORDER BY array_position($2::text[],entity_id)`,
              [run.executionId, userIds],
            ),
            userIds.map((userId) => ({
              entity_id: userId,
              outcome: outcomes[userId],
            })),
          );
          assert.deepEqual(
            directory
              .patches()
              .map((part) => part.key)
              .sort(),
            [done, lost, silent, answered].sort(),
            'one request for each user that left',
          );
          assert.deepEqual(directory.reads(), []);
          assert.deepEqual(await userRow(done), before, 'no cache write');
        }
      },
    );

    await check(
      'UA run: finalize of a failed job ends the sends of a batch call that still runs',
      async () => {
        const [first, second] = [await addUser(), await addUser()];
        let arrive;
        const arrived = new Promise((resolve) => (arrive = resolve));
        let release;
        const released = new Promise((resolve) => (release = resolve));
        const run = await accountRun(everyone, 'suspend', [first, second], {
          roundSize: 1,
          between: async () => {
            arrive();
            await released;
          },
        });
        const call = run
          .step('updateApiData')
          .catch(({ message }) => ({ message }));
        await arrived;
        // The call goes on after finalize read its records and before the execution ends.
        const { writeJson } = run.store;
        run.store.writeJson = async (path, value, maximum) => {
          if (path.endsWith('/results.json')) {
            release();
            await call;
          }
          return await writeJson(path, value, maximum);
        };
        await run.finalize({ failed: true });
        const { success, failure } = await run.results();
        assert.deepEqual(success, []);
        const [{ [first]: sent }, ...others] = failure;
        assert.deepEqual(
          [sent.error, sent.fallback],
          ['unknown', 'invalid-response'],
        );
        assert.deepEqual(others, [{ [second]: { error: 'interrupted' } }]);
        assert.deepEqual(
          run.directory.patches().map((part) => part.key),
          [first],
          'a user that reads interrupted got no request',
        );
      },
    );

    await check(
      'UA run: the protection read takes the permission version of this moment and the customer of the job',
      async () => {
        const userId = await addUser();
        const actor = await person('new version', [
          'users:read',
          'users:write',
          'users:bulk-actions',
        ]);
        const run = await accountRun(actor, 'suspend', [userId]);
        // Another change moves the version of the person. The rights stay.
        await admin(
          'UPDATE cc.application_principals SET permission_version=permission_version+1 WHERE id=$1',
          [actor],
        );
        await run.step('updateApiData');
        const entries = await run.entries('updateApiData');
        assert.equal(entries[userId].outcome, 'unknown');
        const [{ text, values }] = run.protection();
        const rowsOf = async (target) =>
          (await runtime.query(text, [target, ...values.slice(1)])).rows;
        assert.deepEqual(await rowsOf(customer), [
          { userId, connectionAccount: false },
        ]);
        assert.deepEqual(await rowsOf('C0other'), []);
      },
    );

    await check(
      'UA run: Suspend and Move change the three columns, and an older sync page brings no old value back',
      async () => {
        const userId = await addUser();
        const old = await userRow(userId);
        const directory = accountDirectory(batchDouble, [userId], {
          orgUnitPath: inside,
        });
        const columns = ({ suspended, suspension_reason, org_unit_path }) => ({
          suspended,
          suspension_reason,
          org_unit_path,
        });
        for (const [action, path] of [
          ['suspend', inside],
          ['move-org-unit', outside],
        ]) {
          const run = await accountRun(everyone, action, [userId], {
            destination: outside,
            directory,
          });
          assert.equal((await run.complete()).status, 'completed', action);
          const expected = {
            suspended: true,
            suspension_reason: 'ADMIN',
            org_unit_path: path,
          };
          const written = await userRow(userId);
          assert.deepEqual(columns(written), expected, action);
          // Google answered this page before the write, so it holds the old values.
          await call(
            runtime,
            'upsert_users',
            customer,
            JSON.stringify([
              {
                ...pageUser(userId),
                suspended: old.suspended,
                suspensionReason: old.suspension_reason,
                orgUnitPath: old.org_unit_path,
              },
            ]),
            await at('-1 second', written.account_changed_at),
          );
          const synced = await userRow(userId);
          assert.equal(synced.given_name, 'Page', 'the page arrived');
          assert.deepEqual(columns(synced), expected, action);
        }
        const before = await userRow(userId);
        const run = await accountRun(
          everyone,
          'require-password-change',
          [userId],
          { directory },
        );
        assert.equal((await run.complete()).status, 'completed');
        assert.deepEqual(await userRow(userId), before);
      },
    );

    await check(
      'UA run: an import sends only the users inside the scope',
      async () => {
        const stays = await addUser();
        const recordedOutside = await addUser();
        const nowOutside = await addUser({ org_unit_path: outside });
        const destinationOutside = await addUser();
        const items = [
          await importItemFor(stays, [importChanges.attr()], 2),
          await importItemFor(recordedOutside, [importChanges.attr()], 3),
          await importItemFor(nowOutside, [importChanges.attr()], 4),
          await importItemFor(destinationOutside, [importChanges.unit()], 5),
        ];
        const run = await importRun(
          mover,
          [stays, recordedOutside, nowOutside, destinationOutside],
          {
            items,
            fields: importFields(),
            recorded: { [recordedOutside]: outside },
          },
        );
        assert.deepEqual(await run.complete(), {
          status: 'completed-with-errors',
          successCount: 1,
          failureCount: 3,
        });
        const entries = await run.entries();
        assert.equal(entries[stays].outcome, 'succeeded');
        for (const userId of [recordedOutside, nowOutside, destinationOutside])
          assert.deepEqual(entries[userId], skipped);
        assert.deepEqual(await run.named(), {
          protection: [],
          journal: [stays],
          google: [stays],
        });
        assert.deepEqual(
          run.directory.writes().map(({ key }) => key),
          [stays],
        );
        assert.equal((await userRow(stays)).custom_schemas.UaSeed.One, 'b');
      },
    );

    await check(
      'UA run: a right that goes between two rounds skips each later user of an import',
      async () => {
        const lose = (where) =>
          `DELETE FROM cc.access_scope_paths WHERE principal_id=$1 AND ${where}`;
        const losses = {
          'the OU of the users': {
            sql: lose(`org_unit_path='${inside}'`),
            changes: [importChanges.unit(inside, outside)],
          },
          'the destination': {
            sql: lose(`org_unit_path='${outside}'`),
            changes: [importChanges.unit(inside, outside)],
          },
          'User Write': {
            sql: lose("action='users:write'"),
            changes: [importChanges.status()],
          },
          'User Bulk Actions': {
            sql: lose("action='users:bulk-actions'"),
            changes: [importChanges.status()],
          },
          'the account': {
            sql: 'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
            changes: [importChanges.status()],
          },
        };
        for (const [label, loss] of Object.entries(losses)) {
          const rights = ['users:write', 'users:bulk-actions'];
          const actor = await person(`import ${label}`, [], {
            scoped: rights,
            elsewhere: rights,
          });
          const [first, second] = [await addUser(), await addUser()];
          const run = await importRun(actor, [first, second], {
            changes: loss.changes,
            fields: [],
            roundSize: 1,
            between: () => admin(loss.sql, [actor]),
          });
          await run.step('updateApiData');
          const entries = await run.entries('updateApiData');
          assert.equal(entries[first].outcome, 'unknown', label);
          assert.deepEqual(entries[second], skipped, label);
          assert.deepEqual(
            await run.named(),
            { protection: [[first]], journal: [first], google: [first] },
            label,
          );
          const screens = run.database.calls.filter(({ text }) =>
            text.includes('screen_job_batch_scope'),
          );
          const firstScreen = JSON.parse(screens[0].values[2]);
          if (loss.changes[0].type === 'org-unit')
            assert.equal(
              firstScreen.find(({ id }) => id === first).destination,
              outside,
              label,
            );
          else
            assert.equal(
              firstScreen.find(({ id }) => id === first).destination,
              undefined,
              label,
            );
          const writes = run.directory.writes();
          assert.equal(writes.length, 1, label);
          assert.deepEqual(
            writes[0].body,
            loss.changes[0].type === 'org-unit'
              ? { orgUnitPath: outside }
              : { suspended: true },
            label,
          );
        }
      },
    );

    await check(
      'UA run: an import never changes the status or the unit of the connection account',
      async () => {
        const variants = {
          'a status change': [importChanges.status()],
          'a unit change': [importChanges.unit()],
          'a mixed row': [
            importChanges.status(),
            importChanges.unit(),
            importChanges.attr(),
          ],
        };
        for (const [label, changes] of Object.entries(variants))
          for (const [contact, options] of [
            ['the primary email', { primaryEmail: true }],
            ['an alias', { alias: true }],
          ]) {
            const name = `${label}, ${contact}`;
            const userId = await connectionAccountUser(options);
            const before = await userRow(userId);
            const run = await importRun(everyone, [userId], {
              changes,
              fields: importFields(),
            });
            assert.deepEqual(
              await run.complete(),
              { status: 'failed', successCount: 0, failureCount: 1 },
              name,
            );
            const entry = (await run.entries())[userId];
            assert.deepEqual(
              [entry.outcome, entry.error],
              ['failed', 'account-protected'],
              name,
            );
            assert.deepEqual(run.directory.writes(), [], name);
            assert.deepEqual(run.directory.reads(), [], name);
            assert.deepEqual(await userRow(userId), before, name);
            assert.deepEqual((await run.named()).google, [], name);
          }
        for (const [contact, column] of [
          ['an alias', 'aliases=jsonb_build_array($2::text)'],
          ['the primary email', 'primary_email=$2'],
        ]) {
          const [first, owner] = [await addUser(), await addUser()];
          const items = [
            await importItemFor(first, [importChanges.attr()], 2),
            await importItemFor(owner, [importChanges.status()], 3),
          ];
          const run = await importRun(everyone, [first, owner], {
            items,
            fields: importFields(),
            roundSize: 1,
            between: () =>
              admin(`UPDATE cc.users SET ${column} WHERE user_id=$1`, [
                owner,
                subject.toUpperCase(),
              ]),
          });
          await run.step('updateApiData');
          const entries = await run.entries('updateApiData');
          assert.equal(entries[first].outcome, 'unknown', contact);
          assert.deepEqual(
            [entries[owner].outcome, entries[owner].error],
            ['failed', 'account-protected'],
            contact,
          );
          assert.deepEqual(
            await run.named(),
            {
              protection: [[owner]],
              journal: [first],
              google: [first],
            },
            contact,
          );
        }
      },
    );

    await check(
      'UA run: an import changes an attribute of the connection account',
      async () => {
        for (const [contact, options] of [
          ['the primary email', { primaryEmail: true }],
          ['an alias', { alias: true }],
        ]) {
          const userId = await connectionAccountUser(options);
          const before = await userRow(userId);
          const run = await importRun(everyone, [userId], {
            changes: [importChanges.attr()],
            fields: importFields(),
          });
          assert.deepEqual(
            await run.complete(),
            { status: 'completed', successCount: 1, failureCount: 0 },
            contact,
          );
          const entry = (await run.entries())[userId];
          assert.equal(entry.outcome, 'succeeded', contact);
          assert.deepEqual(
            await run.named(),
            {
              protection: [],
              journal: [userId],
              google: [userId],
            },
            contact,
          );
          const after = await userRow(userId);
          assert.deepEqual(
            after.custom_schemas,
            { UaSeed: { One: 'b' } },
            contact,
          );
          assert.equal(after.suspended, before.suspended, contact);
          assert.equal(after.org_unit_path, before.org_unit_path, contact);
          assert.deepEqual(
            run.directory.writes()[0].body,
            { customSchemas: { UaSeed: { One: 'b' } } },
            contact,
          );
        }
        const [first, owner] = [await addUser(), await addUser()];
        const items = [
          await importItemFor(first, [importChanges.attr()], 2),
          await importItemFor(owner, [importChanges.attr()], 3),
        ];
        const run = await importRun(everyone, [first, owner], {
          items,
          fields: importFields(),
          roundSize: 1,
          between: () =>
            admin(
              'UPDATE cc.users SET aliases=jsonb_build_array($2::text) WHERE user_id=$1',
              [owner, subject.toUpperCase()],
            ),
        });
        assert.deepEqual(await run.complete(), {
          status: 'completed',
          successCount: 2,
          failureCount: 0,
        });
        assert.equal((await run.entries())[owner].outcome, 'succeeded');
        assert.deepEqual((await run.named()).protection, []);
      },
    );

    await check(
      'UA run: a protection read that throws sends nothing for an import',
      async () => {
        const userId = await addUser();
        const run = await importRun(everyone, [userId], {
          changes: [importChanges.status()],
          fields: [],
        });
        const { query } = run.database;
        run.database.query = async (text, values) => {
          if (text.includes('cc.user_protection('))
            throw new Error('The protection read failed.');
          return await query(text, values);
        };
        await assert.rejects(run.step('updateApiData'), {
          message: 'job-step-unavailable',
        });
        assert.deepEqual(run.directory.writes(), []);
        assert.deepEqual(run.directory.reads(), []);
        assert.deepEqual((await run.journal(1)).sent, []);
      },
    );

    await check('UA run: a cleared category leaves the cache', async () => {
      const userId = await addUser({
        custom_schemas: {
          UaClear: { One: 'x' },
          Kept: { X: 'keep' },
        },
      });
      const run = await importRun(everyone, [userId], {
        changes: [
          importChanges.attr({
            category: 'UaClear',
            field: 'One',
            from: 'x',
            to: null,
          }),
        ],
        fields: importFields('UaClear', 'One'),
      });
      assert.deepEqual(await run.complete(), {
        status: 'completed',
        successCount: 1,
        failureCount: 0,
      });
      const entry = (await run.entries())[userId];
      assert.equal(entry.outcome, 'succeeded');
      assert.deepEqual(entry.observed.customSchemas, { UaClear: {} });
      const write = run.directory.writes()[0];
      assert.equal(write.method, 'PUT');
      assert.deepEqual(write.body, {
        customSchemas: { UaClear: { One: null } },
      });
      const row = await userRow(userId);
      assert.deepEqual(row.custom_schemas, { Kept: { X: 'keep' } });
      assert.equal(Object.hasOwn(row.custom_schemas, 'UaClear'), false);
      const calls = run.database.calls.filter(({ text }) =>
        text.includes('apply_user_attribute_job_values'),
      );
      assert.equal(calls.length, 1);
      const entities = JSON.parse(calls[0].values[3]);
      assert.deepEqual(
        entities.map(({ covered }) => covered),
        [['UaClear']],
      );
      assert.deepEqual(entities[0].observed, {});
    });

    await check(
      'UA run: an import keeps each cached value that it does not change',
      async () => {
        const userId = await addUser({
          custom_schemas: {
            UaChanged: { One: 'old', Two: 'stay' },
            UaOther: { Z: 'keep' },
          },
        });
        const run = await importRun(everyone, [userId], {
          changes: [
            importChanges.attr({
              category: 'UaChanged',
              field: 'One',
              from: 'old',
              to: 'new',
            }),
          ],
          fields: importFields('UaChanged', 'One'),
        });
        assert.deepEqual(await run.complete(), {
          status: 'completed',
          successCount: 1,
          failureCount: 0,
        });
        const entry = (await run.entries())[userId];
        assert.equal(entry.outcome, 'succeeded');
        assert.deepEqual(entry.observed.customSchemas, {
          UaChanged: { One: 'new', Two: 'stay' },
        });
        const row = await userRow(userId);
        assert.deepEqual(row.custom_schemas, {
          UaChanged: { One: 'new', Two: 'stay' },
          UaOther: { Z: 'keep' },
        });
        const calls = run.database.calls.filter(({ text }) =>
          text.includes('apply_user_attribute_job_values'),
        );
        const entities = JSON.parse(calls[0].values[3]);
        assert.deepEqual(
          entities.map(({ covered }) => covered),
          [['UaChanged']],
        );
        assert.deepEqual(entities[0].observed, {
          UaChanged: { One: 'new', Two: 'stay' },
        });
        // A newer observation of another job stays.
        const other = await addUser({
          custom_schemas: {
            UaChanged: { One: 'old', Two: 'stay' },
            UaOther: { Z: 'keep' },
          },
        });
        const second = await importRun(everyone, [other], {
          changes: [
            importChanges.attr({
              category: 'UaChanged',
              field: 'One',
              from: 'old',
              to: 'new',
            }),
          ],
          fields: importFields('UaChanged', 'One'),
        });
        await second.step('updateApiData');
        const readAt = new Date(
          second.directory.clock.time + 40_000,
        ).toISOString();
        const newer = await at('1 minute', readAt);
        const latest = {
          UaChanged: { One: 'newer', Two: 'newer' },
          UaOther: { Z: 'newer' },
        };
        await admin(
          'UPDATE cc.users SET custom_schemas=$2::jsonb, custom_schemas_changed_at=$3 WHERE user_id=$1',
          [other, JSON.stringify(latest), newer],
        );
        await second.readBack();
        assert.deepEqual(await second.finalize(), {
          status: 'completed',
          successCount: 1,
          failureCount: 0,
        });
        assert.deepEqual((await userRow(other)).custom_schemas, latest);
      },
    );

    await check(
      'UA run: a failed import cache call repeats and ends with the right rows',
      async () => {
        const userId = await addUser();
        const run = await importRun(everyone, [userId], {
          changes: [
            importChanges.status(),
            importChanges.unit(),
            importChanges.attr(),
          ],
          fields: importFields(),
        });
        await run.step('updateApiData');
        run.directory.clock.time += 40_000;
        let failed = false;
        const { query } = run.database;
        run.database.query = async (text, values) => {
          if (!failed && text.includes('apply_user_attribute_job_values')) {
            failed = true;
            throw new Error('The cache write failed.');
          }
          return await query(text, values);
        };
        await assert.rejects(run.round(0), {
          message: 'job-step-unavailable',
        });
        assert.equal(failed, true);
        run.database.query = query;
        const done = await run.round(0, { attempt: 1 });
        assert.equal(done.done, true);
        assert.deepEqual(await run.finalize(), {
          status: 'completed',
          successCount: 1,
          failureCount: 0,
        });
        const row = await userRow(userId);
        assert.equal(row.suspended, true);
        assert.equal(row.suspension_reason, 'ADMIN');
        assert.equal(row.org_unit_path, outside);
        assert.deepEqual(row.custom_schemas, { UaSeed: { One: 'b' } });
        const publishes = run.events.filter((entry) => entry.event);
        assert.equal(publishes.length, 1);
        assert.deepEqual(publishes[0].event.ids, [userId]);
      },
    );
  } finally {
    await restoreAll([
      () => rm(folder, { recursive: true, force: true }),
      async () => {
        // The audit index refuses every delete, so a replica session removes the rows of this suite.
        const superuser = await connect('postgres', 'cc-app');
        try {
          await superuser.query('BEGIN');
          await superuser.query('SET LOCAL session_replication_role=replica');
          await superuser.query(
            'DELETE FROM cc.entity_job_index WHERE job_id=ANY($1::uuid[])',
            [made.jobs],
          );
          await superuser.query('COMMIT');
        } finally {
          await close(superuser);
        }
      },
      () => setEnvelope(envelope),
      () =>
        admin('DELETE FROM cc.job_publications WHERE job_id=ANY($1::uuid[])', [
          made.jobs,
        ]),
      () => clearJobs(admin, 'j.job_id=ANY($1::uuid[])', [made.jobs]),
      () =>
        admin('DELETE FROM cc.users WHERE customer_id=$1 AND user_id=ANY($2)', [
          customer,
          made.users,
        ]),
      () => clearAccessRows(admin, made),
      () =>
        admin(
          'DELETE FROM cc.org_units WHERE customer_id=$1 AND org_unit_id=ANY($2)',
          [customer, made.units],
        ),
      () =>
        admin(
          'DELETE FROM cc.application_grants WHERE principal_id=ANY($1::uuid[])',
          [made.principals],
        ),
      () =>
        admin(
          'DELETE FROM cc.application_principals WHERE id=ANY($1::uuid[])',
          [made.principals],
        ),
      () => setActive(connection.active),
    ]);
  }
  if (failures.length)
    throw new Error(`User account job checks failed: ${failures.join(' | ')}`);
  return results;
}
