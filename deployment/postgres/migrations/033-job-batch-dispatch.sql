-- The job batch dispatcher, recovery, and closing write of card B4 (addendum sections 4.2, 4.3,
-- and 6.5). Every object here is new. No earlier object, index, function, or row changes, so the
-- old device write path and the B1 and B3 objects keep running.

-- Section 4.2. The dispatcher records the Kestra execution of the attempt it reserved. Only the
-- attempt that still holds the batch in starting records. A delayed record of a replaced attempt
-- changes nothing and answers false.
CREATE FUNCTION cc.record_job_batch_start(p_customer text,p_job uuid,p_batch integer,
  p_attempt uuid,p_execution text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE changed integer;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_batch IS NULL OR p_attempt IS NULL OR
    p_execution IS NULL OR length(p_execution) NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'The job batch start is invalid.' USING ERRCODE='22023';
  END IF;
  UPDATE cc.job_batches b SET execution_id=p_execution,changed_at=clock_timestamp()
    FROM cc.jobs j
    WHERE b.job_id=p_job AND b.batch=p_batch AND j.job_id=b.job_id AND j.customer_id=p_customer AND
      b.status='starting' AND b.attempt_id=p_attempt;
  GET DIAGNOSTICS changed=ROW_COUNT;
  RETURN changed>0;
END;
$$;

-- Section 4.3. The recovery of the timed rows ends a batch that lost its runner, returns a batch
-- with attempts left to pending, and marks a versioned batch for the closing write. It takes the
-- reservation's advisory lock first, then the job row, then the batch row, as the reservation and
-- the claim do. The lease grace is 30 seconds.
CREATE FUNCTION cc.recover_job_batches(p_customer text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE now_at timestamptz; job_row cc.jobs; batch_row cc.job_batches; changed_job uuid;
  requested boolean; stop_value text; end_reason text; mark_reason text; limit_reached boolean;
  changed_jobs uuid[]:='{}';
BEGIN
  IF p_customer IS NULL THEN
    RAISE EXCEPTION 'The job batch customer is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('cc.job-batches:'||p_customer)::bigint);
  now_at:=clock_timestamp();
  -- A pending batch holds no deadline and no lease, and an awaiting-devices batch waits for its
  -- polls, so only the two timed states enter this loop.
  FOR job_row IN SELECT j.* FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.batch_count IS NOT NULL AND
      EXISTS(SELECT 1 FROM cc.job_batches b WHERE b.job_id=j.job_id AND
        ((b.status='starting' AND b.start_deadline_at IS NOT NULL AND b.start_deadline_at<=now_at) OR
         (b.status='running' AND b.lease_expires_at IS NOT NULL AND
           b.lease_expires_at<=now_at-interval '30 seconds')))
    ORDER BY j.created_at,j.display_id FOR UPDATE LOOP
    requested:=job_row.cancel_requested_at IS NOT NULL;
    FOR batch_row IN SELECT b.* FROM cc.job_batches b WHERE b.job_id=job_row.job_id AND
      ((b.status='starting' AND b.start_deadline_at IS NOT NULL AND b.start_deadline_at<=now_at) OR
       (b.status='running' AND b.lease_expires_at IS NOT NULL AND
         b.lease_expires_at<=now_at-interval '30 seconds'))
      ORDER BY b.batch FOR UPDATE LOOP
      stop_value:=COALESCE(batch_row.stop_reason,job_row.failure);
      -- A cancel request wins over a stop, and a stop wins over the attempt limit (section 6.5
      -- step 3). A close reason that the claim or the cancel transaction already set stays.
      limit_reached:=batch_row.attempt_count>=3 AND NOT requested AND stop_value IS NULL AND
        batch_row.close_reason IS NULL;
      end_reason:=CASE WHEN requested THEN 'cancelled'
        WHEN stop_value IS NOT NULL THEN stop_value
        WHEN batch_row.close_reason IS NOT NULL THEN batch_row.close_reason
        WHEN limit_reached THEN CASE WHEN batch_row.status='starting' THEN 'orchestration-unavailable'
          ELSE 'interrupted' END
        ELSE NULL END;
      IF end_reason IS NULL THEN
        -- A batch with attempts left returns to pending. It keeps the result version and the
        -- counters, and clears the attempt, the execution, the deadline, and the lease.
        UPDATE cc.job_batches b SET status='pending',attempt_id=NULL,execution_id=NULL,
          start_deadline_at=NULL,lease_expires_at=NULL,claimed_at=NULL,heartbeat_at=NULL,
          changed_at=now_at
          WHERE b.job_id=job_row.job_id AND b.batch=batch_row.batch;
      ELSIF batch_row.result_version=0 THEN
        -- A batch without a version sent nothing, so it ends directly (section 4.3). The row follows
        -- the claim stop rows of 031:332-339.
        UPDATE cc.job_batches b SET
          status=CASE WHEN requested THEN 'cancelled' ELSE 'skipped' END,
          succeeded=0,failed=0,unknown=0,expired=0,issued=0,
          cancelled=CASE WHEN requested THEN b.item_count ELSE 0 END,
          skipped=CASE WHEN requested THEN 0 ELSE b.item_count END,
          attempt_id=NULL,execution_id=NULL,lease_expires_at=NULL,start_deadline_at=NULL,
          close_reason=end_reason,settled_at=now_at,changed_at=now_at
          WHERE b.job_id=job_row.job_id AND b.batch=batch_row.batch;
      ELSE
        -- The file holds the outcomes. The mark fences the attempt and leaves the batch open, so
        -- the closing write of section 6.5 can publish the final version. The attempt limit of a
        -- starting batch closes with interrupted (section 6.5 step 3).
        mark_reason:=CASE WHEN limit_reached AND batch_row.status='starting' THEN 'interrupted'
          ELSE end_reason END;
        UPDATE cc.job_batches b SET attempt_id=NULL,execution_id=NULL,lease_expires_at=NULL,
          start_deadline_at=NULL,close_reason=mark_reason,changed_at=now_at
          WHERE b.job_id=job_row.job_id AND b.batch=batch_row.batch;
      END IF;
      IF NOT (batch_row.job_id=ANY(changed_jobs)) THEN
        changed_jobs:=array_append(changed_jobs,batch_row.job_id);
      END IF;
    END LOOP;
  END LOOP;
  -- Each changed job runs the fan-in once (section 8).
  FOREACH changed_job IN ARRAY changed_jobs LOOP
    PERFORM cc.fan_in_job_batches(changed_job);
  END LOOP;
  -- The closing write list of section 4.3: every open batch with a close reason, a version, and no
  -- live lease. It includes the marks that an earlier claim set.
  RETURN (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'customerId',j.customer_id,'jobId',j.job_id,'displayId',j.display_id,'kind',j.kind,
      'batch',b.batch,'itemCount',b.item_count,'closeReason',b.close_reason,
      'inputArtifactId',b.input_artifact_id,
      'resultArtifactId',b.result_artifact_id,'resultVersion',b.result_version)
      ORDER BY j.display_id,b.batch),'[]'::jsonb)
    FROM cc.job_batches b JOIN cc.jobs j ON j.job_id=b.job_id
    WHERE j.customer_id=p_customer AND b.status IN ('pending','starting','running') AND
      b.close_reason IS NOT NULL AND b.result_version>0 AND b.result_artifact_id IS NOT NULL AND
      (b.lease_expires_at IS NULL OR b.lease_expires_at<=clock_timestamp()));
