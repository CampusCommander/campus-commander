import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  DEVICE,
  EVERY_RIGHT,
  PAIRS,
  USER,
  withImportFixture,
} from './user-import-fixture.mjs';

const STEPS = ['read', 'lock', 'execute', 'cancel'];
/**
 * Each state of a plan, and the answer of each step in that state: the plan state of the read, and
 * the outcome of the lock, of Execute, and of the cancel. `first` is a step that ran before. A read
 * without a plan answers null.
 */
const STATES = [
  ['open', {}, ['open', 'locked', 'executed', 'cancelled']],
  [
    'cancelled',
    { first: 'cancel' },
    ['cancelled', 'conflict', 'conflict', 'cancelled'],
  ],
  [
    'cancelled',
    { status: 'cancelled' },
    [null, 'conflict', 'conflict', 'conflict'],
  ],
  [
    'needs-review',
    { status: 'needs-review' },
    [null, 'conflict', 'conflict', 'conflict'],
  ],
  [
    'executed',
    { first: 'execute' },
    ['executed', 'executed', 'executed', 'conflict'],
  ],
  [
    '59 minutes old',
    { age: '59 minutes' },
    ['open', 'locked', 'executed', 'cancelled'],
  ],
  ['expired', { age: '61 minutes' }, ['open', 'expired', 'expired', 'expired']],
  [
    'a failed validation',
    { status: 'failed' },
    [null, 'conflict', 'conflict', 'conflict'],
  ],
  [
    'another plan ID',
    { planId: randomUUID() },
    ['open', 'conflict', 'conflict', 'conflict'],
  ],
  [
    'another revision',
    { revision: 2 },
    ['open', 'conflict', 'conflict', 'conflict'],
  ],
  [
    'a changed scope revision',
    { scope: true },
    ['open', 'scope-changed', 'scope-changed', 'cancelled'],
  ],
];
const PLAN_FUNCTIONS = [
  'cancel_import_plan',
  'execute_import_plan',
  'lock_import_plan',
  'read_import_job',
];

/**
 * Users S5-B4: the lock, Execute, the rights, and the cache writes of a user import (migration 092,
 * design sections 4, 5, and 7 of docs/superpowers/specs/2026-12-24-user-export-import-design.md).
 */
