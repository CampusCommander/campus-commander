-- Result counts: a cancelled, unknown, expired, or skipped item is not a failed item (choices 11
-- and 15 of the cancel notes, and picks 6 and 11 of the Audit notes).
--
-- `failure_count` stays the total of the `failure` array of a result file. The code of an entry
-- names four outcomes that are not a failure: `skipped` (077), `cancelled`, `unknown`, and
-- `expired`. The worker counts the four codes and passes them beside the total. The failed items are
-- `failure_count` without the four counts.
--
-- This file repeats six function bodies: finish and finalize (077), the poll round (064), the index
-- writer (069), the Audit read (074), and the reset close (089). A function with new arguments drops
-- its old signature. If the old one stays, a call with fewer arguments reaches the old body. The
-- other three keep their signature, so CREATE OR REPLACE keeps their rights.

ALTER TABLE cc.job_execution_batches
  ADD COLUMN cancelled_count integer NOT NULL DEFAULT 0 CHECK(cancelled_count>=0),
  ADD COLUMN unknown_count integer NOT NULL DEFAULT 0 CHECK(unknown_count>=0),
  ADD COLUMN expired_count integer NOT NULL DEFAULT 0 CHECK(expired_count>=0),
  ADD CONSTRAINT job_execution_batches_result_counts
    CHECK(skipped_count+cancelled_count+unknown_count+expired_count<=failure_count);
ALTER TABLE cc.job_executions
  ADD COLUMN cancelled_count integer NOT NULL DEFAULT 0 CHECK(cancelled_count>=0),
  ADD COLUMN unknown_count integer NOT NULL DEFAULT 0 CHECK(unknown_count>=0),
  ADD COLUMN expired_count integer NOT NULL DEFAULT 0 CHECK(expired_count>=0),
  ADD CONSTRAINT job_executions_result_counts
    CHECK(skipped_count+cancelled_count+unknown_count+expired_count<=failure_count);
COMMENT ON COLUMN cc.job_execution_batches.cancelled_count IS
  'The entries of the batch that a cancel stopped before Google.';
COMMENT ON COLUMN cc.job_execution_batches.unknown_count IS
  'The entries of the batch without a confirmed result.';
COMMENT ON COLUMN cc.job_execution_batches.expired_count IS
  'The commands of the batch that expired before their device ran them.';
COMMENT ON COLUMN cc.job_executions.cancelled_count IS
  'The cancelled entries that the worker reports once for the run.';
COMMENT ON COLUMN cc.job_executions.unknown_count IS
  'The unknown entries that the worker reports once for the run.';
COMMENT ON COLUMN cc.job_executions.expired_count IS
  'The expired entries that the worker reports once for the run.';

-- The finish function of 077 with the three counts. The four counts are part of the failure count,
-- so a sum above `p_failure` is refused with 22023. The sum is a bigint, so four large counts give
-- that refusal and no integer overflow.
DROP FUNCTION cc.finish_job_execution_batch(text,uuid,text,integer,integer,text,integer,integer,
  integer,text[]);
