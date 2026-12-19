-- The run action permission fences of FX-6 (qa finding D3). The type table gains two columns so
-- every type keeps its rule in its row: the device write types require
-- `cc.write_capable(subject, customer, job.action)` at `begin` and at schedule create, and the
-- export type requires coverage all or scoped for every listed action. `cc.begin_job_execution`
-- (050:82-226) and `cc.create_job_schedule` (046:236-325) are replaced with the same two fences
-- after their existing subject checks. A refused `begin` keeps the refusal path, the schedule
-- pause, and the answer of 050; a refused create raises the existing `forbidden` detail.
-- Both functions keep the grants of their original migrations because CREATE OR REPLACE keeps
-- the ACL. No table drops, no data migration, and no per-type branch is added to either function.

ALTER TABLE cc.job_type_kinds ADD COLUMN requires_write_capable boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN cc.job_type_kinds.requires_write_capable IS
  'True when a run subject and a schedule creator must pass cc.write_capable(subject, customer, job.action).';
ALTER TABLE cc.job_type_kinds ADD COLUMN coverage_all_actions text[]
  CHECK(coverage_all_actions IS NULL OR cardinality(coverage_all_actions)>0);
COMMENT ON COLUMN cc.job_type_kinds.coverage_all_actions IS
  'Every action whose effective coverage must be all or scoped. Null keeps no extra coverage check.';

UPDATE cc.job_type_kinds SET requires_write_capable=true
  WHERE type IN ('deviceUpdate','deviceStatus','deviceCommand');
UPDATE cc.job_type_kinds SET coverage_all_actions=
  ARRAY['devices:read','devices:bulk-actions','devices:export']
  WHERE type='deviceExport';

DO $$
BEGIN
  IF (SELECT count(*) FROM cc.job_type_kinds k WHERE k.requires_write_capable AND
      k.type IN ('deviceUpdate','deviceStatus','deviceCommand'))<>3 OR
      (SELECT count(*) FROM cc.job_type_kinds k WHERE k.requires_write_capable)<>3 THEN
    RAISE EXCEPTION 'The device write action permission rows are missing.';
  END IF;
  IF (SELECT count(*) FROM cc.job_type_kinds k WHERE k.type='deviceExport' AND
      k.coverage_all_actions=ARRAY['devices:read','devices:bulk-actions','devices:export'])<>1 THEN
    RAISE EXCEPTION 'The export coverage action row is missing.';
  END IF;
END
$$;

-- The 050 body with both fences after the subject checks.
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
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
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
        j.job_id<>p_job AND (j.created_at>job.created_at OR
          (j.created_at=job.created_at AND j.job_id::text>p_job::text))) THEN
      RAISE EXCEPTION 'The full sync job was replaced.' USING ERRCODE='22023',
        DETAIL='job-superseded';
    END IF;
  END IF;
  -- The schedule row locks second, as the 11a writers lock it. A mismatch stays the refusal of
  -- `cc.create_job_execution`, which creates no row.
  SELECT * INTO schedule FROM cc.job_schedules s WHERE s.job_id=p_job FOR UPDATE;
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
  INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,folder_path,
    failure)
    VALUES(created_id,p_job,next_number,p_trigger,p_kestra_execution,
      p_job::text||'/'||created_id::text,'permission-changed');
  INSERT INTO cc.job_execution_steps(execution_id,step_name,position)
    SELECT created_id,s.step,(s.position-1)::integer
      FROM unnest(p_steps) WITH ORDINALITY s(step,position);
  publication:=cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('executionId',created_id,'number',next_number,
    'folderPath',p_job::text||'/'||created_id::text,'publication',publication,
    'failure','permission-changed');
END;
$$;

-- The 046 schedule creator body with both fences in the creator check.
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
    WHERE j.customer_id=p_customer AND j.display_id=p_display_id FOR UPDATE;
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
  IF EXISTS(SELECT 1 FROM cc.job_schedules s WHERE s.job_id=job.job_id) THEN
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
  RETURN jsonb_build_object('jobId',job.job_id,'correlationId',p_correlation,
    'schedule',cc.job_schedule_answer(schedule_id),
    'settings',cc.job_settings(p_customer));
END;
$$;

REVOKE ALL ON FUNCTION cc.begin_job_execution(text,uuid,text,text,text[]),
  cc.create_job_schedule(uuid,integer,text,text,uuid,text,smallint[],integer,text,smallint,text,time,text,date,date)
  FROM PUBLIC;
