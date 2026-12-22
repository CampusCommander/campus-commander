-- OU access S2-B1: the per-item scope screen, the skipped counts, and the run paths (S2 and S3
-- design section 3.6, section 3.8, and choices SC1, SC2, SC6, SC11, SC15, SC18, SC21).
--
-- `cc.screen_job_batch_scope` answers one row for each item: its ID, its current inventory path,
-- and whether it is outside the run subject's scope. The run subject is the job requester for a
-- start run and the schedule creator for a scheduled run (067:3-6). A scheduled run tests the
-- current path only, because a rename would otherwise refuse every scheduled batch after the
-- refresh. A start run tests the input path and the current path.
--
-- `skipped_count` records the entries that the batch left out because they were outside scope.
-- A skip is part of the failure count, as the worker writes it, so both finish functions refuse
-- a negative or NULL skip count and a skip count above `p_failure` with 22023 (eng-lead ruling,
-- 2026-12-21). `cc.finish_job_execution_batch` also grows `cc.jobs.target_org_unit_paths` with
-- the current paths of the items that the batch sent. A NULL job list stays NULL, so an unknown
-- target list never becomes a partial one, and each path lands once.

ALTER TABLE cc.job_execution_batches
  ADD COLUMN skipped_count integer NOT NULL DEFAULT 0 CHECK(skipped_count>=0);
ALTER TABLE cc.job_executions
  ADD COLUMN skipped_count integer NOT NULL DEFAULT 0 CHECK(skipped_count>=0);
COMMENT ON COLUMN cc.job_execution_batches.skipped_count IS
  'The entries of the batch left out because they were outside the run subject scope.';
COMMENT ON COLUMN cc.job_executions.skipped_count IS
  'The skipped entries that the worker reports once for the run.';

