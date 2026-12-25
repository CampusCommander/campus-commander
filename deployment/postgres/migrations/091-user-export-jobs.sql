-- Users S5-B2: User Export, the three file job types of Google users, the user export, and the one
-- file rule for users and devices (design sections 4, 5, and 10).
--
-- The new action follows users:reset-password in the catalog and carries users:read only. No other
-- action includes it.

INSERT INTO cc.application_actions(action,scope_kinds)
  VALUES('users:export',ARRAY['platform']);
INSERT INTO cc.asset_actions(action,includes,whole_domain)
  VALUES('users:export',ARRAY['users:read'],false);

-- The 087 body with the 091 catalog order. Only the order array changes: the new action sits
-- between users:reset-password and jobs:read.
CREATE OR REPLACE FUNCTION cc.access_role_answer(p_role uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object('roleId',r.role_id,'name',r.name,'builtin',r.builtin,
    'revision',r.revision,
    'permissions',COALESCE((SELECT jsonb_agg(ra.action ORDER BY array_position(
      ARRAY['devices:read','devices:write','devices:deprovision','devices:bulk-actions',
        'devices:commands','devices:wipe','devices:status','devices:export','users:read',
        'users:schema-manage','users:write','users:bulk-actions','users:reset-password',
        'users:export','jobs:read','jobs:manage']::text[],
      ra.action))
      FROM cc.access_role_actions ra WHERE ra.role_id=r.role_id),'[]'::jsonb))
  FROM cc.access_roles r WHERE r.role_id=p_role;
$$;

-- The 088 lists of types and kinds with the three file types of Google users.
ALTER TABLE cc.jobs DROP CONSTRAINT jobs_type_check;
ALTER TABLE cc.jobs ADD CONSTRAINT jobs_type_check CHECK(type IN ('deviceUpdate','deviceStatus',
  'deviceCommand','deviceImportApply','deviceImportValidate','deviceExport','deviceSync',
  'deviceFullSync','userSync','userFullSync','orgUnitSync','userSchemaSync','userSchemaChange',
  'userAttributeUpdate','deviceChangeReport','userChangeReport',
  'userAccountAction','userPasswordReset',
  'userExport','userImportValidate','userImportApply'));
ALTER TABLE cc.jobs DROP CONSTRAINT jobs_kind_check;
ALTER TABLE cc.jobs ADD CONSTRAINT jobs_kind_check CHECK(kind IN ('inventory-refresh',
  'device-update','device-command','device-status','device-export','device-import',
  'user-schema-change','user-attribute-update','device-import-apply','change-report',
  'user-account-action','user-password-reset',
  'user-export','user-import','user-import-apply'));

-- The 017 check of the file kinds and the rows scope has no name, so its text finds it. The migration
-- stops when the text finds no check or more than one, so no old rule stays beside the new one.
DO $$
DECLARE names name[];
BEGIN
  SELECT array_agg(c.conname) INTO names FROM pg_constraint c
    WHERE c.conrelid='cc.jobs'::regclass AND c.contype='c' AND
      pg_get_constraintdef(c.oid) LIKE '%device-export%device-import%) = (scope_kind = ''rows''%';
  IF cardinality(names) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'The migration needs exactly one rows scope check of 017.';
  END IF;
  EXECUTE format('ALTER TABLE cc.jobs DROP CONSTRAINT %I',names[1]);
END;
$$;
ALTER TABLE cc.jobs ADD CONSTRAINT jobs_rows_scope CHECK(
  (kind IN ('device-export','device-import','user-export','user-import'))=(scope_kind='rows'));

-- Design section 4: the three rows copy the device rows with the user actions. The prefixes and
-- their number sequences exist, so devices and users share the numbers of each prefix.
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action,coverage_any_actions,requires_write_capable,coverage_all_actions,
  audit_entity_type)
  VALUES('userExport','user-export','user','EXP','cc.job_number_exp',
    ARRAY['users:export'],'jobs:manage','users:export',NULL,false,
    ARRAY['users:read','users:bulk-actions','users:export'],NULL),
  ('userImportValidate','user-import','user','IMP','cc.job_number_imp',
    ARRAY['users:read','users:write','users:bulk-actions'],'jobs:manage',NULL,NULL,false,NULL,NULL),
  ('userImportApply','user-import-apply','user','CHG','cc.job_number_chg',
    ARRAY['users:read','users:write','users:bulk-actions'],'jobs:manage',NULL,NULL,false,NULL,'user');

