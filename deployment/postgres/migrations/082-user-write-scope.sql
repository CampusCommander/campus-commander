-- OU access S2-B7. User values and categories open to people with OrgUnit coverage. Replace the
-- six user write gates with coverage in place of grants, add the value scope-revision check,
-- move the category name to its own column, and give schema managers whole-domain holder counts.
-- The district branch of `cc.asset_coverage` stays, so a person with district grants keeps each
-- write.

-- SC17: the category name leaves the path column. A category name in `target_org_unit_paths`
-- can match an OrgUnit scope path. Only a `userSchemaChange` job holds a scope name.
ALTER TABLE cc.jobs
  ADD COLUMN scope_name text
    CHECK(scope_name IS NULL OR (type='userSchemaChange' AND char_length(scope_name) BETWEEN 1 AND 200));

-- S2 design 3.2 item 6: the schema-manage gate needs a coverage and no path (B5). The enabled
-- person and the version are tested in an earlier statement, because `cc.asset_coverage` raises
-- 42501 for an old version.
CREATE OR REPLACE FUNCTION cc.user_schema_manager(p_actor uuid,p_version integer) RETURNS cc.google_connection
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; coverage text;
BEGIN
  SELECT * INTO connection FROM cc.google_connection WHERE singleton;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'User schema manage authority is required.' USING ERRCODE='42501';
  END IF;
  coverage:=cc.asset_coverage(p_actor,p_version,'users:schema-manage');
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
    RAISE EXCEPTION 'User schema manage authority is required.' USING ERRCODE='42501';
  END IF;
  RETURN connection;
END;
$$;

-- S2 design 3.2 items 3 and 4: the value write gate takes coverage of `users:write`.
CREATE OR REPLACE FUNCTION cc.user_attribute_writer(p_actor uuid,p_version integer) RETURNS cc.google_connection
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; coverage text;
BEGIN
  SELECT * INTO connection FROM cc.google_connection WHERE singleton;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'User write authority is required.' USING ERRCODE='42501';
  END IF;
  coverage:=cc.asset_coverage(p_actor,p_version,'users:write');
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
    RAISE EXCEPTION 'User write authority is required.' USING ERRCODE='42501';
  END IF;
  RETURN connection;
END;
$$;