-- The screen holds the five cases of design section 3.6:
-- 1. the run holds no subject, or the subject is disabled;
-- 2. the subject holds no coverage of one of the item actions;
-- 3. the subject is scoped, and the input path or the current path has no scope row for the
--    action; a scheduled run tests the current path only;
-- 4. the subject is scoped for `devices:write` and the destination has no scope row for it;
-- 5. the subject is scoped, and the inventory holds no live row of the item.
-- An item whose actions are all pathless (`users:schema-manage`, the only whole-domain action)
-- holds no entity and takes cases 1 and 2 only. An item without an entity that names any other
-- action is refused, so no caller drops the path test in silence.
--
-- The result rows follow the input order. The function is STABLE and SECURITY DEFINER with the
-- fixed search path of the neighbor functions. It tests the run subject at the execution's
-- `run_subject`, and it reads the current path of a live device or user of the customer.
CREATE FUNCTION cc.screen_job_batch_scope(p_customer text,p_execution uuid,p_items jsonb)
RETURNS TABLE(item_id text,current_path text,outside boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE execution cc.job_executions; subject cc.application_principals;
  item jsonb; id_value text; entity_value text; input_path text; destination_path text;
  action_value text; coverage_value text; current_value text; action_pathless boolean;
  outside_value boolean; subject_ok boolean; scheduled boolean; scoped_path boolean;
  coverage_map jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_items IS NULL OR
      jsonb_typeof(p_items)<>'array' THEN
    RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
  END IF;
  -- The customer fence runs before every other read, as the neighbor job functions do.
  SELECT e.* INTO execution FROM cc.job_executions e
    JOIN cc.jobs j ON j.job_id=e.job_id
    WHERE e.execution_id=p_execution AND j.customer_id=p_customer;
  IF execution.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  IF execution.run_subject IS NOT NULL THEN
    SELECT * INTO subject FROM cc.application_principals p WHERE p.id=execution.run_subject;
  END IF;
  scheduled:=execution.trigger='schedule';
  subject_ok:=subject.id IS NOT NULL AND subject.enabled;

  -- Validate every item before any answer, so one bad item refuses the whole call.
  FOR item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    IF jsonb_typeof(item)<>'object' THEN
      RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_typeof(item->'id') IS DISTINCT FROM 'string' OR
        char_length(COALESCE(item->>'id','')) NOT BETWEEN 1 AND 256 THEN
      RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_typeof(item->'actions') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_array_length(item->'actions')=0 OR EXISTS(
      SELECT 1 FROM jsonb_array_elements(item->'actions') a
        WHERE jsonb_typeof(a.value) IS DISTINCT FROM 'string' OR
          char_length(a.value #>> '{}') NOT BETWEEN 1 AND 128) THEN
      RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
    END IF;
    IF EXISTS(
      SELECT 1 FROM jsonb_array_elements_text(item->'actions') a(action)
        WHERE NOT EXISTS(SELECT 1 FROM cc.asset_actions known WHERE known.action=a.action)
    ) THEN
      RAISE EXCEPTION 'The action is not an asset action.' USING ERRCODE='22023';
    END IF;
    IF item ? 'entity' AND jsonb_typeof(item->'entity')<>'null' THEN
      IF jsonb_typeof(item->'entity')<>'string' OR
          (item->>'entity') NOT IN ('device','user') THEN
        RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
      END IF;
    END IF;
    -- The pathless action holds no entity. Any other action without an entity is refused.
    IF (NOT (item ? 'entity') OR jsonb_typeof(item->'entity')='null') AND EXISTS(
      SELECT 1 FROM jsonb_array_elements_text(item->'actions') a(action)
        JOIN cc.asset_actions known ON known.action=a.action
        WHERE NOT known.whole_domain
    ) THEN
      RAISE EXCEPTION 'The batch scope screen item holds no entity.' USING ERRCODE='22023';
    END IF;
    IF item ? 'path' AND jsonb_typeof(item->'path')<>'null' AND
        jsonb_typeof(item->'path')<>'string' THEN
      RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
    END IF;
    IF item ? 'destination' AND jsonb_typeof(item->'destination')<>'null' AND
        jsonb_typeof(item->'destination')<>'string' THEN
      RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
    END IF;
  END LOOP;

  coverage_map:='{}'::jsonb;
  FOR item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    id_value:=item->>'id';
    entity_value:=CASE WHEN jsonb_typeof(item->'entity')='string' THEN item->>'entity' END;
    input_path:=CASE WHEN jsonb_typeof(item->'path')='string' THEN item->>'path' END;
    destination_path:=CASE WHEN jsonb_typeof(item->'destination')='string'
      THEN item->>'destination' END;
    current_value:=NULL;
    IF entity_value='device' THEN
      SELECT d.org_unit_path INTO current_value FROM cc.devices d
        WHERE d.customer_id=p_customer AND d.device_id=id_value AND d.removed_at IS NULL;
    ELSIF entity_value='user' THEN
      SELECT u.org_unit_path INTO current_value FROM cc.users u
        WHERE u.customer_id=p_customer AND u.user_id=id_value AND u.removed_at IS NULL;
    END IF;
    outside_value:=NOT subject_ok;
    scoped_path:=false;
    IF subject_ok THEN
      FOR action_value IN SELECT DISTINCT value FROM jsonb_array_elements_text(item->'actions')
      LOOP
        IF NOT (coverage_map ? action_value) THEN
          coverage_map:=coverage_map || jsonb_build_object(action_value,
            cc.asset_coverage(execution.run_subject,subject.permission_version,action_value));
        END IF;
        coverage_value:=coverage_map->>action_value;
        IF coverage_value IS NULL THEN
          -- Case 2: the subject holds no coverage of this action.
          outside_value:=true;
        ELSIF coverage_value='scoped' THEN
          SELECT known.whole_domain INTO action_pathless FROM cc.asset_actions known
            WHERE known.action=action_value;
          IF NOT action_pathless THEN
            scoped_path:=true;
            -- Case 3: the input path (start run only) needs a scope row.
            IF NOT scheduled AND (input_path IS NULL OR NOT EXISTS(
              SELECT 1 FROM cc.access_scope_paths s
                WHERE s.principal_id=execution.run_subject AND s.action=action_value AND
                  s.org_unit_path=input_path)) THEN
              outside_value:=true;
            END IF;
            -- The current path of a live row needs a scope row. A missing row takes case 5.
            IF current_value IS NOT NULL AND NOT EXISTS(
              SELECT 1 FROM cc.access_scope_paths s
                WHERE s.principal_id=execution.run_subject AND s.action=action_value AND
                  s.org_unit_path=current_value) THEN
              outside_value:=true;
            END IF;
          END IF;
        END IF;
      END LOOP;
      -- Case 4: a move destination needs a scope row for `devices:write` when the subject is
      -- scoped for it. A pathless schema item tests cases 1 and 2 only (SC21).
      IF entity_value IS NOT NULL AND destination_path IS NOT NULL THEN
        IF NOT (coverage_map ? 'devices:write') THEN
          coverage_map:=coverage_map || jsonb_build_object('devices:write',
            cc.asset_coverage(execution.run_subject,subject.permission_version,'devices:write'));
        END IF;
        IF (coverage_map->>'devices:write')='scoped' AND NOT EXISTS(
          SELECT 1 FROM cc.access_scope_paths s
            WHERE s.principal_id=execution.run_subject AND s.action='devices:write' AND
              s.org_unit_path=destination_path) THEN
          outside_value:=true;
        END IF;
      END IF;
      -- Case 5: a missing live inventory row answers outside for a scoped subject (SC6).
      IF entity_value IS NOT NULL AND current_value IS NULL AND scoped_path THEN
        outside_value:=true;
      END IF;
    END IF;
    RETURN QUERY SELECT id_value,current_value,outside_value;
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION cc.screen_job_batch_scope(text,uuid,jsonb) FROM PUBLIC;

-- The finish function of 053:132-201 with the skip count and the run paths of SC11. A repeated
-- finish of a terminal batch answers done before any count or path write, so the batch row and
-- the job path list stay unchanged. The lock order stays the 040 order: job row, execution,
-- step, batch.
DROP FUNCTION cc.finish_job_execution_batch(text,uuid,text,integer,integer,text,integer,integer);
CREATE FUNCTION cc.finish_job_execution_batch(p_customer text,p_execution uuid,p_step text,
  p_batch integer,p_attempt integer,p_status text,p_success integer,p_failure integer,
  p_skipped integer DEFAULT 0,p_paths text[] DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; step cc.job_execution_steps;
  batch cc.job_execution_batches; job_key uuid; requested boolean; publication jsonb;
  new_paths text[]; added_path text;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_step IS NULL OR p_batch IS NULL OR
      p_attempt IS NULL OR p_status IS NULL OR p_success IS NULL OR p_failure IS NULL OR
      p_skipped IS NULL OR p_status NOT IN ('succeeded','failed','cancelled') OR
      p_success<0 OR p_failure<0 OR p_skipped<0 OR p_skipped>p_failure OR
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

-- The finalize function of 053:132-201 with the execution skip count of the eng-lead ruling
-- (2026-12-21). The worker passes the skip count from the same results file that gives the
-- success and failure counts. It does not sum the batches, because the steps of one run carry
-- the same skipped entries and a sum counts one skip two or three times. An equal repeat with
-- the same skip count answers done, and a different one raises "already final".
DROP FUNCTION cc.finalize_job_execution(text,uuid,text,integer,integer,text);
CREATE FUNCTION cc.finalize_job_execution(p_customer text,p_execution uuid,p_status text,
  p_success integer,p_failure integer,p_failure_code text,p_skipped integer DEFAULT 0)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; job_key uuid; requested boolean;
  publication jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_status IS NULL OR p_success IS NULL OR
      p_failure IS NULL OR p_skipped IS NULL OR p_success<0 OR p_failure<0 OR p_skipped<0 OR
      p_skipped>p_failure OR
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
    failure_count=p_failure,skipped_count=p_skipped,failure=p_failure_code,
    finished_at=clock_timestamp(),current_step=NULL
    WHERE e.execution_id=p_execution;
  publication:=cc.record_job_change(job_key,true);
  RETURN jsonb_build_object('outcome','done','status',p_status,'publication',publication);
END;
$$;
REVOKE ALL ON FUNCTION cc.finish_job_execution_batch(text,uuid,text,integer,integer,text,integer,
  integer,integer,text[]), cc.finalize_job_execution(text,uuid,text,integer,integer,text,integer)
  FROM PUBLIC;