-- OU access S2-B2. The item loader records the device serial number and OrgUnit path from
-- jobConfig `data.recorded` in each item row. Replace the 047 function with the same signature and
-- bounds, and take both values from p_rows instead of the current cc.devices row.
CREATE OR REPLACE FUNCTION cc.replace_execution_detail_batch(p_job uuid,p_execution uuid,
  p_batch integer,p_state text,p_rows jsonb) RETURNS integer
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
      COALESCE(e."serialNumber",''),COALESCE(e."orgUnitPath",'/'),e."field",e."baselineValue",
      e."requestedValue",e."outcome",e."reason",e."googleStatus",e."googleReason",e."observedValue",
      e."observedAt",e."updatedAt",e."commandId",e."commandState",e."commandExpiresAt",
      e."verifiedBy",e."commandExecutedAt"
    FROM jsonb_to_recordset(p_rows) AS e("operationNumber" integer,"fieldPosition" integer,
      "entityId" text,"serialNumber" text,"orgUnitPath" text,"field" text,
      "baselineValue" text,"requestedValue" text,"outcome" text,
      "reason" text,"googleStatus" integer,"googleReason" text,"observedValue" text,
      "observedAt" timestamptz,"updatedAt" timestamptz,"commandId" text,"commandState" text,
      "commandExpiresAt" timestamptz,"verifiedBy" text,"commandExecutedAt" timestamptz)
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

REVOKE ALL ON FUNCTION cc.replace_execution_detail_batch(uuid,uuid,integer,text,jsonb) FROM PUBLIC;