CREATE FUNCTION cc.finish_job_execution_batch(p_customer text,p_execution uuid,p_step text,
  p_batch integer,p_attempt integer,p_status text,p_success integer,p_failure integer,
  p_skipped integer DEFAULT 0,p_paths text[] DEFAULT NULL,p_cancelled integer DEFAULT 0,
  p_unknown integer DEFAULT 0,p_expired integer DEFAULT 0)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; step cc.job_execution_steps;
  batch cc.job_execution_batches; job_key uuid; requested boolean; publication jsonb;
  new_paths text[]; added_path text;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_step IS NULL OR p_batch IS NULL OR
      p_attempt IS NULL OR p_status IS NULL OR p_success IS NULL OR p_failure IS NULL OR
      p_skipped IS NULL OR p_status NOT IN ('succeeded','failed','cancelled') OR
      p_cancelled IS NULL OR p_unknown IS NULL OR p_expired IS NULL OR
      p_success<0 OR p_failure<0 OR p_skipped<0 OR p_cancelled<0 OR p_unknown<0 OR p_expired<0 OR
      p_skipped::bigint+p_cancelled+p_unknown+p_expired>p_failure OR
      (p_paths IS NOT NULL AND EXISTS(
        SELECT 1 FROM unnest(p_paths) q(path) WHERE q.path IS NULL)) THEN
    RAISE EXCEPTION 'The job batch finish is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT e.job_id INTO job_key FROM cc.job_executions e WHERE e.execution_id=p_execution;
  IF job_key IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job_key AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.execution_id=p_execution FOR UPDATE;
  SELECT * INTO step FROM cc.job_execution_steps st WHERE st.execution_id=p_execution AND
    st.step_name=p_step FOR UPDATE;
  IF step.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution step does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch FROM cc.job_execution_batches b WHERE b.execution_id=p_execution AND
    b.step_name=p_step AND b.batch=p_batch FOR UPDATE;
  IF batch.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution batch does not exist.' USING ERRCODE='22023';
  END IF;
  requested:=execution.cancel_requested_at IS NOT NULL;
  IF batch.status IN ('succeeded','failed','cancelled') THEN
    RETURN jsonb_build_object('outcome','done','successCount',batch.success_count,
      'failureCount',batch.failure_count,'cancelRequested',requested);
  END IF;
  IF batch.status<>'running' OR batch.attempt IS DISTINCT FROM p_attempt THEN
    RETURN jsonb_build_object('outcome','stale','cancelRequested',requested);
  END IF;
  IF p_success+p_failure>batch.item_count THEN
    RAISE EXCEPTION 'The batch counts are invalid.' USING ERRCODE='22023';
  END IF;
  UPDATE cc.job_execution_batches b SET status=p_status,success_count=p_success,
    cancelled_count=p_cancelled,unknown_count=p_unknown,expired_count=p_expired,
    failure_count=p_failure,skipped_count=p_skipped,finished_at=clock_timestamp()
    WHERE b.execution_id=p_execution AND b.step_name=p_step AND b.batch=p_batch;
  -- The run paths grow the job list. A NULL job list stays NULL, and each path lands once.
  IF job.target_org_unit_paths IS NOT NULL THEN
    new_paths:='{}'::text[];
    FOREACH added_path IN ARRAY job.target_org_unit_paths || p_paths LOOP
      IF NOT added_path=ANY(new_paths) THEN new_paths:=array_append(new_paths,added_path); END IF;
    END LOOP;
    IF new_paths IS DISTINCT FROM job.target_org_unit_paths THEN
      UPDATE cc.jobs SET target_org_unit_paths=new_paths WHERE job_id=job_key;
    END IF;
  END IF;
  UPDATE cc.job_execution_steps st SET batches_done=st.batches_done+1
    WHERE st.execution_id=p_execution AND st.step_name=p_step;
  publication:=cc.record_job_change(job_key,false);
  RETURN jsonb_build_object('outcome',p_status,'successCount',p_success,
    'failureCount',p_failure,'cancelRequested',requested,'publication',publication);
END;
$$;

-- The finalize function of 077 with the three counts. An equal repeat answers done. A repeat with
-- one other count raises "already final".
DROP FUNCTION cc.finalize_job_execution(text,uuid,text,integer,integer,text,integer);
CREATE FUNCTION cc.finalize_job_execution(p_customer text,p_execution uuid,p_status text,
  p_success integer,p_failure integer,p_failure_code text,p_skipped integer DEFAULT 0,
  p_cancelled integer DEFAULT 0,p_unknown integer DEFAULT 0,p_expired integer DEFAULT 0)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; job_key uuid; requested boolean;
  publication jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_status IS NULL OR p_success IS NULL OR
      p_failure IS NULL OR p_skipped IS NULL OR p_success<0 OR p_failure<0 OR p_skipped<0 OR
      p_cancelled IS NULL OR p_unknown IS NULL OR p_expired IS NULL OR
      p_cancelled<0 OR p_unknown<0 OR p_expired<0 OR
      p_skipped::bigint+p_cancelled+p_unknown+p_expired>p_failure OR
      p_status NOT IN ('completed','completed-with-errors','failed','needs-review','cancelled') OR
      (p_failure_code IS NOT NULL AND NOT cc.job_failure_known(p_failure_code)) THEN
    RAISE EXCEPTION 'The job final summary is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT e.job_id INTO job_key FROM cc.job_executions e WHERE e.execution_id=p_execution;
  IF job_key IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job_key AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.execution_id=p_execution FOR UPDATE;
  requested:=execution.cancel_requested_at IS NOT NULL;
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    IF execution.status=p_status AND execution.success_count=p_success AND
        execution.failure_count=p_failure AND execution.failure IS NOT DISTINCT FROM p_failure_code AND
        execution.cancelled_count=p_cancelled AND execution.unknown_count=p_unknown AND
        execution.expired_count=p_expired AND
        execution.skipped_count=p_skipped THEN
      RETURN jsonb_build_object('outcome','done','publication',NULL);
    END IF;
    RAISE EXCEPTION 'The execution is already final.' USING ERRCODE='22023';
  END IF;
  IF p_status IN ('completed','completed-with-errors') THEN
    IF EXISTS(SELECT 1 FROM cc.job_execution_steps st WHERE st.execution_id=p_execution AND
        st.status NOT IN ('succeeded','failed','cancelled','skipped')) THEN
      RAISE EXCEPTION 'The execution holds an open step.' USING ERRCODE='22023';
    END IF;
  ELSIF requested THEN
    UPDATE cc.job_execution_batches b SET status='cancelled',finished_at=clock_timestamp()
      WHERE b.execution_id=p_execution AND b.status IN ('pending','running');
    UPDATE cc.job_execution_steps st SET status='cancelled',finished_at=clock_timestamp()
      WHERE st.execution_id=p_execution AND st.status IN ('pending','running');
  ELSE
    UPDATE cc.job_execution_batches b SET status='cancelled',finished_at=clock_timestamp()
      WHERE b.execution_id=p_execution AND b.status='pending';
    UPDATE cc.job_execution_batches b SET status='failed',finished_at=clock_timestamp()
      WHERE b.execution_id=p_execution AND b.status='running';
    UPDATE cc.job_execution_steps st SET status='skipped',finished_at=clock_timestamp()
      WHERE st.execution_id=p_execution AND st.status='pending';
    UPDATE cc.job_execution_steps st SET status='failed',finished_at=clock_timestamp()
      WHERE st.execution_id=p_execution AND st.status='running';
  END IF;
  IF p_status='completed' AND p_failure_code IS NOT NULL THEN
    RAISE EXCEPTION 'A completed execution holds no failure.' USING ERRCODE='22023';
  END IF;
  IF p_status='completed' AND p_failure<>0 AND
      job.type IS DISTINCT FROM 'deviceImportValidate' THEN
    RAISE EXCEPTION 'A completed execution holds no failure.' USING ERRCODE='22023';
  END IF;
  IF p_status='completed-with-errors' AND p_failure=0 AND
      job.type IS DISTINCT FROM 'deviceImportValidate' THEN
    RAISE EXCEPTION 'A completed-with-errors execution holds both counts.' USING ERRCODE='22023';
  END IF;
  IF p_status='cancelled' AND NOT requested THEN
    RAISE EXCEPTION 'The execution holds no cancel request.' USING ERRCODE='22023';
  END IF;
  UPDATE cc.job_executions e SET status=p_status,success_count=p_success,
    cancelled_count=p_cancelled,unknown_count=p_unknown,expired_count=p_expired,
    failure_count=p_failure,skipped_count=p_skipped,failure=p_failure_code,
    finished_at=clock_timestamp(),current_step=NULL
    WHERE e.execution_id=p_execution;
  publication:=cc.record_job_change(job_key,true);
  RETURN jsonb_build_object('outcome','done','status',p_status,'publication',publication);
