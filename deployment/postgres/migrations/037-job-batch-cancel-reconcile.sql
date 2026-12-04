-- The batch cancel transaction and the reconcile functions of the fan-out addendum sections 10.4 and
-- 11 (card B6b). Every object here is new. No table, index, function, or row of 001 to 036 changes,
-- and `cc.request_job_cancel` keeps its released definition.

-- Section 11. The cancel of a pipeline job. The customer batch lock comes first, as the reservation
-- (031), the recovery (033), and the poll start (034) take it. The job row locks second and the open
-- batch rows third in batch order, as the reservation, the claim, and the publish lock them. The
-- principal row and the connection row lock FOR KEY SHARE last, as `cc.request_job_cancel` takes
-- them (029), and the authority checks repeat after that last blocking lock.
--   A pending or starting batch without a version sent nothing, so it ends cancelled here. A batch
-- with a version keeps its status and gets close_reason cancelled, and the B4 closing write ends it
-- (section 6.5). A running batch keeps its rows: its runner reads the request at its next renewal or
-- publish. An awaiting-devices batch keeps its polls.
CREATE FUNCTION cc.request_job_batch_cancel(p_actor uuid,p_version integer,p_customer text,
  p_display_id text,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; now_at timestamptz; open_batches cc.job_batches[]:='{}'; open_batch cc.job_batches;
BEGIN
  IF p_actor IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR p_correlation IS NULL THEN
    RAISE EXCEPTION 'The cancel request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Section 11 lock order: the customer batch lock first.
  PERFORM pg_advisory_xact_lock(hashtext('cc.job-batches:'||p_customer)::bigint);
  SELECT * INTO job FROM cc.jobs j WHERE j.customer_id=p_customer AND j.display_id=p_display_id
    FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  -- Only a pipeline job holds batches. Card B9 routes every other job to `cc.request_job_cancel`.
  IF job.batch_count IS NULL THEN
    RAISE EXCEPTION 'The job holds no batches.' USING ERRCODE='22023';
  END IF;
  -- The refusals and their order stay those of 029:1170-1226, so a refused person learns nothing
  -- about the job.
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  IF job.requested_by<>p_actor AND NOT EXISTS(SELECT 1 FROM cc.application_grants g
      WHERE g.principal_id=p_actor AND g.action='jobs:manage' AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'The cancel is not permitted.' USING DETAIL='cancel-not-permitted';
  END IF;
  -- A header that holds a request answers repeated and keeps the first person and time. A repeated
  -- request writes no second audit row.
  IF job.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','repeated');
  END IF;
  IF job.finished_at IS NOT NULL THEN
    RAISE EXCEPTION 'The job has finished.' USING DETAIL='job-finished';
  END IF;
  -- The open batch rows lock in batch order, as the reservation, the claim, and the publish take
  -- them. A batch that waits for its command polls, or that already ended, stays out of this set.
  FOR open_batch IN SELECT b.* FROM cc.job_batches b WHERE b.job_id=job.job_id AND
      b.status IN ('pending','starting','running') ORDER BY b.batch FOR UPDATE LOOP
    open_batches:=open_batches||open_batch;
  END LOOP;
  -- The request names the actor and the publication names the connection row. The principal row
  -- locks before the connection row, as the credential functions take them.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The job row lock guards the job, not the person. An access change that committed during either
  -- wait above leaves the early checks stale, so both rules run again after the last blocking lock
  -- and before the first write. `cc.job_visible` holds the enabled state and the permission version.
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  IF job.requested_by<>p_actor AND NOT EXISTS(SELECT 1 FROM cc.application_grants g
      WHERE g.principal_id=p_actor AND g.action='jobs:manage' AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'The cancel is not permitted.' USING DETAIL='cancel-not-permitted';
  END IF;
  -- A job that waits for its command polls holds nothing to stop (cancel design line 110). A job
  -- without a pending, starting, or running batch holds nothing to stop either.
  IF job.status='awaiting-devices' OR cardinality(open_batches)=0 THEN
    RAISE EXCEPTION 'The job holds no work to stop.' USING DETAIL='nothing-to-stop';
  END IF;
  now_at:=clock_timestamp();
  UPDATE cc.jobs SET cancel_requested_at=now_at,cancel_requested_by=p_actor WHERE job_id=job.job_id;
  FOREACH open_batch IN ARRAY open_batches LOOP
    -- A running batch keeps its rows. Its runner reads the request at its next renewal or publish
    -- (section 6.2), and its final version gives the unsent items cancelled.
    CONTINUE WHEN open_batch.status='running';
    IF open_batch.result_version=0 THEN
      -- A batch without a version sent nothing, so it ends here. It takes the rows of 031:331-339:
      -- the attempt, the execution, the lease, and the start deadline clear, and a later claim of
      -- the cleared attempt answers superseded.
      UPDATE cc.job_batches b SET status='cancelled',
        succeeded=0,failed=0,unknown=0,expired=0,issued=0,
        cancelled=b.item_count,skipped=0,
        attempt_id=NULL,execution_id=NULL,lease_expires_at=NULL,start_deadline_at=NULL,
        close_reason='cancelled',settled_at=now_at,changed_at=now_at
        WHERE b.job_id=job.job_id AND b.batch=open_batch.batch;
    ELSE
      -- The file holds the outcomes. The fence of 031:340-345 records the close reason and clears
      -- the attempt, so the B4 recovery lists the batch and the closing write publishes its final
      -- version (section 6.5).
      UPDATE cc.job_batches b SET attempt_id=NULL,execution_id=NULL,lease_expires_at=NULL,
        start_deadline_at=NULL,close_reason='cancelled',changed_at=now_at
        WHERE b.job_id=job.job_id AND b.batch=open_batch.batch;
    END IF;
  END LOOP;
  -- One fan-in records the change and derives the status. A job whose batches all ended in this
  -- transaction ends cancelled.
  PERFORM cc.fan_in_job_batches(job.job_id);
  -- One audit row per request. The display ID names the job, and the row holds no reason.
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,detail)
    VALUES(gen_random_uuid(),p_actor,'job-cancel-requested',p_correlation,job.display_id);
  RETURN jsonb_build_object('outcome','requested');
END;
$$;

-- Section 10.4. The reconcile claim takes the read-back lease of one settled update or status batch
-- for 120 seconds. One reconcile runs per batch at a time. A command batch gets no reconcile
-- (line 501), so it answers unsupported. Any other state answers rejected and changes nothing.
CREATE FUNCTION cc.claim_job_batch_verification(p_customer text,p_job uuid,p_batch integer,
  p_version integer,p_attempt uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; batch cc.job_batches; now_at timestamptz;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_batch IS NULL OR p_version IS NULL OR p_version<0 OR
    p_attempt IS NULL THEN
    RAISE EXCEPTION 'The job batch verification claim is invalid.' USING ERRCODE='22023';
  END IF;
  -- The job row locks first, then the batch row, as the claim, the publish, and the read lock them.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.batch_count IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch FOR UPDATE;
  IF batch.job_id IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  now_at:=clock_timestamp();
  -- A command item never reconciles; Google holds the command, and its polls settle it. The one
  -- import job of Execute holds field items and status items, so it reconciles (IMP-2 addendum
  -- section 6).
  IF job.kind NOT IN ('device-update','device-status','device-import-apply') THEN
    RETURN jsonb_build_object('outcome','rejected','reason','unsupported');
  END IF;
  IF batch.status<>'settled' THEN
    RETURN jsonb_build_object('outcome','rejected','reason','not-settled');
  END IF;
  IF batch.result_version<>p_version THEN
    RETURN jsonb_build_object('outcome','rejected','reason','version-changed');
  END IF;
  -- Another reconcile holds the batch. The answer changes nothing.
  IF batch.verify_lease_expires_at IS NOT NULL AND batch.verify_lease_expires_at>now_at THEN
    RETURN jsonb_build_object('outcome','held');
  END IF;
  UPDATE cc.job_batches b SET verify_attempt=p_attempt,
    verify_lease_expires_at=now_at+interval '120 seconds'
    WHERE b.job_id=p_job AND b.batch=p_batch;
  RETURN jsonb_build_object('outcome','claimed','jobId',p_job,'batch',p_batch,
    'verifyAttempt',p_attempt,'verifyLeaseExpiresAt',now_at+interval '120 seconds',
    'resultVersion',batch.result_version);
END;
$$;

-- Section 10.4. The reconcile read follows `cc.read_job_batch_run` for the verify attempt. It needs
-- a settled batch, the current verify attempt, a live verify lease, and an active connection of the
-- job generation. Any other state answers superseded. The answer adds the input artifact, the
-- result artifact, the result version, and the settings of section 2.4.
CREATE FUNCTION cc.read_job_batch_verification(p_customer text,p_job uuid,p_batch integer,
  p_attempt uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; batch cc.job_batches; connection cc.google_connection;
  credential cc.google_credentials; now_at timestamptz; action_value text; subject text;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_batch IS NULL OR p_attempt IS NULL THEN
    RAISE EXCEPTION 'The job batch verification read is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.batch_count IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch FOR UPDATE;
  IF batch.job_id IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  -- The connection row lock of the claim. A replacement or a disconnect that commits in the wait
  -- reaches the fence below.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  now_at:=clock_timestamp();
  IF batch.status<>'settled' OR batch.verify_attempt IS DISTINCT FROM p_attempt OR
    batch.verify_lease_expires_at IS NULL OR batch.verify_lease_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','superseded');
  END IF;
  IF connection.customer_id IS NULL OR NOT connection.active OR
    connection.generation IS DISTINCT FROM job.generation THEN
    RETURN jsonb_build_object('outcome','superseded');
  END IF;
  SELECT g.* INTO credential FROM cc.google_credentials g WHERE g.id=connection.credential_id;
  IF credential.envelope IS NULL THEN
    RETURN jsonb_build_object('outcome','superseded');
  END IF;
  SELECT u.action,u.delegated_subject INTO action_value,subject FROM cc.device_update_jobs u
    WHERE u.job_id=p_job;
  subject:=COALESCE(subject,credential.delegated_subject);
  RETURN jsonb_build_object('outcome','ready','customerId',p_customer,'jobId',p_job,
    'displayId',job.display_id,'kind',job.kind,'batch',p_batch,'attemptId',p_attempt,
    'hasCredential',true,'delegatedSubject',subject,'action',action_value,
    'inputArtifactId',batch.input_artifact_id,'resultArtifactId',batch.result_artifact_id,
    'resultVersion',batch.result_version,'generation',job.generation,
    'credentialId',connection.credential_id,'envelope',credential.envelope,
    'settings',cc.job_settings(p_customer,NULL),
    'verifyLeaseExpiresAt',batch.verify_lease_expires_at);
END;
$$;

-- Section 10.4. The reconcile renewal extends a live verify lease to 120 seconds from now. The
-- design names no renewal, and a quota wait follows Google (J6, J13), so a 120-second lease can
-- lapse inside one call. Any other state answers fenced.
CREATE FUNCTION cc.renew_job_batch_verification(p_customer text,p_job uuid,p_batch integer,
  p_attempt uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; batch cc.job_batches; now_at timestamptz;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_batch IS NULL OR p_attempt IS NULL THEN
    RAISE EXCEPTION 'The job batch verification renewal is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.batch_count IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch FOR UPDATE;
  IF batch.job_id IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  now_at:=clock_timestamp();
  IF batch.status<>'settled' OR batch.verify_attempt IS DISTINCT FROM p_attempt OR
    batch.verify_lease_expires_at IS NULL OR batch.verify_lease_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','fenced');
  END IF;
  UPDATE cc.job_batches b SET verify_lease_expires_at=now_at+interval '120 seconds'
    WHERE b.job_id=p_job AND b.batch=p_batch;
  RETURN jsonb_build_object('outcome','renewed','leaseExpiresAt',now_at+interval '120 seconds');
END;
$$;

-- Sections 9 and 10.4. The EntityCache application of one reconcile version. It holds the rules of
-- 034:153-283: the operation range check, the device and overlay locks, the field stamp rule, the
-- 36-hour overlay, the removal fence of a 404, and the publication row of this publish. Only
-- `cc.publish_job_batch_reconcile` calls it, and it takes no lock that the caller does not already
-- hold the job row for.
CREATE FUNCTION cc.apply_job_batch_reconcile_entities(p_customer text,p_job uuid,p_batch integer,
  p_entities jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE batch cc.job_batches; job cc.jobs; publication cc.job_publications;
  first_item_value integer; last_item_value integer; published jsonb:='[]'::jsonb;
  removed jsonb:='[]'::jsonb;
BEGIN
  SELECT * INTO batch FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch;
  IF batch.job_id IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  -- Every operation number lies inside the batch. A number outside it raises, and the whole
  -- transaction, the publish included, rolls back.
  first_item_value:=batch.first_item;
  last_item_value:=batch.first_item+batch.item_count-1;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_entities) e WHERE
      (e->>'operationNumber')::integer NOT BETWEEN first_item_value AND last_item_value) THEN
    RAISE EXCEPTION 'The job batch result operation is outside the batch.' USING ERRCODE='22023';
  END IF;
  -- The device rows lock in device_id order, as every overlay writer locks them. The publish holds
  -- the connection row lock already.
  PERFORM 1 FROM cc.devices d WHERE d.customer_id=p_customer AND d.device_id IN (
      SELECT e->>'deviceId' FROM jsonb_array_elements(p_entities) e)
    ORDER BY d.device_id FOR UPDATE;
  -- The overlay rows of the observed fields lock next, in device_id and field order, before the
  -- clock reads. A removal writes no overlay.
  PERFORM 1 FROM cc.device_write_overlays w WHERE w.customer_id=p_customer AND
      (w.device_id,w.field) IN (
        SELECT e->>'deviceId',f.key FROM jsonb_array_elements(p_entities) e
          CROSS JOIN LATERAL jsonb_each(e->'values') f
        WHERE e ? 'values')
    ORDER BY w.device_id,w.field FOR UPDATE;
  WITH entity_rows AS (
    SELECT (e->>'deviceId') AS device_id,(e->>'operationNumber')::integer AS operation_number,
      (e->>'source') AS source,(e->>'observedAt')::timestamptz AS observed_at,
      COALESCE((e->>'removed')::boolean,false) AS removed,e->'values' AS values
    FROM jsonb_array_elements(p_entities) e
  ), candidates AS (
    -- One row per observed field of a value element.
    SELECT r.device_id,r.operation_number,r.source,r.observed_at,f.key AS field,f.value #>> '{}' AS value
    FROM entity_rows r CROSS JOIN LATERAL jsonb_each(r.values) f
    WHERE r.values IS NOT NULL
  ), newest AS (
    -- One observation per device and field, so a repeated field takes its newest value.
    SELECT DISTINCT ON (c.device_id,c.field) c.* FROM candidates c
    ORDER BY c.device_id,c.field,c.observed_at DESC,c.operation_number DESC
  ), observed AS (
    -- The current-value stamp rule of step 4 rule 2: only a newer observation changes a field.
    SELECT n.* FROM newest n JOIN cc.devices d ON d.customer_id=p_customer AND d.device_id=n.device_id
    WHERE CASE n.field
      WHEN 'annotatedLocation' THEN d.annotated_location_observed_at IS NULL OR
        n.observed_at>d.annotated_location_observed_at
      WHEN 'annotatedAssetId' THEN d.asset_tag_observed_at IS NULL OR
        n.observed_at>d.asset_tag_observed_at
      WHEN 'annotatedUser' THEN d.annotated_user_observed_at IS NULL OR
        n.observed_at>d.annotated_user_observed_at
      WHEN 'notes' THEN d.notes_observed_at IS NULL OR n.observed_at>d.notes_observed_at
      WHEN 'orgUnitPath' THEN d.org_unit_path_observed_at IS NULL OR
        n.observed_at>d.org_unit_path_observed_at
      ELSE d.status_observed_at IS NULL OR n.observed_at>d.status_observed_at END
  ), pivot AS (
    -- One source row per device, so one UPDATE sets each published field and its own stamp.
    SELECT o.device_id,
      bool_or(o.field='annotatedLocation') AS has_annotated_location,
      max(o.value) FILTER (WHERE o.field='annotatedLocation') AS annotated_location,
      max(o.observed_at) FILTER (WHERE o.field='annotatedLocation') AS annotated_location_at,
      bool_or(o.field='annotatedAssetId') AS has_asset_tag,
      max(o.value) FILTER (WHERE o.field='annotatedAssetId') AS asset_tag,
      max(o.observed_at) FILTER (WHERE o.field='annotatedAssetId') AS asset_tag_at,
      bool_or(o.field='annotatedUser') AS has_annotated_user,
      max(o.value) FILTER (WHERE o.field='annotatedUser') AS annotated_user,
      max(o.observed_at) FILTER (WHERE o.field='annotatedUser') AS annotated_user_at,
      bool_or(o.field='notes') AS has_notes,
      max(o.value) FILTER (WHERE o.field='notes') AS notes,
      max(o.observed_at) FILTER (WHERE o.field='notes') AS notes_at,
      bool_or(o.field='orgUnitPath') AS has_org_unit_path,
      max(o.value) FILTER (WHERE o.field='orgUnitPath') AS org_unit_path,
      max(o.observed_at) FILTER (WHERE o.field='orgUnitPath') AS org_unit_path_at,
      bool_or(o.field='status') AS has_status,
      max(o.value) FILTER (WHERE o.field='status') AS status_value,
      max(o.observed_at) FILTER (WHERE o.field='status') AS status_at
    FROM observed o GROUP BY o.device_id
  ), published_rows AS (
    UPDATE cc.devices d SET
      annotated_location=CASE WHEN v.has_annotated_location THEN v.annotated_location
        ELSE d.annotated_location END,
      annotated_location_observed_at=CASE WHEN v.has_annotated_location THEN v.annotated_location_at
        ELSE d.annotated_location_observed_at END,
      asset_tag=CASE WHEN v.has_asset_tag THEN v.asset_tag ELSE d.asset_tag END,
      asset_tag_observed_at=CASE WHEN v.has_asset_tag THEN v.asset_tag_at
        ELSE d.asset_tag_observed_at END,
      annotated_user=CASE WHEN v.has_annotated_user THEN v.annotated_user ELSE d.annotated_user END,
      annotated_user_observed_at=CASE WHEN v.has_annotated_user THEN v.annotated_user_at
        ELSE d.annotated_user_observed_at END,
      notes=CASE WHEN v.has_notes THEN v.notes ELSE d.notes END,
      notes_observed_at=CASE WHEN v.has_notes THEN v.notes_at ELSE d.notes_observed_at END,
      org_unit_path=CASE WHEN v.has_org_unit_path THEN v.org_unit_path ELSE d.org_unit_path END,
      org_unit_path_observed_at=CASE WHEN v.has_org_unit_path THEN v.org_unit_path_at
        ELSE d.org_unit_path_observed_at END,
      status=CASE WHEN v.has_status THEN v.status_value ELSE d.status END,
      status_observed_at=CASE WHEN v.has_status THEN v.status_at ELSE d.status_observed_at END
    FROM pivot v
    WHERE d.customer_id=p_customer AND d.device_id=v.device_id
    RETURNING d.device_id
  ), overlay AS (
    -- A published current observation replaces the overlay of its field. Each overlay names the job
    -- and the operation number, and it expires 36 hours after its stamp (step 4 rule 3).
    INSERT INTO cc.device_write_overlays(customer_id,device_id,field,value,observed_at,source,job_id,
      operation_number,expires_at)
    SELECT p_customer,o.device_id,o.field,o.value,o.observed_at,o.source,p_job,o.operation_number,
      o.observed_at+interval '36 hours'
    FROM observed o
    ON CONFLICT(customer_id,device_id,field) DO UPDATE SET value=EXCLUDED.value,
      observed_at=EXCLUDED.observed_at,source=EXCLUDED.source,job_id=EXCLUDED.job_id,
      operation_number=EXCLUDED.operation_number,expires_at=EXCLUDED.expires_at
    RETURNING device_id
  ), missing AS (
    -- A read-back that answered 404 removes its device at the observation time of the answer, not
    -- at the settlement clock. The newest absence of a repeated device decides.
    SELECT DISTINCT ON (r.device_id) r.device_id,r.observed_at
    FROM entity_rows r WHERE r.removed ORDER BY r.device_id,r.observed_at DESC
  ), accepted AS (
    -- The removal fence of 023-device-removal-fence.sql: a presence observation or an absence newer
    -- than this answer fences it.
    UPDATE cc.devices d SET removed_at=m.observed_at FROM missing m
    WHERE d.customer_id=p_customer AND d.device_id=m.device_id AND
      d.last_entity_sync<=m.observed_at AND (d.removed_at IS NULL OR d.removed_at<m.observed_at)
    RETURNING d.device_id
  )
  SELECT (SELECT COALESCE(jsonb_agg(p.device_id ORDER BY p.device_id),'[]'::jsonb) FROM published_rows p),
    (SELECT COALESCE(jsonb_agg(a.device_id ORDER BY a.device_id),'[]'::jsonb) FROM accepted a)
  INTO published,removed;
  -- The fan-in of this publish recorded its publication row and advanced the revision already. This
  -- call adds the device IDs, the removed IDs, and the batch to that row, as 034:275-284 does, so
  -- one publication carries the whole change and the revision advances once.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job;
  SELECT * INTO publication FROM cc.job_publications p WHERE p.job_id=p_job
    ORDER BY p.publication_id DESC LIMIT 1;
  IF publication.publication_id IS NULL THEN
    RAISE EXCEPTION 'The job publication does not exist.' USING ERRCODE='22023';
  END IF;
  UPDATE cc.job_publications p SET device_ids=published,removed_ids=removed,batch=p_batch
    WHERE p.publication_id=publication.publication_id RETURNING * INTO publication;
  RETURN jsonb_build_object('published',published,'removed',removed,
    'publication',cc.job_publication_element(job,publication));
END;
$$;

-- Sections 9 and 10.4. One reconcile version of a settled batch. The entities validate before any
-- lock, as 034:91-133 validates them. The locks of 031:442-453 follow, then the fences of the verify
-- attempt. A rejected publish changes nothing. The version, the counters, the audit row, the entity
-- application, the publication row, and the fan-in share one subtransaction with a closing verify
-- lease fence, so a lease that lapses in a device or an artifact wait commits nothing (034:285-296).
CREATE FUNCTION cc.publish_job_batch_reconcile(p_customer text,p_job uuid,p_batch integer,
  p_attempt uuid,p_version integer,p_result_artifact_id text,p_counts jsonb,p_entities jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; batch cc.job_batches; now_at timestamptz; lease_until timestamptz;
  bad integer; issue_count integer; total integer; fan jsonb; applied jsonb;
BEGIN
  -- Every element holds a value of its domain, or the call rejects before any lock. The element
  -- shape is the one of 034: a value element names an object of the known fields, and a removal
  -- element names a read-back 404 with no values.
  IF jsonb_typeof(p_entities) IS DISTINCT FROM 'array' OR jsonb_array_length(p_entities)>1000 THEN
    RAISE EXCEPTION 'The job batch reconcile entities are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_entities) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      CASE WHEN jsonb_typeof(e->'operationNumber')='number' AND pg_input_is_valid(e->>'operationNumber','integer')
        THEN (e->>'operationNumber')::integer<1 ELSE true END OR
      jsonb_typeof(e->'deviceId') IS DISTINCT FROM 'string' OR
        length(e->>'deviceId') NOT BETWEEN 1 AND 128 OR
      jsonb_typeof(e->'source') IS DISTINCT FROM 'string' OR
        e->>'source' NOT IN ('write-response','read-back') OR
      CASE WHEN jsonb_typeof(e->'observedAt')='string'
        THEN NOT pg_input_is_valid(e->>'observedAt','timestamptz') ELSE true END OR
      CASE WHEN e ? 'removed' THEN
        jsonb_typeof(e->'removed')<>'boolean' OR e->>'removed'<>'true' OR e->>'source'<>'read-back' OR
          e ? 'values'
        ELSE false END OR
      CASE WHEN e ? 'values' THEN
        jsonb_typeof(e->'values') IS DISTINCT FROM 'object' OR e->'values'='{}'::jsonb OR
          EXISTS(SELECT 1 FROM jsonb_each(e->'values') v WHERE
            v.key NOT IN ('annotatedLocation','annotatedAssetId','annotatedUser','notes','orgUnitPath',
              'status') OR
            jsonb_typeof(v.value) NOT IN ('string','null') OR
            (v.key='orgUnitPath' AND (jsonb_typeof(v.value)<>'string' OR
              length(v.value #>> '{}')>4096 OR left(v.value #>> '{}',1)<>'/')) OR
            (v.key='status' AND jsonb_typeof(v.value)='string' AND
              length(v.value #>> '{}')>64) OR
            (v.key<>'orgUnitPath' AND jsonb_typeof(v.value)='string' AND
              length(v.value #>> '{}')>4096))
        ELSE (NOT (e ? 'removed')) END;
  IF bad>0 THEN
    RAISE EXCEPTION 'The job batch reconcile entities are invalid.' USING ERRCODE='22023';
  END IF;
  IF p_customer IS NULL OR p_job IS NULL OR p_batch IS NULL OR p_attempt IS NULL OR
    p_version IS NULL OR p_version<1 OR p_result_artifact_id IS NULL OR
    NOT cc.job_batch_counts_valid(p_counts) THEN
    RAISE EXCEPTION 'The job batch reconcile publish is invalid.' USING ERRCODE='22023';
  END IF;
  -- The job row locks first, then the batch row, as the claim, the recovery, and the publish lock
  -- them. The publication takes the result artifact and the connection, both before the fences.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.batch_count IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch FOR UPDATE;
  IF batch.job_id IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  PERFORM 1 FROM cc.artifacts a WHERE a.id=p_result_artifact_id FOR KEY SHARE;
  now_at:=clock_timestamp();
  issue_count:=(p_counts->>'issued')::integer;
  total:=(p_counts->>'succeeded')::integer+(p_counts->>'failed')::integer+
    (p_counts->>'unknown')::integer+(p_counts->>'skipped')::integer+
    (p_counts->>'cancelled')::integer+(p_counts->>'expired')::integer+issue_count;
  -- A settled batch with the current verify attempt and a live verify lease is the only one a
  -- reconcile may replace. A failed check answers rejected and changes nothing.
  IF batch.status<>'settled' THEN
    RETURN jsonb_build_object('outcome','rejected','reason','superseded');
  END IF;
  IF batch.verify_attempt IS DISTINCT FROM p_attempt THEN
    RETURN jsonb_build_object('outcome','rejected','reason','superseded');
  END IF;
  IF batch.verify_lease_expires_at IS NULL OR batch.verify_lease_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','rejected','reason','lease-expired');
  END IF;
  IF p_version<>batch.result_version+1 THEN
    RETURN jsonb_build_object('outcome','rejected','reason','version-conflict');
  END IF;
  IF total<>batch.item_count THEN
    RETURN jsonb_build_object('outcome','rejected','reason','counts-incomplete');
  END IF;
  -- A reconcile publishes only update or status outcomes. A command item never reconciles
  -- (section 10.4 line 501).
  IF issue_count>0 THEN
    RETURN jsonb_build_object('outcome','rejected','reason','issued-present');
  END IF;
  lease_until:=batch.verify_lease_expires_at;
  BEGIN
    UPDATE cc.job_batches b SET result_artifact_id=p_result_artifact_id,result_version=p_version,
      succeeded=(p_counts->>'succeeded')::integer,failed=(p_counts->>'failed')::integer,
      unknown=(p_counts->>'unknown')::integer,skipped=(p_counts->>'skipped')::integer,
      cancelled=(p_counts->>'cancelled')::integer,expired=(p_counts->>'expired')::integer,
      issued=0,verify_attempt=NULL,verify_lease_expires_at=NULL,changed_at=now_at
      WHERE b.job_id=p_job AND b.batch=p_batch;
    -- The reconcile publish adds one reconcile-result row (section 2.6). The earlier batch-result
    -- row stays.
    INSERT INTO cc.job_audit_files(job_id,role,batch,result_version,artifact_id)
      VALUES(p_job,'reconcile-result',p_batch,p_version,p_result_artifact_id);
    -- Section 8 derives the status again, and the fan-in records the publication row that the
    -- entity application below completes.
    fan:=cc.fan_in_job_batches(p_job);
    applied:=cc.apply_job_batch_reconcile_entities(p_customer,p_job,p_batch,p_entities);
    -- The closing fence. Every lock wait of this call sits behind it: the connection and the new
    -- artifact wait above, the replaced artifact waits in the retention trigger, and the device and
    -- overlay rows wait in the application. A verify lease that lapsed in one of them leaves no
    -- version, counter, entity, overlay, retention, audit row, revision, or publication change.
    IF lease_until IS NULL OR lease_until<=clock_timestamp() THEN
      RAISE EXCEPTION 'The job batch reconcile attempt lapsed.' USING ERRCODE='P0007';
    END IF;
    RETURN jsonb_build_object('outcome','published','jobId',p_job,'batch',p_batch,
      'version',p_version,'resultArtifactId',p_result_artifact_id,
      'batchStatus',(SELECT b.status FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch),
      'counters',p_counts,'job',fan,'published',applied->'published',
      'removed',applied->'removed','publication',applied->'publication');
  EXCEPTION WHEN SQLSTATE 'P0007' THEN
    RETURN jsonb_build_object('outcome','rejected','reason','lease-expired');
  END;
END;
$$;

REVOKE ALL ON FUNCTION cc.request_job_batch_cancel(uuid,integer,text,text,uuid),
  cc.claim_job_batch_verification(text,uuid,integer,integer,uuid),
  cc.read_job_batch_verification(text,uuid,integer,uuid),
  cc.renew_job_batch_verification(text,uuid,integer,uuid),
  cc.publish_job_batch_reconcile(text,uuid,integer,uuid,integer,text,jsonb,jsonb),
  cc.apply_job_batch_reconcile_entities(text,uuid,integer,jsonb) FROM PUBLIC;