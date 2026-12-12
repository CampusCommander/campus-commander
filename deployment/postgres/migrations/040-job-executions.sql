-- The job execution schema of the owner-approved job execution design (sections 4.1 to 4.4 and 14
-- slice 3). This file adds the new-model columns of cc.jobs, four new tables, the status and
-- write-once triggers of section 4, and the seven state functions that own every write.
-- It drops no replaced table of section 4.6, and it changes no cc.jobs column, constraint, index,
-- or function that current code reads (eng-lead ruling, 2026-12-11).
-- Conventions: SECURITY DEFINER with a fixed search path (039-ou-scoped-access.sql:227,
-- 031-job-batches.sql:256-258); a function fences on p_customer first (031-job-batches.sql:256-270);
-- errors raise SQLSTATE 22023 with a message (031-job-batches.sql:263-274); every table and function
-- is revoked from PUBLIC at the file end (031-job-batches.sql:542-548).
-- No table, column, or function holds an entity ID, an entity value, or a file body (design 4.3 and
-- the owner's per-row rule, design section 1).

-- Design 4.1 and eng-lead ruling 1. The three new-model columns stay null for a job of the old
-- pipeline, and a row with a type is a new-model job. config_path holds the design 5.1 form. The
-- batch_size column of 031 is reused, and no existing column, constraint, index, or function moves.
ALTER TABLE cc.jobs
  ADD COLUMN type text CHECK(type IN ('deviceUpdate','deviceStatus','deviceCommand',
    'deviceImportApply','deviceImportValidate','deviceExport','deviceSync','deviceFullSync',
    'userSync','userFullSync','orgUnitSync','userSchemaSync','userSchemaChange','userAttributeUpdate')),
  ADD COLUMN workflow text CHECK(workflow ~ '^[a-z][a-z0-9_-]{0,62}$'),
  ADD COLUMN config_path text,
  ADD CONSTRAINT jobs_new_model_complete CHECK((type IS NULL)=(workflow IS NULL) AND
    (type IS NULL)=(config_path IS NULL)),
  ADD CONSTRAINT jobs_config_path CHECK(config_path IS NULL OR
    config_path=job_id::text||'/jobConfig.json');

-- Design 4.1: the three new-model columns are write-once. The trigger fires for every role, the
-- table owner included, so a later SECURITY DEFINER writer cannot bypass it.
CREATE FUNCTION cc.enforce_job_model_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF OLD.type IS NOT NULL AND (NEW.type IS DISTINCT FROM OLD.type OR
      NEW.workflow IS DISTINCT FROM OLD.workflow OR
      NEW.config_path IS DISTINCT FROM OLD.config_path) THEN
    RAISE EXCEPTION 'The job model columns are write-once.' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER jobs_model_write_once BEFORE UPDATE ON cc.jobs
  FOR EACH ROW EXECUTE FUNCTION cc.enforce_job_model_update();

-- Design 4.2. One row per execution. It holds state only: no entity ID, value, or file body.
-- A row starts as queued. finished_at is set exactly when the status is terminal, and the 031 job
-- batch foreign keys drop with their job (ON DELETE CASCADE, 031-job-batches.sql:14).
CREATE TABLE cc.job_executions (
  execution_id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  number integer NOT NULL CHECK(number>=1),
  -- `trigger` names how the execution started: a person or parent workflow, or the schedule.
  trigger text NOT NULL CHECK(trigger IN ('start','schedule')),
  kestra_execution_id text NOT NULL UNIQUE
    CHECK(length(kestra_execution_id) BETWEEN 1 AND 256),
  status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','awaiting-devices',
    'completed','completed-with-errors','failed','needs-review','cancelled')),
  current_step text CHECK(current_step IS NULL OR current_step ~ '^[a-z][A-Za-z]{0,63}$'),
  folder_path text NOT NULL,
  success_count integer NOT NULL DEFAULT 0 CHECK(success_count>=0),
  failure_count integer NOT NULL DEFAULT 0 CHECK(failure_count>=0),
  failure text CHECK(failure IS NULL OR cc.job_failure_known(failure)),
  started_at timestamptz,
  finished_at timestamptz,
  cancel_requested_at timestamptz,
  cancel_requested_by uuid REFERENCES cc.application_principals(id),
  UNIQUE(job_id,number),
  CHECK(folder_path=job_id::text||'/'||execution_id::text),
  CHECK((status IN ('completed','completed-with-errors','failed','needs-review','cancelled'))=
    (finished_at IS NOT NULL)),
  CHECK(status NOT IN ('running','awaiting-devices') OR started_at IS NOT NULL),
  CHECK(status<>'completed' OR (failure_count=0 AND failure IS NULL)),
  CHECK(status<>'completed-with-errors' OR (success_count>0 AND failure_count>0)),
  -- The cancel request sets both columns and never clears them (017-jobs.sql:68-69).
  CHECK((cancel_requested_at IS NULL)=(cancel_requested_by IS NULL)),
  CHECK(status<>'cancelled' OR cancel_requested_at IS NOT NULL)
);

