-- The schedule reads, the schedule display ID, the pause record, and the live events of slice 11c
-- part c1 (Rulings 1 to 5, 12, and 14). Conventions follow 046-job-schedules.sql and
-- 050-job-schedule-runs.sql: SECURITY DEFINER with the fixed search path, a customer fence before
-- every other read, refusals raise SQLSTATE 22023 with a DETAIL that the route maps, and every new
-- or replaced function is revoked from PUBLIC. The file drops no table and no function. It
-- replaces `cc.enforce_job_schedule_update` and `cc.set_job_schedule_enabled` only.
--
-- One column departs from the card's three named columns: `cc.job_executions.created_at`. The
-- execution model has no creation time at base, while Rulings 1 and 9 answer `createdAt` for the
-- last run and for each run row. The column takes `clock_timestamp()` by default, so every writer
-- of an execution row fills it without a change.

-- Ruling 2: each schedule takes the next SCH number. Existing rows take values from the same
-- sequence when the default fills them. The display ID is `cc.job_display_id('SCH', display_number)`.
CREATE SEQUENCE cc.job_schedule_number AS bigint;
ALTER TABLE cc.job_schedules
  ADD COLUMN display_number bigint NOT NULL DEFAULT nextval('cc.job_schedule_number');
ALTER TABLE cc.job_schedules ADD CONSTRAINT job_schedules_display_number UNIQUE(display_number);
ALTER SEQUENCE cc.job_schedule_number OWNED BY cc.job_schedules.display_number;

-- Rulings 1 and 9: the creation time of one execution row.
ALTER TABLE cc.job_executions ADD COLUMN created_at timestamptz NOT NULL DEFAULT clock_timestamp();

-- Ruling 3: a person pause records who and when. A disabled row always carries its pause time, and
-- an enabled row carries neither pause column. Existing disabled rows take their last change time
-- so the checks hold on an upgraded development database.
ALTER TABLE cc.job_schedules ADD COLUMN paused_by uuid REFERENCES cc.application_principals(id);
ALTER TABLE cc.job_schedules ADD COLUMN paused_at timestamptz;
UPDATE cc.job_schedules SET paused_at=changed_at WHERE NOT enabled AND paused_at IS NULL;
ALTER TABLE cc.job_schedules ADD CONSTRAINT job_schedules_pause_record
  CHECK(enabled OR paused_at IS NOT NULL);
ALTER TABLE cc.job_schedules ADD CONSTRAINT job_schedules_resume_clear
  CHECK(NOT enabled OR (paused_by IS NULL AND paused_at IS NULL));

-- Ruling 2: display_number is write-once. The replaced body keeps the four identity checks of 040.
CREATE OR REPLACE FUNCTION cc.enforce_job_schedule_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF NEW.schedule_id IS DISTINCT FROM OLD.schedule_id OR NEW.job_id IS DISTINCT FROM OLD.job_id OR
      NEW.created_by IS DISTINCT FROM OLD.created_by OR
      NEW.created_at IS DISTINCT FROM OLD.created_at OR
      NEW.display_number IS DISTINCT FROM OLD.display_number THEN
    RAISE EXCEPTION 'The job schedule identity columns are write-once.' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$$;

-- Ruling 3: a pause stamps the time and a resume clears both pause columns. The 11b self-pause
-- updates `enabled` without an actor, so its `paused_by` stays null and the pause time is set.
CREATE FUNCTION cc.record_job_schedule_pause() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF OLD.enabled AND NOT NEW.enabled THEN
    NEW.paused_at:=clock_timestamp();
  ELSIF NOT OLD.enabled AND NEW.enabled THEN
    NEW.paused_by:=NULL;
    NEW.paused_at:=NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER job_schedules_pause BEFORE UPDATE ON cc.job_schedules
  FOR EACH ROW EXECUTE FUNCTION cc.record_job_schedule_pause();

-- Ruling 12: each schedule write raises `job-changed` through `cc.record_job_change`. A delete of
-- the job row cascades to its schedule, so the trigger skips a row whose job row no longer exists.
-- The 11b seed is a schedule definition, not a write: its inserted system row publishes nothing.
CREATE FUNCTION cc.job_schedule_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE target_job uuid;
BEGIN
  IF TG_OP='INSERT' AND NEW.system THEN
    RETURN NULL;
  END IF;
  target_job:=CASE WHEN TG_OP='DELETE' THEN OLD.job_id ELSE NEW.job_id END;
  IF EXISTS(SELECT 1 FROM cc.jobs j WHERE j.job_id=target_job) THEN
    PERFORM cc.record_job_change(target_job,true);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER job_schedules_changed AFTER INSERT OR UPDATE OR DELETE ON cc.job_schedules
  FOR EACH ROW EXECUTE FUNCTION cc.job_schedule_changed();

-- Ruling 3: the pause writer of 11b with one `paused_by` assignment. Every check and every answer
-- of the merged body stays.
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
  RETURN jsonb_build_object('jobId',job.job_id,'correlationId',p_correlation,
    'schedule',cc.job_schedule_answer(schedule.schedule_id),
    'settings',cc.job_settings(p_customer));
END;
$$;

REVOKE ALL ON cc.job_schedules, cc.job_schedule_skips FROM PUBLIC;
REVOKE ALL ON SEQUENCE cc.job_schedule_number FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.enforce_job_schedule_update(),
  cc.record_job_schedule_pause(),
  cc.job_schedule_changed(),
  cc.set_job_schedule_enabled(uuid,integer,text,text,boolean,uuid) FROM PUBLIC;