-- The import validation family of the job execution design (sections 2.3 A, B, D, E, 5.1 to 5.6,
-- 6.2, 6.5, 7.1, 7.2 row `deviceImportValidate`, 8, 10, and 14 slice 9b).
--
-- The validation job keeps every row of its file out of PostgreSQL. The upload lives in the job
-- store as `{jobId}/upload.csv` (owner answer 1), the row answers live in the batchResults files,
-- the report lines live in those files, and `results.json` holds the counts and the change summary
-- (owner rule of design section 1: no per-row job details in PostgreSQL). PostgreSQL holds the job
-- metadata, its execution state, and at most one plan row per job.
--
-- This migration also carries the two rules that the job execution frame needs and that the owner
-- approved on 2026-12-14 (eng-lead ruling on the block at `feb87648`, comments 2415 to 2417):
--   1. A filtered external step answers only the picked items of its batch, and a file whose every
--      candidate row rejects ends `completed-with-errors` with success 0.
--   2. The batch table and `cc.finish_job_execution_batch` drop the `= item_count` half of the
--      succeeded rule. `cc.finalize_job_execution` and the execution table drop the `success>0`
--      half of the completed-with-errors rule. The worker frame keeps item coverage.
-- Both changes are new rules in a new migration; `040-job-executions.sql` is not edited (greenfield,
-- no data to keep, AGENTS.md "Current development model").
--
-- Conventions follow 040 and 046: SECURITY DEFINER with the fixed search path, a customer fence
-- before every other read, and errors that raise SQLSTATE 22023. No table, column, or function holds
-- an entity value, a report line, or a file body.

-- Owner-approved 2026-12-14. The two unnamed CHECK constraints of 040 are replaced by named ones,
-- and the lookup raises when a definition moved, so a later migration cannot silently keep the old
-- rule. The batch table already holds `success+failure<=item_count` at 040:118; the named
-- constraint repeats it as the one rule that remains.
DO $$
DECLARE constraint_name text;
BEGIN
  SELECT c.conname INTO constraint_name FROM pg_constraint c
    WHERE c.conrelid='cc.job_execution_batches'::regclass AND c.contype='c' AND
      pg_get_constraintdef(c.oid) LIKE '%success_count + failure_count) = item_count%';
  IF constraint_name IS NULL THEN
    RAISE EXCEPTION 'The batch count constraint of 040 is missing.';
  END IF;
  EXECUTE format('ALTER TABLE cc.job_execution_batches DROP CONSTRAINT %I', constraint_name);
  ALTER TABLE cc.job_execution_batches ADD CONSTRAINT job_execution_batches_counts
    CHECK(success_count+failure_count<=item_count);
END;
$$;

-- Owner-approved 2026-12-14 and review ruling R2 of 2026-12-15. The batch table keeps the
-- `success+failure<=item_count` rule as the named constraint above. The two unnamed count CHECKs
-- of `cc.job_executions` are replaced: `completed` keeps only `failure IS NULL`, and no count
-- CHECK remains for `completed-with-errors`. `cc.finalize_job_execution` carries the per-type
-- count rule because a table CHECK cannot read the job type.
DO $$
DECLARE constraint_name text;
BEGIN
  SELECT c.conname INTO constraint_name FROM pg_constraint c
    WHERE c.conrelid='cc.job_executions'::regclass AND c.contype='c' AND
      pg_get_constraintdef(c.oid) LIKE '%completed%failure_count = 0%';
  IF constraint_name IS NULL THEN
    RAISE EXCEPTION 'The completed count constraint of 040 is missing.';
  END IF;
  EXECUTE format('ALTER TABLE cc.job_executions DROP CONSTRAINT %I', constraint_name);
  SELECT c.conname INTO constraint_name FROM pg_constraint c
    WHERE c.conrelid='cc.job_executions'::regclass AND c.contype='c' AND
      pg_get_constraintdef(c.oid) LIKE '%completed-with-errors%success_count > 0%failure_count > 0%';
  IF constraint_name IS NULL THEN
    RAISE EXCEPTION 'The execution status count constraint of 040 is missing.';
  END IF;
  EXECUTE format('ALTER TABLE cc.job_executions DROP CONSTRAINT %I', constraint_name);
  ALTER TABLE cc.job_executions ADD CONSTRAINT job_executions_completed_counts
    CHECK(status<>'completed' OR failure IS NULL);
END;
$$;