CREATE INDEX job_executions_job ON cc.job_executions(job_id,number DESC);

-- Design 4.3. One row per step of one execution. It holds state only, and the step name format is
-- the only name rule (the job type definitions of slices 4 to 9 own the step lists).
CREATE TABLE cc.job_execution_steps (
  execution_id uuid NOT NULL REFERENCES cc.job_executions(execution_id) ON DELETE CASCADE,
  step_name text NOT NULL CHECK(step_name ~ '^[a-z][A-Za-z]{0,63}$'),
  position integer NOT NULL CHECK(position>=0),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','succeeded','failed',
    'cancelled','skipped')),
  batch_count integer CHECK(batch_count>=0),
  batches_done integer CHECK(batches_done>=0),
  started_at timestamptz,
  finished_at timestamptz,
  PRIMARY KEY(execution_id,step_name),
  CHECK((batch_count IS NULL)=(batches_done IS NULL)),
  CHECK(batch_count IS NULL OR batches_done<=batch_count),
  -- A succeeded step with batches holds every batch done.
  CHECK(status<>'succeeded' OR batch_count IS NULL OR batches_done=batch_count)
);

-- Design 4.3. One row per batch of one step. attempt is the Kestra task attempt that holds the
-- batch, and every batch that ran carries one. The counts never exceed the item count.
CREATE TABLE cc.job_execution_batches (
  execution_id uuid NOT NULL,
  step_name text NOT NULL,
  batch integer NOT NULL CHECK(batch>=0),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','succeeded','failed',
    'cancelled')),
  attempt integer CHECK(attempt>=0),
  item_count integer NOT NULL CHECK(item_count>=1),
  success_count integer NOT NULL DEFAULT 0 CHECK(success_count>=0),
  failure_count integer NOT NULL DEFAULT 0 CHECK(failure_count>=0),
  started_at timestamptz,
  finished_at timestamptz,
  PRIMARY KEY(execution_id,step_name,batch),
  CONSTRAINT job_execution_batches_execution FOREIGN KEY(execution_id)
    REFERENCES cc.job_executions(execution_id) ON DELETE CASCADE,
  FOREIGN KEY(execution_id,step_name) REFERENCES cc.job_execution_steps(execution_id,step_name)
    ON DELETE CASCADE,
  CHECK(success_count+failure_count<=item_count),
  CHECK(status NOT IN ('running','succeeded','failed') OR attempt IS NOT NULL),
  CHECK(status<>'succeeded' OR success_count+failure_count=item_count)
);

-- Design 4.4. The weekdays of a weekly rule: ISO days 1 to 7, distinct, at least one. A CHECK
-- cannot hold a subquery, so the rule lives in this immutable helper. The helper stays private.
CREATE FUNCTION cc.job_weekdays_valid(p_days smallint[]) RETURNS boolean
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT p_days IS NOT NULL AND cardinality(p_days)>0 AND
    (SELECT count(*)=count(DISTINCT day) AND bool_and(day BETWEEN 1 AND 7)
      FROM unnest(p_days) day);
$$;

-- Design 4.4: an IANA zone from pg_timezone_names, without the posix/ and right/ copies.
CREATE FUNCTION cc.job_timezone_valid(p_zone text) RETURNS boolean
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT EXISTS(SELECT 1 FROM pg_timezone_names z WHERE z.name=p_zone AND
    z.name NOT LIKE 'posix/%' AND z.name NOT LIKE 'right/%');
$$;

