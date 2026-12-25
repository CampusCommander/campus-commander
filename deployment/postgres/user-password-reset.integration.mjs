import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';

const MARKER = 'MARKER-089';
const RIGHT = 'users:reset-password';
const ACCESS_LOCK = 'SELECT pg_advisory_xact_lock(7240173008)';
/** The runtime role executes each function except the last one, the helper. */
const FUNCTIONS = [
  'admit_user_password_send(p_actor uuid, p_version integer, p_request uuid, p_live jsonb) jsonb v',
  'begin_user_password_reset(p_actor uuid, p_version integer, p_request uuid, p_user text, p_change_at_next_sign_in boolean, p_correlation uuid) jsonb v',
  'read_user_password_reset(p_actor uuid, p_version integer, p_request uuid) jsonb s',
  'read_user_password_reset_job(p_actor uuid, p_version integer, p_customer text, p_display_id text) jsonb s',
  'settle_lost_password_resets() integer v',
  'settle_user_password_reset(p_request uuid, p_outcome text, p_reason text) jsonb v',
  'close_user_password_reset(p_request uuid, p_outcome text, p_reason text, p_refusal text) jsonb v',
];

/**
 * Users S4-R1: migration 089 (docs/superpowers/specs/2026-12-23-user-account-actions-design.md
 * sections 1, 3.3, 3.5, 4, 5, 6, 10, and 13).
 *
 * A case runs in a transaction that rolls back. The two-session checks commit open resets only, and
 * the suite removes them, so no append-only row stays. No row, argument, or text of this suite holds
 * a password.
 */
