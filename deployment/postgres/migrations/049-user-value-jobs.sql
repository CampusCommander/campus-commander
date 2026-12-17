-- The value write family of the job execution design (sections 2.3, 4.6, 5.3 to 5.6, 6.2, 7.1 to
-- 7.3, 8, 10, 12, and 14 slice 8b). This file adds the value job type of the job model, the cache
-- step of that type, and the two halves of its confirmation.
--
-- The owner rules that frame this file: every job type follows one execution pattern, all job data
-- travels in files, and PostgreSQL holds job metadata and execution state only. A preview therefore
-- stores no row. The API writes the preview as files under `previews/{previewId}/` (Ruling 3), and
-- the confirm functions below read the values that the API passes from that summary file.
--
-- Conventions follow 040, 042, 043, 044, and 048: SECURITY DEFINER with the fixed search path,
-- a fence on p_customer before every other read, and errors that raise SQLSTATE 22023.
-- No table, column, or function holds an entity value or a file body (design 4.3, and the owner's
-- per-row rule of design section 1).

-- 1. Ruling 1 and guard G16. One family type on the job model. The grants stay those of today's
-- value route (owner answer 5): the start action is `users:write`, the cancel action is
-- `jobs:manage` for the requester or a holder, and a null `coverage_action` keeps the grant test of
-- `cc.create_job` (043:77-89). The kind, the display prefix, and the number sequence are those of
-- the released value job (027:13, 028:525-533), so the job list and the display ID rule stay as
-- they are.
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action)
  VALUES('userAttributeUpdate','user-attribute-update','user','UAT','cc.job_number_uat',
    ARRAY['users:write'],'jobs:manage',NULL);
DO $$
BEGIN
  IF (SELECT count(*) FROM cc.job_type_kinds k WHERE k.type='userAttributeUpdate' AND
      k.kind='user-attribute-update' AND k.entity_type='user' AND k.display_prefix='UAT' AND
      k.number_sequence='cc.job_number_uat'::regclass AND k.cancel_permission='jobs:manage' AND
      k.start_permissions=ARRAY['users:write'] AND k.coverage_action IS NULL)<>1 THEN
    RAISE EXCEPTION 'The value job type row is missing.';
  END IF;
END;
$$;

