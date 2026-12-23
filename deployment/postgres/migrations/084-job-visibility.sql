-- OU access S3-B3: job visibility, schedule managers, and cancel by scope in SQL
-- (S3 design sections 3.7, 3.8, 3.9, 3.10, 3.12 step 2, 3.14, 3.15, and 3.16; choices SC9,
-- SC12, and SC18).
--
-- 1. `cc.job_viewer`, `cc.job_in_view`, and the five-argument `cc.job_visible` hold the one job
--    visibility rule of section 3.8. The viewer state is the new composite type
--    `cc.job_viewer_state`. `cc.job_viewer` validates the action list, tests the enabled person
--    and the permission version before any coverage call, resolves whole-domain and Audit
--    admission, and collects the live assignments that grant a listed action, directly or
--    through `includes`. `cc.job_in_view` holds the whole rule. `cc.job_visible` admits the one
--    customer of `cc.google_connection` and calls both with `jobs:read` and `jobs:manage`.
-- 2. The four-argument `cc.job_visible` stays unchanged with its grant for the API reads; S3-B4
--    drops it. No function body in this schema calls it after this migration.
-- 3. The 13 SQL callers pass the recorded `target_org_unit_paths` of the job row they read. The
--    four schedule writers replace the grant tests and `cc.full_platform_administrator` checks
--    with the manager rule: `cc.job_in_view` for a viewer with `jobs:manage` only. Create passes
--    the job requester; change, pause, resume, and delete pass NULL, so a job requester who did
--    not create the schedule stays refused and `created_by` is never written after create.
--    `cc.request_job_execution_cancel` keeps the requester and uses the job type cancel
--    permission for the manager branch; a NULL cancel permission admits the requester only.
--    The three import plan functions keep the requester test first.
-- 4. `cc.visible_device_sync` reads the requester and the paths of the one job row for
--    `failure`, and passes NULL paths for `telemetryFailure` because `cc.device_sync_state`
--    names a person and no job. `cc.visible_user_sync` reads the requester and paths of its
--    one job row.
-- 5. No replaced function changes its signature, volatility, `SECURITY DEFINER`, `search_path`,
--    lock order, or grants.
-- 6. `cc.job_type_kinds.cancel_permission` admits NULL: a NULL permission admits the requester
--    only (design 3.10 item 2 and the card cancel rule). Every seeded type keeps `jobs:manage`.
ALTER TABLE cc.job_type_kinds ALTER COLUMN cancel_permission DROP NOT NULL;

-- The resolved viewer of jobs for one statement (design 3.8).
CREATE TYPE cc.job_viewer_state AS (
  actor uuid,
  enabled boolean,
  sees_every boolean,
  actions text[],
  assignments uuid[]
);

-- Resolve who the person is for a job visibility test. The action list must be a non-empty list
-- of asset actions; any other list raises 22023. The enabled person and version test comes
-- before any coverage call. The Audit admission counts only for a list that holds `jobs:read`,
-- so Audit shows a job and never manages one. Each live assignment whose role grants a listed
-- action, directly or through `includes`, enters `assignments`.
CREATE FUNCTION cc.job_viewer(p_actor uuid,p_version integer,p_actions text[])
RETURNS cc.job_viewer_state
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE
  state cc.job_viewer_state;
  actor_enabled boolean;
BEGIN
  IF p_actions IS NULL OR cardinality(p_actions)=0 OR EXISTS(
      SELECT 1 FROM unnest(p_actions) AS a(action)
      WHERE a.action IS NULL OR NOT EXISTS(
        SELECT 1 FROM cc.asset_actions x WHERE x.action=a.action)) THEN
    RAISE EXCEPTION 'The job viewer request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT p.enabled AND p.permission_version=p_version INTO actor_enabled
  FROM cc.application_principals p WHERE p.id=p_actor;
  state.actor:=p_actor;
  state.enabled:=COALESCE(actor_enabled,false);
  state.actions:=p_actions;
  state.sees_every:=false;
  -- A disabled person, an unknown person, and an old version stop here, before any coverage
  -- call, so a stale version never raises the 42501 of `cc.asset_coverage` from this function.
  IF state.enabled THEN
    state.sees_every:=COALESCE((
      ('jobs:read'=ANY(p_actions) AND EXISTS(
        SELECT 1 FROM cc.application_grants g
        WHERE g.principal_id=p_actor AND g.action='audit:read'
          AND g.scope='{"kind":"platform"}'::jsonb))
      OR EXISTS(
        SELECT 1 FROM unnest(p_actions) AS a(action)
        WHERE cc.asset_covers_domain(p_actor,p_version,a.action))),false);
    SELECT array_agg(DISTINCT a.assignment_id) INTO state.assignments
    FROM cc.access_assignments a
    JOIN cc.access_role_actions ra ON ra.role_id=a.role_id
    JOIN cc.asset_actions aa ON aa.action=ra.action
    WHERE a.principal_id=p_actor AND a.deleted_at IS NULL
      AND (ra.action=ANY(p_actions) OR aa.includes && p_actions);
  END IF;
  RETURN state;
