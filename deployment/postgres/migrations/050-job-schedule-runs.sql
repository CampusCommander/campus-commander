-- The schedule flows, the run gate, and the revalidation at `begin` of slice 11b, plus the
-- seeded system schedules of Ruling 11 (eng-lead, 2026-12-13).
-- Conventions follow 046-job-schedules.sql: SECURITY DEFINER with the fixed search path, a
-- customer fence before every other read, refusals raise SQLSTATE 22023 with a DETAIL that the
-- route maps, and every new object is revoked from PUBLIC. The file drops no table and adds the
-- system flag, the reserved principal on the first seed, the system-aware writers, the run gate,
-- and the replaced `cc.begin_job_execution`. `cc.claim_job_schedule_run`,
-- `cc.ensure_system_schedules`, and the replaced `cc.begin_job_execution` are granted to the
-- runtime role only.

-- Ruling 11: a seeded schedule is a system schedule. It holds no end date (the change writer
-- refuses one with 400 `invalid-schedule`), and only pause, resume, and change reach it.
ALTER TABLE cc.job_schedules ADD COLUMN system boolean NOT NULL DEFAULT false;
ALTER TABLE cc.job_schedules ADD CONSTRAINT job_schedules_system_end
  CHECK(NOT system OR end_date IS NULL);

-- Ruling 11: the reserved principal of the two seeded schedules is created by
-- `cc.ensure_system_schedules` when a customer connection exists. A fresh migration leaves
-- `cc.application_principals` empty, so administrator enrollment and access initialize keep
-- working. The reserved principal holds no grant and cannot sign in: it is disabled and its
-- permission list is empty.