END;
$$;

-- The poll round of 064 with the four counts. A round that changes one of them alone writes and
-- publishes, so an open job shows an expired command at once.
DROP FUNCTION cc.record_job_execution_poll_round(text,uuid,text,integer,integer,integer,integer);
CREATE FUNCTION cc.record_job_execution_poll_round(p_customer text,p_execution uuid,p_step text,
  p_batch integer,p_attempt integer,p_success integer,p_failure integer,p_skipped integer DEFAULT 0,
  p_cancelled integer DEFAULT 0,p_unknown integer DEFAULT 0,p_expired integer DEFAULT 0) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; step cc.job_execution_steps;
  batch cc.job_execution_batches; job_key uuid; publication jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_step IS NULL OR p_batch IS NULL OR
      p_attempt IS NULL OR p_success IS NULL OR p_failure IS NULL OR
      p_skipped IS NULL OR p_cancelled IS NULL OR p_unknown IS NULL OR p_expired IS NULL OR
      p_skipped<0 OR p_cancelled<0 OR p_unknown<0 OR p_expired<0 OR
      p_skipped::bigint+p_cancelled+p_unknown+p_expired>p_failure OR
      p_success<0 OR p_failure<0 THEN
    RAISE EXCEPTION 'The job poll round is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT e.job_id INTO job_key FROM cc.job_executions e
    JOIN cc.jobs j ON j.job_id=e.job_id
    WHERE e.execution_id=p_execution AND j.customer_id=p_customer;
  IF job_key IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job_key AND j.customer_id=p_customer FOR UPDATE;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.execution_id=p_execution FOR UPDATE;
  SELECT * INTO step FROM cc.job_execution_steps st WHERE st.execution_id=p_execution AND
    st.step_name=p_step FOR UPDATE;
  IF step.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution step does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch FROM cc.job_execution_batches b WHERE b.execution_id=p_execution AND
    b.step_name=p_step AND b.batch=p_batch FOR UPDATE;
  IF batch.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution batch does not exist.' USING ERRCODE='22023';
  END IF;
  IF batch.status IN ('succeeded','failed','cancelled') THEN
    RETURN jsonb_build_object('outcome','done','successCount',batch.success_count,
      'failureCount',batch.failure_count);
  END IF;
  IF batch.status<>'running' OR batch.attempt IS DISTINCT FROM p_attempt THEN
    RETURN jsonb_build_object('outcome','stale');
  END IF;
  IF p_success+p_failure>batch.item_count THEN
    RAISE EXCEPTION 'The batch counts are invalid.' USING ERRCODE='22023';
  END IF;
  IF batch.success_count=p_success AND batch.failure_count=p_failure AND
      batch.skipped_count=p_skipped AND batch.cancelled_count=p_cancelled AND
      batch.unknown_count=p_unknown AND batch.expired_count=p_expired THEN
    RETURN jsonb_build_object('outcome','running','successCount',p_success,
      'failureCount',p_failure,'publication',NULL);
  END IF;
  UPDATE cc.job_execution_batches b SET success_count=p_success,failure_count=p_failure,
    skipped_count=p_skipped,cancelled_count=p_cancelled,unknown_count=p_unknown,
    expired_count=p_expired
    WHERE b.execution_id=p_execution AND b.step_name=p_step AND b.batch=p_batch;
  publication:=cc.record_job_change(job_key,false);
  RETURN jsonb_build_object('outcome','running','successCount',p_success,
    'failureCount',p_failure,'publication',publication);
