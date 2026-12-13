-- The export family of the job execution design (sections 2.3 decision F, 4.1, 5.1, 5.6, 5.7, 7.1,
-- 7.2 row `deviceExport`, 10, and 14 slice 9a). Exports keep their file in the known job folder so
-- the job links to it (owner decision F). The type row carries its kind, prefix, number sequence,
-- and coverage action, so neither `cc.create_job` nor `cc.request_job_execution_cancel` holds a
-- per-type branch (eng-lead ruling 2026-12-12, family slices item 1).
-- `cc.create_export_job` copies the admission of `cc.create_device_export_job`
-- (039-ou-scoped-access.sql:1897-2001) and then calls the merged `cc.create_job`, so the new-model
-- job row keeps every rule that the family slices added. The old function, its two tables, and the
-- old export worker stay until part 9d; this card writes no row of them.
-- `cc.request_job_execution_cancel` keeps every rule of 042 and adds the Sheet refusal of scope
-- item 5 (Ruling 7): the create intent of 017:419-426 has the same rule today.
-- `cc.read_export_execution` answers the job and one execution to the file route (scope item 7).
-- Conventions follow 040: SECURITY DEFINER with the fixed search path, a customer fence before every
-- other read, and errors that raise SQLSTATE 22023. No table, column, or function holds an entity
-- value or a file body (design 4.3 and the owner's per-row rule of design section 1).

-- Design 7.2 row `deviceExport` and scope item 5. The coverage action is the strictest of the three
-- export actions; `cc.create_export_job` checks all three before this row admits the start.
-- The prefix and the number sequence are those of the old export job (017:4, 039:1984).
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action)
  VALUES('deviceExport','device-export','device','EXP','cc.job_number_exp',
    ARRAY['devices:export'],'jobs:manage','devices:export');
DO $$
BEGIN
  IF (SELECT count(*) FROM cc.job_type_kinds k WHERE k.type='deviceExport'
      AND k.kind='device-export' AND k.display_prefix='EXP' AND k.coverage_action='devices:export')
      <>1 THEN
    RAISE EXCEPTION 'The export job type is missing.';
  END IF;
END;
$$;

-- Ruling 1 of the family slices says this card never replaces `cc.create_job`. The 017 check
-- `(kind IN ('device-export','device-import'))=(scope_kind='rows')` refuses an export row that
-- `cc.create_job` writes with the `devices` scope, so an export cannot start through the merged
-- function unchanged. This replacement carries every rule of 043 and takes the scope kind from the
-- same schema rule: the two file kinds keep the `rows` scope, and every other type keeps the 042
-- answer. The type row still carries every per-type value, so the function holds no type branch.
-- Name the departure in the hand-off (acceptance 12).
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
  IF job_type.coverage_action IS NOT NULL THEN
    coverage:=cc.asset_coverage(p_actor,p_version,job_type.coverage_action);
    IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
      RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
        DETAIL='permission-changed';
    END IF;
  ELSIF (SELECT count(DISTINCT g.action) FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action=ANY(job_type.start_permissions) AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))
      <> cardinality(job_type.start_permissions) THEN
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
    CASE WHEN job_type.kind IN ('device-export','device-import') THEN 'rows'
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

-- Design 6.2 step 0, scope item 5, and decision F. One call admits and creates one export job.
-- Every check and the kept list copy `cc.create_device_export_job` (039:1903-1982): the input
-- domains, the report columns, the device IDs, the global access lock, the connection row, the
-- principal, the three coverage answers, and the kept list in grid order.
-- The job row comes from the merged `cc.create_job`, which holds the principal fence, the
-- coverage gate, the connection check, the job row, and its publication. An empty kept list is a
-- supported export (the handler writes the header row), and `cc.create_job` admits a target count
-- from 1, so this function passes null and then records the `rows` scope with its zero count. The
-- job row stays one row of `cc.jobs`; no export table takes a row (design 4.3).
CREATE FUNCTION cc.create_export_job(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_purpose text,p_format text,p_sort_field text,p_sort_direction text,p_columns text[],
  p_devices jsonb,p_correlation uuid,p_drive_subject text,p_installer_concurrency integer)
  RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; bad integer; read_coverage text; bulk_coverage text;
  export_coverage text; kept jsonb; kept_count integer; creation jsonb; created cc.jobs;
