-- The schedule writers, the next-run inputs, and the customer time zone setting of design
-- section 14 slice 11a (design 2.1 rule 4, 2.3 decision C, 2.4 answers 5 to 8, 4.2, 4.4, 10,
-- 12 Q1 to Q5, 13 item 1, and the eng-lead ruling of 2026-12-13).
-- Conventions follow 040-job-executions.sql: SECURITY DEFINER with the fixed search path, a
-- function fences on p_customer before every other read, refusals raise SQLSTATE 22023 with a
-- DETAIL that the route maps, and every new object is revoked from PUBLIC.
-- This file drops no table and replaces no function. `cc.job_schedules` stays private: every
-- read goes through `cc.read_job_schedule`, and every write goes through one of the four writer
-- functions, so the runtime role holds no INSERT, UPDATE, or DELETE on any table here.

-- The setting of design 12 Q5 and the eng-lead ruling of 2026-12-13: one saved time zone per
-- install, with its own revision chain and its own route. It reuses no key of the customer
-- settings object, because that object is strict and a new key breaks the client parse.
CREATE TABLE cc.customer_time_zone_revisions (
  request_id uuid PRIMARY KEY,
  customer_id text NOT NULL REFERENCES cc.google_connection(customer_id),
  revision integer NOT NULL CHECK(revision>0),
  time_zone text NOT NULL CHECK(cc.job_timezone_valid(time_zone)),
  actor_id uuid NOT NULL REFERENCES cc.application_principals(id),
  actor_version integer NOT NULL CHECK(actor_version>0),
  saved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  correlation_id uuid NOT NULL,
  UNIQUE(customer_id,revision)
);

-- The event of one time zone write. The event enumeration stays the 039 list plus this event.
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
  'customer-time-zone-changed'
));

