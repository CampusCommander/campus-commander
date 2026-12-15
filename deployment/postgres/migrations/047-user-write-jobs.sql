-- The user write family of the job execution design (sections 2.3, 4.1, 5.5, 6.2, 7.1 to 7.3, 8,
-- 10, 12, and 14 slice 8a). This file adds the category job type of the job model, the cache step
-- of that type, and the two halves of its confirmation.
--
-- The owner rules that frame this file: every job type follows one execution pattern, all job data
-- travels in files, and PostgreSQL holds job metadata and execution state only.
-- A plan therefore stores no row. The API writes the plan as a file under `previews/{planId}/`
-- (Ruling 7), and the confirm derivation below reads the values that the API passes from it.
--
-- Conventions follow 040, 042, 043, and 044: SECURITY DEFINER with the fixed search path,
-- a fence on p_customer before every other read, and errors that raise SQLSTATE 22023.
-- No table, column, or function holds an entity value or a file body (design 4.3, and the owner's
-- per-row rule of design section 1).

-- 1. Ruling 1. One family type on the job model. The grants stay those of today's category route
-- (owner answer 5): the start action is `users:schema-manage`, the cancel action is `jobs:manage`
-- for the requester or a holder, and a null `coverage_action` keeps the grant test of
-- `cc.create_job` (043:77-89). The kind, the display prefix, and the number sequence are those of
-- the released category job (024:11-21), so the job list and the display ID rule stay as they are.
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action)
  VALUES('userSchemaChange','user-schema-change','user','CAT','cc.job_number_cat',
    ARRAY['users:schema-manage'],'jobs:manage',NULL);
DO $$
BEGIN
  IF (SELECT count(*) FROM cc.job_type_kinds k WHERE k.type='userSchemaChange' AND
      k.kind='user-schema-change' AND k.display_prefix='CAT' AND k.cancel_permission='jobs:manage' AND
      k.start_permissions=ARRAY['users:schema-manage'] AND k.coverage_action IS NULL)<>1 THEN
    RAISE EXCEPTION 'The category job type row is missing.';
  END IF;
END;
$$;