-- Design 4.4 and section 12 Q4, as the operator revised the rule on 2026-12-11 (owner answer). The
-- row stores a rule kind and its fields, and no day-of-month number. Every kind keeps its time of
-- day, its time zone, its start date, and its optional end date. One schedule per job. The writer
-- arrives in slice 11.
CREATE TABLE cc.job_schedules (
  schedule_id uuid PRIMARY KEY,
  job_id uuid NOT NULL UNIQUE REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  frequency text NOT NULL CHECK(frequency IN ('daily','weekly','monthly-day','monthly-weekday')),
  -- weekly: one or more ISO weekdays, a week interval (2 means every other week), and the anchor
  -- date that fixes which weeks count.
  weekdays smallint[],
  week_interval integer CHECK(week_interval IS NULL OR week_interval>=1),
  week_anchor date,
  -- monthly-day: the first or the last day of the month.
  month_edge text CHECK(month_edge IS NULL OR month_edge IN ('first','last')),
  -- monthly-weekday: an ISO weekday and its ordinal in the month, 1 to 5 or the last one. A month
  -- without that weekday ordinal has no run.
  month_weekday smallint CHECK(month_weekday IS NULL OR month_weekday BETWEEN 1 AND 7),
  month_weekday_position text CHECK(month_weekday_position IS NULL OR
    month_weekday_position IN ('1','2','3','4','5','last')),
  run_time time NOT NULL CHECK(EXTRACT(SECOND FROM run_time)=0),
  timezone text NOT NULL CHECK(cc.job_timezone_valid(timezone)),
  start_date date NOT NULL,
  end_date date,
  enabled boolean NOT NULL DEFAULT true,
  kestra_flow_id text NOT NULL CHECK(kestra_flow_id ~ '^[a-z][a-z0-9_-]{0,62}$'),
  created_by uuid NOT NULL REFERENCES cc.application_principals(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  changed_by uuid REFERENCES cc.application_principals(id),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- One CHECK per kind holds its fields and the absent fields of every other kind.
  CHECK(frequency<>'daily' OR (weekdays IS NULL AND week_interval IS NULL AND week_anchor IS NULL AND
    month_edge IS NULL AND month_weekday IS NULL AND month_weekday_position IS NULL)),
  CHECK(frequency<>'weekly' OR (weekdays IS NOT NULL AND cc.job_weekdays_valid(weekdays) AND
    week_interval IS NOT NULL AND week_anchor IS NOT NULL AND
    month_edge IS NULL AND month_weekday IS NULL AND month_weekday_position IS NULL)),
  CHECK(frequency<>'monthly-day' OR (weekdays IS NULL AND week_interval IS NULL AND
    week_anchor IS NULL AND month_edge IS NOT NULL AND month_weekday IS NULL AND
    month_weekday_position IS NULL)),
  CHECK(frequency<>'monthly-weekday' OR (weekdays IS NULL AND week_interval IS NULL AND
    week_anchor IS NULL AND month_edge IS NULL AND month_weekday IS NOT NULL AND
    month_weekday_position IS NOT NULL)),
  CHECK(end_date IS NULL OR end_date>=start_date),
  CHECK(changed_at>=created_at)
);

-- The status graph and the write-once columns of one execution row (scope item 7). A terminal row
-- never changes. The trigger fires for every role, the owner included.
CREATE FUNCTION cc.enforce_job_execution_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF OLD.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') AND
      NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'The execution is terminal.' USING ERRCODE='22023';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
      (OLD.status='queued' AND NEW.status IN ('running','failed','cancelled')) OR
      (OLD.status='running' AND NEW.status IN ('awaiting-devices','completed',
        'completed-with-errors','failed','needs-review','cancelled')) OR
      (OLD.status='awaiting-devices' AND NEW.status IN ('running','completed',
        'completed-with-errors','failed','needs-review','cancelled'))) THEN
    RAISE EXCEPTION 'The execution status transition is invalid.' USING ERRCODE='22023';
  END IF;
  IF NEW.execution_id IS DISTINCT FROM OLD.execution_id OR
      NEW.job_id IS DISTINCT FROM OLD.job_id OR NEW.number IS DISTINCT FROM OLD.number OR
      NEW.trigger IS DISTINCT FROM OLD.trigger OR
      NEW.kestra_execution_id IS DISTINCT FROM OLD.kestra_execution_id OR
      NEW.folder_path IS DISTINCT FROM OLD.folder_path THEN
    RAISE EXCEPTION 'The execution identity columns are write-once.' USING ERRCODE='22023';
  END IF;
  IF OLD.started_at IS NOT NULL AND NEW.started_at IS DISTINCT FROM OLD.started_at THEN
    RAISE EXCEPTION 'The execution start time is write-once.' USING ERRCODE='22023';
  END IF;
  IF OLD.cancel_requested_at IS NOT NULL AND (NEW.cancel_requested_at IS DISTINCT FROM
      OLD.cancel_requested_at OR NEW.cancel_requested_by IS DISTINCT FROM OLD.cancel_requested_by) THEN
    RAISE EXCEPTION 'The execution cancel request is write-once.' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER job_executions_state BEFORE UPDATE ON cc.job_executions
  FOR EACH ROW EXECUTE FUNCTION cc.enforce_job_execution_update();

