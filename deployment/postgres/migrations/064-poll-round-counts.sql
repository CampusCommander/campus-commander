-- Jobs fix FX-3 (card t_a2c0f254). Each command poll round records its counts on the open batch
-- row, so the jobs grid, the activity panel, and the executions list read the same counts as the
-- job page while the batch stays open. Conventions follow 040 and 053: SECURITY DEFINER with the
-- fixed search path, a customer fence before every other read, and errors that raise SQLSTATE
-- 22023. No table, column, or function holds an entity value or a file body.

CREATE FUNCTION cc.record_job_execution_poll_round(p_customer text,p_execution uuid,p_step text,
  p_batch integer,p_attempt integer,p_success integer,p_failure integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; step cc.job_execution_steps;
  batch cc.job_execution_batches; job_key uuid; publication jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_step IS NULL OR p_batch IS NULL OR
      p_attempt IS NULL OR p_success IS NULL OR p_failure IS NULL OR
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
  IF batch.success_count=p_success AND batch.failure_count=p_failure THEN
    RETURN jsonb_build_object('outcome','running','successCount',p_success,
      'failureCount',p_failure,'publication',NULL);
  END IF;
  UPDATE cc.job_execution_batches b SET success_count=p_success,failure_count=p_failure
    WHERE b.execution_id=p_execution AND b.step_name=p_step AND b.batch=p_batch;
  publication:=cc.record_job_change(job_key,false);
  RETURN jsonb_build_object('outcome','running','successCount',p_success,
    'failureCount',p_failure,'publication',publication);
END;
$$;

REVOKE ALL ON FUNCTION cc.record_job_execution_poll_round(text,uuid,text,integer,integer,integer,integer)
  FROM PUBLIC;