END;
$$;
REVOKE ALL ON FUNCTION cc.job_viewer(uuid,integer,text[]) FROM PUBLIC;

-- The whole job visibility rule (design 3.8). The order is: not enabled is false, the requester
-- is true, whole-domain is true, and a NULL or empty path list is false. Then one assignment
-- must hold a scope row of a listed action for every path. A NULL path entry is false.
CREATE FUNCTION cc.job_in_view(p_viewer cc.job_viewer_state,p_requested_by uuid,p_paths text[])
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF p_viewer IS NULL OR NOT COALESCE(p_viewer.enabled,false) THEN RETURN false; END IF;
  IF p_requested_by IS NOT NULL AND p_requested_by=p_viewer.actor THEN RETURN true; END IF;
  IF COALESCE(p_viewer.sees_every,false) THEN RETURN true; END IF;
  IF p_paths IS NULL OR cardinality(p_paths)=0 THEN RETURN false; END IF;
  IF p_viewer.assignments IS NULL OR cardinality(p_viewer.assignments)=0 THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM unnest(p_viewer.assignments) AS a(assignment_id)
    WHERE NOT EXISTS (
      SELECT 1 FROM unnest(p_paths) AS p(path)
      WHERE p.path IS NULL OR NOT EXISTS (
        SELECT 1 FROM cc.access_scope_paths s
        WHERE s.principal_id=p_viewer.actor
          AND s.action=ANY(p_viewer.actions)
          AND s.org_unit_path=p.path
          AND s.assignment_id=a.assignment_id)));
END;
$$;
REVOKE ALL ON FUNCTION cc.job_in_view(cc.job_viewer_state,uuid,text[]) FROM PUBLIC;

-- The job visibility form with paths (design 3.8). It answers false for any customer that is
-- not the one customer of `cc.google_connection`, then applies the rule with `jobs:read` and
-- `jobs:manage`. No default on `p_paths`, because a default makes the four-argument call
-- ambiguous while the four-argument form stays for the API reads.
CREATE FUNCTION cc.job_visible(p_actor uuid,p_version integer,p_customer text,
  p_requested_by uuid,p_paths text[]) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM cc.google_connection c WHERE c.customer_id=p_customer) THEN
    RETURN false;
  END IF;
  RETURN cc.job_in_view(cc.job_viewer(p_actor,p_version,ARRAY['jobs:read','jobs:manage']),
    p_requested_by,p_paths);
END;
$$;
REVOKE ALL ON FUNCTION cc.job_visible(uuid,integer,text,uuid,text[]) FROM PUBLIC;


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
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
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
  -- S3-B3 design 3.7 items 7 and 9: the job requester, or a manager of the job. A manager is
  -- `cc.job_in_view` true for a viewer with `jobs:manage` only, over the paths of the job. The
  -- start checks of today follow, and the new creator becomes the run subject.
  IF job.requested_by<>p_actor AND NOT cc.job_in_view(
      cc.job_viewer(p_actor,p_version,ARRAY['jobs:manage']),job.requested_by,
      job.target_org_unit_paths) THEN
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
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  IF schedule.schedule_id IS NULL THEN
    RAISE EXCEPTION 'The job holds no schedule.' USING ERRCODE='22023',
      DETAIL='schedule-not-found';
  END IF;
  -- S3-B3 design 3.7 items 8 and 9: the schedule creator, or a manager of the job. A manager
  -- is `cc.job_in_view` true for a viewer with `jobs:manage` only, over the paths of the job.
  -- The requester is NULL, so a job requester who did not create the schedule stays refused.
  -- No write changes `created_by`, so a manager never lends a run the manager's scope.
  IF schedule.created_by<>p_actor AND NOT cc.job_in_view(
      cc.job_viewer(p_actor,p_version,ARRAY['jobs:manage']),NULL,
      job.target_org_unit_paths) THEN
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
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  IF schedule.schedule_id IS NULL THEN
    RAISE EXCEPTION 'The job holds no schedule.' USING ERRCODE='22023',
      DETAIL='schedule-not-found';
  END IF;
  -- S3-B3 design 3.7 items 8 and 9: the schedule creator, or a manager of the job. A manager
  -- is `cc.job_in_view` true for a viewer with `jobs:manage` only, over the paths of the job.
  -- The requester is NULL, so a job requester who did not create the schedule stays refused.
  -- No write changes `created_by`, so a manager never lends a run the manager's scope.
  IF schedule.created_by<>p_actor AND NOT cc.job_in_view(
      cc.job_viewer(p_actor,p_version,ARRAY['jobs:manage']),NULL,
      job.target_org_unit_paths) THEN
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
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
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
  -- S3-B3 design 3.7 items 8 and 9: the schedule creator, or a manager of the job. A manager
  -- is `cc.job_in_view` true for a viewer with `jobs:manage` only, over the paths of the job.
  -- The requester is NULL, so a job requester who did not create the schedule stays refused.
  -- No write changes `created_by`, so a manager never lends a run the manager's scope.
  IF schedule.created_by<>p_actor AND NOT cc.job_in_view(
      cc.job_viewer(p_actor,p_version,ARRAY['jobs:manage']),NULL,
      job.target_org_unit_paths) THEN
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
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  -- S3-B3 design 3.7 item 9 and 3.10: the requester, or a manager of the job for the cancel
  -- permission of the job type. A NULL cancel permission admits the requester only. The job
  -- visibility check above precedes this authority check and every state answer.
  IF job.requested_by<>p_actor THEN
    IF cancel_permission IS NULL THEN
      RAISE EXCEPTION 'The cancel is not permitted.' USING DETAIL='cancel-not-permitted';
    END IF;
    IF NOT cc.job_in_view(cc.job_viewer(p_actor,p_version,ARRAY[cancel_permission]),
        NULL,job.target_org_unit_paths) THEN
      RAISE EXCEPTION 'The cancel is not permitted.' USING DETAIL='cancel-not-permitted';
    END IF;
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
      NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  SELECT s.schedule_id INTO schedule_id FROM cc.job_schedules s WHERE s.job_id=job.job_id AND s.deleted_at IS NULL;
  IF schedule_id IS NULL THEN RETURN NULL; END IF;
  RETURN cc.job_schedule_answer(schedule_id);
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
  IF job.job_id IS NULL OR NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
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
  IF job.requested_by<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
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
  IF job.requested_by<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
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
      job.requested_by<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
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
  IF job.requested_by<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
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

