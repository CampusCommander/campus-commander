import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  deviceSyncStateSchema,
  userSyncStateSchema,
} from '@campus/application-contracts';
import { loadMigrations, migrate } from './index.mjs';

/**
 * Slice 7z2: the old sync tables, functions, and columns are gone, and the four functions that
 * still answer the sync state follow the full sync job model (design 4.5, 4.6, 6.5, 6.7, 7.2,
 * and 14 row 7).
 *
 * G1  Removal: no function, table, or column of the removal list remains, and no function body
 *     names a removed object after its `--` comments are stripped.
 * G2  Fresh installation: `migrate()` on an empty database runs every migration and every grant
 *     block.
 * G5  OrgUnit publish: a changed path on a customer with no state rows creates no state row, and
 *     the answer and revision equal the hierarchy answer.
 * G6  State answer: a customer with an observation and no full sync job answers `ready` with null
 *     `failure`, `startedAt`, and `checkedAt`, and the answer parses the contract schema.
 * G7  Visibility: a person whom `cc.job_visible` refuses for the newest full sync job reads no
 *     failure through `cc.read_device_sync` or `cc.read_user_sync`.
 * G8  Grants: the runtime executes the kept grants of Ruling 4, executes none of the three
 *     internal helpers, and PUBLIC executes none; an outsider role is refused and removed.
 */

const DROPPED_FUNCTIONS = [
  'cc.create_entity_sync_job',
  'cc.abandon_entity_sync_job',
  'cc.read_entity_sync_batch',
  'cc.finish_entity_sync_batch',
  'cc.entity_sync_job_projection',
  'cc.request_device_sync',
  'cc.abandon_device_sync',
  'cc.claim_device_sync',
  'cc.device_sync_lease',
  'cc.stage_devices',
  'cc.stage_device_batteries',
  'cc.finish_device_sync',
  'cc.page_last_removed_device_ids',
  'cc.request_user_sync',
  'cc.abandon_user_sync',
  'cc.claim_user_sync',
  'cc.user_sync_lease',
  'cc.stage_users',
  'cc.finish_user_sync',
  'cc.page_last_removed_user_ids',
  'cc.reserve_sync_follow_up',
  'cc.abandon_sync_follow_up',
  'cc.publish_sync_org_units',
  'cc.close_refresh_job',
  'cc.job_cancel_requested',
];

const DROPPED_TABLES = [
  'entity_sync_jobs',
  'entity_sync_batches',
  'job_targets',
];

const DROPPED_COLUMNS = [
  'sync_id',
  'sync_actor',
  'sync_generation',
  'sync_attempt',
  'sync_started_at',
  'sync_expires_at',
  'follow_up_by',
  'follow_up_after',
  'correlation_id',
  'failure',
  'failure_requested_by',
  'checked_at',
];

