-- Audit card 3: platform action writes, append-only security events, and the definer writer
-- (design section 5, section 2.3 Append-only row, section 11 card 3).
--
-- The two new events join the check that 046-job-schedules.sql set. Every existing name stays.
ALTER TABLE cc.security_events DROP CONSTRAINT security_events_event_check;
ALTER TABLE cc.security_events ADD CONSTRAINT security_events_event_check CHECK (event IN (
  'login-started','login-succeeded','login-denied','logout','access-denied',
  'session-expired','access-granted','access-revoked','identity-replaced',
  'diagnostic-started','diagnostic-passed','diagnostic-failed','preferences-changed',
  'platform-administrator-confirmed','grants-changed','principal-disabled','principal-enabled',
  'invitation-created','invitation-redeemed','invitation-confirmed','invitation-revoked','invitation-expired',
  'customer-confirmed','customer-settings-changed','connection-authorized','connection-replaced',
  'connection-staged','connection-stage-failed','connection-stage-expired',
  'connection-token-renewed','connection-token-failed',
  'connection-revoked','connection-checked','credential-key-rotated','school-scope-changed','recovery-required',
  'job-cancel-requested','device-import-executed','drive-settings-changed',
  'role-changed','collection-changed','assignment-changed','org-units-refreshed',
  'customer-time-zone-changed','job-schedule-changed','job-settings-changed'
));

-- The append-only guard of design section 2.3. The trigger function raises on every call. The
-- row trigger refuses UPDATE and DELETE, and the statement trigger refuses TRUNCATE. Both fire
-- for every role, the table owner included. Card 4 reuses this function (eng-lead ruling P3).
CREATE FUNCTION cc.refuse_audit_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  RAISE EXCEPTION 'Audit records are append-only.' USING ERRCODE='22023';
END;
$$;

CREATE TRIGGER security_events_append_only BEFORE UPDATE OR DELETE ON cc.security_events
  FOR EACH ROW EXECUTE FUNCTION cc.refuse_audit_change();
CREATE TRIGGER security_events_no_truncate BEFORE TRUNCATE ON cc.security_events
  FOR EACH STATEMENT EXECUTE FUNCTION cc.refuse_audit_change();

-- The event writer of design section 5. The runtime role holds EXECUTE on this function and
-- SELECT only on the table, so the API writes through the definer path. The event check and the
-- detail length check apply unchanged to the insert. PUBLIC holds no EXECUTE privilege.
CREATE FUNCTION cc.record_security_event(p_id uuid,p_actor uuid,p_event text,p_correlation uuid,
  p_detail text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,detail)
    VALUES(p_id,p_actor,p_event,p_correlation,p_detail);
END;
$$;

-- The three indexes of the Audit records read for platform actions (design section 5). Eng-lead
-- ruling: card 3 adds them.
CREATE INDEX security_events_occurred_at ON cc.security_events(occurred_at DESC,id DESC);
CREATE INDEX security_events_event_occurred_at ON cc.security_events(event,occurred_at DESC,id DESC);
CREATE INDEX security_events_actor_occurred_at ON cc.security_events(actor_id,occurred_at DESC,id DESC);

-- Schedule create: design section 5, event job-schedule-changed, detail created.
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
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope,detail)
    VALUES(gen_random_uuid(),p_actor,'job-schedule-changed',p_correlation,job.job_id,
      jsonb_build_object('kind','district','customerId',p_customer),'created');
  RETURN jsonb_build_object('jobId',job.job_id,'correlationId',p_correlation,
    'schedule',cc.job_schedule_answer(schedule_id),
    'settings',cc.job_settings(p_customer));
END;
$$;

-- Schedule change: design section 5, event job-schedule-changed, detail changed.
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
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope,detail)
    VALUES(gen_random_uuid(),p_actor,'job-schedule-changed',p_correlation,job.job_id,
      jsonb_build_object('kind','district','customerId',p_customer),'changed');
  RETURN jsonb_build_object('jobId',job.job_id,'correlationId',p_correlation,
    'schedule',cc.job_schedule_answer(schedule.schedule_id),
    'settings',cc.job_settings(p_customer));
END;
$$;

-- Pause and resume: design section 5, event job-schedule-changed, detail paused or resumed.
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