CREATE OR REPLACE FUNCTION cc.visible_device_sync(p_actor uuid,p_version integer,p_customer text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE call jsonb; requester uuid; failure_paths text[]; telemetry_requester uuid;
BEGIN
  call:=cc.device_sync_projection(p_customer);
  -- The newest full sync job with an execution, or the newest non-seeded job without one, names
  -- the requester of the failure. A seeded schedule job never names it.
  SELECT c.requested_by,c.target_org_unit_paths INTO requester,failure_paths FROM (
    SELECT j.job_id,j.created_at,j.requested_by,j.target_org_unit_paths FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='deviceFullSync' AND j.deleted_at IS NULL AND
      EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
    UNION ALL
    SELECT j.job_id,j.created_at,j.requested_by,j.target_org_unit_paths FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='deviceFullSync' AND j.deleted_at IS NULL AND
      NOT EXISTS(SELECT 1 FROM cc.job_schedules s WHERE s.job_id=j.job_id AND s.system) AND
      NOT EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
  ) c ORDER BY c.created_at DESC,c.job_id DESC LIMIT 1;
  SELECT s.telemetry_failure_requested_by INTO telemetry_requester FROM cc.device_sync_state s
    WHERE s.customer_id=p_customer;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,requester,failure_paths) THEN
    call:=jsonb_set(call,'{failure}','null'::jsonb);
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,telemetry_requester,NULL::text[]) THEN
    call:=jsonb_set(call,'{telemetryFailure}','null'::jsonb);
  END IF;
  RETURN call;
END;
$$;

CREATE OR REPLACE FUNCTION cc.visible_user_sync(p_actor uuid,p_version integer,p_customer text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE call jsonb; requester uuid; failure_paths text[];
BEGIN
  call:=cc.user_sync_projection(p_customer);
  -- The newest full sync job with an execution, or the newest non-seeded job without one, names
  -- the requester of the failure. A seeded schedule job never names it.
  SELECT c.requested_by,c.target_org_unit_paths INTO requester,failure_paths FROM (
    SELECT j.job_id,j.created_at,j.requested_by,j.target_org_unit_paths FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='userFullSync' AND j.deleted_at IS NULL AND
      EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
    UNION ALL
    SELECT j.job_id,j.created_at,j.requested_by,j.target_org_unit_paths FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='userFullSync' AND j.deleted_at IS NULL AND
      NOT EXISTS(SELECT 1 FROM cc.job_schedules s WHERE s.job_id=j.job_id AND s.system) AND
      NOT EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
  ) c ORDER BY c.created_at DESC,c.job_id DESC LIMIT 1;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,requester,failure_paths) THEN
    call:=jsonb_set(call,'{failure}','null'::jsonb);
  END IF;
  RETURN call;
END;
$$;
