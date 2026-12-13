-- The device write family of the job execution design (sections 2.3, 4.1, 5.5, 6.2, 7.1, 7.2, and
-- 14 slice 6a). It adds the status type row of the start table, the per-round connection read, the
-- EntityCache application of one verified batch, and the preview link of the confirmation switch.
-- Every per-type value sits in `cc.job_type_kinds` (eng-lead ruling 2026-12-12, family slices
-- item 1). Slice 7a merged first as 043, so its `cc.create_job` stays as merged and this migration
-- sets the `coverage_action` of its own two types (eng-lead ruling 2026-12-12 14:50): the device
-- read whose effective coverage admits a start.
-- Review round 1 R1 adds one column of `cc.job_publications` and one replacement of
-- `cc.job_publication_element`, because the relay rebuilds a replayed element from the stored row
-- and the old definition reads the header count that only the old dispatcher sets. The replacement
-- keeps the 038 answer for every row whose new column is null.
-- Conventions follow 040 and 042: SECURITY DEFINER with the fixed search path, a fence on
-- p_customer before every other read, and errors that raise SQLSTATE 22023.
-- No table, column, or function holds an entity value or a file body (design 4.3, and the owner's
-- per-row rule of design section 1).

-- Design 7.2 and eng-lead ruling 1. The status family runs the same three steps as the update
-- family. Its kind, prefix, and number sequence are those of today's status preview (017 section 1,
-- 032-job-planner.sql:112).
-- The action grant differs by action, so the begin and finish checks of the confirmation hold it:
-- `cc.write_capable` holds devices:status for Disable and Reenable and devices:deprovision for
-- Deprovision (017-device-write-jobs.sql:168-179). The start admission of `cc.create_job` reads the
-- `coverage_action` below instead of this array (slice 7a, 043), so a person with device read
-- coverage admits a start. The array stays the declared read permission of the type.
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action)
  VALUES('deviceStatus','device-status','device','STS','cc.job_number_sts',
    ARRAY['devices:bulk-actions'],'jobs:manage','devices:read');
-- Slice 7a replaced `cc.create_job` so a type whose `coverage_action` is set admits the effective
-- asset coverage of that action instead of the grant array. The update type row is slice 5's, and
-- its admission follows the same rule as the status row now.
UPDATE cc.job_type_kinds SET coverage_action='devices:read' WHERE type='deviceUpdate';
DO $$
BEGIN
  IF (SELECT count(*) FROM cc.job_type_kinds k WHERE k.type IN ('deviceUpdate','deviceStatus')
      AND k.coverage_action='devices:read')<>2 THEN
    RAISE EXCEPTION 'The device write coverage action is missing.';
  END IF;
END;
$$;

-- Review round 1 R1. A publication of a new-model execution reaches the relay after a Redis failure,
-- and the relay rebuilds the element from the stored row. `cc.jobs.batch_count` marks a job of the
-- old dispatcher and stays null for a new-model job (031 section 2.3), so the publication row keeps
-- the cache-step count itself. The old path leaves the column null, and the replacement answers the
-- 038 value for it, so no old publication changes.
ALTER TABLE cc.job_publications ADD COLUMN batch_count integer
  CHECK(batch_count IS NULL OR batch_count>=0);

CREATE OR REPLACE FUNCTION cc.job_publication_element(j cc.jobs,p cc.job_publications) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object('publicationId',p.publication_id,'jobId',p.job_id,'displayId',j.display_id,
    'requestedBy',j.requested_by,'revision',j.revision,'statusChanged',p.status_changed,
    'deviceIds',p.device_ids,'removedIds',p.removed_ids,'batch',p.batch,
    'batchCount',CASE WHEN jsonb_array_length(p.device_ids)+jsonb_array_length(p.removed_ids)>0
      THEN COALESCE(p.batch_count,j.batch_count) END);
$$;

