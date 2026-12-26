import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { checkServerIdentity } from 'node:tls';
import pg from 'pg';
import { normalizePostgresSecret } from './secrets.mjs';

export const POSTGRES_VERSION = '18.6';
const LOCK = '7240173007';
const identifier = (value) => {
  if (!/^[a-z][a-z0-9_-]{0,62}$/.test(value))
    throw new Error('Invalid database identifier.');
  return `"${value}"`;
};
const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;

export async function connectionOptions(service, resolveSecret) {
  const url = new URL(service.endpoint.url);
  if (
    url.protocol !== 'postgresql:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['', '/'].includes(url.pathname)
  ) {
    throw new Error(
      'Use a PostgreSQL origin without credentials, paths, or query parameters.',
    );
  }
  const mode = service.endpoint.tls.mode;
  if (!['disabled', 'system-ca', 'private-ca'].includes(mode))
    throw new Error('Invalid TLS mode.');
  if (service.placement.kind === 'external' && mode === 'disabled')
    throw new Error('External PostgreSQL requires verified TLS.');
  const ssl =
    mode === 'disabled'
      ? false
      : {
          rejectUnauthorized: true,
          checkServerIdentity: (_hostname, certificate) =>
            checkServerIdentity(url.hostname, certificate),
          ...(mode === 'private-ca'
            ? { ca: await resolveSecret(service.endpoint.tls.caSecretRef) }
            : {}),
        };
  return {
    host: url.hostname,
    port: Number(url.port || 5432),
    database: service.database,
    user: service.role,
    password: normalizePostgresSecret(
      await resolveSecret(service.passwordSecretRef),
    ),
    ssl,
    connectionTimeoutMillis: 5000,
    statement_timeout: 60000,
    application_name: 'campus-commander',
  };
}

export async function connectDatabase(service, resolveSecret) {
  const client = new pg.Client(await connectionOptions(service, resolveSecret));
  try {
    await client.connect();
    await verifyConnection(client);
    return client;
  } catch {
    await client.end().catch(() => undefined);
    throw new Error('PostgreSQL connection verification failed.');
  }
}

export async function verifyConnection(client) {
  const {
    rows: [row],
  } =
    await client.query(`SELECT current_setting('server_version_num') AS version,
    current_setting('server_encoding') AS encoding, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
    FROM pg_roles WHERE rolname = current_user`);
  if (row.version !== '180006')
    throw new Error('PostgreSQL release does not match the qualified version.');
  if (row.encoding !== 'UTF8')
    throw new Error('PostgreSQL requires UTF8 encoding.');
  if (
    row.rolsuper ||
    row.rolcreatedb ||
    row.rolcreaterole ||
    row.rolreplication ||
    row.rolbypassrls
  ) {
    throw new Error(
      'Runtime database roles must not have cluster administration privileges.',
    );
  }
}

export async function loadMigrations() {
  return Promise.all(
    [
      '001-foundation',
      '002-application-auth',
      '003-application-grants',
      '004-application-invitations',
      '005-platform-access',
      '006-access-revocation',
      '007-google-connection',
      '008-google-token-coordination',
      '009-customer-settings',
      '010-google-capability-health',
      '011-google-credential-lifecycle',
      '012-school-references',
      '013-school-definitions',
      '014-school-grants',
      '015-restore-revalidation',
      '016-device-inventory',
      '017-jobs',
      '017-device-write-jobs',
      '017-device-file-jobs',
      '018-device-write-access',
      '019-user-inventory',
      '020-user-sync',
      '021-user-api',
      '022-user-refresh-targets',
      '023-device-removal-fence',
      '024-user-attribute-categories',
      '025-user-category-plan-routes',
      '026-user-category-jobs',
      '027-user-attribute-values',
      '028-user-attribute-preview-routes',
      '029-user-attribute-jobs',
      '030-user-category-job-rows',
      '031-job-batches',
      '032-job-planner',
      '033-job-batch-dispatch',
      '034-job-batch-runner',
      '035-job-settings',
      '036-job-detail',
      '037-job-batch-cancel-reconcile',
      '038-device-write-switch',
      '039-ou-scoped-access',
      '040-job-executions',
      '041-job-execution-read',
      '042-job-start-cancel',
      '043-sync-by-id-jobs',
      '044-device-job-steps',
      '045-device-command-jobs',
      '046-export-jobs',
      '046-job-schedules',
      '046-full-sync-jobs',
      '047-job-execution-detail',
      '048-user-write-jobs',
      '049-sync-cleanup',
      '050-job-schedule-runs',
      '051-system-schedule-start',
      '051-user-value-jobs',
      '052-directory-sync-jobs',
      '053-import-validation-jobs',
      '054-device-preview-files',
      '055-user-schema-sync-jobs',
      '057-job-schedule-reads',
      '058-import-apply-jobs',
      '059-entity-held',
      '060-file-job-cleanup',
      '061-batch-pipeline-cleanup',
      '062-device-preview-cleanup',
      '063-user-write-cleanup',
      '064-poll-round-counts',
      '065-run-action-permissions',
      '066-audit-permission',
      '067-run-subject',
      '068-platform-actions',
      '069-entity-job-index',
      '070-soft-delete-access',
      '071-soft-delete-jobs',
      '072-soft-delete-entities',
      '073-soft-delete-credentials',
      '074-audit-records-read',
      '075-report-job-types',
      '076-job-send-admission',
      '077-batch-scope-screen',
      '078-recorded-job-values',
      '079-preview-scope-revision',
      '080-device-write-scope',
      '081-import-scope',
      '082-user-write-scope',
      '083-job-target-paths',
      '084-job-visibility',
      '085-job-visible-drop',
      '086-asset-scope-kinds',
      '087-user-protection',
      '088-user-account-jobs',
      '089-user-password-reset',
      '090-result-counts',
      '091-user-export-jobs',
      '092-user-import-jobs',
      '093-user-export-plan',
      '094-job-end-check',
    ].map(async (id) => {
      const sql = await readFile(
        new URL(`./migrations/${id}.sql`, import.meta.url),
        'utf8',
      );
      return {
        id,
        sql,
        checksum: createHash('sha256').update(sql).digest('hex'),
      };
    }),
  );
}

