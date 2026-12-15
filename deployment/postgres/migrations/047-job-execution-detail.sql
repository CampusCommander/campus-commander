-- The item read cache of the new execution model (job execution design sections 9, 10, and 14 slice
-- 10b, rule J17). One J17 table serves both job models: a new-model job writes its rows to
-- cc.job_detail_items with the same columns. This file adds the load rows of the new model and the
-- two functions that load them. The batchResults files stay the record (rule J17), so the load rows
-- only name the execution state of the batch that the item rows were read from.
-- No table, column, or function holds a file body, and no other object of 001 to 046 changes.

-- Ruling 1. One row per batch of the latest execution, with the state key of the rows that the
-- loader read. The begin function compares this key with the execution state and answers only a
-- changed batch. A newer execution deletes every row of the older one before it loads.
CREATE UNLOGGED TABLE cc.job_execution_detail_loads (
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  batch integer NOT NULL CHECK(batch>=0),
  execution_id uuid NOT NULL,
  state text NOT NULL,
  loaded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(job_id,batch)
);

-- Ruling 7 and scope item 1. The call takes the job's transaction advisory lock, deletes the rows
-- of an older execution, and answers each batch whose state key differs from its load row. The
-- batch count is ceil(target_count/batch_size), and a batch holds the operation numbers of its
-- slice of the jobConfig data. A job without an execution answers no row.
-- A terminal execution has the key `final`, so the loader reads results.json once instead of the
-- batchResults files. A running execution has the status and the attempt of its rows of the
-- state-key steps, so a repeat read of one state reads no file.
CREATE FUNCTION cc.begin_execution_detail_load(p_customer text,p_job uuid,p_steps text[])
RETURNS TABLE(execution_id uuid,execution_status text,batch integer,first_item integer,
  item_count integer,state text,batch_at text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job_row cc.jobs; exec_row cc.job_executions; batch_count integer; terminal boolean;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_steps IS NULL THEN
    RAISE EXCEPTION 'The job execution detail load is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job_row FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer;
  IF job_row.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not belong to this customer.' USING ERRCODE='42501';
  END IF;
  -- Two readers of one job load it once: the second waits here, then sees no changed batch.
  PERFORM pg_advisory_xact_lock(hashtextextended('cc.job-detail:'||p_job::text,0));
  SELECT * INTO exec_row FROM cc.job_executions e WHERE e.job_id=p_job
    ORDER BY e.number DESC LIMIT 1;
  IF exec_row.execution_id IS NULL THEN
    RETURN;
  END IF;
  -- Every item row of this job belongs to the execution of the load row that wrote it. No load row
  -- of the latest execution means that each item row names another execution, so all of them leave
  -- before the latest execution loads. The advisory lock above serializes the decision.
  IF NOT EXISTS(SELECT 1 FROM cc.job_execution_detail_loads l
    WHERE l.job_id=p_job AND l.execution_id=exec_row.execution_id) THEN
    DELETE FROM cc.job_detail_items d WHERE d.job_id=p_job;
    DELETE FROM cc.job_execution_detail_loads l WHERE l.job_id=p_job;
  END IF;
  IF job_row.target_count IS NULL OR job_row.batch_size IS NULL OR job_row.batch_size<1 THEN
    RETURN;
  END IF;
  batch_count:=ceil(job_row.target_count::numeric/job_row.batch_size)::integer;
  terminal:=exec_row.status IN ('completed','completed-with-errors','failed','needs-review',
    'cancelled');
  RETURN QUERY
    WITH plan AS (
      SELECT g.batch, g.batch*job_row.batch_size+1 AS first_item,
        LEAST(job_row.batch_size,job_row.target_count-g.batch*job_row.batch_size) AS item_count
      FROM generate_series(0,batch_count-1) AS g(batch)
    ), keyed AS (
      SELECT p.batch,p.first_item,p.item_count,
        CASE WHEN terminal THEN 'final' ELSE exec_row.status||'|'||COALESCE((
          SELECT string_agg(s.step_name||'='||COALESCE(b.attempt::text,'-'),',' ORDER BY s.ord)
          FROM unnest(p_steps) WITH ORDINALITY AS s(step_name,ord)
          LEFT JOIN cc.job_execution_batches b ON b.execution_id=exec_row.execution_id
            AND b.step_name=s.step_name AND b.batch=p.batch),'') END AS state,
        COALESCE((SELECT max(GREATEST(b.started_at,b.finished_at))
          FROM cc.job_execution_batches b
          WHERE b.execution_id=exec_row.execution_id AND b.batch=p.batch),exec_row.started_at,
          job_row.created_at) AS batch_time
      FROM plan p
    )
    SELECT exec_row.execution_id,exec_row.status,k.batch,k.first_item,k.item_count,k.state,
      to_char(k.batch_time AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    FROM keyed k
    LEFT JOIN cc.job_execution_detail_loads l ON l.job_id=p_job AND l.batch=k.batch
    WHERE l.job_id IS NULL OR l.execution_id<>exec_row.execution_id OR l.state<>k.state
    ORDER BY k.batch;
END;
$$;

-- Ruling 5 and scope item 1. The one writer of a new-model batch. It deletes the item rows of the
-- operation range of the batch, inserts the rows that lie inside that range with the current
-- serial number and OrgUnit path of their device, and upserts the load row. The block answers one
-- refusal code whatever the violated bound, as cc.replace_job_detail_batch does (036 section 10.2
-- step 3), so the loader sees one failure class.
CREATE FUNCTION cc.replace_execution_detail_batch(p_job uuid,p_execution uuid,p_batch integer,
  p_state text,p_rows jsonb) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job_row cc.jobs; exec_row cc.job_executions; inserted integer; wanted integer;
  batch_count integer; first_item integer; item_count integer;
BEGIN
  IF p_job IS NULL OR p_execution IS NULL OR p_batch IS NULL OR p_state IS NULL OR p_rows IS NULL OR
    p_batch<0 THEN
    RAISE EXCEPTION 'The job execution detail batch is invalid.' USING ERRCODE='22023';
  END IF;
  IF jsonb_typeof(p_rows)<>'array' OR jsonb_array_length(p_rows)>5000 THEN
    RAISE EXCEPTION 'The job execution detail batch is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job_row FROM cc.jobs j WHERE j.job_id=p_job;
  SELECT * INTO exec_row FROM cc.job_executions e WHERE e.job_id=p_job
    ORDER BY e.number DESC LIMIT 1;
  IF job_row.job_id IS NULL OR exec_row.execution_id IS NULL OR
    exec_row.execution_id<>p_execution OR job_row.target_count IS NULL OR
    job_row.batch_size IS NULL OR job_row.batch_size<1 THEN
    RAISE EXCEPTION 'The job execution detail batch is invalid.' USING ERRCODE='22023';
  END IF;
  batch_count:=ceil(job_row.target_count::numeric/job_row.batch_size)::integer;
  IF p_batch>=batch_count THEN
    RAISE EXCEPTION 'The job execution detail batch is invalid.' USING ERRCODE='22023';
  END IF;
  first_item:=p_batch*job_row.batch_size+1;
  item_count:=LEAST(job_row.batch_size,job_row.target_count-p_batch*job_row.batch_size);
  wanted:=jsonb_array_length(p_rows);
  BEGIN
    -- Delete by the operation range of the batch: the primary key (job_id,operation_number,
    -- field_position) answers it with a range scan. A row outside the range fails the count below,
    -- so one refusal code covers every bound of the answer.
    DELETE FROM cc.job_detail_items d WHERE d.job_id=p_job AND d.operation_number
      BETWEEN first_item AND first_item+item_count-1;
    INSERT INTO cc.job_detail_items(job_id,operation_number,field_position,batch,entity_id,
      serial_number,org_unit_path,field,baseline_value,requested_value,outcome,reason,
      google_status,google_reason,observed_value,observed_at,updated_at,command_id,command_state,
      command_expires_at,verified_by,command_executed_at)
    SELECT p_job,e."operationNumber",e."fieldPosition",p_batch,e."entityId",
      COALESCE(dv.serial_number,''),COALESCE(dv.org_unit_path,'/'),e."field",e."baselineValue",
      e."requestedValue",e."outcome",e."reason",e."googleStatus",e."googleReason",e."observedValue",
      e."observedAt",e."updatedAt",e."commandId",e."commandState",e."commandExpiresAt",
      e."verifiedBy",e."commandExecutedAt"
    FROM jsonb_to_recordset(p_rows) AS e("operationNumber" integer,"fieldPosition" integer,
      "entityId" text,"field" text,"baselineValue" text,"requestedValue" text,"outcome" text,
      "reason" text,"googleStatus" integer,"googleReason" text,"observedValue" text,
      "observedAt" timestamptz,"updatedAt" timestamptz,"commandId" text,"commandState" text,
      "commandExpiresAt" timestamptz,"verifiedBy" text,"commandExecutedAt" timestamptz)
    LEFT JOIN cc.devices dv ON dv.customer_id=job_row.customer_id AND dv.device_id=e."entityId"
    WHERE e."operationNumber" BETWEEN first_item AND first_item+item_count-1;
    GET DIAGNOSTICS inserted = ROW_COUNT;
    IF inserted<>wanted THEN
      RAISE EXCEPTION 'The job execution detail rows are invalid.' USING ERRCODE='22023';
    END IF;
  EXCEPTION WHEN data_exception OR integrity_constraint_violation THEN
    RAISE EXCEPTION 'The job execution detail rows are invalid.' USING ERRCODE='22023';
  END;
  INSERT INTO cc.job_execution_detail_loads(job_id,batch,execution_id,state,loaded_at)
    VALUES(p_job,p_batch,p_execution,p_state,clock_timestamp())
    ON CONFLICT(job_id,batch) DO UPDATE SET execution_id=EXCLUDED.execution_id,
      state=EXCLUDED.state,loaded_at=EXCLUDED.loaded_at;
  RETURN inserted;
END;
$$;

-- Section 10.2 step 5 and ruling 15. The 036 body plus the delete of the job's new load rows, so
-- the expiry removes every row that an item load wrote. The tick call stays unchanged.
CREATE OR REPLACE FUNCTION cc.expire_job_details() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE expired record; removed integer:=0;
BEGIN
  FOR expired IN SELECT r.job_id FROM cc.job_detail_reads r
    WHERE r.last_read_at<clock_timestamp()-interval '30 minutes' ORDER BY r.job_id LOOP
    IF NOT pg_try_advisory_xact_lock(hashtextextended('cc.job-detail:'||expired.job_id::text,0))
    THEN
      CONTINUE;
    END IF;
    -- The lock may have waited for a loader. Recheck the read time before any delete.
    IF NOT EXISTS(SELECT 1 FROM cc.job_detail_reads r WHERE r.job_id=expired.job_id
      AND r.last_read_at<clock_timestamp()-interval '30 minutes') THEN
      CONTINUE;
    END IF;
    DELETE FROM cc.job_detail_items d WHERE d.job_id=expired.job_id;
    DELETE FROM cc.job_detail_loads l WHERE l.job_id=expired.job_id;
    DELETE FROM cc.job_execution_detail_loads l WHERE l.job_id=expired.job_id;
    DELETE FROM cc.job_detail_reads r WHERE r.job_id=expired.job_id;
    removed:=removed+1;
  END LOOP;
  RETURN removed;
END;
$$;

REVOKE ALL ON cc.job_execution_detail_loads FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.begin_execution_detail_load(text,uuid,text[]),
  cc.replace_execution_detail_batch(uuid,uuid,integer,text,jsonb),
  cc.expire_job_details() FROM PUBLIC;