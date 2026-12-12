-- Sync-by-ID jobs on the job execution pattern (owner-approved design 7.2 rows `deviceSync` and
-- `userSync`, design 2.4 answer 7 "Sync Devices By Id", and design 14 slice 7 row a).
-- Every object here is new or replaces a definition whose body names `cc.entity_sync_jobs` or
-- `cc.entity_sync_batches`. No existing migration changes.
--
-- The two sync types ride the slice 5 start and cancel path unchanged. Eng-lead family ruling
-- 2026-12-12 item 1: this card inserts the rows of its own types in `cc.job_type_kinds` and never
-- replaces `cc.create_job` or `cc.request_job_execution_cancel`. The read grant of the type is its
-- `start_permissions` entry, so the grant check of `cc.create_job` runs after its principal-row
-- lock and refuses a person who lost the read grant while the call waited (guard G2).
--
-- Conventions follow 040 and 042: SECURITY DEFINER with the fixed search path, the customer fence
-- before every other read, errors raise SQLSTATE 22023, and the read refusal raises 42501 with the
-- gate text of `cc.entity_job_reader`. No table, column, or file body holds an entity ID: the IDs
-- travel in jobConfig and in the batch files (guard G4).

-- Design 7.2: a sync of a fixed ID list. The kind, the prefix, and the entity type follow the
-- released refresh job, so the job list and the cancel behave as they do today.
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission)
  VALUES('deviceSync','inventory-refresh','device','REF','cc.job_number_ref',
      ARRAY['devices:read'],'jobs:manage'),
    ('userSync','inventory-refresh','user','REF','cc.job_number_ref',
      ARRAY['users:read'],'jobs:manage');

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
    RAISE EXCEPTION 'The Google connection changed.' USING ERRCODE='22023',DETAIL='connection-changed';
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

-- The released selected-refresh SQL path stays in place until the full-sync card (`jsync-b`) and
-- the jobs-read slice rewrite their fixtures: `cc.entity_sync_jobs`, `cc.entity_sync_batches`, the
-- four batch functions, `cc.close_refresh_job`, `cc.purge_jobs`, and `cc.request_job_cancel` keep
-- their released definitions. No production caller reaches them after this change:
-- `api/src/app/entity-kit/entity-refresh.ts` starts `deviceSync` and `userSync` through `JobStart`,
-- `api/src/app/entity-kit/entity-sql.ts` reads `cc.sync_jobs_running`, and the worker serves no
-- `/dispatch/entity-sync-batch` route. Departure from design 4.6, recorded in the card handoff:
-- part b removes the tables together with the full-sync tables and fixtures that share them.

REVOKE ALL ON FUNCTION cc.sync_job_targets(uuid,integer,text,text,jsonb),
  cc.job_google_credential(text,uuid),cc.sync_jobs_running(text,text) FROM PUBLIC;