-- S2 design 3.3 items 9 and 10 and card section 7: the value preview base calls the three-argument
-- projection with the coverage of `users:read`, so a scoped person gets scoped holder counts.
CREATE OR REPLACE FUNCTION cc.read_user_value_preview_base(p_actor uuid,p_version integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; coverage text;
BEGIN
  connection:=cc.user_attribute_writer(p_actor,p_version);
  IF connection.customer_id IS NULL THEN RETURN NULL; END IF;
  coverage:=cc.asset_coverage(p_actor,p_version,'users:read');
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
    RAISE EXCEPTION 'User read authority is required.' USING ERRCODE='42501';
  END IF;
  RETURN cc.user_attribute_categories_projection(connection.customer_id,p_actor,coverage)||
    jsonb_build_object('customerId',connection.customer_id,'generation',connection.generation);
END;
$$;

-- Card section 7 holder-count ruling: a schema manager covers the whole domain, so a category
-- change reaches every user. A person with coverage all or scoped of `users:schema-manage` gets
-- whole-domain holder counts. Every other person keeps the scoped counts of S1.
CREATE OR REPLACE FUNCTION cc.read_user_attribute_categories(p_actor uuid,p_version integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; coverage text; manager text;
BEGIN
  connection:=cc.entity_job_reader(p_actor,p_version,'user');
  IF connection.customer_id IS NULL THEN RETURN NULL; END IF;
  manager:=cc.asset_coverage(p_actor,p_version,'users:schema-manage');
  IF COALESCE(manager IN ('all','scoped'),false) IS TRUE THEN
    RETURN cc.user_attribute_categories_projection(connection.customer_id);
  END IF;
  coverage:=cc.asset_coverage(p_actor,p_version,'users:read');
  RETURN cc.user_attribute_categories_projection(connection.customer_id,p_actor,coverage);
END;
$$;

-- S2 design 3.3 item 6: the value confirmation stores the scope revision beside the permission
-- version. Current authority comes first, then the scope revision, then the frozen permission
-- version, as in S2-B4. A user gate answers `forbidden`.
CREATE OR REPLACE FUNCTION cc.begin_user_value_confirm(p_actor uuid,p_version integer,p_customer text,
  p_generation integer,p_job uuid,p_preview jsonb,p_digest_matches boolean,p_conflict boolean,
  p_has_eligible boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; category cc.user_attribute_categories; existing cc.jobs;
  etag_row record; bad integer; coverage text;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_generation IS NULL OR
      p_job IS NULL OR p_digest_matches IS NULL OR p_conflict IS NULL OR p_has_eligible IS NULL OR
      p_version<1 OR p_generation<1 OR
      jsonb_typeof(p_preview) IS DISTINCT FROM 'object' OR
      COALESCE(pg_input_is_valid(p_preview->>'createdBy','uuid'),false) IS NOT TRUE OR
      jsonb_typeof(p_preview->'permissionVersion') IS DISTINCT FROM 'number' OR
      COALESCE(p_preview->>'permissionVersion','') !~ '^[0-9]+$' OR
      (p_preview->>'permissionVersion')::integer<1 OR
      jsonb_typeof(p_preview->'scopeRevision') IS DISTINCT FROM 'number' OR
      COALESCE(p_preview->>'scopeRevision','') !~ '^[0-9]{1,9}$' OR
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
  -- Current authority comes before the scope revision and the frozen version. A selection preview
  -- needs `users:bulk-actions` beside `users:write` (Ruling 1, guard G9).
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  coverage:=cc.asset_coverage(p_actor,p_version,'users:write');
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  IF p_preview->>'source'='selection' THEN
    coverage:=cc.asset_coverage(p_actor,p_version,'users:bulk-actions');
    IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
      RETURN jsonb_build_object('outcome','forbidden');
    END IF;
  END IF;
  -- S2-B4 order: an access save raises both numbers, so a scope change answers `scope-changed`
  -- and never hides behind the frozen permission version.
  IF (SELECT p.scope_revision FROM cc.application_principals p WHERE p.id=p_actor)
      IS DISTINCT FROM (p_preview->>'scopeRevision')::integer THEN
    RETURN jsonb_build_object('outcome','scope-changed');
  END IF;
  IF (p_preview->>'permissionVersion')::integer<>p_version THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- A preview that holds a job never creates another one (Ruling 7). The job ID is a name-based
  -- UUID of the preview ID, so a replay or a concurrent confirm reads this row.
  SELECT * INTO existing FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.type='userAttributeUpdate';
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
      WHERE c.customer_id=p_customer AND c.schema_name=etag_row.value->>'schemaName' AND
        c.removed_at IS NULL;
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

-- The value finish keeps its signature. The access lock of the begin call holds until the commit,
-- so no save changes the revision between the two calls. The two value actions take coverage.
CREATE OR REPLACE FUNCTION cc.finish_user_value_confirm(p_actor uuid,p_version integer,p_customer text,
  p_job uuid,p_bulk boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; coverage text;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
      p_bulk IS NULL OR p_version<1 THEN
    RAISE EXCEPTION 'The value preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.type='userAttributeUpdate';
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The value job does not exist.' USING ERRCODE='22023';
  END IF;
  -- The principal row locks FOR KEY SHARE here too, as `cc.create_job` locks it.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'User write authority is required.' USING ERRCODE='42501';
  END IF;
  coverage:=cc.asset_coverage(p_actor,p_version,'users:write');
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
    RAISE EXCEPTION 'User write authority is required.' USING ERRCODE='42501';
  END IF;
  IF p_bulk THEN
    coverage:=cc.asset_coverage(p_actor,p_version,'users:bulk-actions');
    IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
      RAISE EXCEPTION 'User write authority is required.' USING ERRCODE='42501';
    END IF;
  END IF;
  RETURN jsonb_build_object('outcome','finished','jobId',job.job_id);
END;
$$;

-- S2 design 3.2 item 6: the category gate takes a coverage of `users:schema-manage` and no path.
CREATE OR REPLACE FUNCTION cc.begin_user_category_confirm(p_actor uuid,p_version integer,p_customer text,
  p_generation integer,p_job uuid,p_plan jsonb,p_digest_matches boolean,p_phrase_matches boolean)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; category cc.user_attribute_categories; existing cc.jobs;
  now_at timestamptz; coverage text;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_generation IS NULL OR
      p_job IS NULL OR p_digest_matches IS NULL OR p_phrase_matches IS NULL OR
      p_version<1 OR p_generation<1 OR
      jsonb_typeof(p_plan) IS DISTINCT FROM 'object' OR
      COALESCE(pg_input_is_valid(p_plan->>'createdBy','uuid'),false) IS NOT TRUE OR
      jsonb_typeof(p_plan->'permissionVersion') IS DISTINCT FROM 'number' OR
      COALESCE(p_plan->>'permissionVersion','') !~ '^[0-9]+$' OR
      COALESCE(p_plan->>'action','') NOT IN ('create-category','edit-category','delete-category') OR
      jsonb_typeof(p_plan->'expiresAt') IS DISTINCT FROM 'string' OR
      NOT pg_input_is_valid(p_plan->>'expiresAt','timestamptz') OR
      ((p_plan->>'action'='create-category') IS DISTINCT FROM
        (p_plan->'schemaId' IS NULL OR p_plan->'schemaId'='null'::jsonb)) OR
      ((p_plan->>'action'='create-category') IS DISTINCT FROM
        (p_plan->'baseEtag' IS NULL OR p_plan->'baseEtag'='null'::jsonb)) OR
      (p_plan->>'schemaId' IS NOT NULL AND p_plan->'schemaId'<>'null'::jsonb AND
        (jsonb_typeof(p_plan->'schemaId')<>'string' OR char_length(p_plan->>'schemaId') NOT BETWEEN 1 AND 200)) OR
      (p_plan->'baseEtag' IS NOT NULL AND p_plan->'baseEtag'<>'null'::jsonb AND
        (jsonb_typeof(p_plan->'baseEtag')<>'string' OR char_length(p_plan->>'baseEtag') NOT BETWEEN 1 AND 1024)) THEN
    RAISE EXCEPTION 'The category plan confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, before any row lock. It is the lock of the released
  -- confirmation, so the category writers of both paths serialize.
  PERFORM pg_advisory_xact_lock(7240173008);
  -- The creator check comes before every other answer, as the released function reads its plan row
  -- to its creator only (guard G13).
  IF (p_plan->>'createdBy')::uuid<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- Current authority and the frozen permission version come before the existing receipt, so a
  -- revoked coverage never receives the receipt of a job it no longer may see.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  coverage:=cc.asset_coverage(p_actor,p_version,'users:schema-manage');
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  IF (p_plan->>'permissionVersion')::integer<>p_version THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- A plan that holds a job never creates another one (Ruling 8). The job ID is a name-based UUID
  -- of the plan ID, so a replay or a concurrent confirm reads this row.
  SELECT * INTO existing FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.type='userSchemaChange';
  IF existing.job_id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','existing','jobId',existing.job_id,
      'displayId',existing.display_id);
  END IF;
  IF (p_plan->>'expiresAt')::timestamptz<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','plan-expired','expiresAt',p_plan->>'expiresAt');
  END IF;
  IF p_digest_matches IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','plan-changed');
  END IF;
  IF p_phrase_matches IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','phrase-mismatch');
  END IF;
  -- B section 6.2: the plan froze a cached etag, and the confirm compares the cache again. A
  -- category that changed or vanished answers category-changed before any job exists (guard G14).
  IF p_plan->>'action'<>'create-category' THEN
    -- The category set lock serializes the lookup with a whole-set replacement.
    PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
    SELECT * INTO category FROM cc.user_attribute_categories c
      WHERE c.customer_id=p_customer AND c.schema_id=p_plan->>'schemaId' AND
        c.removed_at IS NULL FOR SHARE;
    IF category.schema_id IS NULL OR category.etag IS DISTINCT FROM p_plan->>'baseEtag' THEN
      RETURN jsonb_build_object('outcome','category-changed');
    END IF;
  END IF;
  -- The connection row locks after the category row and before the job row of `cc.create_job`.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  IF connection.customer_id IS DISTINCT FROM p_customer OR
      connection.generation<>p_generation THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  now_at:=clock_timestamp();
  RETURN jsonb_build_object('outcome','ready','generation',connection.generation,
    'checkedAt',to_char(now_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
END;
$$;

-- SC17: the category name is written to `cc.jobs.scope_name`, and the four-argument form leaves.
DROP FUNCTION cc.finish_user_category_confirm(uuid,integer,text,uuid);

CREATE FUNCTION cc.finish_user_category_confirm(p_actor uuid,p_version integer,p_customer text,
  p_job uuid,p_scope_name text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; coverage text;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
      p_scope_name IS NULL OR p_version<1 OR
      char_length(p_scope_name) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'The category plan confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.type='userSchemaChange';
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The category job does not exist.' USING ERRCODE='22023';
  END IF;
  -- The principal row locks FOR KEY SHARE here too, as `cc.create_job` locks it.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'User schema manage authority is required.' USING ERRCODE='42501';
  END IF;
  coverage:=cc.asset_coverage(p_actor,p_version,'users:schema-manage');
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
    RAISE EXCEPTION 'User schema manage authority is required.' USING ERRCODE='42501';
  END IF;
  -- SC17: the category name leaves the path column. The category table reads this column.
  UPDATE cc.jobs SET scope_name=p_scope_name WHERE job_id=p_job AND customer_id=p_customer;
  RETURN jsonb_build_object('outcome','finished','jobId',job.job_id);
END;
$$;

-- Every replaced or new function keeps its grant and has no PUBLIC EXECUTE. The four-argument
-- `finish_user_category_confirm` left above, so it is not in the list.
REVOKE ALL ON FUNCTION
  cc.user_schema_manager(uuid,integer),
  cc.user_attribute_writer(uuid,integer),
  cc.read_user_value_preview_base(uuid,integer),
  cc.read_user_attribute_categories(uuid,integer),
  cc.begin_user_value_confirm(uuid,integer,text,integer,uuid,jsonb,boolean,boolean,boolean),
  cc.finish_user_value_confirm(uuid,integer,text,uuid,boolean),
  cc.begin_user_category_confirm(uuid,integer,text,integer,uuid,jsonb,boolean,boolean),
  cc.finish_user_category_confirm(uuid,integer,text,uuid,text)
FROM PUBLIC;