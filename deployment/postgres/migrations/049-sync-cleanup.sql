-- Job execution slice 7z2: the old sync tables, functions, and columns leave (design 4.5, 4.6,
-- 6.5, 6.7, 7.2, and 14 row 7). The replaced functions answer from the full sync job model, and
-- the runtime role keeps EXECUTE only on the entry points that the API or the worker calls.
--
-- Scope item 1 order: the projections and the visible reads, cc.record_full_sync, then
-- cc.publish_org_units, cc.request_job_cancel, and cc.purge_jobs. Then the drops of rulings 1
-- and 2 run the functions before the tables and the columns, with exact signatures and no CASCADE.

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

-- The visibility of the failure. The released functions read the requester of the sync state row.
-- The job model names it on the full sync job. A person without the job visibility sees no failure
-- and no telemetry failure, and every other answer part stays public to the read gate.
CREATE OR REPLACE FUNCTION cc.visible_device_sync(p_actor uuid,p_version integer,p_customer text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE call jsonb; requester uuid; telemetry_requester uuid;
BEGIN
  call:=cc.device_sync_projection(p_customer);
  -- The newest full sync job names the requester of the failure.
  SELECT j.requested_by INTO requester FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.type='deviceFullSync'
    ORDER BY j.created_at DESC LIMIT 1;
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
  IF NOT cc.job_visible(p_actor,p_version,p_customer,requester) THEN
    call:=jsonb_set(call,'{failure}','null'::jsonb);
  END IF;
  RETURN call;
END;
$$;

-- Eng-lead ruling 8. The cache state row keeps `generation`, `observed_at`, the entity count, and
-- the telemetry columns. `updateEntityCacheAggregate` writes it after the last batch, once the
-- removals are applied. The advisory access lock comes first, as every finish takes it
-- (023:734-738), so a concurrent finish and a concurrent access write never deadlock.
CREATE OR REPLACE FUNCTION cc.record_full_sync(p_customer text,p_job uuid,p_observed_at timestamptz,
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
        ELSE job.requested_by END
    WHERE customer_id=p_customer;
  ELSE
    PERFORM 1 FROM cc.user_sync_state s WHERE s.customer_id=p_customer FOR UPDATE;
    SELECT count(*) INTO state_count FROM cc.users u
      WHERE u.customer_id=p_customer AND u.removed_at IS NULL;
    UPDATE cc.user_sync_state SET generation=job.generation,observed_at=p_observed_at,
      user_count=state_count
    WHERE customer_id=p_customer;
  END IF;
  RETURN jsonb_build_object('observedAt',p_observed_at,'count',state_count);
END;
$$;

CREATE OR REPLACE FUNCTION cc.publish_org_units(p_customer text,p_generation integer,p_units jsonb,p_requester uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; total integer; reachable integer;
  changed boolean; next_revision integer; now_at timestamptz;
BEGIN
  IF p_requester IS NULL THEN
    RAISE EXCEPTION 'The requester is required.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock first, then the principal row, then the connection row
  -- (016-device-inventory.sql:202-225).
  PERFORM pg_advisory_xact_lock(7240173008);
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_requester FOR KEY SHARE;
  -- An old or disconnected connection refuses before any write (7.4 step 1).
  connection:=cc.google_current_generation(p_customer,p_generation);
  -- One complete tree in the shape of libs/application-contracts/src/lib/device-org-unit-tree.ts:9-15.
  IF p_units IS NULL OR jsonb_typeof(p_units)<>'array' THEN
    RAISE EXCEPTION 'The OrgUnit tree is invalid.' USING ERRCODE='22023';
  END IF;
  total:=jsonb_array_length(p_units);
  IF total<1 OR total>10000 THEN
    RAISE EXCEPTION 'The OrgUnit tree is invalid.' USING ERRCODE='22023';
  END IF;
  IF EXISTS(
    SELECT 1 FROM jsonb_array_elements(p_units) e
    WHERE CASE WHEN jsonb_typeof(e.value)<>'object' THEN true ELSE
      (e.value-ARRAY['orgUnitId','name','orgUnitPath','parentOrgUnitId'])<>'{}'::jsonb OR
      -- A missing property must reach 22023, so every test below answers true when the key is absent.
      jsonb_typeof(e.value->'orgUnitId') IS DISTINCT FROM 'string' OR
        COALESCE(e.value->>'orgUnitId' !~ '^[A-Za-z0-9:_-]{1,128}$',true) OR
      jsonb_typeof(e.value->'name') IS DISTINCT FROM 'string' OR
        COALESCE(char_length(e.value->>'name') NOT BETWEEN 1 AND 256,true) OR
      jsonb_typeof(e.value->'orgUnitPath') IS DISTINCT FROM 'string' OR
        COALESCE(left(e.value->>'orgUnitPath',1)<>'/',true) OR
        COALESCE(char_length(e.value->>'orgUnitPath')>4096,true) OR
      (jsonb_typeof(e.value->'parentOrgUnitId') IS DISTINCT FROM 'string' AND
        jsonb_typeof(e.value->'parentOrgUnitId') IS DISTINCT FROM 'null') OR
      (jsonb_typeof(e.value->'parentOrgUnitId')='string' AND
        COALESCE(e.value->>'parentOrgUnitId' !~ '^[A-Za-z0-9:_-]{1,128}$',true))
    END
  ) THEN
    RAISE EXCEPTION 'The OrgUnit tree is invalid.' USING ERRCODE='22023';
  END IF;
  -- One entry has no parent, every ID and path is unique, and every parent is present.
  IF (SELECT count(DISTINCT e.value->>'orgUnitId') FROM jsonb_array_elements(p_units) e)<>total OR
    (SELECT count(DISTINCT e.value->>'orgUnitPath') FROM jsonb_array_elements(p_units) e)<>total OR
    (SELECT count(*) FROM jsonb_array_elements(p_units) e
      WHERE jsonb_typeof(e.value->'parentOrgUnitId')='null')<>1 THEN
    RAISE EXCEPTION 'The OrgUnit tree is invalid.' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_units) e
    WHERE jsonb_typeof(e.value->'parentOrgUnitId')='string' AND (e.value->>'parentOrgUnitId') NOT IN (
      SELECT x.value->>'orgUnitId' FROM jsonb_array_elements(p_units) x)) THEN
    RAISE EXCEPTION 'The OrgUnit tree is invalid.' USING ERRCODE='22023';
  END IF;
  -- The root reaches every entry, so a cycle is refused.
  WITH RECURSIVE tree AS (
    SELECT e.value->>'orgUnitId' AS id FROM jsonb_array_elements(p_units) e
      WHERE jsonb_typeof(e.value->'parentOrgUnitId')='null'
    UNION
    SELECT child.value->>'orgUnitId' FROM jsonb_array_elements(p_units) child
      JOIN tree t ON child.value->>'parentOrgUnitId'=t.id
  )
  SELECT count(*) INTO reachable FROM tree;
  IF reachable<>total THEN
    RAISE EXCEPTION 'The OrgUnit tree is invalid.' USING ERRCODE='22023';
  END IF;

  -- A changed ID set, a changed path, or a changed parent increments the hierarchy revision. A name
  -- change alone changes nothing.
  SELECT EXISTS(SELECT 1 FROM jsonb_array_elements(p_units) e
    LEFT JOIN cc.org_units u ON u.customer_id=p_customer AND u.org_unit_id=e.value->>'orgUnitId'
    WHERE u.org_unit_id IS NULL OR u.org_unit_path IS DISTINCT FROM (e.value->>'orgUnitPath') OR
      u.parent_org_unit_id IS DISTINCT FROM (e.value->>'parentOrgUnitId')) OR
    EXISTS(SELECT 1 FROM cc.org_units u WHERE u.customer_id=p_customer AND NOT EXISTS(
      SELECT 1 FROM jsonb_array_elements(p_units) e WHERE e.value->>'orgUnitId'=u.org_unit_id))
  INTO changed;
  -- The path rule defers to the commit of this call, so a swap of two paths succeeds.
  SET CONSTRAINTS cc.org_units_path_key DEFERRED;
  now_at:=clock_timestamp();
  INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name,observed_at)
  SELECT p_customer,e.value->>'orgUnitId',e.value->>'orgUnitPath',e.value->>'parentOrgUnitId',
    e.value->>'name',now_at
  FROM jsonb_array_elements(p_units) e
  ON CONFLICT (customer_id,org_unit_id) DO UPDATE SET
    org_unit_path=EXCLUDED.org_unit_path,parent_org_unit_id=EXCLUDED.parent_org_unit_id,
    name=EXCLUDED.name,observed_at=EXCLUDED.observed_at;
  DELETE FROM cc.org_units u WHERE u.customer_id=p_customer AND NOT EXISTS(
    SELECT 1 FROM jsonb_array_elements(p_units) e WHERE e.value->>'orgUnitId'=u.org_unit_id);
  -- A missing entry keeps its last path. An entry whose unit exists takes the current path.
  UPDATE cc.org_unit_collection_entries e SET last_known_path=u.org_unit_path
  FROM cc.org_unit_collections c,cc.org_units u
  WHERE c.collection_id=e.collection_id AND c.customer_id=p_customer AND
    u.customer_id=c.customer_id AND u.org_unit_id=e.org_unit_id;
  INSERT INTO cc.org_unit_hierarchy(customer_id,revision,unit_count)
    VALUES(p_customer,0,total) ON CONFLICT (customer_id) DO NOTHING;
  SELECT h.revision INTO next_revision FROM cc.org_unit_hierarchy h WHERE h.customer_id=p_customer FOR UPDATE;
  IF changed THEN next_revision:=next_revision+1; END IF;
  UPDATE cc.org_unit_hierarchy SET revision=next_revision,refreshed_at=now_at,unit_count=total,
    failure=NULL,failed_at=NULL WHERE customer_id=p_customer;
  IF changed THEN
    PERFORM cc.recompute_access_scope(ARRAY(SELECT DISTINCT a.principal_id FROM cc.access_assignments a
      JOIN cc.access_roles r ON r.role_id=a.role_id WHERE r.builtin IS NULL));
  END IF;
  RETURN cc.org_unit_hierarchy_answer(p_customer);
