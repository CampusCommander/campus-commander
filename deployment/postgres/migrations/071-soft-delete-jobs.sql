-- Audit card 7: soft delete of jobs, job schedules, and import plans
-- (audit design sections 4.2, 4.5, and 11 card 7).
--
-- Each record table keeps its row after removal and stamps deleted_at and deleted_by. The
-- schedule key holds live rows only, and every listed read adds the deleted_at IS NULL predicate.
-- The record-child cascades of 040 to 058 become NO ACTION, so a hard parent delete fails.

-- Section 4.2. The deletion stamp of each record table.
ALTER TABLE cc.jobs
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by uuid REFERENCES cc.application_principals(id),
  ADD CONSTRAINT jobs_deleted_pair
    CHECK ((deleted_at IS NULL)=(deleted_by IS NULL));
ALTER TABLE cc.job_schedules
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by uuid REFERENCES cc.application_principals(id),
  ADD CONSTRAINT job_schedules_deleted_pair
    CHECK ((deleted_at IS NULL)=(deleted_by IS NULL));
ALTER TABLE cc.import_plans
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by uuid REFERENCES cc.application_principals(id),
  ADD CONSTRAINT import_plans_deleted_pair
    CHECK ((deleted_at IS NULL)=(deleted_by IS NULL));

-- Section 4.2. The schedule key holds one live schedule per job.
ALTER TABLE cc.job_schedules DROP CONSTRAINT job_schedules_job_id_key;
CREATE UNIQUE INDEX job_schedules_live_job ON cc.job_schedules(job_id)
  WHERE deleted_at IS NULL;

-- Section 4.5. The eleven record-child cascades become NO ACTION.
ALTER TABLE cc.job_executions
  DROP CONSTRAINT job_executions_job_id_fkey,
  ADD CONSTRAINT job_executions_job_id_fkey FOREIGN KEY (job_id)
    REFERENCES cc.jobs(job_id) ON DELETE NO ACTION;
ALTER TABLE cc.job_execution_steps
  DROP CONSTRAINT job_execution_steps_execution_id_fkey,
  ADD CONSTRAINT job_execution_steps_execution_id_fkey FOREIGN KEY (execution_id)
    REFERENCES cc.job_executions(execution_id) ON DELETE NO ACTION;
ALTER TABLE cc.job_execution_batches
  DROP CONSTRAINT job_execution_batches_execution,
  ADD CONSTRAINT job_execution_batches_execution FOREIGN KEY (execution_id)
    REFERENCES cc.job_executions(execution_id) ON DELETE NO ACTION;
ALTER TABLE cc.job_execution_batches
  DROP CONSTRAINT job_execution_batches_execution_id_step_name_fkey,
  ADD CONSTRAINT job_execution_batches_execution_id_step_name_fkey
    FOREIGN KEY (execution_id,step_name)
    REFERENCES cc.job_execution_steps(execution_id,step_name) ON DELETE NO ACTION;
ALTER TABLE cc.job_schedules
  DROP CONSTRAINT job_schedules_job_id_fkey,
  ADD CONSTRAINT job_schedules_job_id_fkey FOREIGN KEY (job_id)
    REFERENCES cc.jobs(job_id) ON DELETE NO ACTION;
ALTER TABLE cc.job_execution_slices
  DROP CONSTRAINT job_execution_slices_execution_id_step_name_fkey,
  ADD CONSTRAINT job_execution_slices_execution_id_step_name_fkey
    FOREIGN KEY (execution_id,step_name)
    REFERENCES cc.job_execution_steps(execution_id,step_name) ON DELETE NO ACTION;
ALTER TABLE cc.job_schedule_skips
  DROP CONSTRAINT job_schedule_skips_schedule_id_fkey,
  ADD CONSTRAINT job_schedule_skips_schedule_id_fkey FOREIGN KEY (schedule_id)
    REFERENCES cc.job_schedules(schedule_id) ON DELETE NO ACTION;
ALTER TABLE cc.org_unit_sync_applies
  DROP CONSTRAINT org_unit_sync_applies_job_id_fkey,
  ADD CONSTRAINT org_unit_sync_applies_job_id_fkey FOREIGN KEY (job_id)
    REFERENCES cc.jobs(job_id) ON DELETE NO ACTION;
ALTER TABLE cc.import_plans
  DROP CONSTRAINT import_plans_job_id_fkey,
  ADD CONSTRAINT import_plans_job_id_fkey FOREIGN KEY (job_id)
    REFERENCES cc.jobs(job_id) ON DELETE NO ACTION;
ALTER TABLE cc.user_schema_sync_applies
  DROP CONSTRAINT user_schema_sync_applies_job_id_fkey,
  ADD CONSTRAINT user_schema_sync_applies_job_id_fkey FOREIGN KEY (job_id)
    REFERENCES cc.jobs(job_id) ON DELETE NO ACTION;
ALTER TABLE cc.import_plans
  DROP CONSTRAINT import_plans_apply_job_id_fkey,
  ADD CONSTRAINT import_plans_apply_job_id_fkey FOREIGN KEY (apply_job_id)
    REFERENCES cc.jobs(job_id) ON DELETE NO ACTION;

-- Section 4.2. The writers and reads of the three record tables add the predicate and stamps.
CREATE OR REPLACE FUNCTION cc.create_job_execution(p_customer text,p_job uuid,p_trigger text,
  p_kestra_execution text,p_steps text[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; existing cc.job_executions; schedule cc.job_schedules; created_id uuid;
  next_number integer; publication jsonb; run_subject uuid;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_trigger IS NULL OR p_kestra_execution IS NULL OR
      p_steps IS NULL OR cardinality(p_steps)=0 OR p_trigger NOT IN ('start','schedule') OR
      (SELECT count(DISTINCT s)<>count(*) FROM unnest(p_steps) s) THEN
    RAISE EXCEPTION 'The job execution request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The job row locks first, and the customer fence runs before every other read.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023';
  END IF;
  IF job.type IS NULL THEN
    RAISE EXCEPTION 'The job holds no job type.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO existing FROM cc.job_executions e
    WHERE e.kestra_execution_id=p_kestra_execution FOR UPDATE;
  IF existing.execution_id IS NOT NULL THEN
    IF existing.job_id<>p_job THEN
      RAISE EXCEPTION 'The Kestra execution belongs to another job.' USING ERRCODE='22023';
    END IF;
    RETURN jsonb_build_object('executionId',existing.execution_id,'number',existing.number,
      'folderPath',existing.folder_path,'publication',NULL);
  END IF;
  SELECT * INTO schedule FROM cc.job_schedules s WHERE s.job_id=p_job AND s.deleted_at IS NULL FOR UPDATE;
  IF schedule.schedule_id IS NULL THEN
    IF p_trigger<>'start' THEN
      RAISE EXCEPTION 'A job without a schedule takes the start trigger only.' USING ERRCODE='22023';
    END IF;
    IF EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=p_job) THEN
      RAISE EXCEPTION 'A job without a schedule takes one execution.' USING ERRCODE='22023';
    END IF;
  ELSE
    IF p_trigger<>'schedule' THEN
      RAISE EXCEPTION 'A scheduled job takes the schedule trigger only.' USING ERRCODE='22023';
    END IF;
    IF NOT schedule.enabled THEN
      RAISE EXCEPTION 'The job schedule is disabled.' USING ERRCODE='22023';
    END IF;
    IF schedule.end_date IS NOT NULL AND
        (clock_timestamp() AT TIME ZONE schedule.timezone)::date>schedule.end_date THEN
      RAISE EXCEPTION 'The job schedule ended.' USING ERRCODE='22023';
    END IF;
  END IF;
  -- The run subject comes from the job and schedule rows locked above: the requester for `start`,
  -- the creator for `schedule`, and null for a system schedule.
  IF p_trigger='start' THEN
    run_subject:=job.requested_by;
  ELSIF NOT schedule.system THEN
    run_subject:=schedule.created_by;
  END IF;
  SELECT COALESCE(max(e.number),0)+1 INTO next_number FROM cc.job_executions e
    WHERE e.job_id=p_job;
  created_id:=gen_random_uuid();
  INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,folder_path,
    run_subject)
    VALUES(created_id,p_job,next_number,p_trigger,p_kestra_execution,
      p_job::text||'/'||created_id::text,run_subject);
  INSERT INTO cc.job_execution_steps(execution_id,step_name,position)
    SELECT created_id,s.step,(s.position-1)::integer
      FROM unnest(p_steps) WITH ORDINALITY s(step,position);
  -- A new execution changes the job state that the stream carries, so the publication marks it.
  publication:=cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('executionId',created_id,'number',next_number,
    'folderPath',p_job::text||'/'||created_id::text,'publication',publication);
END;
$$;