export async function migrate(client, { runtimeRole, migrations } = {}) {
  if (!runtimeRole)
    throw new Error('The application runtime role is required.');
  const role = identifier(runtimeRole);
  migrations ??= await loadMigrations();
  await verifyConnection(client);
  await client.query('SELECT pg_advisory_lock($1::bigint)', [LOCK]);
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS cc;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      REVOKE ALL ON SCHEMA cc FROM PUBLIC;
      CREATE TABLE IF NOT EXISTS cc.schema_migrations (
        id text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
      );
      GRANT USAGE ON SCHEMA cc TO ${role};
      GRANT SELECT ON cc.schema_migrations TO ${role}`);
    for (const migration of migrations) {
      const { rows } = await client.query(
        'SELECT checksum FROM cc.schema_migrations WHERE id = $1',
        [migration.id],
      );
      if (rows.length) {
        if (rows[0].checksum !== migration.checksum)
          throw new Error(
            'Applied migration checksum differs from the release.',
          );
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO cc.schema_migrations(id, checksum) VALUES ($1, $2)',
          [migration.id, migration.checksum],
        );
        await client.query('COMMIT');
      } catch {
        await client.query('ROLLBACK');
        throw new Error(
          'Application migration failed. Dependent services must remain unready.',
        );
      }
    }
    await client.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON cc.artifacts TO ${role};
      GRANT SELECT, INSERT, UPDATE ON cc.bootstrap_access TO ${role}`,
    );
    if (migrations.some(({ id }) => id === '002-application-auth')) {
      // Audit slice card 3 (068): the security events table grants SELECT only to the runtime
      // role. The writer function cc.record_security_event carries the INSERT path.
      await client.query(`GRANT SELECT ON cc.application_principals TO ${role};
        GRANT UPDATE (preferences) ON cc.application_principals TO ${role};
        GRANT SELECT ON cc.security_events TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '003-application-grants')) {
      await client.query(
        `GRANT SELECT ON cc.application_actions, cc.application_grants TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '004-application-invitations')) {
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.create_invitation(uuid,integer,text,text,text,jsonb,integer,uuid),
        cc.list_invitations(uuid,integer,uuid),
        cc.claim_invitation(text,text,text,uuid),
        cc.verify_invitation(uuid,text,text,text,text,uuid),
        cc.invitation_browser_status(text,uuid),
        cc.confirm_invitation(uuid,integer,uuid,integer,text,uuid),
        cc.revoke_invitation(uuid,integer,uuid,integer,uuid) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '005-platform-access')) {
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.list_platform_principals(uuid,integer,integer,integer),
        cc.read_platform_principal(uuid,integer,uuid),
        cc.list_platform_access_receipts(uuid,integer,uuid,integer),
        cc.review_platform_access(uuid,integer,uuid,integer,boolean,jsonb),
        cc.change_platform_access(uuid,integer,uuid,integer,boolean,jsonb,uuid${migrations.some(({ id }) => id === '006-access-revocation') ? ',jsonb' : ''}${migrations.some(({ id }) => id === '014-school-grants') ? ',jsonb' : ''}) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '008-google-token-coordination')) {
      await client.query(`GRANT EXECUTE ON FUNCTION cc.acquire_google_access(text,integer,uuid),
        cc.finish_google_access(text,integer,uuid,jsonb,timestamptz,text,uuid),
        cc.reject_google_access(text,integer,uuid,text,uuid),cc.record_google_observation(text,integer,jsonb,uuid,uuid,integer),
        cc.reset_google_access(uuid,integer,text,integer,uuid) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '012-school-references')) {
      await client.query(`GRANT EXECUTE ON FUNCTION cc.read_school_references(uuid,integer),
        cc.claim_school_references(uuid,integer,text,integer,uuid,uuid),
        cc.finish_school_references(uuid,integer,text,integer,uuid,jsonb,text) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '013-school-definitions')) {
      await client.query(`GRANT EXECUTE ON FUNCTION cc.read_school_definition(uuid,integer,uuid),
        cc.list_school_definitions(uuid,integer,integer,integer),
        cc.preview_school_definition(uuid,integer,uuid,text,integer,uuid,text,jsonb,uuid,uuid),
        cc.confirm_school_definition(uuid,integer,uuid),cc.read_school_review(uuid,integer,uuid),
        cc.list_school_audit(uuid,integer,uuid,integer) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '011-google-credential-lifecycle')) {
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.stage_google_replacement(uuid,integer,uuid,text,text,text,jsonb,uuid,text,integer),
        cc.read_google_credential_management(uuid,integer),
        cc.activate_google_replacement(uuid,integer,uuid,text,text,integer,jsonb,uuid),
        cc.rotate_google_credential_key(uuid,integer,text,integer,uuid,jsonb,uuid),
        cc.disconnect_google_credential(uuid,integer,text,integer,uuid,uuid) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '010-google-capability-health')) {
      await client.query(`GRANT EXECUTE ON FUNCTION cc.read_google_health(uuid,integer),
        cc.claim_google_health(uuid,integer,text,integer,uuid,jsonb,uuid),
        cc.finish_google_health(uuid,integer,text,integer,uuid,jsonb,jsonb) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '009-customer-settings')) {
      await client.query(`GRANT EXECUTE ON FUNCTION cc.read_customer_settings(uuid,integer),
        cc.save_customer_settings(uuid,integer,text,integer,uuid,jsonb,uuid),
        cc.read_customer_settings_receipt(uuid,integer,uuid) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '007-google-connection')) {
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.expire_google_candidates(uuid),
        cc.stage_google_credential(uuid,integer,uuid,text,text,text,jsonb,uuid),
        cc.finish_google_candidate(uuid,integer,uuid,text,jsonb,text,uuid),
        cc.read_google_candidate(uuid,integer,uuid,text),
        cc.confirm_google_customer(uuid,integer,uuid,text,text,jsonb,uuid),
        cc.read_google_connection(uuid,integer),
        cc.read_google_drive_settings(uuid,integer),
        cc.save_google_drive_settings(uuid,integer,text,text,uuid) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '016-device-inventory')) {
      await client.query(`GRANT SELECT ON cc.devices, cc.device_sync_state TO ${role};
        GRANT EXECUTE ON FUNCTION cc.entity_job_reader(uuid,integer,text),
        cc.read_device_sync(uuid,integer),
        cc.upsert_devices(text,jsonb,timestamptz,text),
        cc.upsert_device_batteries(text,jsonb),
        cc.soft_delete_devices(${migrations.some(({ id }) => id === '023-device-removal-fence') ? 'text,jsonb,timestamptz' : 'text,jsonb'}),
        cc.read_device_records(text,jsonb),
        cc.page_device_records(text,text,integer) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '017-jobs')) {
      // The four-argument job_visible form stays until 085 drops it (S3 design SC12).
      const jobVisible = migrations.some(
        ({ id }) => id === '085-job-visible-drop',
      )
        ? ''
        : 'cc.job_visible(uuid,integer,text,uuid),\n        ';
      await client.query(`GRANT SELECT ON cc.jobs, cc.job_activity_seen, cc.job_publications TO ${role};
        GRANT EXECUTE ON FUNCTION ${jobVisible}cc.record_job_change(uuid,boolean,jsonb,jsonb,integer),
        cc.read_job_publications(text,integer),
        cc.complete_job_publications(text,jsonb),
        cc.job_reader(uuid,integer),
        cc.read_google_drive_access(uuid,integer),
        cc.record_job_activity_seen(uuid,integer) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '017-device-file-jobs')) {
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.device_export_credential(uuid,integer,text,integer) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '018-device-write-access')) {
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.device_writer(uuid,integer),
        cc.device_write_credential(uuid,integer,text,integer) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '019-user-inventory')) {
      await client.query(
        `GRANT SELECT ON cc.users, cc.user_sync_state, cc.user_attribute_categories TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '020-user-sync')) {
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.user_sync_projection(text),
        cc.upsert_users(text,jsonb,timestamptz),
        cc.soft_delete_users(text,jsonb,timestamptz),
        cc.read_user_records(text,jsonb),
        cc.page_user_records(text,text,integer) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '021-user-api')) {
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.read_user_sync(uuid,integer),
        cc.read_user_attribute_categories(uuid,integer),
        cc.replace_user_attribute_categories(uuid,integer,text,jsonb,timestamptz),
        cc.user_read_credential(uuid,integer,text,integer),
        cc.user_attribute_values(jsonb),
        cc.user_attribute_numbers(jsonb),
        cc.user_attribute_number(text),
        cc.user_attribute_has_value(jsonb) TO ${role}`);
    }
    if (
      migrations.some(({ id }) => id === '028-user-attribute-preview-routes')
    ) {
      // Slice 5 removal C: the preview tables and their readers left in 063. The writer gate keeps
      // its released grant for the value and category plan writers.
      await client.query(
        `GRANT EXECUTE ON FUNCTION cc.user_attribute_writer(uuid,integer) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '031-job-batches')) {
      await client.query(
        `GRANT EXECUTE ON FUNCTION cc.job_settings(text,integer) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '035-job-settings')) {
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.read_job_settings(uuid,integer,integer),
        cc.save_job_settings(uuid,integer,text,integer,uuid,jsonb,uuid),
        cc.read_job_settings_receipt(uuid,integer,uuid) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '036-job-detail')) {
      // The read cache of addendum section 10.1. The application role reads the detail rows. Only
      // the loader functions write the detail table, so it holds no INSERT, UPDATE, or DELETE
      // grant (section 10.2).
      await client.query(`GRANT SELECT ON cc.job_detail_items, cc.job_detail_loads,
        cc.job_detail_reads TO ${role};
        GRANT EXECUTE ON FUNCTION
        cc.finish_job_detail_load(uuid),
        cc.expire_job_details() TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '039-ou-scoped-access')) {
      // The hierarchy and scope reads of the access pages, the six definition tables of the save
      // answers, and the thirteen calls of the API and the worker. The publish, the recompute, the
      // save helpers, and every row rule stay private to their SECURITY DEFINER callers (scope
      // item 9 of S1-B1 and S1-B4). The runtime role holds no write on any table, and no grant on
      // cc.access_definition_changes.
      await client.query(`GRANT SELECT ON cc.org_units, cc.org_unit_hierarchy, cc.access_scope_paths,
        cc.asset_actions, cc.access_roles, cc.access_role_actions, cc.org_unit_collections,
        cc.org_unit_collection_entries, cc.access_assignments TO ${role};
        GRANT EXECUTE ON FUNCTION cc.asset_coverage(uuid,integer,text),
        cc.asset_covers_domain(uuid,integer,text),
        cc.access_connection(uuid,integer,text),
        cc.org_unit_refresh_credential(uuid,integer,text,integer),
        cc.refresh_org_units(uuid,integer,text,integer,jsonb,text,uuid),
        cc.entity_read_scope(uuid,integer,text),
        cc.create_access_role(uuid,integer,text,text[],uuid),
        cc.save_access_role(uuid,integer,uuid,integer,text,text[],uuid),
        cc.delete_access_role(uuid,integer,uuid,integer,uuid),
        cc.create_org_unit_collection(uuid,integer,text,jsonb,uuid),
        cc.save_org_unit_collection(uuid,integer,uuid,integer,text,jsonb,uuid),
        cc.delete_org_unit_collection(uuid,integer,uuid,integer,uuid),
        cc.create_access_assignment(uuid,integer,uuid,uuid,uuid,uuid),
        cc.delete_access_assignment(uuid,integer,uuid,uuid) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '040-job-executions')) {
      // Design 4.2 to 4.4 and section 14 slice 10a. The runtime role calls the seven state
      // functions of the new execution model, and it reads the three state tables of a job that
      // `cc.job_visible` admits. Every write still goes through a function: the role holds no
      // INSERT, UPDATE, or DELETE on any table. `cc.job_schedules` stays private. Migration 090
      // adds the last three counts of both finish functions and drops each earlier signature.
      const counts = migrations.some(({ id }) => id === '090-result-counts')
        ? ',integer,integer,integer'
        : '';
      await client.query(`GRANT SELECT ON cc.job_executions, cc.job_execution_steps,
        cc.job_execution_batches TO ${role};
        GRANT EXECUTE ON FUNCTION
        cc.create_job_execution(text,uuid,text,text,text[]),
        cc.start_job_execution_step(text,uuid,text,integer[]),
        cc.claim_job_execution_batch(text,uuid,text,integer,integer),
        cc.finish_job_execution_batch(text,uuid,text,integer,integer,text,integer,integer,integer,text[]${counts}),
        cc.finish_job_execution_step(text,uuid,text,text),
        cc.set_job_execution_awaiting(text,uuid,boolean),
        cc.finalize_job_execution(text,uuid,text,integer,integer,text,integer${counts}) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '041-job-execution-read')) {
      // Design 6.2 step 7 and slice 4 ruling 9. The runtime role reads one execution and its step
      // states through the function. It reads the three state tables directly since slice 10a,
      // which holds the grant above; `cc.job_schedules` stays private.
      await client.query(
        `GRANT EXECUTE ON FUNCTION cc.read_job_execution(text,uuid) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '042-job-start-cancel')) {
      // Design 6.2 steps 0 and 4 and 6.5. The runtime role creates a job row and records a cancel
      // request on its latest execution through these two functions. It holds no direct grant on
      // cc.jobs or cc.job_executions. The frame releases a failed batch claim through one function
      // and takes the released claim back through the other, so the repeated Kestra attempt can run
      // the batch again (review round 1, R1).
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.create_job(uuid,integer,text,uuid,text,text,integer,text[],uuid,integer,text),
        cc.request_job_execution_cancel(uuid,integer,text,text,uuid),
        cc.release_job_execution_batch(text,uuid,text,integer,integer),
        cc.recover_job_execution_batch(text,uuid,text,integer,integer) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '046-full-sync-jobs')) {
      // Design 7.2. The API starts a full sync through its admission function, and the worker
      // records the cache state row, pages the cached entity IDs for the removal aggregate, and
      // reads the two state answers. The projections replace the released definitions.
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.create_full_sync_job(uuid,integer,text,uuid,text,text,uuid,integer),
        cc.begin_job_execution(text,uuid,text,text,text[]),
        cc.claim_job_execution_single(text,uuid,text,integer,uuid),
        cc.release_job_execution_single(text,uuid,text,integer,uuid),
        cc.record_full_sync(text,uuid,timestamptz,text),
        cc.page_cached_entity_ids(text,text,timestamptz,text,integer),
        cc.apply_full_sync_removals(text,uuid,text,integer,text,jsonb,timestamptz,integer),
        cc.apply_full_sync_batteries(text,uuid,text,integer,jsonb,jsonb),
        cc.read_device_batteries(text,jsonb),
        cc.read_job_execution_slices(text,uuid,text),
        cc.device_sync_projection(text),
        cc.user_sync_projection(text) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '052-directory-sync-jobs')) {
      // Design 7.2. The worker applies one complete OrgUnit tree through the released publish. The
      // type row is data, so the runtime role holds no grant on `cc.job_type_kinds`.
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.org_unit_tree_fingerprint(text),
        cc.apply_org_unit_sync(text,uuid,jsonb,timestamptz,text) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '055-user-schema-sync-jobs')) {
      // Design 7.2. The worker applies one complete user schema category listing. The type row is
      // data, so the runtime role holds no grant on `cc.job_type_kinds`. The confirm replacement
      // keeps its released grants.
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.user_attribute_category_fingerprint(text),
        cc.apply_user_schema_sync(text,uuid,jsonb,timestamptz,text) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '059-entity-held')) {
      // Design section 2.5 and the 2026-12-17 ruling. The runtime role reads held execution state
      // for its grid pages. It holds no direct SELECT on cc.jobs or the execution tables.
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.entity_held_executions(text,text[],text) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '058-import-apply-jobs')) {
      // Design section 14 slice 9c and scope item 3. The runtime role locks an import plan, writes
      // the executed plan row with its apply job, and reads the import job with its apply job. The
      // job type row and the plan table take no direct grant. `cc.read_import_job` replaces the 9b
      // function and keeps its EXECUTE grant through CREATE OR REPLACE. Migration 092 adds the type
      // of the validation as the last argument and drops each earlier signature.
      const importType = migrations.some(
        ({ id }) => id === '092-user-import-jobs',
      )
        ? ',text'
        : '';
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.lock_import_plan(uuid,integer,text,uuid,uuid,integer,text[]${importType}),
        cc.execute_import_plan(uuid,integer,text,uuid,uuid,integer,text[],uuid${importType}),
        cc.read_import_job(uuid,integer,text,text${importType}) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '043-sync-by-id-jobs')) {
      // Design 7.2. The API filters a refresh selection by read coverage before it starts a job, and
      // the worker opens the Google credential of its execution generation. The grid banner reads
      // the running state. The runtime role holds no direct grant on any new table.
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.sync_job_targets(uuid,integer,text,text,jsonb),
        cc.job_google_credential(text,uuid),
        cc.sync_jobs_running(text,text),
        cc.job_execution_failure(text,uuid) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '044-device-job-steps')) {
      // Design 6.2 steps 2, 2a, 2b, and 8 and slice 6a scope items 3, 7, and 9. The runtime role
      // reads the connection of one round, applies one verified batch to the EntityCache, and links
      // the confirmed preview to its job. It holds no direct grant on cc.devices or on the preview
      // tables, and every call is SECURITY DEFINER with the fixed search path.
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.read_job_step_connection(text,uuid),
        cc.apply_device_job_values(text,uuid,integer,jsonb) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '046-export-jobs')) {
      // Design 6.2 step 0, slice 9a scope items 5 and 7. The runtime role admits one export job,
      // records its cancel (with the Sheet refusal), reads one execution for the file route, and
      // removes an accepted row that a definite start refusal left (owner answer 3). The export
      // type row is data, so the runtime role holds no grant on `cc.job_type_kinds`.
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.create_export_job(uuid,integer,text,uuid,text,text,text,text,text[],jsonb,uuid,text,integer),
        cc.read_export_execution(uuid,integer,text,text,integer),
        cc.abandon_job(uuid,integer,text,uuid) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '047-job-execution-detail')) {
      // The item load of the new execution model (design section 9, rule J17, slice 10b). Only the
      // two SECURITY DEFINER functions write the load rows and the item rows, so the runtime role
      // takes no table grant. `cc.expire_job_details` keeps the 036 grant through CREATE OR REPLACE.
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.begin_execution_detail_load(text,uuid,text[]),
        cc.replace_execution_detail_batch(uuid,uuid,integer,text,jsonb) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '046-job-schedules')) {
      // Design section 14 slice 11a. The runtime role reads the customer time zone, saves it as a
      // platform administrator, and reads and writes one job schedule through the functions. It
      // holds no direct grant on either new table and no grant on the SQL answer helper.
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.read_customer_time_zone(uuid,integer),
        cc.save_customer_time_zone(uuid,integer,text,integer,uuid,text,uuid),
        cc.job_schedule_customer(uuid,integer),
        cc.job_schedule_time_zone(uuid,integer),
        cc.read_job_schedule(uuid,integer,text,text),
        cc.create_job_schedule(uuid,integer,text,text,uuid,text,smallint[],integer,text,smallint,text,time,text,date,date),
        cc.change_job_schedule(uuid,integer,text,text,uuid,text,smallint[],integer,text,smallint,text,time,text,date,date),
        cc.set_job_schedule_enabled(uuid,integer,text,text,boolean,uuid),
        cc.delete_job_schedule(uuid,integer,text,text,uuid) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '048-user-write-jobs')) {
      // Design 6.2 steps 2b and 8 and Rulings 3 to 8. The runtime role applies one verified category
      // item to the EntityCache and runs the two halves of the plan confirmation. The type row is
      // data, so the runtime role holds no grant on `cc.job_type_kinds`, and every call is SECURITY
      // DEFINER with the fixed search path.
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.read_category_plan_base(uuid,integer),
        cc.apply_user_category_job(text,uuid,integer,jsonb),
        cc.begin_user_category_confirm(uuid,integer,text,integer,uuid,jsonb,boolean,boolean),
        cc.finish_user_category_confirm(uuid,integer,text,uuid,text) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '050-job-schedule-runs')) {
      // Slice 11b Rulings 1, 2, 4, 7, 8, and 11. The worker gate claims one schedule trigger, the
      // worker `begin` reads the revalidated run, and the API startup ensures the two system
      // schedules. The runtime role holds no direct grant on `cc.job_schedules` or the reserved
      // principal, and every function is SECURITY DEFINER with the fixed search path.
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.claim_job_schedule_run(text,uuid,uuid,text,timestamptz),
        cc.ensure_system_schedules(integer),
        cc.lock_job_schedule_flow(text,uuid),
        cc.begin_job_execution(text,uuid,text,text,text[]),
        cc.change_job_schedule(uuid,integer,text,text,uuid,text,smallint[],integer,text,smallint,text,time,text,date,date),
        cc.set_job_schedule_enabled(uuid,integer,text,text,boolean,uuid),
        cc.delete_job_schedule(uuid,integer,text,text,uuid) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '051-user-value-jobs')) {
      // Design 6.2 steps 2b and 8 and Rulings 1 to 7. The runtime role reads the value preview base,
      // applies the verified users of one value batch to the EntityCache, and runs the two halves
      // of the value confirmation. The type row is data, so the runtime role holds no grant on
      // `cc.job_type_kinds`, and every call is SECURITY DEFINER with the fixed search path.
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.read_user_value_preview_base(uuid,integer),
        cc.apply_user_attribute_job_values(text,uuid,integer,jsonb),
        cc.begin_user_value_confirm(uuid,integer,text,integer,uuid,jsonb,boolean,boolean,boolean),
        cc.finish_user_value_confirm(uuid,integer,text,uuid,boolean) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '053-import-validation-jobs')) {
      // Design section 14 slice 9b and scope items 5 and 7. The runtime role reads the import job
      // and cancels its plan through the functions. The plan table and the type row take no direct
      // grant. The two replaced execution functions keep the grant of 040. Migration 092 adds the
      // type of the validation as the last argument and drops each earlier signature.
      const importType = migrations.some(
        ({ id }) => id === '092-user-import-jobs',
      )
        ? ',text'
        : '';
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.read_import_job(uuid,integer,text,text${importType}),
        cc.cancel_import_plan(uuid,integer,text,uuid,uuid,integer${importType}) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '054-device-preview-files')) {
      // Design 6.2 steps 2b and 8, slice 6c1. The runtime role opens one stateless device preview
      // and runs the two halves of its confirmation. Every preview row is a file, so the runtime
      // role holds no table grant, and every call is SECURITY DEFINER with the fixed search path.
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.open_device_preview(uuid,integer,text,text,integer),
        cc.begin_device_preview_confirm(uuid,integer,text,uuid,jsonb,boolean,text),
        cc.finish_device_preview_confirm(uuid,integer,text,uuid,jsonb) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '057-job-schedule-reads')) {
      // Slice 11c1 Ruling 4. The runtime role reads both schedule tables through plain joins, and
      // holds SELECT only. It formats the SCH display IDs with `cc.job_display_id`. The replaced
      // and new trigger functions keep EXECUTE only for the runtime role.
      await client.query(
        `GRANT SELECT ON cc.job_schedules, cc.job_schedule_skips TO ${role}`,
      );
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.job_display_id(text,bigint),
        cc.enforce_job_schedule_update(),
        cc.record_job_schedule_pause(),
        cc.job_schedule_changed(),
        cc.set_job_schedule_enabled(uuid,integer,text,text,boolean,uuid) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '064-poll-round-counts')) {
      // Jobs fix FX-3. Each command poll round records its counts on the open batch row, so the
      // jobs grid, the activity panel, and the executions list read the batch sums while the batch
      // stays open. The function is SECURITY DEFINER with the fixed search path, and the runtime
      // role holds no direct grant on the batch table. Migration 090 adds the last four counts.
      await client.query(`GRANT EXECUTE ON FUNCTION
        cc.record_job_execution_poll_round(text,uuid,text,integer,integer,integer,integer${migrations.some(({ id }) => id === '090-result-counts') ? ',integer,integer,integer,integer' : ''}) TO ${role}`);
    }
    if (migrations.some(({ id }) => id === '066-audit-permission')) {
      // Audit slice card 1. The Audit gate is SECURITY DEFINER with the fixed search path, so the
      // runtime role holds EXECUTE and no table grant. PUBLIC holds nothing.
      await client.query(
        `GRANT EXECUTE ON FUNCTION cc.audit_reader(uuid,integer) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '068-platform-actions')) {
      // Audit slice card 3. The security event writer is SECURITY DEFINER with the fixed search
      // path, so the runtime role holds EXECUTE on it and SELECT only on the event table. PUBLIC
      // holds nothing.
      await client.query(
        `GRANT EXECUTE ON FUNCTION cc.record_security_event(uuid,uuid,text,uuid,text) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '069-entity-job-index')) {
      // Audit slice card 4. The entity job index writer is SECURITY DEFINER with the fixed
      // search path, so the runtime role holds EXECUTE on it and no table grant on the index.
      // PUBLIC holds nothing.
      await client.query(
        `GRANT EXECUTE ON FUNCTION cc.record_entity_jobs(text,uuid,jsonb) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '074-audit-records-read')) {
      // Audit slice card 10. The Audit records read is SECURITY DEFINER with the fixed search
      // path, so the runtime role holds EXECUTE on it and no grant on the read tables. PUBLIC
      // holds nothing.
      await client.query(
        `GRANT EXECUTE ON FUNCTION cc.read_audit_records(uuid,integer,jsonb,jsonb,integer) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '075-report-job-types')) {
      // Audit slice card 12. Both report reads are SECURITY DEFINER with the fixed search path,
      // so the runtime role holds EXECUTE on them and no grant on the index table. PUBLIC holds
      // nothing.
      await client.query(
        `GRANT EXECUTE ON FUNCTION
          cc.read_entity_history(uuid,integer,text,text),
          cc.read_report_execution(uuid,integer,text,text,integer) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '076-job-send-admission')) {
      // Review round 1 of card t_d9c51c96. The worker admits each Google send under the shared
      // batch row locks; the runtime role holds EXECUTE on the function and nothing on its
      // table write path. PUBLIC holds nothing (the migration revokes it).
      await client.query(
        `GRANT EXECUTE ON FUNCTION
          cc.begin_job_execution_send(text,uuid,text,integer,integer) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '077-batch-scope-screen')) {
      // OU access S2-B1. The API role and the worker role both connect as the runtime role, so
      // it holds EXECUTE on the per-item scope screen. The screen is SECURITY DEFINER with the
      // fixed search path, and PUBLIC holds nothing (the migration revokes it).
      await client.query(
        `GRANT EXECUTE ON FUNCTION cc.screen_job_batch_scope(text,uuid,jsonb) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '084-job-visibility')) {
      // OU access S3-B3. The runtime role holds EXECUTE on the three job visibility functions
      // and nothing else new. Each is SECURITY DEFINER with the fixed search path, and PUBLIC
      // holds nothing (the migration revokes it). Migration 017 grants the four-argument
      // cc.job_visible only when the migration list lacks 085.
      await client.query(
        `GRANT EXECUTE ON FUNCTION
          cc.job_viewer(uuid,integer,text[]),
          cc.job_in_view(cc.job_viewer_state,uuid,text[]),
          cc.job_visible(uuid,integer,text,uuid,text[]) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '087-user-protection')) {
      // Users S4-B1. The runtime role alone executes the protected-account read. The function is
      // SECURITY DEFINER with the fixed search path, and PUBLIC holds nothing (the migration
      // revokes it).
      await client.query(
        `GRANT EXECUTE ON FUNCTION cc.user_protection(uuid,integer,jsonb) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '088-user-account-jobs')) {
      // Users S4-B2. The runtime role alone executes the account cache write and the account
      // confirmation pair, and it executes `cc.full_platform_administrator` for the action list
      // of S4-B4. Each function is SECURITY DEFINER with the fixed search path, and PUBLIC holds
      // nothing (the migration revokes it).
      await client.query(
        `GRANT EXECUTE ON FUNCTION
          cc.apply_user_account_job_values(text,uuid,integer,jsonb),
          cc.begin_user_account_confirm(uuid,integer,text,integer,uuid,jsonb,boolean,boolean,text),
          cc.finish_user_account_confirm(uuid,integer,text,uuid,boolean),
          cc.full_platform_administrator(uuid) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '089-user-password-reset')) {
      // Users S4-R1. The runtime role alone executes the six reset functions. It holds no right on
      // cc.user_password_resets and none on the helper cc.close_user_password_reset. Each function
      // is SECURITY DEFINER with the fixed search path, and PUBLIC holds nothing (the migration
      // revokes it).
      await client.query(
        `GRANT EXECUTE ON FUNCTION
          cc.begin_user_password_reset(uuid,integer,uuid,text,boolean,uuid),
          cc.admit_user_password_send(uuid,integer,uuid,jsonb),
          cc.settle_user_password_reset(uuid,text,text),
          cc.settle_lost_password_resets(),
          cc.read_user_password_reset(uuid,integer,uuid),
          cc.read_user_password_reset_job(uuid,integer,text,text) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '091-user-export-jobs')) {
      // Users S5-B2. The runtime role alone executes the user export, its execution read, and the
      // one file rule. Each function is SECURITY DEFINER with the fixed search path, and PUBLIC
      // holds nothing (the migration revokes it).
      await client.query(
        `GRANT EXECUTE ON FUNCTION
          cc.create_user_export_job(uuid,integer,text,uuid,jsonb,uuid,integer),
          cc.read_user_export_execution(uuid,integer,text,text,integer),
          cc.job_file_visible(uuid,integer,uuid) TO ${role}`,
      );
    }
    if (migrations.some(({ id }) => id === '094-job-end-check')) {
      // Jobs end check (R41 (c)). The runtime role alone executes the claim and the try record.
      // Both are SECURITY DEFINER with the fixed search path, and PUBLIC holds nothing (the
      // migration revokes it).
      await client.query(
        `GRANT EXECUTE ON FUNCTION
          cc.claim_open_executions(integer),
          cc.record_end_try(uuid,integer) TO ${role}`,
      );
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1::bigint)', [LOCK]);
  }
}

