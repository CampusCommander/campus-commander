-- Review round 1 of card t_d9c51c96. The send gate of a job external step reads the cancel
-- request and records the operation start in one transaction under the same shared row locks.
-- The earlier claim-only gate released its locks before the worker awaited its journal write.
--
-- `send_started_at` is the first admitted send of the batch and `send_count` rises with every
-- admitted send, including retries and later rounds. A cancel request committed before this
-- function reads the execution row returns `cancelled` and writes no start record. A cancel
-- request that arrives while the locks are held waits until the commit; the operation therefore
-- started first and keeps its real outcome (card scope item 3).

ALTER TABLE cc.job_execution_batches
  ADD COLUMN send_started_at timestamptz,
  ADD COLUMN send_count integer NOT NULL DEFAULT 0 CHECK(send_count>=0),
  ADD CONSTRAINT job_execution_batches_send_start CHECK(
    (send_started_at IS NULL)=(send_count=0));
COMMENT ON COLUMN cc.job_execution_batches.send_started_at IS
  'The first send admission recorded under the batch row locks.';
COMMENT ON COLUMN cc.job_execution_batches.send_count IS
  'The number of send admissions recorded under the batch row locks.';

-- Admission is the last read of the cancel state before a Google request leaves the worker.
-- The lock order stays the 040 order: job row, execution, step, batch. A terminal batch answers
-- done, another attempt answers stale, and a cancel request answers cancelled without a write.
CREATE FUNCTION cc.begin_job_execution_send(p_customer text,p_execution uuid,p_step text,
  p_batch integer,p_attempt integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; step cc.job_execution_steps;
  batch cc.job_execution_batches; job_key uuid; requested boolean;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_step IS NULL OR p_batch IS NULL OR
      p_attempt IS NULL OR p_batch<0 OR p_attempt<0 THEN
    RAISE EXCEPTION 'The job send admission is invalid.' USING ERRCODE='22023';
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
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RAISE EXCEPTION 'The execution is terminal.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO step FROM cc.job_execution_steps st WHERE st.execution_id=p_execution AND
    st.step_name=p_step FOR UPDATE;
  IF step.execution_id IS NULL OR step.status<>'running' THEN
    RAISE EXCEPTION 'The execution step does not run.' USING ERRCODE='22023';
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
  IF requested THEN
    RETURN jsonb_build_object('outcome','cancelled','cancelRequested',true);
  END IF;
  UPDATE cc.job_execution_batches b SET
    send_started_at=COALESCE(b.send_started_at,clock_timestamp()),
    send_count=b.send_count+1
    WHERE b.execution_id=p_execution AND b.step_name=p_step AND b.batch=p_batch;
  RETURN jsonb_build_object('outcome','started','cancelRequested',false,
    'sendCount',batch.send_count+1);
END;
$$;

REVOKE ALL ON FUNCTION cc.begin_job_execution_send(text,uuid,text,integer,integer) FROM PUBLIC;