-- The User schema sync job type of the owner-approved job execution pattern (design 7.2 row
-- `userSchemaSync`, slice 7 card 7c2).
--
-- The listing travels in files under the job root, so no table holds a job entity ID or value. The
-- apply function refuses an older read, a changed connection, and a changed cache baseline before
-- it writes, takes the category set lock of 021, and replaces the whole cached set through
-- `cc.store_user_attribute_categories`. The accepted decision row holds only the job read time
-- and the cache baseline fingerprint, so a lost SQL answer replays without holding category data.
-- The category confirm takes the same advisory lock, so a whole-set replacement between its fence
-- and its category lookup never refuses an unchanged set (folded follow-up `t_db9e2750`). The job
-- type row joins `cc.job_type_kinds`; `cc.create_job` and `cc.request_job_execution_cancel` are not
-- replaced.

-- Ruling 1. The kind, prefix, and entity type follow the released refresh job, so the job list,
-- the cancel, and the purge behave as they do today. `coverage_action` admits a reader of
-- `users:read` with `all` or `scoped` coverage, the same gate as the category read routes.
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action,coverage_any_actions)
  VALUES('userSchemaSync','inventory-refresh','user','REF','cc.job_number_ref',
    ARRAY['users:read'],'jobs:manage','users:read',NULL);

