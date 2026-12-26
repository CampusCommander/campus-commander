import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ASSET_ACTIONS } from '../../libs/application-contracts/src/lib/access.ts';
import { ROLE_DEFINITIONS } from '../operations/seed-access.mjs';
import { clearAccessRows } from './access-cleanup.mjs';
import { clearJobs } from './job-cleanup.mjs';
import { loadMigrations } from './index.mjs';
import { userExportJobTypes } from '../../worker/src/user-export-steps.ts';

const MIGRATION = '091-user-export-jobs';
const RIGHT = 'users:export';
const RIGHTS = ['users:read', 'users:bulk-actions', RIGHT];
const FUNCTIONS = [
  'create_user_export_job(p_actor uuid, p_version integer, p_customer text, p_job uuid, p_users jsonb, p_correlation uuid, p_installer_concurrency integer) jsonb v',
  'job_file_visible(p_actor uuid, p_version integer, p_job uuid) boolean s',
  'read_user_export_execution(p_actor uuid, p_version integer, p_customer text, p_display_id text, p_number integer) jsonb s',
];
/** Each file type of design section 4 with its public action. */
const USER_EXPORT = ['userExport', 'export-users'];
const USER_VALIDATE = ['userImportValidate', 'validate-user-import'];
const USER_APPLY = ['userImportApply', 'apply-user-import'];
const DEVICE_EXPORT = ['deviceExport', 'export-devices'];

/**
 * Users S5-B2: migration 091 (docs/superpowers/specs/2026-12-24-user-export-import-design.md
 * sections 4, 5, and 10).
 *
 * A case runs in a transaction that rolls back. The checks with a second session read committed
 * rows, and the suite removes those rows and restores the connection at its end.
 */
