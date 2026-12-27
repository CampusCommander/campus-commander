import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCsvWriter,
  userEditColumns,
  userEditRowChecksum,
  userEditUserIdCell,
  userImportOutsideAccessText,
  userImportUnitRejectionText,
  USER_IMPORT_REJECTION_TEXTS,
} from '@campus/application-contracts';
import {
  batchResultsPath,
  createJobFileStore,
  jobConfigPath,
  resultsPath,
  uploadPath,
} from '@campus/job-files';
import { JobStepFrame } from '../../worker/src/job-steps.ts';
import { userImportJobTypes } from '../../worker/src/user-import-steps.ts';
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
    const { customer, admin, adminRow, call, check, checkTrial, refused } =
      fixture;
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

    // Users S5-W2b: real frame validation through the runtime role.
    const { runtime } = fixture;
    const made = {
      units: [],
      users: [],
      roles: [],
      collections: [],
      assignments: [],
      actors: [],
      directories: [],
    };
    const unitPath = (name) => `/S5-W2B-${rootSuffix}/${name}`;
    const rootSuffix = randomUUID().slice(0, 8);
    const units = new Map();
    const addUnit = async (path, parent = null, customerId = customer) => {
      const id = `w2b-${randomUUID().slice(0, 12)}`;
      if (customerId === customer) units.set(path, id);
      made.units.push({ customerId, id });
      await admin(
        `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name)
           VALUES($1,$2,$3,$4,'W2B')`,
        [customerId, id, path, parent],
      );
      return id;
    };
    const addScoped = async (actor, actions, paths, tree = true) => {
      made.actors.push(actor);
      const [role, collection] = [randomUUID(), randomUUID()];
      made.roles.push(role);
      made.collections.push(collection);
      await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
        role,
        `W2B ${role}`,
      ]);
      await admin(
        'INSERT INTO cc.access_role_actions(role_id,action) SELECT $1,unnest($2::text[])',
        [role, actions],
      );
      await admin(
        'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
        [collection, customer, `W2B ${collection}`],
      );
      for (const path of paths)
        await admin(
          `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
             VALUES($1,$2,$3,$4)`,
          [collection, units.get(path), tree, path],
        );
      const assignment = randomUUID();
      made.assignments.push(assignment);
      await admin(
        'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
        [assignment, actor, role, collection],
      );
      await admin('SELECT cc.recompute_access_scope(ARRAY[$1::uuid])', [actor]);
      return { role, collection, assignment };
    };
    const addUser = async ({
      userId = `W2B-${randomUUID().slice(0, 8)}`,
      path,
      fullName = 'S5 W2B Person',
      primaryEmail = `s5w2b-${randomUUID().slice(0, 8)}@example.org`,
      suspended = false,
      archived = false,
      isAdmin = false,
      isDelegatedAdmin = false,
      aliases = [],
      customSchemas = {},
      lastSync = '2020-01-01T00:00:00.000Z',
      customerId = customer,
    } = {}) => {
      const user = {
        userId,
        primaryEmail,
        fullName,
        orgUnitPath: path,
        suspended,
        archived,
        isAdmin,
        isDelegatedAdmin,
        aliases,
        customSchemas,
      };
      made.users.push({ customerId, userId });
      await call(
        migrator,
        'upsert_users',
        customerId,
        JSON.stringify([user]),
        lastSync,
      );
      return user;
    };
    const createJob = async (actor) => {
      const { permission_version: version } = await adminRow(
        'SELECT permission_version FROM cc.application_principals WHERE id=$1',
        [actor],
      );
      const jobId = randomUUID();
      await call(
        migrator,
        'create_job',
        actor,
        version,
        customer,
        jobId,
        'userImportValidate',
        'job_execution',
        null,
        null,
        randomUUID(),
        null,
        'sync-changes',
      );
      return jobId;
    };
    const csvFor = async (rows, categories = []) => {
      const writer = createCsvWriter();
      const columns = userEditColumns(categories);
      let text =
        writer.start() + writer.row(columns.map(({ header }) => header));
      for (const row of rows) text += writer.row(await row);
      return text;
    };
    const rowFor = async ({
      userId,
      name = 'S5 W2B Person',
      email = 's5w2b@example.org',
      status = 'ACTIVE',
      newStatus = '',
      path,
      categories = [],
      attributes = {},
    }) => {
      const columns = userEditColumns(categories);
      const values = {
        userId: userEditUserIdCell(userId),
        name,
        primaryEmail: email,
        currentStatus: status,
        newStatus,
        orgUnitPath: path,
        ...attributes,
      };
      const alternate = newStatus === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
      const checksum = await userEditRowChecksum({
        userId: userEditUserIdCell(userId),
        newStatus: alternate,
        orgUnitPath: path,
        attributes: columns
          .filter(({ attribute }) => attribute !== null)
          .map(({ key }) => [key, values[key] ?? '']),
      });
      return columns.map(({ key }) =>
        key === 'checksum' ? checksum : (values[key] ?? ''),
      );
    };
    const frameFor = async (actor, jobId, csv, reader, options = {}) => {
      const directory = await mkdtemp(join(tmpdir(), 'cc-w2b-'));
      made.directories.push(directory);
      const store = await createJobFileStore({ location: directory });
      const bytes = Buffer.from(csv, 'utf8');
      await store.write(uploadPath(jobId), [bytes], 1 << 30);
      await store.writeJson(
        jobConfigPath(jobId),
        {
          type: 'userImportValidate',
          jobId,
          customerId: customer,
          batchSize: options.batchSize ?? 500,
          correlationId: randomUUID(),
          options: {
            mode: 'sync-changes',
            source: {
              type: 'csv',
              path: uploadPath(jobId),
              name: 'upload.csv',
              sizeBytes: bytes.length,
            },
            categories: options.categories ?? [],
          },
          data: { users: [] },
        },
        1_000_000,
      );
      const credential = {
        generation: 1,
        credentialId: 'cred-w2b',
        envelope: { sealed: true },
      };
      const database = {
        async query(text, values) {
          if (text.includes('cc.read_job_step_connection'))
            return { rows: [{ result: { outcome: 'ready', ...credential } }] };
          if (text.includes('cc.job_google_credential'))
            return { rows: [{ result: credential }] };
          const answer = await runtime.query(text, values ?? []);
          await options.afterQuery?.(text, answer);
          return answer;
        },
        async transaction(work) {
          await runtime.query('BEGIN');
          try {
            const value = await work(database);
            await runtime.query('COMMIT');
            return value;
          } catch (error) {
            await runtime.query('ROLLBACK');
            throw error;
          }
        },
      };
      const noop = async () => undefined;
      const definition = userImportJobTypes({
        database,
        cipher: {
          open: () => ({
            customerId: customer,
            credentialId: 'cred-w2b',
            generation: 1,
            envelope: { sealed: true },
          }),
        },
        reader: reader ?? {
          userStates: async () => ({
            values: new Map(),
            missing: [],
            failed: new Map(),
          }),
        },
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
      })[0];
      const frame = new JobStepFrame({
        database,
        store,
        types: new Map([[definition.type, definition]]),
      });
      const identity = {
        customerId: customer,
        jobId,
        correlationId: randomUUID(),
      };
      const signal = new AbortController().signal;
      const begun = await frame.run(
        {
          step: 'begin',
          ...identity,
          kestraExecutionId: `kestra-${randomUUID()}`,
        },
        signal,
      );
      const invoke = async (step, extra = {}) =>
        await frame.run(
          {
            step,
            ...identity,
            executionId: begun.executionId,
            ...(['split', 'finalize', 'begin'].includes(step)
              ? {}
              : { attempt: 0 }),
            ...extra,
          },
          signal,
        );
      await options.afterBegin?.();
      await invoke('readSource', { batch: 0 });
      const split = await invoke('split');
      for (const batch of split.batches)
        for (const step of split.steps) {
          await invoke(step, { batch });
          await options.afterStep?.(step, batch);
        }
      const finalized = await invoke('finalize');
      const results = await store.readJson(
        resultsPath(jobId, begun.executionId),
        100_000_000,
      );
      const validate =
        split.batches.length === 0
          ? { success: [], failure: [] }
          : await store.readJson(
              batchResultsPath(jobId, begun.executionId, 'validateRows', 0),
              100_000_000,
            );
      return {
        executionId: begun.executionId,
        results,
        validate,
        store,
        finalized,
      };
    };

    try {
      await check(
        'S5-W2b hidden users the hidden unknown and removed rows read the same and make no Google call',
        async () => {
          const root = unitPath('Read');
          const a = `${root}/A`;
          const b = `${root}/B`;
          await addUnit(root);
          const rootId = units.get(root);
          await addUnit(a, rootId);
          await addUnit(b, rootId);
          const actor = await person([]);
          await addScoped(
            actor,
            ['users:read', 'users:write', 'users:bulk-actions'],
            [a],
          );
          const visible = await addUser({
            path: a,
            fullName: 'S5 W2B Visible',
          });
          const hidden = await addUser({ path: b, fullName: 'S5 W2B Hidden' });
          const removed = await addUser({
            path: a,
            fullName: 'S5 W2B Removed',
          });
          await admin(
            'UPDATE cc.users SET removed_at=clock_timestamp() WHERE customer_id=$1 AND user_id=$2',
            [customer, removed.userId],
          );
          const unknownId = 'W2B-UNKNOWN';
          const googleCalls = [];
          const reader = {
            async userStates(_credential, ids) {
              googleCalls.push([...ids]);
              const values = new Map();
              const missing = [];
              for (const id of ids) {
                if (id === visible.userId) values.set(id, visible);
                else missing.push(id);
              }
              return { values, missing, failed: new Map() };
            },
          };
          const jobId = await createJob(actor);
          const csv = await csvFor([
            rowFor({
              userId: hidden.userId,
              name: 'File Hidden Marker',
              email: 'file.hidden@example.org',
              path: a,
              newStatus: 'SUSPENDED',
            }),
            rowFor({
              userId: unknownId,
              name: 'File Unknown Marker',
              email: 'file.unknown@example.org',
              path: a,
              newStatus: 'SUSPENDED',
            }),
            rowFor({
              userId: removed.userId,
              name: 'File Removed Marker',
              email: 'file.removed@example.org',
              path: a,
              newStatus: 'SUSPENDED',
            }),
          ]);
          const run = await frameFor(actor, jobId, csv, reader);
          const refused = run.validate.failure.map(
            (item) => Object.values(item)[0],
          );
          assert.equal(refused.length, 3);
          for (const row of refused)
            assert.equal(row.reasons.length, 1, JSON.stringify(row));
          assert.deepEqual(
            refused.map((row) => row.reasons[0].code),
            ['user-unknown', 'user-unknown', 'user-unknown'],
          );
          assert.deepEqual(
            refused.map((row) => row.reasons[0].submittedValue),
            [hidden.userId, unknownId, removed.userId].map(userEditUserIdCell),
          );
          assert.ok(
            refused.every((row) => row.reasons[0].column === 'User ID'),
          );
          assert.ok(
            refused.every(
              (row) =>
                row.reasons[0].text ===
                USER_IMPORT_REJECTION_TEXTS['user-unknown'],
            ),
          );
          assert.deepEqual(
            refused.map((row) => [row.userName, row.primaryEmail]),
            [
              ['File Hidden Marker', 'file.hidden@example.org'],
              ['File Unknown Marker', 'file.unknown@example.org'],
              ['File Removed Marker', 'file.removed@example.org'],
            ],
          );
          const cores = refused.map(
            ({
              row: _row,
              userName: _name,
              primaryEmail: _email,
              reasons,
              ...rest
            }) => ({
              ...rest,
              reasons: reasons.map(
                ({ submittedValue: _value, ...reason }) => reason,
              ),
            }),
          );
          assert.deepEqual(cores[0], cores[1]);
          assert.deepEqual(cores[0], cores[2]);
          const refusedText = JSON.stringify(refused);
          for (const storedName of [hidden.fullName, removed.fullName])
            assert.equal(refusedText.includes(storedName), false, storedName);
          assert.deepEqual(googleCalls.flat(), []);

          // A person with every right reads a removed user the same way and makes no Google call.
          const fullActor = await person(EVERY_RIGHT);
          const fullCalls = [];
          const fullReader = {
            async userStates(_credential, ids) {
              fullCalls.push([...ids]);
              return {
                values: new Map(),
                missing: [...ids],
                failed: new Map(),
              };
            },
          };
          const fullJobId = await createJob(fullActor);
          const fullCsv = await csvFor([
            rowFor({
              userId: removed.userId,
              name: 'File Full Removed',
              email: 'file.full@example.org',
              path: a,
            }),
          ]);
          const fullRun = await frameFor(
            fullActor,
            fullJobId,
            fullCsv,
            fullReader,
          );
          assert.deepEqual(fullCalls.flat(), []);
          assert.equal(fullRun.validate.success.length, 0);
          assert.equal(fullRun.validate.failure.length, 1);
          const fullRefused = Object.values(fullRun.validate.failure[0])[0];
          assert.deepEqual(fullRefused.reasons, [
            {
              code: 'user-unknown',
              column: 'User ID',
              submittedValue: userEditUserIdCell(removed.userId),
              text: USER_IMPORT_REJECTION_TEXTS['user-unknown'],
            },
          ]);
          assert.equal(fullRefused.read, false);
          assert.equal(fullRefused.observedAt, null);
        },
      );

      await check(
        'S5-W2b both ends a good and a rejected row and a rejected-only file end as on Devices',
        async () => {
          const root = unitPath('Ends');
          const a = `${root}/A`;
          await addUnit(root);
          const rootId = units.get(root);
          await addUnit(a, rootId);
          const actor = await person([]);
          await addScoped(
            actor,
            ['users:read', 'users:write', 'users:bulk-actions'],
            [a],
          );
          const stale = await addUser({ path: a, fullName: 'S5 W2B Old' });
          const googleCalls = [];
          const refreshed = { ...stale, fullName: 'S5 W2B Refreshed' };
          const reader = {
            async userStates(_credential, ids) {
              googleCalls.push([...ids]);
              const values = new Map();
              for (const id of ids)
                if (id === stale.userId) values.set(id, refreshed);
              return { values, missing: [], failed: new Map() };
            },
          };
          const mixed = await createJob(actor);
          const csvMixed = await csvFor([
            rowFor({
              userId: stale.userId,
              name: stale.fullName,
              email: stale.primaryEmail,
              path: a,
              newStatus: 'SUSPENDED',
            }),
            rowFor({
              userId: 'W2B-MISSING',
              name: 'Missing Person',
              email: 'missing@example.org',
              path: a,
            }),
          ]);
          const mixedRun = await frameFor(actor, mixed, csvMixed, reader);
          assert.equal(mixedRun.results.outputs.counts.rows, 2);
          assert.equal(mixedRun.results.outputs.counts.proposed, 1);
          assert.equal(mixedRun.results.outputs.counts.rejected, 1);
          assert.deepEqual(googleCalls, [[stale.userId]]);
          const validated = Object.values(mixedRun.validate.success[0])[0];
          assert.equal(validated.userName, 'S5 W2B Refreshed');
          assert.equal(validated.changes[0].type, 'status');
          assert.equal(mixedRun.results.outputs.refresh.staleUsersRead, 1);

          const refusedJob = await createJob(actor);
          const csvRefused = await csvFor([
            rowFor({
              userId: 'W2B-MISSING-2',
              name: 'Missing Two',
              email: 'missing2@example.org',
              path: a,
            }),
          ]);
          const refusedRun = await frameFor(
            actor,
            refusedJob,
            csvRefused,
            reader,
          );
          assert.equal(refusedRun.results.outputs.counts.rows, 1);
          assert.equal(refusedRun.results.outputs.counts.proposed, 0);
          assert.equal(refusedRun.results.outputs.counts.rejected, 1);
          assert.equal(refusedRun.finalized.status, 'completed-with-errors');
        },
      );

      await check(
        'S5-W2b hidden users a user moved out after selectStale and a hidden and missing destination read the same',
        async () => {
          const root = unitPath('Move');
          const a = `${root}/A`;
          const b = `${root}/B`;
          const outside = `${root}/NoSuch`;
          await addUnit(root);
          const rootId = units.get(root);
          await addUnit(a, rootId);
          await addUnit(b, rootId);
          const actor = await person([]);
          await addScoped(
            actor,
            ['users:read', 'users:write', 'users:bulk-actions'],
            [a],
          );
          const moved = await addUser({ path: a, fullName: 'S5 W2B Mover' });
          const hiddenDestination = await addUser({
            path: a,
            fullName: 'S5 W2B Hidden Destination',
            lastSync: new Date().toISOString(),
          });
          const missingDestination = await addUser({
            path: a,
            fullName: 'S5 W2B Missing Destination',
            lastSync: new Date().toISOString(),
          });
          const missingInside = await addUser({
            path: a,
            fullName: 'S5 W2B Missing Inside',
            lastSync: new Date().toISOString(),
          });
          const googleCalls = [];
          const reader = {
            async userStates(_credential, ids) {
              googleCalls.push([...ids]);
              const values = new Map();
              for (const id of ids)
                if (id === moved.userId)
                  values.set(id, { ...moved, orgUnitPath: b });
              return { values, missing: [], failed: new Map() };
            },
          };
          const jobId = await createJob(actor);
          const csv = await csvFor([
            rowFor({
              userId: moved.userId,
              name: moved.fullName,
              email: moved.primaryEmail,
              path: a,
            }),
            rowFor({
              userId: hiddenDestination.userId,
              name: hiddenDestination.fullName,
              email: hiddenDestination.primaryEmail,
              path: b,
            }),
            rowFor({
              userId: missingDestination.userId,
              name: missingDestination.fullName,
              email: missingDestination.primaryEmail,
              path: outside,
            }),
            rowFor({
              userId: missingInside.userId,
              name: missingInside.fullName,
              email: missingInside.primaryEmail,
              path: `${a}/NoSuch`,
            }),
          ]);
          const run = await frameFor(actor, jobId, csv, reader, {
            afterStep: async (step) => {
              if (step === 'selectStale')
                await admin(
                  'UPDATE cc.users SET org_unit_path=$3 WHERE customer_id=$1 AND user_id=$2',
                  [customer, moved.userId, b],
                );
            },
          });
          assert.deepEqual(googleCalls.flat(), [moved.userId]);
          const refused = run.validate.failure.map(
            (item) => Object.values(item)[0],
          );
          assert.equal(refused.length, 4);
          const byUser = new Map(
            run.validate.failure.map((item) => [
              Object.keys(item)[0],
              Object.values(item)[0].reasons[0],
            ]),
          );
          const movedReason = byUser.get(moved.userId);
          assert.equal(movedReason.code, 'user-unknown');
          assert.equal(
            movedReason.text,
            USER_IMPORT_REJECTION_TEXTS['user-unknown'],
          );
          const hiddenReason = byUser.get(hiddenDestination.userId);
          const missingReason = byUser.get(missingDestination.userId);
          assert.equal(hiddenReason.code, 'org-unit-outside');
          assert.equal(missingReason.code, 'org-unit-outside');
          assert.equal(hiddenReason.text, missingReason.text);
          assert.equal(hiddenReason.column, missingReason.column);
          const insideReason = byUser.get(missingInside.userId);
          assert.equal(insideReason.code, 'org-unit-outside');
          assert.equal(insideReason.text, hiddenReason.text);
        },
      );

      await check(
        'S5-W2b outside write a person without User Write and one without User Bulk Actions reads the missing permission',
        async () => {
          const root = unitPath('Write');
          const a = `${root}/A`;
          await addUnit(root);
          const rootId = units.get(root);
          await addUnit(a, rootId);
          for (const [missing, permission] of [
            ['users:write', 'users:write'],
            ['users:bulk-actions', 'users:bulk-actions'],
          ]) {
            const actor = await person([]);
            const { role } = await addScoped(
              actor,
              ['users:read', 'users:write', 'users:bulk-actions'],
              [a],
            );
            const user = await addUser({
              path: a,
              fullName: 'S5 W2B Write Person',
              lastSync: new Date().toISOString(),
            });
            const jobId = await createJob(actor);
            const csv = await csvFor([
              rowFor({
                userId: user.userId,
                name: user.fullName,
                email: user.primaryEmail,
                path: a,
              }),
            ]);
            const run = await frameFor(actor, jobId, csv, undefined, {
              afterBegin: async () => {
                await admin(
                  'DELETE FROM cc.access_role_actions WHERE role_id=$1 AND action=$2',
                  [role, missing],
                );
                await admin(
                  'SELECT cc.recompute_access_scope(ARRAY[$1::uuid])',
                  [actor],
                );
              },
            });
            const refused = Object.values(run.validate.failure[0])[0];
            assert.equal(refused.reasons.length, 1);
            assert.equal(refused.reasons[0].code, 'outside-write-access');
            assert.equal(
              refused.reasons[0].text,
              userImportOutsideAccessText(permission, a),
            );
          }
        },
      );

      await check(
        'S5-W2b hidden users another customer with the same user id and same unit path does not change the answer',
        async () => {
          const root = unitPath('Customer');
          const a = `${root}/A`;
          const otherCustomer = 'C0W2BSHARED';
          const otherRoot = `/S5-W2B-${rootSuffix}-OTHER`;
          const otherUnit = `${otherRoot}/Unit`;
          await addUnit(root);
          const rootId = units.get(root);
          await addUnit(a, rootId);
          const sharedId = `W2B-${randomUUID().slice(0, 8)}`;
          await admin(
            'ALTER TABLE cc.org_units DROP CONSTRAINT org_units_customer_id_fkey',
          );
          await admin(
            'ALTER TABLE cc.users DROP CONSTRAINT users_customer_id_fkey',
          );
          made.restoreCustomerFks = true;
          await addUnit(otherRoot, null, otherCustomer);
          await addUnit(otherUnit, null, otherCustomer);
          await addUser({
            customerId: otherCustomer,
            userId: sharedId,
            path: a,
            fullName: 'S5 W2B Other Customer',
            primaryEmail: 'other.customer@example.org',
            lastSync: '2020-01-01T00:00:00.000Z',
          });
          const own = await addUser({
            userId: sharedId,
            path: a,
            fullName: 'S5 W2B Own Customer',
            lastSync: new Date().toISOString(),
          });
          const actor = await person([]);
          await addScoped(
            actor,
            ['users:read', 'users:write', 'users:bulk-actions'],
            [a],
          );
          const googleCalls = [];
          const reader = {
            async userStates(_credential, ids) {
              googleCalls.push([...ids]);
              return {
                values: new Map(),
                missing: [...ids],
                failed: new Map(),
              };
            },
          };
          const jobId = await createJob(actor);
          const csv = await csvFor([
            rowFor({
              userId: own.userId,
              name: own.fullName,
              email: own.primaryEmail,
              path: a,
            }),
          ]);
          const run = await frameFor(actor, jobId, csv, reader);
          assert.deepEqual(googleCalls.flat(), []);
          assert.equal(run.validate.success.length, 1);
          assert.equal(run.validate.failure.length, 0);

          const removedUnit = `${root}/Gone`;
          await addUnit(removedUnit, rootId);
          await admin(
            'UPDATE cc.org_units SET removed_at=clock_timestamp() WHERE customer_id=$1 AND org_unit_path=$2',
            [customer, removedUnit],
          );
          const full = await person(EVERY_RIGHT);
          const fullUser = await addUser({
            path: a,
            fullName: 'S5 W2B Full Person',
            lastSync: new Date().toISOString(),
          });
          const fullOther = await addUser({
            path: a,
            fullName: 'S5 W2B Full Other Person',
            lastSync: new Date().toISOString(),
          });
          const fullJob = await createJob(full);
          const fullCsv = await csvFor([
            rowFor({
              userId: fullUser.userId,
              name: fullUser.fullName,
              email: fullUser.primaryEmail,
              path: removedUnit,
            }),
            rowFor({
              userId: fullOther.userId,
              name: fullOther.fullName,
              email: fullOther.primaryEmail,
              path: otherUnit,
            }),
          ]);
          const fullRun = await frameFor(full, fullJob, fullCsv, reader);
          assert.equal(fullRun.validate.failure.length, 2);
          const fullRefused = new Map(
            fullRun.validate.failure.map((item) => [
              Object.keys(item)[0],
              Object.values(item)[0],
            ]),
          );
          const removedRefused = fullRefused.get(fullUser.userId);
          assert.equal(removedRefused.reasons.length, 1);
          assert.equal(removedRefused.reasons[0].code, 'org-unit-unknown');
          assert.equal(
            removedRefused.reasons[0].text,
            userImportUnitRejectionText(removedUnit),
          );
          const otherRefused = fullRefused.get(fullOther.userId);
          assert.equal(otherRefused.reasons.length, 1);
          assert.equal(otherRefused.reasons[0].code, 'org-unit-unknown');
          assert.equal(
            otherRefused.reasons[0].text,
            userImportUnitRejectionText(otherUnit),
          );
        },
      );

      await check(
        'S5-W2b protection a user removed after the statement reads user-unknown',
        async () => {
          const root = unitPath('Removed');
          const a = `${root}/A`;
          await addUnit(root);
          const rootId = units.get(root);
          await addUnit(a, rootId);
          const actor = await person(EVERY_RIGHT);
          const user = await addUser({
            path: a,
            fullName: 'S5 W2B Removed Late',
            lastSync: new Date().toISOString(),
          });
          const jobId = await createJob(actor);
          const csv = await csvFor([
            rowFor({
              userId: user.userId,
              name: 'File Removed Late',
              email: 'file.late@example.org',
              path: a,
              newStatus: 'SUSPENDED',
            }),
          ]);
          const run = await frameFor(actor, jobId, csv, undefined, {
            afterQuery: async (text) => {
              if (!text.includes('"writeOutside"')) return;
              await admin(
                'UPDATE cc.users SET removed_at=clock_timestamp() WHERE customer_id=$1 AND user_id=$2',
                [customer, user.userId],
              );
            },
          });
          assert.equal(run.validate.success.length, 0);
          assert.equal(run.validate.failure.length, 1);
          const refused = Object.values(run.validate.failure[0])[0];
          assert.deepEqual(refused.reasons, [
            {
              code: 'user-unknown',
              column: 'User ID',
              submittedValue: userEditUserIdCell(user.userId),
              text: USER_IMPORT_REJECTION_TEXTS['user-unknown'],
            },
          ]);
          assert.equal(refused.userName, 'File Removed Late');
          assert.equal(refused.primaryEmail, 'file.late@example.org');
          assert.equal(refused.read, false);
          assert.equal(refused.observedAt, null);
        },
      );

      await check(
        'S5-W2b protection the connection account fails by email and by alias with a status change and passes with an attribute change',
        async () => {
          const subject = (
            await adminRow(
              `SELECT g.delegated_subject AS subject
                 FROM cc.google_connection c JOIN cc.google_credentials g ON g.id=c.credential_id
                WHERE c.customer_id=$1`,
              [customer],
            )
          )?.subject;
          assert.ok(
            subject,
            'The connection credential has a delegated subject.',
          );
          const root = unitPath('Protect');
          const a = `${root}/A`;
          await addUnit(root);
          const rootId = units.get(root);
          await addUnit(a, rootId);
          const gradeCategory = {
            schemaId: 'sch-w2b',
            schemaName: 'Student_Data',
            displayName: 'Student Data',
            etag: 'etag-w2b',
            fields: [
              {
                fieldId: 'fld-Grade',
                fieldName: 'Grade',
                displayName: 'Grade',
                fieldType: 'INT64',
                multiValued: false,
                indexed: true,
                readAccessType: 'ADMINS_AND_SELF',
                numericIndexingSpec: null,
                holders: 1,
              },
            ],
            holders: 1,
            readAt: null,
          };
          const actor = await person([]);
          await addScoped(
            actor,
            ['users:read', 'users:write', 'users:bulk-actions'],
            [a],
          );
          const fresh = new Date().toISOString();
          const byEmail = await addUser({
            path: a,
            fullName: 'S5 W2B Connection Email',
            primaryEmail: subject,
            customSchemas: { Student_Data: { Grade: 5 } },
            lastSync: fresh,
          });
          const byAlias = await addUser({
            path: a,
            fullName: 'S5 W2B Connection Alias',
            aliases: [subject],
            customSchemas: { Student_Data: { Grade: 5 } },
            lastSync: fresh,
          });
          const attributeOnly = await addUser({
            path: a,
            fullName: 'S5 W2B Connection Attribute',
            aliases: [subject],
            customSchemas: { Student_Data: { Grade: 5 } },
            lastSync: fresh,
          });
          const jobId = await createJob(actor);
          const csv = await csvFor(
            [
              rowFor({
                userId: byEmail.userId,
                name: byEmail.fullName,
                email: byEmail.primaryEmail,
                path: a,
                newStatus: 'SUSPENDED',
                categories: [gradeCategory],
                attributes: { 'Student_Data.Grade': '5' },
              }),
              rowFor({
                userId: byAlias.userId,
                name: byAlias.fullName,
                email: byAlias.primaryEmail,
                path: a,
                newStatus: 'SUSPENDED',
                categories: [gradeCategory],
                attributes: { 'Student_Data.Grade': '5' },
              }),
              rowFor({
                userId: attributeOnly.userId,
                name: attributeOnly.fullName,
                email: attributeOnly.primaryEmail,
                path: a,
                categories: [gradeCategory],
                attributes: { 'Student_Data.Grade': '6' },
              }),
            ],
            [gradeCategory],
          );
          const run = await frameFor(actor, jobId, csv, undefined, {
            categories: [gradeCategory],
          });
          assert.equal(run.validate.failure.length, 2);
          for (const item of run.validate.failure) {
            const row = Object.values(item)[0];
            assert.equal(row.reasons.length, 1);
            assert.equal(row.reasons[0].code, 'account-protected');
            assert.equal(
              row.reasons[0].text,
              USER_IMPORT_REJECTION_TEXTS['account-protected'],
            );
          }
          assert.equal(run.validate.success.length, 1);
          const accepted = Object.values(run.validate.success[0])[0];
          assert.equal(accepted.changes.length, 1);
          assert.equal(accepted.changes[0].type, 'attribute');
          assert.equal(accepted.changes[0].newValue, 6);
        },
      );
    } finally {
      for (const id of made.assignments)
        await admin(
          'DELETE FROM cc.access_scope_paths WHERE assignment_id=$1',
          [id],
        );
      for (const id of made.assignments)
        await admin(
          'DELETE FROM cc.access_assignments WHERE assignment_id=$1',
          [id],
        );
      for (const id of made.collections) {
        await admin(
          'DELETE FROM cc.org_unit_collection_entries WHERE collection_id=$1',
          [id],
        );
        await admin(
          'DELETE FROM cc.org_unit_collections WHERE collection_id=$1',
          [id],
        );
      }
      for (const id of made.roles) {
        await admin('DELETE FROM cc.access_role_actions WHERE role_id=$1', [
          id,
        ]);
        await admin('DELETE FROM cc.access_roles WHERE role_id=$1', [id]);
      }
      for (const { customerId, userId: id } of made.users)
        await admin(
          'DELETE FROM cc.users WHERE customer_id=$1 AND user_id=$2',
          [customerId, id],
        );
      for (const { customerId, id } of made.units)
        await admin(
          'DELETE FROM cc.org_units WHERE customer_id=$1 AND org_unit_id=$2',
          [customerId, id],
        );
      if (made.restoreCustomerFks) {
        await admin(
          'ALTER TABLE cc.users ADD CONSTRAINT users_customer_id_fkey FOREIGN KEY(customer_id) REFERENCES cc.google_connection(customer_id)',
        );
        await admin(
          'ALTER TABLE cc.org_units ADD CONSTRAINT org_units_customer_id_fkey FOREIGN KEY(customer_id) REFERENCES cc.google_connection(customer_id)',
        );
      }
      for (const directory of made.directories)
        await rm(directory, { recursive: true, force: true });
    }
  });
}