END;
$$;

-- The entity index takes the six outcomes of the job page. A category that never got an ID takes
-- each outcome except `succeeded`.
ALTER TABLE cc.entity_job_index
  DROP CONSTRAINT entity_job_index_outcome_check,
  DROP CONSTRAINT entity_job_index_unresolved_category,
  ADD CONSTRAINT entity_job_index_outcome_check CHECK(outcome IN
    ('succeeded','failed','cancelled','unknown','expired','skipped')),
  ADD CONSTRAINT entity_job_index_unresolved_category
    CHECK(entity_id IS NOT NULL OR (entity_type='userCategory' AND outcome<>'succeeded'));

-- The index writer of 069 with the same six outcomes and the same rule for a null identity.
CREATE OR REPLACE FUNCTION cc.record_entity_jobs(p_customer text,p_execution uuid,p_rows jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; job_key uuid; entity_type text;
  bad integer; inserted integer;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_rows IS NULL OR
      jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'The entity job index request is invalid.' USING ERRCODE='22023';
  END IF;
  IF jsonb_array_length(p_rows)>1000 THEN
    RAISE EXCEPTION 'The entity job index request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Every element is one result row: an object with `itemKey`, `entityId`, `outcome`, and
  -- `batch`. `entityId` and `batch` take JSON null. Any element that breaks a column rule
  -- refuses the whole call with 22023 before any lock or insert.
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_rows) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      NOT (e ? 'itemKey') OR NOT (e ? 'entityId') OR NOT (e ? 'outcome') OR NOT (e ? 'batch') OR
      jsonb_typeof(e->'itemKey') IS DISTINCT FROM 'string' OR
      char_length(e->>'itemKey') NOT BETWEEN 1 AND 200 OR
      jsonb_typeof(e->'entityId') NOT IN ('string','null') OR
      (jsonb_typeof(e->'entityId')='string' AND
        char_length(e->>'entityId') NOT BETWEEN 1 AND 200) OR
      jsonb_typeof(e->'outcome') IS DISTINCT FROM 'string' OR
      e->>'outcome' NOT IN ('succeeded','failed','cancelled','unknown','expired','skipped') OR
      jsonb_typeof(e->'batch') NOT IN ('number','null') OR
      (jsonb_typeof(e->'batch')='number' AND
        ((e->>'batch')::numeric<0 OR (e->>'batch')::numeric>2147483647 OR
          (e->>'batch')::numeric<>trunc((e->>'batch')::numeric)));
  IF bad>0 THEN
    RAISE EXCEPTION 'The entity job index request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The customer fence. The job row locks FOR KEY SHARE first and the execution FOR SHARE
  -- second, in the same order as cc.finalize_job_execution's FOR UPDATE locks (eng-lead ruling
  -- P1). A concurrent summary therefore waits for an open page and never forms a lock cycle.
  SELECT e.job_id INTO job_key FROM cc.job_executions e WHERE e.execution_id=p_execution;
  IF job_key IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job_key AND j.customer_id=p_customer
    FOR KEY SHARE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.execution_id=p_execution FOR SHARE;
  SELECT t.audit_entity_type INTO entity_type FROM cc.job_type_kinds t WHERE t.type=job.type;
  IF entity_type IS NULL THEN
    RAISE EXCEPTION 'The job type writes no entity index.' USING ERRCODE='22023';
  END IF;
  -- The null identity rule of section 2.2: only an unresolved category create holds a null
  -- entity_id, so a null entityId needs the userCategory type and an outcome except succeeded.
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_rows) e
      WHERE jsonb_typeof(e->'entityId')='null' AND
        NOT (entity_type='userCategory' AND e->>'outcome'<>'succeeded')) THEN
    RAISE EXCEPTION 'The entity job index request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The terminal fence: a terminal execution inserts nothing and answers 0, so a replay of a
  -- final execution succeeds.
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RETURN 0;
  END IF;
  -- job_id and actor_id come from the execution, entity_type from the type row. The caller
  -- supplies none of the three. ON CONFLICT (execution_id,item_key) DO NOTHING keeps a retried
  -- page idempotent, and the answer counts only inserted rows.
  INSERT INTO cc.entity_job_index(customer_id,entity_type,item_key,entity_id,job_id,execution_id,
    batch,outcome,actor_id)
  SELECT p_customer,entity_type,e->>'itemKey',e->>'entityId',execution.job_id,p_execution,
    CASE WHEN jsonb_typeof(e->'batch')='number'
      THEN trunc((e->>'batch')::numeric)::integer END,
    e->>'outcome',execution.run_subject
  FROM jsonb_array_elements(p_rows) e
  ON CONFLICT (execution_id,item_key) DO NOTHING;
  GET DIAGNOSTICS inserted=ROW_COUNT;
  RETURN inserted;
