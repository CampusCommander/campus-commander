-- Slice 11b follow-up: a seeded full-sync job is a schedule definition, not a started run. The
-- seed creates no execution and publishes no job-changed event. The sync projections ignore a
-- seeded job without an execution, the failure visibility reads the requester of the latest run,
-- and a one-off start is admitted beside the seeded job.

CREATE OR REPLACE FUNCTION cc.device_sync_projection(p_customer text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  WITH jobs AS (
    SELECT j.job_id,j.created_at,
      EXISTS(SELECT 1 FROM cc.job_schedules s WHERE s.job_id=j.job_id AND s.system) AS seeded
    FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='deviceFullSync'),
  run AS (
    SELECT j.job_id,j.created_at,e.status,e.started_at,e.finished_at,e.failure
    FROM jobs j
    JOIN LATERAL (SELECT * FROM cc.job_executions e WHERE e.job_id=j.job_id
      ORDER BY e.number DESC LIMIT 1) e ON true
    ORDER BY j.created_at DESC,j.job_id DESC LIMIT 1),
  start AS (
    -- A start answers `running` before its execution row exists, as the released request did. The
    -- two-minute window is the running window of cc.create_full_sync_job. A seeded schedule job is
    -- a definition, not a started run, so it never enters that window.
    SELECT j.job_id,j.created_at FROM jobs j
    WHERE NOT j.seeded AND NOT EXISTS(
      SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
    ORDER BY j.created_at DESC,j.job_id DESC LIMIT 1),
  latest AS (
    SELECT c.status,c.started_at,c.finished_at,c.failure,c.created_at,
      c.created_at>clock_timestamp()-interval '2 minutes' AS young
    FROM (SELECT job_id,created_at,status,started_at,finished_at,failure FROM run
      UNION ALL
      SELECT job_id,created_at,NULL::text,NULL::timestamptz,NULL::timestamptz,NULL::text
        FROM start) c
    ORDER BY c.created_at DESC,c.job_id DESC LIMIT 1)
  -- A customer without a full sync job answers from the cache row only (ruling 3 of card 7z2).
  SELECT jsonb_build_object('customerId',c.customer_id,'generation',c.generation,
    'status',CASE
      WHEN latest.status IN ('queued','running','awaiting-devices') THEN 'running'
      WHEN latest.status IS NOT NULL AND latest.status<>'completed' THEN 'failed'
      WHEN latest.status='completed' AND s.observed_at IS NOT NULL THEN 'ready'
      WHEN latest.status='completed' THEN 'never'
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young THEN 'running'
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL THEN 'failed'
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
        THEN 'request-failed' END,
    'telemetryFailure',s.telemetry_failure,
    'startedAt',latest.started_at,
    'checkedAt',latest.finished_at,
    'stale',COALESCE(s.observed_at IS NOT NULL AND
      (latest.status IN ('failed','needs-review','cancelled') OR
        (latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young IS NOT TRUE) OR
        s.observed_at<clock_timestamp()-interval '24 hours'),false))
  FROM cc.google_connection c
  LEFT JOIN cc.device_sync_state s ON s.customer_id=c.customer_id
  LEFT JOIN latest ON true
  WHERE c.customer_id=p_customer;
$$;

CREATE OR REPLACE FUNCTION cc.user_sync_projection(p_customer text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  WITH jobs AS (
    SELECT j.job_id,j.created_at,
      EXISTS(SELECT 1 FROM cc.job_schedules s WHERE s.job_id=j.job_id AND s.system) AS seeded
    FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='userFullSync'),
  run AS (
    SELECT j.job_id,j.created_at,e.status,e.started_at,e.finished_at,e.failure
    FROM jobs j
    JOIN LATERAL (SELECT * FROM cc.job_executions e WHERE e.job_id=j.job_id
      ORDER BY e.number DESC LIMIT 1) e ON true
    ORDER BY j.created_at DESC,j.job_id DESC LIMIT 1),
  start AS (
    -- A start answers `running` before its execution row exists, as the released request did. The
    -- two-minute window is the running window of cc.create_full_sync_job. A seeded schedule job is
    -- a definition, not a started run, so it never enters that window.
    SELECT j.job_id,j.created_at FROM jobs j
    WHERE NOT j.seeded AND NOT EXISTS(
      SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
    ORDER BY j.created_at DESC,j.job_id DESC LIMIT 1),
  latest AS (
    SELECT c.status,c.started_at,c.finished_at,c.failure,c.created_at,
      c.created_at>clock_timestamp()-interval '2 minutes' AS young
    FROM (SELECT job_id,created_at,status,started_at,finished_at,failure FROM run
      UNION ALL
      SELECT job_id,created_at,NULL::text,NULL::timestamptz,NULL::timestamptz,NULL::text
        FROM start) c
    ORDER BY c.created_at DESC,c.job_id DESC LIMIT 1)
  SELECT jsonb_build_object('customerId',c.customer_id,'generation',c.generation,
    'status',CASE
      WHEN latest.status IN ('queued','running','awaiting-devices') THEN 'running'
      WHEN latest.status IS NOT NULL AND latest.status<>'completed' THEN 'failed'
      WHEN latest.status='completed' AND s.observed_at IS NOT NULL THEN 'ready'
      WHEN latest.status='completed' THEN 'never'
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young THEN 'running'
      WHEN latest.status IS NULL AND latest.created_at IS NOT NULL THEN 'failed'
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
        THEN 'request-failed' END,
    'startedAt',latest.started_at,
    'checkedAt',latest.finished_at,
    'stale',COALESCE(s.observed_at IS NOT NULL AND
      (latest.status IN ('failed','needs-review','cancelled') OR
        (latest.status IS NULL AND latest.created_at IS NOT NULL AND latest.young IS NOT TRUE) OR
        s.observed_at<clock_timestamp()-interval '24 hours'),false))
  FROM cc.google_connection c
  LEFT JOIN cc.user_sync_state s ON s.customer_id=c.customer_id
  LEFT JOIN latest ON true
  WHERE c.customer_id=p_customer;
$$;

CREATE OR REPLACE FUNCTION cc.visible_device_sync(p_actor uuid,p_version integer,p_customer text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE call jsonb; requester uuid; telemetry_requester uuid;
BEGIN
  call:=cc.device_sync_projection(p_customer);
  -- The newest full sync job with an execution, or the newest non-seeded job without one, names
  -- the requester of the failure. A seeded schedule job never names it.
  SELECT c.requested_by INTO requester FROM (
    SELECT j.job_id,j.created_at,j.requested_by FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='deviceFullSync' AND
      EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
    UNION ALL
    SELECT j.job_id,j.created_at,j.requested_by FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='deviceFullSync' AND
      NOT EXISTS(SELECT 1 FROM cc.job_schedules s WHERE s.job_id=j.job_id AND s.system) AND
      NOT EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
  ) c ORDER BY c.created_at DESC,c.job_id DESC LIMIT 1;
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
  -- The newest full sync job with an execution, or the newest non-seeded job without one, names
  -- the requester of the failure. A seeded schedule job never names it.
  SELECT c.requested_by INTO requester FROM (
    SELECT j.job_id,j.created_at,j.requested_by FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='userFullSync' AND
      EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
    UNION ALL
    SELECT j.job_id,j.created_at,j.requested_by FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='userFullSync' AND
      NOT EXISTS(SELECT 1 FROM cc.job_schedules s WHERE s.job_id=j.job_id AND s.system) AND
      NOT EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id)
  ) c ORDER BY c.created_at DESC,c.job_id DESC LIMIT 1;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,requester) THEN
    call:=jsonb_set(call,'{failure}','null'::jsonb);
  END IF;
  RETURN call;
END;
$$;

CREATE OR REPLACE FUNCTION cc.create_full_sync_job(p_actor uuid,p_version integer,p_customer text,p_job uuid,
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
  -- One full sync of the entity type at a time. A seeded schedule job with no execution is a
  -- definition, not a running sync, so it blocks neither this start nor the first run. The
  -- refusal detail is the one the routes answer with 409 (design 7.2, behavior to keep).
  IF EXISTS(SELECT 1 FROM cc.jobs j WHERE j.customer_id=p_customer AND j.type=p_type AND
      (EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id AND
        e.status NOT IN ('completed','completed-with-errors','failed','needs-review','cancelled'))
      OR (NOT EXISTS(SELECT 1 FROM cc.job_executions e WHERE e.job_id=j.job_id) AND
        NOT EXISTS(SELECT 1 FROM cc.job_schedules s WHERE s.job_id=j.job_id AND s.system) AND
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

CREATE OR REPLACE FUNCTION cc.ensure_system_schedules(p_installer_concurrency integer)
  RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; reserved_id uuid; settings jsonb; zone text;
  install_date date; entry record; job_type cc.job_type_kinds; existing_schedule uuid;
  v_job uuid; v_schedule uuid; v_correlation uuid; v_number bigint; v_display text;
  created jsonb:='[]'::jsonb;
BEGIN
  IF p_installer_concurrency IS NOT NULL AND p_installer_concurrency NOT BETWEEN 1 AND 64 THEN
    RAISE EXCEPTION 'The system schedule request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The connection fence comes before every other read. An install without a connected
  -- customer has no customer ID, and no seed job can exist yet.
  SELECT * INTO connection FROM cc.google_connection c LIMIT 1;
  IF connection.customer_id IS NULL THEN
    RETURN jsonb_build_object('ready',false,'created','[]'::jsonb);
  END IF;
  -- Concurrent starts serialize on the customer key, so the existence check below cannot pass
  -- twice and create a second job, schedule, or flow.
  PERFORM pg_advisory_xact_lock(724017,hashtext(connection.customer_id||':system-schedules'));
  -- The reserved principal exists only once a customer connection does, so a fresh install keeps
  -- `cc.application_principals` empty for administrator enrollment.
  INSERT INTO cc.application_principals(id,issuer,subject,display_name,enabled,permission_version,
    permissions)
    VALUES('6b1e7c10-3f5a-4a2e-9d8c-1a2b3c4d5e6f','campus-commander','reserved-campus-commander',
      'Campus Commander',false,1,ARRAY[]::text[])
    ON CONFLICT DO NOTHING;
  SELECT p.id INTO reserved_id FROM cc.application_principals p
    WHERE p.issuer='campus-commander' AND p.subject='reserved-campus-commander';
  IF reserved_id IS NULL THEN
    RAISE EXCEPTION 'The reserved principal is missing.' USING ERRCODE='22023';
  END IF;
  settings:=cc.job_settings(connection.customer_id,p_installer_concurrency);
  SELECT t.time_zone INTO zone FROM cc.customer_time_zone_revisions t
    WHERE t.customer_id=connection.customer_id ORDER BY t.revision DESC LIMIT 1;
  zone:=COALESCE(zone,'America/New_York');
  install_date:=(clock_timestamp() AT TIME ZONE zone)::date;
  FOR entry IN SELECT * FROM (VALUES ('deviceFullSync','02:00'::time),
      ('userFullSync','03:00'::time)) AS seed(type,run_time) LOOP
    SELECT s.schedule_id INTO existing_schedule FROM cc.job_schedules s
      JOIN cc.jobs j ON j.job_id=s.job_id
      WHERE j.customer_id=connection.customer_id AND j.type=entry.type AND s.system LIMIT 1;
    IF existing_schedule IS NOT NULL THEN CONTINUE; END IF;
    SELECT * INTO job_type FROM cc.job_type_kinds t WHERE t.type=entry.type;
    IF job_type.type IS NULL THEN
      RAISE EXCEPTION 'The job type is unavailable.' USING ERRCODE='22023';
    END IF;
    v_job:=gen_random_uuid();
    v_schedule:=gen_random_uuid();
    v_correlation:=gen_random_uuid();
    v_number:=nextval(job_type.number_sequence);
    v_display:=cc.job_display_id(job_type.display_prefix,v_number);
    INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,
      requested_by,generation,correlation_id,batch_size,type,workflow,config_path)
      VALUES(v_job,v_display,connection.customer_id,job_type.kind,'all-devices',
        job_type.entity_type,'accepted',reserved_id,connection.generation,v_correlation,
        (settings->>'jobBatchSize')::integer,entry.type,'job_execution',
        v_job::text||'/jobConfig.json');
    INSERT INTO cc.job_schedules(schedule_id,job_id,frequency,run_time,timezone,start_date,
      enabled,kestra_flow_id,created_by,system)
      VALUES(v_schedule,v_job,'daily',entry.run_time,zone,install_date,true,
        'schedule-'||v_schedule::text,reserved_id,true);
    created:=created||jsonb_build_array(jsonb_build_object(
      'type',entry.type,'customerId',connection.customer_id,'jobId',v_job,
      'displayId',v_display,'requestedBy',reserved_id,'correlationId',v_correlation,
      'batchSize',(settings->>'jobBatchSize')::integer,
      'batchConcurrency',(settings->>'batchConcurrency')::integer,
      'createdOn',to_char(clock_timestamp() AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'schedule',cc.job_schedule_answer(v_schedule)));
  END LOOP;
  RETURN jsonb_build_object('ready',true,'created',created);
END;
$$;

-- The replaced functions keep their existing ACLs. No new function or grant is added.
