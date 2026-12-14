-- Full device and user sync on the job execution pattern (owner-approved design 7.2 rows
-- `deviceFullSync` and `userFullSync`, design 2.4 answer 7 "Sync All Devices", design 14 slice 7
-- row b).
--
-- Eng-lead ruling 1 of 2026-12-12 and the note of 2026-12-12 23:30: the two full sync types ride
-- the slice 5 start path like the sync-by-ID types, and this card inserts their `cc.job_type_kinds`
-- rows instead of replacing `cc.create_job`. The kind, the prefix, the sequence, and the entity
-- type follow the released refresh job, so the job list, the cancel, and the purge behave as they
-- do today. The `coverage_action` of each type admits a start through the same read coverage as
-- the sync-by-ID types.
--
-- Eng-lead ruling of 2026-12-12 12:00: this card drops no table and no old function. The released
-- sync tables, functions, and columns stay for the cleanup card after this one, and no new code
-- path reaches them. The projections below read the latest full sync execution, so the state
-- answer of the routes follows the job model (eng-lead ruling 8).
--
-- Conventions follow 040, 042, and 043: SECURITY DEFINER with a fixed search path, the customer
-- fence before every other read, an invalid request raises SQLSTATE 22023, and an authority
-- refusal raises 42501. No table or file body holds an entity ID: the listing travels in round
-- files under the job root (guard G4).

-- The two full sync types. A null target count writes the `all-devices` scope (043 cc.create_job),
-- so one start holds no ID list. The read grant is the start permission, and the coverage action
-- admits the same read coverage as the sync-by-ID types.
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action)
  VALUES('deviceFullSync','inventory-refresh','device','REF','cc.job_number_ref',
      ARRAY['devices:read'],'jobs:manage','devices:read'),
    ('userFullSync','inventory-refresh','user','REF','cc.job_number_ref',
      ARRAY['users:read'],'jobs:manage','users:read');

-- Design 7.2 and the behavior to keep: one full sync of an entity type at a time. The released
-- `cc.request_device_sync` refused a request while its lease held. The job model has no lease, so a
-- job runs when it holds a non-terminal execution, or no execution and an age below two minutes.
-- The start rechecks the domain coverage after its last blocking lock, so a reader whose coverage
-- shrank while the call waited is refused (guard G9). The type-specific domain gate is the one of
-- the released start: a whole-domain refresh needs coverage that covers the domain, not a scoped
-- assignment (`cc.asset_covers_domain`, 039:1479).
CREATE FUNCTION cc.create_full_sync_job(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_type text,p_workflow text,p_correlation uuid,p_installer_concurrency integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE entity text; read_action text; refusal text; connection cc.google_connection;
  now_at timestamptz;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
      p_type IS NULL OR p_workflow IS NULL OR p_correlation IS NULL OR p_version<1 OR
      (p_installer_concurrency IS NOT NULL AND p_installer_concurrency NOT BETWEEN 1 AND 64) THEN
    RAISE EXCEPTION 'The full sync request is invalid.' USING ERRCODE='22023';
  END IF;
  entity:=CASE p_type WHEN 'deviceFullSync' THEN 'device' WHEN 'userFullSync' THEN 'user' END;
  IF entity IS NULL THEN
    RAISE EXCEPTION 'The job type is not available.' USING ERRCODE='22023',
      DETAIL='job-type-unavailable';
  END IF;
  read_action:=CASE entity WHEN 'device' THEN 'devices:read' ELSE 'users:read' END;
  refusal:=CASE entity WHEN 'user' THEN 'User read authority is required.'
    ELSE 'Device read authority is required.' END;
  -- The principal row locks FOR KEY SHARE first, as 043 cc.create_job takes it, so a disable or a
  -- permission change that committed during the wait cannot pass the check below.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
      DETAIL='permission-changed';
  END IF;
  IF cc.asset_covers_domain(p_actor,p_version,read_action) IS NOT TRUE THEN
    RAISE EXCEPTION '%',refusal USING ERRCODE='42501',DETAIL='domain-scope-required';
  END IF;
  -- Two starts of one type serialize on this key, so the running check below cannot pass twice
  -- under concurrency and the customer keeps one full sync at a time (guard G8).
  PERFORM pg_advisory_xact_lock(724017,hashtext(p_customer||':'||p_type));
  -- The connection row locks after the principal row, and the fence of the customer reads it.
  SELECT * INTO connection FROM cc.google_connection c
    WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF connection.generation IS NULL THEN
    RAISE EXCEPTION 'The customer does not exist.' USING ERRCODE='22023';
  END IF;
  now_at:=clock_timestamp();
  -- The repeated authority and connection checks run after the last blocking lock (guard G9). A
  -- coverage that no longer covers the domain refuses the start.
  IF cc.asset_covers_domain(p_actor,p_version,read_action) IS NOT TRUE THEN
    RAISE EXCEPTION '%',refusal USING ERRCODE='42501',DETAIL='domain-scope-required';
  END IF;
  IF connection.active IS NOT TRUE THEN
    RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
  END IF;
  -- One full sync of the entity type at a time. The refusal detail is the one the routes answer
  -- with 409 (design 7.2, behavior to keep).
  IF EXISTS(SELECT 1 FROM cc.jobs j WHERE j.customer_id=p_customer AND j.type=p_type AND
      (EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id AND
        e.status NOT IN ('completed','completed-with-errors','failed','needs-review','cancelled'))
      OR (NOT EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id) AND
        j.created_at>now_at-interval '2 minutes'))) THEN
    RAISE EXCEPTION 'A full sync is running.' USING DETAIL=CASE entity WHEN 'device' THEN
      'device-sync-running' ELSE 'user-sync-running' END;
  END IF;
  -- The row, the number, and the publication stay those of `cc.create_job`. It repeats the read
  -- coverage after its own locks, so the start cannot pass on authority that a wait invalidated.
  RETURN cc.create_job(p_actor,p_version,p_customer,p_job,p_type,p_workflow,NULL,NULL,
    p_correlation,p_installer_concurrency,NULL);
