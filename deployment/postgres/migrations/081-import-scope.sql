-- OU access S2-B6. Device imports open to people with OrgUnit coverage. The helper answers
-- whether one person at one version holds each listed action. The plan functions keep their
-- signatures, security, search path, lock order, and grants; lock and execute compare the
-- scope revision before the state, the expiry, and the plan revision.

-- OU access S2-B6. Device imports open to people with OrgUnit coverage, and the three start
-- permission branches of the kind check accept coverage where the kind lists asset actions.
-- The helper reads the access rows; it takes no lock, and its callers lock as they did.

ALTER TABLE cc.job_executions ADD COLUMN scope_revision integer;

-- The actions of one person at one permission version. An asset action uses the coverage of
-- S2-B5 and the connected customer. Every other action uses the platform or district grant of
-- today. An action that neither admits, and an unknown action, answers false. The function reads
-- the current permission version itself and rechecks it before a true answer, as
-- `cc.write_capable` does, so an access save that commits during the call answers false or raises
-- the version error. Only the owner executes it.
CREATE OR REPLACE FUNCTION cc.actions_held(p_actor uuid,p_version integer,p_customer text,
  p_actions text[]) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE action_value text; actor_version integer; current_version integer; coverage text;
  connection_ok boolean;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_actions IS NULL THEN
    RETURN false;
  END IF;
  SELECT p.permission_version INTO actor_version FROM cc.application_principals p
    WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version;
  IF actor_version IS NULL THEN RETURN false; END IF;
  SELECT EXISTS(SELECT 1 FROM cc.google_connection c WHERE c.singleton AND
    c.customer_id=p_customer) INTO connection_ok;
  FOREACH action_value IN ARRAY p_actions LOOP
    IF action_value IS NULL OR action_value='' THEN RETURN false; END IF;
    IF EXISTS(SELECT 1 FROM cc.asset_actions a WHERE a.action=action_value) THEN
      IF NOT connection_ok THEN RETURN false; END IF;
      coverage:=cc.asset_coverage(p_actor,p_version,action_value);
      IF coverage IS NULL OR coverage NOT IN ('all','scoped') THEN RETURN false; END IF;
    ELSIF NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
        g.action=action_value AND (g.scope='{"kind":"platform"}'::jsonb OR
        (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
      RETURN false;
    END IF;
  END LOOP;
  SELECT p.permission_version INTO current_version FROM cc.application_principals p
    WHERE p.id=p_actor AND p.enabled;
  RETURN current_version IS NOT NULL AND current_version=actor_version;
END;
$$;
REVOKE ALL ON FUNCTION cc.actions_held(uuid,integer,text,text[]) FROM PUBLIC;

-- The 052 create_job body: only the start_permissions branch changes.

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

-- The 080 begin_job_execution body: only the start_permissions branch changes.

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
      -- the coverage of S2-B5 without a path fence; an action outside the asset catalog uses the
      -- matching platform or district grant, as `cc.create_job` does.
      FOREACH listed_action IN ARRAY job_type.coverage_any_actions LOOP
        IF EXISTS(SELECT 1 FROM cc.asset_actions a WHERE a.action=listed_action) THEN
          coverage:=cc.asset_coverage(run_subject,run_subject_version,listed_action);
          IF coverage IN ('all','scoped') THEN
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
      END IF;
    ELSIF NOT cc.actions_held(run_subject,run_subject_version,p_customer,
        job_type.start_permissions) THEN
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

-- The 071 create_job_schedule body: only the start_permissions branch changes.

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
  ELSIF NOT cc.actions_held(p_actor,p_version,p_customer,job_type.start_permissions) THEN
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

-- The 071 create_job_execution body: the insert stores the scope revision of the run subject.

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
    run_subject,scope_revision)
    VALUES(created_id,p_job,next_number,p_trigger,p_kestra_execution,
      p_job::text||'/'||created_id::text,run_subject,
      (SELECT p.scope_revision FROM cc.application_principals p WHERE p.id=run_subject));
  INSERT INTO cc.job_execution_steps(execution_id,step_name,position)
    SELECT created_id,s.step,(s.position-1)::integer
      FROM unnest(p_steps) WITH ORDINALITY s(step,position);
  -- A new execution changes the job state that the stream carries, so the publication marks it.
  publication:=cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('executionId',created_id,'number',next_number,
    'folderPath',p_job::text||'/'||created_id::text,'publication',publication);
END;
$$;

-- The 071 lock_import_plan body: the helper replaces each grant test, and a changed scope
-- answers scope-changed after the stored receipt and before the state.

CREATE OR REPLACE FUNCTION cc.lock_import_plan(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_plan_id uuid,p_revision integer,p_permissions text[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; plan cc.import_plans; apply cc.jobs;
  now_at timestamptz; answer jsonb; expiry_text text; actor_revision integer;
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
  IF NOT cc.actions_held(p_actor,p_version,p_customer,
      ARRAY['devices:read','devices:write','devices:bulk-actions']) THEN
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
      ARRAY['devices:read','devices:write','devices:bulk-actions']) OR
    NOT cc.actions_held(p_actor,p_version,p_customer,p_permissions) THEN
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

-- The 071 execute_import_plan body, in the same order as lock_import_plan.

CREATE OR REPLACE FUNCTION cc.execute_import_plan(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_plan_id uuid,p_revision integer,p_permissions text[],p_apply_job uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; plan cc.import_plans; apply cc.jobs;
  now_at timestamptz; answer jsonb; expiry_text text; inserted cc.import_plans;
  actor_revision integer;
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
  IF NOT cc.actions_held(p_actor,p_version,p_customer,
      ARRAY['devices:read','devices:write','devices:bulk-actions']) THEN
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
  IF NOT cc.actions_held(p_actor,p_version,p_customer,
      ARRAY['devices:read','devices:write','devices:bulk-actions']) OR
    NOT cc.actions_held(p_actor,p_version,p_customer,p_permissions) THEN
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

-- The 071 cancel_import_plan body: the helper replaces each grant test. No revision compare.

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
  IF NOT cc.actions_held(p_actor,p_version,p_customer,
      ARRAY['devices:read','devices:write','devices:bulk-actions']) THEN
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
  IF NOT cc.actions_held(p_actor,p_version,p_customer,
      ARRAY['devices:read','devices:write','devices:bulk-actions']) THEN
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