export function qualifyUserImportApplyJobs(given) {
  return withImportFixture(given, 'User import apply', async (fixture) => {
    const { migrator, customer, admin, adminRow, call } = fixture;
    const { check, checkTrial, refused, person, setGrants } = fixture;
    const { addJob, addRun, addPlan, planRow, ask } = fixture;

    /** Every answer and every stored plan row of the table, with one word for each ID and time. */
    const answersOf = async (family, type) => {
      const answers = [];
      for (const [state, options, expected] of STATES) {
        const actor = await person(family.rights);
        const { age, status } = options;
        const plan = await addPlan(family, actor, age, status);
        const change = await addJob(actor, family.change);
        const second = await addJob(actor, family.change);
        const words = new Map([
          [actor, 'requester'],
          [`import-${actor}`, 'subject of the requester'],
          [`Name import-${actor}`, 'name of the requester'],
          [plan.job, 'job'],
          [plan.run, 'run'],
          [plan.displayId, 'job number'],
          [change.job, 'change job'],
          [change.displayId, 'change number'],
          [second.job, 'second change job'],
          [family.validate[0], 'type'],
          [family.validate[1], 'action'],
        ]);
        const plain = (key, value) =>
          /^\d{4}-\d\d-\d\dT/.test(value)
            ? 'time'
            : (words.get(value) ?? value);
        if (options.first)
          await ask(options.first, plan, { type, change: change.job });
        if (options.scope)
          await admin(
            'UPDATE cc.application_principals SET scope_revision=scope_revision+1 WHERE id=$1',
            [actor],
          );
        for (const [index, step] of STEPS.entries()) {
          await migrator.query('SAVEPOINT step');
          const values = { ...options, type, change: second.job };
          const answer = await ask(step, plan, values);
          const row = (await planRow(plan)) ?? null;
          await migrator.query('ROLLBACK TO SAVEPOINT step');
          const label = `${type}, ${state}, ${step}`;
          const { plan: shown } = answer;
          const outcome =
            step === 'read' ? shown && shown.state : answer.outcome;
          assert.equal(outcome, expected[index], label);
          if (step === 'read' && shown)
            assert.equal(
              shown.changedByDisplayName,
              options.first ? `Name import-${actor}` : null,
              label,
            );
          answers.push(
            JSON.parse(JSON.stringify({ state, step, answer, row }, plain)),
          );
        }
      }
      return answers;
    };
    await checkTrial(
      'IA plan: a user plan answers each step in each state as a device plan does',
      async () => {
        const users = await answersOf(USER, USER.validate[0]);
        assert.equal(users.length, STATES.length * STEPS.length);
        const executed = users.find(
          ({ state, step }) => state === 'open' && step === 'execute',
        );
        assert.deepEqual(executed.row, {
          job_id: 'job',
          revision: 2,
          state: 'executed',
          changed_by: 'requester',
          changed_at: 'time',
          apply_job_id: 'second change job',
          deleted_at: null,
          deleted_by: null,
        });
        // A device call names the type or leaves it out.
        for (const type of [DEVICE.validate[0], undefined])
          assert.deepEqual(await answersOf(DEVICE, type), users);
      },
    );

    await checkTrial(
      'IA types: the lock and Execute find the jobs of their own type alone',
      async () => {
        for (const step of ['lock', 'execute'])
          await fixture.findsOwnType(step);
      },
    );

    await checkTrial(
      'IA change job: Execute takes a change job of its own entity alone',
      async () => {
        for (const [family, other] of PAIRS) {
          const actor = await person(EVERY_RIGHT);
          const plan = await addPlan(family, actor);
          const execute = ({ job }) => ask('execute', plan, { change: job });
          const change = await addJob(actor, family.change);
          const foreign = await addJob(actor, other.change);
          const refuse = (job) =>
            refused(() => execute(job), '22023', 'The apply job is invalid.');
          await refuse(foreign);
          // A row whose kind or type alone matches is no change job of the plan.
          await fixture.setKind(foreign.job, family.kinds[1]);
          await refuse(foreign);
          await fixture.setKind(change.job, other.kinds[1]);
          await refuse(change);
          assert.equal(await planRow(plan), undefined);
          await fixture.setKind(change.job, family.kinds[1]);
          assert.equal((await execute(change)).outcome, 'executed');
        }
      },
    );

    await checkTrial(
      'IA permissions: the requester alone acts, and needs each permission of the type',
      async () => {
        const steps = ['lock', 'execute', 'cancel'];
        for (const [family, other] of PAIRS) {
          const actor = await person(EVERY_RIGHT);
          const plan = await addPlan(family, actor);
          const { job: change } = await addJob(actor, family.change);
          const answers = async (options, outcome, label) => {
            for (const step of steps)
              assert.deepEqual(
                await ask(step, plan, options),
                { outcome },
                `${family.validate[0]}, ${step}, ${label}`,
              );
          };
          for (const right of family.rights) {
            await setGrants(
              actor,
              EVERY_RIGHT.filter((one) => one !== right),
            );
            await answers({ change }, 'forbidden', `without ${right}`);
          }
          await setGrants(actor, other.rights);
          await answers({ change }, 'forbidden', 'the other three alone');
          const stranger = await person([...EVERY_RIGHT, 'jobs:read']);
          const own = await addJob(stranger, family.change);
          const options = { actor: stranger, change: own.job };
          await answers(options, 'not-found', 'another person');
          assert.equal(await planRow(plan), undefined);
          await setGrants(actor, family.rights);
          for (const [step, outcome] of [
            ['lock', 'locked'],
            ['execute', 'executed'],
            ['cancel', 'cancelled'],
          ]) {
            await migrator.query('SAVEPOINT step');
            const answer = await ask(step, plan, { change });
            assert.equal(answer.outcome, outcome, 'the three alone');
            await migrator.query('ROLLBACK TO SAVEPOINT step');
          }
        }
      },
    );

    await check(
      'IA permissions: a user permission that goes during a wait refuses the call and writes nothing',
      async () => {
        const actor = await person(USER.rights);
        const plan = await addPlan(USER, actor);
        const { job: change } = await addJob(actor, USER.change);
        // The person row locks after the first permission test, and the plan is still open then.
        const waiting = (step, lost) =>
          fixture.during(
            async (holder) => {
              await holder.query(
                'SELECT 1 FROM cc.application_principals WHERE id=$1 FOR UPDATE',
                [actor],
              );
              await holder.query(
                'DELETE FROM cc.application_grants WHERE principal_id=$1 AND action=ANY($2)',
                [actor, lost],
              );
            },
            (session) => ask(step, plan, { change, session }),
          );
        for (const step of ['lock', 'execute', 'cancel'])
          for (const right of USER.rights) {
            const answer = await waiting(step, [right]);
            assert.deepEqual(answer, { outcome: 'forbidden' }, step + right);
            assert.equal(await planRow(plan), undefined, step + right);
            await setGrants(actor, USER.rights);
          }
        // The same wait without a lost permission executes the plan.
        assert.equal((await waiting('execute', [])).outcome, 'executed');
        assert.equal((await planRow(plan)).apply_job_id, change);
      },
    );

    for (const [step, message] of [
      ['lock', 'The plan lock request is invalid.'],
      ['execute', 'The plan write request is invalid.'],
    ])
      await check(
        `IA input: the ${step} refuses each other type name before a lock and a read of a job`,
        () => fixture.refusesTypes(step, message),
      );

    await check(
      'IA rights: each function has one signature, and the runtime role alone executes it',
      async () => {
        const names = [
          ...PLAN_FUNCTIONS,
          'apply_user_account_job_values',
          'apply_user_attribute_job_values',
          'create_user_export_job',
          'finalize_job_execution',
        ].toSorted();
        const rows = await admin(
          `SELECT p.proname AS name,pg_get_function_arguments(p.oid) AS arguments,
             oidvectortypes(p.proargtypes) AS types,p.prosecdef AS definer,p.proconfig AS config,
             ARRAY(SELECT a.grantee::regrole::text FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
               WHERE a.grantee<>p.proowner) AS grantees
           FROM pg_proc p WHERE p.pronamespace='cc'::regnamespace AND p.proname=ANY($1) ORDER BY p.proname`,
          [names],
        );
        assert.deepEqual(
          rows.map(({ name, definer, config, grantees }) => ({
            ...{ name, definer, config, grantees },
          })),
          names.map((name) => ({
            name,
            definer: true,
            config: [
              'search_path=pg_catalog, cc',
              // Migration 093: each export gets a new plan.
              ...(name === 'create_user_export_job'
                ? ['plan_cache_mode=force_custom_plan']
                : []),
            ],
            grantees: ['"cc-app"'],
          })),
        );
        const plans = rows.filter(({ name }) => PLAN_FUNCTIONS.includes(name));
        await fixture.sessions(['postgres'], async (superuser) => {
          const outsider = `"cc-ia-${randomUUID().slice(0, 8)}"`;
          await superuser.query(`CREATE ROLE ${outsider}`);
          await superuser.query(`GRANT USAGE ON SCHEMA cc TO ${outsider}`);
          await superuser.query(`SET LOCAL ROLE ${outsider}`);
          for (const { name, arguments: list, types } of plans) {
            assert.ok(
              list.endsWith("p_type text DEFAULT 'deviceImportValidate'::text"),
              list,
            );
            const nulls = types.split(', ').map((type) => `NULL::${type}`);
            await refused(
              () => superuser.query(`SELECT cc.${name}(${nulls})`),
              '42501',
              `permission denied for function ${name}`,
              superuser,
            );
          }
        });
      },
    );

    /** The two cache writes of one observation of one user. It answers what each one changed. */
    const observe = async (run, user, at, values) => {
      const { grade, suspended, path } = values;
      const write = async (name, entity) =>
        (
          await call(
            migrator,
            name,
            ...[customer, run, 0],
            JSON.stringify([{ userId: user, observedAt: at, ...entity }]),
          )
        ).changed;
      return [
        await write('apply_user_attribute_job_values', {
          observed: { Student_Data: { Grade: grade } },
          covered: ['Student_Data'],
        }),
        await write('apply_user_account_job_values', {
          suspended,
          suspensionReason: suspended ? 'ADMIN' : null,
          orgUnitPath: path,
        }),
      ];
    };
    await checkTrial(
      'IA cache: one run writes the status, the OU, and the attribute of a user once',
      async () => {
        const user = `ia-${randomUUID().slice(0, 8)}`;
        await admin(
          `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,suspended,archived,
             two_step_enrolled,custom_schemas,last_entity_sync)
           VALUES($1,$2,$2||'@example.org','/IA/Old',false,false,false,$3,clock_timestamp())`,
          [
            customer,
            user,
            JSON.stringify({
              Student_Data: { Grade: '8' },
              Kept: { One: 'a' },
            }),
          ],
        );
        const stored = async () =>
          (
            await adminRow(
              'SELECT to_jsonb(u) AS row FROM cc.users u WHERE user_id=$1',
              [user],
            )
          ).row;
        const times = await adminRow(
          `SELECT (now+interval '1 second')::text AS older,(now+interval '2 seconds')::text AS present,
             (now+interval '3 seconds')::text AS newer FROM clock_timestamp() now`,
        );
        const run = await addRun(
          await addJob(await person(USER.rights), USER.change),
        );
        const values = { grade: '9', suspended: true, path: '/IA/New' };
        const other = { grade: '7', suspended: false, path: '/IA/Late' };
        const written = await observe(run, user, times.present, values);
        assert.deepEqual(written, [[user], [user]]);
        const row = await stored();
        assert.deepEqual(row.custom_schemas, {
          Student_Data: { Grade: '9' },
          Kept: { One: 'a' },
        });
        assert.equal(row.suspended, true);
        assert.equal(row.suspension_reason, 'ADMIN');
        assert.equal(row.org_unit_path, '/IA/New');
        for (const [at, repeated] of [
          [times.present, values],
          [times.older, other],
        ]) {
          assert.deepEqual(await observe(run, user, at, repeated), [[], []]);
          assert.deepEqual(await stored(), row);
        }
        await admin(
          'UPDATE cc.users SET removed_at=clock_timestamp() WHERE user_id=$1',
          [user],
        );
        const { removed_at: removed } = await stored();
        await observe(run, user, times.newer, other);
        assert.ok(removed);
        assert.equal((await stored()).removed_at, removed);
      },
    );

    await checkTrial(
      'IA cache types: each cache write takes its own job type and the user import alone',
      async () => {
        const actor = await fixture.platformAdmin();
        for (const type of await fixture.typeNames()) {
          const run = await addRun(await addJob(actor, [type]));
          for (const [name, own] of [
            ['apply_user_attribute_job_values', 'userAttributeUpdate'],
            ['apply_user_account_job_values', 'userAccountAction'],
          ]) {
            const write = () => call(migrator, name, customer, run, 0, '[]');
            if (type === own || type === 'userImportApply')
              assert.deepEqual(await write(), { applied: 0, changed: [] });
            else await refused(write, '22023', 'The execution does not exist.');
          }
        }
      },
    );
  });
}
