-- Users S5-B4: the end of a validation, the plan, and the cache writes of a user import (design
-- sections 4, 5, and 7). Devices and users share each function. The last function repairs the user
-- selection of the user export.
--
-- Each body comes from its newest migration. The comment above it names each change.

-- The 090 body. Both count rules also admit a user validation. A validation with a good row and
-- rejected rows ends `completed`. A file with rejected rows alone ends `completed-with-errors` with
-- both counts at zero.
CREATE OR REPLACE FUNCTION cc.finalize_job_execution(p_customer text,p_execution uuid,p_status text,
  p_success integer,p_failure integer,p_failure_code text,p_skipped integer DEFAULT 0,
  p_cancelled integer DEFAULT 0,p_unknown integer DEFAULT 0,p_expired integer DEFAULT 0)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; job_key uuid; requested boolean;
  publication jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_status IS NULL OR p_success IS NULL OR
      p_failure IS NULL OR p_skipped IS NULL OR p_success<0 OR p_failure<0 OR p_skipped<0 OR
      p_cancelled IS NULL OR p_unknown IS NULL OR p_expired IS NULL OR
      p_cancelled<0 OR p_unknown<0 OR p_expired<0 OR
      p_skipped::bigint+p_cancelled+p_unknown+p_expired>p_failure OR
      p_status NOT IN ('completed','completed-with-errors','failed','needs-review','cancelled') OR
      (p_failure_code IS NOT NULL AND NOT cc.job_failure_known(p_failure_code)) THEN
    RAISE EXCEPTION 'The job final summary is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT e.job_id INTO job_key FROM cc.job_executions e WHERE e.execution_id=p_execution;
  IF job_key IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job_key AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.execution_id=p_execution FOR UPDATE;
  requested:=execution.cancel_requested_at IS NOT NULL;
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    IF execution.status=p_status AND execution.success_count=p_success AND
        execution.failure_count=p_failure AND execution.failure IS NOT DISTINCT FROM p_failure_code AND
        execution.cancelled_count=p_cancelled AND execution.unknown_count=p_unknown AND
        execution.expired_count=p_expired AND
        execution.skipped_count=p_skipped THEN
      RETURN jsonb_build_object('outcome','done','publication',NULL);
    END IF;
    RAISE EXCEPTION 'The execution is already final.' USING ERRCODE='22023';
  END IF;
  IF p_status IN ('completed','completed-with-errors') THEN
    IF EXISTS(SELECT 1 FROM cc.job_execution_steps st WHERE st.execution_id=p_execution AND
        st.status NOT IN ('succeeded','failed','cancelled','skipped')) THEN
      RAISE EXCEPTION 'The execution holds an open step.' USING ERRCODE='22023';
    END IF;
  ELSIF requested THEN
    UPDATE cc.job_execution_batches b SET status='cancelled',finished_at=clock_timestamp()
      WHERE b.execution_id=p_execution AND b.status IN ('pending','running');
    UPDATE cc.job_execution_steps st SET status='cancelled',finished_at=clock_timestamp()
      WHERE st.execution_id=p_execution AND st.status IN ('pending','running');
  ELSE
    UPDATE cc.job_execution_batches b SET status='cancelled',finished_at=clock_timestamp()
      WHERE b.execution_id=p_execution AND b.status='pending';
    UPDATE cc.job_execution_batches b SET status='failed',finished_at=clock_timestamp()
      WHERE b.execution_id=p_execution AND b.status='running';
    UPDATE cc.job_execution_steps st SET status='skipped',finished_at=clock_timestamp()
      WHERE st.execution_id=p_execution AND st.status='pending';
    UPDATE cc.job_execution_steps st SET status='failed',finished_at=clock_timestamp()
      WHERE st.execution_id=p_execution AND st.status='running';
  END IF;
  IF p_status='completed' AND p_failure_code IS NOT NULL THEN
    RAISE EXCEPTION 'A completed execution holds no failure.' USING ERRCODE='22023';
  END IF;
  IF p_status='completed' AND p_failure<>0 AND
      job.type IS DISTINCT FROM 'deviceImportValidate' AND
      job.type IS DISTINCT FROM 'userImportValidate' THEN
    RAISE EXCEPTION 'A completed execution holds no failure.' USING ERRCODE='22023';
  END IF;
  IF p_status='completed-with-errors' AND p_failure=0 AND
      job.type IS DISTINCT FROM 'deviceImportValidate' AND
      job.type IS DISTINCT FROM 'userImportValidate' THEN
    RAISE EXCEPTION 'A completed-with-errors execution holds both counts.' USING ERRCODE='22023';
  END IF;
  IF p_status='cancelled' AND NOT requested THEN
    RAISE EXCEPTION 'The execution holds no cancel request.' USING ERRCODE='22023';
  END IF;
  UPDATE cc.job_executions e SET status=p_status,success_count=p_success,
    cancelled_count=p_cancelled,unknown_count=p_unknown,expired_count=p_expired,
    failure_count=p_failure,skipped_count=p_skipped,failure=p_failure_code,
    finished_at=clock_timestamp(),current_step=NULL
    WHERE e.execution_id=p_execution;
  publication:=cc.record_job_change(job_key,true);
  RETURN jsonb_build_object('outcome','done','status',p_status,'publication',publication);
