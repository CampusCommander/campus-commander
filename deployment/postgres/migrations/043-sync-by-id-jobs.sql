-- Sync-by-ID jobs on the job execution pattern (owner-approved design 7.2 rows `deviceSync` and
-- `userSync`, design 2.4 answer 7 "Sync Devices By Id", and design 14 slice 7 row a).
-- Every object here is new or replaces a definition whose body names `cc.entity_sync_jobs` or
-- `cc.entity_sync_batches`. No existing migration changes.
--
-- The two sync types ride the slice 5 start and cancel path. Eng-lead family ruling 2026-12-12
-- item 1 with the eng-lead acceptance of 2026-12-12 14:50: this card inserts the rows of its own
-- types in `cc.job_type_kinds`, never replaces `cc.request_job_execution_cancel`, and replaces
-- `cc.create_job` only to admit the effective asset coverage of the type. The read grant of the
-- type is its `start_permissions` entry, and its `coverage_action` names the read coverage that
-- admits the start. After its last blocking lock the body repeats the read gate and the active
-- connection check, so a person who lost the read grant while the call waited is refused
-- (guard G2).
--
-- Conventions follow 040 and 042: SECURITY DEFINER with the fixed search path, the customer fence
-- before every other read, errors raise SQLSTATE 22023, and the read refusal raises 42501 with the
-- gate text of `cc.entity_job_reader`. No table, column, or file body holds an entity ID: the IDs
-- travel in jobConfig and in the batch files (guard G4).

-- Design 7.2: a sync of a fixed ID list. The kind, the prefix, and the entity type follow the
-- released refresh job, so the job list and the cancel behave as they do today.
--
-- Review round 1, R1. `cc.create_job` of 042 checks only platform and district `application_grants`,
-- so it refused a reader whose authority comes from an access assignment (the scoped and built-in
-- role paths of `cc.entity_job_reader`). `coverage_action` names the asset read action of a type
-- that admits the effective coverage of that action. A type with a null value keeps the released
-- grant check unchanged.
ALTER TABLE cc.job_type_kinds ADD COLUMN coverage_action text
  CHECK(coverage_action IS NULL OR coverage_action ~ '^[a-z][a-z:-]{0,63}$');
COMMENT ON COLUMN cc.job_type_kinds.coverage_action IS
  'The asset read action whose effective coverage admits a start. Null keeps the application grant check.';
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action)
  VALUES('deviceSync','inventory-refresh','device','REF','cc.job_number_ref',
      ARRAY['devices:read'],'jobs:manage','devices:read'),
    ('userSync','inventory-refresh','user','REF','cc.job_number_ref',
      ARRAY['users:read'],'jobs:manage','users:read');

-- Review round 1, R1 and R2. The 042 body with one admission change. A type whose
-- `coverage_action` is set admits the effective asset coverage of that action (a platform or
-- district grant, the Asset Super Admin role, or an access assignment), and after its last
-- blocking lock (the connection row) it repeats the released read gate and the active-connection
-- check of 039:1708-1713. A coverage or connection lost during the wait refuses the start, and a
-- changed connection keeps the P0001 `connection-changed` refusal that the routes answer 409
-- (review round 1, R9). Every other rule and the answer stay those of 042.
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
  -- The principal row locks FOR KEY SHARE first, as the credential functions take it, so a disable
  -- or a permission change that committed during the wait cannot pass the check below.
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
  -- A type with a coverage action admits every coverage that the read gate admits, including the
  -- scoped assignment paths and the built-in role. Every other type keeps the grant test of 042.
  IF job_type.coverage_action IS NOT NULL THEN
    coverage:=cc.asset_coverage(p_actor,p_version,job_type.coverage_action);
    IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
      RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
        DETAIL='permission-changed';
    END IF;
  ELSIF (SELECT count(DISTINCT g.action) FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action=ANY(job_type.start_permissions) AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))
      <> cardinality(job_type.start_permissions) THEN
    RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
      DETAIL='permission-changed';
  END IF;
  -- The connection row locks FOR KEY SHARE after the principal row, and the generation comes from
  -- it. A job of another customer reads no row (design section 10, section 4.1).
  SELECT * INTO connection FROM cc.google_connection c
    WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF connection.generation IS NULL THEN
    RAISE EXCEPTION 'The customer does not exist.' USING ERRCODE='22023';
  END IF;
  -- Review round 1, R2. The released refresh start checked the read gate and the active connection
  -- again after this lock (039:1708-1713). The 042 body checked neither, so a grant revoked or a
  -- connection disabled during the wait still created a job. The refusal keeps the P0001 code and
  -- the `connection-changed` detail of the released function (review round 1, R9).
  IF job_type.coverage_action IS NOT NULL THEN
    connection:=cc.entity_job_reader(p_actor,p_version,job_type.entity_type);
    IF connection.customer_id IS DISTINCT FROM p_customer OR connection.active IS NOT TRUE THEN
      RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
    END IF;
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
    'accepted',p_actor,connection.generation,p_target_count,p_target_paths,p_correlation,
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