CREATE OR REPLACE FUNCTION cc.create_job_schedule(p_actor uuid,p_version integer,p_customer text,
  p_display_id text,p_correlation uuid,p_frequency text,p_weekdays smallint[],
  p_week_interval integer,p_month_edge text,p_month_weekday smallint,
  p_month_weekday_position text,p_run_time time,p_timezone text,p_start_date date,
  p_end_date date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; job_type cc.job_type_kinds; coverage text; schedule_id uuid;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR
      p_correlation IS NULL OR p_frequency IS NULL OR p_run_time IS NULL OR
      p_timezone IS NULL OR p_start_date IS NULL THEN
    RAISE EXCEPTION 'The job schedule request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.display_id=p_display_id AND j.deleted_at IS NULL FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  -- Ruling 5: an old-model job, and a type that no slice registered, take no schedule.
  IF job.type IS NULL THEN
    RAISE EXCEPTION 'The job type is unavailable.' USING ERRCODE='22023',
      DETAIL='job-type-unavailable';
  END IF;
  SELECT * INTO job_type FROM cc.job_type_kinds t WHERE t.type=job.type;
  IF job_type.type IS NULL THEN
    RAISE EXCEPTION 'The job type is unavailable.' USING ERRCODE='22023',
      DETAIL='job-type-unavailable';
  END IF;
  -- The repeatable types of Ruling 5. `deviceCommand` repeats when its action is `reboot` only;
  -- a null action is refused because `IS NOT DISTINCT FROM` answers false rather than NULL.
  IF NOT (job.type IN ('deviceUpdate','deviceExport','userAttributeUpdate','deviceFullSync',
      'userFullSync') OR (job.type='deviceCommand' AND
      job.action IS NOT DISTINCT FROM 'reboot')) THEN
    RAISE EXCEPTION 'The job type cannot be scheduled.' USING ERRCODE='22023',
      DETAIL='job-type-unschedulable|'||job.type||'|'||COALESCE(job.action,'');
  END IF;
  -- Ruling 4: the requester, a platform admin, or a jobs:manage holder creates the schedule.
  IF job.requested_by<>p_actor AND NOT cc.full_platform_administrator(p_actor) AND NOT EXISTS(
      SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='jobs:manage' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'The schedule is not permitted.' USING ERRCODE='22023',
      DETAIL='forbidden';
  END IF;
  -- The creator holds the start authority of the type, as `cc.create_job` checks it.
  IF job_type.coverage_action IS NOT NULL THEN
    coverage:=cc.asset_coverage(p_actor,p_version,job_type.coverage_action);
    IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
      RAISE EXCEPTION 'The schedule is not permitted.' USING ERRCODE='22023',
        DETAIL='forbidden';
    END IF;
  ELSIF (SELECT count(DISTINCT g.action) FROM cc.application_grants g
      WHERE g.principal_id=p_actor AND g.action=ANY(job_type.start_permissions) AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))
      <> cardinality(job_type.start_permissions) THEN
    RAISE EXCEPTION 'The schedule is not permitted.' USING ERRCODE='22023',
      DETAIL='forbidden';
  END IF;
  -- The run action fences of 065 apply to the schedule creator as they do at `begin`. Both
  -- fences name no type and read the rule from the type row.
  IF job_type.requires_write_capable AND
      NOT cc.write_capable(p_actor,p_customer,job.action) THEN
    RAISE EXCEPTION 'The schedule is not permitted.' USING ERRCODE='22023',
      DETAIL='forbidden';
  END IF;
  IF job_type.coverage_all_actions IS NOT NULL AND EXISTS(
      SELECT 1 FROM unnest(job_type.coverage_all_actions) AS required(action)
      WHERE COALESCE(cc.asset_coverage(p_actor,p_version,required.action)
        IN ('all','scoped'),false) IS NOT TRUE) THEN
    RAISE EXCEPTION 'The schedule is not permitted.' USING ERRCODE='22023',
      DETAIL='forbidden';
  END IF;
  IF EXISTS(SELECT 1 FROM cc.job_schedules s WHERE s.job_id=job.job_id AND s.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'The job already holds a schedule.' USING ERRCODE='22023',
      DETAIL='schedule-exists';
  END IF;
  IF EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=job.job_id AND
      e.status NOT IN ('completed','completed-with-errors','failed','needs-review','cancelled')) THEN
    RAISE EXCEPTION 'The job holds a running execution.' USING ERRCODE='22023',
      DETAIL='job-busy';
  END IF;
  schedule_id:=gen_random_uuid();
  INSERT INTO cc.job_schedules(schedule_id,job_id,frequency,weekdays,week_interval,week_anchor,
    month_edge,month_weekday,month_weekday_position,run_time,timezone,start_date,end_date,
    enabled,kestra_flow_id,created_by)
  VALUES(schedule_id,job.job_id,p_frequency,
    CASE WHEN p_frequency='weekly' THEN p_weekdays END,
    CASE WHEN p_frequency='weekly' THEN p_week_interval END,
    CASE WHEN p_frequency='weekly' THEN p_start_date END,
    CASE WHEN p_frequency='monthly-day' THEN p_month_edge END,
    CASE WHEN p_frequency='monthly-weekday' THEN p_month_weekday END,
    CASE WHEN p_frequency='monthly-weekday' THEN p_month_weekday_position END,
    p_run_time,p_timezone,p_start_date,p_end_date,true,'schedule-'||schedule_id::text,p_actor);
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope,detail)
    VALUES(gen_random_uuid(),p_actor,'job-schedule-changed',p_correlation,job.job_id,
      jsonb_build_object('kind','district','customerId',p_customer),'created');
  RETURN jsonb_build_object('jobId',job.job_id,'correlationId',p_correlation,
    'schedule',cc.job_schedule_answer(schedule_id),
    'settings',cc.job_settings(p_customer));
END;
$$;