-- The fingerprint of the whole cached category set for one customer. The worker reads it with the
-- cached rows, passes it back as the apply baseline, and the apply compares it after the category
-- set lock. Length prefixes keep two different sets from sharing one text.
CREATE FUNCTION cc.user_attribute_category_fingerprint(p_customer text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT encode(sha256(convert_to(COALESCE(
    (SELECT string_agg(
        octet_length(c.schema_id)::text||':'||c.schema_id||'|'||
        octet_length(c.schema_name)::text||':'||c.schema_name||'|'||
        octet_length(c.display_name)::text||':'||c.display_name||'|'||
        CASE WHEN c.etag IS NULL THEN 'n'
          ELSE 's'||octet_length(c.etag)::text||':'||c.etag END||'|'||
        octet_length(c.fields::text)::text||':'||c.fields::text||';',
        '' ORDER BY c.schema_id)
      FROM cc.user_attribute_categories c WHERE c.customer_id=p_customer),''),'UTF8')),'hex');
$$;
REVOKE ALL ON FUNCTION cc.user_attribute_category_fingerprint(text) FROM PUBLIC;

-- The accepted decision of one user schema sync job read. It holds permitted metadata only: the
-- job, the listing read time, the customer, and the baseline fingerprint the apply accepted. The
-- changed field evidence stays in job files.
CREATE TABLE cc.user_schema_sync_applies (
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL,
  customer_id text NOT NULL,
  baseline_fingerprint text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (job_id, read_at)
);
REVOKE ALL ON TABLE cc.user_schema_sync_applies FROM PUBLIC;

-- Applies one complete user schema category listing. The worker passes the database read time that
-- it stamped before the Google call and the cache fingerprint it computed with the diff. The
-- argument list follows `cc.apply_org_unit_sync`: the customer, the job, the categories, the read
-- time, and the baseline fingerprint.
--   * The fence checks the customer, the job row, and the type before every other data read.
--   * A replaced connection raises the 008 `credential-changed` refusal and writes nothing.
--   * An accepted decision of the same job and read time replays before any newer read can hide
--     it, and writes nothing.
--   * The category set lock serializes the write with the category confirm and the CAT jobs.
--   * A listing older than the newest stored read time changes nothing and answers applied false.
--     The stored read time is the newest of the state row and every category row, because a CAT
--     write stamps only its row.
--   * A baseline fingerprint that differs from the current set changes nothing and answers
--     applied false with baselineChanged true, so the worker recomputes the diff.
--   * Otherwise the whole set replaces the cache with the listing read time, the accepted
--     decision is recorded, and the answer carries the accepted baseline fingerprint.
CREATE FUNCTION cc.apply_user_schema_sync(p_customer text,p_job uuid,p_categories jsonb,
  p_read_at timestamptz,p_baseline_fingerprint text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; stored_read timestamptz; prior cc.user_schema_sync_applies;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_categories IS NULL OR p_read_at IS NULL OR
      p_baseline_fingerprint IS NULL OR
      jsonb_typeof(p_categories) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'The user schema sync request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, as cc.apply_org_unit_sync takes it. The job fence
  -- is the first data read; a missing job of this customer and a job of another type refuse before
  -- any other read or write.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF NOT FOUND OR job.type IS DISTINCT FROM 'userSchemaSync' THEN
    RAISE EXCEPTION 'The user schema sync job does not exist.' USING ERRCODE='22023';
  END IF;
  -- The lock order of cc.publish_org_units: the principal row, then the connection row.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=job.requested_by FOR KEY SHARE;
  PERFORM cc.google_current_generation(p_customer,job.generation);
  -- Replay the accepted decision of this job read before any newer read can hide it.
  SELECT * INTO prior FROM cc.user_schema_sync_applies a
    WHERE a.job_id=p_job AND a.read_at=p_read_at AND a.customer_id=p_customer;
  IF FOUND THEN
    RETURN jsonb_build_object('applied',true,
      'baselineFingerprint',prior.baseline_fingerprint);
  END IF;
  -- The category set lock of 021:187 in the lock order of cc.apply_user_category_job.
  PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
  -- The newest stored read time of the state row and of every category row. A CAT write stamps
  -- only its row, so a listing taken before that write must not remove or revert the category.
  SELECT GREATEST(
    COALESCE((SELECT s.read_at FROM cc.user_attribute_category_state s
      WHERE s.customer_id=p_customer),'-infinity'::timestamptz),
    COALESCE((SELECT max(c.read_at) FROM cc.user_attribute_categories c
      WHERE c.customer_id=p_customer),'-infinity'::timestamptz)
  ) INTO stored_read;
  IF p_read_at<stored_read THEN
    RETURN jsonb_build_object('applied',false);
  END IF;
  -- Bind the accepted write to the cache baseline that the worker diffed against.
  IF p_baseline_fingerprint IS DISTINCT FROM
      cc.user_attribute_category_fingerprint(p_customer) THEN
    RETURN jsonb_build_object('applied',false,'baselineChanged',true);
  END IF;
  PERFORM cc.store_user_attribute_categories(p_customer,p_categories,p_read_at);
  INSERT INTO cc.user_schema_sync_applies(job_id,read_at,customer_id,baseline_fingerprint)
    VALUES(p_job,p_read_at,p_customer,p_baseline_fingerprint);
  RETURN jsonb_build_object('applied',true,
    'baselineFingerprint',p_baseline_fingerprint);
END;
$$;
REVOKE ALL ON FUNCTION cc.apply_user_schema_sync(text,uuid,jsonb,timestamptz,text) FROM PUBLIC;

-- Folded follow-up t_db9e2750. The body of `cc.begin_user_category_confirm` from 048:236-319 with
-- the category set lock ahead of the category lookup. The global access lock is already held, and
-- `cc.apply_user_schema_sync` takes the same two locks in the same order.
CREATE OR REPLACE FUNCTION cc.begin_user_category_confirm(p_actor uuid,p_version integer,p_customer text,
  p_generation integer,p_job uuid,p_plan jsonb,p_digest_matches boolean,p_phrase_matches boolean)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; category cc.user_attribute_categories; existing cc.jobs;
  now_at timestamptz;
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
  -- revoked grant never receives the receipt of a job it no longer may see.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='users:schema-manage' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  IF (p_plan->>'permissionVersion')::integer<>p_version THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- A plan that holds a job never creates another one (Ruling 8). The job ID is a name-based UUID
  -- of the plan ID, so a replay or a concurrent confirm reads this row.
  SELECT * INTO existing FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.type='userSchemaChange';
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
      WHERE c.customer_id=p_customer AND c.schema_id=p_plan->>'schemaId' FOR SHARE;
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