const KEPT_FUNCTIONS = [
  // 016-device-inventory.
  'cc.entity_job_reader(uuid,integer,text)',
  'cc.read_device_sync(uuid,integer)',
  'cc.upsert_devices(text,jsonb,timestamptz,text)',
  'cc.upsert_device_batteries(text,jsonb)',
  'cc.soft_delete_devices(text,jsonb,timestamptz)',
  'cc.read_device_records(text,jsonb)',
  'cc.page_device_records(text,text,integer)',
  // 017-jobs.
  'cc.record_job_change(uuid,boolean,jsonb,jsonb,integer)',
  'cc.read_job_publications(text,integer)',
  'cc.complete_job_publications(text,jsonb)',
  'cc.job_reader(uuid,integer)',
  'cc.read_google_drive_access(uuid,integer)',
  'cc.record_job_activity_seen(uuid,integer)',
  // 084-job-visibility. The four-argument form is gone after 085.
  'cc.job_viewer(uuid,integer,text[])',
  'cc.job_in_view(cc.job_viewer_state,uuid,text[])',
  'cc.job_visible(uuid,integer,text,uuid,text[])',
  // 020-user-sync.
  'cc.user_sync_projection(text)',
  'cc.upsert_users(text,jsonb,timestamptz)',
  'cc.soft_delete_users(text,jsonb,timestamptz)',
  'cc.read_user_records(text,jsonb)',
  'cc.page_user_records(text,text,integer)',
  // 021-user-api.
  'cc.read_user_sync(uuid,integer)',
  'cc.read_user_attribute_categories(uuid,integer)',
  'cc.replace_user_attribute_categories(uuid,integer,text,jsonb,timestamptz)',
  'cc.user_read_credential(uuid,integer,text,integer)',
  'cc.user_attribute_values(jsonb)',
  'cc.user_attribute_numbers(jsonb)',
  'cc.user_attribute_number(text)',
  'cc.user_attribute_has_value(jsonb)',
  // 039-ou-scoped-access.
  'cc.asset_coverage(uuid,integer,text)',
  'cc.asset_covers_domain(uuid,integer,text)',
  'cc.access_connection(uuid,integer,text)',
  'cc.org_unit_refresh_credential(uuid,integer,text,integer)',
  'cc.refresh_org_units(uuid,integer,text,integer,jsonb,text,uuid)',
  'cc.entity_read_scope(uuid,integer,text)',
  'cc.create_access_role(uuid,integer,text,text[],uuid)',
  'cc.save_access_role(uuid,integer,uuid,integer,text,text[],uuid)',
  'cc.delete_access_role(uuid,integer,uuid,integer,uuid)',
  'cc.create_org_unit_collection(uuid,integer,text,jsonb,uuid)',
  'cc.save_org_unit_collection(uuid,integer,uuid,integer,text,jsonb,uuid)',
  'cc.delete_org_unit_collection(uuid,integer,uuid,integer,uuid)',
  'cc.create_access_assignment(uuid,integer,uuid,uuid,uuid,uuid)',
  'cc.delete_access_assignment(uuid,integer,uuid,uuid)',
  // 046-full-sync-jobs.
  'cc.create_full_sync_job(uuid,integer,text,uuid,text,text,uuid,integer)',
  'cc.begin_job_execution(text,uuid,text,text,text[])',
  'cc.claim_job_execution_single(text,uuid,text,integer,uuid)',
  'cc.release_job_execution_single(text,uuid,text,integer,uuid)',
  'cc.record_full_sync(text,uuid,timestamptz,text)',
  'cc.page_cached_entity_ids(text,text,timestamptz,text,integer)',
  'cc.apply_full_sync_removals(text,uuid,text,integer,text,jsonb,timestamptz,integer)',
  'cc.apply_full_sync_batteries(text,uuid,text,integer,jsonb,jsonb)',
  'cc.read_device_batteries(text,jsonb)',
  'cc.read_job_execution_slices(text,uuid,text)',
  'cc.device_sync_projection(text)',
  'cc.user_sync_projection(text)',
];

const INTERNAL_HELPERS = [
  'cc.device_record(cc.devices,text)',
  'cc.user_record(cc.users)',
  'cc.visible_user_sync(uuid,integer,text)',
];

const KEPT_TABLES = [
  // 016-device-inventory.
  'cc.devices',
  'cc.device_sync_state',
  // 017-jobs.
  'cc.jobs',
  'cc.job_activity_seen',
  'cc.job_publications',
  // 039-ou-scoped-access.
  'cc.org_units',
  'cc.org_unit_hierarchy',
  'cc.access_scope_paths',
  'cc.asset_actions',
  'cc.access_roles',
  'cc.access_role_actions',
  'cc.org_unit_collections',
  'cc.org_unit_collection_entries',
  'cc.access_assignments',
];

const ENVELOPE = {
  format: 1,
  keyId: 'test-key',
  iv: 'abcdefghijklmnop',
  tag: 'abcdefghijklmnopqrstuv',
  ciphertext: 'Zml4dHVyZQ',
};