-- The status graph and the write-once columns of one step row (scope item 7).
CREATE FUNCTION cc.enforce_job_execution_step_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF OLD.status IN ('succeeded','failed','cancelled','skipped') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'The execution step is terminal.' USING ERRCODE='22023';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
      (OLD.status='pending' AND NEW.status IN ('running','skipped','cancelled')) OR
      (OLD.status='running' AND NEW.status IN ('succeeded','failed','cancelled'))) THEN
    RAISE EXCEPTION 'The execution step status transition is invalid.' USING ERRCODE='22023';
  END IF;
  IF NEW.execution_id IS DISTINCT FROM OLD.execution_id OR
      NEW.step_name IS DISTINCT FROM OLD.step_name OR
      NEW.position IS DISTINCT FROM OLD.position THEN
    RAISE EXCEPTION 'The execution step identity columns are write-once.' USING ERRCODE='22023';
  END IF;
  IF OLD.batch_count IS NOT NULL AND NEW.batch_count IS DISTINCT FROM OLD.batch_count THEN
    RAISE EXCEPTION 'The execution step batch count is write-once.' USING ERRCODE='22023';
  END IF;
  IF OLD.started_at IS NOT NULL AND NEW.started_at IS DISTINCT FROM OLD.started_at THEN
    RAISE EXCEPTION 'The execution step start time is write-once.' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER job_execution_steps_state BEFORE UPDATE ON cc.job_execution_steps
  FOR EACH ROW EXECUTE FUNCTION cc.enforce_job_execution_step_update();

-- The status graph and the write-once columns of one batch row (scope item 7). A running batch
-- takes a higher attempt only, and a terminal batch never changes.
CREATE FUNCTION cc.enforce_job_execution_batch_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF OLD.status IN ('succeeded','failed','cancelled') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'The execution batch is terminal.' USING ERRCODE='22023';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT ((OLD.status='pending' AND NEW.status IN ('running','cancelled')) OR
        (OLD.status='running' AND NEW.status IN ('succeeded','failed','cancelled'))) THEN
      RAISE EXCEPTION 'The execution batch status transition is invalid.' USING ERRCODE='22023';
    END IF;
  ELSIF OLD.status='running' AND NEW.attempt IS DISTINCT FROM OLD.attempt AND
      (NEW.attempt IS NULL OR OLD.attempt IS NULL OR NEW.attempt<=OLD.attempt) THEN
    RAISE EXCEPTION 'The execution batch attempt is stale.' USING ERRCODE='22023';
  END IF;
  IF NEW.execution_id IS DISTINCT FROM OLD.execution_id OR
      NEW.step_name IS DISTINCT FROM OLD.step_name OR NEW.batch IS DISTINCT FROM OLD.batch OR
      NEW.item_count IS DISTINCT FROM OLD.item_count THEN
    RAISE EXCEPTION 'The execution batch identity columns are write-once.' USING ERRCODE='22023';
  END IF;
  IF OLD.started_at IS NOT NULL AND NEW.started_at IS DISTINCT FROM OLD.started_at THEN
    RAISE EXCEPTION 'The execution batch start time is write-once.' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER job_execution_batches_state BEFORE UPDATE ON cc.job_execution_batches
  FOR EACH ROW EXECUTE FUNCTION cc.enforce_job_execution_batch_update();