-- Ruling 2: the run gate of one schedule trigger. The job row locks first, then the schedule row
-- is read. A missing job or schedule, or another schedule ID, answers `gone` and writes nothing.
-- A paused or ended schedule writes nothing. A non-terminal execution inserts one `overlap` skip
-- row for the Kestra execution ID; a repeat of that ID answers the same skip and writes nothing.
CREATE FUNCTION cc.claim_job_schedule_run(p_customer text,p_job uuid,p_schedule uuid,
  p_kestra_execution text,p_due_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; schedule cc.job_schedules; existing_skip cc.job_schedule_skips;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_schedule IS NULL OR p_kestra_execution IS NULL OR
      p_due_at IS NULL OR length(p_kestra_execution) NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'The job schedule claim is invalid.' USING ERRCODE='22023';
  END IF;
  -- The job row locks first, and the customer fence runs before every other read.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL THEN
    RETURN jsonb_build_object('run',false,'reason','gone');
  END IF;
  SELECT * INTO schedule FROM cc.job_schedules s WHERE s.job_id=p_job;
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

-- Ruling 3, Ruling 5, Ruling 6, Ruling 7, Ruling 8, and Ruling 11 replace the 7b `begin`.
-- The 7b supersede check applies to the `start` trigger only. The revalidation reads the run
-- subject's current permission version after the job row lock: the job requester for `start`,
-- the schedule creator for `schedule`, and no subject for a system schedule. A refused run
-- creates one queued execution row (with its step rows) and answers `permission-changed`; the
-- worker writes results.json and records the failed summary. A refused `schedule` run also
-- pauses its schedule with `permission-changed` in the same transaction.
-- The merged 052 column `coverage_any_actions` keeps the eng-lead ruling of 2026-12-15: a type
-- whose row lists several actions admits the requester when ANY listed action passes the same
-- coverage or grant fence. The single-action rules and every revalidation fence stay unchanged.
-- The earlier `cc.create_job_execution` stays the one row writer for an admitted run.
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

-- Ruling 11: change admits a platform admin or a jobs:manage holder for a system schedule, and
-- the creator rule does not apply. A system schedule holds no end date; the refusal is 400
-- `invalid-schedule` (an empty DETAIL maps there). Every other rule of 11a stays.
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
    WHERE j.customer_id=p_customer AND j.display_id=p_display_id FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  SELECT * INTO schedule FROM cc.job_schedules s WHERE s.job_id=job.job_id FOR UPDATE;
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
  RETURN jsonb_build_object('jobId',job.job_id,'correlationId',p_correlation,
    'schedule',cc.job_schedule_answer(schedule.schedule_id),
    'settings',cc.job_settings(p_customer));
END;
$$;

-- Ruling 11: pause and resume admit a platform admin or a jobs:manage holder for a system
-- schedule, without the creator rule.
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
    WHERE j.customer_id=p_customer AND j.display_id=p_display_id FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  SELECT * INTO schedule FROM cc.job_schedules s WHERE s.job_id=job.job_id FOR UPDATE;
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
    changed_by=p_actor,changed_at=clock_timestamp()
    WHERE s.schedule_id=schedule.schedule_id;
  RETURN jsonb_build_object('jobId',job.job_id,'correlationId',p_correlation,
    'schedule',cc.job_schedule_answer(schedule.schedule_id),
    'settings',cc.job_settings(p_customer));
END;
$$;

-- Ruling 11: a system schedule is never deleted. The writer answers 409 `schedule-protected`
-- and keeps the row; the API deletes no flow.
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
    WHERE j.customer_id=p_customer AND j.display_id=p_display_id FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  SELECT * INTO schedule FROM cc.job_schedules s WHERE s.job_id=job.job_id FOR UPDATE;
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
  DELETE FROM cc.job_schedules s WHERE s.schedule_id=schedule.schedule_id;
  RETURN jsonb_build_object('jobId',job.job_id,'correlationId',p_correlation,
    'deletedScheduleId',schedule.schedule_id,'schedule',NULL,
    'settings',cc.job_settings(p_customer));
END;
$$;

-- Ruling 11: the idempotent ensure of the two seeded full-sync schedules. It reads the
-- connection row of the customer first; without one it answers `ready` false and writes
-- nothing. For each type without a system schedule it creates one job (requester and creator
-- are the reserved principal, installed with an effective settings batch size) and one daily
-- schedule at 02:00 (device) or 03:00 (user) in the effective customer zone, starting on the
-- local install date, with no end date. It answers only the entries it created; when both
-- exist it writes nothing and answers an empty list.
CREATE FUNCTION cc.ensure_system_schedules(p_installer_concurrency integer)
  RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; reserved_id uuid; settings jsonb; zone text;
  install_date date; entry record; job_type cc.job_type_kinds; existing_schedule uuid;
  v_job uuid; v_schedule uuid; v_correlation uuid; v_number bigint; v_display text;
  created jsonb:='[]'::jsonb;
BEGIN
  IF p_installer_concurrency IS NOT NULL AND p_installer_concurrency NOT BETWEEN 1 AND 64 THEN
    RAISE EXCEPTION 'The system schedule request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The connection fence comes before every other read. An install without a connected
  -- customer has no customer ID, and no seed job can exist yet.
  SELECT * INTO connection FROM cc.google_connection c LIMIT 1;
  IF connection.customer_id IS NULL THEN
    RETURN jsonb_build_object('ready',false,'created','[]'::jsonb);
  END IF;
  -- Concurrent starts serialize on the customer key, so the existence check below cannot pass
  -- twice and create a second job, schedule, or flow.
  PERFORM pg_advisory_xact_lock(724017,hashtext(connection.customer_id||':system-schedules'));
  -- The reserved principal exists only once a customer connection does, so a fresh install keeps
  -- `cc.application_principals` empty for administrator enrollment.
  INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled,permission_version,
    permissions)
    VALUES('6b1e7c10-3f5a-4a2e-9d8c-1a2b3c4d5e6f','campus-commander','reserved-campus-commander',
      'Campus Commander',false,1,ARRAY[]::text[])
    ON CONFLICT DO NOTHING;
  SELECT p.id INTO reserved_id FROM cc.application_principals p
    WHERE p.issuer='campus-commander' AND p.subject='reserved-campus-commander';
  IF reserved_id IS NULL THEN
    RAISE EXCEPTION 'The reserved principal is missing.' USING ERRCODE='22023';
  END IF;
  settings:=cc.job_settings(connection.customer_id,p_installer_concurrency);
  SELECT t.time_zone INTO zone FROM cc.customer_time_zone_revisions t
    WHERE t.customer_id=connection.customer_id ORDER BY t.revision DESC LIMIT 1;
  zone:=COALESCE(zone,'America/New_York');
  install_date:=(clock_timestamp() AT TIME ZONE zone)::date;
  FOR entry IN SELECT * FROM (VALUES ('deviceFullSync','02:00'::time),
      ('userFullSync','03:00'::time)) AS seed(type,run_time) LOOP
    SELECT s.schedule_id INTO existing_schedule FROM cc.job_schedules s
      JOIN cc.jobs j ON j.job_id=s.job_id
      WHERE j.customer_id=connection.customer_id AND j.type=entry.type AND s.system LIMIT 1;
    IF existing_schedule IS NOT NULL THEN CONTINUE; END IF;
    SELECT * INTO job_type FROM cc.job_type_kinds t WHERE t.type=entry.type;
    IF job_type.type IS NULL THEN
      RAISE EXCEPTION 'The job type is unavailable.' USING ERRCODE='22023';
    END IF;
    v_job:=gen_random_uuid();
    v_schedule:=gen_random_uuid();
    v_correlation:=gen_random_uuid();
    v_number:=nextval(job_type.number_sequence);
    v_display:=cc.job_display_id(job_type.display_prefix,v_number);
    INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
      requested_by,generation,correlation_id,batch_size,type,workflow,config_path)
      VALUES(v_job,v_display,connection.customer_id,job_type.kind,'all-devices',
        job_type.entity_type,'accepted',reserved_id,connection.generation,v_correlation,
        (settings->>'jobBatchSize')::integer,entry.type,'job_execution',
        v_job::text||'/jobConfig.json');
    INSERT INTO cc.job_schedules(schedule_id,job_id,frequency,run_time,timezone,start_date,
      enabled,kestra_flow_id,created_by,system)
      VALUES(v_schedule,v_job,'daily',entry.run_time,zone,install_date,true,
        'schedule-'||v_schedule::text,reserved_id,true);
    PERFORM cc.record_job_change(v_job,true);
    created:=created||jsonb_build_array(jsonb_build_object(
      'type',entry.type,'customerId',connection.customer_id,'jobId',v_job,
      'displayId',v_display,'requestedBy',reserved_id,'correlationId',v_correlation,
      'batchSize',(settings->>'jobBatchSize')::integer,
      'batchConcurrency',(settings->>'batchConcurrency')::integer,
      'createdOn',to_char(clock_timestamp() AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'schedule',cc.job_schedule_answer(v_schedule)));
  END LOOP;
  RETURN jsonb_build_object('ready',true,'created',created);
END;
$$;

-- Ruling 4: cleanup after a commit fault serializes with every schedule writer through the same
-- job row lock. The cleanup holds this lock while it rechecks the flow source and deletes its
-- own uploaded flow, so no newer writer can replace the flow between the check and the DELETE.
-- A missing job row (a failed create or system seed) answers false; no writer can reach that
-- uncommitted flow ID.
CREATE FUNCTION cc.lock_job_schedule_flow(p_customer text,p_job uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF p_customer IS NULL OR p_job IS NULL THEN
    RAISE EXCEPTION 'The job schedule flow lock is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM cc.jobs j WHERE j.customer_id=p_customer AND j.job_id=p_job FOR UPDATE;
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION cc.claim_job_schedule_run(text,uuid,uuid,text,timestamptz),
  cc.ensure_system_schedules(integer),cc.lock_job_schedule_flow(text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.change_job_schedule(uuid,integer,text,text,uuid,text,smallint[],integer,text,smallint,text,time,text,date,date),
  cc.set_job_schedule_enabled(uuid,integer,text,text,boolean,uuid),
  cc.delete_job_schedule(uuid,integer,text,text,uuid),
  cc.begin_job_execution(text,uuid,text,text,text[]) FROM PUBLIC;