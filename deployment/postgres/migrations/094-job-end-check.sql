-- Jobs: a job whose Kestra execution has ended never stays running (eng-lead ruling R41 (c)).
--
-- The API timer claims each open execution that is due for a check, asks Kestra whether its
-- execution ended, and only then records one try and starts the small `job_finalize` flow. The
-- worker writes the outcome. Neither function writes an execution status, a count, or an outcome,
-- and neither starts work again.
--
-- `end_check_at` is the next due time of the check and `end_tries` counts the worker calls of
-- `job_finalize`. Both columns are internal to the check: no reader names them.

ALTER TABLE cc.job_executions
  ADD COLUMN end_check_at timestamptz,
  ADD COLUMN end_tries integer NOT NULL DEFAULT 0 CHECK(end_tries>=0);

COMMENT ON COLUMN cc.job_executions.end_check_at IS
  'The earliest time the API end check claims this open execution again.';
COMMENT ON COLUMN cc.job_executions.end_tries IS
  'The number of failed-worker finalize calls started for this execution.';

CREATE INDEX job_executions_end_check ON cc.job_executions(end_check_at)
  WHERE finished_at IS NULL;

-- Claims at most `p_limit` due open executions. A row is due when it is open, its job is not
-- deleted, fewer than five tries ran, `end_check_at` is empty or past, and the Kestra execution ID
-- holds only the ID characters that the Kestra address accepts. `FOR UPDATE OF e SKIP LOCKED` is
-- the lock across API processes, and it locks no job row. The claim moves `end_check_at` 60 seconds
-- ahead, so the same row is not checked again by another process in that minute.
CREATE FUNCTION cc.claim_open_executions(p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE result jsonb;
BEGIN
  IF p_limit IS NULL OR p_limit<1 THEN
    RAISE EXCEPTION 'The end check claim is invalid.' USING ERRCODE='22023';
  END IF;
  WITH due AS (
    SELECT e.execution_id
    FROM cc.job_executions e
    JOIN cc.jobs j ON j.job_id=e.job_id
    WHERE e.finished_at IS NULL
      AND j.deleted_at IS NULL
      AND e.end_tries<5
      AND (e.end_check_at IS NULL OR e.end_check_at<=clock_timestamp())
      AND e.kestra_execution_id ~ '^[A-Za-z0-9_-]{1,64}$'
    ORDER BY e.end_check_at NULLS FIRST,e.execution_id
    LIMIT p_limit
    FOR UPDATE OF e SKIP LOCKED
  ),
  claimed AS (
    UPDATE cc.job_executions e
    SET end_check_at=clock_timestamp()+interval '60 seconds'
    FROM due d
    WHERE e.execution_id=d.execution_id
    RETURNING e.execution_id,e.job_id,e.kestra_execution_id,e.end_tries,
      (e.begun_at<clock_timestamp()-interval '10 minutes') AS old
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'customerId',j.customer_id,
    'jobId',c.job_id,
    'correlationId',j.correlation_id,
    'executionId',c.execution_id,
    'kestraExecutionId',c.kestra_execution_id,
    'tries',c.end_tries,
    'old',c.old
  ) ORDER BY c.execution_id),'[]'::jsonb)
  INTO result
  FROM claimed c
  JOIN cc.jobs j ON j.job_id=c.job_id;
  RETURN result;
END;
$$;

-- Records one try of one open execution when the caller holds the claim's `end_tries` value. A
-- repeated or stale call answers false and writes nothing. After tries 1 to 4 the next check waits
-- 5 minutes, 30 minutes, 3 hours, and 24 hours. The fifth try leaves no further claim because
-- `cc.claim_open_executions` stops below five.
CREATE FUNCTION cc.record_end_try(p_execution uuid,p_tries integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF p_execution IS NULL OR p_tries IS NULL OR p_tries<0 THEN
    RAISE EXCEPTION 'The end check try is invalid.' USING ERRCODE='22023';
  END IF;
  UPDATE cc.job_executions e
  SET end_tries=e.end_tries+1,
    end_check_at=CASE e.end_tries
      WHEN 0 THEN clock_timestamp()+interval '5 minutes'
      WHEN 1 THEN clock_timestamp()+interval '30 minutes'
      WHEN 2 THEN clock_timestamp()+interval '3 hours'
      WHEN 3 THEN clock_timestamp()+interval '24 hours'
      ELSE e.end_check_at END
  WHERE e.execution_id=p_execution AND e.end_tries=p_tries AND e.finished_at IS NULL;
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION cc.claim_open_executions(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.record_end_try(uuid,integer) FROM PUBLIC;