-- The planner writer and the confirmed-preview cleanup of card B3 (addendum sections 2.5, 2.6,
-- and 3). Every object here is new. No earlier object, index, function, or row changes, so the old
-- device write path keeps running.

-- Section 3 step 3. One call inserts the job header, its device write detail row, one pending row
-- per job batch, the audit index rows, the preview link, and one artifact reference per job file.
-- Every row lands in the caller's transaction, so a refused check or a failed write inserts
-- nothing. The planner service reads the targets, stages the files, and passes the plan here.
-- The function checks no person authority: the B9 confirm path checks it in the same transaction,
-- and the B1 claim revalidates it before each batch.
CREATE FUNCTION cc.create_job_plan(p_customer text,p_preview uuid,p_job uuid,p_actor uuid,
  p_version integer,p_correlation uuid,p_manifest text,p_batch_size integer,p_batches jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE preview cc.device_update_previews; connection cc.google_connection; subject text;
  job cc.jobs; eligible integer; paths text[]; bad integer; planned integer; file_id text;
  job_kind text; prefix text; number bigint;
BEGIN
  -- S2: every input holds a value of its domain, or the call rejects before any lock.
  IF p_customer IS NULL OR p_preview IS NULL OR p_job IS NULL OR p_actor IS NULL OR
    p_version IS NULL OR p_version<1 OR p_correlation IS NULL OR p_manifest IS NULL OR
    char_length(p_manifest) NOT BETWEEN 1 AND 256 OR
    p_batch_size IS NULL OR p_batch_size NOT BETWEEN 1 AND 1000 OR
    p_batches IS NULL OR jsonb_typeof(p_batches)<>'array' OR
    jsonb_array_length(p_batches) NOT BETWEEN 1 AND 100000 THEN
    RAISE EXCEPTION 'The job plan is invalid.' USING ERRCODE='22023';
  END IF;
  -- Each plan element holds exactly the four keys of section 3 step 3, and each value is an
  -- integer or an identifier.
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_batches) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      e-ARRAY['batch','firstItem','itemCount','inputArtifactId']<>'{}'::jsonb OR
      jsonb_typeof(e->'batch') IS DISTINCT FROM 'number' OR
      NOT COALESCE(pg_input_is_valid(e->>'batch','integer'),false) OR
      jsonb_typeof(e->'firstItem') IS DISTINCT FROM 'number' OR
      NOT COALESCE(pg_input_is_valid(e->>'firstItem','integer'),false) OR
      jsonb_typeof(e->'itemCount') IS DISTINCT FROM 'number' OR
      NOT COALESCE(pg_input_is_valid(e->>'itemCount','integer'),false) OR
      jsonb_typeof(e->'inputArtifactId') IS DISTINCT FROM 'string' OR
      char_length(e->>'inputArtifactId') NOT BETWEEN 1 AND 256;
  IF bad>0 THEN
    RAISE EXCEPTION 'The job plan is invalid.' USING ERRCODE='22023';
  END IF;
  -- S1: the preview row locks first, as the confirmation takes it. The first confirmation of a
  -- preview holds the row until its commit, so a second confirmation reads the committed job.
  SELECT * INTO preview FROM cc.device_update_previews p WHERE p.preview_id=p_preview FOR UPDATE;
  IF preview.preview_id IS NULL OR preview.customer_id<>p_customer THEN
    RAISE EXCEPTION 'The preview does not belong to this customer.' USING ERRCODE='22023';
  END IF;
  IF preview.job_id IS NOT NULL THEN
    RAISE EXCEPTION 'The preview already holds a job.' USING ERRCODE='22023';
  END IF;
  -- The connection row locks after the preview row. The detail row freezes the delegated subject,
  -- so the row must exist for this customer. A changed connection refuses the plan.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  IF connection.customer_id IS DISTINCT FROM p_customer THEN
    RAISE EXCEPTION 'The Google connection does not belong to this customer.' USING ERRCODE='22023';
  END IF;
  SELECT g.delegated_subject INTO subject FROM cc.google_credentials g
    WHERE g.id=connection.credential_id AND g.customer_id=p_customer;
  IF subject IS NULL THEN
    RAISE EXCEPTION 'The Google connection holds no delegated subject.' USING ERRCODE='22023';
  END IF;
  -- The eligible targets, their OrgUnit paths, and the operation count that the plan must cover.
  SELECT count(*)::integer,
    COALESCE(array_agg(DISTINCT t.org_unit_path ORDER BY t.org_unit_path),'{}'::text[])
    INTO eligible,paths
    FROM cc.device_update_preview_targets t
    WHERE t.preview_id=p_preview AND t.disposition='eligible';
  IF eligible=0 THEN
    RAISE EXCEPTION 'The preview holds no eligible target.' USING ERRCODE='22023';
  END IF;
  -- The plan covers every eligible target once, in batch order. Batch n starts after the item
  -- count of batches 0 to n-1, and no batch exceeds the job batch size.
  SELECT count(*) INTO bad FROM (
    SELECT (b.value->>'batch')::integer AS batch,(b.value->>'firstItem')::integer AS first_item,
      (b.value->>'itemCount')::integer AS item_count,(b.position-1)::integer AS position,
      1+COALESCE(sum((b.value->>'itemCount')::integer) OVER (ORDER BY b.position
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS expected_first
    FROM jsonb_array_elements(p_batches) WITH ORDINALITY AS b(value,position)) p
    WHERE p.batch<>p.position OR p.first_item<>p.expected_first OR
      p.item_count NOT BETWEEN 1 AND p_batch_size;
  SELECT COALESCE(sum((e->>'itemCount')::integer),0) INTO planned
    FROM jsonb_array_elements(p_batches) e;
  IF bad>0 OR planned<>eligible OR
    (SELECT count(DISTINCT e->>'inputArtifactId') FROM jsonb_array_elements(p_batches) e)<>
      jsonb_array_length(p_batches) THEN
    RAISE EXCEPTION 'The job plan does not cover the eligible targets.' USING ERRCODE='22023';
  END IF;
  -- The manifest and each batch input must be a published, live artifact. The artifact store's
  -- advisory lock comes before the artifact row, so a concurrent remove cannot delete a file
  -- between this check and the commit that adds the job's reference.
  FOR file_id IN
    SELECT f.id FROM (SELECT p_manifest AS id
      UNION ALL SELECT e->>'inputArtifactId' FROM jsonb_array_elements(p_batches) e) f
    ORDER BY f.id LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(file_id,0));
    PERFORM 1 FROM cc.artifacts a WHERE a.id=file_id AND a.publication_state='ready' AND
      NOT a.active FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The job file is not ready.' USING ERRCODE='22023';
    END IF;
  END LOOP;
  -- The action names the header kind, the display prefix, and the number sequence (section 1).
  job_kind:=CASE preview.action WHEN 'annotated-location' THEN 'device-update'
    WHEN 'wipe-users' THEN 'device-command' WHEN 'powerwash' THEN 'device-command'
    WHEN 'reboot' THEN 'device-command' ELSE 'device-status' END;
  prefix:=CASE preview.action WHEN 'annotated-location' THEN 'UPD'
    WHEN 'wipe-users' THEN 'CMD' WHEN 'powerwash' THEN 'CMD' WHEN 'reboot' THEN 'CMD' ELSE 'STS' END;
  number:=CASE preview.action WHEN 'annotated-location' THEN nextval('cc.job_number_upd')
    WHEN 'wipe-users' THEN nextval('cc.job_number_cmd') WHEN 'powerwash' THEN nextval('cc.job_number_cmd')
    WHEN 'reboot' THEN nextval('cc.job_number_cmd') ELSE nextval('cc.job_number_sts') END;
  -- Section 2.3: the header starts running, and the first batch claim sets started_at.
  INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,
    target_count,target_org_unit_paths,correlation_id,batch_size,batch_count)
  VALUES(p_job,cc.job_display_id(prefix,number),p_customer,job_kind,'devices','running',p_actor,
    preview.generation,eligible,paths,p_correlation,p_batch_size,jsonb_array_length(p_batches))
  RETURNING * INTO job;
  -- Without the detail row the B1 claim stops every batch (031 section 6.1). The header holds the batch
  -- size and the batch count.
  INSERT INTO cc.device_update_jobs(job_id,preview_id,action,confirmed_by,
    confirmer_permission_version,delegated_subject,manifest_artifact_id)
  VALUES(p_job,p_preview,preview.action,p_actor,p_version,subject,p_manifest);
  -- One pending row of cc.job_batches per batch, with its input file (section 2.2).
  INSERT INTO cc.job_batches(job_id,batch,first_item,item_count,input_artifact_id,status)
  SELECT p_job,(e->>'batch')::integer,(e->>'firstItem')::integer,(e->>'itemCount')::integer,
    e->>'inputArtifactId','pending'
    FROM jsonb_array_elements(p_batches) e;
  -- Section 2.6: the manifest row and one input row per batch.
  INSERT INTO cc.job_audit_files(job_id,role,batch,result_version,artifact_id)
    VALUES(p_job,'manifest',NULL,NULL,p_manifest);
  INSERT INTO cc.job_audit_files(job_id,role,batch,result_version,artifact_id)
  SELECT p_job,'batch-input',(e->>'batch')::integer,NULL,e->>'inputArtifactId'
    FROM jsonb_array_elements(p_batches) e;
  -- The preview link. The header counts stay as the preview sealed them.
  UPDATE cc.device_update_previews SET job_id=p_job WHERE preview_id=p_preview;
  -- One reference on each job file, so remove() refuses while the job holds it. A rollback
  -- releases the reference with the rest of the transaction.
  UPDATE cc.artifacts a SET reference_count=a.reference_count+1,job_id=p_job::text
    WHERE a.id=p_manifest OR a.id IN
      (SELECT e->>'inputArtifactId' FROM jsonb_array_elements(p_batches) e);
  PERFORM cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('jobId',p_job,'displayId',job.display_id,'batchSize',p_batch_size,
    'batchCount',job.batch_count,'targetCount',eligible,'fieldCount',
    (SELECT count(*)::integer FROM cc.device_update_target_fields f
      WHERE f.preview_id=p_preview AND f.disposition='eligible'));