-- Schedule delete: design section 5, event job-schedule-changed, detail deleted.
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
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope,detail)
    VALUES(gen_random_uuid(),p_actor,'job-schedule-changed',p_correlation,job.job_id,
      jsonb_build_object('kind','district','customerId',p_customer),'deleted');
  RETURN jsonb_build_object('jobId',job.job_id,'correlationId',p_correlation,
    'deletedScheduleId',schedule.schedule_id,'schedule',NULL,
    'settings',cc.job_settings(p_customer));
END;
$$;

-- Job settings save: design section 5, event job-settings-changed, detail revision:N.
CREATE OR REPLACE FUNCTION cc.save_job_settings(p_actor uuid,p_version integer,p_customer text,
  p_expected integer,p_request uuid,p_settings jsonb,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE prior cc.job_settings_revisions; current_revision integer;
BEGIN
  PERFORM cc.google_connection_actor(p_actor,p_version,'job-settings:manage');
  IF p_customer IS NULL OR NOT EXISTS(SELECT 1 FROM cc.google_connection WHERE customer_id=p_customer) THEN
    RAISE EXCEPTION 'The confirmed customer is required.' USING ERRCODE='42501';
  END IF;
  IF p_expected IS NULL OR p_expected<0 OR p_expected>=2147483647 OR p_request IS NULL OR
    p_correlation IS NULL OR NOT cc.job_settings_valid(p_settings) THEN
    RAISE EXCEPTION 'The job settings are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO prior FROM cc.job_settings_revisions WHERE request_id=p_request;
  IF prior.request_id IS NOT NULL THEN
    IF prior.actor_id<>p_actor OR prior.customer_id<>p_customer OR
      prior.revision<>p_expected+1 OR prior.settings<>p_settings THEN
      RAISE EXCEPTION 'The request identifier was already used.' USING DETAIL='request-conflict';
    END IF;
    RETURN cc.job_settings_receipt(p_request);
  END IF;
  SELECT COALESCE(max(revision),0) INTO current_revision FROM cc.job_settings_revisions WHERE customer_id=p_customer;
  IF current_revision<>p_expected THEN
    RAISE EXCEPTION 'The job settings changed.' USING DETAIL='revision-conflict';
  END IF;
  INSERT INTO cc.job_settings_revisions(request_id,customer_id,revision,settings,actor_id,actor_version,correlation_id)
    VALUES(p_request,p_customer,current_revision+1,p_settings,p_actor,p_version,p_correlation);
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope,detail)
    VALUES(gen_random_uuid(),p_actor,'job-settings-changed',p_correlation,p_request,
      jsonb_build_object('kind','district','customerId',p_customer),
      'revision:'||(current_revision+1)::text);
  RETURN cc.job_settings_receipt(p_request);
END;
$$;

-- Job cancel: design section 5, event job-cancel-requested, detail execution:N, requested
-- outcome only.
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
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope,detail)
    VALUES(gen_random_uuid(),p_actor,'job-cancel-requested',p_correlation,job.job_id,
      jsonb_build_object('kind','district','customerId',p_customer),
      'execution:'||execution.number::text);
  PERFORM cc.record_job_change(job.job_id,false);
  RETURN jsonb_build_object('outcome','requested','executionId',execution.execution_id);
END;
$$;

-- The refused-run pause: design section 5 and eng-lead ruling P2.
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

-- The replaced entrypoints stay SECURITY DEFINER with the fixed search path, and PUBLIC holds
-- no EXECUTE privilege on any of them.
REVOKE ALL ON FUNCTION cc.refuse_audit_change() FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.record_security_event(uuid,uuid,text,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.create_job_schedule(uuid,integer,text,text,uuid,text,smallint[],integer,text,smallint,text,time,text,date,date),
  cc.change_job_schedule(uuid,integer,text,text,uuid,text,smallint[],integer,text,smallint,text,time,text,date,date),
  cc.set_job_schedule_enabled(uuid,integer,text,text,boolean,uuid),
  cc.delete_job_schedule(uuid,integer,text,text,uuid),
  cc.save_job_settings(uuid,integer,text,integer,uuid,jsonb,uuid),
  cc.request_job_execution_cancel(uuid,integer,text,text,uuid),
  cc.begin_job_execution(text,uuid,text,text,text[]) FROM PUBLIC;