CREATE OR REPLACE FUNCTION cc.change_job_schedule(p_actor uuid,p_version integer,p_customer text,
  p_display_id text,p_correlation uuid,p_frequency text,p_weekdays smallint[],
  p_week_interval integer,p_month_edge text,p_month_weekday smallint,
  p_month_weekday_position text,p_run_time time,p_timezone text,p_start_date date,
  p_end_date date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; schedule cc.job_schedules;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR
      p_correlation IS NULL OR p_frequency IS NULL OR p_run_time IS NULL OR
      p_timezone IS NULL OR p_start_date IS NULL THEN
    RAISE EXCEPTION 'The job schedule request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.display_id=p_display_id AND j.deleted_at IS NULL FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  SELECT * INTO schedule FROM cc.job_schedules s WHERE s.job_id=job.job_id AND s.deleted_at IS NULL FOR UPDATE;
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  IF schedule.schedule_id IS NULL THEN
    RAISE EXCEPTION 'The job holds no schedule.' USING ERRCODE='22023',
      DETAIL='schedule-not-found';
  END IF;
  IF schedule.created_by<>p_actor AND
      NOT cc.full_platform_administrator(p_actor) AND NOT EXISTS(
      SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='jobs:manage' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'The schedule is not permitted.' USING ERRCODE='22023',
      DETAIL='forbidden';
  END IF;
  IF schedule.system AND p_end_date IS NOT NULL THEN
    RAISE EXCEPTION 'A system schedule holds no end date.' USING ERRCODE='22023';
  END IF;
  UPDATE cc.job_schedules s SET frequency=p_frequency,
    weekdays=CASE WHEN p_frequency='weekly' THEN p_weekdays END,
    week_interval=CASE WHEN p_frequency='weekly' THEN p_week_interval END,
    week_anchor=CASE WHEN p_frequency='weekly' THEN p_start_date END,
    month_edge=CASE WHEN p_frequency='monthly-day' THEN p_month_edge END,
    month_weekday=CASE WHEN p_frequency='monthly-weekday' THEN p_month_weekday END,
    month_weekday_position=CASE WHEN p_frequency='monthly-weekday' THEN p_month_weekday_position END,
    run_time=p_run_time,timezone=p_timezone,start_date=p_start_date,end_date=p_end_date,
    changed_by=p_actor,changed_at=clock_timestamp()
    WHERE s.schedule_id=schedule.schedule_id;
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope,detail)
    VALUES(gen_random_uuid(),p_actor,'job-schedule-changed',p_correlation,job.job_id,
      jsonb_build_object('kind','district','customerId',p_customer),'changed');
  RETURN jsonb_build_object('jobId',job.job_id,'correlationId',p_correlation,
    'schedule',cc.job_schedule_answer(schedule.schedule_id),
    'settings',cc.job_settings(p_customer));
END;
$$;

CREATE OR REPLACE FUNCTION cc.set_job_schedule_enabled(p_actor uuid,p_version integer,
  p_customer text,p_display_id text,p_enabled boolean,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; schedule cc.job_schedules;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR
      p_enabled IS NULL OR p_correlation IS NULL THEN
    RAISE EXCEPTION 'The job schedule request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.display_id=p_display_id AND j.deleted_at IS NULL FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  SELECT * INTO schedule FROM cc.job_schedules s WHERE s.job_id=job.job_id AND s.deleted_at IS NULL FOR UPDATE;
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  IF schedule.schedule_id IS NULL THEN
    RAISE EXCEPTION 'The job holds no schedule.' USING ERRCODE='22023',
      DETAIL='schedule-not-found';
  END IF;
  IF schedule.created_by<>p_actor AND
      NOT cc.full_platform_administrator(p_actor) AND NOT EXISTS(
      SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='jobs:manage' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'The schedule is not permitted.' USING ERRCODE='22023',
      DETAIL='forbidden';
  END IF;
  UPDATE cc.job_schedules s SET enabled=p_enabled,
    paused_reason=CASE WHEN p_enabled THEN NULL ELSE s.paused_reason END,
    paused_by=CASE WHEN p_enabled THEN s.paused_by ELSE p_actor END,
    changed_by=p_actor,changed_at=clock_timestamp()
    WHERE s.schedule_id=schedule.schedule_id;
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope,detail)
    VALUES(gen_random_uuid(),p_actor,'job-schedule-changed',p_correlation,job.job_id,
      jsonb_build_object('kind','district','customerId',p_customer),
      CASE WHEN p_enabled THEN 'resumed' ELSE 'paused' END);
  RETURN jsonb_build_object('jobId',job.job_id,'correlationId',p_correlation,
    'schedule',cc.job_schedule_answer(schedule.schedule_id),
    'settings',cc.job_settings(p_customer));
END;
$$;

CREATE OR REPLACE FUNCTION cc.delete_job_schedule(p_actor uuid,p_version integer,p_customer text,
  p_display_id text,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; schedule cc.job_schedules;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR
      p_correlation IS NULL THEN
    RAISE EXCEPTION 'The job schedule request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.display_id=p_display_id AND j.deleted_at IS NULL FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  SELECT * INTO schedule FROM cc.job_schedules s WHERE s.job_id=job.job_id AND s.deleted_at IS NULL FOR UPDATE;
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  IF schedule.schedule_id IS NULL THEN
    RAISE EXCEPTION 'The job holds no schedule.' USING ERRCODE='22023',
      DETAIL='schedule-not-found';
  END IF;
  IF schedule.system THEN
    RAISE EXCEPTION 'A system schedule cannot be deleted.' USING ERRCODE='22023',
      DETAIL='schedule-protected';
  END IF;
  IF schedule.created_by<>p_actor AND NOT cc.full_platform_administrator(p_actor) AND NOT EXISTS(
      SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='jobs:manage' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'The schedule is not permitted.' USING ERRCODE='22023',
      DETAIL='forbidden';
  END IF;
  UPDATE cc.job_schedules s SET deleted_at=clock_timestamp(),deleted_by=p_actor
    WHERE s.schedule_id=schedule.schedule_id;
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope,detail)
    VALUES(gen_random_uuid(),p_actor,'job-schedule-changed',p_correlation,job.job_id,
      jsonb_build_object('kind','district','customerId',p_customer),'deleted');
  RETURN jsonb_build_object('jobId',job.job_id,'correlationId',p_correlation,
    'deletedScheduleId',schedule.schedule_id,'schedule',NULL,
    'settings',cc.job_settings(p_customer));
END;
$$;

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
    AND j.deleted_at IS NULL FOR UPDATE;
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
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope,detail)
    VALUES(gen_random_uuid(),p_actor,'job-cancel-requested',p_correlation,job.job_id,
      jsonb_build_object('kind','district','customerId',p_customer),
      'execution:'||execution.number::text);
  PERFORM cc.record_job_change(job.job_id,false);
  RETURN jsonb_build_object('outcome','requested','executionId',execution.execution_id);
END;
$$;

CREATE OR REPLACE FUNCTION cc.begin_job_execution(p_customer text,p_job uuid,p_trigger text,
  p_kestra_execution text,p_steps text[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; job_type cc.job_type_kinds; schedule cc.job_schedules;
  existing cc.job_executions; run_subject uuid; run_subject_version integer; coverage text;
  listed_action text; any_admitted boolean:=false; refused boolean:=false; created_id uuid;
  next_number integer; publication jsonb;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_trigger IS NULL OR p_kestra_execution IS NULL OR
      p_steps IS NULL OR cardinality(p_steps)=0 OR p_trigger NOT IN ('start','schedule') OR
      (SELECT count(DISTINCT s)<>count(*) FROM unnest(p_steps) s) THEN
    RAISE EXCEPTION 'The job execution request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The job row locks first, and the customer fence runs before every other read.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023';
  END IF;
  IF job.type IS NULL THEN
    RAISE EXCEPTION 'The job holds no job type.' USING ERRCODE='22023';
  END IF;
  -- A repeated Kestra execution answers its row and writes nothing (design 6.5). A refused row
  -- repeats its refusal code so the worker replays the same refused run.
  SELECT * INTO existing FROM cc.job_executions e
    WHERE e.kestra_execution_id=p_kestra_execution FOR UPDATE;
  IF existing.execution_id IS NOT NULL THEN
    IF existing.job_id<>p_job THEN
      RAISE EXCEPTION 'The Kestra execution belongs to another job.' USING ERRCODE='22023';
    END IF;
    RETURN jsonb_build_object('executionId',existing.execution_id,'number',existing.number,
      'folderPath',existing.folder_path,'publication',NULL,
      'failure',CASE WHEN existing.failure='permission-changed' THEN 'permission-changed' END);
  END IF;
  -- Ruling 3: the 7b supersede check applies to the `start` trigger only.
  IF p_trigger='start' AND job.type IN ('deviceFullSync','userFullSync') THEN
    PERFORM pg_advisory_xact_lock(724017,hashtext(p_customer||':'||job.type));
    IF EXISTS(SELECT 1 FROM cc.jobs j WHERE j.customer_id=p_customer AND j.type=job.type AND
        j.deleted_at IS NULL AND j.job_id<>p_job AND (j.created_at>job.created_at OR
          (j.created_at=job.created_at AND j.job_id::text>p_job::text))) THEN
      RAISE EXCEPTION 'The full sync job was replaced.' USING ERRCODE='22023',
        DETAIL='job-superseded';
    END IF;
  END IF;
  -- The schedule row locks second, as the 11a writers lock it. A mismatch stays the refusal of
  -- `cc.create_job_execution`, which creates no row.
  SELECT * INTO schedule FROM cc.job_schedules s WHERE s.job_id=p_job AND s.deleted_at IS NULL FOR UPDATE;
  IF (schedule.schedule_id IS NULL) <> (p_trigger='start') THEN
    RETURN cc.create_job_execution(p_customer,p_job,p_trigger,p_kestra_execution,p_steps);
  END IF;
  SELECT * INTO job_type FROM cc.job_type_kinds t WHERE t.type=job.type;
  IF job_type.type IS NULL THEN
    RETURN cc.create_job_execution(p_customer,p_job,p_trigger,p_kestra_execution,p_steps);
  END IF;
  -- A schedule trigger reaches the revalidation only for an enabled, unended schedule. The claim
  -- already refuses a paused or ended schedule; a direct begin keeps the same refusal.
  IF p_trigger='schedule' THEN
    IF NOT schedule.enabled THEN
      RAISE EXCEPTION 'The job schedule is disabled.' USING ERRCODE='22023';
    END IF;
    IF schedule.end_date IS NOT NULL AND
        (clock_timestamp() AT TIME ZONE schedule.timezone)::date>schedule.end_date THEN
      RAISE EXCEPTION 'The job schedule ended.' USING ERRCODE='22023';
    END IF;
  END IF;
  -- Ruling 6 and Ruling 11: the run subject is the job requester for `start` and the schedule
  -- creator for `schedule`. A system schedule skips the subject check: its reserved principal
  -- holds no grant, and the full sync needs no person grant. The current permission version is
  -- read after the principal row lock, never the version of the create.
  IF p_trigger='schedule' THEN
    IF NOT schedule.system THEN run_subject:=schedule.created_by; END IF;
  ELSE
    run_subject:=job.requested_by;
  END IF;
  IF run_subject IS NOT NULL THEN
    PERFORM 1 FROM cc.application_principals p WHERE p.id=run_subject FOR KEY SHARE;
    SELECT p.permission_version INTO run_subject_version FROM cc.application_principals p
      WHERE p.id=run_subject AND p.enabled;
    IF run_subject_version IS NULL THEN
      refused:=true;
    ELSIF job_type.coverage_any_actions IS NOT NULL THEN
      -- The 052 row admits the requester when any listed action admits it. An asset action uses
      -- the coverage and scoped target path fence of the single-action branch; an action outside
      -- the asset catalog uses the matching platform or district grant, as `cc.create_job` does.
      FOREACH listed_action IN ARRAY job_type.coverage_any_actions LOOP
        IF EXISTS(SELECT 1 FROM cc.asset_actions a WHERE a.action=listed_action) THEN
          coverage:=cc.asset_coverage(run_subject,run_subject_version,listed_action);
          IF coverage IN ('all','scoped') AND (coverage='all' OR
              job.target_org_unit_paths IS NULL OR NOT EXISTS(
                SELECT 1 FROM unnest(job.target_org_unit_paths) AS target_path(value)
                WHERE NOT EXISTS(
                  SELECT 1 FROM cc.access_scope_paths s WHERE s.principal_id=run_subject AND
                    s.action=listed_action AND s.org_unit_path=target_path.value))) THEN
            any_admitted:=true;
          END IF;
        ELSIF EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=run_subject AND
            g.action=listed_action AND (g.scope='{"kind":"platform"}'::jsonb OR
            (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
          any_admitted:=true;
        END IF;
        EXIT WHEN any_admitted;
      END LOOP;
      IF NOT any_admitted THEN refused:=true; END IF;
    ELSIF job_type.coverage_action IS NOT NULL THEN
      coverage:=cc.asset_coverage(run_subject,run_subject_version,job_type.coverage_action);
      IF coverage IS NULL OR coverage NOT IN ('all','scoped') THEN
        refused:=true;
      ELSIF coverage='scoped' AND job.target_org_unit_paths IS NOT NULL AND EXISTS(
          SELECT 1 FROM unnest(job.target_org_unit_paths) AS target_path(value) WHERE NOT EXISTS(
            SELECT 1 FROM cc.access_scope_paths s WHERE s.principal_id=run_subject AND
              s.action=job_type.coverage_action AND s.org_unit_path=target_path.value)) THEN
        refused:=true;
      END IF;
    ELSIF (SELECT count(DISTINCT g.action) FROM cc.application_grants g
        WHERE g.principal_id=run_subject AND g.action=ANY(job_type.start_permissions) AND
        (g.scope='{"kind":"platform"}'::jsonb OR
        (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))
        <> cardinality(job_type.start_permissions) THEN
      refused:=true;
    END IF;
    -- The run action fences of 065. A type that names an action permission needs
    -- `cc.write_capable` for the job action, and every action of the type's coverage list needs
    -- coverage all or scoped. Both fences name no type and read the rule from the type row.
    IF NOT refused AND job_type.requires_write_capable AND
        NOT cc.write_capable(run_subject,p_customer,job.action) THEN
      refused:=true;
    END IF;
    IF NOT refused AND job_type.coverage_all_actions IS NOT NULL AND EXISTS(
        SELECT 1 FROM unnest(job_type.coverage_all_actions) AS required(action)
        WHERE COALESCE(cc.asset_coverage(run_subject,run_subject_version,required.action)
          IN ('all','scoped'),false) IS NOT TRUE) THEN
      refused:=true;
    END IF;
  END IF;
  IF NOT refused THEN
    RETURN cc.create_job_execution(p_customer,p_job,p_trigger,p_kestra_execution,p_steps);
  END IF;
  -- Ruling 8: a refused schedule run pauses its schedule in the same transaction. `changed_by`
  -- stays the last person or seed that changed the row.
  IF p_trigger='schedule' THEN
    UPDATE cc.job_schedules s SET enabled=false,paused_reason='permission-changed',
      changed_at=clock_timestamp() WHERE s.schedule_id=schedule.schedule_id;
  END IF;
  SELECT COALESCE(max(e.number),0)+1 INTO next_number FROM cc.job_executions e
    WHERE e.job_id=p_job;
  created_id:=gen_random_uuid();
  -- Design section 5, refused-run pause. The event has no actor, and its correlation is the
  -- refused execution ID (eng-lead ruling P2).
  IF p_trigger='schedule' THEN
    INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope,detail)
      VALUES(gen_random_uuid(),NULL,'job-schedule-changed',created_id,p_job,
        jsonb_build_object('kind','district','customerId',p_customer),
        'paused:permission-changed');
  END IF;
  INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,folder_path,
    failure,run_subject)
    VALUES(created_id,p_job,next_number,p_trigger,p_kestra_execution,
      p_job::text||'/'||created_id::text,'permission-changed',run_subject);
  INSERT INTO cc.job_execution_steps(execution_id,step_name,position)
    SELECT created_id,s.step,(s.position-1)::integer
      FROM unnest(p_steps) WITH ORDINALITY s(step,position);
  publication:=cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('executionId',created_id,'number',next_number,
    'folderPath',p_job::text||'/'||created_id::text,'publication',publication,
    'failure','permission-changed');
END;
$$;

CREATE OR REPLACE FUNCTION cc.abandon_job(p_actor uuid,p_version integer,p_customer text,p_job uuid)
  RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR p_version<1 THEN
    RAISE EXCEPTION 'The job abandon request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL FOR UPDATE;
  IF job.job_id IS NULL THEN
    RETURN jsonb_build_object('outcome','missing');
  END IF;
  IF job.requested_by<>p_actor OR job.status<>'accepted' OR
      EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=p_job) THEN
    RETURN jsonb_build_object('outcome','kept');
  END IF;
  UPDATE cc.jobs j SET deleted_at=clock_timestamp(),deleted_by=p_actor WHERE j.job_id=p_job;
  UPDATE cc.import_plans p SET deleted_at=clock_timestamp(),deleted_by=p_actor
    WHERE p.apply_job_id=p_job AND p.deleted_at IS NULL;
  DELETE FROM cc.job_publications p WHERE p.job_id=p_job;
  RETURN jsonb_build_object('outcome','abandoned');
END;
$$;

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

CREATE OR REPLACE FUNCTION cc.read_job_schedule(p_actor uuid,p_version integer,p_customer text,
  p_display_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; schedule_id uuid;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL THEN
    RAISE EXCEPTION 'The job schedule request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.display_id=p_display_id AND j.deleted_at IS NULL;
  IF job.job_id IS NULL OR
      NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  SELECT s.schedule_id INTO schedule_id FROM cc.job_schedules s WHERE s.job_id=job.job_id AND s.deleted_at IS NULL;
  IF schedule_id IS NULL THEN RETURN NULL; END IF;
  RETURN cc.job_schedule_answer(schedule_id);
END;
$$;

CREATE OR REPLACE FUNCTION cc.claim_job_schedule_run(p_customer text,p_job uuid,p_schedule uuid,
  p_kestra_execution text,p_due_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; schedule cc.job_schedules; existing_skip cc.job_schedule_skips;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_schedule IS NULL OR p_kestra_execution IS NULL OR
      p_due_at IS NULL OR length(p_kestra_execution) NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'The job schedule claim is invalid.' USING ERRCODE='22023';
  END IF;
  -- The job row locks first, and the customer fence runs before every other read.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL FOR UPDATE;
  IF job.job_id IS NULL THEN
    RETURN jsonb_build_object('run',false,'reason','gone');
  END IF;
  SELECT * INTO schedule FROM cc.job_schedules s WHERE s.job_id=p_job AND s.deleted_at IS NULL;
  IF schedule.schedule_id IS NULL OR schedule.schedule_id<>p_schedule THEN
    RETURN jsonb_build_object('run',false,'reason','gone');
  END IF;
  -- A repeated Kestra execution ID answers the same skip and writes nothing.
  SELECT * INTO existing_skip FROM cc.job_schedule_skips k
    WHERE k.kestra_execution_id=p_kestra_execution;
  IF existing_skip.skip_id IS NOT NULL THEN
    IF existing_skip.schedule_id=schedule.schedule_id THEN
      RETURN jsonb_build_object('run',false,'reason','overlap');
    END IF;
    RAISE EXCEPTION 'The Kestra execution belongs to another schedule.' USING ERRCODE='22023';
  END IF;
  IF NOT schedule.enabled THEN
    RETURN jsonb_build_object('run',false,'reason','paused');
  END IF;
  IF schedule.end_date IS NOT NULL AND
      (clock_timestamp() AT TIME ZONE schedule.timezone)::date>schedule.end_date THEN
    RETURN jsonb_build_object('run',false,'reason','ended');
  END IF;
  IF EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=p_job AND
      e.status NOT IN ('completed','completed-with-errors','failed','needs-review','cancelled')) THEN
    INSERT INTO cc.job_schedule_skips(schedule_id,kestra_execution_id,due_at,reason)
      VALUES(schedule.schedule_id,p_kestra_execution,p_due_at,'overlap');
    RETURN jsonb_build_object('run',false,'reason','overlap');
  END IF;
  RETURN jsonb_build_object('run',true);
END;
$$;

CREATE OR REPLACE FUNCTION cc.lock_job_schedule_flow(p_customer text,p_job uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF p_customer IS NULL OR p_job IS NULL THEN
    RAISE EXCEPTION 'The job schedule flow lock is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM cc.jobs j WHERE j.customer_id=p_customer AND j.job_id=p_job AND j.deleted_at IS NULL FOR UPDATE;
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION cc.sync_jobs_running(p_customer text,p_type text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT p_customer IS NOT NULL AND p_type IN ('device','user') AND EXISTS(
    SELECT 1 FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.entity_type=p_type AND j.deleted_at IS NULL AND
      j.type IN ('deviceSync','userSync') AND j.created_at>clock_timestamp()-interval '2 hours' AND
      NOT EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id AND
        e.status IN ('completed','completed-with-errors','failed','needs-review','cancelled')));
$$;

CREATE OR REPLACE FUNCTION cc.begin_device_preview_confirm(p_actor uuid,p_version integer,p_customer text,
  p_job uuid,p_preview jsonb,p_digest_matches boolean,p_phrase text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; subject text; existing cc.jobs; expected_phrase text;
BEGIN
  -- S2: every input holds a value of its domain, or the call rejects before any lock.
  IF p_actor IS NULL OR p_version IS NULL OR p_version<1 OR p_customer IS NULL OR p_job IS NULL OR
    p_digest_matches IS NULL OR char_length(p_phrase)>64 OR
    jsonb_typeof(p_preview) IS DISTINCT FROM 'object' OR
    jsonb_typeof(p_preview->'createdBy') IS DISTINCT FROM 'string' OR
    NOT pg_input_is_valid(p_preview->>'createdBy','uuid') OR
    jsonb_typeof(p_preview->'permissionVersion') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'permissionVersion','') !~ '^[0-9]{1,9}$' OR
    jsonb_typeof(p_preview->'generation') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'generation','') !~ '^[0-9]{1,9}$' OR
    COALESCE(p_preview->>'action','') NOT IN ('annotated-location','reboot','wipe-users','powerwash',
      'disable','reenable','deprovision') OR
    jsonb_typeof(p_preview->'actionVersion') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'actionVersion','') !~ '^[0-9]{1,9}$' OR
    jsonb_typeof(p_preview->'conflicts') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'conflicts','') !~ '^[0-9]{1,9}$' OR
    jsonb_typeof(p_preview->'eligible') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'eligible','') !~ '^[0-9]{1,9}$' OR
    jsonb_typeof(p_preview->'expiresAt') IS DISTINCT FROM 'string' OR
    NOT pg_input_is_valid(p_preview->>'expiresAt','timestamptz') THEN
    RAISE EXCEPTION 'The preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, before any row lock. It serializes a replayed or
  -- concurrent confirmation with the transaction of the first one, so the existing check below
  -- reads its committed job row.
  PERFORM pg_advisory_xact_lock(7240173008);
  -- The creator check comes before every other answer.
  IF (p_preview->>'createdBy')::uuid<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- S3: current authority and the frozen versions are checked before the existing receipt, so a
  -- revoked grant, a disabled principal, or an obsolete version never receives the receipt of a
  -- job it no longer may see.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT cc.write_capable(p_actor,p_customer,p_preview->>'action') OR
    (p_preview->>'permissionVersion')::integer<>p_version THEN
    RETURN jsonb_build_object('outcome','permission-changed');
  END IF;
  -- The preview's frozen action version must still be current. Annotated-location runs version 3;
  -- a command and a status change stay at version 1.
  IF ((p_preview->>'actionVersion')::integer<>
      CASE WHEN p_preview->>'action'='annotated-location' THEN 3 ELSE 1 END) THEN
    RETURN jsonb_build_object('outcome','preview-changed');
  END IF;
  -- A preview that froze a conflict device never confirms, and it creates no job.
  IF (p_preview->>'conflicts')::integer>0 THEN
    RETURN jsonb_build_object('outcome','preview-conflict');
  END IF;
  -- A preview holds one derived job ID. A replayed or concurrent confirm finds that job row and
  -- answers its receipt.
  SELECT * INTO existing FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.kind IN ('device-update','device-command','device-status');
  IF existing.job_id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','existing','receipt',cc.device_update_receipt(p_job));
  END IF;
  -- The clock reads after the lock. The caller's summary holds expiresAt, so this read uses the
  -- database clock as the released function does.
  IF (p_preview->>'expiresAt')::timestamptz<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',p_preview->>'expiresAt');
  END IF;
  IF p_digest_matches IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','preview-changed');
  END IF;
  -- The typed phrase of the action (D7, ruling 3). The action fixes the phrase, so no column stores
  -- it. An action without a phrase expects an absent phrase. The caller trims its input, so this
  -- comparison is exact. A mismatch creates no job.
  expected_phrase:=CASE p_preview->>'action'
    WHEN 'wipe-users' THEN 'WIPE'
    WHEN 'powerwash' THEN 'POWERWASH'
    WHEN 'deprovision' THEN 'DEPROVISION' END;
  IF p_phrase IS DISTINCT FROM expected_phrase THEN
    RETURN jsonb_build_object('outcome','phrase-mismatch');
  END IF;
  -- The connection row locks after the global access lock and before the job row of cc.create_job.
  -- The subject stays inside this function, so no principal needs connection:read.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  IF connection.customer_id IS DISTINCT FROM p_customer OR NOT connection.active OR
    connection.generation<>(p_preview->>'generation')::integer THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  SELECT g.delegated_subject INTO subject FROM cc.google_credentials g WHERE g.id=connection.credential_id;
  IF subject IS NULL THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  IF (p_preview->>'eligible')::integer=0 THEN
    RETURN jsonb_build_object('outcome','nothing-to-update');
  END IF;
  RETURN jsonb_build_object('outcome','ready');
END;
$$;

CREATE OR REPLACE FUNCTION cc.finish_device_preview_confirm(p_actor uuid,p_version integer,p_customer text,
  p_job uuid,p_preview jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; connection cc.google_connection; subject text; now_at timestamptz;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_version<1 OR p_customer IS NULL OR p_job IS NULL OR
    jsonb_typeof(p_preview) IS DISTINCT FROM 'object' OR
    jsonb_typeof(p_preview->'permissionVersion') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'permissionVersion','') !~ '^[0-9]{1,9}$' OR
    jsonb_typeof(p_preview->'generation') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'generation','') !~ '^[0-9]{1,9}$' OR
    COALESCE(p_preview->>'action','') NOT IN ('annotated-location','reboot','wipe-users','powerwash',
      'disable','reenable','deprovision') OR
    jsonb_typeof(p_preview->'expiresAt') IS DISTINCT FROM 'string' OR
    NOT pg_input_is_valid(p_preview->>'expiresAt','timestamptz') THEN
    RAISE EXCEPTION 'The preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  -- The global access lock and the row order of the confirmation stay.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.kind IN ('device-update','device-command','device-status');
  IF job.job_id IS NULL OR job.requested_by<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- The permission checks repeat, because the job row was created in this transaction and an
  -- access change can commit in a wait.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT cc.write_capable(p_actor,p_customer,p_preview->>'action') OR
    (p_preview->>'permissionVersion')::integer<>p_version THEN
    RETURN jsonb_build_object('outcome','permission-changed');
  END IF;
  -- The connection row locks after the global access lock, as the confirmation locks it.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  IF connection.customer_id IS DISTINCT FROM p_customer OR NOT connection.active OR
    connection.generation<>(p_preview->>'generation')::integer THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  SELECT g.delegated_subject INTO subject FROM cc.google_credentials g WHERE g.id=connection.credential_id;
  IF subject IS NULL THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  -- The clock reads again after the last blocking lock.
  now_at:=clock_timestamp();
  IF (p_preview->>'expiresAt')::timestamptz<=now_at THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',p_preview->>'expiresAt');
  END IF;
  RETURN jsonb_build_object('outcome','created','receipt',cc.device_update_receipt(p_job));
END;
$$;

CREATE OR REPLACE FUNCTION cc.begin_user_category_confirm(p_actor uuid,p_version integer,p_customer text,
  p_generation integer,p_job uuid,p_plan jsonb,p_digest_matches boolean,p_phrase_matches boolean)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; category cc.user_attribute_categories; existing cc.jobs;
  now_at timestamptz;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_generation IS NULL OR
      p_job IS NULL OR p_digest_matches IS NULL OR p_phrase_matches IS NULL OR
      p_version<1 OR p_generation<1 OR
      jsonb_typeof(p_plan) IS DISTINCT FROM 'object' OR
      COALESCE(pg_input_is_valid(p_plan->>'createdBy','uuid'),false) IS NOT TRUE OR
      jsonb_typeof(p_plan->'permissionVersion') IS DISTINCT FROM 'number' OR
      COALESCE(p_plan->>'permissionVersion','') !~ '^[0-9]+$' OR
      COALESCE(p_plan->>'action','') NOT IN ('create-category','edit-category','delete-category') OR
      jsonb_typeof(p_plan->'expiresAt') IS DISTINCT FROM 'string' OR
      NOT pg_input_is_valid(p_plan->>'expiresAt','timestamptz') OR
      ((p_plan->>'action'='create-category') IS DISTINCT FROM
        (p_plan->'schemaId' IS NULL OR p_plan->'schemaId'='null'::jsonb)) OR
      ((p_plan->>'action'='create-category') IS DISTINCT FROM
        (p_plan->'baseEtag' IS NULL OR p_plan->'baseEtag'='null'::jsonb)) OR
      (p_plan->>'schemaId' IS NOT NULL AND p_plan->'schemaId'<>'null'::jsonb AND
        (jsonb_typeof(p_plan->'schemaId')<>'string' OR char_length(p_plan->>'schemaId') NOT BETWEEN 1 AND 200)) OR
      (p_plan->'baseEtag' IS NOT NULL AND p_plan->'baseEtag'<>'null'::jsonb AND
        (jsonb_typeof(p_plan->'baseEtag')<>'string' OR char_length(p_plan->>'baseEtag') NOT BETWEEN 1 AND 1024)) THEN
    RAISE EXCEPTION 'The category plan confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, before any row lock. It is the lock of the released
  -- confirmation, so the category writers of both paths serialize.
  PERFORM pg_advisory_xact_lock(7240173008);
  -- The creator check comes before every other answer, as the released function reads its plan row
  -- to its creator only (guard G13).
  IF (p_plan->>'createdBy')::uuid<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- Current authority and the frozen permission version come before the existing receipt, so a
  -- revoked grant never receives the receipt of a job it no longer may see.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='users:schema-manage' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  IF (p_plan->>'permissionVersion')::integer<>p_version THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- A plan that holds a job never creates another one (Ruling 8). The job ID is a name-based UUID
  -- of the plan ID, so a replay or a concurrent confirm reads this row.
  SELECT * INTO existing FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.type='userSchemaChange';
  IF existing.job_id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','existing','jobId',existing.job_id,
      'displayId',existing.display_id);
  END IF;
  IF (p_plan->>'expiresAt')::timestamptz<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','plan-expired','expiresAt',p_plan->>'expiresAt');
  END IF;
  IF p_digest_matches IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','plan-changed');
  END IF;
  IF p_phrase_matches IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','phrase-mismatch');
  END IF;
  -- B section 6.2: the plan froze a cached etag, and the confirm compares the cache again. A
  -- category that changed or vanished answers category-changed before any job exists (guard G14).
  IF p_plan->>'action'<>'create-category' THEN
    -- The category set lock serializes the lookup with a whole-set replacement.
    PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
    SELECT * INTO category FROM cc.user_attribute_categories c
      WHERE c.customer_id=p_customer AND c.schema_id=p_plan->>'schemaId' FOR SHARE;
    IF category.schema_id IS NULL OR category.etag IS DISTINCT FROM p_plan->>'baseEtag' THEN
      RETURN jsonb_build_object('outcome','category-changed');
    END IF;
  END IF;
  -- The connection row locks after the category row and before the job row of `cc.create_job`.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  IF connection.customer_id IS DISTINCT FROM p_customer OR
      connection.generation<>p_generation THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  now_at:=clock_timestamp();
  RETURN jsonb_build_object('outcome','ready','generation',connection.generation,
    'checkedAt',to_char(now_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
END;
$$;

CREATE OR REPLACE FUNCTION cc.finish_user_category_confirm(p_actor uuid,p_version integer,p_customer text,
  p_job uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR p_version<1 THEN
    RAISE EXCEPTION 'The category plan confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.type='userSchemaChange';
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The category job does not exist.' USING ERRCODE='22023';
  END IF;
  -- The principal row locks FOR KEY SHARE here too, as `cc.create_job` locks it.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='users:schema-manage' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'User schema manage authority is required.' USING ERRCODE='42501';
  END IF;
  RETURN jsonb_build_object('outcome','finished','jobId',job.job_id);
END;
$$;

CREATE OR REPLACE FUNCTION cc.begin_user_value_confirm(p_actor uuid,p_version integer,p_customer text,
  p_generation integer,p_job uuid,p_preview jsonb,p_digest_matches boolean,p_conflict boolean,
  p_has_eligible boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; category cc.user_attribute_categories; existing cc.jobs;
  etag_row record; bad integer;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_generation IS NULL OR
      p_job IS NULL OR p_digest_matches IS NULL OR p_conflict IS NULL OR p_has_eligible IS NULL OR
      p_version<1 OR p_generation<1 OR
      jsonb_typeof(p_preview) IS DISTINCT FROM 'object' OR
      COALESCE(pg_input_is_valid(p_preview->>'createdBy','uuid'),false) IS NOT TRUE OR
      jsonb_typeof(p_preview->'permissionVersion') IS DISTINCT FROM 'number' OR
      COALESCE(p_preview->>'permissionVersion','') !~ '^[0-9]+$' OR
      (p_preview->>'permissionVersion')::integer<1 OR
      COALESCE(p_preview->>'source','') NOT IN ('selection','edit-list') OR
      jsonb_typeof(p_preview->'expiresAt') IS DISTINCT FROM 'string' OR
      NOT pg_input_is_valid(p_preview->>'expiresAt','timestamptz') OR
      jsonb_typeof(p_preview->'etags') IS DISTINCT FROM 'array' OR
      jsonb_array_length(p_preview->'etags')>100 THEN
    RAISE EXCEPTION 'The value preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_preview->'etags') e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      COALESCE(e->>'schemaName','') !~ '^[A-Za-z0-9_-]{1,200}$' OR
      COALESCE(e->>'etag','')='' OR char_length(e->>'etag')>200;
  IF bad>0 OR
      (SELECT count(DISTINCT e->>'schemaName') FROM jsonb_array_elements(p_preview->'etags') e)
      <>jsonb_array_length(p_preview->'etags') THEN
    RAISE EXCEPTION 'The value preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, before any row lock. It is the lock of the released
  -- confirmation, so the value writers of both paths serialize.
  PERFORM pg_advisory_xact_lock(7240173008);
  -- The creator check comes before every other answer, as the released function reads its preview
  -- row to its creator only (guard G12).
  IF (p_preview->>'createdBy')::uuid<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- Current authority and the frozen permission version come before the existing receipt, so a
  -- revoked grant never receives the receipt of a job it no longer may see. A selection preview
  -- needs `users:bulk-actions` beside `users:write` (Ruling 1, guard G9).
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='users:write' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) OR
    (p_preview->>'source'='selection' AND NOT EXISTS(SELECT 1 FROM cc.application_grants g
      WHERE g.principal_id=p_actor AND g.action='users:bulk-actions' AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  IF (p_preview->>'permissionVersion')::integer<>p_version THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- A preview that holds a job never creates another one (Ruling 7). The job ID is a name-based
  -- UUID of the preview ID, so a replay or a concurrent confirm reads this row.
  SELECT * INTO existing FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.type='userAttributeUpdate';
  IF existing.job_id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','existing','jobId',existing.job_id,
      'displayId',existing.display_id);
  END IF;
  IF (p_preview->>'expiresAt')::timestamptz<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',p_preview->>'expiresAt');
  END IF;
  -- The three summary answers keep today's order: digest, conflict, then eligible count (B5,
  -- Ruling 3). They come before the category and connection locks, as in 028:484-501.
  IF p_digest_matches IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','preview-changed');
  END IF;
  IF p_conflict IS TRUE THEN
    RETURN jsonb_build_object('outcome','preview-conflict');
  END IF;
  IF p_has_eligible IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','nothing-to-update');
  END IF;
  -- B section 6.2: the preview froze each category etag, and the confirm compares the cache again.
  -- The customer category-set lock serializes this reread with the whole-set replacement (021,
  -- 026). Without it, a waiting lookup skips a tuple that the replacement deleted instead of
  -- observing its replacement. The global access lock came first, as rule G requires.
  PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
  -- The connection row locks after the preview row and before the job rows.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  -- Every blocking wait is behind us. A preview that reached its deadline during one of those
  -- waits refuses here, before any job exists.
  IF (p_preview->>'expiresAt')::timestamptz<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',p_preview->>'expiresAt');
  END IF;
  -- A category that changed or vanished answers category-changed before any job exists.
  FOR etag_row IN SELECT * FROM jsonb_array_elements(p_preview->'etags') e LOOP
    SELECT * INTO category FROM cc.user_attribute_categories c
      WHERE c.customer_id=p_customer AND c.schema_name=etag_row.value->>'schemaName';
    IF category.schema_id IS NULL OR category.etag IS DISTINCT FROM etag_row.value->>'etag' THEN
      RETURN jsonb_build_object('outcome','category-changed');
    END IF;
  END LOOP;
  IF connection.customer_id IS DISTINCT FROM p_customer OR
      connection.generation<>p_generation THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  RETURN jsonb_build_object('outcome','ready','generation',connection.generation,
    'checkedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
END;
$$;

CREATE OR REPLACE FUNCTION cc.finish_user_value_confirm(p_actor uuid,p_version integer,p_customer text,
  p_job uuid,p_bulk boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
      p_bulk IS NULL OR p_version<1 THEN
    RAISE EXCEPTION 'The value preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.type='userAttributeUpdate';
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The value job does not exist.' USING ERRCODE='22023';
  END IF;
  -- The principal row locks FOR KEY SHARE here too, as `cc.create_job` locks it.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='users:write' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) OR
    (p_bulk AND NOT EXISTS(SELECT 1 FROM cc.application_grants g
      WHERE g.principal_id=p_actor AND g.action='users:bulk-actions' AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))) THEN
    RAISE EXCEPTION 'User write authority is required.' USING ERRCODE='42501';
  END IF;
  RETURN jsonb_build_object('outcome','finished','jobId',job.job_id);
END;
$$;

CREATE OR REPLACE FUNCTION cc.device_sync_projection(p_customer text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  WITH jobs AS (
    SELECT j.job_id,j.created_at,
      EXISTS(SELECT 1 FROM cc.job_schedules s WHERE s.job_id=j.job_id AND s.system) AS seeded
    FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='deviceFullSync' AND j.deleted_at IS NULL),
  run AS (
    SELECT j.job_id,j.created_at,e.status,e.started_at,e.finished_at,e.failure
    FROM jobs j
    JOIN LATERAL (SELECT * FROM cc.job_executions e WHERE e.job_id=j.job_id
      ORDER BY e.number DESC LIMIT 1) e ON true
    ORDER BY j.created_at DESC,j.job_id DESC LIMIT 1),
  start AS (
    -- A start answers `running` before its execution row exists, as the released request did. The
    -- two-minute window is the running window of cc.create_full_sync_job. A seeded schedule job is
    -- a definition, not a started run, so it never enters that window.
    SELECT j.job_id,j.created_at FROM jobs j
    WHERE NOT j.seeded AND NOT EXISTS(
      SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
    ORDER BY j.created_at DESC,j.job_id DESC LIMIT 1),
  latest AS (
    SELECT c.status,c.started_at,c.finished_at,c.failure,c.created_at,
      c.created_at>clock_timestamp()-interval '2 minutes' AS young
    FROM (SELECT job_id,created_at,status,started_at,finished_at,failure FROM run
      UNION ALL
      SELECT job_id,created_at,NULL::text,NULL::timestamptz,NULL::timestamptz,NULL::text
        FROM start) c
    ORDER BY c.created_at DESC,c.job_id DESC LIMIT 1)
  -- A customer without a full sync job answers from the cache row only (ruling 3 of card 7z2).
  SELECT jsonb_build_object('customerId',c.customer_id,'generation',c.generation,
    'status',CASE
      WHEN latest.status IN ('queued','running','awaiting-devices') THEN 'running'
      WHEN latest.status IS NOT NULL AND latest.status<>'completed' THEN 'failed'
      WHEN latest.status='completed' AND s.observed_at IS NOT NULL THEN 'ready'
      WHEN latest.status='completed' THEN 'never'
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young THEN 'running'
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL THEN 'failed'
      WHEN s.observed_at IS NOT NULL THEN 'ready'
      ELSE 'never' END,
    'observedAt',s.observed_at,'deviceCount',COALESCE(s.device_count,0),
    -- The base schema holds the device failure codes only. Any other recorded reason answers the
    -- released `request-failed`, so a reader always parses the answer.
    'failure',CASE WHEN latest.status IS NOT NULL AND
        latest.status NOT IN ('queued','running','awaiting-devices','completed') THEN
        CASE WHEN latest.failure IN ('credential-rejected','delegation-not-authorized','api-not-enabled',
          'policy-restricted','network-failure','scope-mismatch','permission-denied','quota',
          'provider-unavailable','invalid-response','wrong-customer','request-failed','key-unavailable',
          'interrupted','orchestration-unavailable') THEN latest.failure
          ELSE 'request-failed' END
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young IS NOT TRUE
        THEN 'request-failed' END,
    'telemetryFailure',s.telemetry_failure,
    'startedAt',latest.started_at,
    'checkedAt',latest.finished_at,
    'stale',COALESCE(s.observed_at IS NOT NULL AND
      (latest.status IN ('failed','needs-review','cancelled') OR
        (latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young IS NOT TRUE) OR
        s.observed_at<clock_timestamp()-interval '24 hours'),false))
  FROM cc.google_connection c
  LEFT JOIN cc.device_sync_state s ON s.customer_id=c.customer_id
  LEFT JOIN latest ON true
  WHERE c.customer_id=p_customer;
$$;

CREATE OR REPLACE FUNCTION cc.user_sync_projection(p_customer text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  WITH jobs AS (
    SELECT j.job_id,j.created_at,
      EXISTS(SELECT 1 FROM cc.job_schedules s WHERE s.job_id=j.job_id AND s.system) AS seeded
    FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='userFullSync' AND j.deleted_at IS NULL),
  run AS (
    SELECT j.job_id,j.created_at,e.status,e.started_at,e.finished_at,e.failure
    FROM jobs j
    JOIN LATERAL (SELECT * FROM cc.job_executions e WHERE e.job_id=j.job_id
      ORDER BY e.number DESC LIMIT 1) e ON true
    ORDER BY j.created_at DESC,j.job_id DESC LIMIT 1),
  start AS (
    -- A start answers `running` before its execution row exists, as the released request did. The
    -- two-minute window is the running window of cc.create_full_sync_job. A seeded schedule job is
    -- a definition, not a started run, so it never enters that window.
    SELECT j.job_id,j.created_at FROM jobs j
    WHERE NOT j.seeded AND NOT EXISTS(
      SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
    ORDER BY j.created_at DESC,j.job_id DESC LIMIT 1),
  latest AS (
    SELECT c.status,c.started_at,c.finished_at,c.failure,c.created_at,
      c.created_at>clock_timestamp()-interval '2 minutes' AS young
    FROM (SELECT job_id,created_at,status,started_at,finished_at,failure FROM run
      UNION ALL
      SELECT job_id,created_at,NULL::text,NULL::timestamptz,NULL::timestamptz,NULL::text
        FROM start) c
    ORDER BY c.created_at DESC,c.job_id DESC LIMIT 1)
  SELECT jsonb_build_object('customerId',c.customer_id,'generation',c.generation,
    'status',CASE
      WHEN latest.status IN ('queued','running','awaiting-devices') THEN 'running'
      WHEN latest.status IS NOT NULL AND latest.status<>'completed' THEN 'failed'
      WHEN latest.status='completed' AND s.observed_at IS NOT NULL THEN 'ready'
      WHEN latest.status='completed' THEN 'never'
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young THEN 'running'
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL THEN 'failed'
      WHEN s.observed_at IS NOT NULL THEN 'ready'
      ELSE 'never' END,
    'observedAt',s.observed_at,'userCount',COALESCE(s.user_count,0),
    'failure',CASE WHEN latest.status IS NOT NULL AND
        latest.status NOT IN ('queued','running','awaiting-devices','completed') THEN
        CASE WHEN latest.failure IN ('credential-rejected','delegation-not-authorized','api-not-enabled',
          'policy-restricted','network-failure','scope-mismatch','permission-denied','quota',
          'provider-unavailable','invalid-response','wrong-customer','request-failed','key-unavailable',
          'interrupted','orchestration-unavailable') THEN latest.failure
          ELSE 'request-failed' END
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young IS NOT TRUE
        THEN 'request-failed' END,
    'startedAt',latest.started_at,
    'checkedAt',latest.finished_at,
    'stale',COALESCE(s.observed_at IS NOT NULL AND
      (latest.status IN ('failed','needs-review','cancelled') OR
        (latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young IS NOT TRUE) OR
        s.observed_at<clock_timestamp()-interval '24 hours'),false))
  FROM cc.google_connection c
  LEFT JOIN cc.user_sync_state s ON s.customer_id=c.customer_id
  LEFT JOIN latest ON true
  WHERE c.customer_id=p_customer;
$$;

CREATE OR REPLACE FUNCTION cc.visible_device_sync(p_actor uuid,p_version integer,p_customer text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE call jsonb; requester uuid; telemetry_requester uuid;
BEGIN
  call:=cc.device_sync_projection(p_customer);
  -- The newest full sync job with an execution, or the newest non-seeded job without one, names
  -- the requester of the failure. A seeded schedule job never names it.
  SELECT c.requested_by INTO requester FROM (
    SELECT j.job_id,j.created_at,j.requested_by FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='deviceFullSync' AND j.deleted_at IS NULL AND
      EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
    UNION ALL
    SELECT j.job_id,j.created_at,j.requested_by FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='deviceFullSync' AND j.deleted_at IS NULL AND
      NOT EXISTS(SELECT 1 FROM cc.job_schedules s WHERE s.job_id=j.job_id AND s.system) AND
      NOT EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
  ) c ORDER BY c.created_at DESC,c.job_id DESC LIMIT 1;
  SELECT s.telemetry_failure_requested_by INTO telemetry_requester FROM cc.device_sync_state s
    WHERE s.customer_id=p_customer;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,requester) THEN
    call:=jsonb_set(call,'{failure}','null'::jsonb);
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,telemetry_requester) THEN
    call:=jsonb_set(call,'{telemetryFailure}','null'::jsonb);
  END IF;
  RETURN call;
END;
$$;

CREATE OR REPLACE FUNCTION cc.visible_user_sync(p_actor uuid,p_version integer,p_customer text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE call jsonb; requester uuid;
BEGIN
  call:=cc.user_sync_projection(p_customer);
  -- The newest full sync job with an execution, or the newest non-seeded job without one, names
  -- the requester of the failure. A seeded schedule job never names it.
  SELECT c.requested_by INTO requester FROM (
    SELECT j.job_id,j.created_at,j.requested_by FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='userFullSync' AND j.deleted_at IS NULL AND
      EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
    UNION ALL
    SELECT j.job_id,j.created_at,j.requested_by FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='userFullSync' AND j.deleted_at IS NULL AND
      NOT EXISTS(SELECT 1 FROM cc.job_schedules s WHERE s.job_id=j.job_id AND s.system) AND
      NOT EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
  ) c ORDER BY c.created_at DESC,c.job_id DESC LIMIT 1;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,requester) THEN
    call:=jsonb_set(call,'{failure}','null'::jsonb);
  END IF;
  RETURN call;
END;
$$;

CREATE OR REPLACE FUNCTION cc.create_full_sync_job(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_type text,p_workflow text,p_correlation uuid,p_installer_concurrency integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE entity text; read_action text; refusal text; connection cc.google_connection;
  now_at timestamptz;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
      p_type IS NULL OR p_workflow IS NULL OR p_correlation IS NULL OR p_version<1 OR
      (p_installer_concurrency IS NOT NULL AND p_installer_concurrency NOT BETWEEN 1 AND 64) THEN
    RAISE EXCEPTION 'The full sync request is invalid.' USING ERRCODE='22023';
  END IF;
  entity:=CASE p_type WHEN 'deviceFullSync' THEN 'device' WHEN 'userFullSync' THEN 'user' END;
  IF entity IS NULL THEN
    RAISE EXCEPTION 'The job type is not available.' USING ERRCODE='22023',
      DETAIL='job-type-unavailable';
  END IF;
  read_action:=CASE entity WHEN 'device' THEN 'devices:read' ELSE 'users:read' END;
  refusal:=CASE entity WHEN 'user' THEN 'User read authority is required.'
    ELSE 'Device read authority is required.' END;
  -- The principal row locks FOR KEY SHARE first, as 043 cc.create_job takes it, so a disable or a
  -- permission change that committed during the wait cannot pass the check below.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
      DETAIL='permission-changed';
  END IF;
  IF cc.asset_covers_domain(p_actor,p_version,read_action) IS NOT TRUE THEN
    RAISE EXCEPTION '%',refusal USING ERRCODE='42501',DETAIL='domain-scope-required';
  END IF;
  -- Two starts of one type serialize on this key, so the running check below cannot pass twice
  -- under concurrency and the customer keeps one full sync at a time (guard G8).
  PERFORM pg_advisory_xact_lock(724017,hashtext(p_customer||':'||p_type));
  -- The connection row locks after the principal row, and the fence of the customer reads it.
  SELECT * INTO connection FROM cc.google_connection c
    WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF connection.generation IS NULL THEN
    RAISE EXCEPTION 'The customer does not exist.' USING ERRCODE='22023';
  END IF;
  now_at:=clock_timestamp();
  -- The repeated authority and connection checks run after the last blocking lock (guard G9). A
  -- coverage that no longer covers the domain refuses the start.
  IF cc.asset_covers_domain(p_actor,p_version,read_action) IS NOT TRUE THEN
    RAISE EXCEPTION '%',refusal USING ERRCODE='42501',DETAIL='domain-scope-required';
  END IF;
  IF connection.active IS NOT TRUE THEN
    RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
  END IF;
  -- One full sync of the entity type at a time. A seeded schedule job with no execution is a
  -- definition, not a running sync, so it blocks neither this start nor the first run. The
  -- refusal detail is the one the routes answer with 409 (design 7.2, behavior to keep).
  IF EXISTS(SELECT 1 FROM cc.jobs j WHERE j.customer_id=p_customer AND j.type=p_type AND j.deleted_at IS NULL AND
      (EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id AND
        e.status NOT IN ('completed','completed-with-errors','failed','needs-review','cancelled'))
      OR (NOT EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id) AND
        NOT EXISTS(SELECT 1 FROM cc.job_schedules s WHERE s.job_id=j.job_id AND s.system) AND
        j.created_at>now_at-interval '2 minutes'))) THEN
    RAISE EXCEPTION 'A full sync is running.' USING DETAIL=CASE entity WHEN 'device' THEN
      'device-sync-running' ELSE 'user-sync-running' END;
  END IF;
  -- The row, the number, and the publication stay those of `cc.create_job`. It repeats the read
  -- coverage after its own locks, so the start cannot pass on authority that a wait invalidated.
  RETURN cc.create_job(p_actor,p_version,p_customer,p_job,p_type,p_workflow,NULL,NULL,
    p_correlation,p_installer_concurrency,NULL);
END;
$$;

CREATE OR REPLACE FUNCTION cc.lock_import_plan(p_actor uuid,p_version integer,p_customer text,p_job uuid,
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
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL FOR UPDATE;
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

CREATE OR REPLACE FUNCTION cc.execute_import_plan(p_actor uuid,p_version integer,p_customer text,p_job uuid,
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
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL FOR UPDATE;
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
  SELECT * INTO plan FROM cc.import_plans p WHERE p.job_id=p_job AND p.deleted_at IS NULL FOR UPDATE;
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The apply job row takes the KEY SHARE lock of the plan foreign key here, before the final
  -- checks and the clock read (review round 1, R6). A writer that holds that row can let the plan
  -- expire while this call waits, so the expiry check below runs after the wait.
  SELECT * INTO apply FROM cc.jobs a WHERE a.job_id=p_apply_job AND a.customer_id=p_customer
    AND a.deleted_at IS NULL FOR KEY SHARE;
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
    AND j.kind='device-import' AND j.type='deviceImportValidate' AND j.deleted_at IS NULL;
  IF job.job_id IS NULL OR NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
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

CREATE OR REPLACE FUNCTION cc.cancel_import_plan(p_actor uuid,p_version integer,p_customer text,p_job uuid,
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
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL;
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
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-import' OR job.type<>'deviceImportValidate' THEN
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

CREATE OR REPLACE FUNCTION cc.apply_org_unit_sync(p_customer text,p_job uuid,p_units jsonb,p_read_at timestamptz,
  p_baseline_fingerprint text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; stored_read timestamptz; prior cc.org_unit_sync_applies;
  before_paths jsonb; path_changed boolean; hierarchy jsonb;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_units IS NULL OR p_read_at IS NULL OR
      p_baseline_fingerprint IS NULL THEN
    RAISE EXCEPTION 'The OrgUnit sync request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, as cc.publish_org_units takes it. The job fence
  -- is the first data read; a missing job of this customer and a job of another type refuse before
  -- any other read or write.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND OR job.type IS DISTINCT FROM 'orgUnitSync' THEN
    RAISE EXCEPTION 'The OrgUnit sync job does not exist.' USING ERRCODE='22023';
  END IF;
  -- The lock order of cc.publish_org_units: the principal row, then the connection row.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=job.requested_by FOR KEY SHARE;
  PERFORM cc.google_current_generation(p_customer,job.generation);
  -- Replay the accepted decision of this job read before any newer read can hide it.
  SELECT * INTO prior FROM cc.org_unit_sync_applies a
    WHERE a.job_id=p_job AND a.read_at=p_read_at AND a.customer_id=p_customer;
  IF FOUND THEN
    RETURN jsonb_build_object('applied',true,'pathChanged',prior.path_changed,
      'baselineFingerprint',prior.baseline_fingerprint,
      'hierarchy',cc.org_unit_hierarchy_answer(p_customer));
  END IF;
  -- The stored read time. An older listing writes nothing: no tree row, no event, no mark.
  SELECT h.refreshed_at INTO stored_read FROM cc.org_unit_hierarchy h WHERE h.customer_id=p_customer;
  IF stored_read IS NOT NULL AND p_read_at<stored_read THEN
    RETURN jsonb_build_object('applied',false,'pathChanged',false,
      'hierarchy',cc.org_unit_hierarchy_answer(p_customer));
  END IF;
  -- The comparison the worker made is stale when another publish changed the tree.
  IF p_baseline_fingerprint IS DISTINCT FROM cc.org_unit_tree_fingerprint(p_customer) THEN
    RETURN jsonb_build_object('applied',false,'pathChanged',false,'baselineChanged',true,
      'hierarchy',cc.org_unit_hierarchy_answer(p_customer));
  END IF;
  -- The paths before the publish. The comparison after it proves a kept unit with another path,
  -- the same rule that sets `renamed` inside cc.publish_org_units.
  SELECT COALESCE(jsonb_object_agg(u.org_unit_id,u.org_unit_path),'{}'::jsonb) INTO before_paths
    FROM cc.org_units u WHERE u.customer_id=p_customer;
  hierarchy:=cc.publish_org_units(p_customer,job.generation,p_units,job.requested_by);
  SELECT EXISTS(
    SELECT 1 FROM jsonb_each_text(before_paths) b
      JOIN cc.org_units u ON u.customer_id=p_customer AND u.org_unit_id=b.key
      WHERE u.org_unit_path IS DISTINCT FROM b.value
  ) INTO path_changed;
  -- The hierarchy stores the read time of the listing that produced it (Ruling 3).
  UPDATE cc.org_unit_hierarchy SET refreshed_at=p_read_at WHERE customer_id=p_customer;
  INSERT INTO cc.org_unit_sync_applies(job_id,read_at,customer_id,baseline_fingerprint,path_changed)
    VALUES(p_job,p_read_at,p_customer,p_baseline_fingerprint,path_changed);
  -- The event of cc.refresh_org_units, recorded as the job requester.
  INSERT INTO cc.security_events(id,event,actor_id,correlation_id,resource_scope)
    VALUES(gen_random_uuid(),'org-units-refreshed',job.requested_by,job.correlation_id,
      '{"kind":"platform"}');
  RETURN jsonb_build_object('applied',true,'pathChanged',path_changed,
    'baselineFingerprint',p_baseline_fingerprint,
    'hierarchy',cc.org_unit_hierarchy_answer(p_customer));
END;
$$;

CREATE OR REPLACE FUNCTION cc.apply_user_schema_sync(p_customer text,p_job uuid,p_categories jsonb,
  p_read_at timestamptz,p_baseline_fingerprint text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; stored_read timestamptz; prior cc.user_schema_sync_applies;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_categories IS NULL OR p_read_at IS NULL OR
      p_baseline_fingerprint IS NULL OR
      jsonb_typeof(p_categories) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'The user schema sync request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, as cc.apply_org_unit_sync takes it. The job fence
  -- is the first data read; a missing job of this customer and a job of another type refuse before
  -- any other read or write.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND OR job.type IS DISTINCT FROM 'userSchemaSync' THEN
    RAISE EXCEPTION 'The user schema sync job does not exist.' USING ERRCODE='22023';
  END IF;
  -- The lock order of cc.publish_org_units: the principal row, then the connection row.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=job.requested_by FOR KEY SHARE;
  PERFORM cc.google_current_generation(p_customer,job.generation);
  -- Replay the accepted decision of this job read before any newer read can hide it.
  SELECT * INTO prior FROM cc.user_schema_sync_applies a
    WHERE a.job_id=p_job AND a.read_at=p_read_at AND a.customer_id=p_customer;
  IF FOUND THEN
    RETURN jsonb_build_object('applied',true,
      'baselineFingerprint',prior.baseline_fingerprint);
  END IF;
  -- The category set lock of 021:187 in the lock order of cc.apply_user_category_job.
  PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
  -- The newest stored read time of the state row and of every category row. A CAT write stamps
  -- only its row, so a listing taken before that write must not remove or revert the category.
  SELECT GREATEST(
    COALESCE((SELECT s.read_at FROM cc.user_attribute_category_state s
      WHERE s.customer_id=p_customer),'-infinity'::timestamptz),
    COALESCE((SELECT max(c.read_at) FROM cc.user_attribute_categories c
      WHERE c.customer_id=p_customer),'-infinity'::timestamptz)
  ) INTO stored_read;
  IF p_read_at<stored_read THEN
    RETURN jsonb_build_object('applied',false);
  END IF;
  -- Bind the accepted write to the cache baseline that the worker diffed against.
  IF p_baseline_fingerprint IS DISTINCT FROM
      cc.user_attribute_category_fingerprint(p_customer) THEN
    RETURN jsonb_build_object('applied',false,'baselineChanged',true);
  END IF;
  PERFORM cc.store_user_attribute_categories(p_customer,p_categories,p_read_at);
  INSERT INTO cc.user_schema_sync_applies(job_id,read_at,customer_id,baseline_fingerprint)
    VALUES(p_job,p_read_at,p_customer,p_baseline_fingerprint);
  RETURN jsonb_build_object('applied',true,
    'baselineFingerprint',p_baseline_fingerprint);
END;
$$;

REVOKE ALL ON FUNCTION cc.create_job_execution(text,uuid,text,text,text[]),
  cc.apply_org_unit_sync(text,uuid,jsonb,timestamptz,text),
  cc.apply_user_schema_sync(text,uuid,jsonb,timestamptz,text),
  cc.create_job_schedule(uuid,integer,text,text,uuid,text,smallint[],integer,text,smallint,text,time,text,date,date),
  cc.change_job_schedule(uuid,integer,text,text,uuid,text,smallint[],integer,text,smallint,text,time,text,date,date),
  cc.set_job_schedule_enabled(uuid,integer,text,text,boolean,uuid),
  cc.delete_job_schedule(uuid,integer,text,text,uuid),
  cc.request_job_execution_cancel(uuid,integer,text,text,uuid),
  cc.begin_job_execution(text,uuid,text,text,text[]), cc.abandon_job(uuid,integer,text,uuid),
  cc.read_export_execution(uuid,integer,text,text,integer),
  cc.read_job_schedule(uuid,integer,text,text),
  cc.claim_job_schedule_run(text,uuid,uuid,text,timestamptz), cc.lock_job_schedule_flow(text,uuid),
  cc.sync_jobs_running(text,text),
  cc.begin_device_preview_confirm(uuid,integer,text,uuid,jsonb,boolean,text),
  cc.finish_device_preview_confirm(uuid,integer,text,uuid,jsonb),
  cc.begin_user_category_confirm(uuid,integer,text,integer,uuid,jsonb,boolean,boolean),
  cc.finish_user_category_confirm(uuid,integer,text,uuid),
  cc.begin_user_value_confirm(uuid,integer,text,integer,uuid,jsonb,boolean,boolean,boolean),
  cc.finish_user_value_confirm(uuid,integer,text,uuid,boolean), cc.device_sync_projection(text),
  cc.user_sync_projection(text), cc.visible_device_sync(uuid,integer,text),
  cc.visible_user_sync(uuid,integer,text),
  cc.create_full_sync_job(uuid,integer,text,uuid,text,text,uuid,integer),
  cc.lock_import_plan(uuid,integer,text,uuid,uuid,integer,text[]),
  cc.execute_import_plan(uuid,integer,text,uuid,uuid,integer,text[],uuid),
  cc.read_import_job(uuid,integer,text,text),
  cc.cancel_import_plan(uuid,integer,text,uuid,uuid,integer) FROM PUBLIC;
