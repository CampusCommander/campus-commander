-- OU access S2-B5. Device writes open to people with OrgUnit coverage. Replace the four
-- functions with the same signatures, security, search path, and grants. The district branch of
-- `cc.asset_coverage` stays, so a person with district grants keeps each write.

-- The "somewhere" form of section 3.2: the connection customer, an enabled person, and coverage
-- of `devices:bulk-actions` and of the action permission. The action map stays. An unknown or
-- NULL action answers false before `cc.asset_coverage` sees it. The function reads the current
-- permission version itself and rechecks it before a true answer, so an access save that
-- commits during the call answers false or raises the version error.
CREATE OR REPLACE FUNCTION cc.write_capable(p_actor uuid,p_customer text,p_action text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE action_permission text; actor_version integer; current_version integer;
  bulk_coverage text; action_coverage text;
BEGIN
  IF p_actor IS NULL OR p_customer IS NULL OR p_action IS NULL THEN RETURN false; END IF;
  action_permission:=CASE p_action WHEN 'annotated-location' THEN 'devices:write'
    WHEN 'reboot' THEN 'devices:commands'
    WHEN 'wipe-users' THEN 'devices:wipe'
    WHEN 'powerwash' THEN 'devices:wipe'
    WHEN 'disable' THEN 'devices:status'
    WHEN 'reenable' THEN 'devices:status'
    WHEN 'deprovision' THEN 'devices:deprovision' END;
  IF action_permission IS NULL THEN RETURN false; END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.google_connection c WHERE c.singleton AND
      c.customer_id=p_customer) THEN RETURN false; END IF;
  SELECT p.permission_version INTO actor_version FROM cc.application_principals p
    WHERE p.id=p_actor AND p.enabled;
  IF actor_version IS NULL THEN RETURN false; END IF;
  bulk_coverage:=cc.asset_coverage(p_actor,actor_version,'devices:bulk-actions');
  IF bulk_coverage IS NULL OR bulk_coverage NOT IN ('all','scoped') THEN RETURN false; END IF;
  action_coverage:=cc.asset_coverage(p_actor,actor_version,action_permission);
  IF action_coverage IS NULL OR action_coverage NOT IN ('all','scoped') THEN RETURN false; END IF;
  SELECT p.permission_version INTO current_version FROM cc.application_principals p
    WHERE p.id=p_actor AND p.enabled;
  RETURN current_version IS NOT NULL AND current_version=actor_version;
END;
$$;

-- The write-access routes resolve the connected customer through a device write read. One of
-- the five write actions needs coverage all or scoped. A missing coverage, a disabled person,
-- and an old version raise 42501. The function reads no credential, so it takes no advisory lock.
CREATE OR REPLACE FUNCTION cc.device_writer(p_actor uuid,p_version integer) RETURNS cc.google_connection
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; allowed boolean;
BEGIN
  SELECT * INTO connection FROM cc.google_connection WHERE singleton;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'Update devices requires permission.' USING ERRCODE='42501';
  END IF;
  SELECT EXISTS(
    SELECT 1 FROM unnest(ARRAY['devices:write','devices:commands','devices:wipe',
        'devices:status','devices:deprovision']) AS write_action(action)
    WHERE cc.asset_coverage(p_actor,p_version,write_action.action) IN ('all','scoped')
  ) INTO allowed;
  IF NOT allowed THEN
    RAISE EXCEPTION 'Update devices requires permission.' USING ERRCODE='42501';
  END IF;
  RETURN connection;
END;
$$;

-- The in-process write check opens the active credential of one generation. The global access
-- lock comes first, then the person (enabled, current version, coverage of one write action),
-- then the connection generation. A revoked caller answers 403 before a moved generation
-- answers 409. The envelope stays encrypted and the route decides the state.
CREATE OR REPLACE FUNCTION cc.device_write_credential(p_actor uuid,p_version integer,
  p_customer text,p_generation integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; encrypted jsonb; allowed boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(7240173008);
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'Update devices requires permission.' USING ERRCODE='42501';
  END IF;
  SELECT EXISTS(
    SELECT 1 FROM unnest(ARRAY['devices:write','devices:commands','devices:wipe',
        'devices:status','devices:deprovision']) AS write_action(action)
    WHERE cc.asset_coverage(p_actor,p_version,write_action.action) IN ('all','scoped')
  ) INTO allowed;
  IF NOT allowed THEN
    RAISE EXCEPTION 'Update devices requires permission.' USING ERRCODE='42501';
  END IF;
  connection:=cc.google_current_generation(p_customer,p_generation);
  SELECT envelope INTO encrypted FROM cc.google_credentials WHERE id=connection.credential_id;
  RETURN jsonb_build_object('customerId',p_customer,'generation',p_generation,
    'credentialId',connection.credential_id,'envelope',encrypted);
END;
$$;

-- The 071 begin_job_execution body without the two path fences (SC4). Each coverage test stays,
-- and `requires_write_capable`, `coverage_all_actions`, the start permission branch, the lock
-- order, and the pause of a refused schedule stay.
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