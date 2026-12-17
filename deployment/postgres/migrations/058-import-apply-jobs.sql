-- The import apply job family of the job execution design (sections 4.6, 5.3, 5.5, 5.6, 6.2,
-- 7.2 row `deviceImportApply`, 8, 8.1, 10, and 14 slice 9c).
--
-- Execute creates one new-model `deviceImportApply` (CHG) job through `cc.create_job`, writes the
-- plan row of `cc.import_plans`, and stores every change in the job files. PostgreSQL holds the
-- job metadata, its execution state, and the plan row only: no change row, no not-run row, no
-- preview row, and no batch row.
--
-- Conventions follow 040, 046, and 053: SECURITY DEFINER with the fixed search path, a customer
-- fence before every other read, and errors that raise SQLSTATE 22023. The two plan functions keep
-- the lock order of `cc.cancel_import_plan`: the global access lock, the IMP header, the plan row,
-- then the requester and connection rows. Every authority check runs again after the last lock,
-- before the first write.

-- Design 7.2 row `deviceImportApply` and slice 9c scope item 3. The apply job keeps the kind
-- `device-import-apply`, the CHG prefix, and the number sequence of the old apply job
-- (`mig/017-device-write-jobs.sql:11`), and the three import grants that Execute already checked
-- (`mig/017-device-file-jobs.sql:349-355`). The apply job starts no Google call as an admission
-- step, so its coverage action is null and `cc.create_job` checks the three start permissions at
-- platform or district scope. `cancel_permission` stays `jobs:manage`, as every job kind.
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action)
  VALUES('deviceImportApply','device-import-apply','device','CHG','cc.job_number_chg',
    ARRAY['devices:read','devices:write','devices:bulk-actions'],'jobs:manage',NULL);
DO $$
BEGIN
  IF (SELECT count(*) FROM cc.job_type_kinds k WHERE k.type='deviceImportApply' AND
      k.kind='device-import-apply' AND k.entity_type='device' AND k.display_prefix='CHG' AND
      k.number_sequence='cc.job_number_chg'::regclass AND
      k.start_permissions=ARRAY['devices:read','devices:write','devices:bulk-actions'] AND
      k.cancel_permission='jobs:manage' AND k.coverage_action IS NULL) <> 1 THEN
    RAISE EXCEPTION 'The import apply job type is missing.';
  END IF;
END;
$$;

-- Slice 9c Ruling 8. An executed plan names its one CHG job. The foreign key removes the plan row
-- with its apply job, so a definite Kestra start refusal leaves the plan open at revision 1 again
-- (Ruling 9). The check keeps the state and the job pointer in agreement.
ALTER TABLE cc.import_plans
  ADD COLUMN apply_job_id uuid UNIQUE REFERENCES cc.jobs(job_id) ON DELETE CASCADE;
ALTER TABLE cc.import_plans
  ADD CONSTRAINT import_plans_apply_job CHECK((state='executed')=(apply_job_id IS NOT NULL));

