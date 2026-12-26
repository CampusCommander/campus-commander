import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clearJobs } from './job-cleanup.mjs';

/**
 * The two import families. `validate` and `change` hold the type and the action of each job, `kinds`
 * holds the kind of each job, and `rights` holds the three permissions of a plan.
 */
export const DEVICE = {
  validate: ['deviceImportValidate', 'sync-changes'],
  change: ['deviceImportApply', 'apply-device-import'],
  kinds: ['device-import', 'device-import-apply'],
  rights: ['devices:read', 'devices:write', 'devices:bulk-actions'],
};
export const USER = {
  validate: ['userImportValidate', 'validate-user-import'],
  change: ['userImportApply', 'apply-user-import'],
  kinds: ['user-import', 'user-import-apply'],
  rights: ['users:read', 'users:write', 'users:bulk-actions'],
};
/** Each family beside the other one. */
export const PAIRS = [
  [DEVICE, USER],
  [USER, DEVICE],
];
export const EVERY_RIGHT = [...DEVICE.rights, ...USER.rights];
const FUNCTIONS = {
  read: 'read_import_job',
  lock: 'lock_import_plan',
  execute: 'execute_import_plan',
  cancel: 'cancel_import_plan',
};

/**
 * Users S5-B4: the rows, the calls, and the shared checks of the two user import suites (migration
 * 092). A trial rolls back. The checks with two sessions read committed rows. The end removes those
 * rows, and it gives the connection state and each display number back.
 */