export async function qualifyUserExportJobs({
  runtime,
  migrator,
  connect,
  close,
  issuer,
}) {
  const results = [];
  const failures = [];
  const made = { principals: [], roles: [], collections: [], assignments: [] };
  const madeJobs = [];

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
  const pidOf = async (session) =>
    (await session.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const lockAccess = (session) =>
    session.query('SELECT pg_advisory_xact_lock(7240173008)');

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

  /**
   * The OUs of the person `picker`. A holds the three permissions, B holds no User Export, C holds
   * no User Bulk Actions, D holds User Read alone, and H holds nothing.
   */
  const root = `/UX-${randomUUID().slice(0, 8)}`;
  const [A, B, C, D, H] = [...'ABCDH'].map((name) => `${root}/${name}`);
  const units = new Map();
  const addUnit = async (path) => {
    units.set(path, `ux-${randomUUID().slice(0, 12)}`);
    await admin(
      `INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,name) VALUES($1,$2,$3,'UX')`,
      [customer, units.get(path), path],
    );
  };
  /** One person with platform grants, and with one role for each `[actions, paths, tree]`. */
  const person = async (grants, ...scopes) => {
    const id = randomUUID();
    made.principals.push(id);
    await admin(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name) VALUES($1,$2,$3,'UX')`,
      [id, issuer, `ux-${id}`],
    );
    await admin(
      `INSERT INTO cc.application_grants(principal_id,action,scope)
         SELECT $1,unnest($2::text[]),'{"kind":"platform"}'`,
      [id, grants],
    );
    for (const [actions, paths, tree = false] of scopes) {
      const [role, collection] = [randomUUID(), randomUUID()];
      made.roles.push(role);
      made.collections.push(collection);
      await admin('INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)', [
        role,
        `UX ${role}`,
      ]);
      await admin(
        'INSERT INTO cc.access_role_actions(role_id,action) SELECT $1,unnest($2::text[])',
        [role, actions],
      );
      await admin(
        'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
        [collection, customer, `UX ${collection}`],
      );
      for (const path of paths)
        await admin(
          `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,last_known_path)
             VALUES($1,$2,$3,$4)`,
          [collection, units.get(path), tree, path],
        );
      await assign(id, role, collection);
    }
    await recompute(id);
    return id;
  };
  const assign = async (id, role, collection = null) => {
    const assignment = randomUUID();
    made.assignments.push(assignment);
    await admin(
      'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
      [assignment, id, role, collection],
    );
  };
  const recompute = (id) =>
    admin('SELECT cc.recompute_access_scope(ARRAY[$1::uuid])', [id]);
  const superAdmin = async () => {
    const id = await person([]);
    const { role_id: role } = await adminRow(
      "SELECT role_id FROM cc.access_roles WHERE builtin='asset-super-admin'",
    );
    await assign(id, role);
    return id;
  };
  /** A person with each platform grant of the catalog, as Platform Admin holds them. */
  const platformAdmin = async () => {
    const catalog = await admin('SELECT action FROM cc.application_actions');
    return person(catalog.map(({ action }) => action));
  };
  /** Take one permission away in the OUs that match. The assignments stay. */
  const drop = (id, action, path = '%') =>
    admin(
      'DELETE FROM cc.access_scope_paths WHERE principal_id=$1 AND action=$2 AND org_unit_path LIKE $3',
      [id, action, path],
    );
  const setPerson = (id, columns) =>
    admin(`UPDATE cc.application_principals SET ${columns} WHERE id=$1`, [id]);

  const tag = randomUUID().slice(0, 8);
  const user = (name) => `ux-${tag}-${name}`;
  const addUser = (name, path, columns = {}) =>
    admin(
      `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,full_name,suspended,archived,
         two_step_enrolled,is_admin,is_delegated_admin,aliases,last_entity_sync,removed_at)
       SELECT customer_id,user_id,primary_email,org_unit_path,full_name,false,false,false,false,false,aliases,
         clock_timestamp(),removed_at FROM jsonb_populate_record(NULL::cc.users,$1)`,
      [
        JSON.stringify({
          customer_id: customer,
          user_id: user(name),
          primary_email: `${user(name)}@example.org`,
          org_unit_path: path,
          full_name: 'UX Name',
          aliases: [],
          ...columns,
        }),
      ],
    );
  const create = (actor, users, options = {}, session = migrator) =>
    call(
      session,
      'create_user_export_job',
      actor,
      options.version ?? 1,
      options.customer ?? customer,
      options.job ?? randomUUID(),
      JSON.stringify(users),
      randomUUID(),
      options.concurrency ?? null,
    );
  /** An answer without the identity and the time of its job. */
  const bare = (answer) => ({
    ...answer,
    receipt: { ...answer.receipt, jobId: '', displayId: '' },
    createdAt: '',
  });
  const receipt = (rows, omittedCount) => ({
    jobId: '',
    displayId: '',
    status: 'accepted',
    rows,
    omittedCount,
  });
  const jobRow = (job) =>
    adminRow(
      `SELECT type,kind,scope_kind,entity_type,action,requested_by,target_count AS count,
         target_org_unit_paths AS paths FROM cc.jobs WHERE job_id=$1`,
      [job],
    );
  /** A job of any file type with a given list of target OUs. */
  const addJob = async (actor, [type, action], paths) => {
    const job = randomUUID();
    const values = [actor, 1, customer, job, type, 'job_execution', null];
    const created = await call(
      migrator,
      'create_job',
      ...[...values, paths, randomUUID(), null, action],
    );
    return { job, displayId: created.displayId };
  };
  const setPaths = (job, paths) =>
    admin('UPDATE cc.jobs SET target_org_unit_paths=$2 WHERE job_id=$1', [
      job,
      paths,
    ]);
  const sees = (actor, job, version = 1) =>
    call(migrator, 'job_file_visible', actor, version, job);

  try {
    await setActive(true);
    for (const path of [A, B, C, D, H]) await addUnit(path);
    const picker = await person(
      [],
      [['users:bulk-actions'], [A, B]],
      [[RIGHT], [A, C]],
      [['users:read'], [D]],
    );
    // Another person holds the three permissions in each OU. No answer for `picker` uses those rows.
    await person([], [RIGHTS, [A, B, C, D, H]]);
    for (const [name, path] of [
      ['a1', A],
      ['a2', A],
      ['b', B],
      ['c', C],
      ['d', D],
      ['h', H],
    ])
      await addUser(name, path);
    await addUser('gone', A, { removed_at: new Date() });

    await checkTrial(
      'UX permission: the catalog rows, and only Platform Admin and Asset Super Admin hold User Export',
      async () => {
        const rows = (table, where) =>
          admin(`SELECT to_jsonb(a) AS row FROM cc.${table} a WHERE ${where}`, [
            RIGHT,
          ]);
        assert.deepEqual(await rows('application_actions', 'action=$1'), [
          { row: { action: RIGHT, scope_kinds: ['platform'] } },
        ]);
        assert.deepEqual(await rows('asset_actions', 'action=$1'), [
          {
            row: {
              action: RIGHT,
              includes: ['users:read'],
              whole_domain: false,
            },
          },
        ]);
        const including = await rows('asset_actions', '$1=ANY(includes)');
        assert.deepEqual(including, [], 'no action includes it');

        const holds = (id) => call(migrator, 'asset_coverage', id, 1, RIGHT);
        assert.equal(await holds(await platformAdmin()), 'all');
        assert.equal(await holds(await superAdmin()), 'all');
        const others = ASSET_ACTIONS.filter((action) => action !== RIGHT);
        for (const actions of [
          ['users:write', 'users:bulk-actions', 'users:reset-password'],
          others,
        ])
          assert.equal(
            await holds(await person(['audit:read'], [actions, [A]])),
            null,
          );
        // The action alone gives itself and User Read.
        const exporter = await person([], [[RIGHT], [A]]);
        assert.deepEqual(
          await admin(
            'SELECT action FROM cc.access_scope_paths WHERE principal_id=$1 ORDER BY action',
            [exporter],
          ),
          [{ action: RIGHT }, { action: 'users:read' }],
        );
        for (const { name, permissions } of ROLE_DEFINITIONS)
          assert.ok(!permissions.includes(RIGHT), name);
        const { sql } = (await loadMigrations()).find(
          ({ id }) => id === MIGRATION,
        );
        assert.doesNotMatch(
          sql,
          /INSERT INTO cc\.(application_grants|access_role_actions|access_roles|access_assignments)/,
        );
      },
    );

    await checkTrial(
      'UX types: each row holds each column of design section 4, and no type takes a schedule',
      async () => {
        const shared = {
          entity_type: 'user',
          cancel_permission: 'jobs:manage',
          coverage_any_actions: null,
          requires_write_capable: false,
        };
        const imports = {
          ...shared,
          start_permissions: [
            'users:read',
            'users:write',
            'users:bulk-actions',
          ],
          coverage_action: null,
          coverage_all_actions: null,
        };
        const rows = await admin(
          `SELECT to_jsonb(k)||jsonb_build_object('number_sequence',k.number_sequence::text) AS row
             FROM cc.job_type_kinds k WHERE k.type IN ('userExport','userImportValidate','userImportApply')
             ORDER BY k.type`,
        );
        assert.deepEqual(
          rows.map(({ row }) => row),
          [
            {
              ...shared,
              type: 'userExport',
              kind: 'user-export',
              display_prefix: 'EXP',
              number_sequence: 'cc.job_number_exp',
              start_permissions: [RIGHT],
              coverage_action: RIGHT,
              coverage_all_actions: RIGHTS,
              audit_entity_type: null,
            },
            {
              ...imports,
              type: 'userImportApply',
              kind: 'user-import-apply',
              display_prefix: 'CHG',
              number_sequence: 'cc.job_number_chg',
              audit_entity_type: 'user',
            },
            {
              ...imports,
              type: 'userImportValidate',
              kind: 'user-import',
              display_prefix: 'IMP',
              number_sequence: 'cc.job_number_imp',
              audit_entity_type: null,
            },
          ],
        );
        const actor = await platformAdmin();
        for (const [type, prefix, scope] of [
          [USER_EXPORT, 'EXP-', 'rows'],
          [USER_VALIDATE, 'IMP-', 'rows'],
          [USER_APPLY, 'CHG-', 'all-devices'],
        ]) {
          const { job, displayId } = await addJob(actor, type, null);
          assert.ok(displayId.startsWith(prefix), displayId);
          assert.equal((await jobRow(job)).scope_kind, scope);
          const schedule = [actor, 1, customer, displayId, randomUUID()];
          const error = await refused(
            () =>
              call(
                migrator,
                'create_job_schedule',
                ...[...schedule, 'daily', null, null, null, null, null],
                ...['06:00', 'America/New_York', '2099-01-04', null],
              ),
            '22023',
            'The job type cannot be scheduled.',
          );
          assert.equal(
            error.detail,
            `job-type-unschedulable|${type.join('|')}`,
          );
          // The kind and the rows scope stay together.
          const other = scope === 'rows' ? 'all-devices' : 'rows';
          const wrong = await refused(
            () =>
              admin('UPDATE cc.jobs SET scope_kind=$2 WHERE job_id=$1', [
                job,
                other,
              ]),
            '23514',
          );
          assert.equal(wrong.constraint, 'jobs_rows_scope');
        }
      },
    );

    await checkTrial(
      'UX migration: the text finds the one rows scope check, and none or two stop the migration',
      async () => {
        const { sql } = (await loadMigrations()).find(
          ({ id }) => id === MIGRATION,
        );
        const [block] = sql.match(/DO \$\$[\s\S]*?\n\$\$;/);
        const old = (name) =>
          admin(
            `ALTER TABLE cc.jobs ADD CONSTRAINT ${name}
               CHECK((kind IN ('device-export','device-import'))=(scope_kind='rows')) NOT VALID`,
          );
        const message =
          'The migration needs exactly one rows scope check of 017.';
        await admin('ALTER TABLE cc.jobs DROP CONSTRAINT jobs_rows_scope');
        await refused(() => admin(block), 'P0001', message);
        await old('ux_one');
        await admin(block);
        const left = await admin(
          "SELECT conname FROM pg_constraint WHERE conname='ux_one'",
        );
        assert.deepEqual(left, []);
        await old('ux_one');
        await old('ux_two');
        await refused(() => admin(block), 'P0001', message);
      },
    );

    await checkTrial(
      'UX create: the job holds the users inside the three permissions, in grid order',
      async () => {
        const job = randomUUID();
        const names = ['c', 'a2', 'h', 'b', 'nobody', 'a1', 'gone', 'd'];
        const answer = await create(picker, names.map(user), { job });
        const stored = await adminRow(
          'SELECT display_id,batch_size FROM cc.jobs WHERE job_id=$1',
          [job],
        );
        assert.equal(answer.receipt.jobId, job);
        assert.equal(answer.receipt.displayId, stored.display_id);
        assert.match(answer.createdAt, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
        assert.ok(answer.batchConcurrency >= 1);
        // The count holds b, c, and d. The hidden, the unknown, and the removed user stay out.
        assert.deepEqual(bare(answer), {
          outcome: 'created',
          receipt: receipt(2, 3),
          users: [user('a2'), user('a1')],
          recorded: {
            [user('a1')]: { orgUnitPath: A },
            [user('a2')]: { orgUnitPath: A },
          },
          batchSize: stored.batch_size,
          createdAt: '',
          batchConcurrency: answer.batchConcurrency,
        });
        assert.deepEqual(await jobRow(job), {
          type: 'userExport',
          kind: 'user-export',
          scope_kind: 'rows',
          entity_type: 'user',
          action: 'export-users',
          requested_by: picker,
          count: 2,
          paths: [A],
        });
        // Each OU of a kept user stands in the job once.
        const everywhere = await person(RIGHTS);
        const second = randomUUID();
        const wide = await create(
          everywhere,
          ['b', 'a2', 'h', 'a1'].map(user),
          { job: second },
        );
        assert.deepEqual(wide.users, ['b', 'a2', 'h', 'a1'].map(user));
        assert.deepEqual(wide.receipt.omittedCount, 0);
        assert.deepEqual((await jobRow(second)).paths.toSorted(), [A, B, H]);
      },
    );

    for (const [right, omitted] of [
      ['users:read', 3],
      ['users:bulk-actions', 5],
      [RIGHT, 5],
    ])
      await checkTrial(
        `UX scope: a user in an OU without ${right} alone stays out`,
        async () => {
          await drop(picker, right, A);
          const job = randomUUID();
          const names = ['a1', 'a2', 'b', 'c', 'd'];
          const answer = await create(picker, names.map(user), { job });
          assert.deepEqual(answer.users, []);
          assert.deepEqual(answer.recorded, {});
          assert.deepEqual(bare(answer).receipt, receipt(0, omitted));
          const { count, paths } = await jobRow(job);
          assert.deepEqual({ count, paths }, { count: 0, paths: null });
        },
      );

    await checkTrial(
      'UX hidden: a hidden, an unknown, and a removed user change no answer and no row',
      async () => {
        const stored = async (job) =>
          (
            await adminRow(
              `SELECT string_agg(t.row,' ') AS text FROM (
                 SELECT to_jsonb(j)::text AS row FROM cc.jobs j WHERE j.job_id=$1 UNION ALL
                 SELECT to_jsonb(p)::text FROM cc.job_publications p WHERE p.job_id=$1) t`,
              [job],
            )
          ).text;
        const selection = [user('a1'), user('b')];
        const plain = { job: randomUUID() };
        const expected = bare(await create(picker, selection, plain));
        assert.deepEqual(expected.receipt, receipt(1, 1));
        for (const name of ['h', 'nobody', 'gone']) {
          for (const users of [
            [user(name), ...selection],
            [...selection, user(name)],
          ]) {
            const job = randomUUID();
            const answer = await create(picker, users, { job });
            assert.deepEqual(bare(answer), expected, name);
            assert.deepEqual(await jobRow(job), await jobRow(plain.job), name);
            assert.ok(!(await stored(job)).includes(user(name)), name);
          }
          const alone = await create(picker, [user(name)]);
          assert.deepEqual(alone.users, [], name);
          assert.deepEqual(alone.recorded, {}, name);
          assert.deepEqual(bare(alone).receipt, receipt(0, 0), name);
        }
      },
    );

    await check(
      'UX input: another list raises 22023 before a lock and a write, with a fixed text',
      () =>
        sessions(['cc-migrator', 'cc-app'], async (holder, session) => {
          await lockAccess(holder);
          await holder.query('SELECT 1 FROM cc.google_connection FOR UPDATE');
          await session.query("SET LOCAL lock_timeout='500ms'");
          const refuses = (work, code, message) =>
            refused(work, code, message, session);
          for (const users of [
            undefined,
            null,
            {},
            'text',
            1,
            Array.from({ length: 50_001 }, (_, index) => `ux-${index}`),
          ])
            await refuses(
              () => create(picker, users, {}, session),
              '22023',
              'The user export request is invalid.',
            );
          for (const users of [
            [''],
            ['x'.repeat(129)],
            [null],
            [1],
            [['x']],
            [{ id: 'x' }],
            [user('a1'), user('b'), user('a1')],
            [user('nobody'), user('nobody')],
          ])
            await refuses(
              () => create(picker, users, {}, session),
              '22023',
              'The user export targets are invalid.',
            );
          const values = [picker, 1, customer, randomUUID(), '[]'];
          values.push(randomUUID(), null);
          for (const [index, value] of [
            [0, null],
            [1, null],
            [2, null],
            [3, null],
            [5, null],
            [6, 0],
            [6, 65],
          ])
            await refuses(
              () =>
                call(
                  session,
                  'create_user_export_job',
                  ...values.with(index, value),
                ),
              '22023',
              'The user export request is invalid.',
            );
          // A valid list waits for the lock.
          const longest = [user('a1'), 'x'.repeat(128)];
          for (const users of [[], longest])
            await refuses(() => create(picker, users, {}, session), '55P03');
        }),
    );

    await checkTrial(
      'UX one scope: each permission uses its own coverage',
      async () => {
        for (const right of RIGHTS) {
          const others = RIGHTS.filter((one) => one !== right);
          const actor = await person(others, [[right], [A]]);
          const answer = await create(actor, [user('a1'), user('b')]);
          assert.deepEqual(answer.users, [user('a1')], right);
          // A user outside User Read is hidden, so the count does not hold that user.
          const omitted = right === 'users:read' ? 0 : 1;
          assert.deepEqual(bare(answer).receipt, receipt(1, omitted), right);
        }
      },
    );

    /** 50,000 more users in the OU A. It answers their IDs in grid order. */
    const addMany = async (session) => {
      await session.query(
        `INSERT INTO cc.users SELECT (jsonb_populate_record(u,jsonb_build_object('user_id','ux-many-'||n,
           'primary_email','ux-many-'||n||'@example.org'))).*
         FROM cc.users u,generate_series(1,50000) n WHERE u.user_id=$1`,
        [user('a1')],
      );
      return Array.from(
        { length: 50_000 },
        (_, index) => `ux-many-${50_000 - index}`,
      );
    };
    await check(
      'UX no statistics: 50,000 users pass inside the statement limit of the API on a table without statistics',
      () =>
        sessions(['postgres'], async (session) => {
          await session.query('SET LOCAL statement_timeout=0');
          // ANALYZE takes this lock too, so no autovacuum writes statistics before the rollback.
          await session.query(
            'LOCK TABLE cc.users IN SHARE UPDATE EXCLUSIVE MODE',
          );
          const users = await addMany(session);
          await session.query(
            "DELETE FROM pg_statistic WHERE starelid='cc.users'::regclass",
          );
          await session.query(
            "UPDATE pg_class SET reltuples=-1,relpages=0 WHERE oid='cc.users'::regclass",
          );
          const { rows } = await session.query(
            `SELECT reltuples,(SELECT count(*)::int FROM pg_stats
               WHERE schemaname='cc' AND tablename='users') AS stats
             FROM pg_class WHERE oid='cc.users'::regclass`,
          );
          assert.deepEqual(rows, [{ reltuples: -1, stats: 0 }]);
          // The limit of api/src/app/database/database.service.ts.
          await session.query("SET LOCAL statement_timeout='5s'");
          const answer = await create(picker, users, {}, session);
          assert.ok(
            isDeepStrictEqual(answer.users, users),
            'The job holds each user in grid order.',
          );
          assert.deepEqual(bare(answer).receipt, receipt(50_000, 0));
        }),
    );

    // `picker` holds each permission through a role. For such a person, PostgreSQL keeps the plan of the
    // sixth export in the session.
    const everyone = ['a1', 'a2', 'b', 'c', 'd', 'h', 'gone'];
    for (const [state, names, prepare] of [
      [
        'after 8 exports of the session at 7 users',
        everyone,
        async (session) => {
          for (let round = 0; round < 8; round += 1)
            await create(picker, everyone.map(user), {}, session);
        },
      ],
      [
        'after an ANALYZE at one user',
        ['a1'],
        (session) => session.query('ANALYZE cc.users'),
      ],
    ])
      await check(
        `UX growth: 50,000 users pass inside the statement limit of the API ${state}`,
        () =>
          sessions(['postgres'], async (session) => {
            await session.query('SET LOCAL statement_timeout=0');
            const { rows } = await session.query(
              'SELECT to_jsonb(u) AS row FROM cc.users u WHERE user_id=ANY($1)',
              [names.map(user)],
            );
            assert.equal(rows.length, names.length);
            // A plan reads the size of the file, and the rolled back users of another check stay in it.
            // TRUNCATE gives an empty file, and its lock keeps autovacuum out until the rollback.
            await session.query('TRUNCATE cc.users');
            await session.query(
              "DELETE FROM pg_statistic WHERE starelid='cc.users'::regclass",
            );
            await session.query(
              'INSERT INTO cc.users SELECT * FROM jsonb_populate_recordset(NULL::cc.users,$1)',
              [JSON.stringify(rows.map(({ row }) => row))],
            );
            await prepare(session);
            const users = await addMany(session);
            await session.query("SET LOCAL statement_timeout='5s'");
            const answer = await create(picker, users, {}, session);
            assert.ok(
              isDeepStrictEqual(answer.users, users),
              'The job holds each user in grid order.',
            );
            assert.deepEqual(bare(answer).receipt, receipt(50_000, 0));
          }),
      );

    await checkTrial(
      'UX limit: 50,000 users pass in grid order, and one more user fails',
      async () => {
        const users = await addMany(migrator);
        // This session planned the function on a table of a few users. A new plan reads the new size.
        await admin('SET LOCAL plan_cache_mode=force_custom_plan');
        const job = randomUUID();
        const answer = await create(picker, users, { job });
        // A failing `deepEqual` builds a diff of both lists, and this size takes some 80 GB for it.
        assert.ok(
          isDeepStrictEqual(answer.users, users),
          'The job holds each user in grid order.',
        );
        assert.deepEqual(bare(answer).receipt, receipt(50_000, 0));
        assert.equal(Object.keys(answer.recorded).length, 50_000);
        assert.equal((await jobRow(job)).count, 50_000);
        await refused(
          () => create(picker, [...users, user('a1')]),
          '22023',
          'The user export request is invalid.',
        );
      },
    );

    await checkTrial(
      'UX refusals: another connection, an old version, a disabled person, and each missing permission',
      async () => {
        const users = [user('a1')];
        const forbidden = { outcome: 'forbidden' };
        assert.deepEqual(await create(picker, users, { customer: 'C0other' }), {
          outcome: 'connection-changed',
        });
        for (const version of [0, 2])
          assert.deepEqual(await create(picker, users, { version }), forbidden);
        assert.deepEqual(await create(randomUUID(), users), forbidden);
        for (const missing of RIGHTS) {
          const held = RIGHTS.filter((right) => right !== missing);
          const actor = await person(held);
          assert.deepEqual(await create(actor, users), forbidden, missing);
        }
        await setPerson(picker, 'enabled=false');
        assert.deepEqual(await create(picker, users), forbidden);
        await setPerson(picker, 'enabled=true');
        await setActive(false);
        const error = await refused(() => create(picker, users), 'P0001');
        assert.equal(error.detail, 'connection-changed');
        const { count } = await adminRow(
          'SELECT count(*)::int AS count FROM cc.jobs WHERE requested_by=ANY($1)',
          [made.principals],
        );
        assert.equal(count, 0, 'a refused create writes no job');
      },
    );

    await check(
      'UX sessions: the create waits for an open access change and then uses the new access',
      async () => {
        const selection = [user('a1'), user('b')];
        try {
          for (const [change, expected] of [
            // A new hierarchy moves the scope rows. User Export goes from A to B.
            [
              [
                `UPDATE cc.access_scope_paths SET org_unit_path=$2
                   WHERE principal_id=$1 AND action='users:export' AND org_unit_path=$3`,
                [picker, B, A],
              ],
              { users: [user('b')], omitted: 1 },
            ],
            // An access save raises the permission version.
            [
              [
                'UPDATE cc.application_principals SET permission_version=2 WHERE id=$1',
                [picker],
              ],
              { outcome: 'forbidden' },
            ],
          ])
            await sessions(
              ['cc-migrator', 'cc-app', 'cc-migrator'],
              async (holder, session, probe) => {
                const pids = [await pidOf(session), await pidOf(holder)];
                await lockAccess(holder);
                await holder.query(...change);
                const answer = create(picker, selection, {}, session).catch(
                  ({ code, message }) => ({ code, message }),
                );
                let waits = false;
                for (let round = 0; round < 250 && !waits; round += 1) {
                  ({ waits } = await adminRow(
                    'SELECT $2::int=ANY(pg_blocking_pids($1::int)) AS waits',
                    pids,
                  ));
                  if (!waits) await new Promise((done) => setTimeout(done, 20));
                }
                assert.ok(waits, 'The create waits for the access change.');
                // The access lock comes first, so the waiting call holds no row lock.
                await probe.query(
                  'SELECT 1 FROM cc.google_connection FOR UPDATE NOWAIT',
                );
                await probe.query('ROLLBACK');
                await holder.query('COMMIT');
                const { outcome, users, receipt: given } = await answer;
                assert.deepEqual(
                  outcome === 'created'
                    ? { users, omitted: given.omittedCount }
                    : { outcome },
                  expected,
                );
              },
            );
        } finally {
          await setPerson(picker, 'permission_version=1');
          await recompute(picker);
        }
      },
    );

    for (const [entity, type, name, other] of [
      ['users', USER_EXPORT, 'read_user_export_execution', 'devices:read'],
      ['devices', DEVICE_EXPORT, 'read_export_execution', 'users:read'],
    ])
      await checkTrial(
        `UX file rule: job access and the read action for each target OU give the file of a ${type[0]} job`,
        async () => {
          const read = `${entity}:read`;
          const both = [A, B];
          const jobRead = [['jobs:read'], both];
          const requester = await person(
            [],
            [[`${entity}:bulk-actions`, `${entity}:export`], both],
          );
          const { job, displayId } = await addJob(requester, type, both);
          const gives = async (actor, expected, label, version = 1) => {
            assert.equal(await sees(actor, job, version), expected, label);
            const file = [actor, version, customer, displayId, null];
            assert.deepEqual(
              await call(migrator, name, ...file),
              expected
                ? { jobId: job, visible: true, folder: job, execution: null }
                : null,
              label,
            );
          };
          // Three assignments give B the two rights.
          const reader = await person(
            [],
            jobRead,
            [[read], [A]],
            [[read], [B]],
          );
          for (const [label, actor, expected] of [
            ['A, the requester', requester, true],
            ['B, Job Read and the read action in both OUs', reader, true],
            [
              'C, the read action in one OU',
              await person([], jobRead, [[read], [A]]),
              false,
            ],
            ['D, Audit alone', await person(['audit:read']), false],
            [
              'F, the read action in both OUs and no Job Read',
              await person([], [[read], both]),
              false,
            ],
            [
              'the read action everywhere and no Job Read',
              await person([read]),
              false,
            ],
            [
              'the read action of the other entity type',
              await person([], jobRead, [[other], both]),
              false,
            ],
            [
              'Audit and the read action in both OUs',
              await person(['audit:read'], [[read], both]),
              true,
            ],
            ['platform grants', await person(['jobs:read', read]), true],
            ['Asset Super Admin', await superAdmin(), true],
            ['an unknown person', randomUUID(), false],
          ])
            await gives(actor, expected, label);
          for (const version of [0, 2])
            await gives(reader, false, 'an old version', version);
          await setPerson(reader, 'enabled=false');
          await gives(reader, false, 'a disabled person');
          await setPerson(reader, 'enabled=true');
          // A keeps the file with a narrowed read access and loses it without one.
          await drop(requester, read, B);
          await gives(requester, true, 'A with a narrowed read access');
          await drop(requester, read);
          await gives(requester, false, 'A without the read action');
          await admin(
            'UPDATE cc.jobs SET deleted_at=clock_timestamp(),deleted_by=$2 WHERE job_id=$1',
            [job, requester],
          );
          await gives(reader, false, 'a deleted job');
          assert.equal(await sees(reader, randomUUID()), false);
          assert.equal(await sees(reader, null), false);
        },
      );

    await checkTrial(
      'UX file rule: a job without target OUs needs the read action over the whole domain',
      async () => {
        // One root holds each OU, so a collection of the root covers the domain.
        await addUnit(root);
        await admin(
          `UPDATE cc.org_units SET parent_org_unit_id=$1
             WHERE parent_org_unit_id IS NULL AND org_unit_id<>$1`,
          [units.get(root)],
        );
        await admin(
          'INSERT INTO cc.org_unit_hierarchy(customer_id) VALUES($1) ON CONFLICT DO NOTHING',
          [customer],
        );
        const requester = await platformAdmin();
        for (const [read, type] of [
          ['users:read', USER_EXPORT],
          ['users:read', USER_VALIDATE],
          ['devices:read', DEVICE_EXPORT],
        ]) {
          const both = [A, B];
          const people = [
            ['the requester', requester, true],
            ['platform grants', await person(['jobs:read', read]), true],
            [
              'a collection of the root',
              await person([], [['jobs:read', read], [root], true]),
              true,
            ],
            ['B', await person([], [['jobs:read', read], both]), false],
            [
              'Job Read everywhere and the read action in both OUs',
              await person(['jobs:read'], [[read], both]),
              false,
            ],
            ['Audit alone', await person(['audit:read']), false],
            [
              'the read action everywhere and no Job Read',
              await person([read]),
              false,
            ],
          ];
          const { job } = await addJob(requester, type, null);
          for (const paths of [null, []]) {
            await setPaths(job, paths);
            for (const [label, actor, expected] of people)
              assert.equal(
                await sees(actor, job),
                expected,
                `${type[0]}: ${label}`,
              );
          }
        }
        // Each entity type names its read action, so an unknown type gives no file.
        const { job } = await addJob(requester, USER_EXPORT, null);
        await admin(
          'ALTER TABLE cc.jobs DROP CONSTRAINT jobs_entity_type_check',
        );
        await admin("UPDATE cc.jobs SET entity_type='other' WHERE job_id=$1", [
          job,
        ]);
        assert.equal(await sees(requester, job), false);
      },
    );

    await checkTrial(
      'UX reads: each read finds its own kind, and an ended export writes no entity index row',
      async () => {
        const actor = await platformAdmin();
        const jobs = [];
        for (const type of [USER_EXPORT, DEVICE_EXPORT, USER_VALIDATE])
          jobs.push(await addJob(actor, type, [A]));
        for (const [own, name] of [
          'read_user_export_execution',
          'read_export_execution',
        ].entries()) {
          const read = (displayId, number = null, options = {}) =>
            call(
              migrator,
              name,
              actor,
              options.version ?? 1,
              options.customer ?? customer,
              displayId,
              number,
            );
          for (const [index, { job, displayId }] of jobs.entries())
            assert.deepEqual(
              await read(displayId),
              index === own
                ? { jobId: job, visible: true, folder: job, execution: null }
                : null,
              `${name} ${displayId}`,
            );
          const { job, displayId } = jobs[own];
          for (const options of [{ version: 2 }, { customer: 'C0other' }])
            assert.equal(await read(displayId, null, options), null);
          assert.equal(await read('EXP-000'), null);
          await refused(() => read(displayId, 0), '22023');
          await refused(() => read(null), '22023');

          const step = [customer, null, 'buildExport'];
          const run = await call(
            migrator,
            'create_job_execution',
            ...[customer, job, 'start', `ux-${randomUUID()}`, [step[2]]],
          );
          step[1] = run.executionId;
          await call(migrator, 'start_job_execution_step', ...step, null);
          await call(
            migrator,
            'finish_job_execution_step',
            ...step,
            'succeeded',
          );
          await refused(
            () =>
              call(
                migrator,
                'record_entity_jobs',
                customer,
                run.executionId,
                JSON.stringify([
                  {
                    itemKey: user('a1'),
                    entityId: user('a1'),
                    outcome: 'succeeded',
                    batch: null,
                  },
                ]),
              ),
            '22023',
            'The job type writes no entity index.',
          );
          await call(
            migrator,
            'finalize_job_execution',
            ...[customer, run.executionId, 'completed', 1, 0, null],
          );
          const { execution } = await read(displayId, 1);
          assert.deepEqual(execution, {
            number: 1,
            executionId: run.executionId,
            status: 'completed',
          });
          assert.deepEqual((await read(displayId)).execution, execution);
          assert.equal((await read(displayId, 2)).execution, null);
          const { count } = await adminRow(
            'SELECT count(*)::int AS count FROM cc.entity_job_index WHERE job_id=$1',
            [job],
          );
          assert.equal(count, 0);
        }
      },
    );

    await check(
      'UX rights: the runtime role alone executes the three functions',
      async () => {
        const names = FUNCTIONS.map((text) => text.slice(0, text.indexOf('(')));
        const rows = await admin(
          `SELECT p.proname||'('||pg_get_function_arguments(p.oid)||') '||pg_get_function_result(p.oid)||' '||
             p.provolatile::text AS text,p.prosecdef AS definer,p.proconfig AS config,
             ARRAY(SELECT a.grantee::regrole::text FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
               WHERE a.grantee<>p.proowner) AS grantees
           FROM pg_proc p WHERE p.pronamespace='cc'::regnamespace AND p.proname=ANY($1) ORDER BY p.proname`,
          [names],
        );
        assert.deepEqual(
          rows,
          FUNCTIONS.map((text, index) => ({
            text,
            definer: true,
            config: [
              'search_path=pg_catalog, cc',
              // Migration 093: each export gets a new plan.
              ...(names[index] === 'create_user_export_job'
                ? ['plan_cache_mode=force_custom_plan']
                : []),
            ],
            grantees: ['"cc-app"'],
          })),
        );
        await sessions(['postgres'], async (superuser) => {
          const outsider = `"cc-ux-${tag}"`;
          await superuser.query(`CREATE ROLE ${outsider}`);
          await superuser.query(`GRANT USAGE ON SCHEMA cc TO ${outsider}`);
          await superuser.query(`SET LOCAL ROLE ${outsider}`);
          for (const [index, text] of FUNCTIONS.entries()) {
            const types = text.slice(text.indexOf('(') + 1, text.indexOf(')'));
            const nulls = types.split(', ').map((one) => {
              return `NULL::${one.split(' ')[1]}`;
            });
            const error = await refused(
              () => superuser.query(`SELECT cc.${names[index]}(${nulls})`),
              '42501',
              undefined,
              superuser,
            );
            assert.match(error.message, /permission denied for function/);
          }
        });
        // The runtime role creates an export and reads it.
        await sessions(['cc-app'], async (session) => {
          const { receipt: given } = await create(
            picker,
            [user('a1')],
            {},
            session,
          );
          const file = [picker, 1, customer, given.displayId, null];
          const name = 'read_user_export_execution';
          const answer = await call(session, name, ...file);
          assert.equal(answer.jobId, given.jobId);
          const visible = [picker, 1, given.jobId];
          assert.equal(
            await call(session, 'job_file_visible', ...visible),
            true,
          );
        });
      },
    );

    // Users S5-B5: the read statement of the worker on PostgreSQL, as the runtime role, through
    // the step `buildExport`. The rows the statement answers are compared, not only the cells.
    const R = `/UX-${tag}-R`;
    const O = `/UX-${tag}-O`;
    await addUnit(R);
    await addUnit(O);
    const insideOnly = await person([], [RIGHTS, [R]]);
    const wholeDomain = await person(RIGHTS);
    const stamp = new Date(Date.now() - 60 * 60 * 1000);
    const readUser = (name, path, columns = {}) =>
      admin(
        `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,full_name,
           suspended,archived,two_step_enrolled,is_admin,is_delegated_admin,aliases,
           last_entity_sync,last_login_time,creation_time,department,title,custom_schemas,removed_at)
         SELECT customer_id,user_id,primary_email,org_unit_path,full_name,
           COALESCE(suspended,false),COALESCE(archived,false),COALESCE(two_step_enrolled,false),
           COALESCE(is_admin,false),COALESCE(is_delegated_admin,false),COALESCE(aliases,'[]'::jsonb),
           clock_timestamp(),last_login_time,creation_time,department,title,
           COALESCE(custom_schemas,'{}'::jsonb),removed_at
         FROM jsonb_populate_record(NULL::cc.users,$1)`,
        [
          JSON.stringify({
            customer_id: customer,
            user_id: user(name),
            primary_email: `${user(name)}@example.org`,
            org_unit_path: path,
            full_name: 'UX Name',
            ...columns,
          }),
        ],
      );
    await readUser('read-in', R, {
      full_name: 'Read Inside',
      last_login_time: stamp,
      creation_time: stamp,
      two_step_enrolled: true,
      department: 'Science',
      title: 'Student',
      custom_schemas: { Data: { Room: 'North' } },
    });
    await readUser('read-out', O, { full_name: 'Read Outside' });
    await readUser('read-susp', R, { suspended: true });
    await readUser('read-arch', R, { archived: true });
    await readUser('read-admin', R, { is_admin: true });
    await readUser('read-deleg', R, { is_delegated_admin: true });
    await readUser('read-removed', R, { removed_at: new Date() });
    const rowColumns = `u.user_id AS "userId",u.primary_email AS "primaryEmail",
      u.org_unit_path AS "orgUnitPath",u.full_name AS "fullName",u.suspended,u.archived,
      u.last_login_time AS "lastLoginTime",u.creation_time AS "creationTime",
      u.two_step_enrolled AS "twoStepEnrolled",u.is_admin AS "isAdmin",
      u.is_delegated_admin AS "isDelegatedAdmin",u.department,u.title,
      u.custom_schemas AS "customSchemas"`;
    const expectedRow = async (id) =>
      (
        await admin(
          `SELECT ${rowColumns} FROM cc.users u WHERE u.customer_id=$1 AND u.user_id=$2`,
          [customer, id],
        )
      )[0];
    const executionOf = async (actor, ...names) => {
      const job = randomUUID();
      madeJobs.push(job);
      await create(actor, names.map(user), { job });
      return (
        await call(
          migrator,
          'create_job_execution',
          customer,
          job,
          'start',
          `ux-${randomUUID()}`,
          ['buildExport'],
        )
      ).executionId;
    };
    const oneExecution = await executionOf(insideOnly, 'read-in');
    const wideExecution = await executionOf(wholeDomain, 'read-in');
    const report = {
      purpose: 'report',
      columns: ['fullName', 'status', 'adminRole', 'department', 'title'],
      categories: [],
    };
    const skippedEntry = { error: 'skipped', reason: 'permission-changed' };
    /** Run the step `buildExport` on one session and hold the rows of its read statement. */
    const stepRows = async (session, executionId, ids, options = report) => {
      const seen = [];
      const statements = [];
      const query = async (text, values = []) => {
        const answer = await session.query(text, values);
        if (text.includes('cc.screen_job_batch_scope')) {
          seen.push(answer.rows);
          statements.push(text);
        }
        return answer;
      };
      const [definition] = userExportJobTypes({ database: { query } });
      const arrays = await definition.handlers.buildExport.sendRound(
        ids.map((id) => ({ [id]: {} })),
        {
          completedBatches: 0,
          jobId: randomUUID(),
          customerId: customer,
          executionId,
          displayId: 'EXP-001',
          batch: 0,
          options,
        },
      );
      return { arrays, seen, statements };
    };

    await check(
      'S5-B5 worker read the statement answers the rows of its own customer in the asked order',
      async () => {
        // The asked order is not the ID order, so only the ordinal gives it.
        const asked = [
          'read-susp',
          'read-deleg',
          'read-arch',
          'read-in',
          'read-admin',
        ].map(user);
        const { arrays, seen, statements } = await stepRows(
          runtime,
          oneExecution,
          asked,
        );
        assert.equal(seen.length, 1, 'one read statement');
        // PostgreSQL can return a small join in the asked order by its plan alone. The statement
        // itself must ask for the ordinal order.
        assert.match(
          statements[0],
          /\bORDER\s+BY\s+k\.ordinal\s*$/i,
          'The read statement asks the ordinal order alone.',
        );
        const expected = [];
        for (const id of asked) expected.push(await expectedRow(id));
        assert.ok(
          isDeepStrictEqual(seen[0], expected),
          'The statement answers the asked rows in order.',
        );
        assert.ok(
          isDeepStrictEqual(arrays.failure, []),
          'No asked user fails.',
        );
        assert.ok(
          isDeepStrictEqual(
            arrays.success.map((entry) => Object.keys(entry)[0]),
            asked,
          ),
          'The step keeps the asked order.',
        );
      },
    );

    await check(
      'S5-B5 worker read a suspended or archived user keeps its status flag',
      async () => {
        for (const [name, status] of [
          ['read-susp', 'Suspended'],
          ['read-arch', 'Archived'],
        ]) {
          const id = user(name);
          const { arrays } = await stepRows(runtime, wideExecution, [id]);
          const [entry] = arrays.success;
          assert.ok(
            isDeepStrictEqual(entry[id].cells, [
              'UX Name',
              status,
              'Not an admin',
              '',
              '',
            ]),
            `${name} keeps its status.`,
          );
          assert.ok(
            isDeepStrictEqual(
              [entry[id].cells.length, Object.keys(entry[id])[0]],
              [5, 'cells'],
              `${name} holds the cells alone.`,
            ),
          );
        }
      },
    );

    await check(
      'S5-B5 worker read a super admin or delegated admin keeps its admin flag',
      async () => {
        for (const [name, role] of [
          ['read-admin', 'Super admin'],
          ['read-deleg', 'Delegated admin'],
        ]) {
          const id = user(name);
          const { arrays } = await stepRows(runtime, wideExecution, [id]);
          const [entry] = arrays.success;
          assert.ok(
            isDeepStrictEqual(entry[id].cells, [
              'UX Name',
              'Active',
              role,
              '',
              '',
            ]),
            `${name} keeps its admin role.`,
          );
        }
      },
    );

    await check(
      'S5-B5 worker read two executions read under their own person and scope',
      async () => {
        const ids = [user('read-out')];
        const narrow = await stepRows(runtime, oneExecution, ids);
        assert.ok(
          isDeepStrictEqual(narrow.seen, [[]]),
          'The scoped execution reads no row outside its unit.',
        );
        assert.ok(
          isDeepStrictEqual(narrow.arrays, {
            success: [],
            failure: [{ [ids[0]]: skippedEntry }],
          }),
          'The step marks the outside user skipped.',
        );
        const wide = await stepRows(runtime, wideExecution, ids);
        assert.ok(
          isDeepStrictEqual(
            wide.arrays.success.map((entry) => Object.keys(entry)[0]),
            ids,
          ),
          'The whole-domain execution reads the same user.',
        );
      },
    );

    await check(
      'S5-B5 worker read an unknown ID alone gives one skipped entry and no error',
      async () => {
        const id = user('read-unknown');
        const { arrays } = await stepRows(runtime, wideExecution, [id]);
        assert.ok(
          isDeepStrictEqual(arrays, {
            success: [],
            failure: [{ [id]: skippedEntry }],
          }),
          'The step answers one skipped entry.',
        );
      },
    );

    await check('S5-B5 worker read a removed user stays out', async () => {
      const removed = user('read-removed');
      const inside = user('read-in');
      const { arrays, seen } = await stepRows(runtime, wideExecution, [
        removed,
        inside,
      ]);
      assert.ok(
        isDeepStrictEqual(seen[0], [await expectedRow(inside)]),
        'The removed user has no row.',
      );
      assert.ok(
        isDeepStrictEqual(arrays.failure, [{ [removed]: skippedEntry }]),
        'The removed user is skipped.',
      );
    });

    await check(
      'S5-B5 worker read the second customer row is not counted',
      async () => {
        // cc.users refuses this row by its foreign key, so a replica session inserts it in a
        // transaction that rolls back. The session then runs the statement as the runtime role.
        const other = `C0ux${tag}`;
        const session = await connect('postgres', 'cc-app');
        try {
          await session.query('BEGIN');
          await session.query('SET LOCAL session_replication_role=replica');
          await session.query(
            `INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,full_name,
               suspended,archived,two_step_enrolled,is_admin,is_delegated_admin,aliases,
               last_entity_sync,last_login_time,creation_time,department,title,custom_schemas)
             VALUES($1,$2,'other@example.org',$3,'Other Customer',false,false,false,false,false,
               '[]',clock_timestamp(),$4,$4,'Other','Other','{}'::jsonb)`,
            [other, user('read-in'), R, stamp],
          );
          await session.query('SET LOCAL session_replication_role=origin');
          await session.query('SET LOCAL ROLE "cc-app"');
          const id = user('read-in');
          const { arrays, seen } = await stepRows(session, oneExecution, [id]);
          assert.ok(
            isDeepStrictEqual(seen[0], [await expectedRow(id)]),
            'The statement answers one row of its own customer.',
          );
          assert.ok(
            isDeepStrictEqual(
              arrays.success.map((entry) => Object.keys(entry)[0]),
              [id],
            ),
            'The step keeps one entry for the user.',
          );
          assert.ok(
            isDeepStrictEqual(arrays.success[0][id].cells, [
              'Read Inside',
              'Active',
              'Not an admin',
              'Science',
              'Student',
            ]),
            'The cells are those of its own customer.',
          );
        } finally {
          await session.query('ROLLBACK').catch(() => undefined);
          await close(session);
        }
      },
    );
  } finally {
    await setActive(active);
    for (const { name, last } of numbers)
      await admin(
        'SELECT setval($1::regclass,COALESCE($2::bigint,1),$2::bigint IS NOT NULL)',
        [name, last],
      );
    await clearJobs(admin, 'j.job_id=ANY($1::uuid[])', [madeJobs]);
    await admin('DELETE FROM cc.users WHERE user_id LIKE $1', [`${user('')}%`]);
    await clearAccessRows(admin, made);
    await admin('DELETE FROM cc.org_units WHERE org_unit_id=ANY($1)', [
      [...units.values()],
    ]);
    for (const [table, column] of [
      ['application_grants', 'principal_id'],
      ['application_principals', 'id'],
    ])
      await admin(`DELETE FROM cc.${table} WHERE ${column}=ANY($1::uuid[])`, [
        made.principals,
      ]);
  }
  if (failures.length)
    throw new Error(`User export checks failed: ${failures.join(' | ')}`);
  return results;
}