export async function checkReadiness(client, migrations) {
  try {
    await verifyConnection(client);
    migrations ??= await loadMigrations();
    const { rows } = await client.query(
      'SELECT id, checksum FROM cc.schema_migrations ORDER BY id',
    );
    return (
      rows.length === migrations.length &&
      migrations.every((migration) =>
        rows.some(
          (row) =>
            row.id === migration.id && row.checksum === migration.checksum,
        ),
      )
    );
  } catch {
    return false;
  }
}

// Only the installation operator calls this function with cluster administration credentials.
export async function provision(
  client,
  { application, kestra, only = 'both' },
) {
  if (!['both', 'application', 'kestra'].includes(only))
    throw new Error('Invalid provisioning scope.');
  const roles = [application.role, application.migrationRole, kestra.role];
  if (new Set(roles).size !== 3 || application.database === kestra.database) {
    throw new Error(
      'Application, migrator, and Kestra require distinct roles and databases.',
    );
  }
  roles.forEach(identifier);
  [application.database, kestra.database].forEach(identifier);
  await client.query('SET standard_conforming_strings = on');
  await client.query('SELECT pg_advisory_lock($1::bigint)', [LOCK]);
  try {
    const roleSettings = [
      ...(only !== 'kestra'
        ? [
            [application.role, application.password],
            [application.migrationRole, application.migrationPassword],
          ]
        : []),
      ...(only !== 'application' ? [[kestra.role, kestra.password]] : []),
    ];
    for (const [role, password] of roleSettings) {
      if (
        typeof password !== 'string' ||
        password.length < 16 ||
        password.includes('\0')
      )
        throw new Error('Database passwords require at least 16 characters.');
      const existing = await client.query(
        'SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = $1',
        [role],
      );
      if (existing.rows.some((row) => Object.values(row).some(Boolean)))
        throw new Error('Refusing to reuse an administration role.');
      if (!existing.rowCount)
        await client.query(`CREATE ROLE ${identifier(role)} LOGIN`);
      const memberships = await client.query(
        'SELECT 1 FROM pg_auth_members WHERE member = (SELECT oid FROM pg_roles WHERE rolname = $1)',
        [role],
      );
      if (memberships.rowCount)
        throw new Error('Database roles must not inherit other roles.');
      await client.query(
        `ALTER ROLE ${identifier(role)} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${literal(password)}`,
      );
    }
    const databases = [
      ...(only !== 'kestra'
        ? [[application.database, application.migrationRole, application.role]]
        : []),
      ...(only !== 'application'
        ? [[kestra.database, kestra.role, kestra.role]]
        : []),
    ];
    for (const [database, owner, runtime] of databases) {
      const existing = await client.query(
        'SELECT pg_get_userbyid(datdba) AS owner, pg_encoding_to_char(encoding) AS encoding FROM pg_database WHERE datname = $1',
        [database],
      );
      if (!existing.rowCount) {
        await client.query(
          `CREATE DATABASE ${identifier(database)} OWNER ${identifier(owner)} ENCODING 'UTF8' TEMPLATE template0`,
        );
      } else if (
        existing.rows[0].owner !== owner ||
        existing.rows[0].encoding !== 'UTF8'
      ) {
        throw new Error(
          'Existing database ownership or encoding differs from the installation contract.',
        );
      }
      await client.query(`REVOKE ALL ON DATABASE ${identifier(database)} FROM PUBLIC;
        GRANT CONNECT ON DATABASE ${identifier(database)} TO ${identifier(runtime)}`);
      const otherRoles = await client.query(
        'SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])',
        [roles.filter((role) => role !== owner && role !== runtime)],
      );
      if (otherRoles.rowCount)
        await client.query(
          `REVOKE ALL ON DATABASE ${identifier(database)} FROM ${otherRoles.rows.map((row) => identifier(row.rolname)).join(', ')}`,
        );
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1::bigint)', [LOCK]);
  }
}