END;
$$;

-- Section 6.5. The closing write settles a batch that holds a version and has no runner. The
-- checks run under the locks of 031:442-453, before any state changes. A failed check answers
-- rejected and changes nothing.
CREATE FUNCTION cc.close_job_batch(p_customer text,p_job uuid,p_batch integer,p_version integer,
  p_result_artifact_id text,p_counts jsonb,p_next_poll_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; batch cc.job_batches; now_at timestamptz; issue_count integer; total integer;
  batch_status text; fan jsonb;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_batch IS NULL OR p_version IS NULL OR p_version<1 OR
    p_result_artifact_id IS NULL OR NOT cc.job_batch_counts_valid(p_counts) THEN
    RAISE EXCEPTION 'The job batch close is invalid.' USING ERRCODE='22023';
  END IF;
  issue_count:=(p_counts->>'issued')::integer;
  IF issue_count>0 AND p_next_poll_at IS NULL THEN
    RAISE EXCEPTION 'The command poll schedule is required.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.batch_count IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch FOR UPDATE;
  IF batch.job_id IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  PERFORM 1 FROM cc.artifacts a WHERE a.id=p_result_artifact_id FOR KEY SHARE;
  now_at:=clock_timestamp();
  total:=(p_counts->>'succeeded')::integer+(p_counts->>'failed')::integer+
    (p_counts->>'unknown')::integer+(p_counts->>'skipped')::integer+
    (p_counts->>'cancelled')::integer+(p_counts->>'expired')::integer+issue_count;
  IF batch.close_reason IS NULL THEN
    RETURN jsonb_build_object('outcome','rejected','reason','close-reason-missing');
  END IF;
  IF batch.status NOT IN ('pending','starting','running') THEN
    RETURN jsonb_build_object('outcome','rejected','reason','superseded');
  END IF;
  IF batch.lease_expires_at IS NOT NULL AND batch.lease_expires_at>now_at THEN
    RETURN jsonb_build_object('outcome','rejected','reason','lease-active');
  END IF;
  IF p_version<>batch.result_version+1 THEN
    RETURN jsonb_build_object('outcome','rejected','reason','version-conflict');
  END IF;
  -- Every item carries an outcome after the closing write (section 6.5 step 3).
  IF total<>batch.item_count THEN
    RETURN jsonb_build_object('outcome','rejected','reason','counts-incomplete');
  END IF;
  UPDATE cc.job_batches b SET result_artifact_id=p_result_artifact_id,result_version=p_version,
    succeeded=(p_counts->>'succeeded')::integer,failed=(p_counts->>'failed')::integer,
    unknown=(p_counts->>'unknown')::integer,skipped=(p_counts->>'skipped')::integer,
    cancelled=(p_counts->>'cancelled')::integer,expired=(p_counts->>'expired')::integer,
    issued=issue_count,next_poll_at=p_next_poll_at,poll_attempt=NULL,poll_lease_expires_at=NULL,
    changed_at=now_at
    WHERE b.job_id=p_job AND b.batch=p_batch;
  -- A closing write has no runner attempt.
  PERFORM cc.apply_job_batch_version(p_customer,p_job,p_batch,NULL::uuid,p_version,
    p_result_artifact_id,true);
  batch_status:=CASE WHEN issue_count>0 THEN 'awaiting-devices' ELSE 'settled' END;
  UPDATE cc.job_batches b SET status=batch_status,attempt_id=NULL,execution_id=NULL,
    lease_expires_at=NULL,start_deadline_at=NULL,
    settled_at=CASE WHEN batch_status='settled' THEN now_at ELSE NULL END,
    next_poll_at=CASE WHEN batch_status='settled' THEN NULL ELSE p_next_poll_at END,
    changed_at=now_at
    WHERE b.job_id=p_job AND b.batch=p_batch;
  -- The final version adds the batch-result audit row (section 2.6).
  INSERT INTO cc.job_audit_files(job_id,role,batch,result_version,artifact_id)
    VALUES(p_job,'batch-result',p_batch,p_version,p_result_artifact_id);
  fan:=cc.fan_in_job_batches(p_job);
  RETURN jsonb_build_object('outcome','closed','jobId',p_job,'batch',p_batch,'version',p_version,
    'resultArtifactId',p_result_artifact_id,
    'batchStatus',(SELECT b.status FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch),
    'counters',p_counts,'job',fan);
END;
$$;

REVOKE ALL ON FUNCTION cc.record_job_batch_start(text,uuid,integer,uuid,text),
  cc.recover_job_batches(text),
  cc.close_job_batch(text,uuid,integer,integer,text,jsonb,timestamptz) FROM PUBLIC;