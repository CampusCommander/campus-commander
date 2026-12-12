-- The job start and cancel functions of the owner-approved job execution design (sections 4.1,
-- 4.2, 6.2 steps 0 and 4, 6.5, 10, and 14 slice 5). Every object here is new, except one nullable
-- job column that only an explicit writer sets. No table, column, index, function, or row of 001 to
-- 041 changes.
-- Conventions follow 040-job-executions.sql: SECURITY DEFINER with the fixed search path, a
-- function fences on p_customer before every other read, errors raise SQLSTATE 22023, and the
-- refusals that the route maps raise a DETAIL of `jobCancelRefusalSchema`.
-- No table, column, or function holds an entity ID, an entity value, or a file body (design 4.3 and
-- the owner's per-row rule, design section 1).

-- Eng-lead rulings 2026-12-12 04:40 and 05:00. The per-type values of the start and cancel
-- functions sit in a table, so a later family slice inserts its own rows in its own migration and
-- never replaces either function (slices 6, 7, and 9 run in parallel). The type name is the key of
-- the design 4.1 `type` column, and every other value is a per-type value that one of the two
-- functions reads. The runtime role reads no row: both functions are SECURITY DEFINER and the table
-- is revoked.
CREATE TABLE cc.job_type_kinds (
  type text PRIMARY KEY,
  -- The cc.jobs.kind value of the type (design 4.1).
  kind text NOT NULL CHECK(kind ~ '^[a-z][a-z-]{0,63}$'),
  -- The cc.jobs.entity_type value of the type (migration 020, eng-lead ruling 05:00).
  entity_type text NOT NULL CHECK(entity_type IN ('device','user')),
  -- The display prefix and the number sequence of the display ID (design 4.1, 017 section 1).
  display_prefix text NOT NULL CHECK(display_prefix ~ '^[A-Z]{2,5}$'),
  number_sequence regclass NOT NULL,
  -- Every grant that creating a job of the type needs. A device write needs the bulk-action grant
  -- and the grant of its own action (017-device-write-jobs.sql:168-179, owner answer 5).
  start_permissions text[] NOT NULL CHECK(cardinality(start_permissions)>0),
  -- The grant that lets a person who is not the requester cancel a job of the type (design
  -- section 10, 029:1210-1220).
  cancel_permission text NOT NULL
);
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission)
  VALUES('deviceUpdate','device-update','device','UPD','cc.job_number_upd',
    ARRAY['devices:bulk-actions','devices:write'],'jobs:manage');

-- Eng-lead ruling 2026-12-12 05:00. The action that the person chose, for example a status action
-- or a command type. It is job metadata: it names no entity and holds no value, and the job list
-- reads it for the action label. Every existing row leaves it null.
ALTER TABLE cc.jobs ADD COLUMN action text CHECK(action ~ '^[a-z][a-z-]{0,63}$');

-- The action of a new-model job is write-once, as the three model columns of 040:32-38 are. The
-- trigger fires for every role, the table owner included.
CREATE FUNCTION cc.enforce_job_action_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF OLD.type IS NOT NULL AND NEW.action IS DISTINCT FROM OLD.action THEN
    RAISE EXCEPTION 'The job action is write-once.' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER jobs_action_write_once BEFORE UPDATE ON cc.jobs
  FOR EACH ROW EXECUTE FUNCTION cc.enforce_job_action_update();