-- 1b. The value preview base of B section 10 under the write gate: the stored category set with
-- the customer and generation that a preview freezes. It is the old preview-base body under its
-- own name, following `cc.read_category_plan_base` (048:109-118), so no removed preview-route
-- function name stays in the API.
CREATE FUNCTION cc.read_user_value_preview_base(p_actor uuid,p_version integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection;
BEGIN
  connection:=cc.user_attribute_writer(p_actor,p_version);
  IF connection.customer_id IS NULL THEN RETURN NULL; END IF;
  RETURN cc.user_attribute_categories_projection(connection.customer_id)||
    jsonb_build_object('customerId',connection.customer_id,'generation',connection.generation);
END;
$$;

-- 2. Design 6.2 step 2b, owner decision E, Ruling 5, and guard G8. One call applies the verified
-- users of one batch of a value job to the EntityCache. It is the only writer of this family: no
-- other step of the type writes `cc.users`, and no step writes a preview row (Ruling 3).
--
-- Lock order follows `cc.apply_user_category_job` (048): the customer fence, the job row, the
-- execution row, the terminal refusal, then the user rows in ID order. A 404 success removes no
-- user (Ruling 5). The covered-key replacement and the `custom_schemas_changed_at` rule copy
-- `mig/029-user-attribute-jobs.sql:380-402` without any preview row write.
CREATE FUNCTION cc.apply_user_attribute_job_values(p_customer text,p_execution uuid,p_batch integer,
  p_entities jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; job_key uuid; entity_row record;
  user_key text; observed_at timestamptz; observed_json jsonb; covered text[];
  changed jsonb:='[]'::jsonb; accepted integer; bad integer;
BEGIN
  -- Every element holds one verified user of the batch, or the call rejects before any lock:
  --   {"userId":"...","observed":{...}|null,"observedAt":"<timestamp>","covered":["..."]}
  IF p_customer IS NULL OR p_execution IS NULL OR p_batch IS NULL OR p_batch<0 OR
      jsonb_typeof(p_entities) IS DISTINCT FROM 'array' OR
      jsonb_array_length(p_entities)>1000 THEN
    RAISE EXCEPTION 'The value job values are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_entities) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      COALESCE(e->>'userId','') !~ '^[A-Za-z0-9_-]{1,128}$' OR
      (e->'observed' IS NOT NULL AND e->'observed'<>'null'::jsonb AND
        jsonb_typeof(e->'observed')<>'object') OR
      jsonb_typeof(e->'observedAt') IS DISTINCT FROM 'string' OR
      NOT pg_input_is_valid(e->>'observedAt','timestamptz') OR
      jsonb_typeof(e->'covered') IS DISTINCT FROM 'array' OR
      jsonb_array_length(e->'covered')>100;
  IF bad>0 OR
      (SELECT count(DISTINCT e->>'userId') FROM jsonb_array_elements(p_entities) e)
      <>jsonb_array_length(p_entities) THEN
    RAISE EXCEPTION 'The value job values are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_entities) e,
      jsonb_array_elements(e->'covered') c
    WHERE jsonb_typeof(c) IS DISTINCT FROM 'string' OR
      COALESCE(c#>>'{}','') !~ '^[A-Za-z0-9_-]{1,200}$';
  IF bad>0 OR (SELECT count(*) FROM jsonb_array_elements(p_entities) e,
      jsonb_array_elements(e->'covered') c) <>
      (SELECT count(DISTINCT (e->>'userId',c#>>'{}')) FROM jsonb_array_elements(p_entities) e,
        jsonb_array_elements(e->'covered') c) THEN
    RAISE EXCEPTION 'The value job values are invalid.' USING ERRCODE='22023';
  END IF;
  -- The customer fence, the job fence, and the type fence are the first read (guard G8).
  SELECT e.job_id INTO job_key FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
    WHERE e.execution_id=p_execution AND j.customer_id=p_customer
      AND j.type='userAttributeUpdate';
  IF job_key IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  -- The job row locks first, then the execution row.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job_key FOR UPDATE;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.execution_id=p_execution
    AND e.job_id=job_key FOR UPDATE;
  IF execution.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RAISE EXCEPTION 'The job execution has ended.' USING ERRCODE='22023';
  END IF;
  -- The category set lock of `cc.apply_user_category_job` (048:193) serializes this user cache write
  -- with the category cache transitions of the same customer.
  PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
  -- The user rows lock in ID order, as `cc.upsert_users` and the released settlement do.
  PERFORM 1 FROM cc.users u WHERE u.customer_id=p_customer AND u.user_id IN (
      SELECT e->>'userId' FROM jsonb_array_elements(p_entities) e) ORDER BY u.user_id FOR UPDATE;
  FOR entity_row IN SELECT value FROM jsonb_array_elements(p_entities) LOOP
    user_key:=entity_row.value->>'userId';
    observed_at:=(entity_row.value->>'observedAt')::timestamptz;
    observed_json:=entity_row.value->'observed';
    IF jsonb_typeof(observed_json)='object' THEN
      covered:=ARRAY(SELECT jsonb_array_elements_text(entity_row.value->'covered') ORDER BY 1);
      UPDATE cc.users u SET
          custom_schemas=(u.custom_schemas-COALESCE(covered,'{}'::text[]))||observed_json,
          custom_schemas_changed_at=observed_at
        WHERE u.customer_id=p_customer AND u.user_id=user_key AND
          u.last_entity_sync<=observed_at AND
          (u.custom_schemas_changed_at IS NULL OR u.custom_schemas_changed_at<=observed_at) AND
          u.custom_schemas IS DISTINCT FROM
            (u.custom_schemas-COALESCE(covered,'{}'::text[]))||observed_json;
      GET DIAGNOSTICS accepted=ROW_COUNT;
      IF accepted>0 THEN changed:=changed||jsonb_build_array(user_key); END IF;
      -- The freshness write of an accepted observation that changed no value stays apart from the
      -- data-change publication, as in the released settlement.
      UPDATE cc.users u SET custom_schemas_changed_at=observed_at
        WHERE u.customer_id=p_customer AND u.user_id=user_key AND
          u.last_entity_sync<=observed_at AND
          (u.custom_schemas_changed_at IS NULL OR u.custom_schemas_changed_at<observed_at);
    END IF;
  END LOOP;
  -- One progress publication of this batch. It names no entity, because the relay publishes device
  -- IDs only (B4).
  PERFORM cc.record_job_change(job.job_id,false);
  RETURN jsonb_build_object('applied',jsonb_array_length(p_entities),'changed',changed);
END;
$$;

-- 3. Design 8 step 9 and Ruling 7. The first half of the confirmation. It holds the preview file
-- values in `p_preview` and keeps the order and the answers of `cc.confirm_user_attribute_preview`
-- (028:456-525) without the preview row and the job insert. The API computes the three answers from
-- the summary file and passes them here, as 8a passes the digest and phrase answers (B5, Ruling 3).
CREATE FUNCTION cc.begin_user_value_confirm(p_actor uuid,p_version integer,p_customer text,
  p_generation integer,p_job uuid,p_preview jsonb,p_digest_matches boolean,p_conflict boolean,
  p_has_eligible boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; category cc.user_attribute_categories; existing cc.jobs;
  etag_row record; bad integer;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_generation IS NULL OR
      p_job IS NULL OR p_digest_matches IS NULL OR p_conflict IS NULL OR p_has_eligible IS NULL OR
      p_version<1 OR p_generation<1 OR
      jsonb_typeof(p_preview) IS DISTINCT FROM 'object' OR
      COALESCE(pg_input_is_valid(p_preview->>'createdBy','uuid'),false) IS NOT TRUE OR
      jsonb_typeof(p_preview->'permissionVersion') IS DISTINCT FROM 'number' OR
      COALESCE(p_preview->>'permissionVersion','') !~ '^[0-9]+$' OR
      (p_preview->>'permissionVersion')::integer<1 OR
      COALESCE(p_preview->>'source','') NOT IN ('selection','edit-list') OR
      jsonb_typeof(p_preview->'expiresAt') IS DISTINCT FROM 'string' OR
      NOT pg_input_is_valid(p_preview->>'expiresAt','timestamptz') OR
      jsonb_typeof(p_preview->'etags') IS DISTINCT FROM 'array' OR
      jsonb_array_length(p_preview->'etags')>100 THEN
    RAISE EXCEPTION 'The value preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_preview->'etags') e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      COALESCE(e->>'schemaName','') !~ '^[A-Za-z0-9_-]{1,200}$' OR
      COALESCE(e->>'etag','')='' OR char_length(e->>'etag')>200;
  IF bad>0 OR
      (SELECT count(DISTINCT e->>'schemaName') FROM jsonb_array_elements(p_preview->'etags') e)
      <>jsonb_array_length(p_preview->'etags') THEN
    RAISE EXCEPTION 'The value preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, before any row lock. It is the lock of the released
  -- confirmation, so the value writers of both paths serialize.
  PERFORM pg_advisory_xact_lock(7240173008);
  -- The creator check comes before every other answer, as the released function reads its preview
  -- row to its creator only (guard G12).
  IF (p_preview->>'createdBy')::uuid<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- Current authority and the frozen permission version come before the existing receipt, so a
  -- revoked grant never receives the receipt of a job it no longer may see. A selection preview
  -- needs `users:bulk-actions` beside `users:write` (Ruling 1, guard G9).
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='users:write' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) OR
    (p_preview->>'source'='selection' AND NOT EXISTS(SELECT 1 FROM cc.application_grants g
      WHERE g.principal_id=p_actor AND g.action='users:bulk-actions' AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  IF (p_preview->>'permissionVersion')::integer<>p_version THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- A preview that holds a job never creates another one (Ruling 7). The job ID is a name-based
  -- UUID of the preview ID, so a replay or a concurrent confirm reads this row.
  SELECT * INTO existing FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.type='userAttributeUpdate';
  IF existing.job_id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','existing','jobId',existing.job_id,
      'displayId',existing.display_id);
  END IF;
  IF (p_preview->>'expiresAt')::timestamptz<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',p_preview->>'expiresAt');
  END IF;
  -- The three summary answers keep today's order: digest, conflict, then eligible count (B5,
  -- Ruling 3). They come before the category and connection locks, as in 028:484-501.
  IF p_digest_matches IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','preview-changed');
  END IF;
  IF p_conflict IS TRUE THEN
    RETURN jsonb_build_object('outcome','preview-conflict');
  END IF;
  IF p_has_eligible IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','nothing-to-update');
  END IF;
  -- B section 6.2: the preview froze each category etag, and the confirm compares the cache again.
  -- The customer category-set lock serializes this reread with the whole-set replacement (021,
  -- 026). Without it, a waiting lookup skips a tuple that the replacement deleted instead of
  -- observing its replacement. The global access lock came first, as rule G requires.
  PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
  -- The connection row locks after the preview row and before the job rows.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  -- Every blocking wait is behind us. A preview that reached its deadline during one of those
  -- waits refuses here, before any job exists.
  IF (p_preview->>'expiresAt')::timestamptz<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',p_preview->>'expiresAt');
  END IF;
  -- A category that changed or vanished answers category-changed before any job exists.
  FOR etag_row IN SELECT * FROM jsonb_array_elements(p_preview->'etags') e LOOP
    SELECT * INTO category FROM cc.user_attribute_categories c
      WHERE c.customer_id=p_customer AND c.schema_name=etag_row.value->>'schemaName';
    IF category.schema_id IS NULL OR category.etag IS DISTINCT FROM etag_row.value->>'etag' THEN
      RETURN jsonb_build_object('outcome','category-changed');
    END IF;
  END LOOP;
  IF connection.customer_id IS DISTINCT FROM p_customer OR
      connection.generation<>p_generation THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  RETURN jsonb_build_object('outcome','ready','generation',connection.generation,
    'checkedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
END;
$$;

-- 4. Ruling 7 and guard G10. The second half of the confirmation. It repeats the enabled, the
-- permission version, the `users:write` check, and the `users:bulk-actions` check of a selection
-- preview after the last lock of `cc.create_job`, so a grant revoked during the wait refuses the
-- confirmation. A refusal raises, so the transaction keeps no job row and no file.
CREATE FUNCTION cc.finish_user_value_confirm(p_actor uuid,p_version integer,p_customer text,
  p_job uuid,p_bulk boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
      p_bulk IS NULL OR p_version<1 THEN
    RAISE EXCEPTION 'The value preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.type='userAttributeUpdate';
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The value job does not exist.' USING ERRCODE='22023';
  END IF;
  -- The principal row locks FOR KEY SHARE here too, as `cc.create_job` locks it.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='users:write' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) OR
    (p_bulk AND NOT EXISTS(SELECT 1 FROM cc.application_grants g
      WHERE g.principal_id=p_actor AND g.action='users:bulk-actions' AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))) THEN
    RAISE EXCEPTION 'User write authority is required.' USING ERRCODE='42501';
  END IF;
  RETURN jsonb_build_object('outcome','finished','jobId',job.job_id);
END;
$$;

REVOKE ALL ON FUNCTION
  cc.read_user_value_preview_base(uuid,integer),
  cc.apply_user_attribute_job_values(text,uuid,integer,jsonb),
  cc.begin_user_value_confirm(uuid,integer,text,integer,uuid,jsonb,boolean,boolean,boolean),
  cc.finish_user_value_confirm(uuid,integer,text,uuid,boolean) FROM PUBLIC;