END;
$$;

-- The 084 bodies of the four plan functions with one new last argument, the type of the validation.
-- Another name raises 22023 before a lock and before a read of a job. The row of the type gives the
-- job kind and the permissions. Execute takes a change job of the same entity only. A job of the
-- other entity answers as an unknown job.
--
-- The default keeps each device call. Each old signature goes first, because PostgreSQL refuses a
-- call without the argument while a function has both signatures.
DROP FUNCTION cc.read_import_job(uuid,integer,text,text);
CREATE FUNCTION cc.read_import_job(p_actor uuid,p_version integer,p_customer text,
  p_display_id text,p_type text DEFAULT 'deviceImportValidate') RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; plan cc.import_plans; changed cc.application_principals;
  apply cc.jobs; job_type cc.job_type_kinds;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR
      p_version<1 OR
      p_type IS NULL OR p_type NOT IN ('deviceImportValidate','userImportValidate') THEN
    RAISE EXCEPTION 'The import read is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job_type FROM cc.job_type_kinds t WHERE t.type=p_type;
  SELECT * INTO job FROM cc.jobs j WHERE j.customer_id=p_customer AND j.display_id=p_display_id
    AND j.kind=job_type.kind AND j.type=p_type AND j.deleted_at IS NULL;
  IF job.job_id IS NULL OR NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.job_id=job.job_id
    ORDER BY e.number DESC LIMIT 1;
  SELECT * INTO plan FROM cc.import_plans p WHERE p.job_id=job.job_id AND p.deleted_at IS NULL;
  IF plan.changed_by IS NOT NULL THEN
    SELECT * INTO changed FROM cc.application_principals p WHERE p.id=plan.changed_by;
  END IF;
  IF plan.apply_job_id IS NOT NULL THEN
    SELECT * INTO apply FROM cc.jobs a WHERE a.job_id=plan.apply_job_id;
  END IF;
  RETURN jsonb_build_object('jobId',job.job_id,'displayId',job.display_id,'type',job.type,
    'requestedBy',job.requested_by,'visible',true,'action',job.action,
    'plan',CASE WHEN execution.execution_id IS NULL OR execution.finished_at IS NULL OR
        execution.status NOT IN ('completed','completed-with-errors') THEN NULL ELSE
      jsonb_build_object('planId',execution.execution_id,
        'revision',COALESCE(plan.revision,1),'state',COALESCE(plan.state,'open'),
        'expiresAt',to_char((execution.finished_at+interval '1 hour') AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'changedBy',plan.changed_by,'changedByDisplayName',changed.display_name,
        'changedAt',CASE WHEN plan.changed_at IS NULL THEN NULL ELSE
          to_char(plan.changed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END) END,
    'execution',CASE WHEN execution.execution_id IS NULL THEN NULL ELSE
      jsonb_build_object('executionId',execution.execution_id,'number',execution.number,
        'status',execution.status,
        'finishedAt',CASE WHEN execution.finished_at IS NULL THEN NULL ELSE
          to_char(execution.finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
        'folder',job.job_id::text) END,
    'applyJob',CASE WHEN plan.apply_job_id IS NULL OR apply.job_id IS NULL THEN NULL ELSE
      jsonb_build_object('jobId',apply.job_id,'displayId',apply.display_id,
        'targetCount',apply.target_count) END);
END;
$$;

DROP FUNCTION cc.lock_import_plan(uuid,integer,text,uuid,uuid,integer,text[]);
CREATE FUNCTION cc.lock_import_plan(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_plan_id uuid,p_revision integer,p_permissions text[],
  p_type text DEFAULT 'deviceImportValidate') RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; plan cc.import_plans; apply cc.jobs;
  now_at timestamptz; answer jsonb; expiry_text text; actor_revision integer;
  job_type cc.job_type_kinds;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
      p_plan_id IS NULL OR p_revision IS NULL OR p_revision<1 OR p_permissions IS NULL OR
      EXISTS(SELECT 1 FROM unnest(p_permissions) req WHERE req IS NULL OR req='') OR
      p_type IS NULL OR p_type NOT IN ('deviceImportValidate','userImportValidate') THEN
    RAISE EXCEPTION 'The plan lock request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job_type FROM cc.job_type_kinds t WHERE t.type=p_type;
  -- Rule G: the global access lock comes first, as every access change takes it, so the checks
  -- below hold to the commit.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>job_type.kind OR
      job.type IS DISTINCT FROM p_type THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF job.requested_by<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT cc.actions_held(p_actor,p_version,p_customer,
      job_type.start_permissions) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  SELECT * INTO plan FROM cc.import_plans p WHERE p.job_id=p_job AND p.deleted_at IS NULL FOR UPDATE;
  -- The plan_changed_by write takes the requester row through its foreign key, and the publication
  -- of cc.record_job_change takes the connection row. Both lock here, after the header and the
  -- plan row and before the final checks, as cc.cancel_import_plan takes them.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The enabled state, the permission version, the visibility, the three grants, and each status
  -- permission of the plan repeat after the last blocking lock, so an access change that committed
  -- during a wait never lets this call proceed.
  IF job.requested_by<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT cc.actions_held(p_actor,p_version,p_customer,
      job_type.start_permissions) OR
    NOT cc.actions_held(p_actor,p_version,p_customer,p_permissions) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- The latest execution is the plan ID and the expiry source, read after every lock.
  SELECT * INTO execution FROM cc.job_executions e WHERE e.job_id=p_job
    ORDER BY e.number DESC LIMIT 1;
  -- The clock reads after every lock and every authority check, so a plan that expires during a
  -- wait answers expired.
  now_at:=clock_timestamp();
  -- A plan exists only after a finished successful execution, and its ID is that execution's ID.
  -- Another state or ID answers the existing no-plan conflict without a fabricated plan object.
  IF execution.execution_id IS NULL OR execution.finished_at IS NULL OR
      execution.status NOT IN ('completed','completed-with-errors') OR
      execution.execution_id<>p_plan_id THEN
    RETURN jsonb_build_object('outcome','conflict');
  END IF;
  expiry_text:=to_char((execution.finished_at+interval '1 hour') AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  answer:=jsonb_build_object('planId',p_plan_id,
    'revision',COALESCE(plan.revision,1),'state',COALESCE(plan.state,'open'),
    'expiresAt',expiry_text,'changedBy',plan.changed_by,
    'changedAt',CASE WHEN plan.changed_at IS NULL THEN NULL ELSE
      to_char(plan.changed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END);
  -- A repeat Execute answers the stored receipt with the apply job it names (Ruling 8).
  IF plan.job_id IS NOT NULL AND plan.state='executed' THEN
    SELECT * INTO apply FROM cc.jobs a WHERE a.job_id=plan.apply_job_id;
    RETURN jsonb_build_object('outcome','executed','plan',answer,
      'applyJob',jsonb_build_object('jobId',apply.job_id,'displayId',apply.display_id,
        'targetCount',apply.target_count));
  END IF;
  SELECT p.scope_revision INTO actor_revision FROM cc.application_principals p WHERE p.id=p_actor;
  IF execution.scope_revision IS NULL OR execution.scope_revision IS DISTINCT FROM actor_revision THEN
    RETURN jsonb_build_object('outcome','scope-changed');
  END IF;
  IF plan.job_id IS NOT NULL AND plan.state<>'open' THEN
    RETURN jsonb_build_object('outcome','conflict','plan',answer);
  END IF;
  -- The clock reads after every lock and every authority check, so a plan that expires during a
  -- wait answers expired and keeps its state.
  IF execution.finished_at+interval '1 hour'<=now_at THEN
    RETURN jsonb_build_object('outcome','expired','plan',answer,'expiresAt',expiry_text);
  END IF;
  IF COALESCE(plan.revision,1)<>p_revision THEN
    RETURN jsonb_build_object('outcome','conflict','plan',answer);
  END IF;
  RETURN jsonb_build_object('outcome','locked','plan',answer);
END;
$$;

DROP FUNCTION cc.execute_import_plan(uuid,integer,text,uuid,uuid,integer,text[],uuid);
CREATE FUNCTION cc.execute_import_plan(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_plan_id uuid,p_revision integer,p_permissions text[],p_apply_job uuid,
  p_type text DEFAULT 'deviceImportValidate') RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; plan cc.import_plans; apply cc.jobs;
  now_at timestamptz; answer jsonb; expiry_text text; inserted cc.import_plans;
  actor_revision integer; job_type cc.job_type_kinds; change_type cc.job_type_kinds;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
      p_plan_id IS NULL OR p_revision IS NULL OR p_revision<1 OR p_permissions IS NULL OR
      p_apply_job IS NULL OR
      EXISTS(SELECT 1 FROM unnest(p_permissions) req WHERE req IS NULL OR req='') OR
      p_type IS NULL OR p_type NOT IN ('deviceImportValidate','userImportValidate') THEN
    RAISE EXCEPTION 'The plan write request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job_type FROM cc.job_type_kinds t WHERE t.type=p_type;
  SELECT * INTO change_type FROM cc.job_type_kinds t WHERE t.type=
    CASE p_type WHEN 'userImportValidate' THEN 'userImportApply' ELSE 'deviceImportApply' END;
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>job_type.kind OR
      job.type IS DISTINCT FROM p_type THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF job.requested_by<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT cc.actions_held(p_actor,p_version,p_customer,
      job_type.start_permissions) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  SELECT * INTO plan FROM cc.import_plans p WHERE p.job_id=p_job AND p.deleted_at IS NULL FOR UPDATE;
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The apply job row takes the KEY SHARE lock of the plan foreign key here, before the final
  -- checks and the clock read (review round 1, R6). A writer that holds that row can let the plan
  -- expire while this call waits, so the expiry check below runs after the wait.
  SELECT * INTO apply FROM cc.jobs a WHERE a.job_id=p_apply_job AND a.customer_id=p_customer
    AND a.deleted_at IS NULL FOR KEY SHARE;
  IF apply.job_id IS NULL OR apply.kind<>change_type.kind OR
      apply.type IS DISTINCT FROM change_type.type OR apply.requested_by<>p_actor THEN
    RAISE EXCEPTION 'The apply job is invalid.' USING ERRCODE='22023';
  END IF;
  -- Every check repeats after the last block and before the first write, so a requester disabled
  -- or a grant removed during a wait answers forbidden and writes no row.
  IF job.requested_by<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT cc.actions_held(p_actor,p_version,p_customer,
      job_type.start_permissions) OR
    NOT cc.actions_held(p_actor,p_version,p_customer,p_permissions) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.job_id=p_job
    ORDER BY e.number DESC LIMIT 1;
  now_at:=clock_timestamp();
  IF execution.execution_id IS NULL OR execution.finished_at IS NULL OR
      execution.status NOT IN ('completed','completed-with-errors') OR
      execution.execution_id<>p_plan_id THEN
    RETURN jsonb_build_object('outcome','conflict');
  END IF;
  expiry_text:=to_char((execution.finished_at+interval '1 hour') AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  answer:=jsonb_build_object('planId',p_plan_id,
    'revision',COALESCE(plan.revision,1),'state',COALESCE(plan.state,'open'),
    'expiresAt',expiry_text,'changedBy',plan.changed_by,
    'changedAt',CASE WHEN plan.changed_at IS NULL THEN NULL ELSE
      to_char(plan.changed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END);
  IF plan.job_id IS NOT NULL AND plan.state='executed' THEN
    SELECT * INTO apply FROM cc.jobs a WHERE a.job_id=plan.apply_job_id;
    RETURN jsonb_build_object('outcome','executed','plan',answer,
      'applyJob',jsonb_build_object('jobId',apply.job_id,'displayId',apply.display_id,
        'targetCount',apply.target_count));
  END IF;
  SELECT p.scope_revision INTO actor_revision FROM cc.application_principals p WHERE p.id=p_actor;
  IF execution.scope_revision IS NULL OR execution.scope_revision IS DISTINCT FROM actor_revision THEN
    RETURN jsonb_build_object('outcome','scope-changed');
  END IF;
  IF plan.job_id IS NOT NULL AND plan.state<>'open' THEN
    RETURN jsonb_build_object('outcome','conflict','plan',answer);
  END IF;
  IF execution.finished_at+interval '1 hour'<=now_at THEN
    RETURN jsonb_build_object('outcome','expired','plan',answer,'expiresAt',expiry_text);
  END IF;
  IF COALESCE(plan.revision,1)<>p_revision THEN
    RETURN jsonb_build_object('outcome','conflict','plan',answer);
  END IF;
  -- The job row is the last lock, so no second Execute passes this insert.
  INSERT INTO cc.import_plans(job_id,revision,state,changed_by,changed_at,apply_job_id)
    VALUES(p_job,2,'executed',p_actor,now_at,p_apply_job)
    ON CONFLICT(job_id) DO UPDATE SET revision=EXCLUDED.revision,state=EXCLUDED.state,
      changed_by=EXCLUDED.changed_by,changed_at=EXCLUDED.changed_at,
      apply_job_id=EXCLUDED.apply_job_id,deleted_at=NULL,deleted_by=NULL
    RETURNING * INTO inserted;
  PERFORM cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('outcome','executed','plan',jsonb_build_object(
    'planId',p_plan_id,'revision',inserted.revision,'state',inserted.state,
    'expiresAt',expiry_text,'changedBy',inserted.changed_by,
    'changedAt',to_char(inserted.changed_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
END;
$$;

DROP FUNCTION cc.cancel_import_plan(uuid,integer,text,uuid,uuid,integer);
CREATE FUNCTION cc.cancel_import_plan(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_plan_id uuid,p_revision integer,p_type text DEFAULT 'deviceImportValidate') RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; plan cc.import_plans; now_at timestamptz;
  answer jsonb; job_type cc.job_type_kinds;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
      p_plan_id IS NULL OR p_revision IS NULL OR p_revision<1 OR
      p_type IS NULL OR p_type NOT IN ('deviceImportValidate','userImportValidate') THEN
    RAISE EXCEPTION 'The plan cancel request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job_type FROM cc.job_type_kinds t WHERE t.type=p_type;
  -- The early read keeps the built reasons. The header lock follows, and every authority check runs
  -- again after the last lock, before the first write (design section 3 lock order: header, then the
  -- plan row, then the requester and connection rows).
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL;
  IF job.job_id IS NULL OR job.kind<>job_type.kind OR job.type<>p_type OR
      job.requested_by<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT cc.actions_held(p_actor,p_version,p_customer,
      job_type.start_permissions) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>job_type.kind OR job.type<>p_type THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- The plan row of this job, locked when it exists, as the old function locks its detail row.
  SELECT * INTO plan FROM cc.import_plans p WHERE p.job_id=p_job AND p.deleted_at IS NULL FOR UPDATE;
  -- The plan_changed_by write takes the requester row through its foreign key, and the publication
  -- of cc.record_job_change takes the connection row. Both lock here, after the header and the plan
  -- row and before the final checks, as cc.request_job_cancel takes them (review round 1, R1).
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The enabled state, the permission version, the visibility, and the grants repeat after the last
  -- blocking lock and before the first write, so an access change that committed during a wait never
  -- lets this call write.
  IF job.requested_by<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT cc.actions_held(p_actor,p_version,p_customer,
      job_type.start_permissions) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- The latest execution is the plan ID and the expiry source, read after every lock.
  SELECT * INTO execution FROM cc.job_executions e WHERE e.job_id=p_job
    ORDER BY e.number DESC LIMIT 1;
  -- The clock reads after every lock and every authority check, so a plan that expires during a wait
  -- answers expired.
  now_at:=clock_timestamp();
  -- A plan exists only after a finished successful execution, and its ID is that execution's ID
  -- (ruling 4, review R5). Another state or ID answers the existing no-plan conflict without a
  -- fabricated plan object.
  IF execution.execution_id IS NULL OR execution.finished_at IS NULL OR
      execution.status NOT IN ('completed','completed-with-errors') OR
      execution.execution_id<>p_plan_id THEN
    RETURN jsonb_build_object('outcome','conflict');
  END IF;
  answer:=jsonb_build_object('planId',p_plan_id,
    'revision',COALESCE(plan.revision,1),'state',COALESCE(plan.state,'open'),
    'expiresAt',to_char((execution.finished_at+interval '1 hour') AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'changedBy',plan.changed_by,'changedAt',CASE WHEN plan.changed_at IS NULL THEN NULL ELSE
      to_char(plan.changed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END);
  IF plan.job_id IS NOT NULL AND plan.state='cancelled' THEN
    RETURN jsonb_build_object('outcome','cancelled','plan',answer);
  END IF;
  IF plan.job_id IS NOT NULL AND plan.state<>'open' THEN
    RETURN jsonb_build_object('outcome','conflict','plan',answer);
  END IF;
  IF execution.finished_at+interval '1 hour'<=now_at THEN
    RETURN jsonb_build_object('outcome','expired','plan',answer);
  END IF;
  IF COALESCE(plan.revision,1)<>p_revision THEN
    RETURN jsonb_build_object('outcome','conflict','plan',answer);
  END IF;
  INSERT INTO cc.import_plans(job_id,revision,state,changed_by,changed_at)
    VALUES(p_job,2,'cancelled',p_actor,now_at)
    ON CONFLICT(job_id) DO UPDATE SET revision=EXCLUDED.revision,state=EXCLUDED.state,
      changed_by=EXCLUDED.changed_by,changed_at=EXCLUDED.changed_at,apply_job_id=NULL,
      deleted_at=NULL,deleted_by=NULL;
  -- A concurrent cancel may have won the insert while this call waited. It answers its own row.
  SELECT * INTO plan FROM cc.import_plans p WHERE p.job_id=p_job AND p.deleted_at IS NULL;
  IF plan.revision<>2 OR plan.state<>'cancelled' THEN
    RETURN jsonb_build_object('outcome','conflict','plan',jsonb_build_object(
      'planId',p_plan_id,'revision',plan.revision,'state',plan.state,
      'expiresAt',to_char((execution.finished_at+interval '1 hour') AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'changedBy',plan.changed_by,'changedAt',to_char(plan.changed_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
  END IF;
  PERFORM cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('outcome','cancelled','plan',jsonb_build_object(
    'planId',p_plan_id,'revision',plan.revision,'state',plan.state,
    'expiresAt',to_char((execution.finished_at+interval '1 hour') AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'changedBy',plan.changed_by,'changedAt',to_char(plan.changed_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
END;
$$;

REVOKE ALL ON FUNCTION
  cc.read_import_job(uuid,integer,text,text,text),
  cc.lock_import_plan(uuid,integer,text,uuid,uuid,integer,text[],text),
  cc.execute_import_plan(uuid,integer,text,uuid,uuid,integer,text[],uuid,text),
  cc.cancel_import_plan(uuid,integer,text,uuid,uuid,integer,text) FROM PUBLIC;

-- The 051 body. The type test also admits the change job of a user import. One request of an import
-- carries the attributes, the status, and the OU of one user, so one run calls both cache functions.
CREATE OR REPLACE FUNCTION cc.apply_user_attribute_job_values(p_customer text,p_execution uuid,p_batch integer,
  p_entities jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; job_key uuid; entity_row record;
  user_key text; observed_at timestamptz; observed_json jsonb; covered text[];
  changed jsonb:='[]'::jsonb; accepted integer; bad integer;
BEGIN
  -- Every element holds one verified user of the batch, or the call rejects before any lock:
  --   {"userId":"...","observed":{...}|null,"observedAt":"<timestamp>","covered":["..."]}
  IF p_customer IS NULL OR p_execution IS NULL OR p_batch IS NULL OR p_batch<0 OR
      jsonb_typeof(p_entities) IS DISTINCT FROM 'array' OR
      jsonb_array_length(p_entities)>1000 THEN
    RAISE EXCEPTION 'The value job values are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_entities) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      COALESCE(e->>'userId','') !~ '^[A-Za-z0-9_-]{1,128}$' OR
      (e->'observed' IS NOT NULL AND e->'observed'<>'null'::jsonb AND
        jsonb_typeof(e->'observed')<>'object') OR
      jsonb_typeof(e->'observedAt') IS DISTINCT FROM 'string' OR
      NOT pg_input_is_valid(e->>'observedAt','timestamptz') OR
      jsonb_typeof(e->'covered') IS DISTINCT FROM 'array' OR
      jsonb_array_length(e->'covered')>100;
  IF bad>0 OR
      (SELECT count(DISTINCT e->>'userId') FROM jsonb_array_elements(p_entities) e)
      <>jsonb_array_length(p_entities) THEN
    RAISE EXCEPTION 'The value job values are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_entities) e,
      jsonb_array_elements(e->'covered') c
    WHERE jsonb_typeof(c) IS DISTINCT FROM 'string' OR
      COALESCE(c#>>'{}','') !~ '^[A-Za-z0-9_-]{1,200}$';
  IF bad>0 OR (SELECT count(*) FROM jsonb_array_elements(p_entities) e,
      jsonb_array_elements(e->'covered') c) <>
      (SELECT count(DISTINCT (e->>'userId',c#>>'{}')) FROM jsonb_array_elements(p_entities) e,
        jsonb_array_elements(e->'covered') c) THEN
    RAISE EXCEPTION 'The value job values are invalid.' USING ERRCODE='22023';
  END IF;
  -- The customer fence, the job fence, and the type fence are the first read (guard G8).
  SELECT e.job_id INTO job_key FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
    WHERE e.execution_id=p_execution AND j.customer_id=p_customer
      AND j.type IN ('userAttributeUpdate','userImportApply');
  IF job_key IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  -- The job row locks first, then the execution row.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job_key FOR UPDATE;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.execution_id=p_execution
    AND e.job_id=job_key FOR UPDATE;
  IF execution.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RAISE EXCEPTION 'The job execution has ended.' USING ERRCODE='22023';
  END IF;
  -- The category set lock of `cc.apply_user_category_job` (048:193) serializes this user cache write
  -- with the category cache transitions of the same customer.
  PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
  -- The user rows lock in ID order, as `cc.upsert_users` and the released settlement do.
  PERFORM 1 FROM cc.users u WHERE u.customer_id=p_customer AND u.user_id IN (
      SELECT e->>'userId' FROM jsonb_array_elements(p_entities) e) ORDER BY u.user_id FOR UPDATE;
  FOR entity_row IN SELECT value FROM jsonb_array_elements(p_entities) LOOP
    user_key:=entity_row.value->>'userId';
    observed_at:=(entity_row.value->>'observedAt')::timestamptz;
    observed_json:=entity_row.value->'observed';
    IF jsonb_typeof(observed_json)='object' THEN
      covered:=ARRAY(SELECT jsonb_array_elements_text(entity_row.value->'covered') ORDER BY 1);
      UPDATE cc.users u SET
          custom_schemas=(u.custom_schemas-COALESCE(covered,'{}'::text[]))||observed_json,
          custom_schemas_changed_at=observed_at
        WHERE u.customer_id=p_customer AND u.user_id=user_key AND
          u.last_entity_sync<=observed_at AND
          (u.custom_schemas_changed_at IS NULL OR u.custom_schemas_changed_at<=observed_at) AND
          u.custom_schemas IS DISTINCT FROM
            (u.custom_schemas-COALESCE(covered,'{}'::text[]))||observed_json;
      GET DIAGNOSTICS accepted=ROW_COUNT;
      IF accepted>0 THEN changed:=changed||jsonb_build_array(user_key); END IF;
      -- The freshness write of an accepted observation that changed no value stays apart from the
      -- data-change publication, as in the released settlement.
      UPDATE cc.users u SET custom_schemas_changed_at=observed_at
        WHERE u.customer_id=p_customer AND u.user_id=user_key AND
          u.last_entity_sync<=observed_at AND
          (u.custom_schemas_changed_at IS NULL OR u.custom_schemas_changed_at<observed_at);
    END IF;
  END LOOP;
  -- One progress publication of this batch. It names no entity, because the relay publishes device
  -- IDs only (B4).
  PERFORM cc.record_job_change(job.job_id,false);
  RETURN jsonb_build_object('applied',jsonb_array_length(p_entities),'changed',changed);
END;
$$;

-- The 088 body with the same change of its type test.
CREATE OR REPLACE FUNCTION cc.apply_user_account_job_values(p_customer text,p_execution uuid,p_batch integer,
  p_entities jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; job_key uuid; entity_row record;
  user_key text; observed_at timestamptz; observed_suspended boolean; observed_reason text;
  observed_path text; changed jsonb:='[]'::jsonb; accepted integer; bad integer;
BEGIN
  -- Every element holds one verified user of the batch, or the call rejects before any lock:
  --   {"userId":"...","observedAt":"<timestamp>","suspended":true|false,
  --    "suspensionReason":"..."|null,"orgUnitPath":"/..."}
  IF p_customer IS NULL OR p_execution IS NULL OR p_batch IS NULL OR p_batch<0 OR
      jsonb_typeof(p_entities) IS DISTINCT FROM 'array' OR
      jsonb_array_length(p_entities)>1000 THEN
    RAISE EXCEPTION 'The account job values are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_entities) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      NOT (e ?& ARRAY['userId','observedAt','suspended','suspensionReason','orgUnitPath']) OR
      (e - ARRAY['userId','observedAt','suspended','suspensionReason','orgUnitPath'])<>'{}'::jsonb OR
      jsonb_typeof(e->'userId') IS DISTINCT FROM 'string' OR
      e->>'userId' !~ '^[A-Za-z0-9_-]{1,128}$' OR
      jsonb_typeof(e->'observedAt') IS DISTINCT FROM 'string' OR
      NOT pg_input_is_valid(e->>'observedAt','timestamptz') OR
      jsonb_typeof(e->'suspended') IS DISTINCT FROM 'boolean' OR
      jsonb_typeof(e->'suspensionReason') IS NULL OR
      jsonb_typeof(e->'suspensionReason') NOT IN ('string','null') OR
      char_length(COALESCE(e->>'suspensionReason',''))>4096 OR
      jsonb_typeof(e->'orgUnitPath') IS DISTINCT FROM 'string' OR
      COALESCE(e->>'orgUnitPath','') !~ '^/' OR char_length(e->>'orgUnitPath')>4096;
  IF bad>0 OR
      (SELECT count(DISTINCT e->>'userId') FROM jsonb_array_elements(p_entities) e)
      <>jsonb_array_length(p_entities) THEN
    RAISE EXCEPTION 'The account job values are invalid.' USING ERRCODE='22023';
  END IF;
  -- The customer fence, the job fence, and the type fence are the first read.
  SELECT e.job_id INTO job_key FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
    WHERE e.execution_id=p_execution AND j.customer_id=p_customer
      AND j.type IN ('userAccountAction','userImportApply');
  IF job_key IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  -- The job row locks first, then the execution row.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job_key FOR UPDATE;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.execution_id=p_execution
    AND e.job_id=job_key FOR UPDATE;
  IF execution.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RAISE EXCEPTION 'The job execution has ended.' USING ERRCODE='22023';
  END IF;
  -- The category set lock of `cc.apply_user_category_job` (048:193) serializes this user cache
  -- write with the category cache transitions of the same customer.
  PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
  -- The user rows lock in ID order, as `cc.upsert_users` and the released settlement do.
  PERFORM 1 FROM cc.users u WHERE u.customer_id=p_customer AND u.user_id IN (
      SELECT e->>'userId' FROM jsonb_array_elements(p_entities) e) ORDER BY u.user_id FOR UPDATE;
  FOR entity_row IN SELECT value FROM jsonb_array_elements(p_entities) LOOP
    user_key:=entity_row.value->>'userId';
    observed_at:=(entity_row.value->>'observedAt')::timestamptz;
    observed_suspended:=(entity_row.value->>'suspended')::boolean;
    observed_reason:=entity_row.value->>'suspensionReason';
    observed_path:=entity_row.value->>'orgUnitPath';
    UPDATE cc.users u SET
        org_unit_path=observed_path,suspended=observed_suspended,
        suspension_reason=observed_reason,account_changed_at=observed_at
      WHERE u.customer_id=p_customer AND u.user_id=user_key AND
        u.last_entity_sync<=observed_at AND
        (u.account_changed_at IS NULL OR u.account_changed_at<=observed_at) AND
        (u.org_unit_path,u.suspended,u.suspension_reason) IS DISTINCT FROM
          (observed_path,observed_suspended,observed_reason);
    GET DIAGNOSTICS accepted=ROW_COUNT;
    IF accepted>0 THEN changed:=changed||jsonb_build_array(user_key); END IF;
    -- The freshness write of an accepted observation that changed no value stays apart from the
    -- data-change publication, as in the value cache function.
    UPDATE cc.users u SET account_changed_at=observed_at
      WHERE u.customer_id=p_customer AND u.user_id=user_key AND
        u.last_entity_sync<=observed_at AND
        (u.account_changed_at IS NULL OR u.account_changed_at<observed_at);
  END LOOP;
  -- One progress publication of this batch.
  PERFORM cc.record_job_change(job.job_id,false);
  RETURN jsonb_build_object('applied',jsonb_array_length(p_entities),'changed',changed);
END;
$$;

-- The 091 body. Only the lookup of the selected users changes.
CREATE OR REPLACE FUNCTION cc.create_user_export_job(p_actor uuid,p_version integer,p_customer text,p_job uuid,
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
    -- OFFSET 0 keeps one lookup for each selected user, and a new plan uses the primary key for it.
    -- Without it and without table statistics, PostgreSQL compares each selected user with each stored
    -- user. An export of 5,000 users then takes more than 5 seconds, the statement limit of the API. A
    -- new installation has no statistics right after its first full sync.
    CROSS JOIN LATERAL (SELECT x.user_id,x.org_unit_path FROM cc.users x
      WHERE x.customer_id=p_customer AND x.user_id=e.user_id AND x.removed_at IS NULL OFFSET 0) u
    WHERE (read_coverage='all' OR EXISTS(SELECT 1 FROM cc.access_scope_paths s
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
