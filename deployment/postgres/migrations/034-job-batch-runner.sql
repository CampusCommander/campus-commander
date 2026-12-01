-- The job batch runner, release, failure, retention, and poll start of card B5a (addendum
-- sections 2.5, 6.1, 6.4, 6.6 step 4, 8, and 9). Every object here is new. No earlier object,
-- index, function, or row changes, so the old device write path and the B1 to B4 objects keep
-- running.

-- Section 6.1 and command design section 4 step 12. The runner reads the credential of its live
-- attempt, and the poll reads metadata even when no usable connection exists. The claim of
-- section 6.1 carries no envelope, so this call reads it under the same connection row lock that
-- the claim takes (031:304). A batch in another state, a replaced attempt, and a lapsed lease
-- answer superseded. The runner path also answers superseded for a replaced or disconnected
-- connection, because the job confirmed the generation of its own claim. The poll path validates
-- only the poll attempt and its live lease: a missing, inactive, replaced, or empty credential
-- answers ready with `hasCredential` false and no material, so a poll can settle a deadline with
-- no credential (review R4). The ready answer names the lease deadline, so a worker can end a
-- Google call before the lease lapses (review R1). The action and the Deprovision reason follow
-- the old claim answer (017-jobs.sql:2653-2661).
CREATE FUNCTION cc.read_job_batch_run(p_customer text,p_job uuid,p_batch integer,p_attempt uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; batch cc.job_batches; connection cc.google_connection; credential cc.google_credentials;
  now_at timestamptz; poll boolean; action_value text; reason text; subject text;
  usable boolean; answer jsonb;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_batch IS NULL OR p_attempt IS NULL THEN
    RAISE EXCEPTION 'The job batch run read is invalid.' USING ERRCODE='22023';
  END IF;
  -- The job row locks first, then the batch row, as the claim locks them.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.batch_count IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch FOR UPDATE;
  IF batch.job_id IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  -- The connection row lock of the claim. A credential read holds that row FOR UPDATE, and a
  -- replacement or a disconnect that commits while this read waits must reach the answer below.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  now_at:=clock_timestamp();
  -- The runner keeps the connection fence of its claim: active, same generation, and an envelope.
  -- The poll fence is its attempt and its live lease. The detail row supplies the action and the
  -- Deprovision reason with no credential, so the poll path still answers those.
  IF batch.status='running' THEN
    poll:=false;
    IF batch.attempt_id IS DISTINCT FROM p_attempt OR batch.lease_expires_at IS NULL OR
      batch.lease_expires_at<=now_at THEN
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
    usable:=true;
  ELSIF batch.status='awaiting-devices' THEN
    poll:=true;
    IF batch.poll_attempt IS DISTINCT FROM p_attempt OR batch.poll_lease_expires_at IS NULL OR
      batch.poll_lease_expires_at<=now_at THEN
      RETURN jsonb_build_object('outcome','superseded');
    END IF;
    SELECT g.* INTO credential FROM cc.google_credentials g WHERE g.id=connection.credential_id;
    usable:=connection.customer_id IS NOT NULL AND connection.active AND
      connection.generation IS NOT DISTINCT FROM job.generation AND credential.envelope IS NOT NULL;
  ELSE
    RETURN jsonb_build_object('outcome','superseded');
  END IF;
  -- A device write job froze its subject, its action, and the Deprovision reason at confirmation.
  -- Another kind answers the credential subject and no action.
  SELECT u.action INTO action_value FROM cc.device_update_jobs u WHERE u.job_id=p_job;
  SELECT p.deprovision_reason INTO reason FROM cc.device_update_jobs u
    JOIN cc.device_update_previews p ON p.preview_id=u.preview_id WHERE u.job_id=p_job;
  SELECT u.delegated_subject INTO subject FROM cc.device_update_jobs u WHERE u.job_id=p_job;
  subject:=COALESCE(subject,credential.delegated_subject);
  answer:=jsonb_build_object('outcome','ready','customerId',p_customer,'jobId',p_job,
    'displayId',job.display_id,'kind',job.kind,'batch',p_batch,'attemptId',p_attempt,'poll',poll,
    'hasCredential',usable,'delegatedSubject',subject,'action',action_value,
    'deprovisionReason',reason,'resultArtifactId',batch.result_artifact_id,
    'resultVersion',batch.result_version,
    'leaseExpiresAt',CASE WHEN poll THEN batch.poll_lease_expires_at ELSE batch.lease_expires_at END);
  -- No credential material on the poll path without a usable connection (review R4).
  IF usable THEN
    answer:=answer||jsonb_build_object('generation',job.generation,
      'credentialId',connection.credential_id,'envelope',credential.envelope);
  END IF;
  RETURN answer;
END;
$$;

-- Sections 6.3, 6.6 step 6, and 9. One result version with its EntityCache application. The
-- entities validate before any lock. A rejected publish returns unchanged and changes nothing.
-- A published version applies each element by the rules of 017-jobs.sql:2922-3119: the connection
-- lock comes from the publish, the device rows lock in device_id order, the overlay rows lock next
-- in device_id and field order, the clock reads after every wait, and the field stamp orders the
-- observations. One publication row names the device IDs, the removed IDs, and the batch.
-- The publish and the application share one subtransaction with a closing lease fence, so an
-- attempt that lapses in a device, overlay, or artifact wait commits nothing (review R1).
CREATE FUNCTION cc.publish_job_batch_result(p_customer text,p_job uuid,p_batch integer,p_attempt uuid,
  p_version integer,p_result_artifact_id text,p_counts jsonb,p_final boolean, p_next_poll_at timestamptz,
  p_entities jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE answer jsonb; job cc.jobs; batch cc.job_batches; publication cc.job_publications;
  lease_until timestamptz; bad integer; first_item_value integer; last_item_value integer;
  published jsonb:='[]'::jsonb; removed jsonb:='[]'::jsonb; element jsonb;
BEGIN
  -- Every element holds a value of its domain, or the call rejects before any lock. The element
  -- shape is an engineering choice of this card:
  --   {"operationNumber":1,"deviceId":"...","source":"write-response"|"read-back",
  --    "observedAt":"<timestamp>","values":{"annotatedLocation":null,...}}
  --   {"operationNumber":2,"deviceId":"...","source":"read-back","observedAt":"<timestamp>",
  --    "removed":true}
  -- Each value fits its destination column: `status` holds 64 characters, the other nullable text
  -- fields hold 4,096, and `orgUnitPath` is a rooted path and never null (016:40-45, review R5).
  IF jsonb_typeof(p_entities) IS DISTINCT FROM 'array' OR jsonb_array_length(p_entities)>1000 THEN
    RAISE EXCEPTION 'The job batch result entities are invalid.' USING ERRCODE='22023';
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
      -- A removal follows a read-back 404 and names no values.
      CASE WHEN e ? 'removed' THEN
        jsonb_typeof(e->'removed')<>'boolean' OR e->>'removed'<>'true' OR e->>'source'<>'read-back' OR
          e ? 'values'
        ELSE false END OR
      -- A value element names an object of the known fields, and at least one field.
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
    RAISE EXCEPTION 'The job batch result entities are invalid.' USING ERRCODE='22023';
  END IF;
  -- The job row locks first, then the batch row, as the publish locks them. The deadline of this
  -- attempt reads under those locks, so a renewal that commits in the wait is the one fenced.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.batch_count IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch FOR UPDATE;
  IF batch.job_id IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  lease_until:=CASE WHEN batch.status='awaiting-devices' THEN batch.poll_lease_expires_at
    ELSE batch.lease_expires_at END;
  BEGIN
    -- The publish of sections 6.3 and 6.6 step 6. Its lock order and its fences stay.
    answer:=cc.publish_job_batch_version(p_customer,p_job,p_batch,p_attempt,p_version,
      p_result_artifact_id,p_counts,p_final,p_next_poll_at);
    IF answer->>'outcome'<>'published' THEN
      RETURN answer;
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
    -- the connection row lock already (031:452).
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
      -- The removal fence of 023-device-removal-fence.sql:675-687: a presence observation or an
      -- absence newer than this answer fences it. A repeated absence advances an older tombstone,
      -- so a held presence answer that both absences predate cannot restore the row (review R4).
      UPDATE cc.devices d SET removed_at=m.observed_at FROM missing m
      WHERE d.customer_id=p_customer AND d.device_id=m.device_id AND
        d.last_entity_sync<=m.observed_at AND (d.removed_at IS NULL OR d.removed_at<m.observed_at)
      RETURNING d.device_id
    )
    SELECT (SELECT COALESCE(jsonb_agg(p.device_id ORDER BY p.device_id),'[]'::jsonb) FROM published_rows p),
      (SELECT COALESCE(jsonb_agg(a.device_id ORDER BY a.device_id),'[]'::jsonb) FROM accepted a)
    INTO published,removed;
    -- The publish recorded its publication row and advanced the revision already. This call adds the
    -- device IDs, the removed IDs, and the batch to that row, so one publication carries the whole
    -- change and the revision advances once (review R3). The job row lock held from above keeps this
    -- read on the row of this publish.
    SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job;
    SELECT * INTO publication FROM cc.job_publications p WHERE p.job_id=p_job
      ORDER BY p.publication_id DESC LIMIT 1;
    UPDATE cc.job_publications p SET device_ids=published,removed_ids=removed,batch=p_batch
      WHERE p.publication_id=publication.publication_id RETURNING * INTO publication;
    element:=cc.job_publication_element(job,publication);
    -- The closing fence. Every lock wait of this call sits behind it: the connection and the new
    -- artifact wait inside the publish, the replaced artifact waits in the retention trigger, and the
    -- device and overlay rows wait above. An attempt whose lease lapsed in one of them leaves no
    -- version, counter, entity, overlay, retention, audit row, revision, or publication change.
    IF lease_until IS NULL OR lease_until<=clock_timestamp() THEN
      RAISE EXCEPTION 'The job batch result attempt lapsed.' USING ERRCODE='P0007';
    END IF;
    answer:=jsonb_set(answer,'{job,publication}',element);
    RETURN answer||jsonb_build_object('published',published,'removed',removed,'publication',element);
  EXCEPTION WHEN SQLSTATE 'P0007' THEN
    RETURN jsonb_build_object('outcome','rejected','reason','lease-expired');
  END;
END;
$$;

-- Section 6.4. A graceful stop returns the batch to pending and clears its attempt. The release
-- takes no attempt of the limit of 3, so attempt_count falls by one, never below 0. The version and
-- the counters stay, so the next attempt resumes from the version (section 4.3).
CREATE FUNCTION cc.release_job_batch(p_customer text,p_job uuid,p_batch integer,p_attempt uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; batch cc.job_batches; now_at timestamptz; stop_value text; attempts integer;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_batch IS NULL OR p_attempt IS NULL THEN
    RAISE EXCEPTION 'The job batch release is invalid.' USING ERRCODE='22023';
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
  IF job.finished_at IS NOT NULL OR job.status<>'running' OR batch.status<>'running' OR
    batch.attempt_id IS DISTINCT FROM p_attempt THEN
    RETURN jsonb_build_object('outcome','rejected','reason','superseded');
  END IF;
  IF batch.lease_expires_at IS NULL OR batch.lease_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','rejected','reason','lease-expired');
  END IF;
  IF job.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','rejected','reason','cancel-requested');
  END IF;
  stop_value:=COALESCE(batch.stop_reason,job.failure);
  IF stop_value IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','rejected','reason','stopped');
  END IF;
  UPDATE cc.job_batches b SET status='pending',attempt_id=NULL,execution_id=NULL,
    start_deadline_at=NULL,lease_expires_at=NULL,claimed_at=NULL,heartbeat_at=NULL,
    attempt_count=GREATEST(b.attempt_count-1,0),changed_at=now_at
    WHERE b.job_id=p_job AND b.batch=p_batch
    RETURNING b.attempt_count INTO attempts;
  RETURN jsonb_build_object('outcome','released','jobId',p_job,'batch',p_batch,
    'attemptCount',attempts,'resultVersion',batch.result_version);
END;
$$;

-- Section 7.2 of the device write jobs design. A job-level failure stops every batch of the job.
-- The call checks the attempt and the live lease as the release does. The first failure stays, and
-- one scope observation records on the detail row as 017-jobs.sql:3135-3140 writes it. The claim of
-- each sibling batch then answers stopped (031:299, 031:316-351).
CREATE FUNCTION cc.record_job_batch_failure(p_customer text,p_job uuid,p_batch integer,p_attempt uuid,
  p_failure text,p_scope_failure text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; batch cc.job_batches; detail cc.device_update_jobs; now_at timestamptz;
  observations integer; scoped text; failure_value text;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_batch IS NULL OR p_attempt IS NULL OR
    p_failure IS NULL OR NOT cc.job_failure_known(p_failure) OR
    (p_scope_failure IS NOT NULL AND
      p_scope_failure NOT IN ('delegation-not-authorized','scope-mismatch')) THEN
    RAISE EXCEPTION 'The job batch failure is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.batch_count IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch FOR UPDATE;
  IF batch.job_id IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  -- The scope observation writes the detail row. That row locks before the clock, so a report whose
  -- lease lapses in the wait records nothing (review R1).
  SELECT * INTO detail FROM cc.device_update_jobs u WHERE u.job_id=p_job FOR UPDATE;
  now_at:=clock_timestamp();
  IF job.finished_at IS NOT NULL OR job.status<>'running' OR batch.status<>'running' OR
    batch.attempt_id IS DISTINCT FROM p_attempt THEN
    RETURN jsonb_build_object('outcome','rejected','reason','superseded');
  END IF;
  IF batch.lease_expires_at IS NULL OR batch.lease_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','rejected','reason','lease-expired');
  END IF;
  IF job.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','rejected','reason','cancel-requested');
  END IF;
  -- The first failure stays. A repeated report of the same or another code keeps it.
  UPDATE cc.jobs SET failure=COALESCE(failure,p_failure) WHERE job_id=p_job;
  IF detail.job_id IS NOT NULL THEN
    UPDATE cc.device_update_jobs u SET heartbeat_at=now_at,
      scope_observations=u.scope_observations+CASE WHEN p_scope_failure IS NULL THEN 0 ELSE 1 END,
      scope_failure=CASE WHEN p_scope_failure IS NULL THEN u.scope_failure ELSE p_scope_failure END
      WHERE u.job_id=p_job;
  END IF;
  SELECT j.failure,u.scope_observations,u.scope_failure INTO failure_value,observations,scoped
    FROM cc.jobs j LEFT JOIN cc.device_update_jobs u ON u.job_id=j.job_id WHERE j.job_id=p_job;
  RETURN jsonb_build_object('outcome','recorded','jobId',p_job,'failure',failure_value,
    'scopeFailure',scoped,'scopeObservations',COALESCE(observations,0));
END;
$$;

-- Section 2.5. A round version is transport. When a publish or a closing write replaces it, the
-- replaced artifact gets a retention of 24 hours after the replacement. A final version and a
-- reconcile version hold an audit row, so they keep a null retention. The trigger covers the
-- runner, the poll, and the B4 closing write, because each of them updates result_artifact_id.
CREATE FUNCTION cc.mark_job_batch_result_retention() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF NEW.result_artifact_id IS DISTINCT FROM OLD.result_artifact_id AND
    OLD.result_artifact_id IS NOT NULL AND
    NOT EXISTS(SELECT 1 FROM cc.job_audit_files f WHERE f.job_id=OLD.job_id AND
      f.artifact_id=OLD.result_artifact_id AND f.role IN ('batch-result','reconcile-result')) THEN
    -- The artifact row locks here and the write can wait for a holder. The publish fences its
    -- attempt before this trigger runs, so a runner or poll attempt that lapses in that wait refuses
    -- the replacement (review R1). A closing write holds no attempt and never fences.
    UPDATE cc.artifacts a SET retention_until=clock_timestamp()+interval '24 hours'
      WHERE a.id=OLD.result_artifact_id;
    IF (OLD.attempt_id IS NOT NULL AND OLD.lease_expires_at IS NOT NULL AND
        OLD.lease_expires_at<=clock_timestamp()) OR
      (OLD.status='awaiting-devices' AND OLD.poll_attempt IS NOT NULL AND
        OLD.poll_lease_expires_at IS NOT NULL AND OLD.poll_lease_expires_at<=clock_timestamp()) THEN
      RAISE EXCEPTION 'The job batch result attempt lapsed.' USING ERRCODE='P0007';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
-- A replaced artifact gets its retention at the replacement, after the publish's own fence. The
-- final publish adds its batch-result audit row after the batch update, but the trigger reads the
-- audit row of the replaced artifact only, so an order between them cannot matter.
CREATE TRIGGER job_batches_result_retention AFTER UPDATE OF result_artifact_id ON cc.job_batches
FOR EACH ROW EXECUTE FUNCTION cc.mark_job_batch_result_retention();

-- Section 6.6 step 4. Each tick starts at most 10 due poll batches of the pipeline. The customer
-- batch lock comes first, so the poll start never holds a job row that the reservation or the
-- recovery of the same customer needs (review R6). Each pick locks its job row, then its batch
-- row, as the reservation, the claim, and the publish do. Only a batch with a batch count enters,
-- and a live poll lease excludes its batch. The order is next_poll_at, then the display ID, then
-- the batch. The pick sets a new poll attempt and a 10-minute lease.
CREATE FUNCTION cc.start_job_batch_polls(p_customer text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE now_at timestamptz; picked record; locked cc.jobs; batch_row cc.job_batches; attempt uuid;
  started jsonb:='[]'::jsonb; step integer;
BEGIN
  IF p_customer IS NULL THEN
    RAISE EXCEPTION 'The job batch customer is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('cc.job-batches:'||p_customer)::bigint);
  now_at:=clock_timestamp();
  FOR step IN 1..10 LOOP
    SELECT j.job_id,j.display_id,j.correlation_id,b.batch INTO picked
      FROM cc.job_batches b JOIN cc.jobs j ON j.job_id=b.job_id
      WHERE j.customer_id=p_customer AND j.batch_count IS NOT NULL AND b.status='awaiting-devices' AND
        b.next_poll_at IS NOT NULL AND b.next_poll_at<=now_at AND
        (b.poll_lease_expires_at IS NULL OR b.poll_lease_expires_at<=now_at)
      ORDER BY b.next_poll_at,j.display_id,b.batch LIMIT 1;
    EXIT WHEN picked.job_id IS NULL;
    -- The job row locks first, then the batch row. The eligibility repeats under the locks, so a
    -- batch that another start or publish changed in the wait takes no lease here.
    SELECT * INTO locked FROM cc.jobs j WHERE j.job_id=picked.job_id FOR UPDATE;
    CONTINUE WHEN locked.job_id IS NULL OR locked.batch_count IS NULL;
    SELECT * INTO batch_row FROM cc.job_batches b WHERE b.job_id=picked.job_id AND
      b.batch=picked.batch FOR UPDATE;
    now_at:=clock_timestamp();
    CONTINUE WHEN batch_row.job_id IS NULL OR batch_row.status<>'awaiting-devices' OR
      batch_row.next_poll_at IS NULL OR batch_row.next_poll_at>now_at OR
      (batch_row.poll_lease_expires_at IS NOT NULL AND batch_row.poll_lease_expires_at>now_at);
    attempt:=gen_random_uuid();
    UPDATE cc.job_batches b SET poll_attempt=attempt,
      poll_lease_expires_at=now_at+interval '10 minutes',changed_at=now_at
      WHERE b.job_id=picked.job_id AND b.batch=picked.batch;
    started:=started||jsonb_build_array(jsonb_build_object('customerId',p_customer,
      'jobId',picked.job_id,'batch',picked.batch,'pollAttempt',attempt,
      'correlationId',picked.correlation_id));
  END LOOP;
  RETURN started;
END;
$$;

REVOKE ALL ON FUNCTION cc.read_job_batch_run(text,uuid,integer,uuid),
  cc.publish_job_batch_result(text,uuid,integer,uuid,integer,text,jsonb,boolean,timestamptz,jsonb),
  cc.release_job_batch(text,uuid,integer,uuid),
  cc.record_job_batch_failure(text,uuid,integer,uuid,text,text),
  cc.mark_job_batch_result_retention(),cc.start_job_batch_polls(text) FROM PUBLIC;