-- Design 6.2 step 2 and slice 6a scope item 3. One call answers the credential and the settings of
-- one round of one batch step. A replaced connection, an inactive one, or one of another customer
-- answers `connection-changed`, and the handler sends nothing (guard G9). A terminal execution
-- answers `execution-ended`.
-- The customer fence runs before every other read: a job of another customer answers no row.
-- No argument names a batch or an entity, so the call carries no item data.
CREATE FUNCTION cc.read_job_step_connection(p_customer text,p_execution uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; connection cc.google_connection;
  credential cc.google_credentials; settings jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL THEN
    RAISE EXCEPTION 'The job step connection request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT j.* INTO job FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
    WHERE e.execution_id=p_execution AND j.customer_id=p_customer;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.execution_id=p_execution;
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RETURN jsonb_build_object('outcome','execution-ended');
  END IF;
  -- The connection row locks FOR KEY SHARE, as the claim and the batch run read it. A replacement
  -- or a disconnect that commits during the wait is the row this call answers.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  IF connection.customer_id IS DISTINCT FROM p_customer OR NOT connection.active OR
      connection.generation IS DISTINCT FROM job.generation THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  SELECT * INTO credential FROM cc.google_credentials g WHERE g.id=connection.credential_id;
  IF credential.envelope IS NULL OR credential.delegated_subject IS NULL THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  -- The four live bounds of section 6.5. The round size is not here: it is frozen in jobConfig
  -- `options.roundSize` at confirmation (guard G2).
  settings:=cc.job_settings(p_customer);
  RETURN jsonb_build_object('outcome','ready','generation',connection.generation,
    'credentialId',connection.credential_id,'envelope',credential.envelope,
    'delegatedSubject',credential.delegated_subject,
    'jobBatchSize',(settings->>'jobBatchSize')::integer,
    'googleBatchLimit',(settings->>'googleBatchLimit')::integer,
    'quotaTimeLimitSeconds',(settings->>'quotaTimeLimitSeconds')::integer,
    'quotaMaxWaitSeconds',(settings->>'quotaMaxWaitSeconds')::integer);
END;
$$;

-- Design 6.2 step 2b, owner decision E, and slice 6a scope item 7. One call applies the success
-- entries of one verified batch to the EntityCache. It is the only writer of the family: no step
-- of the two device types writes `cc.devices`, and no step writes an overlay row (design 4.6, Q17).
-- The field set, the observation-time rule, and the update copy `cc.publish_job_batch_result`
-- (034-job-batch-runner.sql:191-262) without its overlay and removal statements.
-- Lock order: the job row, the execution row, then the device rows in ID order. A terminal
-- execution refuses with 22023, so no cache write follows the end of an execution.
CREATE FUNCTION cc.apply_device_job_values(p_customer text,p_execution uuid,p_batch integer,
  p_entities jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; job_key uuid; bad integer; applied integer;
  cache_batch_count integer; published jsonb:='[]'::jsonb; publication jsonb;
BEGIN
  -- Every element holds a value of its domain, or the call rejects before any lock:
  --   {"deviceId":"...","observedAt":"<timestamp>","values":{"annotatedLocation":null,...}}
  -- Each value fits its destination column: `status` holds 64 characters, the other nullable text
  -- fields hold 4,096, and `orgUnitPath` is a rooted path and never null (016:40-45).
  IF p_customer IS NULL OR p_execution IS NULL OR p_batch IS NULL OR p_batch<0 OR
      jsonb_typeof(p_entities) IS DISTINCT FROM 'array' OR jsonb_array_length(p_entities)>1000 THEN
    RAISE EXCEPTION 'The device job values are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_entities) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      jsonb_typeof(e->'deviceId') IS DISTINCT FROM 'string' OR
        length(e->>'deviceId') NOT BETWEEN 1 AND 128 OR
      CASE WHEN jsonb_typeof(e->'observedAt')='string'
        THEN NOT pg_input_is_valid(e->>'observedAt','timestamptz') ELSE true END OR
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
            length(v.value #>> '{}')>4096));
  IF bad>0 THEN
    RAISE EXCEPTION 'The device job values are invalid.' USING ERRCODE='22023';
  END IF;
  -- The customer fence: a job of another customer answers no row, so no device row locks.
  SELECT e.job_id INTO job_key FROM cc.job_executions e WHERE e.execution_id=p_execution;
  IF job_key IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job_key AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.execution_id=p_execution FOR UPDATE;
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RAISE EXCEPTION 'The job execution has ended.' USING ERRCODE='22023';
  END IF;
  -- The device rows lock in device_id order, as every cache writer locks them.
  PERFORM 1 FROM cc.devices d WHERE d.customer_id=p_customer AND d.device_id IN (
      SELECT e->>'deviceId' FROM jsonb_array_elements(p_entities) e)
    ORDER BY d.device_id FOR UPDATE;
  WITH entity_rows AS (
    SELECT (e->>'deviceId') AS device_id,(e->>'observedAt')::timestamptz AS observed_at,
      e->'values' AS values
    FROM jsonb_array_elements(p_entities) e
  ), candidates AS (
    -- One row per observed field of an element.
    SELECT r.device_id,r.observed_at,f.key AS field,f.value #>> '{}' AS value
    FROM entity_rows r CROSS JOIN LATERAL jsonb_each(r.values) f
  ), newest AS (
    -- One observation per device and field, so a repeated field takes its newest value.
    SELECT DISTINCT ON (c.device_id,c.field) c.* FROM candidates c
    ORDER BY c.device_id,c.field,c.observed_at DESC
  ), observed AS (
    -- The current-value stamp rule of step 4 rule 2: only a newer observation changes a field
    -- (guard G7).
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
    -- One source row per device, so one UPDATE sets each applied field and its own stamp.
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
  )
  SELECT COALESCE(jsonb_agg(p.device_id ORDER BY p.device_id),'[]'::jsonb) INTO published
  FROM published_rows p;
  applied:=jsonb_array_length(p_entities);
  -- One publication names the devices whose cache row changed and the batch. The revision advances
  -- once, in the same transaction (design 9). `batchCount` is the batch count of the cache step of
  -- this execution: a new-model job has no `cc.jobs.batch_count`, so the stored publication row
  -- carries it and the relay reads it after a Redis failure (review round 1 R1).
  publication:=cc.record_job_change(job.job_id,false,published,'[]'::jsonb,p_batch);
  IF jsonb_array_length(published)>0 THEN
    SELECT st.batch_count INTO cache_batch_count FROM cc.job_execution_steps st
      WHERE st.execution_id=p_execution AND st.step_name='updateEntityCache';
    IF cache_batch_count IS NULL THEN
      RAISE EXCEPTION 'The job execution holds no cache step.' USING ERRCODE='22023';
    END IF;
    UPDATE cc.job_publications p SET batch_count=cache_batch_count
      WHERE p.publication_id=(publication->>'publicationId')::bigint;
    publication:=publication||jsonb_build_object('batchCount',cache_batch_count);
  END IF;
  RETURN jsonb_build_object('applied',applied,'publication',publication);
END;
$$;

-- Design 8 step 9 and slice 6a scope item 9. The confirmation switch links the preview to the job
-- that `cc.create_job` wrote in the same transaction. Only a preview that holds no job takes one;
-- every other row refuses with 22023, so a preview never holds two jobs.
CREATE FUNCTION cc.link_device_write_job(p_preview uuid,p_job uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE preview cc.device_update_previews;
BEGIN
  IF p_preview IS NULL OR p_job IS NULL THEN
    RAISE EXCEPTION 'The device write link is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO preview FROM cc.device_update_previews p WHERE p.preview_id=p_preview FOR UPDATE;
  IF preview.preview_id IS NULL THEN
    RAISE EXCEPTION 'The preview does not exist.' USING ERRCODE='22023';
  END IF;
  IF preview.job_id IS NOT NULL THEN
    RAISE EXCEPTION 'The preview already holds a job.' USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=preview.customer_id) THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023';
  END IF;
  UPDATE cc.device_update_previews p SET job_id=p_job WHERE p.preview_id=p_preview;
  RETURN jsonb_build_object('outcome','linked','jobId',p_job);
END;
$$;

REVOKE ALL ON FUNCTION cc.read_job_step_connection(text,uuid),
  cc.apply_device_job_values(text,uuid,integer,jsonb),
  cc.link_device_write_job(uuid,uuid) FROM PUBLIC;