-- The receipt of one saved zone, in the shape of `cc.customer_settings_receipt`.
CREATE FUNCTION cc.customer_time_zone_receipt(p_id uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object('requestId',request_id,'customerId',customer_id,
    'revision',revision,'timeZone',time_zone,'savedAt',saved_at)
    FROM cc.customer_time_zone_revisions WHERE request_id=p_id;
$$;

-- The read of design 12 Q5 with `customer:read`, as `cc.read_customer_settings` checks it.
-- The built-in default is `America/New_York` (eng-lead ruling, 2026-12-13, owner answer
-- "Make EST default timezone until customer changes it"). The install stores no row until a
-- platform admin saves one, so `isDefault` names the built-in value.
CREATE FUNCTION cc.read_customer_time_zone(p_actor uuid,p_version integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; latest cc.customer_time_zone_revisions;
BEGIN
  PERFORM cc.google_connection_actor(p_actor,p_version,'customer:read');
  SELECT * INTO connection FROM cc.google_connection;
  IF connection.customer_id IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO latest FROM cc.customer_time_zone_revisions t
    WHERE t.customer_id=connection.customer_id ORDER BY t.revision DESC LIMIT 1;
  RETURN jsonb_build_object('customerId',connection.customer_id,
    'timeZone',COALESCE(latest.time_zone,'America/New_York'),
    'isDefault',latest.request_id IS NULL,
    'revision',COALESCE(latest.revision,0),
    'lastRequestId',latest.request_id,
    'savedAt',latest.saved_at);
END;
$$;

-- The write of design 12 Q5: a platform admin only. The request ID repeat rule, the expected
-- revision, the receipt, and the security event mirror `cc.save_customer_settings` (009:51-83).
-- A customer:write holder who is not a platform administrator is refused with 42501.
CREATE FUNCTION cc.save_customer_time_zone(p_actor uuid,p_version integer,p_customer text,
  p_expected integer,p_request uuid,p_zone text,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE prior cc.customer_time_zone_revisions; current_revision integer;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_expected IS NULL OR
      p_request IS NULL OR p_zone IS NULL OR p_correlation IS NULL THEN
    RAISE EXCEPTION 'The customer time zone request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The setting lock serializes the writers of one customer. The global access lock and the
  -- principal row lock that cc.google_connection_actor takes order the authority check below
  -- after every grant change or disable that committed during a wait, so a revoked
  -- administrator cannot save. Both writes with the same expected revision then serialize on
  -- this lock, and the later one answers the revision conflict instead of a unique violation.
  PERFORM pg_advisory_xact_lock(hashtext('customer-time-zone:'||p_customer));
  PERFORM cc.google_connection_actor(p_actor,p_version,'customer:write');
  IF NOT cc.full_platform_administrator(p_actor) THEN
    RAISE EXCEPTION 'A platform administrator is required.' USING ERRCODE='42501';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.google_connection WHERE customer_id=p_customer) THEN
    RAISE EXCEPTION 'The confirmed customer is required.' USING ERRCODE='42501';
  END IF;
  IF p_expected<0 OR p_expected>=2147483647 OR NOT cc.job_timezone_valid(p_zone) THEN
    RAISE EXCEPTION 'The customer time zone is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO prior FROM cc.customer_time_zone_revisions WHERE request_id=p_request;
  IF prior.request_id IS NOT NULL THEN
    IF prior.actor_id<>p_actor OR prior.customer_id<>p_customer OR
      prior.revision<>p_expected+1 OR prior.time_zone<>p_zone THEN
      RAISE EXCEPTION 'The request identifier was already used.' USING DETAIL='request-conflict';
    END IF;
    RETURN cc.customer_time_zone_receipt(p_request);
  END IF;
  SELECT COALESCE(max(revision),0) INTO current_revision
    FROM cc.customer_time_zone_revisions WHERE customer_id=p_customer;
  IF current_revision<>p_expected THEN
    RAISE EXCEPTION 'The customer time zone changed.' USING DETAIL='revision-conflict';
  END IF;
  INSERT INTO cc.customer_time_zone_revisions(request_id,customer_id,revision,time_zone,
    actor_id,actor_version,correlation_id)
    VALUES(p_request,p_customer,current_revision+1,p_zone,p_actor,p_version,p_correlation);
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope,detail)
    VALUES(gen_random_uuid(),p_actor,'customer-time-zone-changed',p_correlation,p_request,
      jsonb_build_object('kind','district','customerId',p_customer),
      'revision:'||(current_revision+1)::text);
  RETURN cc.customer_time_zone_receipt(p_request);
END;
$$;

-- The self-pause reason of design 12 Q4 (part b writes it) and the skip record of Q2 (part b
-- writes it, and this card reads it). A paused row carries no other reason.
ALTER TABLE cc.job_schedules ADD COLUMN paused_reason text
  CHECK(paused_reason IS NULL OR paused_reason='permission-changed');
ALTER TABLE cc.job_schedules ADD CONSTRAINT job_schedules_paused_reason
  CHECK(paused_reason IS NULL OR NOT enabled);

CREATE TABLE cc.job_schedule_skips (
  skip_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id uuid NOT NULL REFERENCES cc.job_schedules(schedule_id) ON DELETE CASCADE,
  kestra_execution_id text NOT NULL UNIQUE
    CHECK(length(kestra_execution_id) BETWEEN 1 AND 256),
  due_at timestamptz NOT NULL,
  reason text NOT NULL CHECK(reason='overlap'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX job_schedule_skips_schedule
  ON cc.job_schedule_skips(schedule_id,recorded_at DESC);

-- The one shape of a schedule answer. The API adds `nextRunAt` from the rule. The newest skip
-- row gives `lastSkip`. The SQL answer holds no entity ID and no entity value.
CREATE FUNCTION cc.job_schedule_answer(p_schedule uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object(
    'scheduleId',s.schedule_id,
    'frequency',s.frequency,
    'weekdays',to_jsonb(s.weekdays),
    'weekInterval',s.week_interval,
    'monthEdge',s.month_edge,
    'monthWeekday',s.month_weekday,
    'monthWeekdayPosition',s.month_weekday_position,
    'runTime',to_char(s.run_time,'HH24:MI'),
    'timeZone',s.timezone,
    'startDate',to_char(s.start_date,'YYYY-MM-DD'),
    'endDate',to_char(s.end_date,'YYYY-MM-DD'),
    'enabled',s.enabled,
    'pausedReason',s.paused_reason,
    'createdAt',s.created_at,
    'changedAt',s.changed_at,
    'lastSkip',(SELECT jsonb_build_object('dueAt',k.due_at,'reason',k.reason)
      FROM cc.job_schedule_skips k WHERE k.schedule_id=s.schedule_id
      ORDER BY k.recorded_at DESC,k.skip_id DESC LIMIT 1))
    FROM cc.job_schedules s WHERE s.schedule_id=p_schedule;
$$;

-- The connected customer and the effective zone of a schedule request. The schedule read and the
-- four writers decide the authority of Ruling 4, so these lookups check only that the session
-- principal is current and enabled. A job requester without jobs:read therefore reaches the
-- visibility predicate, which admits an own job, and a body without a zone takes the saved
-- customer zone without a second customer:read gate.
CREATE FUNCTION cc.job_schedule_customer(p_actor uuid,p_version integer) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL THEN
    RAISE EXCEPTION 'The job schedule request is invalid.' USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'Current session authority is required.' USING ERRCODE='42501';
  END IF;
  SELECT * INTO connection FROM cc.google_connection WHERE singleton;
  RETURN connection.customer_id;
END;
$$;

CREATE FUNCTION cc.job_schedule_time_zone(p_actor uuid,p_version integer) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; saved text;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL THEN
    RAISE EXCEPTION 'The job schedule request is invalid.' USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'Current session authority is required.' USING ERRCODE='42501';
  END IF;
  SELECT * INTO connection FROM cc.google_connection WHERE singleton;
  SELECT t.time_zone INTO saved FROM cc.customer_time_zone_revisions t
    WHERE t.customer_id=connection.customer_id ORDER BY t.revision DESC LIMIT 1;
  RETURN COALESCE(saved,'America/New_York');
END;
$$;

-- Design 10 and Ruling 4: the read admits a person who sees the job. Another person gets the
-- job-not-found refusal, with no detail of the schedule. A job without a schedule answers null.
CREATE FUNCTION cc.read_job_schedule(p_actor uuid,p_version integer,p_customer text,
  p_display_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; schedule_id uuid;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL THEN
    RAISE EXCEPTION 'The job schedule request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.display_id=p_display_id;
  IF job.job_id IS NULL OR
      NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023',DETAIL='job-not-found';
  END IF;
  SELECT s.schedule_id INTO schedule_id FROM cc.job_schedules s WHERE s.job_id=job.job_id;
  IF schedule_id IS NULL THEN RETURN NULL; END IF;
  RETURN cc.job_schedule_answer(schedule_id);
END;
$$;

-- Ruling 4 and Ruling 5. The job row locks first. Every check runs after that lock, before the
-- first write: the principal row and the connection row lock FOR KEY SHARE, then the visible
-- predicate, then the type admission and the start authority. A grant revoked or a principal
-- disabled during the wait therefore refuses the create.
CREATE FUNCTION cc.create_job_schedule(p_actor uuid,p_version integer,p_customer text,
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

-- Ruling 4: change admits the schedule creator, a platform admin, or a jobs:manage holder. The
-- job row locks first, then the schedule row. The principal, connection, visibility,
-- no-schedule, and authority refusals follow that last blocking lock, before the first write.
CREATE FUNCTION cc.change_job_schedule(p_actor uuid,p_version integer,p_customer text,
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
  IF schedule.created_by<>p_actor AND NOT cc.full_platform_administrator(p_actor) AND NOT EXISTS(
      SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='jobs:manage' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'The schedule is not permitted.' USING ERRCODE='22023',
      DETAIL='forbidden';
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

-- Ruling 8: pause sets `enabled` false, and resume sets it true and clears `paused_reason`.
-- The same lock order and the same repeat of the checks as `change`.
CREATE FUNCTION cc.set_job_schedule_enabled(p_actor uuid,p_version integer,p_customer text,
  p_display_id text,p_enabled boolean,p_correlation uuid) RETURNS jsonb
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
  IF schedule.created_by<>p_actor AND NOT cc.full_platform_administrator(p_actor) AND NOT EXISTS(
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

-- Ruling 8: delete removes the row and its skip rows. The executions of the job stay.
CREATE FUNCTION cc.delete_job_schedule(p_actor uuid,p_version integer,p_customer text,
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
  IF schedule.created_by<>p_actor AND NOT cc.full_platform_administrator(p_actor) AND NOT EXISTS(
      SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='jobs:manage' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'The schedule is not permitted.' USING ERRCODE='22023',
      DETAIL='forbidden';
  END IF;
  DELETE FROM cc.job_schedules s WHERE s.schedule_id=schedule.schedule_id;
  RETURN jsonb_build_object('jobId',job.job_id,'correlationId',p_correlation,
    'schedule',NULL,'settings',cc.job_settings(p_customer));
END;
$$;

REVOKE ALL ON cc.customer_time_zone_revisions,cc.job_schedule_skips FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.customer_time_zone_receipt(uuid),
  cc.read_customer_time_zone(uuid,integer),
  cc.save_customer_time_zone(uuid,integer,text,integer,uuid,text,uuid),
  cc.job_schedule_answer(uuid),
  cc.job_schedule_customer(uuid,integer),
  cc.job_schedule_time_zone(uuid,integer),
  cc.read_job_schedule(uuid,integer,text,text),
  cc.create_job_schedule(uuid,integer,text,text,uuid,text,smallint[],integer,text,smallint,text,time,text,date,date),
  cc.change_job_schedule(uuid,integer,text,text,uuid,text,smallint[],integer,text,smallint,text,time,text,date,date),
  cc.set_job_schedule_enabled(uuid,integer,text,text,boolean,uuid),
  cc.delete_job_schedule(uuid,integer,text,text,uuid)
  FROM PUBLIC;