-- 2. Ruling 9 and guard G8. The released admission of the user write slot keeps an untyped UAT row
-- until card 8b removes the API call that reaches it. A typed row never enters it: the candidate
-- loop and both running reads gain `j.type IS NULL`. Every other line is the 029 body.
CREATE OR REPLACE FUNCTION cc.admit_device_update_job(p_customer text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; candidates cc.jobs[]:='{}'; admitted jsonb:=NULL; now_at timestamptz; running boolean;
  token uuid;
BEGIN
  -- S2: the admission holds no fence without its customer. A null customer rejects before any lock, so
  -- an unknown admission never admits a job (section 6.5 step 1: admission fails closed).
  IF p_customer IS NULL THEN
    RAISE EXCEPTION 'The device update job does not exist.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('cc.job-admission:'||p_customer)::bigint);
  -- S1: every pending header locks first, in admission order.
  FOR job IN SELECT j.* FROM cc.jobs j WHERE j.customer_id=p_customer AND j.type IS NULL AND j.kind IN ('user-schema-change','user-attribute-update')
      AND j.status IN ('accepted','queued','held') ORDER BY j.target_count,j.created_at,j.display_id FOR UPDATE LOOP
    candidates:=candidates||job;
  END LOOP;
  -- S1 (round 3, R2-F3): the clock reads after every header wait, before the validation and before the
  -- detail lock, on every path. The admitted path reads it again after its detail wait below.
  now_at:=clock_timestamp();
  -- S1 (round 2): the one-running flag reads after every header wait, so a job that ended in a wait
  -- leaves the write slot free for this admission. The category and value kinds hold the same write
  -- slot (E8).
  SELECT EXISTS(SELECT 1 FROM cc.jobs j WHERE j.customer_id=p_customer AND j.type IS NULL AND j.kind IN ('user-schema-change','user-attribute-update') AND j.status='running')
    INTO running;
  -- S1 (round 3): a status change publishes, and the publication row references the connection row. A
  -- credential read holds that row FOR UPDATE (008), so the connection row locks here, after the validation,
  -- and no publication insert waits on it. After that wait the clock and the one-running flag read again.
  IF cardinality(candidates)>0 THEN
    PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
    now_at:=clock_timestamp();
    SELECT EXISTS(SELECT 1 FROM cc.jobs j WHERE j.customer_id=p_customer AND j.type IS NULL AND j.kind IN ('user-schema-change','user-attribute-update') AND
      j.status='running') INTO running;
  END IF;
  FOREACH job IN ARRAY candidates LOOP
    IF running THEN
      IF job.status<>'queued' THEN
        UPDATE cc.jobs SET status='queued' WHERE job_id=job.job_id;
        PERFORM cc.record_job_change(job.job_id,true);
      END IF;
    ELSIF admitted IS NULL THEN
      -- S1: the detail row locks after the validation. The clock reads again after the header, connection, and
      -- detail waits, so a long wait never consumes the start window (round 2, round 3).
      IF job.kind='user-schema-change' THEN
        PERFORM 1 FROM cc.user_schema_change_jobs u WHERE u.job_id=job.job_id FOR UPDATE;
      ELSE
        PERFORM 1 FROM cc.user_attribute_update_jobs u WHERE u.job_id=job.job_id FOR UPDATE;
      END IF;
      now_at:=clock_timestamp();
      UPDATE cc.jobs SET status='running',admitted_at=now_at WHERE job_id=job.job_id;
      IF job.kind='user-schema-change' THEN
        UPDATE cc.user_schema_change_jobs SET dispatch_token=gen_random_uuid(),dispatch_count=1,
          start_deadline_at=now_at+interval '120 seconds' WHERE job_id=job.job_id RETURNING dispatch_token INTO token;
      ELSE
        UPDATE cc.user_attribute_update_jobs SET dispatch_token=gen_random_uuid(),dispatch_count=1,
          start_deadline_at=now_at+interval '120 seconds' WHERE job_id=job.job_id RETURNING dispatch_token INTO token;
      END IF;
      PERFORM cc.record_job_change(job.job_id,true);
      admitted:=jsonb_build_object('jobId',job.job_id,'displayId',job.display_id,'dispatchToken',token,
        'correlationId',job.correlation_id,'targetCount',job.target_count,'kind',job.kind);
    ELSE
      UPDATE cc.jobs SET status='queued' WHERE job_id=job.job_id;
      PERFORM cc.record_job_change(job.job_id,true);
    END IF;
  END LOOP;
  RETURN admitted;
END;
$$;

-- 2b. A8 and Ruling 3. The plan base reads the stored category set under the schema-manage gate,
-- with the customer and generation that the plan freezes. It is the 025 body under its own name
-- so no removed plan-route function name stays in the API. A customer without a connection reads
-- null.
CREATE FUNCTION cc.read_category_plan_base(p_actor uuid,p_version integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection;
BEGIN
  connection:=cc.user_schema_manager(p_actor,p_version);
  IF connection.customer_id IS NULL THEN RETURN NULL; END IF;
  RETURN cc.user_attribute_categories_projection(connection.customer_id)||
    jsonb_build_object('customerId',connection.customer_id,'generation',connection.generation);
END;
$$;

-- 3. Design 6.2 step 2b, owner decision E, Rulings 3 to 5, and guards G1, G7, and G9. One call
-- applies the one verified item of one batch of a category job to the EntityCache. It is the only
-- writer of the family: no other step of the type writes `cc.user_attribute_categories` or
-- `cc.users`, and no step writes a preview row (Ruling 3).
--
-- The entry repeats the settlement inputs of `cc.settle_user_schema_change` (026:389-414): the
-- stored schema of a succeeded write, the purge of a delete, and the listing of a refusal. The
-- caller derives the two obligation lists of `cc.apply_user_category_change` (026:122-139) from the
-- job options, because the plan row that function reads no longer exists (Ruling 3).
--
-- Lock order: the job row, the execution row, then the category set advisory lock of 021:187.
-- A terminal execution refuses with 22023, so no cache write follows the end of an execution.
CREATE FUNCTION cc.apply_user_category_job(p_customer text,p_execution uuid,p_batch integer,
  p_entry jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; job_key uuid; observed_at timestamptz;
  changed boolean:=false; removed text; widened text; stored_schema jsonb; listing jsonb;
  bad integer;
BEGIN
  -- Every element holds a value of its domain, or the call rejects before any lock:
  --   {"key":"...","outcome":"succeeded"|"failed"|"unknown","schemaName":"...",
  --    "schema":{...}|null,"categories":[...]|null,"observedAt":"<timestamp>",
  --    "removedFields":["..."],"widenedFields":["..."]}
  IF p_customer IS NULL OR p_execution IS NULL OR p_batch IS NULL OR p_batch<0 OR
      jsonb_typeof(p_entry) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'The category job values are invalid.' USING ERRCODE='22023';
  END IF;
  IF COALESCE(p_entry->>'key','')='' OR char_length(p_entry->>'key')>200 OR
      COALESCE(p_entry->>'outcome','') NOT IN ('succeeded','failed','unknown') OR
      COALESCE(p_entry->>'schemaName','') !~ '^[A-Za-z0-9_-]{1,200}$' OR
      jsonb_typeof(p_entry->'observedAt') IS DISTINCT FROM 'string' OR
      NOT pg_input_is_valid(p_entry->>'observedAt','timestamptz') OR
      (p_entry->'schema' IS NOT NULL AND p_entry->'schema'<>'null'::jsonb AND
        jsonb_typeof(p_entry->'schema')<>'object') OR
      (p_entry->'categories' IS NOT NULL AND p_entry->'categories'<>'null'::jsonb AND
        jsonb_typeof(p_entry->'categories')<>'array') OR
      jsonb_typeof(p_entry->'removedFields') IS DISTINCT FROM 'array' OR
      jsonb_typeof(p_entry->'widenedFields') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'The category job values are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_entry->'removedFields') f
    WHERE jsonb_typeof(f) IS DISTINCT FROM 'string' OR
      COALESCE(f#>>'{}','') !~ '^[A-Za-z0-9_-]{1,200}$';
  IF bad>0 OR jsonb_array_length(p_entry->'removedFields')>100 THEN
    RAISE EXCEPTION 'The category job values are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_entry->'widenedFields') f
    WHERE jsonb_typeof(f) IS DISTINCT FROM 'string' OR
      COALESCE(f#>>'{}','') !~ '^[A-Za-z0-9_-]{1,200}$';
  IF bad>0 OR jsonb_array_length(p_entry->'widenedFields')>100 THEN
    RAISE EXCEPTION 'The category job values are invalid.' USING ERRCODE='22023';
  END IF;
  observed_at:=(p_entry->>'observedAt')::timestamptz;
  stored_schema:=CASE WHEN jsonb_typeof(p_entry->'schema')='object' THEN p_entry->'schema' END;
  listing:=CASE WHEN jsonb_typeof(p_entry->'categories')='array' THEN p_entry->'categories' END;
  -- The customer fence, the job fence, and the type fence are the first read (guard G9).
  SELECT e.job_id INTO job_key FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
    WHERE e.execution_id=p_execution AND j.customer_id=p_customer
      AND j.type='userSchemaChange';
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
  -- The category set lock serializes this cache write with the category read route (021).
  PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
  -- A listing replaces the cached set first, as the released settlement does (026:391-394). A failed
  -- listing leaves the cache unchanged (Ruling 5, guard G5).
  IF listing IS NOT NULL THEN
    PERFORM cc.store_user_attribute_categories(p_customer,listing,observed_at);
    changed:=true;
  END IF;
  -- A delete that succeeded leaves the cache and purges the whole category from every cached user.
  IF p_entry->>'outcome'='succeeded' AND job.action='delete-category' THEN
    DELETE FROM cc.user_attribute_categories c
      WHERE c.customer_id=p_customer AND c.schema_id=p_entry->>'key';
    PERFORM cc.remove_user_category(p_customer,p_entry->>'schemaName');
    INSERT INTO cc.user_attribute_category_state(customer_id,read_at) VALUES(p_customer,observed_at)
    ON CONFLICT(customer_id) DO UPDATE SET read_at=EXCLUDED.read_at;
    changed:=true;
  ELSE
    -- R3: the obligations come from the confirmed edit, not from a comparison with the cache.
    IF p_entry->>'outcome'='succeeded' AND job.action='edit-category' THEN
      FOR removed IN SELECT e.value #>> '{}' FROM jsonb_array_elements(p_entry->'removedFields') e LOOP
        PERFORM cc.remove_user_attribute(p_customer,p_entry->>'schemaName',removed);
        changed:=true;
      END LOOP;
      FOR widened IN SELECT e.value #>> '{}' FROM jsonb_array_elements(p_entry->'widenedFields') e LOOP
        PERFORM cc.widen_user_attribute(p_customer,p_entry->>'schemaName',widened);
        changed:=true;
      END LOOP;
    END IF;
    IF stored_schema IS NOT NULL THEN
      -- The answered schema of an insert or an update, and the fresh schema of a changed category.
      PERFORM cc.store_user_attribute_category(p_customer,stored_schema);
      changed:=true;
    END IF;
  END IF;
  -- One progress publication of this batch. It names no entity, because a category is not one.
  PERFORM cc.record_job_change(job.job_id,false);
  RETURN jsonb_build_object('applied',1,'schemaChanged',changed);
END;
$$;

-- 4. Design 8 step 9 and Ruling 8. The first half of the confirmation. It holds the plan file values
-- in `p_plan` and keeps the order and the answers of `cc.confirm_user_category_plan`
-- (025:300-354) without the plan row and the job insert. The caller compares the digest and the
-- typed phrase with the file, because the file is the only copy of the plan.
CREATE FUNCTION cc.begin_user_category_confirm(p_actor uuid,p_version integer,p_customer text,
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

-- 5. Ruling 8 and guard G11. The second half of the confirmation. It repeats the enabled, the
-- permission version, and the `users:schema-manage` checks after the last lock of `cc.create_job`,
-- so a grant revoked during the wait refuses the confirmation. A refusal raises, so the
-- transaction keeps no job row and no file.
CREATE FUNCTION cc.finish_user_category_confirm(p_actor uuid,p_version integer,p_customer text,
  p_job uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR p_version<1 THEN
    RAISE EXCEPTION 'The category plan confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.type='userSchemaChange';
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The category job does not exist.' USING ERRCODE='22023';
  END IF;
  -- The principal row locks FOR KEY SHARE here too, as `cc.create_job` locks it.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='users:schema-manage' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'User schema manage authority is required.' USING ERRCODE='42501';
  END IF;
  RETURN jsonb_build_object('outcome','finished','jobId',job.job_id);
END;
$$;

REVOKE ALL ON FUNCTION cc.admit_device_update_job(text),
  cc.read_category_plan_base(uuid,integer),
  cc.apply_user_category_job(text,uuid,integer,jsonb),
  cc.begin_user_category_confirm(uuid,integer,text,integer,uuid,jsonb,boolean,boolean),
  cc.finish_user_category_confirm(uuid,integer,text,uuid) FROM PUBLIC;