-- The plan lock of Execute (design section 7 step 3 and slice 9c scope item 3). It copies every
-- check and outcome of `cc.lock_device_import_plan` (017:1149-1203). The job must be a new-model
-- `deviceImportValidate` row, so an old-model IMP row answers `not-found` (Ruling 11). The plan
-- row replaces the old detail row, and the plan ID and the expiry come from the latest execution.
-- An executed plan answers the stored receipt sources: the plan and the apply job ID, display ID,
-- and target count.
CREATE FUNCTION cc.lock_import_plan(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_plan_id uuid,p_revision integer,p_permissions text[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; plan cc.import_plans; apply cc.jobs;
  now_at timestamptz; answer jsonb; expiry_text text;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
      p_plan_id IS NULL OR p_revision IS NULL OR p_revision<1 OR p_permissions IS NULL OR
      EXISTS(SELECT 1 FROM unnest(p_permissions) req WHERE req IS NULL OR req='') THEN
    RAISE EXCEPTION 'The plan lock request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, as every access change takes it, so the checks
  -- below hold to the commit.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-import' OR
      job.type IS DISTINCT FROM 'deviceImportValidate' THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF job.requested_by<>p_actor OR
      NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action IN ('devices:read','devices:write','devices:bulk-actions') AND
      (g.scope='{"kind":"platform"}'::jsonb OR
        (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))
      GROUP BY g.principal_id HAVING count(DISTINCT g.action)=3) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  SELECT * INTO plan FROM cc.import_plans p WHERE p.job_id=p_job FOR UPDATE;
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
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action IN ('devices:read','devices:write','devices:bulk-actions') AND
      (g.scope='{"kind":"platform"}'::jsonb OR
        (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))
      GROUP BY g.principal_id HAVING count(DISTINCT g.action)=3) OR
    EXISTS(SELECT 1 FROM unnest(p_permissions) req WHERE NOT EXISTS(
      SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
        g.action=req AND (g.scope='{"kind":"platform"}'::jsonb OR
          (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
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

-- The plan write of Execute (slice 9c scope item 3 and Ruling 8). It repeats every check of
-- `cc.lock_import_plan` after its last lock and before its first write. The apply job must be a
-- `deviceImportApply` row of the same requester and customer. Then it inserts the plan row in
-- state `executed` at revision 2 with `apply_job_id` and answers the plan.
CREATE FUNCTION cc.execute_import_plan(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_plan_id uuid,p_revision integer,p_permissions text[],p_apply_job uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; plan cc.import_plans; apply cc.jobs;
  now_at timestamptz; answer jsonb; expiry_text text; inserted cc.import_plans;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
      p_plan_id IS NULL OR p_revision IS NULL OR p_revision<1 OR p_permissions IS NULL OR
      p_apply_job IS NULL OR
      EXISTS(SELECT 1 FROM unnest(p_permissions) req WHERE req IS NULL OR req='') THEN
    RAISE EXCEPTION 'The plan write request is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-import' OR
      job.type IS DISTINCT FROM 'deviceImportValidate' THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF job.requested_by<>p_actor OR
      NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action IN ('devices:read','devices:write','devices:bulk-actions') AND
      (g.scope='{"kind":"platform"}'::jsonb OR
        (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))
      GROUP BY g.principal_id HAVING count(DISTINCT g.action)=3) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  SELECT * INTO plan FROM cc.import_plans p WHERE p.job_id=p_job FOR UPDATE;
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The apply job row takes the KEY SHARE lock of the plan foreign key here, before the final
  -- checks and the clock read (review round 1, R6). A writer that holds that row can let the plan
  -- expire while this call waits, so the expiry check below runs after the wait.
  SELECT * INTO apply FROM cc.jobs a WHERE a.job_id=p_apply_job AND a.customer_id=p_customer
    FOR KEY SHARE;
  IF apply.job_id IS NULL OR apply.kind<>'device-import-apply' OR
      apply.type IS DISTINCT FROM 'deviceImportApply' OR apply.requested_by<>p_actor THEN
    RAISE EXCEPTION 'The apply job is invalid.' USING ERRCODE='22023';
  END IF;
  -- Every check repeats after the last block and before the first write, so a requester disabled
  -- or a grant removed during a wait answers forbidden and writes no row.
  IF job.requested_by<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action IN ('devices:read','devices:write','devices:bulk-actions') AND
      (g.scope='{"kind":"platform"}'::jsonb OR
        (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))
      GROUP BY g.principal_id HAVING count(DISTINCT g.action)=3) OR
    EXISTS(SELECT 1 FROM unnest(p_permissions) req WHERE NOT EXISTS(
      SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
        g.action=req AND (g.scope='{"kind":"platform"}'::jsonb OR
          (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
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
    VALUES(p_job,2,'executed',p_actor,now_at,p_apply_job) RETURNING * INTO inserted;
  PERFORM cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('outcome','executed','plan',jsonb_build_object(
    'planId',p_plan_id,'revision',inserted.revision,'state',inserted.state,
    'expiresAt',expiry_text,'changedBy',inserted.changed_by,
    'changedAt',to_char(inserted.changed_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
END;
$$;

-- Slice 9c scope item 3 and Ruling 8. `cc.read_import_job` keeps every key of the 9b answer and
-- adds `applyJob` (the apply job ID, display ID, and target count) or null.
CREATE OR REPLACE FUNCTION cc.read_import_job(p_actor uuid,p_version integer,p_customer text,
  p_display_id text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; plan cc.import_plans; changed cc.application_principals;
  apply cc.jobs;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR
      p_version<1 THEN
    RAISE EXCEPTION 'The import read is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.customer_id=p_customer AND j.display_id=p_display_id
    AND j.kind='device-import' AND j.type='deviceImportValidate';
  IF job.job_id IS NULL OR NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.job_id=job.job_id
    ORDER BY e.number DESC LIMIT 1;
  SELECT * INTO plan FROM cc.import_plans p WHERE p.job_id=job.job_id;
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

REVOKE ALL ON FUNCTION cc.lock_import_plan(uuid,integer,text,uuid,uuid,integer,text[]),
  cc.execute_import_plan(uuid,integer,text,uuid,uuid,integer,text[],uuid),
  cc.read_import_job(uuid,integer,text,text) FROM PUBLIC;