-- The held execution read of design section 2.5 and slice 10c (2026-12-17 ruling). A grid read
-- asks which non-terminal executions of one customer hold rows of one entity type. The answer
-- carries execution state only: no entity ID, no value, and no file body. The runtime role holds
-- no SELECT on cc.jobs or the execution tables, so the read runs here under the fixed search
-- path, the customer fence, the 22023 refusal, and the PUBLIC revoke of 041.

CREATE FUNCTION cc.entity_held_executions(p_customer text,p_types text[],p_step text)
RETURNS TABLE(job_id uuid,execution_id uuid,type text,batch_size integer,target_count integer,
  released integer[])
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF p_customer IS NULL OR p_types IS NULL OR cardinality(p_types)=0 OR p_step IS NULL THEN
    RAISE EXCEPTION 'The held execution request is invalid.' USING ERRCODE='22023';
  END IF;
  RETURN QUERY
    SELECT j.job_id,e.execution_id,j.type,j.batch_size,j.target_count,
      COALESCE((SELECT array_agg(b.batch ORDER BY b.batch)
        FROM cc.job_execution_batches b
        WHERE b.execution_id=e.execution_id AND b.step_name=p_step
          AND b.status IN ('succeeded','failed','cancelled')),ARRAY[]::integer[])
    FROM cc.jobs j JOIN cc.job_executions e ON e.job_id=j.job_id
    WHERE j.customer_id=p_customer AND j.type=ANY(p_types)
      AND e.status IN ('queued','running','awaiting-devices')
    ORDER BY j.job_id,e.number;
END;
$$;

REVOKE ALL ON FUNCTION cc.entity_held_executions(text,text[],text) FROM PUBLIC;