export async function withImportFixture(
  { migrator, runtime, connect, close, issuer },
  title,
  run,
) {
  const results = [];
  const failures = [];
  const people = [];

  const admin = async (text, values = []) =>
    (await migrator.query(text, values)).rows;
  const adminRow = async (text, values = []) => (await admin(text, values))[0];
  /** Call one `cc` function on one session and answer its result. */
  const call = async (session, name, ...values) => {
    const list = values.map((_, index) => `$${index + 1}`);
    const text = `SELECT cc.${name}(${list}) AS result`;
    return (await session.query(text, values)).rows[0].result;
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
  /** A check on the migrator session that rolls every change back. */
  const checkTrial = (name, body) =>
    check(name, async () => {
      await migrator.query('BEGIN');
      try {
        await body();
      } finally {
        await migrator.query('ROLLBACK');
      }
    });
  /** One refused call. A savepoint keeps the transaction of its session. */
  const refused = async (work, code, message, session = migrator) => {
    await session.query('SAVEPOINT refused');
    const error = await work().then(
      () => assert.fail(`The call is not refused: ${code} ${message ?? ''}`),
      (reason) => reason,
    );
    await session.query('ROLLBACK TO SAVEPOINT refused');
    assert.equal(error.code, code, error.message);
    if (message !== undefined) assert.equal(error.message, message);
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
      await Promise.allSettled(open.map((one) => one.query('ROLLBACK')));
      await Promise.allSettled(open.map(close));
    }
  };
  /**
   * Start a call of the runtime role while `change` is open in another session, and commit both. The
   * answer of the call proves nothing when the call did not wait, so the wait is a part of the test.
   */
  const during = (change, work) =>
    sessions(['cc-migrator', 'cc-app'], async (holder, session) => {
      const pids = [];
      for (const one of [session, holder])
        pids.push(
          (await one.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
        );
      await change(holder);
      const answer = work(session).catch(({ code, message }) => ({
        code,
        message,
      }));
      let waits = false;
      for (let round = 0; round < 250 && !waits; round += 1) {
        ({ waits } = await adminRow(
          'SELECT $2::int=ANY(pg_blocking_pids($1::int)) AS waits',
          pids,
        ));
        if (!waits) await new Promise((done) => setTimeout(done, 20));
      }
      assert.ok(waits, 'The call waits for the open change.');
      await holder.query('COMMIT');
      const given = await answer;
      await session.query('COMMIT');
      return given;
    });

  const { customer_id: customer, active } = await adminRow(
    'SELECT customer_id,active FROM cc.google_connection',
  );
  const setActive = (value) =>
    admin('UPDATE cc.google_connection SET active=$1', [value]);
  // A rolled back job keeps its display number, so the suite gives the numbers back at its end.
  const numbers = await admin(
    `SELECT format('%I.%I',schemaname,sequencename) AS name,last_value AS last FROM pg_sequences
      WHERE schemaname='cc' AND sequencename LIKE 'job\\_number\\_%'`,
  );

  /** Replace the platform grants of one person. The permission version stays. */
  const setGrants = async (id, grants) => {
    await admin('DELETE FROM cc.application_grants WHERE principal_id=$1', [
      id,
    ]);
    await admin(
      `INSERT INTO cc.application_grants(principal_id,action,scope)
         SELECT $1,unnest($2::text[]),'{"kind":"platform"}'`,
      [id, grants],
    );
  };
  /** Each person has a different display name, so a read with the name of another person fails. */
  const person = async (grants) => {
    const id = randomUUID();
    people.push(id);
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,'Name '||$3)`,
      [id, issuer, `import-${id}`],
    );
    await setGrants(id, grants);
    return id;
  };
  /** A person with each platform grant of the catalog, who can create a job of each type. */
  const platformAdmin = async () => {
    const catalog = await admin('SELECT action FROM cc.application_actions');
    return person(catalog.map(({ action }) => action));
  };
  const typeNames = async () => {
    const rows = await admin('SELECT type FROM cc.job_type_kinds ORDER BY 1');
    return rows.map(({ type }) => type);
  };
  const addJob = async (actor, [type, action = null]) => {
    const job = randomUUID();
    const target = [null, null, randomUUID(), null, action];
    const values = [actor, 1, customer, job, type, 'job_execution', ...target];
    const { displayId } = await call(migrator, 'create_job', ...values);
    return { job, displayId, actor };
  };
  /** One queued run of a job. It answers its ID. */
  const addRun = async ({ job }) => {
    const values = [customer, job, 'start', randomUUID(), ['oneStep']];
    const { executionId } = await call(
      migrator,
      'create_job_execution',
      ...values,
    );
    return executionId;
  };
  const setKind = (job, kind) =>
    admin('UPDATE cc.jobs SET kind=$2 WHERE job_id=$1', [job, kind]);
  /** A validation with one ended run. No function sets the age of a run, so the run is a direct row. */
  const addPlan = async (
    family,
    actor,
    age = '0 seconds',
    status = 'completed',
  ) => {
    const plan = {
      ...(await addJob(actor, family.validate)),
      family,
      run: randomUUID(),
    };
    await admin(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,folder_path,
         status,success_count,failure_count,started_at,finished_at,run_subject,scope_revision,
         cancel_requested_at,cancel_requested_by)
       SELECT $1::uuid,$2::uuid,1,'start',$1::text,$2::text||'/'||$1::text,$5::text,1,1,
         clock_timestamp()-$4::interval,clock_timestamp()-$4::interval,p.id,p.scope_revision,
         CASE WHEN $5::text='cancelled' THEN clock_timestamp()-$4::interval END,
         CASE WHEN $5::text='cancelled' THEN p.id END
       FROM cc.application_principals p WHERE p.id=$3`,
      [plan.run, plan.job, actor, age, status],
    );
    return plan;
  };
  /** The stored row of a plan. An open plan has none. */
  const planRow = async ({ job }) =>
    (
      await adminRow(
        'SELECT to_jsonb(p) AS row FROM cc.import_plans p WHERE p.job_id=$1',
        [job],
      )
    )?.row;
  /** Call one plan function. An undefined `type` leaves the argument out, as each device call does. */
  const ask = (step, plan, options = {}) => {
    const { actor, session, type, planId, revision, change } = {
      actor: plan.actor,
      session: migrator,
      type: plan.family?.validate[0],
      planId: plan.run,
      revision: 1,
      ...options,
    };
    const values =
      step === 'read' ? [plan.displayId] : [plan.job, planId, revision];
    if (step === 'lock' || step === 'execute') values.push([]);
    if (step === 'execute') values.push(change);
    if (type !== undefined) values.push(type);
    return call(session, FUNCTIONS[step], actor, 1, customer, ...values);
  };

  /**
   * One step finds the jobs of its own type alone. Each other job answers as an unknown one, also a
   * row whose kind or type alone matches. The type decides before the permissions, so a person with
   * every permission and a person without one get the same answer.
   */
  const findsOwnType = async (step) => {
    const nobody = {
      actor: await person(EVERY_RIGHT),
      family: USER,
      job: randomUUID(),
      run: randomUUID(),
      displayId: 'IMP-000',
    };
    const unknown = await ask(step, nobody, { change: randomUUID() });
    assert.deepEqual(
      unknown,
      step === 'read' ? null : { outcome: 'not-found' },
    );
    for (const [family, other] of PAIRS) {
      const [own, wrong] = [family.validate[0], other.validate[0]];
      const actor = await person(EVERY_RIGHT);
      const plan = await addPlan(family, actor);
      // The change job fits the wrong type, so the type of the plan alone decides.
      const { job: change } = await addJob(actor, other.change);
      const isUnknown = async (types) => {
        for (const grants of [EVERY_RIGHT, []]) {
          await setGrants(actor, grants);
          for (const type of types)
            assert.deepEqual(
              await ask(step, plan, { type, change }),
              unknown,
              `${step} of ${own} as ${type} with ${grants.length} permissions`,
            );
        }
      };
      await isUnknown(family === USER ? [wrong, undefined] : [wrong]);
      await setKind(plan.job, other.kinds[0]);
      await isUnknown([own, wrong]);
      assert.equal(await planRow(plan), undefined);
    }
  };
  /** Each other type name raises before a lock and a read of a job. The two names wait for both. */
  const refusesTypes = async (step, message) => {
    const names = (await typeNames()).filter(
      (name) => !PAIRS.some(([{ validate }]) => validate[0] === name),
    );
    const plan = {
      actor: randomUUID(),
      job: randomUUID(),
      run: randomUUID(),
      displayId: 'IMP-000',
    };
    const change = randomUUID();
    await sessions(['cc-migrator', 'cc-app'], async (holder, session) => {
      const work = (type) => () => ask(step, plan, { change, type, session });
      // The first call of a session reads the columns of the table, so it runs before the lock.
      await work(USER.validate[0])();
      await session.query('ROLLBACK');
      await session.query('BEGIN');
      await session.query("SET LOCAL lock_timeout='300ms'");
      await holder.query('SELECT pg_advisory_xact_lock(7240173008)');
      await holder.query('LOCK TABLE cc.jobs IN ACCESS EXCLUSIVE MODE');
      for (const type of [null, '', 'other', 'userimportvalidate', ...names])
        await refused(work(type), '22023', message, session);
      for (const [{ validate }] of PAIRS)
        await refused(work(validate[0]), '55P03', undefined, session);
    });
  };

  try {
    await setActive(true);
    await run({
      migrator,
      runtime,
      customer,
      admin,
      adminRow,
      call,
      check,
      checkTrial,
      refused,
      sessions,
      during,
      person,
      setGrants,
      platformAdmin,
      typeNames,
      addJob,
      addRun,
      setKind,
      addPlan,
      planRow,
      ask,
      findsOwnType,
      refusesTypes,
    });
  } finally {
    await setActive(active);
    for (const { name, last } of numbers)
      await admin(
        'SELECT setval($1::regclass,COALESCE($2::bigint,1),$2::bigint IS NOT NULL)',
        [name, last],
      );
    await clearJobs(admin, 'j.requested_by=ANY($1::uuid[])', [people]);
    for (const [table, column] of [
      ['application_grants', 'principal_id'],
      ['application_principals', 'id'],
    ])
      await admin(`DELETE FROM cc.${table} WHERE ${column}=ANY($1::uuid[])`, [
        people,
      ]);
  }
  if (failures.length)
    throw new Error(`${title} checks failed: ${failures.join(' | ')}`);
  return results;
}