END;
$$;

CREATE OR REPLACE FUNCTION cc.request_job_cancel(p_actor uuid,p_version integer,p_customer text,p_display_id text,
  p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; now_at timestamptz; request_at timestamptz;
  stop_now boolean:=false; claimed_at timestamptz; schema_detail cc.user_schema_change_jobs;
BEGIN
  -- S2: a null identifier never matches a header.
  IF p_actor IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR p_correlation IS NULL THEN
    RAISE EXCEPTION 'The cancel request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Lock order (section 2 table): the admission lock first, as admission and hold cleanup take it.
  PERFORM pg_advisory_xact_lock(hashtext('cc.job-admission:'||p_customer)::bigint);
  -- The kind and the scope never change after creation, so this unlocked read only chooses the lock order.
  -- Every decision below reads the row under its lock.
  SELECT * INTO job FROM cc.jobs j WHERE j.customer_id=p_customer AND j.display_id=p_display_id;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  -- A device write job cancels through `cc.request_job_batch_cancel` (design section 11). The one
  -- import job of Execute also cancels through the batch rules (IMP-2 addendum section 8). A
  -- refresh job has no cancel path, because a sync execution replaces its lease. This call refuses
  -- each kind at the first unlocked read, before any lock, and changes no row.
  IF job.kind IN ('device-update','device-command','device-status','device-import-apply',
      'inventory-refresh') THEN
    RAISE EXCEPTION 'The cancel request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The header locks after the admission lock on every path, as every write-job writer takes it.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job.job_id AND j.customer_id=p_customer FOR UPDATE;
  -- A file job locks its detail row after the header, as its claim, lease, and finish do (design
  -- section 3).
  IF job.kind='device-export' THEN
    PERFORM 1 FROM cc.device_export_jobs e WHERE e.job_id=job.job_id FOR UPDATE;
  ELSIF job.kind='device-import' THEN
    PERFORM 1 FROM cc.device_import_jobs i WHERE i.job_id=job.job_id FOR UPDATE;
  -- A category job locks its detail row after the header, as its claim and settlement do.
  ELSIF job.kind='user-schema-change' THEN
    PERFORM 1 FROM cc.user_schema_change_jobs u WHERE u.job_id=job.job_id FOR UPDATE;
  -- A value job locks its detail row after the header, as its claim and its settlement do.
  ELSIF job.kind='user-attribute-update' THEN
    PERFORM 1 FROM cc.user_attribute_update_jobs u WHERE u.job_id=job.job_id FOR UPDATE;
  END IF;
  -- The person sees the job, or the call answers as a missing job (017 cc.job_visible).
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  -- The requester, a jobs:manage holder of the customer, or a platform administrator cancels (record:75).
  IF job.requested_by<>p_actor AND NOT EXISTS(SELECT 1 FROM cc.application_grants g
      WHERE g.principal_id=p_actor AND g.action='jobs:manage' AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'The cancel is not permitted.' USING DETAIL='cancel-not-permitted';
  END IF;
  -- A request ends any job at once, so a header that holds one answers `repeated` and keeps the first
  -- person and time. A repeated request writes no second audit row.
  IF job.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','repeated');
  END IF;
  IF job.finished_at IS NOT NULL THEN
    RAISE EXCEPTION 'The job has finished.' USING DETAIL='job-finished';
  END IF;
  IF job.kind IN ('device-export','device-import') THEN
    -- A file job that never claimed ends at once. After its first claim the request stays and the
    -- worker stops at its next batch, then its finish ends the job (design section 3).
    claimed_at:=CASE job.kind WHEN 'device-export'
      THEN (SELECT e.first_claimed_at FROM cc.device_export_jobs e WHERE e.job_id=job.job_id)
      ELSE (SELECT i.first_claimed_at FROM cc.device_import_jobs i WHERE i.job_id=job.job_id) END;
    stop_now:=claimed_at IS NULL;
    -- A Sheet export that already stamped its Sheet offers nothing to stop, because a cancel cannot
    -- remove a Sheet (design section 6, `record:336`). The stamp holds the same header lock, so the two
    -- requests order one after the other and this read is the committed stamp.
    IF job.kind='device-export' AND (SELECT e.sheet_started_at FROM cc.device_export_jobs e
        WHERE e.job_id=job.job_id) IS NOT NULL THEN
      RAISE EXCEPTION 'The job holds no work to stop.' USING DETAIL='nothing-to-stop';
    END IF;
  ELSIF job.kind='user-schema-change' THEN
    -- B section 7.4: a category job holds one call. Before that call begins, the request ends the
    -- job at once, even after the claim. After it begins, the call cannot stop, so the request
    -- answers `nothing-to-stop`. The write gate of 9b reads cancel_requested_at under this lock, so
    -- a cancel before the gate always stops the send (R4).
    SELECT * INTO schema_detail FROM cc.user_schema_change_jobs u WHERE u.job_id=job.job_id;
    IF schema_detail.write_started_at IS NOT NULL THEN
      RAISE EXCEPTION 'The job holds no work to stop.' USING DETAIL='nothing-to-stop';
    END IF;
    stop_now:=true;
  ELSIF job.kind='user-attribute-update' THEN
    -- B section 7.4: a value job sends one envelope at a time, and its claim reads
    -- cancel_requested_at under this header lock before each envelope. Before the first envelope the
    -- request ends the job at once. After it, the request stays, and the worker stops the remaining
    -- envelopes at its next claim.
    IF NOT EXISTS(SELECT 1 FROM cc.user_attribute_preview_targets t
        JOIN cc.user_attribute_update_jobs u ON u.preview_id=t.preview_id
        WHERE u.job_id=job.job_id AND t.disposition='eligible' AND
          COALESCE(t.outcome,'pending') IN ('pending','dispatched')) THEN
      RAISE EXCEPTION 'The job holds no work to stop.' USING DETAIL='nothing-to-stop';
    END IF;
    stop_now:=job.status<>'running' OR
      (SELECT u.write_started_at IS NULL FROM cc.user_attribute_update_jobs u
        WHERE u.job_id=job.job_id);
  END IF;
  -- The request names the actor and the publication names the connection row. Those rows lock before the
  -- first write, the principal row before the connection row, as the credential functions take them.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The header lock holds job state. It holds neither the principal nor its grants, so an access change
  -- that committed during either wait above leaves the early checks stale (review round 1, P1). Both
  -- rules run again here, after the last blocking lock and before the first write, so a refused cancel
  -- changes nothing. They repeat the early reasons, so a refused person learns nothing about the job.
  -- A platform administrator holds jobs:manage at platform scope, so the grant covers that case.
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  IF job.requested_by<>p_actor AND NOT EXISTS(SELECT 1 FROM cc.application_grants g
      WHERE g.principal_id=p_actor AND g.action='jobs:manage' AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'The cancel is not permitted.' USING DETAIL='cancel-not-permitted';
  END IF;
  now_at:=clock_timestamp();
  -- The request time stays one value, so a reader never sees two requests for one call.
  request_at:=now_at;
  UPDATE cc.jobs SET cancel_requested_at=request_at,cancel_requested_by=p_actor WHERE job_id=job.job_id;
  IF job.kind IN ('device-export','device-import') THEN
    -- A request that ends a file job before its first claim keeps no report. The cancelled count holds
    -- the rows left, at least 1, as the cancelled finish does (design section 3).
    IF stop_now THEN
      IF job.kind='device-import' THEN
        DELETE FROM cc.device_import_changes WHERE job_id=job.job_id;
        DELETE FROM cc.device_import_rejections WHERE job_id=job.job_id;
        DELETE FROM cc.device_import_warnings WHERE job_id=job.job_id;
      END IF;
      UPDATE cc.jobs SET status='cancelled',finished_at=now_at,
        cancelled=GREATEST(COALESCE(target_count,0)-succeeded,1) WHERE job_id=job.job_id;
    END IF;
  ELSIF job.kind='user-schema-change' THEN
    -- The one call never left. The job is finished, and its one operation counts cancelled.
    IF stop_now THEN
      UPDATE cc.jobs SET status='cancelled',finished_at=now_at,cancelled=1 WHERE job_id=job.job_id;
    END IF;
  ELSIF job.kind='user-attribute-update' THEN
    -- The first envelope never left. The pending users count cancelled, and the terminal rule ends
    -- the job. A request after the first envelope keeps the header and the worker settles the rest.
    IF stop_now THEN
      PERFORM cc.skip_user_attribute_pending(job.job_id,'cancelled');
      PERFORM cc.refresh_user_attribute_counters(job.job_id);
      now_at:=clock_timestamp();
      UPDATE cc.jobs SET status=cc.user_attribute_terminal_status(job.job_id),finished_at=now_at
        WHERE job_id=job.job_id;
    END IF;
  END IF;
  PERFORM cc.record_job_change(job.job_id,true);
  -- One audit row per request. The display ID names the job, and the row holds no reason (section 2).
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,detail)
    VALUES(gen_random_uuid(),p_actor,'job-cancel-requested',p_correlation,job.display_id);
  RETURN jsonb_build_object('outcome','requested');
END;
$$;

CREATE OR REPLACE FUNCTION cc.purge_jobs(p_customer text,p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE removed integer:=0; now_at timestamptz; locked text[];
BEGIN
  -- S2: a null customer never matches a job.
  IF p_customer IS NULL THEN
    RAISE EXCEPTION 'The customer is required.' USING ERRCODE='22023';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10000 THEN
    RAISE EXCEPTION 'The purge limit is invalid.' USING ERRCODE='22023';
  END IF;
  -- Every closure publishes, and each publication references the connection row. That row locks after the
  -- state rows and before the first clock read, so no closure below waits on it after its clock.
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The candidate filter reads a clock. Every closure below re-reads the clock after its header locks.
  now_at:=clock_timestamp();
  now_at:=clock_timestamp();
  -- An unconfirmed preview leaves 24 hours after its expiry, with its targets.
  DELETE FROM cc.device_update_previews WHERE customer_id=p_customer AND job_id IS NULL AND
    expires_at<now_at-interval '24 hours';
  -- An expired overlay leaves. The current-value stamp stays. Section 5.8: every function that changes an
  -- overlay locks its device row first. The device rows of the expired overlays lock in device_id order,
  -- after the header and connection locks, as every overlay writer takes them. Only the overlays of the
  -- locked rows leave. An overlay without a device row has no row to lock, and it leaves as well.
  SELECT COALESCE(array_agg(l.device_id),'{}'::text[]) INTO locked FROM (
    SELECT d.device_id FROM cc.devices d WHERE d.customer_id=p_customer AND d.device_id IN (
        SELECT o.device_id FROM cc.device_write_overlays o WHERE o.customer_id=p_customer AND o.expires_at<=now_at)
      ORDER BY d.device_id FOR UPDATE) l;
  DELETE FROM cc.device_write_overlays o WHERE o.customer_id=p_customer AND o.expires_at<=now_at AND
    (o.device_id=ANY(locked) OR NOT EXISTS(SELECT 1 FROM cc.devices d WHERE d.customer_id=p_customer AND
      d.device_id=o.device_id));
  RETURN removed;
END;
$$;

-- Ruling 2: the functions of the 7z1 removal list leave by their exact signature, before the
-- tables and the columns. No CASCADE: a dependency that blocks a drop is a missed reader.
DROP FUNCTION cc.create_entity_sync_job(uuid,integer,text,text,jsonb,integer,uuid,uuid);
DROP FUNCTION cc.abandon_entity_sync_job(uuid,integer,text,uuid);
DROP FUNCTION cc.read_entity_sync_batch(text,uuid,integer);
DROP FUNCTION cc.finish_entity_sync_batch(text,uuid,integer,text);
DROP FUNCTION cc.entity_sync_job_projection(cc.entity_sync_jobs);
DROP FUNCTION cc.request_device_sync(uuid,integer,text,integer,uuid,uuid);
DROP FUNCTION cc.abandon_device_sync(uuid,integer,text,uuid,text);
DROP FUNCTION cc.claim_device_sync(text,uuid,uuid);
DROP FUNCTION cc.device_sync_lease(text,uuid,uuid);
DROP FUNCTION cc.stage_devices(text,uuid,uuid,jsonb);
DROP FUNCTION cc.stage_device_batteries(text,uuid,uuid,jsonb);
DROP FUNCTION cc.finish_device_sync(text,uuid,uuid,text,text);
DROP FUNCTION cc.page_last_removed_device_ids(text,text,integer);
DROP FUNCTION cc.request_user_sync(uuid,integer,text,integer,uuid,uuid);
DROP FUNCTION cc.abandon_user_sync(uuid,integer,text,uuid,text);
DROP FUNCTION cc.claim_user_sync(text,uuid,uuid);
DROP FUNCTION cc.user_sync_lease(text,uuid,uuid);
DROP FUNCTION cc.stage_users(text,uuid,uuid,jsonb);
DROP FUNCTION cc.finish_user_sync(text,uuid,uuid,text);
DROP FUNCTION cc.page_last_removed_user_ids(text,text,integer);
DROP FUNCTION cc.reserve_sync_follow_up(text,text,uuid,uuid);
DROP FUNCTION cc.abandon_sync_follow_up(text,text,uuid);
DROP FUNCTION cc.publish_sync_org_units(text,text,uuid,uuid,jsonb,text);
DROP FUNCTION cc.close_refresh_job(uuid,text);
DROP FUNCTION cc.job_cancel_requested(text,uuid);
DROP TABLE cc.entity_sync_batches;
DROP TABLE cc.entity_sync_jobs;
DROP TABLE cc.job_targets;
-- Ruling 1: the sync, follow-up, and old failure columns leave. The two state tables keep only
-- their cache and telemetry columns.
ALTER TABLE cc.device_sync_state
  DROP COLUMN sync_id,
  DROP COLUMN sync_actor,
  DROP COLUMN sync_generation,
  DROP COLUMN sync_attempt,
  DROP COLUMN sync_started_at,
  DROP COLUMN sync_expires_at,
  DROP COLUMN follow_up_by,
  DROP COLUMN follow_up_after,
  DROP COLUMN correlation_id,
  DROP COLUMN failure,
  DROP COLUMN failure_requested_by,
  DROP COLUMN checked_at;
ALTER TABLE cc.user_sync_state
  DROP COLUMN sync_id,
  DROP COLUMN sync_actor,
  DROP COLUMN sync_generation,
  DROP COLUMN sync_attempt,
  DROP COLUMN sync_started_at,
  DROP COLUMN sync_expires_at,
  DROP COLUMN follow_up_by,
  DROP COLUMN follow_up_after,
  DROP COLUMN correlation_id,
  DROP COLUMN failure,
  DROP COLUMN failure_requested_by,
  DROP COLUMN checked_at;