END;
$$;

-- IMP-2 addendum section 3 step 3. One call writes the one import job of an Execute: the header, its
-- detail row, one pending row per job batch, the audit index rows, the preview links, and one
-- artifact reference per job file. It runs the checks of `cc.create_job_plan` over the preview list
-- (IMP-2 addendum section 2.1 and 8). The planner service reads every preview target in one order,
-- stages the files, and passes the plan here. The previews stay per action and reason, so each keeps
-- its own seal, digest, and permission check.
CREATE FUNCTION cc.create_import_job_plan(p_customer text,p_previews jsonb,p_job uuid,p_actor uuid,
  p_version integer,p_correlation uuid,p_manifest text,p_batch_size integer,p_batches jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE preview cc.device_update_previews; connection cc.google_connection; subject text;
  job cc.jobs; eligible integer; devices integer; paths text[]; bad integer; planned integer;
  file_id text; number bigint; first_generation integer;
BEGIN
  -- S2: every input holds a value of its domain, or the call rejects before any lock.
  IF p_customer IS NULL OR p_previews IS NULL OR jsonb_typeof(p_previews)<>'array' OR
    jsonb_array_length(p_previews) NOT BETWEEN 1 AND 7 OR
    p_job IS NULL OR p_actor IS NULL OR p_version IS NULL OR p_version<1 OR
    p_correlation IS NULL OR p_manifest IS NULL OR char_length(p_manifest) NOT BETWEEN 1 AND 256 OR
    p_batch_size IS NULL OR p_batch_size NOT BETWEEN 1 AND 1000 OR
    p_batches IS NULL OR jsonb_typeof(p_batches)<>'array' OR
    jsonb_array_length(p_batches) NOT BETWEEN 1 AND 100000 THEN
    RAISE EXCEPTION 'The import job plan is invalid.' USING ERRCODE='22023';
  END IF;
  -- Each preview element is a UUID, and the list repeats none.
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_previews) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'string' OR
      NOT COALESCE(pg_input_is_valid(e #>> '{}','uuid'),false);
  IF bad>0 OR (SELECT count(DISTINCT e #>> '{}') FROM jsonb_array_elements(p_previews) e)<>
      jsonb_array_length(p_previews) THEN
    RAISE EXCEPTION 'The import job plan is invalid.' USING ERRCODE='22023';
  END IF;
  -- Each plan element holds exactly the four keys of section 3 step 3, and each value is an
  -- integer or an identifier.
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_batches) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      e-ARRAY['batch','firstItem','itemCount','inputArtifactId']<>'{}'::jsonb OR
      jsonb_typeof(e->'batch') IS DISTINCT FROM 'number' OR
      NOT COALESCE(pg_input_is_valid(e->>'batch','integer'),false) OR
      jsonb_typeof(e->'firstItem') IS DISTINCT FROM 'number' OR
      NOT COALESCE(pg_input_is_valid(e->>'firstItem','integer'),false) OR
      jsonb_typeof(e->'itemCount') IS DISTINCT FROM 'number' OR
      NOT COALESCE(pg_input_is_valid(e->>'itemCount','integer'),false) OR
      jsonb_typeof(e->'inputArtifactId') IS DISTINCT FROM 'string' OR
      char_length(e->>'inputArtifactId') NOT BETWEEN 1 AND 256;
  IF bad>0 THEN
    RAISE EXCEPTION 'The import job plan is invalid.' USING ERRCODE='22023';
  END IF;
  -- S1: the preview rows lock in preview ID order. The caller already confirmed every preview, and
  -- a concurrent confirmation of one of them waits on its row.
  PERFORM 1 FROM cc.device_update_previews p
    WHERE p.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e)
    ORDER BY p.preview_id FOR UPDATE;
  -- Every listed preview belongs to this customer and holds no job yet.
  SELECT count(*) INTO bad FROM cc.device_update_previews p
    WHERE p.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e)
      AND p.customer_id=p_customer AND p.job_id IS NULL;
  IF bad<>jsonb_array_length(p_previews) THEN
    RAISE EXCEPTION 'The preview does not belong to this customer.' USING ERRCODE='22023';
  END IF;
  -- The connection row locks after the preview rows. The detail row freezes the delegated subject,
  -- so the row must exist for this customer.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  IF connection.customer_id IS DISTINCT FROM p_customer THEN
    RAISE EXCEPTION 'The Google connection does not belong to this customer.' USING ERRCODE='22023';
  END IF;
  SELECT g.delegated_subject INTO subject FROM cc.google_credentials g
    WHERE g.id=connection.credential_id AND g.customer_id=p_customer;
  IF subject IS NULL THEN
    RAISE EXCEPTION 'The Google connection holds no delegated subject.' USING ERRCODE='22023';
  END IF;
  -- The eligible targets of every preview, their OrgUnit paths, the distinct devices, and the
  -- generation that the previews froze.
  SELECT min(p.generation)::integer INTO first_generation FROM cc.device_update_previews p
    WHERE p.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e);
  SELECT count(*)::integer,
    COALESCE(array_agg(DISTINCT t.org_unit_path ORDER BY t.org_unit_path),'{}'::text[]),
    count(DISTINCT t.device_id)::integer
    INTO eligible,paths,devices
    FROM cc.device_update_preview_targets t
    WHERE t.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e)
      AND t.disposition='eligible';
  IF eligible=0 THEN
    RAISE EXCEPTION 'The preview holds no eligible target.' USING ERRCODE='22023';
  END IF;
  -- The plan covers every eligible target once, in batch order. One eligible target is one item.
  SELECT count(*) INTO bad FROM (
    SELECT (b.value->>'batch')::integer AS batch,(b.value->>'firstItem')::integer AS first_item,
      (b.value->>'itemCount')::integer AS item_count,(b.position-1)::integer AS position,
      1+COALESCE(sum((b.value->>'itemCount')::integer) OVER (ORDER BY b.position
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS expected_first
    FROM jsonb_array_elements(p_batches) WITH ORDINALITY AS b(value,position)) p
    WHERE p.batch<>p.position OR p.first_item<>p.expected_first OR
      p.item_count NOT BETWEEN 1 AND p_batch_size;
  SELECT COALESCE(sum((e->>'itemCount')::integer),0) INTO planned
    FROM jsonb_array_elements(p_batches) e;
  IF bad>0 OR planned<>eligible OR
    (SELECT count(DISTINCT e->>'inputArtifactId') FROM jsonb_array_elements(p_batches) e)<>
      jsonb_array_length(p_batches) THEN
    RAISE EXCEPTION 'The job plan does not cover the eligible targets.' USING ERRCODE='22023';
  END IF;
  -- The manifest and each batch input must be a published, live artifact, as `cc.create_job_plan`
  -- requires.
  FOR file_id IN
    SELECT f.id FROM (SELECT p_manifest AS id
      UNION ALL SELECT e->>'inputArtifactId' FROM jsonb_array_elements(p_batches) e) f
    ORDER BY f.id LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(file_id,0));
    PERFORM 1 FROM cc.artifacts a WHERE a.id=file_id AND a.publication_state='ready' AND
      NOT a.active FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The job file is not ready.' USING ERRCODE='22023';
    END IF;
  END LOOP;
  -- The header holds the one import job kind and the `CHG` prefix (IMP-2 addendum section 14 E1).
  number:=nextval('cc.job_number_chg');
  INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,
    target_count,target_org_unit_paths,correlation_id,batch_size,batch_count)
  VALUES(p_job,cc.job_display_id('CHG',number),p_customer,'device-import-apply','devices','running',
    p_actor,first_generation,eligible,paths,p_correlation,p_batch_size,
    jsonb_array_length(p_batches))
  RETURNING * INTO job;
  -- The detail row names no preview, and its device count is the distinct devices of the plan.
  INSERT INTO cc.device_update_jobs(job_id,preview_id,action,confirmed_by,
    confirmer_permission_version,delegated_subject,manifest_artifact_id,device_count)
  VALUES(p_job,NULL,'import-changes',p_actor,p_version,subject,p_manifest,devices);
  -- One pending row of cc.job_batches per batch, with its input file.
  INSERT INTO cc.job_batches(job_id,batch,first_item,item_count,input_artifact_id,status)
  SELECT p_job,(e->>'batch')::integer,(e->>'firstItem')::integer,(e->>'itemCount')::integer,
    e->>'inputArtifactId','pending'
    FROM jsonb_array_elements(p_batches) e;
  -- The manifest row and one input row per batch.
  INSERT INTO cc.job_audit_files(job_id,role,batch,result_version,artifact_id)
    VALUES(p_job,'manifest',NULL,NULL,p_manifest);
  INSERT INTO cc.job_audit_files(job_id,role,batch,result_version,artifact_id)
  SELECT p_job,'batch-input',(e->>'batch')::integer,NULL,e->>'inputArtifactId'
    FROM jsonb_array_elements(p_batches) e;
  -- Every preview of the plan holds the one job.
  UPDATE cc.device_update_previews p SET job_id=p_job
    WHERE p.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e);
  -- One reference on each job file, so remove() refuses while the job holds it.
  UPDATE cc.artifacts a SET reference_count=a.reference_count+1,job_id=p_job::text
    WHERE a.id=p_manifest OR a.id IN
      (SELECT e->>'inputArtifactId' FROM jsonb_array_elements(p_batches) e);
  PERFORM cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('jobId',p_job,'displayId',job.display_id,'batchSize',p_batch_size,
    'batchCount',job.batch_count,'targetCount',eligible,'deviceCount',devices);