-- Design 6.2 step 0, section 4.1, and eng-lead rulings 8 and 05:00. One call creates the job row of
-- the new model. The display ID, the kind, the entity type, and the number sequence come from
-- `cc.job_type_kinds`, so this function holds no per-type branch. The row holds `status` `accepted`
-- and a null `batch_count`, so every tick step of slice 5 ruling 2 leaves it untouched.
CREATE FUNCTION cc.create_job(p_actor uuid,p_version integer,p_customer text,p_job uuid,p_type text,
  p_workflow text,p_target_count integer,p_target_paths text[],p_correlation uuid,
  p_installer_concurrency integer,p_action text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job_type cc.job_type_kinds; settings jsonb; generation integer; created cc.jobs; number bigint;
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
  -- The principal row locks FOR KEY SHARE first, as the credential functions take it, so a disable
  -- or a permission change that committed during the wait cannot pass the check below.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  -- A disabled principal or another permission version cannot create a job
  -- (038-device-write-switch section S3). The route answers 403 `permission-changed`.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
      DETAIL='permission-changed';
  END IF;
  -- A type without a row is unavailable (guard G12). The function never falls back to another type.
  SELECT * INTO job_type FROM cc.job_type_kinds t WHERE t.type=p_type;
  IF job_type.type IS NULL THEN
    RAISE EXCEPTION 'The job type is not available.' USING ERRCODE='22023',
      DETAIL='job-type-unavailable';
  END IF;
  -- The principal holds every start grant of the type at the platform scope or at this customer.
  IF (SELECT count(DISTINCT g.action) FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action=ANY(job_type.start_permissions) AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))
      <> cardinality(job_type.start_permissions) THEN
    RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
      DETAIL='permission-changed';
  END IF;
  -- The connection row locks FOR KEY SHARE after the principal row, and the generation comes from
  -- it. A job of another customer reads no row (design section 10, section 4.1).
  SELECT c.generation INTO generation FROM cc.google_connection c
    WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF generation IS NULL THEN
    RAISE EXCEPTION 'The customer does not exist.' USING ERRCODE='22023';
  END IF;
  -- The effective settings of the customer. The installer value arrives from the API, and
  -- cc.job_settings applies the saved-else-installer-else-4 rule (031 section 2.4).
  settings:=cc.job_settings(p_customer,p_installer_concurrency);
  number:=nextval(job_type.number_sequence);
  INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,requested_by,
    generation,target_count,target_org_unit_paths,correlation_id,batch_size,type,workflow,
    config_path,action)
  VALUES(p_job,cc.job_display_id(job_type.display_prefix,number),p_customer,job_type.kind,
    CASE WHEN p_target_count IS NULL THEN 'all-devices' ELSE 'devices' END,job_type.entity_type,
    'accepted',p_actor,generation,p_target_count,p_target_paths,p_correlation,
    (settings->>'jobBatchSize')::integer,p_type,p_workflow,p_job::text||'/jobConfig.json',p_action)
  RETURNING * INTO created;
  -- One publication for the new job, as every job-creating function records it (032 section 2.3).
  PERFORM cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('jobId',created.job_id,'displayId',created.display_id,
    'batchSize',created.batch_size,
    'createdAt',to_char(created.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'batchConcurrency',(settings->>'batchConcurrency')::integer);
END;
$$;

-- Design 6.5, section 4.2, and eng-lead ruling 9. One call records the cancel request on the latest
-- execution of a new-model job. It calls no Kestra API: Kestra runs the remaining steps, and
-- `finalize` writes results.json. The signature is that of `cc.request_job_cancel`.
-- Lock order: the job row, then the execution row, then the principal and connection rows FOR KEY
-- SHARE, as 040:457-465 and 037:5-9,60-61 take them. The authority checks repeat after the last
-- blocking lock, because the job row lock guards the job and not the person.
CREATE FUNCTION cc.request_job_execution_cancel(p_actor uuid,p_version integer,p_customer text,
  p_display_id text,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; cancel_permission text;
BEGIN
  -- A null identifier never matches a header (029 S2).
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR
      p_correlation IS NULL THEN
    RAISE EXCEPTION 'The cancel request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.customer_id=p_customer AND j.display_id=p_display_id
    FOR UPDATE;
  -- The route sends a job with a type to this function. Every other job keeps its own rule, so a
  -- header without a type answers as a missing job and locks no execution.
  IF job.job_id IS NULL OR job.type IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  -- The cancel grant of the type comes from the same table, so this function holds no per-type
  -- branch. A type without a row refuses every caller but the requester.
  SELECT t.cancel_permission INTO cancel_permission FROM cc.job_type_kinds t WHERE t.type=job.type;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.job_id=job.job_id
    ORDER BY e.number DESC LIMIT 1 FOR UPDATE;
  -- The request names the actor and the publication names the connection row.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The refusals and their order stay those of 029:1210-1220, so a refused person learns nothing
  -- about the job. `cc.job_visible` holds the enabled state and the permission version.
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  IF job.requested_by<>p_actor AND (cancel_permission IS NULL OR NOT EXISTS(
      SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action=cancel_permission AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))) THEN
    RAISE EXCEPTION 'The cancel is not permitted.' USING DETAIL='cancel-not-permitted';
  END IF;
  -- A job that holds no execution holds nothing to stop (eng-lead ruling 3, open point 3).
  IF execution.execution_id IS NULL THEN
    RAISE EXCEPTION 'The job holds no work to stop.' USING DETAIL='nothing-to-stop';
  END IF;
  -- A request that a header already holds answers `repeated` and keeps the first person and time.
  -- It writes no row and adds no publication.
  IF execution.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','repeated','executionId',execution.execution_id);
  END IF;
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RAISE EXCEPTION 'The job has finished.' USING DETAIL='job-finished';
  END IF;
  UPDATE cc.job_executions e SET cancel_requested_at=clock_timestamp(),cancel_requested_by=p_actor
    WHERE e.execution_id=execution.execution_id;
  -- One publication for the request. The execution `finalize` writes the terminal status
  -- (eng-lead ruling 9).
  PERFORM cc.record_job_change(job.job_id,false);
  RETURN jsonb_build_object('outcome','requested','executionId',execution.execution_id);
END;
$$;

REVOKE ALL ON cc.job_type_kinds FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.create_job(uuid,integer,text,uuid,text,text,integer,text[],uuid,integer,
  text), cc.request_job_execution_cancel(uuid,integer,text,text,uuid) FROM PUBLIC;