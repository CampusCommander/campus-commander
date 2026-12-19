-- Audit card 2: the run subject and the begin time on each job execution (audit design section 3
-- and the two execution indexes of section 7). The run subject is the job requester for `start`
-- and the schedule creator for `schedule`; a system schedule leaves it null. `begun_at` holds the
-- begin time, and the two indexes serve the Audit records read. The check requires a subject on
-- every non-schedule row. A schedule delete changes no execution row, so the run keeps its
-- subject. Both replaced functions keep their signatures, grants, and PUBLIC revoke; no table,
-- column, or row is dropped, and no data migration runs.

ALTER TABLE cc.job_executions
  ADD COLUMN run_subject uuid REFERENCES cc.application_principals(id),
  ADD COLUMN begun_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ADD CONSTRAINT job_executions_run_subject CHECK(trigger='schedule' OR run_subject IS NOT NULL);

COMMENT ON COLUMN cc.job_executions.run_subject IS
  'The run subject: the job requester for start, the schedule creator for schedule, null for a system schedule.';
COMMENT ON COLUMN cc.job_executions.begun_at IS
  'The time the execution row was created.';

CREATE INDEX job_executions_begun_at ON cc.job_executions(begun_at DESC,execution_id DESC);
CREATE INDEX job_executions_run_subject
  ON cc.job_executions(run_subject,begun_at DESC,execution_id DESC);

-- The 040 body with the run subject in its insert.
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

-- The 065 body with the run subject in its refused-run insert.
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

-- Both replaced functions keep the grants of their original migrations because CREATE OR REPLACE
-- keeps the ACL, and neither function is executable by PUBLIC.
REVOKE ALL ON FUNCTION cc.create_job_execution(text,uuid,text,text,text[]),
  cc.begin_job_execution(text,uuid,text,text,text[]) FROM PUBLIC;