END;
$$;

-- The Audit read of 074. A job row answers the four counts, and `failed` is the failure count
-- without them.
CREATE OR REPLACE FUNCTION cc.read_audit_records(p_actor uuid,p_version integer,p_filters jsonb,
  p_cursor jsonb,p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE
  v_connection cc.google_connection;
  v_filters jsonb;
  v_source text:='all';
  v_entity_type text;
  v_entity_id text;
  v_from timestamptz;
  v_to timestamptz;
  v_owners uuid[];
  v_action_types text[];
  v_cursor_at timestamptz;
  v_cursor_kind text;
  v_cursor_id uuid;
  v_page_size integer;
  v_fetch integer;
  v_matching integer;
  v_page jsonb;
  v_next_cursor jsonb;
  v_iso_timestamp constant text:='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$';
  v_known_events constant text[]:=ARRAY[
    'login-started','login-succeeded','login-denied','logout','access-denied',
    'session-expired','access-granted','access-revoked','identity-replaced',
    'diagnostic-started','diagnostic-passed','diagnostic-failed','preferences-changed',
    'platform-administrator-confirmed','grants-changed','principal-disabled','principal-enabled',
    'invitation-created','invitation-redeemed','invitation-confirmed','invitation-revoked','invitation-expired',
    'customer-confirmed','customer-settings-changed','connection-authorized','connection-replaced',
    'connection-staged','connection-stage-failed','connection-stage-expired',
    'connection-token-renewed','connection-token-failed',
    'connection-revoked','connection-checked','credential-key-rotated','school-scope-changed','recovery-required',
    'job-cancel-requested','device-import-executed','drive-settings-changed',
    'role-changed','collection-changed','assignment-changed','org-units-refreshed',
    'customer-time-zone-changed','job-schedule-changed','job-settings-changed'
  ];
BEGIN
  -- The gate is the first statement, so a caller without audit:read at platform scope receives
  -- 42501 before any filter, cursor, limit, or row is read.
  v_connection:=cc.audit_reader(p_actor,p_version);

  IF p_limit IS NOT NULL AND (p_limit<1 OR p_limit>100) THEN
    RAISE EXCEPTION 'The audit page size is invalid.' USING ERRCODE='22023';
  END IF;
  v_page_size:=COALESCE(p_limit,50);
  v_fetch:=v_page_size+1;

  IF p_filters IS NULL THEN
    v_filters:='{}'::jsonb;
  ELSE
    IF jsonb_typeof(p_filters) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    v_filters:=p_filters;
  END IF;
  IF v_filters - ARRAY['source','entityType','entityId','from','to','owner','actionType']
      <> '{}'::jsonb THEN
    RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
  END IF;

  IF v_filters ? 'source' THEN
    IF jsonb_typeof(v_filters->'source') IS DISTINCT FROM 'string' OR
        COALESCE(v_filters->>'source','') NOT IN ('all','jobs','actions') THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    v_source:=v_filters->>'source';
  END IF;

  IF v_filters ? 'entityType' THEN
    IF jsonb_typeof(v_filters->'entityType') IS DISTINCT FROM 'string' OR
        COALESCE(v_filters->>'entityType','') NOT IN ('device','user','userCategory') THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    v_entity_type:=v_filters->>'entityType';
  END IF;

  IF v_filters ? 'entityId' THEN
    IF jsonb_typeof(v_filters->'entityId') IS DISTINCT FROM 'string' OR
        char_length(v_filters->>'entityId') NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    v_entity_id:=v_filters->>'entityId';
  END IF;

  IF v_filters ? 'from' THEN
    IF jsonb_typeof(v_filters->'from') IS DISTINCT FROM 'string' OR
        COALESCE(v_filters->>'from','') !~ v_iso_timestamp OR
        NOT COALESCE(pg_input_is_valid(v_filters->>'from','timestamptz'),false) THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    v_from:=(v_filters->>'from')::timestamptz;
  END IF;

  IF v_filters ? 'to' THEN
    IF jsonb_typeof(v_filters->'to') IS DISTINCT FROM 'string' OR
        COALESCE(v_filters->>'to','') !~ v_iso_timestamp OR
        NOT COALESCE(pg_input_is_valid(v_filters->>'to','timestamptz'),false) THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    v_to:=(v_filters->>'to')::timestamptz;
  END IF;

  IF v_filters ? 'owner' THEN
    IF jsonb_typeof(v_filters->'owner') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_array_length(v_filters->'owner') NOT BETWEEN 1 AND 100 THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(v_filters->'owner') o WHERE
        jsonb_typeof(o.value) IS DISTINCT FROM 'string' OR
        COALESCE(o.value #>> '{}','') !~*
          '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$') THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    SELECT array_agg((o.value #>> '{}')::uuid) INTO v_owners
      FROM jsonb_array_elements(v_filters->'owner') o
      WHERE true;
  END IF;

  IF v_filters ? 'actionType' THEN
    IF jsonb_typeof(v_filters->'actionType') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_array_length(v_filters->'actionType') NOT BETWEEN 1 AND 100 THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(v_filters->'actionType') a WHERE
        jsonb_typeof(a.value) IS DISTINCT FROM 'string' OR
        NOT ((a.value #>> '{}')=ANY(v_known_events))) THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    SELECT array_agg(a.value #>> '{}') INTO v_action_types
      FROM jsonb_array_elements(v_filters->'actionType') a;
  END IF;

  IF p_cursor IS NOT NULL AND p_cursor <> 'null'::jsonb THEN
    IF jsonb_typeof(p_cursor) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'The audit cursor is invalid.' USING ERRCODE='22023';
    END IF;
    IF (SELECT count(*) FROM jsonb_object_keys(p_cursor))<>3 OR
        p_cursor - ARRAY['at','kind','id'] <> '{}'::jsonb THEN
      RAISE EXCEPTION 'The audit cursor is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_typeof(p_cursor->'at') IS DISTINCT FROM 'string' OR
        COALESCE(p_cursor->>'at','') !~ v_iso_timestamp OR
        NOT COALESCE(pg_input_is_valid(p_cursor->>'at','timestamptz'),false) THEN
      RAISE EXCEPTION 'The audit cursor is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_typeof(p_cursor->'kind') IS DISTINCT FROM 'string' OR
        COALESCE(p_cursor->>'kind','') NOT IN ('job','action') THEN
      RAISE EXCEPTION 'The audit cursor is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_typeof(p_cursor->'id') IS DISTINCT FROM 'string' OR
        COALESCE(p_cursor->>'id','') !~*
          '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' THEN
      RAISE EXCEPTION 'The audit cursor is invalid.' USING ERRCODE='22023';
    END IF;
    v_cursor_at:=(p_cursor->>'at')::timestamptz;
    v_cursor_kind:=p_cursor->>'kind';
    v_cursor_id:=(p_cursor->>'id')::uuid;
  END IF;

  -- The total of the current filters ignores the cursor and the limit.
  SELECT (
    (SELECT count(*) FROM cc.job_executions e
     JOIN cc.jobs j ON j.job_id=e.job_id
     WHERE v_connection.customer_id IS NOT NULL
       AND j.customer_id=v_connection.customer_id
       AND v_source IN ('all','jobs')
       AND v_action_types IS NULL
       AND (v_entity_type IS NULL OR j.entity_type=v_entity_type OR EXISTS(
             SELECT 1 FROM cc.entity_job_index x
             WHERE x.execution_id=e.execution_id AND x.customer_id=j.customer_id AND
               x.entity_type=v_entity_type))
       AND (v_entity_id IS NULL OR EXISTS(
             SELECT 1 FROM cc.entity_job_index x
             WHERE x.execution_id=e.execution_id AND x.customer_id=j.customer_id AND
               x.entity_id=v_entity_id AND
               (v_entity_type IS NULL OR x.entity_type=v_entity_type)))
       AND (v_from IS NULL OR e.begun_at>=v_from)
       AND (v_to IS NULL OR e.begun_at<=v_to)
       AND (v_owners IS NULL OR e.run_subject=ANY(v_owners))) +
    (SELECT count(*) FROM cc.security_events ev
     WHERE v_source IN ('all','actions')
       AND v_entity_type IS NULL
       AND v_entity_id IS NULL
       AND (v_action_types IS NULL OR ev.event=ANY(v_action_types))
       AND (v_from IS NULL OR ev.occurred_at>=v_from)
       AND (v_to IS NULL OR ev.occurred_at<=v_to)
       AND (v_owners IS NULL OR ev.actor_id=ANY(v_owners)))
  )::integer INTO v_matching;

  -- Each source reads its rows below the cursor, and the merge keeps the first page.
  WITH merged AS (
    (
      SELECT
        jsonb_build_object(
          'kind','job',
          'id',e.execution_id,
          'at',to_char(e.begun_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'jobId',j.job_id,
          'displayId',j.display_id,
          'type',j.type,
          'number',e.number,
          'trigger',e.trigger,
          'status',e.status,
          'succeeded',e.success_count,
          'failed',e.failure_count-e.unknown_count-e.expired_count-e.skipped_count-e.cancelled_count,
          'unknown',e.unknown_count,
          'expired',e.expired_count,
          'skipped',e.skipped_count,
          'cancelled',e.cancelled_count,
          'jobKind',j.kind,
          'jobAction',j.action,
          'entityType',j.entity_type,
          'scope',jsonb_build_object('kind',j.scope_kind,'deviceCount',j.target_count),
          'owner',CASE WHEN e.run_subject IS NULL THEN NULL ELSE
            jsonb_build_object('principalId',e.run_subject,'displayName',owner_principal.display_name)
            END,
          'schedule',CASE WHEN e.trigger<>'schedule' THEN NULL ELSE
            (SELECT jsonb_build_object('displayId',
                cc.job_display_id('SCH',s.display_number))
             FROM cc.job_schedules s WHERE s.job_id=j.job_id
             ORDER BY (s.deleted_at IS NULL) DESC,s.created_at DESC,s.schedule_id DESC
             LIMIT 1)
            END
        ) || CASE WHEN v_entity_id IS NOT NULL THEN
          jsonb_build_object('entityOutcome',
            (SELECT x.outcome FROM cc.entity_job_index x
             WHERE x.execution_id=e.execution_id AND x.entity_id=v_entity_id AND
               (v_entity_type IS NULL OR x.entity_type=v_entity_type)
             ORDER BY x.entity_type,x.item_key LIMIT 1))
          ELSE '{}'::jsonb END AS entry,
        e.begun_at AS at_time,
        'job'::text AS kind,
        e.execution_id AS id
      FROM cc.job_executions e
      JOIN cc.jobs j ON j.job_id=e.job_id
      LEFT JOIN cc.application_principals owner_principal ON owner_principal.id=e.run_subject
      WHERE v_connection.customer_id IS NOT NULL
        AND j.customer_id=v_connection.customer_id
        AND v_source IN ('all','jobs')
        AND v_action_types IS NULL
        AND (v_entity_type IS NULL OR j.entity_type=v_entity_type OR EXISTS(
              SELECT 1 FROM cc.entity_job_index x
              WHERE x.execution_id=e.execution_id AND x.customer_id=j.customer_id AND
                x.entity_type=v_entity_type))
        AND (v_entity_id IS NULL OR EXISTS(
              SELECT 1 FROM cc.entity_job_index x
              WHERE x.execution_id=e.execution_id AND x.customer_id=j.customer_id AND
                x.entity_id=v_entity_id AND
                (v_entity_type IS NULL OR x.entity_type=v_entity_type)))
        AND (v_from IS NULL OR e.begun_at>=v_from)
        AND (v_to IS NULL OR e.begun_at<=v_to)
        AND (v_owners IS NULL OR e.run_subject=ANY(v_owners))
        AND (v_cursor_at IS NULL OR
          (e.begun_at,'job'::text,e.execution_id)<(v_cursor_at,v_cursor_kind,v_cursor_id))
      ORDER BY e.begun_at DESC,e.execution_id DESC
      LIMIT v_fetch
    )
    UNION ALL
    (
      SELECT
        jsonb_build_object(
          'kind','action',
          'id',ev.id,
          'at',to_char(ev.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'event',ev.event,
          'actor',CASE WHEN ev.actor_id IS NULL THEN NULL ELSE
            jsonb_build_object('principalId',ev.actor_id,'displayName',actor_principal.display_name)
            END,
          'targetId',ev.target_id,
          'targetLabel',CASE WHEN ev.target_id IS NULL THEN NULL ELSE COALESCE(
            (SELECT p.display_name FROM cc.application_principals p WHERE p.id=ev.target_id),
            (SELECT r.name FROM cc.access_roles r WHERE r.role_id=ev.target_id),
            (SELECT c.name FROM cc.org_unit_collections c WHERE c.collection_id=ev.target_id),
            (SELECT p.display_name FROM cc.access_assignments a
               JOIN cc.application_principals p ON p.id=a.principal_id
               WHERE a.assignment_id=ev.target_id),
            (SELECT 'Schedule '||cc.job_display_id('SCH',s.display_number)
               FROM cc.job_schedules s WHERE s.job_id=ev.target_id
               ORDER BY (s.deleted_at IS NULL) DESC,s.created_at DESC,s.schedule_id DESC
               LIMIT 1),
            (SELECT jb.display_id FROM cc.jobs jb WHERE jb.job_id=ev.target_id)
          ) END,
          'detail',ev.detail,
          'correlationId',ev.correlation_id
        ) AS entry,
        ev.occurred_at AS at_time,
        'action'::text AS kind,
        ev.id AS id
      FROM cc.security_events ev
      LEFT JOIN cc.application_principals actor_principal ON actor_principal.id=ev.actor_id
      WHERE v_source IN ('all','actions')
        AND v_entity_type IS NULL
        AND v_entity_id IS NULL
        AND (v_action_types IS NULL OR ev.event=ANY(v_action_types))
        AND (v_from IS NULL OR ev.occurred_at>=v_from)
        AND (v_to IS NULL OR ev.occurred_at<=v_to)
        AND (v_owners IS NULL OR ev.actor_id=ANY(v_owners))
        AND (v_cursor_at IS NULL OR
          (ev.occurred_at,'action'::text,ev.id)<(v_cursor_at,v_cursor_kind,v_cursor_id))
      ORDER BY ev.occurred_at DESC,ev.id DESC
      LIMIT v_fetch
    )
  )
  SELECT COALESCE(jsonb_agg(entry ORDER BY at_time DESC,kind DESC,id DESC),'[]'::jsonb)
    INTO v_page
  FROM (
    SELECT entry,at_time,kind,id FROM merged
    ORDER BY at_time DESC,kind DESC,id DESC
    LIMIT v_fetch
  ) top_rows;

  IF jsonb_array_length(v_page)>v_page_size THEN
    v_next_cursor:=jsonb_build_object(
      'at',(v_page->(v_page_size-1))->>'at',
      'kind',(v_page->(v_page_size-1))->>'kind',
      'id',(v_page->(v_page_size-1))->>'id');
    SELECT COALESCE(jsonb_agg(value ORDER BY ord),'[]'::jsonb) INTO v_page
      FROM jsonb_array_elements(v_page) WITH ORDINALITY t(value,ord)
      WHERE ord<=v_page_size;
  ELSE
    v_next_cursor:=NULL;
  END IF;

  RETURN jsonb_build_object('rows',v_page,'nextCursor',v_next_cursor,
    'matching',v_matching,
    'observedAt',to_char(statement_timestamp() AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
END;
$$;

-- The reset close of 089. A reset without a confirmed result is one unknown item, not a failed one.
CREATE OR REPLACE FUNCTION cc.close_user_password_reset(p_request uuid,p_outcome text,p_reason text,
  p_refusal text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE stored cc.user_password_resets; job cc.jobs; execution_key uuid;
BEGIN
  SELECT * INTO stored FROM cc.user_password_resets r WHERE r.request_id=p_request;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=stored.job_id FOR UPDATE;
  SELECT e.execution_id INTO execution_key FROM cc.job_executions e WHERE e.job_id=job.job_id;
  PERFORM cc.record_entity_jobs(job.customer_id,execution_key,jsonb_build_array(jsonb_build_object(
    'itemKey',stored.user_id,'entityId',stored.user_id,
    'outcome',CASE p_outcome WHEN 'done' THEN 'succeeded' WHEN 'unknown' THEN 'unknown'
      ELSE 'failed' END,'batch',NULL)));
  PERFORM cc.finish_job_execution_step(job.customer_id,execution_key,'updateApiData',
    CASE WHEN p_outcome='done' THEN 'succeeded' ELSE 'failed' END);
  PERFORM cc.finalize_job_execution(job.customer_id,execution_key,
    CASE p_outcome WHEN 'done' THEN 'completed' WHEN 'failed' THEN 'failed' ELSE 'needs-review' END,
    CASE WHEN p_outcome='done' THEN 1 ELSE 0 END,CASE WHEN p_outcome='done' THEN 0 ELSE 1 END,
    p_reason,p_unknown=>CASE WHEN p_outcome='unknown' THEN 1 ELSE 0 END);
  BEGIN
    UPDATE cc.user_password_resets r SET settled_at=clock_timestamp(),outcome=p_outcome,
      reason=p_reason,refusal=p_refusal WHERE r.request_id=p_request;
  EXCEPTION WHEN check_violation THEN
    -- The detail of a failed check prints the row, so a wrong argument gets a constant text.
    RAISE EXCEPTION 'The reset outcome is invalid.' USING ERRCODE='22023';
  END;
  RETURN jsonb_build_object('outcome',p_outcome,'reason',p_reason,'refusal',p_refusal);
END;
$$;

REVOKE ALL ON FUNCTION
  cc.finish_job_execution_batch(text,uuid,text,integer,integer,text,integer,integer,integer,text[],
    integer,integer,integer),
  cc.finalize_job_execution(text,uuid,text,integer,integer,text,integer,integer,integer,integer),
  cc.record_job_execution_poll_round(text,uuid,text,integer,integer,integer,integer,integer,integer,
    integer,integer) FROM PUBLIC;