export async function qualifySyncCleanup({
  runtime,
  migrator,
  connect,
  close,
  password,
}) {
  const results = [];
  const failures = [];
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
  const result = (text, values = []) =>
    runtime.query(text, values).then((answer) => answer.rows[0]?.result);
  const adminRow = (text, values = []) =>
    migrator.query(text, values).then((answer) => answer.rows[0]);
  const runtimeRole = (await runtime.query('SELECT current_user AS name'))
    .rows[0].name;

  const withScratch = async (run) => {
    const admin = await connect('postgres', 'postgres');
    const name = `cc-048-${randomUUID()}`;
    await admin.query(
      `CREATE DATABASE "${name}" OWNER "cc-migrator" ENCODING 'UTF8' TEMPLATE template0`,
    );
    await admin.query(`GRANT CONNECT ON DATABASE "${name}" TO "cc-app"`);
    const sql = await connect('cc-migrator', name);
    const scratchRuntime = await connect('cc-app', name);
    try {
      await migrate(sql, { runtimeRole: 'cc-app' });
      return await run({ sql, runtime: scratchRuntime, name });
    } finally {
      await close(scratchRuntime).catch(() => undefined);
      await close(sql).catch(() => undefined);
      await admin
        .query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
        .catch(() => undefined);
      await close(admin).catch(() => undefined);
    }
  };

  /** One customer with one principal, one credential, and an active connection. */
  const seedCustomer = async (sql, label) => {
    const customer = `C048${label}${randomUUID().replaceAll('-', '').slice(0, 6)}`;
    const principal = randomUUID();
    const credential = randomUUID();
    await sql.query(
      `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled,permission_version)
       VALUES($1,'https://issuer.example.test',$2,'Fixture Principal',true,1)`,
      [principal, `subject-${label}-${randomUUID()}`],
    );
    await sql.query(
      `INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
       VALUES($1,1,$2,$3::jsonb,'1234567890','fixture@example.org')`,
      [credential, customer, JSON.stringify(ENVELOPE)],
    );
    await sql.query(
      `INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,
         observed_at,confirmed_by,encryption_key_id,active)
       VALUES($1,$2,1,$3::jsonb,clock_timestamp(),$4,'test-key',true)`,
      [
        customer,
        credential,
        JSON.stringify({
          customerId: customer,
          primaryDomain: 'example.org',
          domains: [
            {
              name: 'example.org',
              primary: true,
              verified: true,
              aliases: [],
            },
          ],
        }),
        principal,
      ],
    );
    return { customer, principal };
  };

  const seedGrant = (sql, principal, action, customer) =>
    sql.query(
      `INSERT INTO cc.application_grants(principal_id,action,scope)
       VALUES($1,$2,$3::jsonb)`,
      [
        principal,
        action,
        JSON.stringify({ kind: 'district', customerId: customer }),
      ],
    );

  const seedFullSyncJob = async (
    sql,
    { customer, principal, type, displayNumber },
  ) => {
    const job = randomUUID();
    const entity = type === 'deviceFullSync' ? 'device' : 'user';
    await sql.query(
      `INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,type,workflow,config_path,
         entity_type,scope_kind,status,requested_by,generation,target_count,correlation_id,
         created_at)
       VALUES($1,$2,$3,'inventory-refresh',$4,'job_execution',$5,
         $6,'all-devices','running',$7,1,NULL,$8,clock_timestamp())`,
      [
        job,
        `REF-${String(displayNumber).padStart(3, '0')}`,
        customer,
        type,
        `${job}/jobConfig.json`,
        entity,
        principal,
        randomUUID(),
      ],
    );
    const execution = randomUUID();
    await sql.query(
      `INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,
         status,folder_path,started_at,finished_at,failure,failure_count,run_subject)
       VALUES($1,$2,1,'start',$3,'failed',$4,clock_timestamp(),clock_timestamp(),
         'network-failure',1,(SELECT requested_by FROM cc.jobs WHERE job_id=$2))`,
      [execution, job, `kestra-${execution}`, `${job}/${execution}`],
    );
    return job;
  };

  await check(
    'G1: no function, table, or column of the removal list remains',
    async () => {
      const functions = await migrator.query(
        `SELECT p.proname,p.oid::regprocedure::text AS signature
           FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='cc' AND p.proname=ANY($1::text[])
          ORDER BY 1,2`,
        [DROPPED_FUNCTIONS.map((name) => name.slice('cc.'.length))],
      );
      assert.deepEqual(
        functions.rows,
        [],
        'no dropped function overload remains',
      );
      for (const table of DROPPED_TABLES) {
        const found = await adminRow('SELECT to_regclass($1)::text AS name', [
          `cc.${table}`,
        ]);
        assert.equal(found.name, null, `${table} is gone`);
      }
      const droppedColumns = await migrator.query(
        `SELECT table_name,column_name FROM information_schema.columns
          WHERE table_schema='cc' AND table_name IN ('device_sync_state','user_sync_state')
            AND column_name=ANY($1::text[])
          ORDER BY table_name,column_name`,
        [DROPPED_COLUMNS],
      );
      assert.deepEqual(
        droppedColumns.rows,
        [],
        'no dropped state column remains',
      );
      const kept = await migrator.query(
        `SELECT table_name,column_name FROM information_schema.columns
          WHERE table_schema='cc' AND table_name IN ('device_sync_state','user_sync_state')
          ORDER BY table_name,ordinal_position`,
      );
      assert.deepEqual(
        kept.rows,
        [
          ['device_sync_state', 'customer_id'],
          ['device_sync_state', 'generation'],
          ['device_sync_state', 'observed_at'],
          ['device_sync_state', 'device_count'],
          ['device_sync_state', 'telemetry_failure'],
          ['device_sync_state', 'telemetry_failure_requested_by'],
          ['device_sync_state', 'telemetry_version'],
          ['user_sync_state', 'customer_id'],
          ['user_sync_state', 'generation'],
          ['user_sync_state', 'observed_at'],
          ['user_sync_state', 'user_count'],
        ].map(([table_name, column_name]) => ({ table_name, column_name })),
        'the state tables keep only the cache and telemetry columns',
      );
      const blocked = [
        ...new Set([
          ...DROPPED_FUNCTIONS.map((name) => name.slice('cc.'.length)),
          ...DROPPED_TABLES,
          // `checked_at`, `failure`, and `correlation_id` are column names of other tables.
          ...DROPPED_COLUMNS.filter(
            (column) =>
              !['checked_at', 'failure', 'correlation_id'].includes(column),
          ),
        ]),
      ];
      const pattern = new RegExp(`\\b(${blocked.join('|')})\\b`);
      const bodies = await migrator.query(
        `SELECT p.proname,p.prosrc FROM pg_proc p
           JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='cc'`,
      );
      const offenders = [];
      for (const body of bodies.rows) {
        const stripped = body.prosrc
          .split('\n')
          .map((line) => {
            const index = line.indexOf('--');
            return index < 0 ? line : line.slice(0, index);
          })
          .join('\n');
        if (pattern.test(stripped)) offenders.push(body.proname);
      }
      assert.deepEqual(
        offenders,
        [],
        'no function body names a removed object',
      );
    },
  );

  await check(
    'G2: a fresh database runs every migration and every grant block',
    async () => {
      const migrations = await loadMigrations();
      await withScratch(async ({ sql }) => {
        const applied = (
          await sql.query('SELECT id FROM cc.schema_migrations ORDER BY id')
        ).rows.map((row) => row.id);
        assert.deepEqual(
          applied,
          migrations.map(({ id }) => id).sort(),
          'every migration is applied',
        );
        for (const signature of KEPT_FUNCTIONS)
          assert.equal(
            (
              await sql.query(
                `SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed`,
                [runtimeRole, signature],
              )
            ).rows[0].allowed,
            true,
            `the fresh install grants ${signature}`,
          );
      });
    },
  );

  await check(
    'G5: publish of a changed path creates no state row and keeps the answer',
    async () => {
      await withScratch(async ({ sql }) => {
        const { customer, principal } = await seedCustomer(sql, 'Publish');
        const units = [
          {
            orgUnitId: 'root-unit',
            name: 'Root',
            orgUnitPath: '/Root',
            parentOrgUnitId: null,
          },
          {
            orgUnitId: 'child-unit',
            name: 'Child',
            orgUnitPath: '/Root/Child',
            parentOrgUnitId: 'root-unit',
          },
        ];
        const first = (
          await sql.query(
            'SELECT cc.publish_org_units($1,1,$2::jsonb,$3) AS result',
            [customer, JSON.stringify(units), principal],
          )
        ).rows[0].result;
        assert.equal(first.revision, 1);
        assert.equal(first.unitCount, 2);
        assert.equal(first.failure, null);
        const changed = units.map((unit) =>
          unit.orgUnitId === 'child-unit'
            ? { ...unit, orgUnitPath: '/Root/Moved' }
            : unit,
        );
        const second = (
          await sql.query(
            'SELECT cc.publish_org_units($1,1,$2::jsonb,$3) AS result',
            [customer, JSON.stringify(changed), principal],
          )
        ).rows[0].result;
        assert.equal(second.revision, 2);
        assert.equal(second.unitCount, 2);
        assert.equal(second.failure, null);
        const stored = (
          await sql.query('SELECT cc.org_unit_hierarchy_answer($1) AS result', [
            customer,
          ])
        ).rows[0].result;
        assert.deepEqual(second, stored);
        assert.equal(
          (
            await sql.query(
              'SELECT count(*)::int AS count FROM cc.device_sync_state WHERE customer_id=$1',
              [customer],
            )
          ).rows[0].count,
          0,
          'publish inserts no device state row',
        );
        assert.equal(
          (
            await sql.query(
              'SELECT count(*)::int AS count FROM cc.user_sync_state WHERE customer_id=$1',
              [customer],
            )
          ).rows[0].count,
          0,
          'publish inserts no user state row',
        );
      });
    },
  );

  await check(
    'G6: a customer without a full sync job answers ready from the cache row',
    async () => {
      await withScratch(async ({ sql, runtime: scratchRuntime }) => {
        const { customer } = await seedCustomer(sql, 'Answer');
        await sql.query(
          `INSERT INTO cc.device_sync_state(customer_id,generation,observed_at,device_count)
           VALUES($1,1,clock_timestamp()-interval '1 minute',4)`,
          [customer],
        );
        await sql.query(
          `INSERT INTO cc.user_sync_state(customer_id,generation,observed_at,user_count)
           VALUES($1,1,clock_timestamp()-interval '1 minute',3)`,
          [customer],
        );
        const device = deviceSyncStateSchema.parse(
          (
            await scratchRuntime.query(
              'SELECT cc.device_sync_projection($1) AS result',
              [customer],
            )
          ).rows[0].result,
        );
        assert.equal(device.status, 'ready');
        assert.equal(device.failure, null);
        assert.equal(device.startedAt, null);
        assert.equal(device.checkedAt, null);
        assert.equal(device.stale, false);
        assert.equal(device.generation, 1);
        assert.equal(device.deviceCount, 4);
        assert.notEqual(device.observedAt, null);
        const user = userSyncStateSchema.parse(
          (
            await scratchRuntime.query(
              'SELECT cc.user_sync_projection($1) AS result',
              [customer],
            )
          ).rows[0].result,
        );
        assert.equal(user.status, 'ready');
        assert.equal(user.failure, null);
        assert.equal(user.startedAt, null);
        assert.equal(user.checkedAt, null);
        assert.equal(user.stale, false);
        assert.equal(user.generation, 1);
        assert.equal(user.userCount, 3);
        assert.notEqual(user.observedAt, null);
      });
    },
  );

  await check(
    'G7: the requester, an Asset Super Admin, and a root collection read the newest sync failure; a stranger and a scoped person over one school read no failure and no telemetry failure',
    async () => {
      await withScratch(async ({ sql, runtime: scratchRuntime }) => {
        const { customer, principal: owner } = await seedCustomer(
          sql,
          'Visible',
        );
        const publish = async (units) =>
          sql.query(
            'SELECT cc.publish_org_units($1,1,$2::jsonb,$3) AS result',
            [customer, JSON.stringify(units), owner],
          );
        await publish([
          {
            orgUnitId: '03ph8a2z1root',
            name: 'example.org',
            orgUnitPath: '/',
            parentOrgUnitId: null,
          },
          {
            orgUnitId: '03ph8a2z1smith',
            name: 'Smith',
            orgUnitPath: '/Schools/Smith',
            parentOrgUnitId: '03ph8a2z1root',
          },
          {
            orgUnitId: '03ph8a2z1jones',
            name: 'Jones',
            orgUnitPath: '/Schools/Jones',
            parentOrgUnitId: '03ph8a2z1root',
          },
        ]);
        const stranger = randomUUID();
        await sql.query(
          `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled,permission_version)
           VALUES($1,'https://issuer.example.test',$2,'Stranger',true,1)`,
          [stranger, `stranger-${randomUUID()}`],
        );
        for (const action of ['devices:read', 'users:read']) {
          await seedGrant(sql, stranger, action, customer);
          await seedGrant(sql, owner, action, customer);
        }
        const addPerson = async (label) => {
          const id = randomUUID();
          await sql.query(
            `INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled,permission_version)
             VALUES($1,'https://issuer.example.test',$2,$3,true,1)`,
            [id, `${label}-${randomUUID()}`, `S3B3 ${label}`],
          );
          return id;
        };
        const role = async (name, actions) => {
          const id = randomUUID();
          await sql.query(
            'INSERT INTO cc.access_roles(role_id,name) VALUES($1,$2)',
            [id, name],
          );
          for (const action of actions)
            await sql.query(
              'INSERT INTO cc.access_role_actions(role_id,action) VALUES($1,$2)',
              [id, action],
            );
          return id;
        };
        const collection = async (name, unitId) => {
          const id = randomUUID();
          await sql.query(
            'INSERT INTO cc.org_unit_collections(collection_id,customer_id,name) VALUES($1,$2,$3)',
            [id, customer, name],
          );
          await sql.query(
            `INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants)
             VALUES($1,$2,true)`,
            [id, unitId],
          );
          return id;
        };
        const assign = async (person, roleId, collectionId) => {
          await sql.query(
            'INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id) VALUES($1,$2,$3,$4)',
            [randomUUID(), person, roleId, collectionId],
          );
        };
        const syncRole = await role('S3B3 Sync Reader', [
          'jobs:read',
          'devices:read',
          'users:read',
        ]);
        const rootPerson = await addPerson('root-reader');
        const rootCollection = await collection(
          'S3B3 Sync Root',
          '03ph8a2z1root',
        );
        await assign(rootPerson, syncRole, rootCollection);
        const scopedPerson = await addPerson('smith-reader');
        const smithCollection = await collection(
          'S3B3 Sync Smith',
          '03ph8a2z1smith',
        );
        await assign(scopedPerson, syncRole, smithCollection);
        const jonesPerson = await addPerson('jones-reader');
        const jonesCollection = await collection(
          'S3B3 Sync Jones',
          '03ph8a2z1jones',
        );
        await assign(jonesPerson, syncRole, jonesCollection);
        const asa = await addPerson('asset-super-admin');
        const superRole = (
          await sql.query(
            "SELECT role_id FROM cc.access_roles WHERE builtin='asset-super-admin'",
          )
        ).rows[0].role_id;
        await assign(asa, superRole, null);
        await sql.query(
          'SELECT cc.recompute_access_scope(ARRAY[$1,$2,$3]::uuid[])',
          [rootPerson, scopedPerson, jonesPerson],
        );
        const deviceJob = await seedFullSyncJob(sql, {
          customer,
          principal: owner,
          type: 'deviceFullSync',
          displayNumber: 1,
        });
        const userJob = await seedFullSyncJob(sql, {
          customer,
          principal: owner,
          type: 'userFullSync',
          displayNumber: 2,
        });
        await sql.query(
          `INSERT INTO cc.device_sync_state(customer_id,generation,observed_at,device_count,
             telemetry_failure,telemetry_failure_requested_by)
           VALUES($1,1,clock_timestamp(),0,'network-failure',$2)
           ON CONFLICT (customer_id) DO UPDATE SET telemetry_failure='network-failure',
             telemetry_failure_requested_by=$2`,
          [customer, owner],
        );
        const read = async (signature, actor) =>
          (
            await scratchRuntime.query(`SELECT ${signature}($1,1) AS result`, [
              actor,
            ])
          ).rows[0].result;
        for (const signature of ['cc.read_device_sync', 'cc.read_user_sync']) {
          for (const [label, actor] of [
            ['requester', owner],
            ['Asset Super Admin', asa],
            ['root collection', rootPerson],
          ]) {
            const visible = await read(signature, actor);
            assert.equal(
              visible.failure,
              'network-failure',
              `${signature} shows the failure to the ${label}`,
            );
          }
          for (const [label, actor] of [
            ['stranger', stranger],
            ['scoped Smith reader', scopedPerson],
            ['scoped Jones reader', jonesPerson],
          ]) {
            const hidden = await read(signature, actor);
            assert.equal(
              hidden.failure,
              null,
              `${signature} hides the failure from the ${label}`,
            );
          }
        }
        for (const [label, actor] of [
          ['requester', owner],
          ['root collection', rootPerson],
          ['Asset Super Admin', asa],
        ]) {
          const state = await read('cc.read_device_sync', actor);
          assert.equal(
            state.telemetryFailure,
            'network-failure',
            `telemetry failure shows to the ${label}`,
          );
        }
        for (const [label, actor] of [
          ['stranger', stranger],
          ['scoped Smith reader', scopedPerson],
          ['scoped Jones reader', jonesPerson],
        ]) {
          const state = await read('cc.read_device_sync', actor);
          assert.equal(
            state.telemetryFailure,
            null,
            `telemetry failure stays hidden from the ${label}`,
          );
        }
        // Give the two sync jobs a known path. The failure follows the job paths: the Smith
        // reader now sees it, and the Jones reader and the stranger do not. The telemetry
        // failure still passes NULL paths, so it stays hidden from both scoped readers.
        await sql.query(
          'UPDATE cc.jobs SET target_org_unit_paths=$2::text[] WHERE job_id=ANY($1::uuid[])',
          [[deviceJob, userJob], ['/Schools/Smith']],
        );
        for (const signature of ['cc.read_device_sync', 'cc.read_user_sync']) {
          for (const [label, actor] of [
            ['requester', owner],
            ['Asset Super Admin', asa],
            ['root collection', rootPerson],
            ['scoped Smith reader', scopedPerson],
          ]) {
            const visible = await read(signature, actor);
            assert.equal(
              visible.failure,
              'network-failure',
              `${signature} follows the job paths for the ${label}`,
            );
          }
          for (const [label, actor] of [
            ['stranger', stranger],
            ['scoped Jones reader', jonesPerson],
          ]) {
            const hidden = await read(signature, actor);
            assert.equal(
              hidden.failure,
              null,
              `${signature} follows the job paths and hides the failure from the ${label}`,
            );
          }
        }
        for (const [label, actor] of [
          ['requester', owner],
          ['Asset Super Admin', asa],
          ['root collection', rootPerson],
        ]) {
          const state = await read('cc.read_device_sync', actor);
          assert.equal(
            state.telemetryFailure,
            'network-failure',
            `telemetry failure still shows to the ${label}`,
          );
        }
        for (const [label, actor] of [
          ['stranger', stranger],
          ['scoped Smith reader', scopedPerson],
          ['scoped Jones reader', jonesPerson],
        ]) {
          const state = await read('cc.read_device_sync', actor);
          assert.equal(
            state.telemetryFailure,
            null,
            `telemetry failure passes NULL paths and stays hidden from the ${label}`,
          );
        }
      });
    },
  );

  await check(
    'G8: the runtime executes the kept grants and an outsider is refused',
    async () => {
      for (const table of KEPT_TABLES)
        assert.equal(
          (
            await migrator.query(
              `SELECT has_table_privilege($1,$2,'SELECT') AS allowed`,
              [runtimeRole, table],
            )
          ).rows[0].allowed,
          true,
          `the runtime reads ${table}`,
        );
      // PUBLIC cannot execute the kept functions. Four pure JSON helpers of 021 keep the PostgreSQL
      // default PUBLIC grant: their block keeps every grant other than two, and this card adds no
      // revoke; they read no table and hold no SECURITY DEFINER.
      const publicPureHelpers = new Set([
        'cc.user_attribute_values(jsonb)',
        'cc.user_attribute_numbers(jsonb)',
        'cc.user_attribute_number(text)',
        'cc.user_attribute_has_value(jsonb)',
      ]);
      for (const signature of KEPT_FUNCTIONS) {
        const row = await adminRow(
          `SELECT has_function_privilege($1,$2,'EXECUTE') AS granted,
             has_function_privilege('public',$2,'EXECUTE') AS open`,
          [runtimeRole, signature],
        );
        assert.equal(row.granted, true, `the runtime executes ${signature}`);
        if (!publicPureHelpers.has(signature))
          assert.equal(row.open, false, `PUBLIC executes ${signature}`);
      }
      for (const signature of INTERNAL_HELPERS) {
        const row = await adminRow(
          `SELECT has_function_privilege($1,$2,'EXECUTE') AS granted,
             has_function_privilege('public',$2,'EXECUTE') AS open`,
          [runtimeRole, signature],
        );
        assert.equal(row.granted, false, `the runtime refuses ${signature}`);
        assert.equal(row.open, false, `PUBLIC refuses ${signature}`);
      }
      const name = `cc-048-outsider-${randomUUID().slice(0, 8)}`;
      const adminSession = await connect('postgres', 'cc-app');
      let outsider;
      let created = false;
      try {
        await adminSession.query(
          `CREATE ROLE "${name}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
        );
        created = true;
        await adminSession.query(
          `GRANT CONNECT ON DATABASE "cc-app" TO "${name}"`,
        );
        await adminSession.query(`GRANT USAGE ON SCHEMA cc TO "${name}"`);
        outsider = await connect(name, 'cc-app');
        await assert.rejects(
          outsider.query('SELECT cc.read_device_sync($1,1) AS result', [
            randomUUID(),
          ]),
          (error) => {
            assert.equal(error.code, '42501');
            assert.match(
              error.message,
              /permission denied for function read_device_sync/,
            );
            return true;
          },
        );
      } finally {
        if (outsider !== undefined) await close(outsider);
        if (created) {
          await adminSession.query(
            `REVOKE CONNECT ON DATABASE "cc-app" FROM "${name}"`,
          );
          await adminSession.query(`REVOKE USAGE ON SCHEMA cc FROM "${name}"`);
          await adminSession.query(`DROP ROLE "${name}"`);
        }
        const remaining = (
          await adminSession.query(
            'SELECT rolname FROM pg_roles WHERE rolname=$1',
            [name],
          )
        ).rowCount;
        assert.equal(remaining, 0, 'the temporary role remains');
        await close(adminSession);
      }
    },
  );

  await check(
    'C8 OU1: an omitted unit keeps its row with removed_at, and a repeated listing keeps the hierarchy revision',
    async () => {
      await withScratch(async ({ sql }) => {
        const { customer, principal } = await seedCustomer(sql, 'Omit');
        const publish = async (units) =>
          (
            await sql.query(
              'SELECT cc.publish_org_units($1,1,$2::jsonb,$3) AS result',
              [customer, JSON.stringify(units), principal],
            )
          ).rows[0].result;
        const root = {
          orgUnitId: 'root',
          name: 'Root',
          orgUnitPath: '/Root',
          parentOrgUnitId: null,
        };
        const child = {
          orgUnitId: 'child',
          name: 'Child',
          orgUnitPath: '/Root/Child',
          parentOrgUnitId: 'root',
        };
        const gone = {
          orgUnitId: 'gone',
          name: 'Gone',
          orgUnitPath: '/Root/Gone',
          parentOrgUnitId: 'root',
        };
        const first = await publish([root, child, gone]);
        assert.equal(first.revision, 1);
        assert.equal(first.unitCount, 3);
        const second = await publish([root, child]);
        assert.equal(
          second.revision,
          2,
          'an omitted unit steps the revision once',
        );
        assert.equal(second.unitCount, 2);
        const rows = (
          await sql.query(
            'SELECT org_unit_id,org_unit_path,removed_at IS NOT NULL AS stamped FROM cc.org_units WHERE customer_id=$1 ORDER BY org_unit_id',
            [customer],
          )
        ).rows;
        assert.deepEqual(
          rows,
          [
            {
              org_unit_id: 'child',
              org_unit_path: '/Root/Child',
              stamped: false,
            },
            { org_unit_id: 'gone', org_unit_path: '/Root/Gone', stamped: true },
            { org_unit_id: 'root', org_unit_path: '/Root', stamped: false },
          ],
          'the omitted unit keeps its row with removed_at',
        );
        const third = await publish([root, child]);
        assert.equal(
          third.revision,
          2,
          'a second publish of the same listing keeps the hierarchy revision',
        );
        assert.equal(third.unitCount, 2);
        const kept = (
          await sql.query(
            "SELECT removed_at IS NOT NULL AS stamped FROM cc.org_units WHERE customer_id=$1 AND org_unit_id='gone'",
            [customer],
          )
        ).rows[0];
        assert.equal(kept.stamped, true);
      });
    },
  );

  await check(
    'C8 OU2: a returning unit loses its stamp, a path swap succeeds, and a new unit takes the path of a stamped unit',
    async () => {
      await withScratch(async ({ sql }) => {
        const { customer, principal } = await seedCustomer(sql, 'Revive');
        const publish = async (units) =>
          (
            await sql.query(
              'SELECT cc.publish_org_units($1,1,$2::jsonb,$3) AS result',
              [customer, JSON.stringify(units), principal],
            )
          ).rows[0].result;
        const root = {
          orgUnitId: 'root',
          name: 'Root',
          orgUnitPath: '/Root',
          parentOrgUnitId: null,
        };
        const left = {
          orgUnitId: 'left',
          name: 'Left',
          orgUnitPath: '/Root/Left',
          parentOrgUnitId: 'root',
        };
        const right = {
          orgUnitId: 'right',
          name: 'Right',
          orgUnitPath: '/Root/Right',
          parentOrgUnitId: 'root',
        };
        assert.equal((await publish([root, left, right])).revision, 1);
        assert.equal((await publish([root, right])).revision, 2);
        const back = await publish([root, left, right]);
        assert.equal(
          back.revision,
          3,
          'a returning unit steps the revision once',
        );
        assert.equal(back.unitCount, 3);
        const revived = (
          await sql.query(
            "SELECT removed_at IS NULL AS live FROM cc.org_units WHERE customer_id=$1 AND org_unit_id='left'",
            [customer],
          )
        ).rows[0];
        assert.equal(revived.live, true, 'a returning unit loses its stamp');
        const again = await publish([root, left, right]);
        assert.equal(
          again.revision,
          3,
          'the repeated listing after the return keeps the revision',
        );
        const swap = await publish([
          root,
          { ...left, orgUnitPath: '/Root/Right' },
          { ...right, orgUnitPath: '/Root/Left' },
        ]);
        assert.equal(swap.revision, 4);
        const swapped = (
          await sql.query(
            'SELECT org_unit_id,org_unit_path FROM cc.org_units WHERE customer_id=$1 AND org_unit_id=ANY($2::text[]) ORDER BY org_unit_id',
            [customer, ['left', 'right']],
          )
        ).rows;
        assert.deepEqual(swapped, [
          { org_unit_id: 'left', org_unit_path: '/Root/Right' },
          { org_unit_id: 'right', org_unit_path: '/Root/Left' },
        ]);
        const temporary = {
          orgUnitId: 'temporary',
          name: 'Temporary',
          orgUnitPath: '/Root/Stale',
          parentOrgUnitId: 'root',
        };
        const withTemporary = [
          root,
          { ...left, orgUnitPath: '/Root/Right' },
          { ...right, orgUnitPath: '/Root/Left' },
          temporary,
        ];
        assert.equal((await publish(withTemporary)).revision, 5);
        assert.equal(
          (await publish(withTemporary.slice(0, 3))).revision,
          6,
          'omitting the temporary unit steps the revision once',
        );
        const replacement = {
          orgUnitId: 'replacement',
          name: 'Replacement',
          orgUnitPath: '/Root/Stale',
          parentOrgUnitId: 'root',
        };
        const reused = await publish([
          root,
          { ...left, orgUnitPath: '/Root/Right' },
          { ...right, orgUnitPath: '/Root/Left' },
          replacement,
        ]);
        assert.equal(reused.revision, 7);
        assert.equal(reused.unitCount, 4);
        const rows = (
          await sql.query(
            'SELECT org_unit_id,org_unit_path,removed_at IS NOT NULL AS stamped FROM cc.org_units WHERE customer_id=$1 AND org_unit_id=ANY($2::text[]) ORDER BY org_unit_id',
            [customer, ['replacement', 'temporary']],
          )
        ).rows;
        assert.deepEqual(
          rows,
          [
            {
              org_unit_id: 'replacement',
              org_unit_path: '/Root/Stale',
              stamped: false,
            },
            {
              org_unit_id: 'temporary',
              org_unit_path: '/Root/Stale',
              stamped: true,
            },
          ],
          'the new unit takes the path of the stamped unit',
        );
      });
    },
  );

  if (failures.length) throw new Error(`sync cleanup: ${failures.join(' | ')}`);
  return results;
}