-- The scope filter of the released `cc.create_entity_sync_job` (039:1690-1733): the read gate, the
-- connection check, the plain-ID check, and the coverage filter. It answers the kept IDs in input
-- order and their distinct OrgUnit paths. It writes nothing, so the job row stays the only write of
-- a start (guard G1: a fully refused list raises 42501 and creates no job row and no file).
CREATE FUNCTION cc.sync_job_targets(p_actor uuid,p_version integer,p_customer text,p_type text,
  p_ids jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; read_action text; coverage text; kept jsonb; paths jsonb;
BEGIN
  -- The gate refuses a person without the read grant of the entity type (016 cc.entity_job_reader).
  connection:=cc.entity_job_reader(p_actor,p_version,p_type);
  IF connection.customer_id IS DISTINCT FROM p_customer OR connection.active IS NOT TRUE THEN
    -- The released function raised P0001 with this detail, and the routes answer 409
    -- `connection-changed` for that pair (review round 1, R9).
    RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
  END IF;
  IF p_ids IS NULL OR jsonb_typeof(p_ids) IS DISTINCT FROM 'array' OR jsonb_array_length(p_ids)=0 THEN
    RAISE EXCEPTION 'The job IDs are invalid.' USING ERRCODE='22023';
  END IF;
  -- Entity IDs travel into Google request paths. Only plain identifiers enter a job.
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_ids) e
      WHERE jsonb_typeof(e.value)<>'string' OR (e.value#>>'{}')!~'^[A-Za-z0-9_-]{1,128}$') THEN
    RAISE EXCEPTION 'The job IDs are invalid.' USING ERRCODE='22023';
  END IF;
  -- A scoped person keeps the IDs whose stored row of the type and the customer lies on a scope
  -- path of the read action, in input order. An empty kept list refuses with the gate text.
  read_action:=CASE p_type WHEN 'device' THEN 'devices:read' WHEN 'user' THEN 'users:read' END;
  coverage:=cc.asset_coverage(p_actor,p_version,read_action);
  IF coverage='scoped' THEN
    SELECT COALESCE(jsonb_agg(e.value ORDER BY e.ord),'[]'::jsonb) INTO kept
    FROM jsonb_array_elements(p_ids) WITH ORDINALITY AS e(value,ord)
    WHERE EXISTS(SELECT 1 FROM cc.access_scope_paths s
      WHERE s.principal_id=p_actor AND s.action=read_action AND s.org_unit_path=
        CASE p_type WHEN 'user' THEN (SELECT u.org_unit_path FROM cc.users u
          WHERE u.customer_id=p_customer AND u.user_id=e.value#>>'{}')
        ELSE (SELECT d.org_unit_path FROM cc.devices d
          WHERE d.customer_id=p_customer AND d.device_id=e.value#>>'{}') END);
    IF jsonb_array_length(kept)=0 THEN
      RAISE EXCEPTION '%',CASE p_type WHEN 'user' THEN 'User read authority is required.'
        ELSE 'Device read authority is required.' END USING ERRCODE='42501';
    END IF;
    p_ids:=kept;
  END IF;
  -- The distinct paths of the kept IDs, in path order. An ID without a stored row names no path.
  SELECT COALESCE(jsonb_agg(p ORDER BY p),'[]'::jsonb) INTO paths FROM (
    SELECT DISTINCT CASE p_type WHEN 'user' THEN u.org_unit_path ELSE d.org_unit_path END AS p
    FROM jsonb_array_elements(p_ids) e
    LEFT JOIN cc.users u ON p_type='user' AND u.customer_id=p_customer AND
      u.user_id=e.value#>>'{}'
    LEFT JOIN cc.devices d ON p_type='device' AND d.customer_id=p_customer AND
      d.device_id=e.value#>>'{}') found
    WHERE p IS NOT NULL;
  RETURN jsonb_build_object('ids',p_ids,'paths',paths);
END;
$$;

-- Design 7.2 and eng-lead ruling 7. One round of `fetchFromApi` opens the Google credential of the
-- job generation, as `cc.read_entity_sync_batch` does (020:397-416). A changed generation raises
-- the refusal of `cc.google_current_generation`, and the worker answers each item of the round with
-- the `connection-changed` failure.
CREATE FUNCTION cc.job_google_credential(p_customer text,p_job uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; connection cc.google_connection;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL THEN
    RAISE EXCEPTION 'The job credential request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The fence on the customer comes before every other read.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023';
  END IF;
  -- A changed generation refuses the round (`credential-changed`). A disconnected connection
  -- refuses it with its own detail, so the worker answers each item with `connection-changed`.
  connection:=cc.google_current_generation(p_customer,job.generation);
  RETURN jsonb_build_object('generation',connection.generation,
    'credentialId',connection.credential_id,
    'envelope',(SELECT envelope FROM cc.google_credentials WHERE id=connection.credential_id));
END;
$$;

-- Review round 1, R7. `cc.finalize_job_execution` records the failure of a new-model job on its
-- execution row and leaves `cc.jobs.failure` null. The visible job read of the API answers that
-- failure through this function, under the customer fence and the visibility predicate of the job.
CREATE FUNCTION cc.job_execution_failure(p_customer text,p_job uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT COALESCE(j.failure,(SELECT e.failure FROM cc.job_executions e
    WHERE e.job_id=j.job_id ORDER BY e.number DESC LIMIT 1))
  FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer;
$$;

-- The grid banner read of `entityRefreshingSql` (api/src/app/entity-kit/entity-sql.ts). True while
-- a sync job of the entity type, created in the last two hours, holds no terminal execution. It
-- replaces the read of `cc.entity_sync_jobs`. An unknown entity type answers false.
CREATE FUNCTION cc.sync_jobs_running(p_customer text,p_type text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT p_customer IS NOT NULL AND p_type IN ('device','user') AND EXISTS(
    SELECT 1 FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.entity_type=p_type AND
      j.type IN ('deviceSync','userSync') AND j.created_at>clock_timestamp()-interval '2 hours' AND
      NOT EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id AND
        e.status IN ('completed','completed-with-errors','failed','needs-review','cancelled')));
$$;

-- The released selected-refresh SQL path stays in place by the eng-lead ruling of 2026-12-12
-- 12:00: one cleanup card after the full-sync card (`jsync-b`) drops `cc.entity_sync_jobs`,
-- `cc.entity_sync_batches`, the four batch functions, `cc.close_refresh_job`, `cc.purge_jobs`, and
-- `cc.request_job_cancel` together with the legacy fixtures that use them. They keep their released
-- definitions here. No production caller reaches them for a by-ID sync after this change:
-- `api/src/app/entity-kit/entity-refresh.ts` starts `deviceSync` and `userSync` through `JobStart`,
-- `api/src/app/entity-kit/entity-sql.ts` reads `cc.sync_jobs_running`, and the worker serves no
-- `/dispatch/entity-sync-batch` route. Departure from design 4.6, recorded in the card handoff:
-- part b removes the tables together with the full-sync tables and fixtures that share them.

REVOKE ALL ON FUNCTION cc.create_job(uuid,integer,text,uuid,text,text,integer,text[],uuid,integer,
  text), cc.sync_job_targets(uuid,integer,text,text,jsonb),
  cc.job_google_credential(text,uuid),cc.sync_jobs_running(text,text),
  cc.job_execution_failure(text,uuid) FROM PUBLIC;
