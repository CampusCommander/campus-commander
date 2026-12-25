import assert from 'node:assert/strict';
import {
  DEVICE,
  EVERY_RIGHT,
  PAIRS,
  USER,
  withImportFixture,
} from './user-import-fixture.mjs';

/**
 * Users S5-B4: the end, the read, and the cancel of a user validation (migration 092, design sections
 * 4 and 5 of docs/superpowers/specs/2026-12-24-user-export-import-design.md).
 */
export function qualifyUserImportValidationJobs(given) {
  return withImportFixture(given, 'User import validation', async (fixture) => {
    const { customer, adminRow, call, check, checkTrial, refused } = fixture;
    const { migrator, person, addJob, addRun, addPlan, ask } = fixture;
    const finalize = (run, status, success, failure) =>
      call(
        migrator,
        'finalize_job_execution',
        ...[customer, run, status, success, failure, null],
      );
    /** A run whose one step ended, so only the count rules decide its end. */
    const endedStep = async (job) => {
      const run = await addRun(job);
      const step = [customer, run, 'oneStep'];
      await call(migrator, 'start_job_execution_step', ...step, null);
      await call(migrator, 'finish_job_execution_step', ...step, 'succeeded');
      return run;
    };
    /** One good and one rejected row, and a file with rejected rows alone. */
    const ends = [
      ['completed', 1, 1, 'A completed execution holds no failure.'],
      [
        'completed-with-errors',
        0,
        0,
        'A completed-with-errors execution holds both counts.',
      ],
    ];

    await checkTrial(
      'IV end: a validation with rejected rows ends as on Devices, and an equal repeat answers done',
      async () => {
        const actor = await person(EVERY_RIGHT);
        for (const { validate } of [USER, DEVICE])
          for (const [status, success, failure] of ends) {
            const run = await endedStep(await addJob(actor, validate));
            const answer = await finalize(run, status, success, failure);
            assert.equal(answer.outcome, 'done');
            assert.equal(answer.status, status);
            assert.deepEqual(
              await adminRow(
                `SELECT status,success_count AS success,failure_count AS failure
                   FROM cc.job_executions WHERE execution_id=$1`,
                [run],
              ),
              { status, success, failure },
            );
            assert.deepEqual(await finalize(run, status, success, failure), {
              outcome: 'done',
              publication: null,
            });
          }
      },
    );

    await checkTrial(
      'IV end other types: each other type keeps both refusals',
      async () => {
        const actor = await fixture.platformAdmin();
        const others = (await fixture.typeNames()).filter(
          (type) =>
            ![USER, DEVICE].some(({ validate }) => validate[0] === type),
        );
        for (const type of ['userExport', 'userImportApply'])
          assert.ok(others.includes(type), type);
        for (const type of others) {
          const run = await endedStep(await addJob(actor, [type]));
          for (const [status, success, failure, message] of ends)
            await refused(
              () => finalize(run, status, success, failure),
              '22023',
              message,
            );
        }
      },
    );

    await checkTrial(
      'IV read: a job answers its own type alone, and each person with job access sees the plan',
      async () => {
        await fixture.findsOwnType('read');
        for (const [family] of PAIRS) {
          const requester = await person(family.rights);
          const plan = await addPlan(family, requester);
          const answer = await ask('read', plan);
          assert.equal(answer.jobId, plan.job);
          assert.equal(answer.type, family.validate[0]);
          assert.equal(answer.plan.state, 'open');
          const reader = await person(['jobs:read']);
          assert.deepEqual(await ask('read', plan, { actor: reader }), answer);
          const stranger = await person(EVERY_RIGHT);
          assert.equal(await ask('read', plan, { actor: stranger }), null);
        }
      },
    );

    await checkTrial('IV cancel: a job answers its own type alone', () =>
      fixture.findsOwnType('cancel'),
    );

    await check(
      'IV cancel: a job that changes its kind during the wait keeps its plan open',
      async () => {
        const plan = await addPlan(USER, await person(EVERY_RIGHT));
        const answer = await fixture.during(
          (holder) =>
            holder.query('UPDATE cc.jobs SET kind=$2 WHERE job_id=$1', [
              plan.job,
              DEVICE.kinds[0],
            ]),
          (session) => ask('cancel', plan, { session }),
        );
        assert.deepEqual(answer, { outcome: 'not-found' });
        assert.equal(await fixture.planRow(plan), undefined);
      },
    );

    for (const [step, message] of [
      ['read', 'The import read is invalid.'],
      ['cancel', 'The plan cancel request is invalid.'],
    ])
      await check(
        `IV input: the ${step} refuses each other type name before a lock and a read of a job`,
        () => fixture.refusesTypes(step, message),
      );
  });
}