-- The 081 body. Only the list of the kinds with the rows scope changes.
CREATE OR REPLACE FUNCTION cc.create_job(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_type text,p_workflow text,p_target_count integer,p_target_paths text[],p_correlation uuid,
  p_installer_concurrency integer,p_action text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job_type cc.job_type_kinds; settings jsonb; connection cc.google_connection;
  created cc.jobs; number bigint; coverage text;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR p_type IS NULL OR
      p_workflow IS NULL OR p_correlation IS NULL OR p_version<1 OR
      (p_target_count IS NOT NULL AND p_target_count NOT BETWEEN 1 AND 100000) OR
      (p_target_paths IS NOT NULL AND
        (SELECT COALESCE(bool_or(t IS NULL),false) FROM unnest(p_target_paths) t)) OR
      (p_installer_concurrency IS NOT NULL AND p_installer_concurrency NOT BETWEEN 1 AND 64) OR
      (p_action IS NOT NULL AND (p_action !~ '^[a-z][a-z-]{0,63}$' OR octet_length(p_action)>64)) THEN
    RAISE EXCEPTION 'The job request is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
      DETAIL='permission-changed';
  END IF;
  SELECT * INTO job_type FROM cc.job_type_kinds t WHERE t.type=p_type;
  IF job_type.type IS NULL THEN
    RAISE EXCEPTION 'The job type is not available.' USING ERRCODE='22023',
      DETAIL='job-type-unavailable';
  END IF;
  IF job_type.coverage_any_actions IS NOT NULL THEN
    IF NOT EXISTS(
      SELECT 1 FROM unnest(job_type.coverage_any_actions) AS listed(action)
      WHERE CASE
        WHEN EXISTS(SELECT 1 FROM cc.asset_actions a WHERE a.action=listed.action) THEN
          COALESCE(cc.asset_coverage(p_actor,p_version,listed.action) IN ('all','scoped'),false)
        ELSE EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
          g.action=listed.action AND (g.scope='{"kind":"platform"}'::jsonb OR
          (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))
      END
    ) THEN
      RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
        DETAIL='permission-changed';
    END IF;
  ELSIF job_type.coverage_action IS NOT NULL THEN
    coverage:=cc.asset_coverage(p_actor,p_version,job_type.coverage_action);
    IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
      RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
        DETAIL='permission-changed';
    END IF;
  ELSIF NOT cc.actions_held(p_actor,p_version,p_customer,job_type.start_permissions) THEN
    RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
      DETAIL='permission-changed';
  END IF;
  SELECT * INTO connection FROM cc.google_connection c
    WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF connection.generation IS NULL THEN
    RAISE EXCEPTION 'The customer does not exist.' USING ERRCODE='22023';
  END IF;
  IF job_type.coverage_action IS NOT NULL THEN
    connection:=cc.entity_job_reader(p_actor,p_version,job_type.entity_type);
    IF connection.customer_id IS DISTINCT FROM p_customer OR connection.active IS NOT TRUE THEN
      RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
    END IF;
  END IF;
  settings:=cc.job_settings(p_customer,p_installer_concurrency);
  number:=nextval(job_type.number_sequence);
  INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,requested_by,
    generation,target_count,target_org_unit_paths,correlation_id,batch_size,type,workflow,
    config_path,action)
  VALUES(p_job,cc.job_display_id(job_type.display_prefix,number),p_customer,job_type.kind,
    CASE WHEN job_type.kind IN ('device-export','device-import','user-export','user-import') THEN 'rows'
      WHEN p_target_count IS NULL THEN 'all-devices' ELSE 'devices' END,job_type.entity_type,
    'accepted',p_actor,connection.generation,p_target_count,p_target_paths,p_correlation,
    (settings->>'jobBatchSize')::integer,p_type,p_workflow,p_job::text||'/jobConfig.json',p_action)
  RETURNING * INTO created;
  PERFORM cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('jobId',created.job_id,'displayId',created.display_id,
    'batchSize',created.batch_size,
    'createdAt',to_char(created.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'batchConcurrency',(settings->>'batchConcurrency')::integer);
END;
$$;

-- Design section 5: the export of selected users. Its model is `cc.create_export_job` of 083. One
-- rule differs: the left-out count holds only the users that the person reads and cannot export. A
-- hidden, an unknown, and a removed user is neither kept nor counted, so no answer tells one from
-- another. The function stores no purpose, no sort, and no column.
CREATE FUNCTION cc.create_user_export_job(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_users jsonb,p_correlation uuid,p_installer_concurrency integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; read_coverage text; bulk_coverage text;
  export_coverage text; kept jsonb; kept_count integer; omitted_count integer; creation jsonb;
  created cc.jobs; target_paths text[]; recorded jsonb;
BEGIN
  -- Every input holds a value of its domain, or the call rejects before any lock or write.
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
    p_correlation IS NULL OR
    p_users IS NULL OR jsonb_typeof(p_users)<>'array' OR jsonb_array_length(p_users)>50000 OR
    (p_installer_concurrency IS NOT NULL AND p_installer_concurrency NOT BETWEEN 1 AND 64) THEN
    RAISE EXCEPTION 'The user export request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Each target is a user ID, once, in grid order.
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_users) e
      WHERE jsonb_typeof(e.value)<>'string' OR char_length(e.value #>> '{}') NOT BETWEEN 1 AND 128) OR
    (SELECT count(DISTINCT e.value) FROM jsonb_array_elements(p_users) e)<>jsonb_array_length(p_users) THEN
    RAISE EXCEPTION 'The user export targets are invalid.' USING ERRCODE='22023';
  END IF;
  -- The global access lock comes first, so an access change cannot commit between the checks and the
  -- insert. The connection row locks next.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO connection FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF connection.customer_id IS NULL THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  -- The principal check runs before the coverage answer, so the coverage function never raises its
  -- version text here.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  read_coverage:=cc.asset_coverage(p_actor,p_version,'users:read');
  bulk_coverage:=cc.asset_coverage(p_actor,p_version,'users:bulk-actions');
  export_coverage:=cc.asset_coverage(p_actor,p_version,'users:export');
  IF read_coverage IS NULL OR read_coverage NOT IN ('all','scoped') OR
    bulk_coverage IS NULL OR bulk_coverage NOT IN ('all','scoped') OR
    export_coverage IS NULL OR export_coverage NOT IN ('all','scoped') THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- One statement reads the live users inside the read access and keeps the ones inside the two
  -- other permissions too. The kept list stays in grid order, and the paths of no other user leave
  -- this statement. MATERIALIZED tests each user once. Without it, each aggregate repeats the test
  -- while this function holds the access lock.
  WITH readable AS MATERIALIZED (
    SELECT u.user_id,u.org_unit_path,e.ordinal,
      (bulk_coverage='all' OR EXISTS(SELECT 1 FROM cc.access_scope_paths s
        WHERE s.principal_id=p_actor AND s.action='users:bulk-actions' AND
          s.org_unit_path=u.org_unit_path))
      AND (export_coverage='all' OR EXISTS(SELECT 1 FROM cc.access_scope_paths s
        WHERE s.principal_id=p_actor AND s.action='users:export' AND
          s.org_unit_path=u.org_unit_path)) AS exported
    FROM jsonb_array_elements_text(p_users) WITH ORDINALITY e(user_id,ordinal)
    JOIN cc.users u ON u.customer_id=p_customer AND u.user_id=e.user_id
    WHERE u.removed_at IS NULL
      AND (read_coverage='all' OR EXISTS(SELECT 1 FROM cc.access_scope_paths s
        WHERE s.principal_id=p_actor AND s.action='users:read' AND
          s.org_unit_path=u.org_unit_path))
  )
  SELECT
    COALESCE(jsonb_agg(r.user_id ORDER BY r.ordinal) FILTER (WHERE r.exported),'[]'::jsonb),
    count(*) FILTER (WHERE r.exported),count(*) FILTER (WHERE NOT r.exported),
    array_agg(DISTINCT r.org_unit_path) FILTER (WHERE r.exported),
    COALESCE(jsonb_object_agg(r.user_id,jsonb_build_object('orgUnitPath',r.org_unit_path))
      FILTER (WHERE r.exported),'{}'::jsonb)
  INTO kept,kept_count,omitted_count,target_paths,recorded
  FROM readable r;
  -- `cc.create_job` holds the principal, coverage, and connection rules and writes the publication.
  -- Its target count starts at 1, so an empty kept list passes null.
  creation:=cc.create_job(p_actor,p_version,p_customer,p_job,'userExport','job_execution',
    NULLIF(kept_count,0),target_paths,p_correlation,p_installer_concurrency,'export-users');
  -- An empty export keeps the `rows` scope with a zero count.
  IF kept_count=0 THEN
    UPDATE cc.jobs j SET target_count=0 WHERE j.job_id=p_job;
  END IF;
  SELECT * INTO created FROM cc.jobs j WHERE j.job_id=p_job;
  RETURN jsonb_build_object('outcome','created',
    'receipt',jsonb_build_object('jobId',created.job_id,'displayId',created.display_id,
      'status','accepted','rows',created.target_count,'omittedCount',omitted_count),
    'users',kept,
    'recorded',recorded,
    'batchSize',(creation->>'batchSize')::integer,'createdAt',creation->>'createdAt',
    'batchConcurrency',(creation->>'batchConcurrency')::integer);
END;
$$;
REVOKE ALL ON FUNCTION cc.create_user_export_job(uuid,integer,text,uuid,jsonb,uuid,integer) FROM PUBLIC;

-- Design section 10: the one file rule of users and devices. A file shows each entity of the job, so
-- job access alone is not enough. The function reads each fact of the job from its row, so no caller
-- passes one.
--
-- The job access test comes first. It answers false for a disabled person and for an old permission
-- version, so the coverage call never raises its version text here.
CREATE FUNCTION cc.job_file_visible(p_actor uuid,p_version integer,p_job uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; read_action text; coverage text;
BEGIN
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.deleted_at IS NULL;
  IF job.job_id IS NULL OR NOT cc.job_visible(p_actor,p_version,job.customer_id,job.requested_by,
      job.target_org_unit_paths) THEN
    RETURN false;
  END IF;
  read_action:=CASE job.entity_type WHEN 'user' THEN 'users:read' WHEN 'device' THEN 'devices:read' END;
  IF read_action IS NULL THEN RETURN false; END IF;
  -- Each person needs the read action, the requester too.
  coverage:=cc.asset_coverage(p_actor,p_version,read_action);
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN RETURN false; END IF;
  -- The OrgUnits of the job do not matter for the requester, because a run of the requester writes
  -- only what the requester read. One case differs: a schedule of another person runs a device export
  -- with the access of that other person, and the requester gets the file of that run too.
  IF job.requested_by=p_actor THEN RETURN true; END IF;
  -- A job without target OrgUnits names no place, so its file needs the whole domain.
  IF job.target_org_unit_paths IS NULL OR cardinality(job.target_org_unit_paths)=0 THEN
    RETURN cc.asset_covers_domain(p_actor,p_version,read_action);
  END IF;
  -- Several assignments together can hold the read action for the target OrgUnits.
  RETURN coverage='all' OR NOT EXISTS(
    SELECT 1 FROM unnest(job.target_org_unit_paths) AS target(path)
    WHERE NOT EXISTS(SELECT 1 FROM cc.access_scope_paths s
      WHERE s.principal_id=p_actor AND s.action=read_action AND s.org_unit_path=target.path));
END;
$$;
REVOKE ALL ON FUNCTION cc.job_file_visible(uuid,integer,uuid) FROM PUBLIC;

-- The 084 body. Only the visibility test changes: the file rule replaces the job access test.
CREATE OR REPLACE FUNCTION cc.read_export_execution(p_actor uuid,p_version integer,p_customer text,
  p_display_id text,p_number integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR
      (p_number IS NOT NULL AND p_number<1) THEN
    RAISE EXCEPTION 'The export read is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.customer_id=p_customer AND j.display_id=p_display_id
    AND j.deleted_at IS NULL AND j.kind='device-export' AND j.type IS NOT NULL;
  IF job.job_id IS NULL OR NOT cc.job_file_visible(p_actor,p_version,job.job_id) THEN
    RETURN NULL;
  END IF;
  IF p_number IS NULL THEN
    SELECT * INTO execution FROM cc.job_executions e WHERE e.job_id=job.job_id
      ORDER BY e.number DESC LIMIT 1;
  ELSE
    SELECT * INTO execution FROM cc.job_executions e WHERE e.job_id=job.job_id AND
      e.number=p_number;
  END IF;
  RETURN jsonb_build_object('jobId',job.job_id,
    'visible',true,
    -- The folder of the job in the job file store. The file route joins it with the execution ID
    -- through `exportPath` (libs/job-files, design 5.1).
    'folder',job.job_id::text,
    'execution',CASE WHEN execution.execution_id IS NULL THEN NULL ELSE
      jsonb_build_object('number',execution.number,'executionId',execution.execution_id,
        'status',execution.status) END);
END;
$$;

-- The same read for a user export. Devices and users share the numbers of the prefix `EXP`, so each
-- function finds its own kind only.
CREATE FUNCTION cc.read_user_export_execution(p_actor uuid,p_version integer,p_customer text,
  p_display_id text,p_number integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR
      (p_number IS NOT NULL AND p_number<1) THEN
    RAISE EXCEPTION 'The user export read is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.customer_id=p_customer AND j.display_id=p_display_id
    AND j.deleted_at IS NULL AND j.kind='user-export' AND j.type IS NOT NULL;
  IF job.job_id IS NULL OR NOT cc.job_file_visible(p_actor,p_version,job.job_id) THEN
    RETURN NULL;
  END IF;
  IF p_number IS NULL THEN
    SELECT * INTO execution FROM cc.job_executions e WHERE e.job_id=job.job_id
      ORDER BY e.number DESC LIMIT 1;
  ELSE
    SELECT * INTO execution FROM cc.job_executions e WHERE e.job_id=job.job_id AND
      e.number=p_number;
  END IF;
  RETURN jsonb_build_object('jobId',job.job_id,
    'visible',true,
    'folder',job.job_id::text,
    'execution',CASE WHEN execution.execution_id IS NULL THEN NULL ELSE
      jsonb_build_object('number',execution.number,'executionId',execution.execution_id,
        'status',execution.status) END);
END;
$$;
REVOKE ALL ON FUNCTION cc.read_user_export_execution(uuid,integer,text,text,integer) FROM PUBLIC;