export async function qualifyUserPasswordReset({
  runtime,
  migrator,
  connect,
  close,
  issuer,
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
    requests: [],
  };

  const admin = async (text, values = []) =>
    (await migrator.query(text, values)).rows;
  const adminRow = async (text, values = []) => (await admin(text, values))[0];
  /** Call one `cc` function on one session and answer its result. */
  const call = async (session, name, ...values) => {
    const list = values.map((_, index) => `$${index + 1}`);
    const text = `SELECT cc.${name}(${list}) AS result`;
    return (await session.query(text, values)).rows[0].result;
  };
  const insert = (table, row) => {
    const names = Object.keys(row);
    return admin(
      `INSERT INTO cc.${table}(${names}) SELECT ${names.map((name) => `r.${name}`)}
        FROM jsonb_populate_record(NULL::cc.${table},$1::jsonb) r`,
      [JSON.stringify(row)],
    );
  };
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
  /** Run a body on the migrator session and roll every change back. */
  const trial = async (body) => {
    await migrator.query('BEGIN');
    try {
      return await body();
    } finally {
      await migrator.query('ROLLBACK');
    }
  };
  const checkTrial = (name, body) => check(name, () => trial(body));
  /** Run a body inside a trial and undo it alone. */
  const undone = async (body) => {
    await migrator.query('SAVEPOINT undone');
    try {
      return await body();
    } finally {
      await migrator.query('ROLLBACK TO SAVEPOINT undone');
    }
  };
  /** One refused call. A savepoint keeps the transaction of its session. It answers the error. */
  const refused = async (work, code, message, session = migrator) => {
    await session.query('SAVEPOINT refused');
    const error = await work().then(
      () => assert.fail(`The call is not refused: ${code} ${message ?? ''}`),
      (reason) => reason,
    );
    await session.query('ROLLBACK TO SAVEPOINT refused');
    assert.equal(error.code, code, error.message);
    if (message !== undefined) assert.equal(error.message, message);
    return error;
  };
  const gives = async (answer, expected, label) =>
    assert.deepEqual(await answer, expected, label);

  const pids = new Map();
  /** Run a body on new sessions. Each one holds an open transaction, and none outlives the body. */
  const sessions = async (roles, body) => {
    const open = [];
    try {
      for (const role of roles) {
        const session = await connect(role, 'cc-app');
        open.push(session);
        await session.query('BEGIN');
        await session.query("SET LOCAL statement_timeout='20s'");
        const { rows } = await session.query('SELECT pg_backend_pid() AS pid');
        pids.set(session, rows[0].pid);
      }
      return await body(...open);
    } finally {
      await Promise.allSettled(open.map((one) => one.query('ROLLBACK')));
      await Promise.allSettled(open.map(close));
    }
  };
  /** Start a call that the holder must block, and answer the promise of its end. */
  const blocked = async (session, work, holder) => {
    const settled = work(session)
      .catch(({ code, detail, message }) => ({ code, detail, message }))
      .finally(() => session.query('ROLLBACK').catch(() => undefined));
    for (let round = 0; round < 250; round += 1) {
      const { waits } = await adminRow(
        'SELECT $2::int=ANY(pg_blocking_pids($1::int)) AS waits',
        [pids.get(session), pids.get(holder)],
      );
      if (waits) return { settled };
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('The call does not wait for the other session.');
  };
  const lockAccess = (session) => session.query(ACCESS_LOCK);
  /** Run a body on a session while another session holds the access lock. */
  const behindLock = (body) =>
    sessions(['cc-migrator', 'cc-app'], async (holder, session) => {
      await lockAccess(holder);
      await session.query("SET LOCAL lock_timeout='1s'");
      await body(session);
    });

  const connection = await adminRow(
    `SELECT c.customer_id,c.generation,c.active,c.credential_id,g.envelope,g.delegated_subject
      FROM cc.google_connection c JOIN cc.google_credentials g ON g.id=c.credential_id`,
  );
  assert.ok(connection, 'The reset suite needs a Google connection.');
  const {
    customer_id: customer,
    generation,
    credential_id: credential,
    delegated_subject: subject,
  } = connection;
  const envelope = {
    format: 1,
    keyId: 'fixture-key',
    iv: 'a'.repeat(16),
    tag: 'b'.repeat(22),
    ciphertext: 'c'.repeat(24),
  };
  const setConnection = async (active, sealed) => {
    const value = sealed && JSON.stringify(sealed);
    await admin('UPDATE cc.google_credentials SET envelope=$2 WHERE id=$1', [
      credential,
      value,
    ]);
    await admin('UPDATE cc.google_connection SET active=$1', [active]);
  };
  /** Add a credential with an envelope. The connection does not use it. */
  const addCredential = () =>
    adminRow(
      `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
         SELECT gen_random_uuid(),(SELECT max(generation)+1 FROM cc.google_credentials),customer_id,$2,
           client_id,delegated_subject FROM cc.google_credentials WHERE id=$1 RETURNING id,generation`,
      [credential, JSON.stringify(envelope)],
    );
  /** Take the envelope of the current credential away. Another credential keeps one. */
  const unseal = async () => {
    await addCredential();
    await setConnection(true, null);
  };
  const deactivate = () =>
    admin('UPDATE cc.google_connection SET active=false');
  const restore = (verified) =>
    insert('google_restore_gate', {
      singleton: true,
      recovery_id: randomUUID(),
      customer_id: customer,
      credential_id: credential,
      generation,
      restored_at: new Date(),
      verified_at: verified ? new Date() : null,
    });

  const root = `/UR-${randomUUID().slice(0, 8)}`;
  const inside = `${root}/In`;
  const outside = `${root}/Out`;
  const units = {};
  for (const path of [inside, outside]) {
    units[path] = `ur-${randomUUID().slice(0, 12)}`;
    made.units.push(units[path]);
    await admin(
      `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'UR')`,
      [customer, units[path], path],
    );
  }
  const addPrincipal = async (row) => {
    const id = randomUUID();
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled) VALUES($1,$2,$3,'UR',$4)`,
      [id, row.issuer, row.subject ?? `ur-${id}`, row.enabled ?? true],
    );
    return id;
  };
  const setPerson = (person, columns) =>
    admin(`UPDATE cc.application_principals SET ${columns} WHERE id=$1`, [
      person.id,
    ]);
  const recompute = (id) =>
    admin('SELECT cc.recompute_access_scope(ARRAY[$1::uuid])', [id]);
  const grant = (id, action) =>
    admin(
      `INSERT INTO cc.application_grants(principal_id,action,scope) VALUES($1,$2,'{"kind":"platform"}')`,
      [id, action],
    );
  const assign = async (id, role, collection = null) => {
    const assignment = randomUUID();
    await admin(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [assignment, id, role, collection],
    );
    made.assignments.push(assignment);
    return assignment;
  };
  const setRole = async (role, actions) => {
    await admin('DELETE FROM cc.access_role_actions WHERE role_id=$1', [role]);
    await admin(
      'INSERT INTO cc.access_role_actions(role_id,action) SELECT $1,unnest($2::text[])',
      [role, actions],
    );
  };
  /** One person with platform grants, and with one role for each named OU. */
  const person = async (grants, scopes = {}) => {
    const access = { id: await addPrincipal({ issuer }) };
    made.principals.push(access.id);
    for (const action of grants) await grant(access.id, action);
    for (const [path, actions] of Object.entries(scopes)) {
      const [role, collection] = [randomUUID(), randomUUID()];
      made.roles.push(role);
      made.collections.push(collection);
      const name = `UR ${collection}`;
      await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
        role,
        name,
      ]);
      await setRole(role, actions);
      await admin(
        'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
        [collection, customer, name],
      );
      await admin(
        `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
         VALUES($1,$2,false,$3)`,
        [collection, units[path], path],
      );
      const assignment = await assign(access.id, role, collection);
      access[path] = { role, collection, assignment, name };
    }
    await recompute(access.id);
    return access;
  };
  const addUser = async (columns = {}) => {
    const id = `ur-${randomUUID()}`;
    made.users.push(id);
    await insert('users', {
      customer_id: customer,
      user_id: id,
      primary_email: `${id}@example.org`,
      org_unit_path: inside,
      full_name: 'UR Name',
      suspended: false,
      archived: false,
      two_step_enrolled: false,
      is_admin: false,
      is_delegated_admin: false,
      aliases: [],
      last_entity_sync: new Date(),
      ...columns,
    });
    return id;
  };
  const setUser = (user, columns, values = []) =>
    admin(`UPDATE cc.users SET ${columns} WHERE user_id=$1`, [user, ...values]);
  /** A principal whose Google sign-in is the user. */
  const signIn = (user, enabled = true) =>
    addPrincipal({
      issuer: 'https://accounts.google.com',
      subject: user,
      enabled,
    });
  /** An invitation of the user. A pending one waits for an owner, and an open one names its person. */
  const invite = (user, status) =>
    insert('application_invitations', {
      id: randomUUID(),
      created_by: full.id,
      issuer: 'https://accounts.google.com',
      label: 'UR',
      intended_grants: [],
      status,
      ...(status === 'pending'
        ? { candidate_subject: user, candidate_name: 'UR' }
        : {
            expected_subject: user,
            token_hash: randomBytes(32).toString('hex'),
          }),
      expires_at: new Date(Date.now() + 3_600_000),
    });
  /** Remove the User Read rows of a person, over `inside` alone or over every OU. */
  const dropRead = (person, path = '%') =>
    admin(
      `DELETE FROM cc.access_scope_paths WHERE principal_id=$1 AND action='users:read' AND org_unit_path LIKE $2`,
      [person.id, path],
    );

  const live = (values = {}) => ({
    orgUnitPath: inside,
    primaryEmail: 'ur-live@example.org',
    aliases: [],
    nonEditableAliases: [],
    isAdmin: false,
    isDelegatedAdmin: false,
    hasAdminRole: false,
    ...values,
  });
  const says = (outcome, more = {}) => ({ outcome, ...more });
  const reset = (outcome, reason = null, refusal = null) => ({
    outcome,
    reason,
    refusal,
  });
  const lost = (reason, refusal = null) =>
    says('refused', { reset: reset('failed', reason, refusal) });
  const guarded = (refusal) => lost('account-protected', refusal);
  const begin = async (actor, user, options = {}, session = migrator) => {
    const { request = randomUUID(), version = 1, choice = true } = options;
    const { correlation = randomUUID() } = options;
    const answer = await call(
      session,
      'begin_user_password_reset',
      ...[actor.id, version, request, user, choice, correlation],
    );
    if (answer.outcome !== 'started')
      assert.ok(!JSON.stringify(answer).includes(envelope.ciphertext));
    return answer;
  };
  /** Begin a reset that every check admits, and answer its request ID. */
  const start = async (actor, user, options = {}, session = migrator) => {
    const { request = randomUUID() } = options;
    const answer = await begin(actor, user, { ...options, request }, session);
    assert.equal(answer.outcome, 'started');
    return request;
  };
  const admit = (actor, request, values, version = 1, session = migrator) =>
    call(
      session,
      'admit_user_password_send',
      ...[actor.id, version, request, JSON.stringify(live(values))],
    );
  const settle = (request, outcome, reason = null, session = migrator) =>
    call(session, 'settle_user_password_reset', request, outcome, reason);
  const settleLost = (session = migrator) =>
    call(session, 'settle_lost_password_resets');
  const read = (actor, request, version = 1) =>
    call(migrator, 'read_user_password_reset', actor.id, version, request);
  const displayOf = async (request) =>
    (
      await adminRow(
        'SELECT j.display_id AS id FROM cc.jobs j JOIN cc.user_password_resets r USING(job_id) WHERE r.request_id=$1',
        [request],
      )
    ).id;
  const cancel = async (actor, request, session = migrator) => {
    const display = await displayOf(request);
    const values = [actor.id, 1, customer, display, randomUUID()];
    return call(session, 'request_job_execution_cancel', ...values);
  };
  /** Set the last time stamp of an open reset to an age on the database clock. */
  const age = (request, seconds) =>
    admin(
      `UPDATE cc.user_password_resets SET
         created_at=clock_timestamp()-make_interval(hours=>CASE WHEN send_started_at IS NULL THEN 0 ELSE 1 END,secs=>$2),
         send_started_at=CASE WHEN send_started_at IS NOT NULL THEN clock_timestamp()-make_interval(secs=>$2) END
       WHERE request_id=$1`,
      [request, seconds],
    );
  /** The whole state of one reset: its row, its execution, its step, and its index rows. */
  const state = async (request) =>
    (
      await adminRow(
        `SELECT jsonb_build_object('reset',jsonb_build_object('outcome',r.outcome,'reason',r.reason,'refusal',r.refusal),
           'sent',r.send_started_at IS NOT NULL,'settled',r.settled_at IS NOT NULL,
           'execution',jsonb_build_array(e.status,e.failure,e.success_count,e.failure_count,e.unknown_count),
           'steps',(SELECT jsonb_agg(jsonb_build_array(s.step_name,s.status)) FROM cc.job_execution_steps s
             WHERE s.execution_id=e.execution_id),
           'index',(SELECT jsonb_agg(jsonb_build_array(i.entity_type,i.item_key,i.entity_id,i.outcome,i.batch,i.actor_id))
             FROM cc.entity_job_index i WHERE i.job_id=r.job_id)) AS state
         FROM cc.user_password_resets r JOIN cc.job_executions e USING(job_id) WHERE r.request_id=$1`,
        [request],
      )
    ).state;
  const open = (sent) => ({
    reset: reset(null),
    sent,
    settled: false,
    execution: ['running', null, 0, 0, 0],
    steps: [['updateApiData', 'running']],
    index: null,
  });
  const ended = (actor, user, sent, outcome, reason = null, refusal = null) => {
    // The failure count holds the unknown item, so an unknown reset has no failed item.
    const [status, step, item, counts] = {
      done: ['completed', 'succeeded', 'succeeded', [1, 0, 0]],
      failed: ['failed', 'failed', 'failed', [0, 1, 0]],
      unknown: ['needs-review', 'failed', 'unknown', [0, 1, 1]],
    }[outcome];
    return {
      reset: reset(outcome, reason, refusal),
      sent,
      settled: true,
      execution: [status, reason, ...counts],
      steps: [['updateApiData', step]],
      index: [['user', user, user, item, null, actor.id]],
    };
  };
  /** A digest of every row that a reset function can write. */
  const written = async () =>
    (
      await adminRow(
        `WITH j AS (SELECT * FROM cc.jobs WHERE type='userPasswordReset')
         SELECT md5(string_agg(t.row,'' ORDER BY t.row)) AS rows FROM (
           SELECT to_jsonb(r)::text AS row FROM cc.user_password_resets r UNION ALL
           SELECT to_jsonb(j)::text FROM j UNION ALL
           SELECT to_jsonb(e)::text FROM cc.job_executions e JOIN j USING(job_id) UNION ALL
           SELECT to_jsonb(i)::text FROM cc.entity_job_index i JOIN j USING(job_id) UNION ALL
           SELECT to_jsonb(p)::text FROM cc.job_publications p JOIN j USING(job_id)) t`,
      )
    ).rows;
  /** The call gives the answer and writes nothing. */
  const only = async (work, expected, label) => {
    const before = await written();
    await gives(work(), expected, label);
    assert.equal(await written(), before, `${label}: no write`);
  };
  /** One committed open reset for a two-session check. */
  const commit = async (actor, user) => {
    const request = await start(actor, user, {}, runtime);
    made.requests.push(request);
    return request;
  };
  const clearResets = async () => {
    const rows = await admin(
      'DELETE FROM cc.user_password_resets WHERE request_id=ANY($1::uuid[]) RETURNING job_id',
      [made.requests.splice(0)],
    );
    const jobs = [rows.map((row) => row.job_id)];
    await admin(
      'DELETE FROM cc.job_publications WHERE job_id=ANY($1::uuid[])',
      jobs,
    );
    await clearJobs(admin, 'j.job_id=ANY($1::uuid[])', jobs);
  };
  const checkCommitted = (name, body) =>
    check(name, () => body().finally(clearResets));

  /** User Password Reset over `inside`. The other rights over `outside` open no reset there. */
  const writes = ['users:write', 'users:bulk-actions'];
  const resetter = await person([], { [inside]: [RIGHT], [outside]: writes });
  const other = await person([], { [inside]: [RIGHT], [outside]: [RIGHT] });
  const everywhere = await person(['users:read', RIGHT]);
  /** The person of acceptance point 3, with platform grants and with a role. */
  const writer = await person(['users:read', ...writes, 'audit:read']);
  const scopedWriter = await person(['audit:read'], { [inside]: writes });
  const manager = await person(['jobs:read', 'jobs:manage']);
  const auditor = await person(['audit:read']);
  const catalog = await admin('SELECT action FROM cc.application_actions');
  const full = await person(catalog.map(({ action }) => action));
  const superAdmin = await person([]);
  const { role_id: superRole } = await adminRow(
    "SELECT role_id FROM cc.access_roles WHERE builtin='asset-super-admin'",
  );
  await assign(superAdmin.id, superRole);
  const user = await addUser();

  try {
    await setConnection(true, envelope);

    await check(
      'UR types: one row holds each column of the reset type',
      async () => {
        const { row } = await adminRow(
          `SELECT to_jsonb(k)||jsonb_build_object('number_sequence',k.number_sequence::text) AS row
            FROM cc.job_type_kinds k WHERE k.type='userPasswordReset'`,
        );
        assert.deepEqual(row, {
          type: 'userPasswordReset',
          kind: 'user-password-reset',
          entity_type: 'user',
          audit_entity_type: 'user',
          display_prefix: 'UAC',
          number_sequence: 'cc.job_number_uac',
          start_permissions: [RIGHT],
          cancel_permission: 'jobs:manage',
          requires_write_capable: false,
          coverage_action: null,
          coverage_any_actions: null,
          coverage_all_actions: null,
        });
      },
    );

    await checkTrial(
      'UR table: the exact columns, and each wrong row is refused',
      async () => {
        const { columns } = await adminRow(
          `SELECT string_agg(column_name||' '||udt_name||CASE is_nullable WHEN 'NO' THEN '!' ELSE '' END,', '
             ORDER BY ordinal_position) AS columns FROM information_schema.columns
            WHERE table_schema='cc' AND table_name='user_password_resets'`,
        );
        assert.equal(
          columns,
          'request_id uuid!, job_id uuid!, user_id text!, user_name text, primary_email text!, ' +
            'change_at_next_sign_in bool!, created_at timestamptz!, send_started_at timestamptz, ' +
            'settled_at timestamptz, outcome text, reason text, refusal text',
        );
        const request = await start(everywhere, user);
        /** Write one row: "sent", "settled", the outcome, the reason, and the refusal, or a dash. */
        const write = (row) =>
          admin(
            `UPDATE cc.user_password_resets SET send_started_at=CASE WHEN $2='sent' THEN clock_timestamp() END,
               settled_at=CASE WHEN $3='settled' THEN clock_timestamp() END,outcome=NULLIF($4,'-'),
               reason=NULLIF($5,'-'),refusal=NULLIF($6,'-') WHERE request_id=$1`,
            [request, ...row.split(' ')],
          );
        for (const row of [
          '- - - - -',
          'sent - - - -',
          'sent settled done - -',
          '- settled failed quota -',
          'sent settled failed quota -',
          'sent settled unknown quota -',
          '- settled failed account-protected connection-account',
          '- settled failed account-protected google-administrator',
          '- settled failed account-protected campus-commander-account',
        ])
          await undone(() => write(row));
        for (const row of [
          'reset_outcome: sent settled other quota -',
          'reset_reason: sent settled failed other -',
          'reset_refusal: - settled failed account-protected other',
          'reset_settled: sent - failed quota -',
          'reset_settled: sent settled - - -',
          'reset_sent: - settled done - -',
          'reset_sent: - settled unknown quota -',
          'reset_reason_needed: sent settled done quota -',
          'reset_reason_needed: sent settled failed - -',
          'reset_reason_needed: sent settled unknown - -',
          'reset_reason_needed: sent - - quota -',
          'reset_refusal_reason: - settled failed account-protected -',
          'reset_refusal_reason: - settled failed quota connection-account',
          'reset_refusal_unsent: sent settled failed account-protected connection-account',
        ]) {
          const [constraint, values] = row.split(': ');
          const error = await refused(() => write(values), '23514');
          assert.equal(error.constraint, constraint, row);
        }
        // One open row for each user, one row for each job, and a real job.
        const second = await start(everywhere, await addUser());
        const move = (columns) =>
          admin(
            `UPDATE cc.user_password_resets r SET ${columns} FROM cc.user_password_resets f
              WHERE r.request_id=$1 AND f.request_id=$2`,
            [second, request],
          );
        const sameUser = await refused(
          () => move('user_id=f.user_id'),
          '23505',
        );
        assert.equal(sameUser.constraint, 'user_resets_one_open');
        await refused(() => move('job_id=f.job_id'), '23505');
        await refused(() => move('request_id=f.request_id'), '23505');
        await refused(() => move('job_id=gen_random_uuid()'), '23503');
        await write('- settled failed quota -');
        await move('user_id=f.user_id');
      },
    );

    await check(
      'UR grants: the runtime role alone executes the six functions, and nobody reads the table',
      async () => {
        const rows = await admin(
          `SELECT p.proname||'('||pg_get_function_arguments(p.oid)||') '||pg_get_function_result(p.oid)||' '||
             p.provolatile::text AS text,p.proname='close_user_password_reset' AS helper,p.prosecdef,p.proconfig,
             ARRAY(SELECT a.grantee::regrole::text FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
               WHERE a.grantee<>p.proowner) AS grantees
           FROM pg_proc p WHERE p.pronamespace='cc'::regnamespace AND
             (p.proname ~ 'password' OR p.proname='request_job_execution_cancel')`,
        );
        for (const row of rows) {
          assert.equal(row.prosecdef, true, row.text);
          assert.deepEqual(row.proconfig, ['search_path=pg_catalog, cc']);
          const grantees = row.helper ? [] : ['"cc-app"'];
          assert.deepEqual(row.grantees, grantees, row.text);
        }
        const found = rows.map(({ text }) => text);
        assert.deepEqual(
          found.filter((text) => text.includes('password')).sort(),
          FUNCTIONS.toSorted(),
        );
        assert.equal(rows.length, 8, 'the seven functions and the cancel');
        const grantees = `SELECT 1 FROM pg_class c,aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a
          WHERE c.oid='cc.user_password_resets'::regclass AND a.grantee<>c.relowner`;
        assert.deepEqual(await admin(grantees), [], 'no right on the table');

        const calls = FUNCTIONS.map((text) => {
          const [, name, list] = /^(\w+)\((.*)\)/.exec(text);
          const types = list.split(', ').filter(Boolean);
          return `SELECT cc.${name}(${types.map((one) => `NULL::${one.split(' ')[1]}`)})`;
        });
        const closed = [
          calls.at(-1),
          'SELECT 1 FROM cc.user_password_resets',
          'INSERT INTO cc.user_password_resets DEFAULT VALUES',
          'UPDATE cc.user_password_resets SET reason=NULL',
          'DELETE FROM cc.user_password_resets',
        ];
        for (const text of closed)
          await assert.rejects(runtime.query(text), { code: '42501' }, text);
        await sessions(['postgres'], async (superuser) => {
          const outsider = `"cc-ur-${randomUUID().slice(0, 8)}"`;
          await superuser.query(`CREATE ROLE ${outsider}`);
          await superuser.query(`GRANT USAGE ON SCHEMA cc TO ${outsider}`);
          await superuser.query(`SET LOCAL ROLE ${outsider}`);
          for (const text of [...calls, ...closed]) {
            const work = () => superuser.query(text);
            await refused(work, '42501', undefined, superuser);
          }
        });
        // The runtime role runs a whole reset with the six functions.
        await sessions(['cc-app'], async (session) => {
          const request = await start(resetter, user, {}, session);
          const sent = admit(resetter, request, {}, 1, session);
          await gives(sent, says('admitted'));
          await gives(settle(request, 'done', null, session), reset('done'));
          await gives(settleLost(session), 0);
          const { rows: reads } = await session.query(
            `SELECT cc.read_user_password_reset($1,1,$2)->>'outcome' AS mine,
               cc.read_user_password_reset_job($1,1,$3,j.display_id)->>'outcome' AS job
              FROM cc.jobs j WHERE j.requested_by=$1`,
            [resetter.id, request, customer],
          );
          assert.deepEqual(reads, [{ mine: 'done', job: 'done' }]);
        });
      },
    );

    await checkTrial(
      'UR secret: no error and no row holds a marker of a wrong argument',
      async () => {
        const request = await start(everywhere, user);
        const wrong = async (name, ...values) => {
          const work = () => call(migrator, name, ...values);
          const error = await refused(work, '22023');
          for (const part of ['message', 'detail', 'hint', 'where'])
            assert.ok(!(error[part] ?? '').includes(MARKER), `${name} ${part}`);
        };
        const long = MARKER.padEnd(129, 'x');
        await wrong(
          'begin_user_password_reset',
          ...[everywhere.id, 1, randomUUID(), long, true, randomUUID()],
        );
        await gives(begin(everywhere, MARKER), says('not-found'));
        for (const value of [
          MARKER,
          [MARKER],
          { [MARKER]: MARKER },
          live({ [MARKER]: 1 }),
          live({ orgUnitPath: { [MARKER]: 1 } }),
          live({ primaryEmail: [MARKER] }),
          live({ aliases: MARKER }),
          live({ aliases: [MARKER, 1] }),
          live({ nonEditableAliases: [{ [MARKER]: MARKER }] }),
          live({ isAdmin: MARKER }),
          live({ isDelegatedAdmin: MARKER }),
          live({ hasAdminRole: MARKER }),
        ]) {
          const input = [everywhere.id, 1, request, JSON.stringify(value)];
          await wrong('admit_user_password_send', ...input);
        }
        for (const input of [
          [MARKER, null],
          [MARKER, 'quota'],
          ['done', MARKER],
          ['failed', MARKER],
          ['unknown', MARKER],
        ])
          await wrong('settle_user_password_reset', request, ...input);
        // A direct call of the helper reaches the table checks. Their detail prints the row.
        for (const input of [
          [MARKER, null, null],
          [MARKER, 'quota', null],
          ['failed', MARKER, null],
          ['failed', 'account-protected', MARKER],
          ['done', null, MARKER],
        ])
          await wrong('close_user_password_reset', request, ...input);
        for (const [target, display] of [
          [MARKER, 'UAC-001'],
          [customer, MARKER],
        ]) {
          const input = [everywhere.id, 1, target, display];
          const name = 'read_user_password_reset_job';
          await gives(call(migrator, name, ...input), null);
        }
        // The marker in each text of a valid shape.
        const texts = {
          orgUnitPath: MARKER,
          primaryEmail: MARKER,
          aliases: [MARKER],
          nonEditableAliases: [MARKER],
        };
        await gives(admit(everywhere, request, texts), says('admitted'));
        await settle(request, 'unknown', 'network-failure');
        const tables =
          'user_password_resets jobs job_executions job_execution_steps job_publications entity_job_index'
            .split(' ')
            .map((name) => `SELECT to_jsonb(t)::text AS row FROM cc.${name} t`);
        const found = () =>
          adminRow(
            `SELECT count(*)::int AS n FROM (${tables.join(' UNION ALL ')}) t WHERE t.row LIKE '%${MARKER}%'`,
          );
        await gives(found(), { n: 0 });
        const plant = 'UPDATE cc.user_password_resets SET user_name=$1';
        await admin(plant, [MARKER]);
        await gives(found(), { n: 1 }, 'the search reads the rows');
        // Each error text is a constant, and no function writes a notice or a log line.
        for (const { proname, prosrc } of await admin(
          `SELECT proname,prosrc FROM pg_proc WHERE pronamespace='cc'::regnamespace AND proname ~ 'password'`,
        ))
          for (const text of prosrc.match(/RAISE\s[^;]*/g) ?? [])
            assert.match(
              text,
              /^RAISE EXCEPTION '[A-Z][a-z ]+\.' USING ERRCODE='22023'$/,
              proname,
            );
      },
    );

    await check('UR begin: a wrong shape raises before the access lock', () =>
      behindLock(async (session) => {
        const first = [everywhere.id, 1, randomUUID()];
        const valid = [...first, user, true, randomUUID()];
        for (const input of [
          ...valid.map((_, index) => valid.with(index, null)),
          valid.with(3, ''),
          valid.with(3, 'x'.repeat(129)),
        ])
          await refused(
            () => call(session, 'begin_user_password_reset', ...input),
            '22023',
            'The reset request is invalid.',
            session,
          );
      }),
    );

    await checkTrial(
      'UR begin: a person without the permission, disabled, or at another version is forbidden',
      async () => {
        const forbidden = (label, actor, options) =>
          only(() => begin(actor, user, options), says('forbidden'), label);
        await forbidden('User Write, User Bulk Actions, and Audit', writer);
        await forbidden('the same rights with a role', scopedWriter);
        await forbidden('Audit alone', auditor);
        await forbidden('an unknown person', { id: randomUUID() });
        await forbidden('a newer version', everywhere, { version: 2 });
        await setPerson(everywhere, 'permission_version=2');
        await forbidden('an old version', everywhere);
        await start(everywhere, user, { version: 2 });
        await setPerson(resetter, 'enabled=false');
        await forbidden('a disabled person', resetter);
      },
    );

    await checkTrial(
      'UR begin: a started reset writes one job, one execution, and the recorded values',
      async () => {
        const [request, correlation] = [randomUUID(), randomUUID()];
        const credentials = { credentialId: credential, envelope };
        await gives(
          begin(resetter, user, { request, correlation, choice: false }),
          says('started', { customerId: customer, generation, ...credentials }),
        );
        await setUser(user, "full_name='Later',primary_email='l@example.org'");
        const { row } = await adminRow(
          `SELECT jsonb_build_object('user',jsonb_build_array(r.user_id,r.user_name,r.primary_email,r.change_at_next_sign_in),
             'type',jsonb_build_array(j.type,j.kind,j.entity_type),
             'action',jsonb_build_array(j.action,split_part(j.display_id,'-',1)),
             'targets',jsonb_build_array(j.target_count,j.target_org_unit_paths),
             'person',jsonb_build_array(j.requested_by,e.run_subject),
             'request',jsonb_build_array(j.generation,j.correlation_id),
             'runner',jsonb_build_array(j.workflow,e.kestra_execution_id=('api:'||j.job_id),e.trigger),
             'batches',(SELECT s.batch_count FROM cc.job_execution_steps s WHERE s.execution_id=e.execution_id)) AS row
           FROM cc.user_password_resets r JOIN cc.jobs j USING(job_id) JOIN cc.job_executions e USING(job_id)
           WHERE r.request_id=$1`,
          [request],
        );
        assert.deepEqual(row, {
          user: [user, 'UR Name', `${user}@example.org`, false],
          type: ['userPasswordReset', 'user-password-reset', 'user'],
          action: ['reset-password', 'UAC'],
          targets: [1, [inside]],
          person: [resetter.id, resetter.id],
          request: [generation, correlation],
          runner: ['api_request', true, 'start'],
          // An empty batch list writes 0 here. A step without batches has no count.
          batches: null,
        });
        await gives(state(request), open(false));
        await start(resetter, await addUser({ full_name: null }));
      },
    );

    await checkTrial(
      'UR begin: a used request ID answers its reset to the same request alone',
      async () => {
        const request = await start(resetter, user);
        // The other person has a reset too, so the person of this one job decides.
        await start(other, await addUser());
        const again = (label, expected, actor, target, choice = true) => {
          const work = () => begin(actor, target, { request, choice });
          return only(work, expected, label);
        };
        const running = says('existing', { reset: reset('running') });
        await again('the same request', running, resetter, user);
        const conflict = says('request-conflict');
        await again('another person', conflict, other, user);
        await again('another user', conflict, resetter, await addUser());
        await again('another choice', conflict, resetter, user, false);
      },
    );

    await check(
      'UR begin: each part of the connection test refuses',
      async () => {
        const changed = says('connection-changed');
        await trial(async () => {
          await admin('DELETE FROM cc.google_restore_gate');
          for (const [label, prepare] of [
            ['an inactive connection', deactivate],
            ['no envelope', unseal],
            ['an unverified restore', () => restore(false)],
          ])
            await undone(async () => {
              await prepare();
              await only(() => begin(everywhere, user), changed, label);
            });
          await restore(true);
          await start(everywhere, user);
        });
        // Only a superuser can take the connection away under its foreign keys.
        await sessions(['postgres'], async (superuser) => {
          await superuser.query('SET LOCAL session_replication_role=replica');
          await superuser.query('DELETE FROM cc.google_connection');
          await superuser.query('SET LOCAL session_replication_role=origin');
          await gives(begin(everywhere, user, {}, superuser), changed);
        });
      },
    );

    await checkTrial(
      'UR begin: a user outside the scope, a removed user, and an unknown ID give one answer',
      async () => {
        const away = { org_unit_path: outside };
        const running = await addUser(away);
        await start(everywhere, running);
        const removed = await addUser({ removed_at: new Date() });
        // This person reads every user, so only the scope rows of the permission refuse.
        const reader = await person(['users:read'], { [inside]: [RIGHT] });
        for (const [label, target] of [
          ['outside', await addUser(away)],
          ['below', await addUser({ org_unit_path: `${inside}/Below` })],
          ['outside, admin', await addUser({ ...away, is_admin: true })],
          ['outside, with an open reset', running],
          ['removed', removed],
          ['unknown', 'x'.repeat(128)],
        ])
          for (const actor of [resetter, reader])
            await only(() => begin(actor, target), says('not-found'), label);
        const everyOu = () => begin(everywhere, removed);
        await only(everyOu, says('not-found'), 'removed, over every OU');
        await start(reader, user);
      },
    );

    await checkTrial(
      'UR begin: a missing protection row is not found',
      async () => {
        const missing = (label, actor = resetter) =>
          only(() => begin(actor, user), says('not-found'), label);
        await undone(async () => {
          await dropRead(resetter, inside);
          await missing('User Read elsewhere');
          await dropRead(resetter);
          await missing('no User Read');
        });
        await missing('the permission alone', await person([RIGHT]));
        await start(resetter, user);
      },
    );

    await checkTrial(
      'UR begin: each protected account is refused with its reason',
      async () => {
        const upper = subject.toUpperCase();
        const signed = await addUser();
        await signIn(signed);
        for (const [refusal, target] of [
          ['connection-account', await addUser({ primary_email: upper })],
          ['connection-account', await addUser({ aliases: ['a', upper] })],
          ['google-administrator', await addUser({ is_admin: true })],
          ['google-administrator', await addUser({ is_delegated_admin: true })],
          ['campus-commander-account', signed],
        ])
          for (const actor of [resetter, everywhere, superAdmin]) {
            const expected = says('account-protected', { refusal });
            await only(() => begin(actor, target), expected, refusal);
          }
        const former = await addUser();
        await signIn(former, false);
        await start(resetter, former);
        // The refusals keep their order when one user holds each fact.
        await setUser(signed, 'primary_email=$2,is_admin=true', [subject]);
        const first = await begin(everywhere, signed);
        assert.equal(first.refusal, 'connection-account');
        await setUser(signed, "primary_email='a@example.org'");
        const second = await begin(everywhere, signed);
        assert.equal(second.refusal, 'google-administrator');
      },
    );

    await checkTrial(
      'UR begin: one open reset for each user, and a lost one settles first',
      async () => {
        const running = says('reset-running');
        // An ended reset does not stop the next one of the same user.
        for (const [outcome, reason] of [
          ['done', null],
          ['failed', 'quota'],
          ['unknown', 'quota'],
        ]) {
          const earlier = await start(resetter, user);
          await admit(resetter, earlier);
          await settle(earlier, outcome, reason);
        }
        const first = await start(resetter, user);
        await only(() => begin(everywhere, user), running, 'a second reset');
        await start(resetter, await addUser());
        await admin('SELECT pg_sleep(0.3)');
        await age(first, 39);
        await gives(begin(everywhere, user), running, 'begun 39 seconds ago');
        await age(first, 40.2);
        const second = await start(resetter, user);
        const interrupted = (sent, outcome) =>
          ended(resetter, user, sent, outcome, 'interrupted');
        await gives(state(first), interrupted(false, 'failed'));
        // The last time stamp of a sent reset is the time of the send.
        await admit(resetter, second);
        await age(second, 39);
        await gives(begin(everywhere, user), running, 'sent 39 seconds ago');
        await age(second, 40.2);
        await start(everywhere, user);
        await gives(state(second), interrupted(true, 'unknown'));
      },
    );

    await checkTrial('UR begin: the first failing check answers', async () => {
      const request = await start(resetter, user);
      const answers = (label, expected, actor, target, options) =>
        gives(begin(actor, target, options), expected, label);
      await refused(() => begin(writer, ''), '22023');
      const used = { request };
      await answers('2 before 3', says('forbidden'), writer, user, used);
      await undone(async () => {
        await setUser(user, 'is_admin=true');
        const refusal = 'google-administrator';
        const guard = says('account-protected', { refusal });
        await answers('7 before 8', guard, resetter, user);
        await dropRead(resetter, inside);
        await answers('6 before 7', says('not-found'), resetter, user);
      });
      await deactivate();
      const conflict = says('request-conflict');
      await answers('3 before 4', conflict, other, user, used);
      const changed = says('connection-changed');
      await answers('4 before 5', changed, resetter, 'unknown');
    });

    await checkCommitted(
      'UR admit: a wrong live value raises before the access lock',
      async () => {
        const request = await commit(resetter, user);
        const wrong = [null, 'null', '1', '"a"', '[]', '{}'];
        const texts = [undefined, null, 1, ['a']];
        const lists = [undefined, null, 'a', {}, [1], ['a', null]];
        const flags = [undefined, null, 'true', 1];
        // JSON.stringify leaves out a key whose value is undefined.
        for (const [key, values] of Object.entries({
          orgUnitPath: texts,
          primaryEmail: texts,
          aliases: lists,
          nonEditableAliases: lists,
          isAdmin: flags,
          isDelegatedAdmin: flags,
          hasAdminRole: flags,
          id: ['one'],
        }))
          for (const value of values)
            wrong.push(JSON.stringify(live({ [key]: value })));
        const valid = [resetter.id, 1, request, JSON.stringify(live())];
        await behindLock(async (session) => {
          for (const input of [
            ...wrong.map((value) => valid.with(3, value)),
            ...[0, 1, 2].map((index) => valid.with(index, null)),
          ])
            await refused(
              () => call(session, 'admit_user_password_send', ...input),
              '22023',
              'The reset admission is invalid.',
              session,
            );
        });
      },
    );

    await checkTrial(
      'UR admit: one admission, for the person who started the reset',
      async () => {
        const request = await start(resetter, user);
        // Each other person has a reset too, so the person of this one job decides.
        for (const actor of [other, full]) await start(actor, await addUser());
        const answers = (label, expected, actor, version = 1, id = request) =>
          only(() => admit(actor, id, {}, version), expected, label);
        const missing = says('not-found');
        await answers('another person', missing, other);
        await answers('a full administrator', missing, full);
        await answers('an unknown ID', missing, resetter, 1, randomUUID());
        await gives(admit(resetter, request), says('admitted'));
        await gives(state(request), open(true));
        for (const version of [1, 9])
          await answers('again', says('already-admitted'), resetter, version);
        await settle(request, 'done');
        const settled = says('settled', { reset: reset('done') });
        for (const version of [1, 9])
          await answers('after the end', settled, resetter, version);
        await answers('another person, after the end', missing, other);
      },
    );

    /** Start one reset, change something, and expect a refusal that leaves the whole record. */
    const refuses = (label, expected, prepare, values, actor = resetter) =>
      undone(async () => {
        const request = await start(actor, user);
        await prepare?.();
        await gives(admit(actor, request, values), expected, label);
        const { outcome, reason, refusal } = expected.reset;
        const record = ended(actor, user, false, outcome, reason, refusal);
        await gives(state(request), record, label);
      });
    const lostRight = lost('permission-changed');
    const lostConnection = lost('connection-changed');

    await checkTrial('UR admit: a lost right refuses', async () => {
      const newer = () => setPerson(resetter, 'permission_version=2');
      await refuses('an old version', lostRight, newer);
      const disable = () => setPerson(resetter, 'enabled=false');
      await refuses('a disabled person', lostRight, disable);
      // The person of acceptance point 3 after a role change. The version stays.
      await refuses('User Write and Audit', lostRight, async () => {
        await setRole(resetter[inside].role, writes);
        await grant(resetter.id, 'audit:read');
        await recompute(resetter.id);
      });
      const drop = () =>
        admin(
          'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=$2',
          [everywhere.id, RIGHT],
        );
      await refuses('a platform grant', lostRight, drop, {}, everywhere);
      // Every other user right over every OU does not replace the permission.
      const replace = async () => {
        await drop();
        for (const action of writes) await grant(everywhere.id, action);
      };
      await refuses('User Write instead', lostRight, replace, {}, everywhere);
    });

    await checkTrial('UR admit: a changed connection refuses', async () => {
      await admin('DELETE FROM cc.google_restore_gate');
      await refuses('inactive', lostConnection, deactivate);
      await refuses('no envelope', lostConnection, unseal);
      await refuses('a restore', lostConnection, () => restore(false));
      // A replaced credential is active and has an envelope. Its generation differs.
      const replace = async () => {
        const next = await addCredential();
        await admin(
          'UPDATE cc.google_connection SET credential_id=$1,generation=$2',
          [next.id, next.generation],
        );
      };
      await refuses('a new generation', lostConnection, replace);
      const request = await start(resetter, user);
      await restore(true);
      await gives(admit(resetter, request), says('admitted'));
    });

    await checkTrial(
      'UR admit: the live path decides, not the cached one',
      async () => {
        const away = { orgUnitPath: outside };
        await refuses('outside', lostRight, undefined, away);
        const below = { orgUnitPath: `${inside}/Below` };
        await refuses('below', lostRight, undefined, below);
        // A person over every OU needs no scope row.
        const first = await start(everywhere, user);
        await gives(admit(everywhere, first, away), says('admitted'));
        // The cached path is outside now, and the live path is inside.
        const moved = await addUser();
        const second = await start(resetter, moved);
        await setUser(moved, 'org_unit_path=$2', [outside]);
        await gives(admit(resetter, second), says('admitted'));
      },
    );

    await checkTrial('UR admit: a missing protection row refuses', async () => {
      const drop = () => dropRead(resetter, inside);
      await refuses('User Read elsewhere', lostRight, drop);
      await refuses('no User Read', lostRight, () => dropRead(resetter));
    });

    await checkTrial(
      'UR admit: the live values decide, and each protected account is refused',
      async () => {
        const upper = subject.toUpperCase();
        const accounts = ['a@example.org', upper];
        const none = undefined;
        for (const [refusal, values] of [
          ['connection-account', { primaryEmail: subject }],
          ['connection-account', { primaryEmail: upper }],
          ['connection-account', { aliases: accounts }],
          ['connection-account', { nonEditableAliases: accounts }],
          ['google-administrator', { isAdmin: true }],
          ['google-administrator', { isDelegatedAdmin: true }],
          ['google-administrator', { hasAdminRole: true }],
        ])
          await refuses(Object.keys(values)[0], guarded(refusal), none, values);
        const signed = guarded('campus-commander-account');
        for (const actor of [resetter, everywhere, superAdmin])
          await refuses('a sign-in', signed, () => signIn(user), {}, actor);
        const every = { primaryEmail: subject, isAdmin: true };
        const first = guarded('connection-account');
        await refuses('each fact', first, () => signIn(user), every);
        // An old cached value refuses nobody, because the live values replace it.
        const request = await start(resetter, user);
        await setUser(
          user,
          'primary_email=$2,aliases=jsonb_build_array($2::text),is_admin=true,is_delegated_admin=true',
          [subject],
        );
        await gives(admit(resetter, request), says('admitted'));
      },
    );

    await checkTrial('UR admit: the first failing check answers', async () => {
      const disable = () => setPerson(resetter, 'enabled=false');
      const away = { orgUnitPath: outside };
      await refuses('4 before 5', lostRight, async () => {
        await disable();
        await deactivate();
      });
      await refuses('5 before 6', lostConnection, deactivate, away);
      const both = { ...away, isAdmin: true };
      await refuses('6 before 8', lostRight, undefined, both);
      const drop = () => dropRead(resetter, inside);
      await refuses('7 before 8', lostRight, drop, { isAdmin: true });
      const request = await start(resetter, user);
      await admit(resetter, request);
      await disable();
      const again = says('already-admitted');
      await gives(admit(resetter, request), again, '3 before 4');
    });

    await checkTrial(
      'UR full administrator: the exception opens the Campus Commander account alone',
      async () => {
        const signed = await addUser();
        await signIn(signed);
        const request = await start(full, signed);
        await gives(admit(full, request), says('admitted'));
        for (const [refusal, columns, values] of [
          [
            'connection-account',
            { primary_email: subject },
            { primaryEmail: subject },
          ],
          ['google-administrator', { is_admin: true }, { isAdmin: true }],
        ]) {
          const target = await addUser(columns);
          await signIn(target);
          const expected = says('account-protected', { refusal });
          await gives(begin(full, target), expected);
          const prepare = () => signIn(user);
          await refuses(refusal, guarded(refusal), prepare, values, full);
        }
      },
    );

    await checkTrial(
      'UR pending invitation: the begin and the admission refuse its person and the person of an open invitation, except for a full administrator',
      async () => {
        const refusal = 'campus-commander-account';
        for (const status of ['pending', 'issued', 'redeeming']) {
          const invited = await addUser();
          await invite(invited, status);
          for (const actor of [resetter, everywhere, superAdmin]) {
            const expected = says('account-protected', { refusal });
            await only(() => begin(actor, invited), expected, status);
            // The invitation can also start between the begin and the send.
            const starts = () => invite(user, status);
            await refuses(status, guarded(refusal), starts, {}, actor);
          }
          const request = await start(full, invited);
          await gives(admit(full, request), says('admitted'), status);
        }
      },
    );

    await checkTrial(
      'UR refusal: each later answer keeps the refusal of a refused reset',
      async () => {
        const target = await addUser();
        const request = await start(resetter, target);
        const role = { hasAdminRole: true };
        const { reset: stored } = await admit(resetter, request, role);
        assert.equal(stored.refusal, 'google-administrator');
        const repeated = begin(resetter, target, { request });
        await gives(repeated, says('existing', { reset: stored }), 'existing');
        const again = admit(resetter, request);
        await gives(again, says('settled', { reset: stored }), 'settled');
        await gives(settle(request, 'done'), stored, 'a late settlement');
        await gives(read(resetter, request), stored, 'the read function');
      },
    );

    await checkTrial(
      'UR settle: each outcome ends the reset, its execution, and its index row once',
      async () => {
        const cases = [
          [true, 'done', null],
          [true, 'failed', 'permission-denied'],
          [false, 'failed', 'network-failure'],
          [true, 'unknown', 'network-failure'],
        ];
        for (const [sent, outcome, reason] of cases) {
          const target = await addUser();
          const request = await start(resetter, target);
          if (sent) await admit(resetter, request);
          const stored = reset(outcome, reason);
          // A lost right does not hide the result of a sent request.
          await undone(async () => {
            await setPerson(resetter, 'enabled=false');
            await gives(settle(request, outcome, reason), stored);
          });
          await gives(settle(request, outcome, reason), stored);
          const record = ended(resetter, target, sent, outcome, reason);
          await gives(state(request), record);
          const { ordered } = await adminRow(
            `SELECT transaction_timestamp()<created_at AND
               created_at<=COALESCE(send_started_at,created_at) AND
               COALESCE(send_started_at,created_at)<=settled_at AS ordered
              FROM cc.user_password_resets WHERE request_id=$1`,
            [request],
          );
          assert.equal(ordered, true, 'each clock is read after the lock');
          // Every later call answers the stored outcome and writes nothing.
          for (const [, later, why] of cases)
            await only(() => settle(request, later, why), stored, later);
          const settled = says('settled', { reset: stored });
          await only(() => admit(resetter, request), settled, 'a late step 5');
          const repeated = () => begin(resetter, target, { request });
          const existing = says('existing', { reset: stored });
          await only(repeated, existing, 'a repeated request');
          const values = [request, 'done', null, null];
          const direct = () =>
            call(migrator, 'close_user_password_reset', ...values);
          await refused(direct, '22023');
        }
      },
    );

    await checkCommitted('UR settle: a wrong settlement raises', async () => {
      const request = await commit(resetter, user);
      const text = 'The reset settlement is invalid.';
      await behindLock(async (session) => {
        for (const input of [
          [null, 'failed', 'quota'],
          [request, null, 'quota'],
          [request, null, null],
          [request, 'running', 'quota'],
          [request, 'done', 'quota'],
          [request, 'failed', null],
          [request, 'unknown', null],
          [request, 'failed', 'other'],
          [request, 'failed', 'account-protected'],
        ]) {
          const work = () => settle(...input, session);
          await refused(work, '22023', text, session);
        }
      });
      await trial(async () => {
        const before = await written();
        for (const input of [
          [request, 'done', null],
          [request, 'unknown', 'quota'],
          [randomUUID(), 'failed', 'quota'],
        ])
          await refused(() => settle(...input), '22023', text);
        assert.equal(await written(), before);
      });
    });

    await checkTrial(
      'UR lost: 40 seconds end an open reset, as Failed before the send and as Unknown after it',
      async () => {
        const targets = [];
        for (let index = 0; index < 5; index += 1)
          targets.push(await addUser());
        // The request IDs fall while the users and the rows rise, so a lost sort key never passes
        // by chance.
        targets.sort();
        const requests = targets.map(() => randomUUID());
        requests.sort().reverse();
        for (const [index, request] of requests.entries())
          await start(resetter, targets[index], { request });
        const [unsent, sent, young, youngSent] = requests;
        await admit(resetter, sent);
        await admit(resetter, youngSent);
        await admin('SELECT pg_sleep(0.3)');
        await age(young, 39);
        await age(youngSent, 39);
        await gives(settleLost(), 0, 'at 39 seconds');
        await gives(state(young), open(false));
        await gives(state(youngSent), open(true));
        for (const request of [unsent, sent]) await age(request, 40.2);
        for (const request of [young, youngSent]) await age(request, 39);
        await gives(settleLost(), 2);
        const interrupted = (index, isSent, outcome) =>
          ended(resetter, targets[index], isSent, outcome, 'interrupted');
        await gives(state(unsent), interrupted(0, false, 'failed'));
        await gives(state(sent), interrupted(1, true, 'unknown'));
        await gives(state(young), open(false));
        await gives(state(youngSent), open(true));
        // A late step 5 and a late step 7 change nothing.
        for (const [request, outcome] of [
          [unsent, 'failed'],
          [sent, 'unknown'],
        ]) {
          const stored = reset(outcome, 'interrupted');
          const settled = says('settled', { reset: stored });
          await only(() => admit(resetter, request), settled, 'a late step 5');
          await only(() => settle(request, 'done'), stored, 'a late step 7');
        }
        await only(() => settleLost(), 0, 'a second round');
        // The oldest lost reset ends first, and the request ID orders one time.
        const [first, second, oldest] = requests.slice(2).sort();
        for (const [request, days] of [
          [second, 1],
          [first, 1],
          [oldest, 2],
        ])
          await admin(
            `UPDATE cc.user_password_resets SET send_started_at=NULL,
               created_at=transaction_timestamp()-make_interval(days=>$2) WHERE request_id=$1`,
            [request, days],
          );
        await gives(settleLost(), 3);
        const { order } = await adminRow(
          `SELECT array_agg(request_id::text ORDER BY settled_at) AS order FROM cc.user_password_resets
            WHERE request_id=ANY($1::uuid[])`,
          [requests.slice(2)],
        );
        assert.deepEqual(order, [oldest, first, second]);
      },
    );

    await checkTrial(
      'UR read: the person who started the reset reads it, and nobody else',
      async () => {
        const request = await start(resetter, user);
        // Each other person has a reset too, so the person of this one job decides.
        for (const actor of [other, full]) await start(actor, await addUser());
        await gives(read(resetter, request), reset('running'));
        await gives(read(other, request), null, 'another person');
        await gives(read(full, request), null, 'a full administrator');
        await gives(read(resetter, request, 2), null, 'another version');
        await gives(read(resetter, randomUUID()), null, 'an unknown ID');
        const drop = 'DELETE FROM cc.access_scope_paths WHERE principal_id=$1';
        await admin(drop, [resetter.id]);
        await gives(read(resetter, request), reset('running'), 'a lost right');
        await settle(request, 'failed', 'quota');
        await gives(read(resetter, request), reset('failed', 'quota'));
        await setPerson(resetter, 'enabled=false');
        await gives(read(resetter, request), null, 'a disabled person');
      },
    );

    await checkTrial(
      'UR job read: the job visibility rule admits, with the recorded values',
      async () => {
        // A reset of another OU and a Suspend job stand beside the reset that each person reads.
        const away = await addUser({ org_unit_path: outside });
        const hidden = await displayOf(await start(everywhere, away));
        const suspend = await call(
          migrator,
          'create_job',
          ...[writer.id, 1, customer, randomUUID(), 'userAccountAction'],
          ...['job_execution', 1, [inside], randomUUID(), null, 'suspend'],
        );
        const request = await start(everywhere, user);
        const display = await displayOf(request);
        const reader = await person([], { [inside]: ['jobs:read'] });
        const elsewhere = await person([], { [outside]: ['jobs:read'] });
        const readJob = (actor, id = display, version = 1, target = customer) =>
          call(
            migrator,
            'read_user_password_reset_job',
            ...[actor.id, version, target, id],
          );
        const row = (outcome, reason = null) => ({
          userId: user,
          userName: 'UR Name',
          primaryEmail: `${user}@example.org`,
          outcome,
          reason,
        });
        // The recorded path decides, and the recorded name and email stay.
        const later = "full_name='Later',primary_email='l@example.org'";
        await setUser(user, `org_unit_path=$2,${later}`, [outside]);
        for (const actor of [everywhere, reader, manager, auditor, full])
          await gives(readJob(actor), row('running'));
        await gives(readJob(elsewhere), null, 'another OU');
        await gives(readJob(reader, hidden), null, 'a reset of another OU');
        const { userId } = await readJob(everywhere, hidden);
        assert.equal(userId, away, 'each job shows its own reset');
        await gives(readJob(reader, suspend.displayId), null, 'a Suspend job');
        await gives(readJob(other), null, 'no job right');
        await gives(readJob(everywhere, display, 2), null, 'another version');
        await gives(readJob(everywhere, 'UAC-000'), null, 'an unknown job');
        await gives(readJob(everywhere, display, 1, 'C0other'), null);
        await admit(everywhere, request, { hasAdminRole: true });
        await gives(readJob(reader), row('failed', 'account-protected'));
        await admin(
          'UPDATE cc.jobs SET deleted_at=clock_timestamp(),deleted_by=requested_by WHERE display_id=$1',
          [display],
        );
        await gives(readJob(everywhere), null, 'a removed job');
      },
    );

    await checkTrial(
      'UR cancel: no request stops a reset, open or settled',
      async () => {
        const request = await start(resetter, user);
        const answers = async () => {
          const before = await written();
          for (const [actor, detail] of [
            [resetter, 'nothing-to-stop'],
            [manager, 'nothing-to-stop'],
            [auditor, 'cancel-not-permitted'],
            [other, 'job-not-found'],
          ]) {
            const error = await refused(() => cancel(actor, request), 'P0001');
            assert.equal(error.detail, detail);
          }
          assert.equal(await written(), before);
        };
        await answers();
        await admit(resetter, request);
        await answers();
        await settle(request, 'done');
        await answers();
      },
    );

    await checkCommitted(
      'UR sessions: two requests at one time give one job and one running reset',
      async () => {
        const same = { request: randomUUID() };
        made.requests.push(same.request);
        const roles = ['cc-app', 'cc-app', 'cc-app'];
        await sessions(roles, async (first, equal, second) => {
          const { outcome } = await begin(resetter, user, same, first);
          assert.equal(outcome, 'started');
          const repeat = (session) => begin(resetter, user, same, session);
          const repeated = await blocked(equal, repeat, first);
          const another = (session) => begin(everywhere, user, {}, session);
          const running = await blocked(second, another, first);
          await first.query('COMMIT');
          const existing = says('existing', { reset: reset('running') });
          await gives(repeated.settled, existing);
          await gives(running.settled, says('reset-running'));
        });
        const jobs = await admin(
          'SELECT 1 FROM cc.jobs WHERE requested_by=ANY($1::uuid[])',
          [[resetter.id, everywhere.id]],
        );
        assert.equal(jobs.length, 1);
      },
    );

    await checkCommitted(
      'UR sessions: a change of access waits for the admission, and an earlier one refuses it',
      async () => {
        const signed = await addUser();
        const principal = await signIn(signed, false);
        made.principals.push(principal);
        const { collection, assignment, name } = resetter[inside];
        const id = randomUUID();
        const entry = { orgUnitId: units[outside], includeDescendants: false };
        const entries = JSON.stringify([entry]);
        // Each change is the function that the access and connection pages call. A changed role or
        // collection also raises the permission version of the person.
        for (const [change, expected, version, ...values] of [
          ['delete_access_assignment', lostRight, 2, assignment, id],
          [
            'save_org_unit_collection',
            ...[lostRight, 2, collection, 1, name, entries, id],
          ],
          [
            'disconnect_google_credential',
            ...[lostConnection, 1, customer, generation, id, id],
          ],
          [
            'change_platform_access',
            ...[guarded('campus-commander-account'), 1],
            ...[principal, 1, true, '[]', id, '[]', '[]'],
          ],
        ]) {
          const apply = (session) =>
            call(session, change, full.id, 1, ...values);
          const request = await commit(resetter, signed);
          await trial(async () => {
            await apply(migrator);
            const answer = admit(resetter, request, {}, version);
            await gives(answer, expected, change);
          });
          await sessions(['cc-app', 'cc-app'], async (sender, changer) => {
            const answer = admit(resetter, request, {}, 1, sender);
            await gives(answer, says('admitted'));
            const { settled } = await blocked(changer, apply, sender);
            await sender.query('COMMIT');
            assert.equal((await settled).code, undefined, change);
          });
          await clearResets();
        }
        // A change that holds the access lock commits, and the waiting function then sees it.
        const request = await commit(resetter, signed);
        const beginning = (session) => begin(resetter, user, {}, session);
        const admitting = (session) => admit(resetter, request, {}, 1, session);
        for (const [work, expected] of [
          [beginning, says('forbidden')],
          [admitting, lostRight],
        ])
          await sessions(['cc-migrator', 'cc-app'], async (holder, session) => {
            await lockAccess(holder);
            await holder.query(
              'UPDATE cc.application_principals SET enabled=false WHERE id=$1',
              [resetter.id],
            );
            const { settled } = await blocked(session, work, holder);
            await holder.query('COMMIT');
            const enable = () => setPerson(resetter, 'enabled=true');
            await gives(settled, expected).finally(enable);
          });
      },
    );

    await checkCommitted(
      'UR sessions: a cancel and each reset function end without a deadlock, in both orders',
      async () => {
        const request = await commit(resetter, user);
        const makeLost = () => age(request, 41);
        const settling = (session) =>
          settle(request, 'failed', 'quota', session);
        const admitting = (session) => admit(resetter, request, {}, 1, session);
        const beginning = async (session) =>
          (await begin(resetter, user, {}, session)).outcome;
        // The locks that each function takes, in their order.
        const locks = [
          ACCESS_LOCK,
          'SELECT 1 FROM cc.google_connection FOR UPDATE',
          `SELECT 1 FROM cc.jobs WHERE job_id=(SELECT job_id FROM cc.user_password_resets
            WHERE request_id='${request}') FOR UPDATE`,
        ];
        for (const [label, work, expected, prepare] of [
          ['admit', admitting, says('admitted')],
          ['settle', settling, reset('failed', 'quota')],
          ['begin', beginning, 'started', makeLost],
          ['lost', settleLost, 1, makeLost],
        ]) {
          await prepare?.();
          const stop = (session) => cancel(manager, request, session);
          const stopped = async ({ settled }) =>
            assert.equal((await settled).detail, 'nothing-to-stop', label);
          // The cancel holds the job row and waits for its person. The function waits for the job.
          const roles = ['cc-migrator', 'cc-app', 'cc-app'];
          await sessions(roles, async (holder, stopper, session) => {
            await holder.query(
              'SELECT 1 FROM cc.application_principals WHERE id=$1 FOR UPDATE',
              [manager.id],
            );
            const first = await blocked(stopper, stop, holder);
            const { settled } = await blocked(session, work, stopper);
            await holder.query('ROLLBACK');
            await stopped(first);
            await gives(settled, expected, label);
          });
          const holds = ['cc-app', 'cc-app', 'cc-migrator'];
          await sessions(holds, async (session, stopper, probe) => {
            await gives(work(session), expected, label);
            // Of the four row locks, FOR KEY SHARE alone admits this one.
            await probe.query(
              'SELECT 1 FROM cc.google_connection FOR NO KEY UPDATE NOWAIT',
            );
            const second = await blocked(stopper, stop, session);
            await session.query('ROLLBACK');
            await stopped(second);
          });
          // While the function waits for one lock, it holds no later one.
          const probes = ['cc-migrator', 'cc-app', 'cc-migrator'];
          for (const [index, held] of locks.slice(0, -1).entries())
            await sessions(probes, async (holder, session, probe) => {
              await holder.query(held);
              const { settled } = await blocked(session, work, holder);
              for (const later of locks.slice(index + 1))
                await probe.query(`${later} NOWAIT`);
              await probe.query('ROLLBACK');
              await holder.query('ROLLBACK');
              await gives(settled, expected, label);
            });
        }
      },
    );

    await checkCommitted(
      'UR sessions: the settlements wait for the access lock, and no lost reset takes none',
      async () => {
        const request = await commit(resetter, user);
        const settling = (session) =>
          settle(request, 'failed', 'quota', session);
        // The time of the send decides here, because the begin is an hour older.
        await admit(resetter, request, {}, 1, runtime);
        const roles = ['cc-migrator', 'cc-app', 'cc-app'];
        // A direct write ends the reset and opens it again, so no append-only row stays.
        const mark = (over) =>
          admin(
            `UPDATE cc.user_password_resets SET settled_at=CASE WHEN $2 THEN clock_timestamp() END,
               outcome=CASE WHEN $2 THEN 'done' END WHERE request_id=$1`,
            [request, over],
          );
        await sessions(roles, async (holder, timer, sender) => {
          await lockAccess(holder);
          await age(request, 39);
          await gives(settleLost(timer), 0);
          await age(request, 41);
          await mark(true);
          await gives(settleLost(timer), 0, 'an old reset that ended');
          await mark(false);
          const first = await blocked(timer, settleLost, holder);
          const second = await blocked(sender, settling, holder);
          await holder.query('ROLLBACK');
          await gives(first.settled, 1);
          await gives(second.settled, reset('failed', 'quota'));
        });
      },
    );
  } finally {
    await clearResets();
    await setConnection(connection.active, connection.envelope);
    await admin('DELETE FROM cc.users WHERE user_id=ANY($1)', [made.users]);
    await clearAccessRows(admin, made);
    const { units: unitIds, principals } = made;
    await admin('DELETE FROM cc.org_units WHERE org_unit_id=ANY($1)', [
      unitIds,
    ]);
    for (const [table, column] of [
      ['application_grants', 'principal_id'],
      ['application_principals', 'id'],
    ])
      await admin(`DELETE FROM cc.${table} WHERE ${column}=ANY($1::uuid[])`, [
        principals,
      ]);
  }
  if (failures.length)
    throw new Error(`Password reset checks failed: ${failures.join(' | ')}`);
  return results;
}