BEGIN
  p_columns:=COALESCE(p_columns,'{}'::text[]);
  -- S2: every input holds a value of its domain, or the call rejects before any lock or write.
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
    p_correlation IS NULL OR p_purpose IS NULL OR p_purpose NOT IN ('edit','report') OR
    p_format IS NULL OR p_format NOT IN ('csv','sheet') OR
    (p_drive_subject IS NOT NULL AND char_length(p_drive_subject) NOT BETWEEN 3 AND 254) OR
    p_sort_field IS NULL OR p_sort_field NOT IN ('serialNumber','status','model','assetTag',
      'annotatedUser','orgUnitPath','battery','lastContact','annotatedLocation','notes',
      'autoUpdateThrough') OR
    p_sort_direction IS NULL OR p_sort_direction NOT IN ('asc','desc') OR
    p_devices IS NULL OR jsonb_typeof(p_devices)<>'array' OR jsonb_array_length(p_devices)>50000 OR
    (p_installer_concurrency IS NOT NULL AND p_installer_concurrency NOT BETWEEN 1 AND 64) THEN
    RAISE EXCEPTION 'The export request is invalid.' USING ERRCODE='22023';
  END IF;
  -- A report export names its columns, and an edit export names none (design section 1).
  IF (p_purpose='report')<>(cardinality(p_columns)>0) THEN
    RAISE EXCEPTION 'The export columns are invalid.' USING ERRCODE='22023';
  END IF;
  -- A Sheet export writes the edit template and runs as one person (design section 6, ruling 1). A
  -- CSV export carries no subject.
  IF (p_format='sheet')<>(p_drive_subject IS NOT NULL) OR (p_format='sheet' AND p_purpose<>'edit') THEN
    RAISE EXCEPTION 'The export request is invalid.' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM unnest(p_columns) c WHERE c NOT IN ('serialNumber','status','model',
      'assetTag','annotatedUser','orgUnitPath','battery','lastContact','annotatedLocation','notes',
      'autoUpdateThrough')) OR
    (SELECT count(DISTINCT c) FROM unnest(p_columns) c)<>cardinality(p_columns) THEN
    RAISE EXCEPTION 'The export columns are invalid.' USING ERRCODE='22023';
  END IF;
  -- Each target is a device ID, once, in grid order.
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_devices) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'string' OR char_length(e #>> '{}') NOT BETWEEN 1 AND 128;
  IF bad>0 OR (SELECT count(DISTINCT e #>> '{}') FROM jsonb_array_elements(p_devices) e)
      <>jsonb_array_length(p_devices) THEN
    RAISE EXCEPTION 'The export targets are invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, so the authority check and the writes hold it and an
  -- access change cannot commit between the check and the insert. The connection row locks next.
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
  -- The three export actions decide the export scope (S1 design 3.3, OU design E12). Each answer is
  -- coverage all or scoped, or the caller receives no job.
  read_coverage:=cc.asset_coverage(p_actor,p_version,'devices:read');
  bulk_coverage:=cc.asset_coverage(p_actor,p_version,'devices:bulk-actions');
  export_coverage:=cc.asset_coverage(p_actor,p_version,'devices:export');
  IF read_coverage IS NULL OR read_coverage NOT IN ('all','scoped') OR
    bulk_coverage IS NULL OR bulk_coverage NOT IN ('all','scoped') OR
    export_coverage IS NULL OR export_coverage NOT IN ('all','scoped') THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- Coverage all of the three actions reaches every selected device, so the kept list is the input
  -- and the function reads no device row. Otherwise one statement keeps each selected device whose
  -- stored path lies in the scope of every action with coverage scoped, in input order.
  IF read_coverage='all' AND bulk_coverage='all' AND export_coverage='all' THEN
    kept:=p_devices;
  ELSE
    SELECT COALESCE(jsonb_agg(e.value ORDER BY e.ordinal),'[]'::jsonb) INTO kept
    FROM jsonb_array_elements(p_devices) WITH ORDINALITY e(value,ordinal)
    WHERE (read_coverage='all' OR EXISTS(SELECT 1 FROM cc.devices d
        JOIN cc.access_scope_paths s ON s.principal_id=p_actor AND s.action='devices:read' AND
          s.org_unit_path=d.org_unit_path
        WHERE d.customer_id=p_customer AND d.device_id=e.value #>> '{}'))
      AND (bulk_coverage='all' OR EXISTS(SELECT 1 FROM cc.devices d
        JOIN cc.access_scope_paths s ON s.principal_id=p_actor AND s.action='devices:bulk-actions' AND
          s.org_unit_path=d.org_unit_path
        WHERE d.customer_id=p_customer AND d.device_id=e.value #>> '{}'))
      AND (export_coverage='all' OR EXISTS(SELECT 1 FROM cc.devices d
        JOIN cc.access_scope_paths s ON s.principal_id=p_actor AND s.action='devices:export' AND
          s.org_unit_path=d.org_unit_path
        WHERE d.customer_id=p_customer AND d.device_id=e.value #>> '{}'));
  END IF;
  kept_count:=jsonb_array_length(kept);
  -- The merged `cc.create_job` holds the principal, coverage, and connection rules and writes the
  -- publication. Its target count starts at 1, so an empty kept list passes null.
  creation:=cc.create_job(p_actor,p_version,p_customer,p_job,'deviceExport','job_execution',
    NULLIF(kept_count,0),NULL,p_correlation,p_installer_concurrency,'export-devices');
  -- An empty export keeps the `rows` scope with a zero count (design 5.6: the header row only).
  IF kept_count=0 THEN
    UPDATE cc.jobs j SET target_count=0 WHERE j.job_id=p_job;
  END IF;
  SELECT * INTO created FROM cc.jobs j WHERE j.job_id=p_job;
  RETURN jsonb_build_object('outcome','created',
    'receipt',jsonb_build_object('jobId',created.job_id,'displayId',created.display_id,
      'status','accepted','rows',created.target_count,
      'omittedCount',jsonb_array_length(p_devices)-kept_count),
    'devices',kept,
    -- The API launch seam reads the three facts of the created row (never a second `cc.create_job`).
    'batchSize',(creation->>'batchSize')::integer,'createdAt',creation->>'createdAt',
    'batchConcurrency',(creation->>'batchConcurrency')::integer);
END;
$$;

-- Design 6.2 step 4 and scope item 5. The cancel of a Sheet export stops nothing after the create
-- call: the Sheet exists and only its ID is in the step file (017:419-426). The released function
-- answers 409 `nothing-to-stop` in the same state (029:1236-1242), and this replacement keeps every
-- rule of 042: the header without a type, the job-not-found order, the cancel grant, the repeated
-- request, the terminal status, and the publication.
CREATE OR REPLACE FUNCTION cc.request_job_execution_cancel(p_actor uuid,p_version integer,
  p_customer text,p_display_id text,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; cancel_permission text;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR
      p_correlation IS NULL THEN
    RAISE EXCEPTION 'The cancel request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.customer_id=p_customer AND j.display_id=p_display_id
    FOR UPDATE;
  IF job.job_id IS NULL OR job.type IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  SELECT t.cancel_permission INTO cancel_permission FROM cc.job_type_kinds t WHERE t.type=job.type;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.job_id=job.job_id
    ORDER BY e.number DESC LIMIT 1 FOR UPDATE;
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  IF job.requested_by<>p_actor AND (cancel_permission IS NULL OR NOT EXISTS(
      SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action=cancel_permission AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))) THEN
    RAISE EXCEPTION 'The cancel is not permitted.' USING DETAIL='cancel-not-permitted';
  END IF;
  -- Scope item 5, Ruling 7. The Sheet create intent starts before the Google call, so a cancel
  -- after it would leave a Sheet that no step finishes. This refusal follows the authority checks
  -- and precedes the no-execution answer.
  IF execution.execution_id IS NOT NULL AND EXISTS(
      SELECT 1 FROM cc.job_execution_steps st WHERE st.execution_id=execution.execution_id AND
        st.step_name='writeSheet' AND st.status IN ('running','succeeded')) THEN
    RAISE EXCEPTION 'The job holds no work to stop.' USING DETAIL='nothing-to-stop';
  END IF;
  IF execution.execution_id IS NULL THEN
    RAISE EXCEPTION 'The job holds no work to stop.' USING DETAIL='nothing-to-stop';
  END IF;
  IF execution.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','repeated','executionId',execution.execution_id);
  END IF;
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RAISE EXCEPTION 'The job has finished.' USING DETAIL='job-finished';
  END IF;
  UPDATE cc.job_executions e SET cancel_requested_at=clock_timestamp(),cancel_requested_by=p_actor
    WHERE e.execution_id=execution.execution_id;
  PERFORM cc.record_job_change(job.job_id,false);
  RETURN jsonb_build_object('outcome','requested','executionId',execution.execution_id);
END;
$$;

-- Scope item 7. The file route reads the job and one execution. A job of another customer, an
-- invisible job, and a job of another kind answer null, so the route reads a missing job. The
-- latest execution answers when the caller names no number (design 5.7, Q14).
-- It writes nothing, and no argument names an entity or a file.
CREATE FUNCTION cc.read_export_execution(p_actor uuid,p_version integer,p_customer text,
  p_display_id text,p_number integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR
      (p_number IS NOT NULL AND p_number<1) THEN
    RAISE EXCEPTION 'The export read is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.customer_id=p_customer AND j.display_id=p_display_id
    AND j.kind='device-export' AND j.type IS NOT NULL;
  IF job.job_id IS NULL OR NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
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

-- Owner answer 3: a submit that Kestra certainly refused creates no job. The API calls this
-- function after `cc.create_export_job` and before it answers the 503, so the accepted row and its
-- publication leave. A row with an execution stays: the flow may have begun after an uncertain
-- start. The jobConfig file of a removed row stays in the write-once store and no job reads it.
CREATE FUNCTION cc.abandon_job(p_actor uuid,p_version integer,p_customer text,p_job uuid)
  RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR p_version<1 THEN
    RAISE EXCEPTION 'The job abandon request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL THEN
    RETURN jsonb_build_object('outcome','missing');
  END IF;
  IF job.requested_by<>p_actor OR job.status<>'accepted' OR
      EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=p_job) THEN
    RETURN jsonb_build_object('outcome','kept');
  END IF;
  DELETE FROM cc.jobs j WHERE j.job_id=p_job;
  RETURN jsonb_build_object('outcome','abandoned');
END;
$$;

-- The old recovery of 017 also selects the new-model export, because both use the kind
-- `device-export`. The replacement keeps every rule and skips a row of the new model, so a tick
-- leaves its header, execution, and publication unchanged (guard G15). Migration 9d removes this
-- function with the rest of the old file jobs.
CREATE OR REPLACE FUNCTION cc.recover_device_file_jobs(p_customer text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; now_at timestamptz; lost boolean; claimed_at timestamptz; lease_at timestamptz;
  failed jsonb:='[]'::jsonb;
BEGIN
  IF p_customer IS NULL THEN
    RAISE EXCEPTION 'The device export job does not exist.' USING ERRCODE='22023';
  END IF;
  FOR job IN SELECT j.* FROM cc.jobs j WHERE j.customer_id=p_customer AND
      j.kind IN ('device-export','device-import') AND j.status='running' AND
      j.finished_at IS NULL AND j.type IS NULL
      ORDER BY j.created_at,j.display_id FOR UPDATE LOOP
    IF job.kind='device-export' THEN
      SELECT e.first_claimed_at,e.lease_expires_at INTO claimed_at,lease_at
      FROM cc.device_export_jobs e WHERE e.job_id=job.job_id FOR UPDATE;
    ELSE
      SELECT i.first_claimed_at,i.lease_expires_at INTO claimed_at,lease_at
      FROM cc.device_import_jobs i WHERE i.job_id=job.job_id FOR UPDATE;
    END IF;
    -- The clock reads after the header and the detail row.
    now_at:=clock_timestamp();
    lost:=CASE WHEN claimed_at IS NULL THEN job.created_at<=now_at-interval '60 minutes'
      ELSE COALESCE(lease_at,claimed_at)<=now_at-interval '15 minutes' END;
    IF NOT lost THEN CONTINUE; END IF;
    IF job.cancel_requested_at IS NOT NULL THEN
      IF job.kind='device-import' THEN
        DELETE FROM cc.device_import_changes WHERE job_id=job.job_id;
        DELETE FROM cc.device_import_rejections WHERE job_id=job.job_id;
        DELETE FROM cc.device_import_warnings WHERE job_id=job.job_id;
      END IF;
      UPDATE cc.jobs SET status='cancelled',finished_at=now_at,
        cancelled=GREATEST(COALESCE(target_count,0)-succeeded,1) WHERE job_id=job.job_id;
    ELSE
      IF job.kind='device-import' THEN
        DELETE FROM cc.device_import_changes WHERE job_id=job.job_id;
        DELETE FROM cc.device_import_rejections WHERE job_id=job.job_id;
        DELETE FROM cc.device_import_warnings WHERE job_id=job.job_id;
      END IF;
      UPDATE cc.jobs SET status='failed',failure=COALESCE(failure,'interrupted'),finished_at=now_at
      WHERE job_id=job.job_id;
    END IF;
    PERFORM cc.record_job_change(job.job_id,true);
    failed:=failed||jsonb_build_array(jsonb_build_object('jobId',job.job_id,'displayId',job.display_id,
      'status',CASE WHEN job.cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE 'failed' END));
  END LOOP;
  RETURN jsonb_build_object('failed',failed);
END;
$$;

REVOKE ALL ON FUNCTION cc.create_export_job(uuid,integer,text,uuid,text,text,text,text,text[],
  jsonb,uuid,text,integer), cc.request_job_execution_cancel(uuid,integer,text,text,uuid),
  cc.read_export_execution(uuid,integer,text,text,integer),
  cc.abandon_job(uuid,integer,text,uuid) FROM PUBLIC;