END;
$$;

-- Review round 1, R4. The start of a full sync refuses while another job of the type runs or is
-- younger than two minutes (the function above). That window also lets a superseded job that never
-- created its execution begin later, so the replacement and the late begin need one lock. This
-- wrapper takes the same advisory key as the start, refuses a job that a newer job of its type
-- replaced, and then runs the one 040 start function unchanged. A type outside the two full syncs
-- goes straight to `cc.create_job_execution`.
-- A job that a newer job of its own type replaced must never begin, even when the replacement has
-- already ended (review round 1, R4). The job id breaks a created_at tie.
CREATE FUNCTION cc.begin_job_execution(p_customer text,p_job uuid,p_trigger text,
  p_kestra_execution text,p_steps text[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job_type text; job_created_at timestamptz;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL THEN
    RAISE EXCEPTION 'The job execution request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The customer fence of the job row comes before every other read.
  SELECT j.type,j.created_at INTO job_type,job_created_at FROM cc.jobs j
    WHERE j.job_id=p_job AND j.customer_id=p_customer;
  IF job_type IN ('deviceFullSync','userFullSync') THEN
    PERFORM pg_advisory_xact_lock(724017,hashtext(p_customer||':'||job_type));
    -- The read runs after the wait: a replacement that committed during it is seen here.
    IF EXISTS(SELECT 1 FROM cc.jobs j WHERE j.customer_id=p_customer AND j.type=job_type AND
        j.job_id<>p_job AND (j.created_at>job_created_at OR
          (j.created_at=job_created_at AND j.job_id::text>p_job::text))) THEN
      RAISE EXCEPTION 'The full sync job was replaced.' USING ERRCODE='22023',
        DETAIL='job-superseded';
    END IF;
  END IF;
  RETURN cc.create_job_execution(p_customer,p_job,p_trigger,p_kestra_execution,p_steps);
END;
$$;

-- Eng-lead ruling 8. The cache state row keeps `generation`, `observed_at`, the entity count, and
-- the telemetry columns. `updateEntityCacheAggregate` writes it after the last batch, once the
-- removals are applied. The advisory access lock comes first, as every finish takes it
-- (023:734-738), so a concurrent finish and a concurrent access write never deadlock.
CREATE FUNCTION cc.record_full_sync(p_customer text,p_job uuid,p_observed_at timestamptz,
  p_telemetry_failure text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; entity text; state_count integer;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_observed_at IS NULL THEN
    RAISE EXCEPTION 'The full sync finish is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(7240173008);
  -- The customer fence comes before every other read, and the job row locks after the advisory
  -- lock. The state row locks second and the connection third, as the released finish takes them.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023';
  END IF;
  entity:=CASE job.type WHEN 'deviceFullSync' THEN 'device' WHEN 'userFullSync' THEN 'user' END;
  IF entity IS NULL THEN
    RAISE EXCEPTION 'The job type is not a full sync.' USING ERRCODE='22023';
  END IF;
  IF entity='device' THEN
    INSERT INTO cc.device_sync_state(customer_id) VALUES(p_customer) ON CONFLICT(customer_id) DO NOTHING;
  ELSE
    INSERT INTO cc.user_sync_state(customer_id) VALUES(p_customer) ON CONFLICT(customer_id) DO NOTHING;
  END IF;
  -- A changed generation refuses the write, as the released finish refused it.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=job.requested_by FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The generation check takes the access advisory lock and locks the connection row, so it runs
  -- after the two row locks above.
  PERFORM cc.google_current_generation(p_customer,job.generation);
  -- The state row locks after the principal and the connection, under the advisory lock of the
  -- generation helper, so no later write waits on a held row.
  IF entity='device' THEN
    PERFORM 1 FROM cc.device_sync_state s WHERE s.customer_id=p_customer FOR UPDATE;
    SELECT count(*) INTO state_count FROM cc.devices d
      WHERE d.customer_id=p_customer AND d.removed_at IS NULL;
    UPDATE cc.device_sync_state SET generation=job.generation,observed_at=p_observed_at,
      device_count=state_count,telemetry_failure=p_telemetry_failure,
      telemetry_failure_requested_by=CASE WHEN p_telemetry_failure IS NULL THEN NULL
        ELSE job.requested_by END,
      failure=NULL,failure_requested_by=NULL,checked_at=clock_timestamp()
    WHERE customer_id=p_customer;
  ELSE
    PERFORM 1 FROM cc.user_sync_state s WHERE s.customer_id=p_customer FOR UPDATE;
    SELECT count(*) INTO state_count FROM cc.users u
      WHERE u.customer_id=p_customer AND u.removed_at IS NULL;
    UPDATE cc.user_sync_state SET generation=job.generation,observed_at=p_observed_at,
      user_count=state_count,failure=NULL,failure_requested_by=NULL,
      checked_at=clock_timestamp()
    WHERE customer_id=p_customer;
  END IF;
  RETURN jsonb_build_object('observedAt',p_observed_at,'count',state_count);
END;
$$;

-- Eng-lead ruling 4 and the removal fence of 023. `aggregateDataset` reads the cached entity IDs of
-- one type in pages, up to the listing start, and subtracts the IDs that the listing holds. A row
-- whose observation is newer than the listing start stays. An older tombstone stays in the page, so
-- a later absence advances it and a presence that both absences predate cannot restore the entity
-- (review round 1, R3). The runtime role reads no table directly: one function answers one page.
CREATE FUNCTION cc.page_cached_entity_ids(p_customer text,p_type text,p_before timestamptz,
  p_after text,p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE ids jsonb;
BEGIN
  IF p_customer IS NULL OR p_type NOT IN ('device','user') OR p_before IS NULL OR
      p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'The cached entity request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The page holds a present row and a tombstone older than the listing start. The soft delete of
  -- the aggregate carries the newer presence fence: only a row observed before p_before removes,
  -- and it advances only a tombstone older than p_before.
  IF p_type='device' THEN
    SELECT COALESCE(jsonb_agg(id ORDER BY id),'[]'::jsonb) INTO ids FROM (
      SELECT d.device_id AS id FROM cc.devices d
      WHERE d.customer_id=p_customer AND d.last_entity_sync<p_before
        AND d.device_id>COALESCE(p_after,'')
      ORDER BY d.device_id LIMIT p_limit) found;
  ELSE
    SELECT COALESCE(jsonb_agg(id ORDER BY id),'[]'::jsonb) INTO ids FROM (
      SELECT u.user_id AS id FROM cc.users u
      WHERE u.customer_id=p_customer AND u.last_entity_sync<p_before
        AND u.user_id>COALESCE(p_after,'')
      ORDER BY u.user_id LIMIT p_limit) found;
  END IF;
  RETURN ids;
END;
$$;

-- Eng-lead ruling 8. The state answer keeps the base schema, and `status`, `failure`, `startedAt`,
-- and `checkedAt` follow the latest full sync job of the type and its execution. `observedAt`, the
-- entity count, and the telemetry failure stay in the cache state row.
CREATE OR REPLACE FUNCTION cc.device_sync_projection(p_customer text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  WITH job AS (
    SELECT j.job_id,j.created_at FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='deviceFullSync'
    ORDER BY j.created_at DESC LIMIT 1),
  latest AS (
    -- A start answers `running` before its execution row exists, as the released request did. The
    -- two-minute window is the running window of cc.create_full_sync_job.
    SELECT e.status,e.started_at,e.finished_at,e.failure,job.created_at,
      job.created_at>clock_timestamp()-interval '2 minutes' AS young
    FROM job LEFT JOIN cc.job_executions e ON e.job_id=job.job_id
    ORDER BY e.number DESC NULLS LAST LIMIT 1)
  -- Until the cleanup card drops the released columns, a customer with no full sync execution
  -- answers the released lease state, so the by-ID suites and the released fleet read keep their
  -- answer. A full sync job always answers from its latest execution (ruling 8).
  SELECT jsonb_build_object('customerId',c.customer_id,'generation',c.generation,
    'status',CASE
      WHEN latest.status IN ('queued','running','awaiting-devices') THEN 'running'
      WHEN latest.status IS NOT NULL AND latest.status<>'completed' THEN 'failed'
      WHEN latest.status='completed' AND s.observed_at IS NOT NULL THEN 'ready'
      WHEN latest.status='completed' THEN 'never'
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young THEN 'running'
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL THEN 'failed'
      WHEN s.sync_id IS NOT NULL AND s.sync_expires_at>clock_timestamp() THEN 'running'
      WHEN s.sync_id IS NOT NULL OR s.failure IS NOT NULL THEN 'failed'
      WHEN s.observed_at IS NOT NULL THEN 'ready'
      ELSE 'never' END,
    'observedAt',s.observed_at,'deviceCount',COALESCE(s.device_count,0),
    -- The base schema holds the device failure codes only. Any other recorded reason answers the
    -- released `request-failed`, so a reader always parses the answer.
    'failure',CASE WHEN latest.status IS NOT NULL AND
        latest.status NOT IN ('queued','running','awaiting-devices','completed') THEN
        CASE WHEN latest.failure IN ('credential-rejected','delegation-not-authorized','api-not-enabled',
          'policy-restricted','network-failure','scope-mismatch','permission-denied','quota',
          'provider-unavailable','invalid-response','wrong-customer','request-failed','key-unavailable',
          'interrupted','orchestration-unavailable') THEN latest.failure
          ELSE 'request-failed' END
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young IS NOT TRUE
        THEN 'request-failed'
      WHEN latest.status IS NULL AND (s.sync_id IS NOT NULL OR s.failure IS NOT NULL) THEN
        COALESCE(CASE WHEN s.sync_id IS NOT NULL THEN 'interrupted' END,s.failure) END,
    'telemetryFailure',s.telemetry_failure,
    'startedAt',COALESCE(latest.started_at,s.sync_started_at),
    'checkedAt',COALESCE(latest.finished_at,s.checked_at),
    'stale',COALESCE(s.observed_at IS NOT NULL AND
      (latest.status IN ('failed','needs-review','cancelled') OR
        (latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young IS NOT TRUE) OR
        (latest.status IS NULL AND (s.sync_id IS NOT NULL OR s.failure IS NOT NULL)) OR
        s.observed_at<clock_timestamp()-interval '24 hours'),false))
  FROM cc.google_connection c
  LEFT JOIN cc.device_sync_state s ON s.customer_id=c.customer_id
  LEFT JOIN latest ON true
  WHERE c.customer_id=p_customer;
$$;

CREATE OR REPLACE FUNCTION cc.user_sync_projection(p_customer text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  WITH job AS (
    SELECT j.job_id,j.created_at FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='userFullSync'
    ORDER BY j.created_at DESC LIMIT 1),
  latest AS (
    SELECT e.status,e.started_at,e.finished_at,e.failure,job.created_at,
      job.created_at>clock_timestamp()-interval '2 minutes' AS young
    FROM job LEFT JOIN cc.job_executions e ON e.job_id=job.job_id
    ORDER BY e.number DESC NULLS LAST LIMIT 1)
  SELECT jsonb_build_object('customerId',c.customer_id,'generation',c.generation,
    'status',CASE
      WHEN latest.status IN ('queued','running','awaiting-devices') THEN 'running'
      WHEN latest.status IS NOT NULL AND latest.status<>'completed' THEN 'failed'
      WHEN latest.status='completed' AND s.observed_at IS NOT NULL THEN 'ready'
      WHEN latest.status='completed' THEN 'never'
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young THEN 'running'
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL THEN 'failed'
      WHEN s.sync_id IS NOT NULL AND s.sync_expires_at>clock_timestamp() THEN 'running'
      WHEN s.sync_id IS NOT NULL OR s.failure IS NOT NULL THEN 'failed'
      WHEN s.observed_at IS NOT NULL THEN 'ready'
      ELSE 'never' END,
    'observedAt',s.observed_at,'userCount',COALESCE(s.user_count,0),
    'failure',CASE WHEN latest.status IS NOT NULL AND
        latest.status NOT IN ('queued','running','awaiting-devices','completed') THEN
        CASE WHEN latest.failure IN ('credential-rejected','delegation-not-authorized','api-not-enabled',
          'policy-restricted','network-failure','scope-mismatch','permission-denied','quota',
          'provider-unavailable','invalid-response','wrong-customer','request-failed','key-unavailable',
          'interrupted','orchestration-unavailable') THEN latest.failure
          ELSE 'request-failed' END
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young IS NOT TRUE
        THEN 'request-failed'
      WHEN latest.status IS NULL AND (s.sync_id IS NOT NULL OR s.failure IS NOT NULL) THEN
        COALESCE(CASE WHEN s.sync_id IS NOT NULL THEN 'interrupted' END,s.failure) END,
    'startedAt',COALESCE(latest.started_at,s.sync_started_at),
    'checkedAt',COALESCE(latest.finished_at,s.checked_at),
    'stale',COALESCE(s.observed_at IS NOT NULL AND
      (latest.status IN ('failed','needs-review','cancelled') OR
        (latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young IS NOT TRUE) OR
        (latest.status IS NULL AND (s.sync_id IS NOT NULL OR s.failure IS NOT NULL)) OR
        s.observed_at<clock_timestamp()-interval '24 hours'),false))
  FROM cc.google_connection c
  LEFT JOIN cc.user_sync_state s ON s.customer_id=c.customer_id
  LEFT JOIN latest ON true
  WHERE c.customer_id=p_customer;
$$;

-- The visibility of the failure. The released functions read the requester of the sync state row.
-- The job model names it on the full sync job. A person without the job visibility sees no failure
-- and no telemetry failure, and every other answer part stays public to the read gate.
CREATE OR REPLACE FUNCTION cc.visible_device_sync(p_actor uuid,p_version integer,p_customer text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE call jsonb; requester uuid; telemetry_requester uuid;
BEGIN
  call:=cc.device_sync_projection(p_customer);
  -- The job model names the requester on the newest full sync job. Until the cleanup card removes
  -- the released columns, a customer with no full sync job answers the released requester.
  SELECT j.requested_by INTO requester FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='deviceFullSync'
    ORDER BY j.created_at DESC LIMIT 1;
  IF requester IS NULL THEN
    SELECT CASE WHEN s.sync_id IS NULL THEN s.failure_requested_by
      WHEN s.sync_expires_at>clock_timestamp() THEN NULL ELSE s.sync_actor END
    INTO requester FROM cc.device_sync_state s WHERE s.customer_id=p_customer;
  END IF;
  SELECT s.telemetry_failure_requested_by INTO telemetry_requester FROM cc.device_sync_state s
    WHERE s.customer_id=p_customer;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,requester) THEN
    call:=jsonb_set(call,'{failure}','null'::jsonb);
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,telemetry_requester) THEN
    call:=jsonb_set(call,'{telemetryFailure}','null'::jsonb);
  END IF;
  RETURN call;
END;
$$;

CREATE OR REPLACE FUNCTION cc.visible_user_sync(p_actor uuid,p_version integer,p_customer text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE call jsonb; requester uuid;
BEGIN
  call:=cc.user_sync_projection(p_customer);
  SELECT j.requested_by INTO requester FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='userFullSync'
    ORDER BY j.created_at DESC LIMIT 1;
  IF requester IS NULL THEN
    SELECT CASE WHEN s.sync_id IS NULL THEN s.failure_requested_by
      WHEN s.sync_expires_at>clock_timestamp() THEN NULL ELSE s.sync_actor END
    INTO requester FROM cc.user_sync_state s WHERE s.customer_id=p_customer;
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,requester) THEN
    call:=jsonb_set(call,'{failure}','null'::jsonb);
  END IF;
  RETURN call;
END;
$$;

-- Review round 1, R1. A step without batches needs the ownership fence that 042 gives a batch. The
-- 040 start answers a null publication for a repeated start of a running step, so the frame did
-- not tell a live owner from its own retry. The columns record the attempt that started the step
-- and the attempt that failed and gave it back. They never change status, counts, or times, so the
-- 040 step trigger and its live-duplicate fence stay as slice 3 built them.
ALTER TABLE cc.job_execution_steps
  ADD COLUMN attempt integer CHECK(attempt IS NULL OR attempt>=0),
  ADD COLUMN released_attempt integer CHECK(released_attempt IS NULL OR released_attempt>=0),
  ADD COLUMN claim_token uuid,
  ADD CONSTRAINT job_execution_steps_owner CHECK(released_attempt IS NULL OR
    released_attempt=attempt);
COMMENT ON COLUMN cc.job_execution_steps.attempt IS
  'The attempt that started the unbatched step. A batched step holds none.';
COMMENT ON COLUMN cc.job_execution_steps.released_attempt IS
  'The attempt that failed after its start and gave the unbatched step back. A repeated call of this attempt or a higher retry clears it.';
COMMENT ON COLUMN cc.job_execution_steps.claim_token IS
  'The invocation token of the claim that started the unbatched step. Only this token releases the claim, so a duplicate that loses a busy answer frees nothing (review round 3, R1b).';

-- The owner claim of one step without batches. It returns `started` when this call starts the step
-- (the 040 start runs), `recovered` when a released step takes the same attempt or a higher retry,
-- `busy` while another call owns it, `done` for a terminal step row, and `ended` for a terminal
-- execution. The caller runs the handler only on `started` and `recovered`. The invocation token is
-- written with the claim, so only the call that took the step can give it back (review round 3,
-- R1b): a duplicate that loses a `busy` answer releases nothing.
CREATE FUNCTION cc.claim_job_execution_single(p_customer text,p_execution uuid,p_step text,
  p_attempt integer,p_token uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; step cc.job_execution_steps; job_key uuid;
  started jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_step IS NULL OR p_attempt IS NULL OR
      p_attempt<0 OR p_token IS NULL THEN
    RAISE EXCEPTION 'The job step claim is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT e.job_id INTO job_key FROM cc.job_executions e WHERE e.execution_id=p_execution;
  IF job_key IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  -- Lock order of 040: the job row, then the execution, then the step.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job_key AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.execution_id=p_execution FOR UPDATE;
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled')
    THEN
    RETURN jsonb_build_object('outcome','ended');
  END IF;
  SELECT * INTO step FROM cc.job_execution_steps st WHERE st.execution_id=p_execution AND
    st.step_name=p_step FOR UPDATE;
  IF step.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution step does not exist.' USING ERRCODE='22023';
  END IF;
  IF step.batch_count IS NOT NULL THEN
    RAISE EXCEPTION 'The execution step holds batches.' USING ERRCODE='22023';
  END IF;
  IF step.status IN ('succeeded','failed','cancelled','skipped') THEN
    RETURN jsonb_build_object('outcome','done');
  END IF;
  IF step.status='running' THEN
    -- A live owner holds the step against every attempt. Only a step that its owner gave back
    -- recovers, for that attempt or a higher retry of it after the pinned runtime cleared the
    -- attempt list. A lower attempt stays out.
    IF step.released_attempt IS NOT NULL AND p_attempt>=step.attempt THEN
      UPDATE cc.job_execution_steps st SET attempt=p_attempt,released_attempt=NULL,
        claim_token=p_token WHERE st.execution_id=p_execution AND st.step_name=p_step;
      RETURN jsonb_build_object('outcome','recovered');
    END IF;
    RETURN jsonb_build_object('outcome','busy');
  END IF;
  -- The 040 start makes the state change and its publication exactly as every other step takes it.
  started:=cc.start_job_execution_step(p_customer,p_execution,p_step,NULL);
  UPDATE cc.job_execution_steps st SET attempt=p_attempt,released_attempt=NULL,
    claim_token=p_token WHERE st.execution_id=p_execution AND st.step_name=p_step;
  RETURN started||jsonb_build_object('outcome','started');
END;
$$;

-- The failed owner of an unbatched step marks its attempt, so the repeated Kestra call of the same
-- attempt can take the step back. The release matches the invocation token of the claim, so a
-- duplicate that lost a `busy` answer (or failed before it took the step) frees no live owner
-- (review round 3, R1b). A live duplicate never carries the owner's token.
CREATE FUNCTION cc.release_job_execution_single(p_customer text,p_execution uuid,p_step text,
  p_attempt integer,p_token uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; step cc.job_execution_steps; job_key uuid;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_step IS NULL OR p_attempt IS NULL OR
      p_attempt<0 OR p_token IS NULL THEN
    RAISE EXCEPTION 'The job step release is invalid.' USING ERRCODE='22023';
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
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled')
    THEN
    RETURN jsonb_build_object('outcome','ended');
  END IF;
  SELECT * INTO step FROM cc.job_execution_steps st WHERE st.execution_id=p_execution AND
    st.step_name=p_step FOR UPDATE;
  IF step.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution step does not exist.' USING ERRCODE='22023';
  END IF;
  IF step.status='running' AND step.batch_count IS NULL AND step.attempt=p_attempt AND
      step.claim_token=p_token AND step.released_attempt IS NULL THEN
    UPDATE cc.job_execution_steps st SET released_attempt=p_attempt
      WHERE st.execution_id=p_execution AND st.step_name=p_step;
    RETURN jsonb_build_object('outcome','released');
  END IF;
  RETURN jsonb_build_object('outcome','stale');
END;
$$;

-- Review round 4, R11, and round 5, R12. The applied ledger of one aggregate step. The ledger row
-- and the entity write share one transaction, so a fault after the SQL commit keeps the fact that
-- this execution applied the slice. The row names counts only: the per-item evidence stays in the
-- job files, as the owner rule requires ("All data is passed via files", "I just dont want per row
-- job details in postgress"). One row per slice, never one per entity, and the row ends with its
-- execution step.
CREATE TABLE cc.job_execution_slices (
  execution_id uuid NOT NULL,
  step_name text NOT NULL,
  slice_key text NOT NULL CHECK(slice_key ~ '^(removal|battery):[0-9]+$'),
  outcome jsonb NOT NULL CHECK(jsonb_typeof(outcome)='object'),
  applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(execution_id,step_name,slice_key),
  FOREIGN KEY(execution_id,step_name) REFERENCES cc.job_execution_steps(execution_id,step_name)
    ON DELETE CASCADE
);
COMMENT ON TABLE cc.job_execution_slices IS
  'One applied slice of an unbatched aggregate step. The row and the entity write commit together, so recovery reads the confirmed outcome instead of the current entity rows (review round 4, R11).';
COMMENT ON COLUMN cc.job_execution_slices.outcome IS
  'Counts only: proposed and removed for a removal slice, written and changed for a battery slice. The per-item evidence stays in the job files (review round 5, R12).';

-- Review round 5, R11 and R12. The removal write and its ledger row in one transaction. The write
-- verifies at its own boundary that every intent ID is still removable. A newer observation answers
-- `stale` with the refused IDs and writes nothing, so the worker narrows its file-held intent and
-- retries. A committed replay answers counts only; the worker reads its intent file for the IDs.
CREATE FUNCTION cc.apply_full_sync_removals(p_customer text,p_execution uuid,p_step text,
  p_slice integer,p_type text,p_ids jsonb,p_observed_at timestamptz,p_proposed integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE existing jsonb; answer jsonb; blocked jsonb; written integer;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_step IS NULL OR p_slice IS NULL OR
      p_slice<0 OR p_type NOT IN ('device','user') OR
      jsonb_typeof(p_ids) IS DISTINCT FROM 'array' OR jsonb_array_length(p_ids)>1000 OR
      p_observed_at IS NULL OR p_proposed IS NULL OR p_proposed<jsonb_array_length(p_ids) OR
      p_proposed>1000000 THEN
    RAISE EXCEPTION 'The full sync removal slice is invalid.' USING ERRCODE='22023';
  END IF;
  -- The customer fence comes before the ledger read and the entity write.
  PERFORM 1 FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
    JOIN cc.job_execution_steps st ON st.execution_id=e.execution_id
    WHERE e.execution_id=p_execution AND j.customer_id=p_customer AND st.step_name=p_step;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The execution step does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT s.outcome INTO existing FROM cc.job_execution_slices s
    WHERE s.execution_id=p_execution AND s.step_name=p_step AND
      s.slice_key='removal:'||p_slice FOR UPDATE;
  IF FOUND THEN
    RETURN jsonb_build_object('applied',true,'now',false,
      'proposed',COALESCE((existing->>'proposed')::integer,0),
      'removed',COALESCE((existing->>'removed')::integer,0));
  END IF;
  -- The lock covers the boundary check and the delete, in device_id or user_id order as the soft
  -- delete takes it, so a concurrent presence waits and the check cannot pass on a stale row.
  IF p_type='device' THEN
    PERFORM 1 FROM cc.devices d WHERE d.customer_id=p_customer AND
        d.device_id IN (SELECT jsonb_array_elements_text(p_ids))
      ORDER BY d.device_id FOR UPDATE;
    SELECT COALESCE(jsonb_agg(id ORDER BY id),'[]'::jsonb) INTO blocked
      FROM jsonb_array_elements_text(p_ids) AS i(id)
      WHERE NOT EXISTS (SELECT 1 FROM cc.devices d
        WHERE d.customer_id=p_customer AND d.device_id=i.id
          AND d.last_entity_sync<=p_observed_at
          AND (d.removed_at IS NULL OR d.removed_at<p_observed_at));
  ELSE
    PERFORM 1 FROM cc.users u WHERE u.customer_id=p_customer AND
        u.user_id IN (SELECT jsonb_array_elements_text(p_ids))
      ORDER BY u.user_id FOR UPDATE;
    SELECT COALESCE(jsonb_agg(id ORDER BY id),'[]'::jsonb) INTO blocked
      FROM jsonb_array_elements_text(p_ids) AS i(id)
      WHERE NOT EXISTS (SELECT 1 FROM cc.users u
        WHERE u.customer_id=p_customer AND u.user_id=i.id
          AND u.last_entity_sync<=p_observed_at
          AND (u.removed_at IS NULL OR u.removed_at<p_observed_at));
  END IF;
  IF jsonb_array_length(blocked)>0 THEN
    RETURN jsonb_build_object('applied',false,'now',false,'stale',true,'refused',blocked);
  END IF;
  answer:=CASE p_type WHEN 'device' THEN cc.soft_delete_devices(p_customer,p_ids,p_observed_at)
    ELSE cc.soft_delete_users(p_customer,p_ids,p_observed_at) END;
  written:=jsonb_array_length(answer);
  IF written<>jsonb_array_length(p_ids) THEN
    RAISE EXCEPTION 'The full sync removal slice changed.' USING ERRCODE='40001';
  END IF;
  INSERT INTO cc.job_execution_slices(execution_id,step_name,slice_key,outcome)
    VALUES(p_execution,p_step,'removal:'||p_slice,
      jsonb_build_object('proposed',p_proposed,'removed',written));
  RETURN jsonb_build_object('applied',true,'now',true,
    'proposed',p_proposed,'removed',written);
END;
$$;

-- Review round 5, R11 and R12, and round 6, R11. The battery write and its ledger row in one
-- transaction. The write verifies the caller's before-records at its own boundary, so its changed
-- fields are the fields this execution actually wrote, never a later or earlier observation. A
-- moved row answers `stale` and writes nothing; the worker re-reads the before-records and retries.
-- A committed replay answers counts only (review round 5, R12). Only a row that the boundary check
-- held enters the write: a row absent at the boundary is not locked by `FOR UPDATE`, so a
-- concurrent insert could reach the updater after the check. The write payload keeps the rows that
-- have a before-record, so every row the updater changes belongs to the checked boundary (round 6,
-- R11).
CREATE FUNCTION cc.apply_full_sync_batteries(p_customer text,p_execution uuid,p_step text,
  p_slice integer,p_batteries jsonb,p_before jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE existing jsonb; writable jsonb; written integer; changed integer; mismatched integer;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_step IS NULL OR p_slice IS NULL OR
      p_slice<0 OR jsonb_typeof(p_batteries) IS DISTINCT FROM 'array' OR
      jsonb_array_length(p_batteries)>1000 OR jsonb_typeof(p_before) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'The full sync battery slice is invalid.' USING ERRCODE='22023';
  END IF;
  -- Every written device names exactly one before-record, each before-record is an object, and no
  -- device repeats. A before-record set that names another device would skip the boundary check of
  -- a written row, so the sets must match exactly (review round 5, R11).
  IF (SELECT count(*) FROM jsonb_array_elements(p_before) b
        WHERE jsonb_typeof(b) IS DISTINCT FROM 'object' OR b->>'deviceId' IS NULL)>0 OR
      (SELECT count(*) FROM jsonb_to_recordset(p_batteries)
        AS x("deviceId" text,battery jsonb,reports jsonb))<>
      (SELECT count(DISTINCT x."deviceId") FROM jsonb_to_recordset(p_batteries)
        AS x("deviceId" text,battery jsonb,reports jsonb)) OR
      (SELECT count(DISTINCT x."deviceId") FROM jsonb_to_recordset(p_batteries)
        AS x("deviceId" text,battery jsonb,reports jsonb))<>
      (SELECT count(DISTINCT b."deviceId") FROM jsonb_to_recordset(p_before)
        AS b("deviceId" text,battery jsonb)) OR
      (SELECT count(*) FROM jsonb_to_recordset(p_batteries)
        AS x("deviceId" text,battery jsonb,reports jsonb)
        WHERE NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(p_before)
          AS b("deviceId" text,battery jsonb) WHERE b."deviceId"=x."deviceId"))>0 THEN
    RAISE EXCEPTION 'The full sync battery slice is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
    JOIN cc.job_execution_steps st ON st.execution_id=e.execution_id
    WHERE e.execution_id=p_execution AND j.customer_id=p_customer AND st.step_name=p_step;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The execution step does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT s.outcome INTO existing FROM cc.job_execution_slices s
    WHERE s.execution_id=p_execution AND s.step_name=p_step AND
      s.slice_key='battery:'||p_slice FOR UPDATE;
  IF FOUND THEN
    RETURN jsonb_build_object('applied',true,'now',false,
      'written',COALESCE((existing->>'written')::integer,0),
      'changed',COALESCE((existing->>'changed')::integer,0));
  END IF;
  -- The upsert's own lock order, so the boundary check and the update cannot deadlock another
  -- writer and no row moves between them.
  PERFORM 1 FROM cc.devices d WHERE d.customer_id=p_customer AND d.device_id IN (
      SELECT DISTINCT ON (x."deviceId") x."deviceId" FROM jsonb_to_recordset(p_batteries)
        AS x("deviceId" text,battery jsonb,reports jsonb))
    ORDER BY d.device_id FOR UPDATE;
  -- The boundary check: a missing row matches a null before-record, and a present row matches the
  -- before-record that names its battery fields.
  SELECT count(*) INTO mismatched
  FROM jsonb_to_recordset(p_batteries) AS x("deviceId" text,battery jsonb,reports jsonb)
  JOIN jsonb_to_recordset(p_before) AS b("deviceId" text,battery jsonb)
    ON b."deviceId"=x."deviceId"
  LEFT JOIN cc.devices d ON d.customer_id=p_customer AND d.device_id=x."deviceId"
  WHERE (d.device_id IS NULL)<>(b.battery IS NULL)
    OR (d.device_id IS NOT NULL AND (
      d.battery_status IS DISTINCT FROM b.battery->>'status'
      OR (d.battery_status='reported' AND (
        d.battery_health IS DISTINCT FROM b.battery->>'health'
        OR d.battery_capacity_percent IS DISTINCT FROM (b.battery->>'capacityPercent')::integer
        OR d.battery_reported_at IS DISTINCT FROM (b.battery->>'reportedAt')::timestamptz))));
  IF mismatched>0 THEN
    RETURN jsonb_build_object('applied',false,'now',false,'stale',true);
  END IF;
  -- Round 6, R11: every row whose before-record is absent from the boundary stays out of the write.
  -- Such a row is not locked by the statement above, so a concurrent insert could otherwise make
  -- the updater change a row that the boundary check never held. The worker composes no battery
  -- result for it, and the excluded row keeps the value its own writer stored.
  SELECT COALESCE(jsonb_agg(jsonb_build_object('deviceId',x."deviceId",'battery',x.battery,
      'reports',x.reports) ORDER BY x."deviceId"),'[]'::jsonb) INTO writable
  FROM jsonb_to_recordset(p_batteries) AS x("deviceId" text,battery jsonb,reports jsonb)
  JOIN jsonb_to_recordset(p_before) AS b("deviceId" text,battery jsonb)
    ON b."deviceId"=x."deviceId"
  WHERE b.battery IS NOT NULL;
  SELECT count(*) INTO changed
  FROM jsonb_to_recordset(p_batteries) AS x("deviceId" text,battery jsonb,reports jsonb)
  JOIN jsonb_to_recordset(p_before) AS b("deviceId" text,battery jsonb)
    ON b."deviceId"=x."deviceId"
  WHERE b.battery IS NOT NULL AND (
    x.battery->>'status' IS DISTINCT FROM b.battery->>'status'
    OR (x.battery->>'status'='reported' AND (
      x.battery->>'health' IS DISTINCT FROM b.battery->>'health'
      OR (x.battery->>'capacityPercent')::integer IS DISTINCT FROM
        (b.battery->>'capacityPercent')::integer
      OR (x.battery->>'reportedAt')::timestamptz IS DISTINCT FROM
        (b.battery->>'reportedAt')::timestamptz)));
  written:=cc.upsert_device_batteries(p_customer,writable);
  INSERT INTO cc.job_execution_slices(execution_id,step_name,slice_key,outcome)
    VALUES(p_execution,p_step,'battery:'||p_slice,
      jsonb_build_object('written',written,'changed',changed));
  RETURN jsonb_build_object('applied',true,'now',true,'written',written,'changed',changed);
END;
$$;

-- Review round 5, R11. The stored battery fields of the named devices, rendered as the page names
-- them, with no telemetry-failure substitution and no removed-row filter. The boundary check of
-- `cc.apply_full_sync_batteries` compares this value with the current row.
CREATE FUNCTION cc.read_device_batteries(p_customer text,p_ids jsonb) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('deviceId',d.device_id,
    'battery',CASE WHEN d.battery_status='reported' THEN jsonb_build_object('status','reported',
      'health',d.battery_health,'capacityPercent',d.battery_capacity_percent,
      'reportedAt',d.battery_reported_at)
      ELSE jsonb_build_object('status',d.battery_status) END) ORDER BY d.device_id),'[]'::jsonb)
  FROM cc.devices d
  WHERE d.customer_id=p_customer AND d.device_id IN (SELECT jsonb_array_elements_text(p_ids));
$$;

-- The applied ledger of one step, keyed by `removal:<slice>` and `battery:<slice>`. The errors
-- branch composes an interrupted step from it without a write and without a current-row test.
CREATE FUNCTION cc.read_job_execution_slices(p_customer text,p_execution uuid,p_step text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE slices jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_step IS NULL THEN
    RAISE EXCEPTION 'The execution slice request is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
    WHERE e.execution_id=p_execution AND j.customer_id=p_customer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT COALESCE(jsonb_object_agg(s.slice_key,s.outcome),'{}'::jsonb) INTO slices
    FROM cc.job_execution_slices s
    WHERE s.execution_id=p_execution AND s.step_name=p_step;
  RETURN slices;
END;
$$;

REVOKE ALL ON FUNCTION cc.create_full_sync_job(uuid,integer,text,uuid,text,text,uuid,integer),
  cc.begin_job_execution(text,uuid,text,text,text[]),
  cc.claim_job_execution_single(text,uuid,text,integer,uuid),
  cc.release_job_execution_single(text,uuid,text,integer,uuid),
  cc.record_full_sync(text,uuid,timestamptz,text),
  cc.page_cached_entity_ids(text,text,timestamptz,text,integer),
  cc.apply_full_sync_removals(text,uuid,text,integer,text,jsonb,timestamptz,integer),
  cc.apply_full_sync_batteries(text,uuid,text,integer,jsonb,jsonb),
  cc.read_device_batteries(text,jsonb),
  cc.read_job_execution_slices(text,uuid,text),
  cc.device_sync_projection(text),cc.user_sync_projection(text),
  cc.visible_device_sync(uuid,integer,text),cc.visible_user_sync(uuid,integer,text) FROM PUBLIC;