-- The write-once columns of one schedule row (scope item 7). The schedule has no status graph.
CREATE FUNCTION cc.enforce_job_schedule_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF NEW.schedule_id IS DISTINCT FROM OLD.schedule_id OR NEW.job_id IS DISTINCT FROM OLD.job_id OR
      NEW.created_by IS DISTINCT FROM OLD.created_by OR
      NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'The job schedule identity columns are write-once.' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER job_schedules_write_once BEFORE UPDATE ON cc.job_schedules
  FOR EACH ROW EXECUTE FUNCTION cc.enforce_job_schedule_update();

-- Design 6.2 step 0 and design 4.2. Creates one queued execution with one pending step per entry.
-- A repeated Kestra execution answers its row and writes nothing (design 6.5 retry rule). A job
-- without a schedule takes one start execution; a scheduled job takes the schedule trigger only,
-- while its schedule is enabled and not past its end date in its zone.
CREATE FUNCTION cc.create_job_execution(p_customer text,p_job uuid,p_trigger text,
  p_kestra_execution text,p_steps text[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; existing cc.job_executions; schedule cc.job_schedules; created_id uuid;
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
  SELECT * INTO existing FROM cc.job_executions e
    WHERE e.kestra_execution_id=p_kestra_execution FOR UPDATE;
  IF existing.execution_id IS NOT NULL THEN
    IF existing.job_id<>p_job THEN
      RAISE EXCEPTION 'The Kestra execution belongs to another job.' USING ERRCODE='22023';
    END IF;
    RETURN jsonb_build_object('executionId',existing.execution_id,'number',existing.number,
      'folderPath',existing.folder_path,'publication',NULL);
  END IF;
  SELECT * INTO schedule FROM cc.job_schedules s WHERE s.job_id=p_job FOR UPDATE;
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
  SELECT COALESCE(max(e.number),0)+1 INTO next_number FROM cc.job_executions e
    WHERE e.job_id=p_job;
  created_id:=gen_random_uuid();
  INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,folder_path)
    VALUES(created_id,p_job,next_number,p_trigger,p_kestra_execution,
      p_job::text||'/'||created_id::text);
  INSERT INTO cc.job_execution_steps(execution_id,step_name,position)
    SELECT created_id,s.step,(s.position-1)::integer
      FROM unnest(p_steps) WITH ORDINALITY s(step,position);
  -- A new execution changes the job state that the stream carries, so the publication marks it.
  publication:=cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('executionId',created_id,'number',next_number,
    'folderPath',p_job::text||'/'||created_id::text,'publication',publication);
END;
$$;

-- Design 6.2 step 1. Starts one pending step. The first step start moves the execution from queued
-- to running and sets its start time. A repeated start with the same batch items writes nothing.
CREATE FUNCTION cc.start_job_execution_step(p_customer text,p_execution uuid,p_step text,
  p_batch_items integer[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; step cc.job_execution_steps; job_key uuid;
  status_changed boolean:=false; publication jsonb; stored integer[];
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_step IS NULL OR
      (p_batch_items IS NOT NULL AND
        (SELECT COALESCE(bool_or(i IS NULL OR i<1),false) FROM unnest(p_batch_items) i)) THEN
    RAISE EXCEPTION 'The job execution step request is invalid.' USING ERRCODE='22023';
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
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RAISE EXCEPTION 'The execution is terminal.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO step FROM cc.job_execution_steps st WHERE st.execution_id=p_execution AND
    st.step_name=p_step FOR UPDATE;
  IF step.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution step does not exist.' USING ERRCODE='22023';
  END IF;
  IF step.status='running' THEN
    -- A running step answers a repeat of its own start only. The stored batch_count tells an
    -- unbatched start from an empty batch list: array_agg is NULL for a step with no batch rows,
    -- so the empty list needs its own comparison. A NULL start over an empty-list start refuses.
    IF step.batch_count IS NULL THEN
      IF p_batch_items IS NULL THEN
        RETURN jsonb_build_object('outcome','running','statusChanged',false,'publication',NULL);
      END IF;
    ELSE
      SELECT COALESCE(array_agg(b.item_count ORDER BY b.batch),ARRAY[]::integer[]) INTO stored
        FROM cc.job_execution_batches b
        WHERE b.execution_id=p_execution AND b.step_name=p_step;
      IF p_batch_items IS NOT NULL AND stored=p_batch_items THEN
        RETURN jsonb_build_object('outcome','running','statusChanged',false,'publication',NULL);
      END IF;
    END IF;
    RAISE EXCEPTION 'The execution step already runs.' USING ERRCODE='22023';
  END IF;
  IF step.status<>'pending' THEN
    RAISE EXCEPTION 'The execution step is terminal.' USING ERRCODE='22023';
  END IF;
  IF execution.status='queued' THEN
    UPDATE cc.job_executions e SET status='running',
      started_at=COALESCE(e.started_at,clock_timestamp()),current_step=p_step
      WHERE e.execution_id=p_execution;
    status_changed:=true;
  ELSE
    UPDATE cc.job_executions e SET current_step=p_step WHERE e.execution_id=p_execution;
  END IF;
  UPDATE cc.job_execution_steps st SET status='running',started_at=clock_timestamp(),
    batch_count=CASE WHEN p_batch_items IS NULL THEN st.batch_count
      ELSE cardinality(p_batch_items) END,
    batches_done=CASE WHEN p_batch_items IS NULL THEN st.batches_done ELSE 0 END
    WHERE st.execution_id=p_execution AND st.step_name=p_step;
  IF p_batch_items IS NOT NULL THEN
    INSERT INTO cc.job_execution_batches(execution_id,step_name,batch,item_count)
      SELECT p_execution,p_step,(b.position-1)::integer,b.item
        FROM unnest(p_batch_items) WITH ORDINALITY b(item,position);
  END IF;
  publication:=cc.record_job_change(job_key,status_changed);
  RETURN jsonb_build_object('outcome','running','statusChanged',status_changed,
    'publication',publication);
END;
$$;

-- Design 4.3. Claims one pending batch for one Kestra attempt. A terminal batch answers done with
-- its counts, the same attempt answers running, a lower attempt answers stale, and a higher attempt
-- replaces the attempt of a running batch. Every answer carries cancelRequested.
CREATE FUNCTION cc.claim_job_execution_batch(p_customer text,p_execution uuid,p_step text,
  p_batch integer,p_attempt integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; step cc.job_execution_steps;
  batch cc.job_execution_batches; job_key uuid; requested boolean; publication jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_step IS NULL OR p_batch IS NULL OR
      p_attempt IS NULL OR p_batch<0 OR p_attempt<0 THEN
    RAISE EXCEPTION 'The job batch claim is invalid.' USING ERRCODE='22023';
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
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RAISE EXCEPTION 'The execution is terminal.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO step FROM cc.job_execution_steps st WHERE st.execution_id=p_execution AND
    st.step_name=p_step FOR UPDATE;
  IF step.execution_id IS NULL OR step.status<>'running' THEN
    RAISE EXCEPTION 'The execution step does not run.' USING ERRCODE='22023';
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
  IF batch.status='running' THEN
    IF batch.attempt=p_attempt THEN
      RETURN jsonb_build_object('outcome','running','cancelRequested',requested);
    END IF;
    IF batch.attempt IS NULL OR p_attempt<batch.attempt THEN
      RETURN jsonb_build_object('outcome','stale','cancelRequested',requested);
    END IF;
    UPDATE cc.job_execution_batches b SET attempt=p_attempt WHERE b.execution_id=p_execution AND
      b.step_name=p_step AND b.batch=p_batch;
  ELSE
    UPDATE cc.job_execution_batches b SET status='running',attempt=p_attempt,
      started_at=COALESCE(b.started_at,clock_timestamp())
      WHERE b.execution_id=p_execution AND b.step_name=p_step AND b.batch=p_batch;
  END IF;
  publication:=cc.record_job_change(job_key,false);
  RETURN jsonb_build_object('outcome','running','cancelRequested',requested,
    'publication',publication);
END;
$$;

-- Design 4.3 and 6.5. Finishes one running batch of one attempt and raises the step done count.
-- Another attempt answers stale, and a terminal batch answers done, both without a write.
CREATE FUNCTION cc.finish_job_execution_batch(p_customer text,p_execution uuid,p_step text,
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
  IF p_success+p_failure>batch.item_count OR
      (p_status='succeeded' AND p_success+p_failure<>batch.item_count) THEN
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

-- Design 4.3. Finishes one step. A succeeded step is refused while it holds an open batch, by the
-- batches_done = batch_count CHECK of the step table.
CREATE FUNCTION cc.finish_job_execution_step(p_customer text,p_execution uuid,p_step text,
  p_status text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; step cc.job_execution_steps; job_key uuid;
  publication jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_step IS NULL OR
      p_status NOT IN ('succeeded','failed','cancelled','skipped') THEN
    RAISE EXCEPTION 'The job step finish is invalid.' USING ERRCODE='22023';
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
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RAISE EXCEPTION 'The execution is terminal.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO step FROM cc.job_execution_steps st WHERE st.execution_id=p_execution AND
    st.step_name=p_step FOR UPDATE;
  IF step.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution step does not exist.' USING ERRCODE='22023';
  END IF;
  IF NOT ((step.status='running' AND p_status IN ('succeeded','failed','cancelled')) OR
      (step.status='pending' AND p_status IN ('skipped','cancelled'))) THEN
    RAISE EXCEPTION 'The execution step transition is invalid.' USING ERRCODE='22023';
  END IF;
  UPDATE cc.job_execution_steps st SET status=p_status,finished_at=clock_timestamp()
    WHERE st.execution_id=p_execution AND st.step_name=p_step;
  publication:=cc.record_job_change(job_key,false);
  RETURN jsonb_build_object('outcome',p_status,'publication',publication);
END;
$$;

-- Design 6.2 step 1 and section 6.5. The execution waits for its device commands and resumes.
CREATE FUNCTION cc.set_job_execution_awaiting(p_customer text,p_execution uuid,p_awaiting boolean)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; job_key uuid; publication jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_awaiting IS NULL THEN
    RAISE EXCEPTION 'The execution awaiting request is invalid.' USING ERRCODE='22023';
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
  IF p_awaiting THEN
    IF execution.status='awaiting-devices' THEN
      RETURN jsonb_build_object('outcome','awaiting-devices','publication',NULL);
    END IF;
    IF execution.status<>'running' THEN
      RAISE EXCEPTION 'The execution cannot wait for devices.' USING ERRCODE='22023';
    END IF;
  ELSE
    IF execution.status='running' THEN
      RETURN jsonb_build_object('outcome','running','publication',NULL);
    END IF;
    IF execution.status<>'awaiting-devices' THEN
      RAISE EXCEPTION 'The execution does not wait for devices.' USING ERRCODE='22023';
    END IF;
  END IF;
  UPDATE cc.job_executions e SET status=CASE WHEN p_awaiting THEN 'awaiting-devices'
      ELSE 'running' END
    WHERE e.execution_id=p_execution;
  publication:=cc.record_job_change(job_key,true);
  RETURN jsonb_build_object('outcome',CASE WHEN p_awaiting THEN 'awaiting-devices'
    ELSE 'running' END,'publication',publication);
END;
$$;

-- Design 6.2 step 4 and 6.5. The final summary. A success status is refused while a step is open.
-- Any other terminal status closes the open children first, and a cancel request cancels them.
-- A repeated summary with the same values answers done and writes nothing.
CREATE FUNCTION cc.finalize_job_execution(p_customer text,p_execution uuid,p_status text,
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
  IF p_status='completed' AND (p_failure<>0 OR p_failure_code IS NOT NULL) THEN
    RAISE EXCEPTION 'A completed execution holds no failure.' USING ERRCODE='22023';
  END IF;
  IF p_status='completed-with-errors' AND (p_success=0 OR p_failure=0) THEN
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

REVOKE ALL ON cc.job_executions,cc.job_execution_steps,cc.job_execution_batches,cc.job_schedules
  FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.enforce_job_model_update(),cc.enforce_job_execution_update(),
  cc.enforce_job_execution_step_update(),cc.enforce_job_execution_batch_update(),
  cc.enforce_job_schedule_update(),cc.job_weekdays_valid(smallint[]),cc.job_timezone_valid(text),
  cc.create_job_execution(text,uuid,text,text,text[]),
  cc.start_job_execution_step(text,uuid,text,integer[]),
  cc.claim_job_execution_batch(text,uuid,text,integer,integer),
  cc.finish_job_execution_batch(text,uuid,text,integer,integer,text,integer,integer),
  cc.finish_job_execution_step(text,uuid,text,text),
  cc.set_job_execution_awaiting(text,uuid,boolean),
  cc.finalize_job_execution(text,uuid,text,integer,integer,text)
  FROM PUBLIC;