END;
$$;

-- Section 3 step 4. The confirm transaction deletes the preview targets after the job is written.
-- It takes a JSON array of preview IDs, as the import link takes its list. A listed preview
-- without a job refuses the whole call before any delete. The preview header keeps its counts.
CREATE FUNCTION cc.drop_confirmed_preview_targets(p_previews jsonb) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE bad integer; removed integer;
BEGIN
  IF p_previews IS NULL OR jsonb_typeof(p_previews)<>'array' OR
    jsonb_array_length(p_previews)>1000 THEN
    RAISE EXCEPTION 'The confirmed preview list is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_previews) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'string' OR
      NOT COALESCE(pg_input_is_valid(e #>> '{}','uuid'),false);
  IF bad>0 THEN
    RAISE EXCEPTION 'The confirmed preview list is invalid.' USING ERRCODE='22023';
  END IF;
  -- Every listed preview exists and holds a job. The check reads before the first delete, so a
  -- refused call changes nothing.
  SELECT count(*) INTO bad FROM
    (SELECT DISTINCT (e #>> '{}')::uuid AS preview_id FROM jsonb_array_elements(p_previews) e) l
    WHERE NOT EXISTS(SELECT 1 FROM cc.device_update_previews p
      WHERE p.preview_id=l.preview_id AND p.job_id IS NOT NULL);
  IF bad>0 THEN
    RAISE EXCEPTION 'Every listed preview requires a job.' USING ERRCODE='22023';
  END IF;
  -- The field rows delete first, then the target rows. The header and its counts stay.
  DELETE FROM cc.device_update_target_fields f
    WHERE f.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e);
  DELETE FROM cc.device_update_preview_targets t
    WHERE t.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e);
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;

REVOKE ALL ON FUNCTION cc.create_job_plan(text,uuid,uuid,uuid,integer,uuid,text,integer,jsonb),
  cc.create_import_job_plan(text,jsonb,uuid,uuid,integer,uuid,text,integer,jsonb),
  cc.drop_confirmed_preview_targets(jsonb) FROM PUBLIC;