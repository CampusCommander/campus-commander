-- The one execution read of the job execution design (sections 4.2, 4.3, and 6.2 step 7).
-- The runtime role holds no SELECT on the four new tables (slice 3 ruling 2), so the step
-- endpoints of the worker read one execution and its step states through this function.
-- The answer holds state only: no batch row, no entity ID, and no entity value (design 4.3).
-- Conventions: SECURITY DEFINER with a fixed search path (040-job-executions.sql:6-9); the
-- customer fence runs before every other read (031-job-batches.sql:256-270); a refusal raises
-- SQLSTATE 22023 with one message; the function is revoked from PUBLIC at the file end.

-- Design 6.2 step 7 (begin answers executionId, later steps read the execution). startedAt is an
-- ISO 8601 UTC text, so the frame writes the file value without a driver date conversion. A queued
-- execution answers null. The step list follows the workflow order of the step position.
CREATE FUNCTION cc.read_job_execution(p_customer text,p_execution uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job_key uuid; answer jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL THEN
    RAISE EXCEPTION 'The execution read request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT e.job_id INTO job_key FROM cc.job_executions e WHERE e.execution_id=p_execution;
  IF job_key IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  -- The customer fence: the join to cc.jobs holds the customer of the execution.
  SELECT jsonb_build_object(
    'executionId',e.execution_id,
    'jobId',e.job_id,
    'status',e.status,
    'startedAt',to_char(e.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'cancelRequested',e.cancel_requested_at IS NOT NULL,
    'steps',COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'name',st.step_name,
        'position',st.position,
        'status',st.status,
        'batchCount',st.batch_count,
        'batchesDone',st.batches_done) ORDER BY st.position,st.step_name)
      FROM cc.job_execution_steps st WHERE st.execution_id=e.execution_id),'[]'::jsonb))
  INTO answer
  FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
  WHERE e.execution_id=p_execution AND j.customer_id=p_customer;
  IF answer IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  RETURN answer;
END;
$$;

REVOKE ALL ON FUNCTION cc.read_job_execution(text,uuid) FROM PUBLIC;