-- The body of `cc.finish_job_execution_batch` of 040:506-558, with one change: `succeeded` needs
-- `success+failure<=item_count`, and the `= item_count` half is dropped (owner-approved
-- 2026-12-14). The `>` refusal stays, so an over-count answer still raises 22023.
CREATE OR REPLACE FUNCTION cc.finish_job_execution_batch(p_customer text,p_execution uuid,p_step text,
  p_batch integer,p_attempt integer,p_status text,p_success integer,p_failure integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; step cc.job_execution_steps;
  batch cc.job_execution_batches; job_key uuid; requested boolean; publication jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_step IS NULL OR p_batch IS NULL OR
      p_attempt IS NULL OR p_status IS NULL OR p_success IS NULL OR p_failure IS NULL OR
      p_status NOT IN ('succeeded','failed','cancelled') OR p_success<0 OR p_failure<0 THEN
    RAISE EXCEPTION 'The job batch finish is invalid.' USING ERRCODE='22023';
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
  SELECT * INTO step FROM cc.job_execution_steps st WHERE st.execution_id=p_execution AND
    st.step_name=p_step FOR UPDATE;
  IF step.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution step does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch FROM cc.job_execution_batches b WHERE b.execution_id=p_execution AND
    b.step_name=p_step AND b.batch=p_batch FOR UPDATE;
  IF batch.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution batch does not exist.' USING ERRCODE='22023';
  END IF;
  requested:=execution.cancel_requested_at IS NOT NULL;
  IF batch.status IN ('succeeded','failed','cancelled') THEN
    RETURN jsonb_build_object('outcome','done','successCount',batch.success_count,
      'failureCount',batch.failure_count,'cancelRequested',requested);
  END IF;
  IF batch.status<>'running' OR batch.attempt IS DISTINCT FROM p_attempt THEN
    RETURN jsonb_build_object('outcome','stale','cancelRequested',requested);
  END IF;
  IF p_success+p_failure>batch.item_count THEN
    RAISE EXCEPTION 'The batch counts are invalid.' USING ERRCODE='22023';
  END IF;
  UPDATE cc.job_execution_batches b SET status=p_status,success_count=p_success,
    failure_count=p_failure,finished_at=clock_timestamp()
    WHERE b.execution_id=p_execution AND b.step_name=p_step AND b.batch=p_batch;
  UPDATE cc.job_execution_steps st SET batches_done=st.batches_done+1
    WHERE st.execution_id=p_execution AND st.step_name=p_step;
  publication:=cc.record_job_change(job_key,false);
  RETURN jsonb_build_object('outcome',p_status,'successCount',p_success,
    'failureCount',p_failure,'cancelRequested',requested,'publication',publication);
END;
$$;

-- The body of `cc.finalize_job_execution` of 040:645-709, with the two count rules of the
-- owner-approved 2026-12-14 ruling and the per-type scope of review ruling R2 (2026-12-15):
-- `deviceImportValidate` accepts `completed` with `p_failure>0` and no failure code, and
-- `completed-with-errors` with any failure count. Every other type keeps the 040 refusals:
-- `completed` needs failure 0, and `completed-with-errors` needs failure above 0. Every other
-- rule stays.
CREATE OR REPLACE FUNCTION cc.finalize_job_execution(p_customer text,p_execution uuid,p_status text,
  p_success integer,p_failure integer,p_failure_code text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; job_key uuid; requested boolean;
  publication jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_status IS NULL OR p_success IS NULL OR
      p_failure IS NULL OR p_success<0 OR p_failure<0 OR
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
        execution.failure_count=p_failure AND execution.failure IS NOT DISTINCT FROM p_failure_code THEN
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
      job.type IS DISTINCT FROM 'deviceImportValidate' THEN
    RAISE EXCEPTION 'A completed execution holds no failure.' USING ERRCODE='22023';
  END IF;
  IF p_status='completed-with-errors' AND p_failure=0 AND
      job.type IS DISTINCT FROM 'deviceImportValidate' THEN
    RAISE EXCEPTION 'A completed-with-errors execution holds both counts.' USING ERRCODE='22023';
  END IF;
  IF p_status='cancelled' AND NOT requested THEN
    RAISE EXCEPTION 'The execution holds no cancel request.' USING ERRCODE='22023';
  END IF;
  UPDATE cc.job_executions e SET status=p_status,success_count=p_success,
    failure_count=p_failure,failure=p_failure_code,finished_at=clock_timestamp(),current_step=NULL
    WHERE e.execution_id=p_execution;
  publication:=cc.record_job_change(job_key,true);
  RETURN jsonb_build_object('outcome','done','status',p_status,'publication',publication);
END;
$$;

-- Design 7.2 row `deviceImportValidate` and slice 9b scope item 5. The type keeps the import kind,
-- the IMP prefix and number sequence of the old validation job (017:4, 017:370), and the three
-- grants that the old admission required (017:349-355). The validation starts no Google call as a
-- job, so its coverage action is null and `cc.create_job` checks the three start permissions at
-- platform or district scope. `cancel_permission` stays `jobs:manage`, as every job kind.
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action)
  VALUES('deviceImportValidate','device-import','device','IMP','cc.job_number_imp',
    ARRAY['devices:read','devices:write','devices:bulk-actions'],'jobs:manage',NULL);
DO $$
BEGIN
  IF (SELECT count(*) FROM cc.job_type_kinds k WHERE k.type='deviceImportValidate' AND
      k.kind='device-import' AND k.entity_type='device' AND k.display_prefix='IMP' AND
      k.number_sequence='cc.job_number_imp'::regclass AND
      k.start_permissions=ARRAY['devices:read','devices:write','devices:bulk-actions'] AND
      k.cancel_permission='jobs:manage' AND k.coverage_action IS NULL) <> 1 THEN
    RAISE EXCEPTION 'The import validation job type is missing.';
  END IF;
END;
$$;

-- Design section 7 and slice 9b ruling 4. The plan state of one validation execution, and nothing
-- else: no report line, no device value, no file body. A job with no row is revision 1 and state
-- `open`; a cancel writes revision 2 and `cancelled`; part 9c writes `executed` and the next
-- revision. The plan ID is the execution ID, so this table names no second identity.
CREATE TABLE cc.import_plans (
  job_id uuid PRIMARY KEY REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  revision integer NOT NULL CHECK(revision>=2),
  state text NOT NULL CHECK(state IN ('cancelled','executed')),
  changed_by uuid NOT NULL REFERENCES cc.application_principals(id),
  changed_at timestamptz NOT NULL
);

-- Slice 9b scope item 7 and Ruling 4. The report route reads the job, its visibility, its latest
-- execution, and the stored plan row. The plan facts derive from the latest execution: its ID is
-- the plan ID, and its finish plus one hour is the expiry (the rule of
-- `cc.finish_device_import_job`, 017:985-992). The route decides whether a row proposes a change
-- from `results.json`; this function answers the facts that PostgreSQL holds and writes nothing.
CREATE FUNCTION cc.read_import_job(p_actor uuid,p_version integer,p_customer text,p_display_id text)
  RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; plan cc.import_plans; changed cc.application_principals;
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
        'folder',job.job_id::text) END);
END;
$$;

-- Design section 7 and slice 9b ruling 4. The plan cancel of a new-model validation job. It copies
-- every check and outcome of `cc.cancel_device_import_plan` (017:1063-1147): the requester only, the
-- visibility, the three grants, the lock order, and the recheck of each check after the last lock,
-- before the first write. The plan row takes the place of the old detail row, and the plan ID is
-- the latest execution ID. An absent row is revision 1 and state `open`.
CREATE FUNCTION cc.cancel_import_plan(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_plan_id uuid,p_revision integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; plan cc.import_plans; now_at timestamptz;
  answer jsonb;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
      p_plan_id IS NULL OR p_revision IS NULL OR p_revision<1 THEN
    RAISE EXCEPTION 'The plan cancel request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The early read keeps the built reasons. The header lock follows, and every authority check runs
  -- again after the last lock, before the first write (design section 3 lock order: header, then the
  -- plan row, then the requester and connection rows).
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer;
  IF job.job_id IS NULL OR job.kind<>'device-import' OR job.type<>'deviceImportValidate' OR
      job.requested_by<>p_actor OR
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
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-import' OR job.type<>'deviceImportValidate' THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- The plan row of this job, locked when it exists, as the old function locks its detail row.
  SELECT * INTO plan FROM cc.import_plans p WHERE p.job_id=p_job FOR UPDATE;
  -- The plan_changed_by write takes the requester row through its foreign key, and the publication
  -- of cc.record_job_change takes the connection row. Both lock here, after the header and the plan
  -- row and before the final checks, as cc.request_job_cancel takes them (review round 1, R1).
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The enabled state, the permission version, the visibility, and the grants repeat after the last
  -- blocking lock and before the first write, so an access change that committed during a wait never
  -- lets this call write.
  IF job.requested_by<>p_actor OR NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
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
    ON CONFLICT(job_id) DO NOTHING;
  -- A concurrent cancel may have won the insert while this call waited. It answers its own row.
  SELECT * INTO plan FROM cc.import_plans p WHERE p.job_id=p_job;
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

REVOKE ALL ON cc.import_plans FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.finish_job_execution_batch(text,uuid,text,integer,integer,text,
  integer,integer), cc.finalize_job_execution(text,uuid,text,integer,integer,text),
  cc.read_import_job(uuid,integer,text,text), cc.cancel_import_plan(uuid,integer,text,uuid,uuid,
  integer) FROM PUBLIC;