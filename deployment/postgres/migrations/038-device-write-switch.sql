-- The device write switch of card B9a (fan-out addendum sections 2.1, 3, 4.2, 11, and 16 row B9).
-- Every statement is a new function or a replaced definition of the same signature, except the one
-- write slot of section 2.1 row 1. No table, row, or file of 001 to 037 changes. The old device
-- write path keeps running and its suites pass unchanged until card B10 removes it.

-- Section 2.1 row 1 and J1. The write slot covers the user kinds only. A pipeline job always holds
-- a batch count (032:115-117), so the filter frees every job that a B9 producer creates. An old
-- device write job keeps its slot until card B10 removes the old path.
DROP INDEX cc.jobs_one_running;
CREATE UNIQUE INDEX jobs_one_running ON cc.jobs(customer_id)
  WHERE kind IN ('device-update','device-command','device-status','user-schema-change',
    'user-attribute-update') AND status='running' AND batch_count IS NULL;

-- Section 2.1 row 2 and J1. The admission repeats 029:1410-1498 with one more filter: a running
-- pipeline job holds no write slot and never holds back a user-kind job. `jobs_admission` stays,
-- because a pipeline job inserts as running (032:116) and never takes accepted, queued, or held.
CREATE OR REPLACE FUNCTION cc.admit_device_update_job(p_customer text,p_held boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; candidates cc.jobs[]:='{}'; admitted jsonb:=NULL; now_at timestamptz; running boolean;
  token uuid; label text; awaited uuid; waiting boolean;
BEGIN
  -- S2: the admission holds no fence without its customer. A null hold flag rejects before any lock, so an
  -- unknown hold state never admits a job (section 6.5 step 1: admission fails closed).
  IF p_customer IS NULL OR p_held IS NULL THEN
    RAISE EXCEPTION 'The device update job does not exist.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('cc.job-admission:'||p_customer)::bigint);
  -- S1: every pending header locks first, in admission order.
  FOR job IN SELECT j.* FROM cc.jobs j WHERE j.customer_id=p_customer AND j.kind IN ('device-update','device-command','device-status','user-schema-change','user-attribute-update')
      AND j.status IN ('accepted','queued','held') ORDER BY j.target_count,j.created_at,j.display_id FOR UPDATE LOOP
    candidates:=candidates||job;
  END LOOP;
  -- S1 (round 3, R2-F3): the clock reads after every header wait, before the validation and before the
  -- detail lock, on every path. The admitted path reads it again after its detail wait below.
  now_at:=clock_timestamp();
  -- S1 (round 2): the one-running flag reads after every header wait, so a job that ended in a wait
  -- leaves the write slot free for this admission. The category and value kinds hold the same write
  -- slot (E8).
  SELECT EXISTS(SELECT 1 FROM cc.jobs j WHERE j.customer_id=p_customer AND j.kind IN ('device-update','device-command','device-status','user-schema-change','user-attribute-update') AND j.status='running' AND j.batch_count IS NULL)
    INTO running;
  -- S1 (round 3): a status change publishes, and the publication row references the connection row. A
  -- credential read holds that row FOR UPDATE (008), so the connection row locks here, after the validation,
  -- and no publication insert waits on it. After that wait the clock and the one-running flag read again.
  IF cardinality(candidates)>0 THEN
    PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
    now_at:=clock_timestamp();
    SELECT EXISTS(SELECT 1 FROM cc.jobs j WHERE j.customer_id=p_customer AND j.kind IN ('device-update','device-command','device-status','user-schema-change','user-attribute-update') AND
      j.status='running' AND j.batch_count IS NULL) INTO running;
  END IF;
  label:=CASE WHEN p_held THEN 'held' ELSE 'queued' END;
  FOREACH job IN ARRAY candidates LOOP
    -- A status job of an import plan waits for its update job (design section 3, "The wait"). The
    -- awaited header reads without a lock, and final means a finished status, cancelled included.
    -- A candidate that still waits keeps the queue and never takes the write slot or the dispatch.
    -- A category job and a value job hold no awaited job, so the read finds no row and the candidate
    -- never waits.
    SELECT u.wait_for_job_id INTO awaited FROM cc.device_update_jobs u WHERE u.job_id=job.job_id;
    waiting:=awaited IS NOT NULL AND NOT EXISTS(SELECT 1 FROM cc.jobs w WHERE w.job_id=awaited AND
      w.finished_at IS NOT NULL);
    IF waiting THEN
      -- The unfinished dependency decides before the hold flag: a candidate that still waits keeps the
      -- queue and never takes the write slot, the dispatch, or the held label (design section 3, "The
      -- wait"; review round 1, R5).
      IF job.status<>'queued' THEN
        UPDATE cc.jobs SET status='queued' WHERE job_id=job.job_id;
        PERFORM cc.record_job_change(job.job_id,true);
      END IF;
    ELSIF running OR p_held THEN
      IF job.status<>label THEN
        UPDATE cc.jobs SET status=label WHERE job_id=job.job_id;
        PERFORM cc.record_job_change(job.job_id,true);
      END IF;
    ELSIF admitted IS NULL THEN
      -- S1: the detail row locks after the validation. The clock reads again after the header, connection, and
      -- detail waits, so a long wait never consumes the start window (round 2, round 3).
      IF job.kind='user-schema-change' THEN
        PERFORM 1 FROM cc.user_schema_change_jobs u WHERE u.job_id=job.job_id FOR UPDATE;
      ELSIF job.kind='user-attribute-update' THEN
        PERFORM 1 FROM cc.user_attribute_update_jobs u WHERE u.job_id=job.job_id FOR UPDATE;
      ELSE
        PERFORM 1 FROM cc.device_update_jobs u WHERE u.job_id=job.job_id FOR UPDATE;
      END IF;
      now_at:=clock_timestamp();
      UPDATE cc.jobs SET status='running',admitted_at=now_at WHERE job_id=job.job_id;
      IF job.kind='user-schema-change' THEN
        UPDATE cc.user_schema_change_jobs SET dispatch_token=gen_random_uuid(),dispatch_count=1,
          start_deadline_at=now_at+interval '120 seconds' WHERE job_id=job.job_id RETURNING dispatch_token INTO token;
      ELSIF job.kind='user-attribute-update' THEN
        UPDATE cc.user_attribute_update_jobs SET dispatch_token=gen_random_uuid(),dispatch_count=1,
          start_deadline_at=now_at+interval '120 seconds' WHERE job_id=job.job_id RETURNING dispatch_token INTO token;
      ELSE
        UPDATE cc.device_update_jobs SET dispatch_token=gen_random_uuid(),dispatch_count=1,
          start_deadline_at=now_at+interval '120 seconds' WHERE job_id=job.job_id RETURNING dispatch_token INTO token;
      END IF;
      PERFORM cc.record_job_change(job.job_id,true);
      admitted:=jsonb_build_object('jobId',job.job_id,'displayId',job.display_id,'dispatchToken',token,
        'correlationId',job.correlation_id,'targetCount',job.target_count,'kind',job.kind);
    ELSE
      UPDATE cc.jobs SET status='queued' WHERE job_id=job.job_id;
      PERFORM cc.record_job_change(job.job_id,true);
    END IF;
  END LOOP;
  RETURN admitted;
END;
$$;

-- Section 4.2 and the import wait. The reservation repeats 031:195-252 with one more pick rule: a
-- status job of an import plan waits for its update job until that job finishes, cancelled included
-- (import design line 132). The update job's terminal fan-in records a job change, so the next
-- dispatcher pass reserves the status job (J11). Every other line is the released one.
CREATE OR REPLACE FUNCTION cc.reserve_job_batches(p_customer text,p_installer_concurrency integer DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE settings jsonb; free integer; now_at timestamptz; picked record; attempt uuid;
  reserved jsonb:='[]'::jsonb; step integer; claimed_batch integer; attempt_number integer;
  artifact text; locked cc.jobs;
BEGIN
  IF p_customer IS NULL THEN
    RAISE EXCEPTION 'The job batch customer is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('cc.job-batches:'||p_customer)::bigint);
  now_at:=clock_timestamp();
  settings:=cc.job_settings(p_customer,p_installer_concurrency);
  free:=LEAST((settings->>'batchConcurrency')::integer-
    (SELECT count(*) FROM cc.job_batches b JOIN cc.jobs j ON j.job_id=b.job_id
      WHERE j.customer_id=p_customer AND b.status IN ('starting','running')),64);
  FOR step IN 1..GREATEST(free,0) LOOP
    -- The order of section 4.2 step 2: fewest active batches, then the oldest dispatch (null first),
    -- then the oldest job, then the display ID. A batch that a stop closed is never reserved again.
    SELECT j.job_id,j.display_id,j.kind,j.correlation_id INTO picked
      FROM cc.jobs j
      WHERE j.customer_id=p_customer AND j.status='running' AND j.batch_count IS NOT NULL AND
        j.cancel_requested_at IS NULL AND
        NOT EXISTS(SELECT 1 FROM cc.device_update_jobs u JOIN cc.jobs w ON w.job_id=u.wait_for_job_id
          WHERE u.job_id=j.job_id AND w.finished_at IS NULL) AND
        EXISTS(SELECT 1 FROM cc.job_batches b WHERE b.job_id=j.job_id AND b.status='pending' AND
          b.close_reason IS NULL)
      ORDER BY (SELECT count(*) FROM cc.job_batches b WHERE b.job_id=j.job_id AND
          b.status IN ('starting','running')),
        j.last_dispatched_at ASC NULLS FIRST,j.created_at,j.display_id
      LIMIT 1;
    EXIT WHEN picked.job_id IS NULL;
    -- The lowest pending batch of that job.
    SELECT b.batch,b.input_artifact_id INTO claimed_batch,artifact FROM cc.job_batches b
      WHERE b.job_id=picked.job_id AND b.status='pending' AND b.close_reason IS NULL
      ORDER BY b.batch LIMIT 1;
    EXIT WHEN claimed_batch IS NULL;
    -- The header lock waits for a cancellation that commits during this pass. The eligibility repeats
    -- under the lock, so a cancelled job takes no reservation and no bookkeeping change (review R3).
    SELECT * INTO locked FROM cc.jobs j WHERE j.job_id=picked.job_id FOR UPDATE;
    CONTINUE WHEN locked.job_id IS NULL OR locked.status<>'running' OR locked.batch_count IS NULL OR
      locked.cancel_requested_at IS NOT NULL;
    attempt:=gen_random_uuid();
    -- The job row locks first, then the batch row, so a claim and a reservation never wait in a cycle.
    UPDATE cc.job_batches b SET status='starting',attempt_id=attempt,
      attempt_count=b.attempt_count+1,start_deadline_at=now_at+interval '120 seconds',
      lease_expires_at=NULL,claimed_at=NULL,heartbeat_at=NULL,changed_at=now_at
      WHERE b.job_id=picked.job_id AND b.batch=claimed_batch AND b.status='pending' AND
        b.close_reason IS NULL
      RETURNING b.attempt_count INTO attempt_number;
    CONTINUE WHEN attempt_number IS NULL;
    UPDATE cc.jobs SET last_dispatched_at=now_at WHERE job_id=picked.job_id;
    reserved:=reserved||jsonb_build_object('customerId',p_customer,'jobId',picked.job_id,
      'displayId',picked.display_id,'kind',picked.kind,'batch',claimed_batch,
      'attemptId',attempt,'attemptCount',attempt_number,'inputArtifactId',artifact,
      'correlationId',picked.correlation_id);
  END LOOP;
  RETURN reserved;
END;
$$;

-- Section 11 and cancel design items 7 and 8. The batch cancel of 037:14-112, plus the waiting status
-- jobs of an import's update job. Each waiting header locks after the update's open batches, in
-- display ID order, each with its open batches in batch order, so a later-created job never overtakes
-- an earlier display ID. The principal and connection locks and the authority recheck stay after the
-- last of these locks (037:58-73). Each waiting job receives the same request columns, ends its
-- never-sent batches cancelled, runs one fan-in, and keeps one audit row.
CREATE OR REPLACE FUNCTION cc.request_job_batch_cancel(p_actor uuid,p_version integer,p_customer text,
  p_display_id text,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; now_at timestamptz; open_batches cc.job_batches[]:='{}'; open_batch cc.job_batches;
  update_detail cc.device_update_jobs; waiting_jobs cc.jobs[]:='{}'; waiting_job cc.jobs;
  waiting_batches cc.job_batches[]:='{}'; waiting_batch cc.job_batches;
BEGIN
  IF p_actor IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR p_correlation IS NULL THEN
    RAISE EXCEPTION 'The cancel request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Section 11 lock order: the customer batch lock first.
  PERFORM pg_advisory_xact_lock(hashtext('cc.job-batches:'||p_customer)::bigint);
  SELECT * INTO job FROM cc.jobs j WHERE j.customer_id=p_customer AND j.display_id=p_display_id
    FOR UPDATE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  -- Only a pipeline job holds batches. Card B9 routes every other job to `cc.request_job_cancel`.
  IF job.batch_count IS NULL THEN
    RAISE EXCEPTION 'The job holds no batches.' USING ERRCODE='22023';
  END IF;
  -- The refusals and their order stay those of 029:1170-1226, so a refused person learns nothing
  -- about the job.
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  IF job.requested_by<>p_actor AND NOT EXISTS(SELECT 1 FROM cc.application_grants g
      WHERE g.principal_id=p_actor AND g.action='jobs:manage' AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'The cancel is not permitted.' USING DETAIL='cancel-not-permitted';
  END IF;
  -- A header that holds a request answers repeated and keeps the first person and time. A repeated
  -- request writes no second audit row.
  IF job.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','repeated');
  END IF;
  IF job.finished_at IS NOT NULL THEN
    RAISE EXCEPTION 'The job has finished.' USING DETAIL='job-finished';
  END IF;
  -- The open batch rows lock in batch order, as the reservation, the claim, and the publish take
  -- them. A batch that waits for its command polls, or that already ended, stays out of this set.
  FOR open_batch IN SELECT b.* FROM cc.job_batches b WHERE b.job_id=job.job_id AND
      b.status IN ('pending','starting','running') ORDER BY b.batch FOR UPDATE LOOP
    open_batches:=open_batches||open_batch;
  END LOOP;
  -- The waiting status jobs of an import's update job lock after the update's open batches (cancel
  -- design item 8), in display ID order. Each one locks its own open batches in batch order, so the
  -- later write below never waits on a row that this call holds.
  IF job.kind='device-update' THEN
    SELECT * INTO update_detail FROM cc.device_update_jobs u WHERE u.job_id=job.job_id;
    IF update_detail.import_job_id IS NOT NULL THEN
      FOR waiting_job IN SELECT w.* FROM cc.jobs w JOIN cc.device_update_jobs u ON u.job_id=w.job_id
          WHERE u.wait_for_job_id=job.job_id AND w.finished_at IS NULL
          ORDER BY w.display_id FOR UPDATE OF w LOOP
        waiting_jobs:=waiting_jobs||waiting_job;
        FOR waiting_batch IN SELECT b.* FROM cc.job_batches b WHERE b.job_id=waiting_job.job_id AND
            b.status IN ('pending','starting','running') ORDER BY b.batch FOR UPDATE LOOP
          waiting_batches:=waiting_batches||waiting_batch;
        END LOOP;
      END LOOP;
    END IF;
  END IF;
  -- The request names the actor and the publication names the connection row. The principal row
  -- locks before the connection row, as the credential functions take them.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The job row lock guards the job, not the person. An access change that committed during either
  -- wait above leaves the early checks stale, so both rules run again after the last blocking lock
  -- and before the first write. `cc.job_visible` holds the enabled state and the permission version.
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  IF job.requested_by<>p_actor AND NOT EXISTS(SELECT 1 FROM cc.application_grants g
      WHERE g.principal_id=p_actor AND g.action='jobs:manage' AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'The cancel is not permitted.' USING DETAIL='cancel-not-permitted';
  END IF;
  -- A job that waits for its command polls holds nothing to stop (cancel design line 110). A job
  -- without a pending, starting, or running batch holds nothing to stop either.
  IF job.status='awaiting-devices' OR cardinality(open_batches)=0 THEN
    RAISE EXCEPTION 'The job holds no work to stop.' USING DETAIL='nothing-to-stop';
  END IF;
  now_at:=clock_timestamp();
  UPDATE cc.jobs SET cancel_requested_at=now_at,cancel_requested_by=p_actor WHERE job_id=job.job_id;
  FOREACH open_batch IN ARRAY open_batches LOOP
    -- A running batch keeps its rows. Its runner reads the request at its next renewal or publish
    -- (section 6.2), and its final version gives the unsent items cancelled.
    CONTINUE WHEN open_batch.status='running';
    IF open_batch.result_version=0 THEN
      -- A batch without a version sent nothing, so it ends here. It takes the rows of 031:331-339:
      -- the attempt, the execution, the lease, and the start deadline clear, and a later claim of
      -- the cleared attempt answers superseded.
      UPDATE cc.job_batches b SET status='cancelled',
        succeeded=0,failed=0,unknown=0,expired=0,issued=0,
        cancelled=b.item_count,skipped=0,
        attempt_id=NULL,execution_id=NULL,lease_expires_at=NULL,start_deadline_at=NULL,
        close_reason='cancelled',settled_at=now_at,changed_at=now_at
        WHERE b.job_id=job.job_id AND b.batch=open_batch.batch;
    ELSE
      -- The file holds the outcomes. The fence of 031:340-345 records the close reason and clears
      -- the attempt, so the B4 recovery lists the batch and the closing write publishes its final
      -- version (section 6.5).
      UPDATE cc.job_batches b SET attempt_id=NULL,execution_id=NULL,lease_expires_at=NULL,
        start_deadline_at=NULL,close_reason='cancelled',changed_at=now_at
        WHERE b.job_id=job.job_id AND b.batch=open_batch.batch;
    END IF;
  END LOOP;
  -- One fan-in records the change and derives the status. A job whose batches all ended in this
  -- transaction ends cancelled.
  PERFORM cc.fan_in_job_batches(job.job_id);
  -- The same request lands on each waiting status job of an import's update job. Each one takes the
  -- rows of 037:85-101 for its own batches, runs one fan-in, and keeps one audit row for the one
  -- request (design section 3, "The cancel").
  FOREACH waiting_job IN ARRAY waiting_jobs LOOP
    UPDATE cc.jobs SET cancel_requested_at=now_at,cancel_requested_by=p_actor
      WHERE job_id=waiting_job.job_id;
    FOREACH waiting_batch IN ARRAY waiting_batches LOOP
      CONTINUE WHEN waiting_batch.job_id<>waiting_job.job_id OR waiting_batch.status='running';
      IF waiting_batch.result_version=0 THEN
        UPDATE cc.job_batches b SET status='cancelled',
          succeeded=0,failed=0,unknown=0,expired=0,issued=0,
          cancelled=b.item_count,skipped=0,
          attempt_id=NULL,execution_id=NULL,lease_expires_at=NULL,start_deadline_at=NULL,
          close_reason='cancelled',settled_at=now_at,changed_at=now_at
          WHERE b.job_id=waiting_job.job_id AND b.batch=waiting_batch.batch;
      ELSE
        UPDATE cc.job_batches b SET attempt_id=NULL,execution_id=NULL,lease_expires_at=NULL,
          start_deadline_at=NULL,close_reason='cancelled',changed_at=now_at
          WHERE b.job_id=waiting_job.job_id AND b.batch=waiting_batch.batch;
      END IF;
    END LOOP;
    PERFORM cc.fan_in_job_batches(waiting_job.job_id);
    INSERT INTO cc.security_events(id,actor_id,event,correlation_id,detail)
      VALUES(gen_random_uuid(),p_actor,'job-cancel-requested',p_correlation,waiting_job.display_id);
  END LOOP;
  -- One audit row per request. The display ID names the job, and the row holds no reason.
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,detail)
    VALUES(gen_random_uuid(),p_actor,'job-cancel-requested',p_correlation,job.display_id);
  RETURN jsonb_build_object('outcome','requested');
END;
$$;

-- Section 3 lines 207-209. The import link of 017:2062-2209, with one change: each operation number
-- comes from the preview targets, as the rank of the eligible target among the eligible targets of
-- its preview by ordinal. The planner numbers items the same way, and so does today's confirmation
-- (017:4581), so an old job gets the same numbers as before. The function reads no
-- `cc.device_update_operations`, and the link writes the job and the operation number only: no
-- outcome lands in a table (J16, J18). The caller runs this before
-- `cc.drop_confirmed_preview_targets`, because it reads the preview targets.
CREATE OR REPLACE FUNCTION cc.link_device_import_jobs(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_plan_id uuid,p_previews jsonb,p_not_run jsonb,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; detail cc.device_import_jobs; now_at timestamptz; bad integer;
  linked integer; plan jsonb;
BEGIN
  -- The reasons arrive through cc.mark_device_import_changes in pages of 250, so this list is one page
  -- at most and no call carries the whole plan (design section 7, "Bounded serialization"; review
  -- round 1, R2).
  p_not_run:=COALESCE(p_not_run,'[]'::jsonb);
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR p_plan_id IS NULL OR
    p_correlation IS NULL OR p_previews IS NULL OR jsonb_typeof(p_previews)<>'array' OR
    jsonb_array_length(p_previews) NOT BETWEEN 1 AND 7 OR jsonb_typeof(p_not_run)<>'array' OR
    jsonb_array_length(p_not_run)>250 THEN
    RAISE EXCEPTION 'The plan links are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_previews) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'string' OR NOT pg_input_is_valid(e #>> '{}','uuid');
  IF bad>0 OR (SELECT count(DISTINCT e #>> '{}') FROM jsonb_array_elements(p_previews) e)<>
      jsonb_array_length(p_previews) THEN
    RAISE EXCEPTION 'The plan links are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_not_run) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      CASE WHEN jsonb_typeof(e->'ordinal')='number' AND pg_input_is_valid(e->>'ordinal','integer')
        THEN (e->>'ordinal')::integer<0 ELSE true END OR
      COALESCE(e->>'reason','') NOT IN ('changed-after-validation','no-change-needed','removed',
        'status-unknown','device-deprovisioned','device-active','device-disabled');
  IF bad>0 THEN
    RAISE EXCEPTION 'The plan links are invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-import' THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF job.requested_by<>p_actor OR NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action IN ('devices:read','devices:write','devices:bulk-actions') AND
      (g.scope='{"kind":"platform"}'::jsonb OR
        (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))
      GROUP BY g.principal_id HAVING count(DISTINCT g.action)=3) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  SELECT * INTO detail FROM cc.device_import_jobs i WHERE i.job_id=p_job FOR UPDATE;
  now_at:=clock_timestamp();
  IF detail.plan_id IS NULL OR detail.plan_id<>p_plan_id THEN
    RETURN jsonb_build_object('outcome','conflict');
  END IF;
  IF detail.plan_state IS DISTINCT FROM 'open' THEN
    RETURN jsonb_build_object('outcome','conflict');
  END IF;
  IF detail.plan_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','expired','expiresAt',detail.plan_expires_at);
  END IF;
  -- Every named preview belongs to this caller, this customer, and a confirmed job.
  SELECT count(*) INTO bad FROM cc.device_update_previews p
    WHERE p.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e)
      AND p.customer_id=p_customer AND p.created_by=p_actor AND p.job_id IS NOT NULL;
  IF bad<>jsonb_array_length(p_previews) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- S1: the change rows lock after the header and the detail row, before the first write.
  PERFORM 1 FROM cc.device_import_changes c WHERE c.job_id=p_job ORDER BY c.ordinal FOR UPDATE;
  -- The import links of every job of the plan, and the wait of each status job on the plan's one
  -- update job. A plan without a field change sets no wait.
  UPDATE cc.device_update_jobs u SET import_job_id=p_job
  FROM cc.device_update_previews p
  WHERE p.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e)
    AND u.job_id=p.job_id;
  UPDATE cc.device_update_jobs u SET wait_for_job_id=(
      SELECT p2.job_id FROM cc.device_update_previews p2
      WHERE p2.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e)
        AND p2.action='annotated-location')
  WHERE u.job_id IN (SELECT p3.job_id FROM cc.device_update_previews p3
      WHERE p3.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e)
        AND p3.action IN ('disable','reenable','deprovision'))
    AND EXISTS(SELECT 1 FROM cc.device_import_changes c WHERE c.job_id=p_job AND c.change_type='field')
    AND EXISTS(SELECT 1 FROM cc.device_update_previews p2
      WHERE p2.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e)
        AND p2.action='annotated-location');
  -- The reasons of the caller land before the links, and a reason that the caller names wins over the
  -- derived one. A field change links to its device operation and its field row.
  UPDATE cc.device_import_changes c SET not_run_reason=n.reason
  FROM (SELECT (e->>'ordinal')::integer AS ordinal,e->>'reason' AS reason
    FROM jsonb_array_elements(p_not_run) e) n
  WHERE c.job_id=p_job AND c.ordinal=n.ordinal AND c.linked_job_id IS NULL AND c.not_run_reason IS NULL;
  UPDATE cc.device_import_changes c SET linked_job_id=g.job_id,operation_number=g.operation_number
  FROM (SELECT DISTINCT c2.ordinal,p.job_id,
      (SELECT count(*)::integer FROM cc.device_update_preview_targets r
        WHERE r.preview_id=p.preview_id AND r.disposition='eligible' AND r.ordinal<=t.ordinal)
        AS operation_number
    FROM cc.device_import_changes c2
    JOIN cc.device_update_previews p ON
      p.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e)
      AND p.action='annotated-location'
    JOIN cc.device_update_preview_targets t ON t.preview_id=p.preview_id AND
      t.device_id=c2.device_id AND t.disposition='eligible'
    JOIN cc.device_update_target_fields f ON f.preview_id=t.preview_id AND f.ordinal=t.ordinal AND
      f.field=c2.field AND f.disposition='eligible'
    WHERE c2.job_id=p_job AND c2.change_type='field') g
  WHERE c.job_id=p_job AND c.ordinal=g.ordinal AND c.linked_job_id IS NULL AND
    c.not_run_reason IS NULL;
  -- A status change links to its status job and its device operation.
  UPDATE cc.device_import_changes c SET linked_job_id=g.job_id,operation_number=g.operation_number
  FROM (SELECT DISTINCT c2.ordinal,p.job_id,
      (SELECT count(*)::integer FROM cc.device_update_preview_targets r
        WHERE r.preview_id=p.preview_id AND r.disposition='eligible' AND r.ordinal<=t.ordinal)
        AS operation_number
    FROM cc.device_import_changes c2
    JOIN cc.device_update_previews p ON
      p.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e)
      AND p.action=c2.status_action
    JOIN cc.device_update_preview_targets t ON t.preview_id=p.preview_id AND
      t.device_id=c2.device_id AND t.disposition='eligible'
    WHERE c2.job_id=p_job AND c2.change_type='status') g
  WHERE c.job_id=p_job AND c.ordinal=g.ordinal AND c.linked_job_id IS NULL AND
    c.not_run_reason IS NULL;
  -- A change whose device left the inventory reads removed.
  UPDATE cc.device_import_changes c SET not_run_reason='removed'
  WHERE c.job_id=p_job AND c.linked_job_id IS NULL AND c.not_run_reason IS NULL AND
    NOT EXISTS(SELECT 1 FROM cc.devices d WHERE d.customer_id=p_customer AND
      d.device_id=c.device_id AND d.removed_at IS NULL);
  SELECT count(*) INTO bad FROM cc.device_import_changes c
    WHERE c.job_id=p_job AND c.linked_job_id IS NULL AND c.not_run_reason IS NULL;
  IF bad>0 THEN
    RAISE EXCEPTION 'The import links are incomplete.' USING ERRCODE='22023';
  END IF;
  -- The plan is executed once, with the receipts of its jobs in run order.
  UPDATE cc.device_import_jobs i SET plan_state='executed',plan_revision=i.plan_revision+1,
    plan_changed_by=p_actor,plan_changed_at=now_at,
    execute_receipts=(SELECT COALESCE(jsonb_agg(cc.device_update_receipt(p.job_id) ORDER BY e.ord),'[]'::jsonb)
      FROM jsonb_array_elements(p_previews) WITH ORDINALITY e(value,ord)
      JOIN cc.device_update_previews p ON p.preview_id=(e.value #>> '{}')::uuid)
  WHERE i.job_id=p_job RETURNING * INTO detail;
  PERFORM cc.record_job_change(p_job,true);
  -- One audit row names the import job that ran.
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,detail)
    VALUES(gen_random_uuid(),p_actor,'device-import-executed',p_correlation,job.display_id);
  SELECT count(*) INTO linked FROM cc.device_import_changes c
    WHERE c.job_id=p_job AND c.linked_job_id IS NOT NULL;
  plan:=jsonb_build_object('planId',detail.plan_id,'revision',detail.plan_revision,
    'state',detail.plan_state,'expiresAt',detail.plan_expires_at,
    'changedBy',detail.plan_changed_by,'changedAt',detail.plan_changed_at);
  RETURN jsonb_build_object('outcome','executed','plan',plan,'receipts',detail.execute_receipts,
    'linked',linked);
END;
$$;

-- Section 2.3 and J16. The receipt of 017:3955-3961. A pipeline job holds no operation row, and
-- `target_count` is its item count, so `updateCount` is `target_count`. The old path counts its
-- operation rows as before. `status` stays accepted.
CREATE OR REPLACE FUNCTION cc.device_update_receipt(p_job uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object('jobId',j.job_id,'displayId',j.display_id,'status','accepted',
    'deviceCount',j.target_count,
    'updateCount',CASE WHEN j.batch_count IS NOT NULL THEN j.target_count
      ELSE (SELECT count(*)::integer FROM cc.device_update_operations o WHERE o.job_id=j.job_id) END)
  FROM cc.jobs j WHERE j.job_id=p_job AND j.kind IN ('device-update','device-command','device-status');
$$;

-- Section 3 and card B9a item 8. The first half of the confirmation checks of
-- `cc.confirm_device_update_preview`, for the planner path. The planner stages its files between the
-- two calls, so the checks split here. This call runs the checks of 017:4464-4539 in their order,
-- with their outcomes, and takes the same locks: the global access lock, the preview row, and the
-- connection row. The artifact check of 017:4540-4547 leaves, because `cc.create_job_plan` checks
-- its own files. It answers `existing` with the receipt, `ready`, or the refusal outcome, and it
-- writes nothing.
CREATE FUNCTION cc.begin_device_write_confirm(p_actor uuid,p_version integer,p_customer text,
  p_preview uuid,p_digest text,p_phrase text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE preview cc.device_update_previews; connection cc.google_connection; subject text;
  eligible integer; expected_phrase text;
BEGIN
  -- S2: every input holds a value of its domain, or the call rejects before any lock. The artifact
  -- and correlation inputs of 017:4466-4467 leave with their checks.
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_preview IS NULL OR
    p_digest IS NULL OR p_digest !~ '^[a-f0-9]{64}$' OR
    char_length(p_phrase)>64 THEN
    RAISE EXCEPTION 'The confirmation request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the connection read below reaches the global access lock. This function takes that lock
  -- first, before any row lock.
  PERFORM pg_advisory_xact_lock(7240173008);
  -- S1: the preview row locks before the connection row. The first confirmation of a preview holds the
  -- row until its commit, so a second confirmation reads the committed job below.
  SELECT * INTO preview FROM cc.device_update_previews p WHERE p.preview_id=p_preview FOR UPDATE;
  IF preview.preview_id IS NULL OR preview.created_by<>p_actor OR preview.customer_id<>p_customer THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- S3: a preview that holds a job never creates another one. Current authority and the frozen
  -- versions are checked before the existing receipt, so a revoked grant, a disabled principal, or an
  -- obsolete version never receives the receipt of a job it no longer may see.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT cc.write_capable(p_actor,p_customer,preview.action) OR preview.permission_version<>p_version THEN
    RETURN jsonb_build_object('outcome','permission-changed');
  END IF;
  -- The preview's frozen action version must still be current. Annotated-location runs version 3; a
  -- command and a status change stay at version 1.
  IF (preview.action_version<>CASE WHEN preview.action='annotated-location' THEN 3 ELSE 1 END) THEN
    RETURN jsonb_build_object('outcome','preview-changed');
  END IF;
  -- A null digest names an unsealed preview. No digest matches it, so a preview whose pages are not
  -- sealed never confirms (design section 7, "Bounded serialization").
  IF preview.manifest_digest IS NULL THEN
    RETURN jsonb_build_object('outcome','preview-unsealed');
  END IF;
  -- A preview that froze a conflict device never confirms, and it creates no job (addendum
  -- section 2).
  IF preview.conflicts>0 THEN
    RETURN jsonb_build_object('outcome','preview-conflict');
  END IF;
  IF preview.job_id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','existing','receipt',cc.device_update_receipt(preview.job_id));
  END IF;
  -- The clock reads after the preview lock. This fast path refuses an already expired preview
  -- without the connection wait. The clock reads again after that wait.
  IF preview.expires_at<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',preview.expires_at);
  END IF;
  IF p_digest IS DISTINCT FROM preview.manifest_digest THEN
    RETURN jsonb_build_object('outcome','preview-changed');
  END IF;
  -- The typed phrase of the action (D7, ruling 3). The action fixes the phrase, so no column stores
  -- it. An action without a phrase expects an absent phrase. The caller trims its input, so this
  -- comparison is exact. A mismatch creates no job.
  expected_phrase:=CASE preview.action
    WHEN 'wipe-users' THEN 'WIPE'
    WHEN 'powerwash' THEN 'POWERWASH'
    WHEN 'deprovision' THEN 'DEPROVISION' END;
  IF p_phrase IS DISTINCT FROM expected_phrase THEN
    RETURN jsonb_build_object('outcome','phrase-mismatch');
  END IF;
  -- The connection row locks after the preview row, before the job rows. The subject stays inside
  -- this function, so no principal needs connection:read.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  IF connection.customer_id IS DISTINCT FROM p_customer OR NOT connection.active OR
    connection.generation<>preview.generation THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  SELECT g.delegated_subject INTO subject FROM cc.google_credentials g WHERE g.id=connection.credential_id;
  IF subject IS NULL THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  SELECT count(*)::integer INTO eligible FROM cc.device_update_preview_targets t
  WHERE t.preview_id=p_preview AND t.disposition='eligible';
  IF eligible=0 THEN
    RETURN jsonb_build_object('outcome','nothing-to-update');
  END IF;
  RETURN jsonb_build_object('outcome','ready');
END;
$$;

-- Section 3 and card B9a item 8. The second half of the confirmation checks. It runs after
-- `cc.create_job_plan`, reads the clock again for the expiry (017:4548-4554), repeats the enabled
-- state, the permission version, `cc.write_capable`, and the connection checks, and checks that the
-- preview holds `p_job`. It answers `created` with the receipt, or the refusal outcome, and it writes
-- nothing.
CREATE FUNCTION cc.finish_device_write_confirm(p_actor uuid,p_version integer,p_customer text,
  p_preview uuid,p_job uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE preview cc.device_update_previews; connection cc.google_connection; subject text;
  now_at timestamptz;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_preview IS NULL OR
    p_job IS NULL THEN
    RAISE EXCEPTION 'The confirmation request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The global access lock and the row order of the confirmation stay.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO preview FROM cc.device_update_previews p WHERE p.preview_id=p_preview FOR UPDATE;
  IF preview.preview_id IS NULL OR preview.created_by<>p_actor OR preview.customer_id<>p_customer THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- The permission checks of 017:4483-4487 repeat, because the plan staged files in this
  -- transaction and an access change can commit in a wait.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT cc.write_capable(p_actor,p_customer,preview.action) OR preview.permission_version<>p_version THEN
    RETURN jsonb_build_object('outcome','permission-changed');
  END IF;
  -- The connection row locks after the preview row, as the confirmation locks it.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  IF connection.customer_id IS DISTINCT FROM p_customer OR NOT connection.active OR
    connection.generation<>preview.generation THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  SELECT g.delegated_subject INTO subject FROM cc.google_credentials g WHERE g.id=connection.credential_id;
  IF subject IS NULL THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  -- The clock reads again after the last blocking lock, as 017:4551 reads it.
  now_at:=clock_timestamp();
  IF preview.expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',preview.expires_at);
  END IF;
  -- The planner wrote the job in this transaction. A preview that does not hold it leaves no
  -- receipt, and the caller rolls back.
  IF preview.job_id IS DISTINCT FROM p_job THEN
    RETURN jsonb_build_object('outcome','preview-changed');
  END IF;
  RETURN jsonb_build_object('outcome','created','receipt',cc.device_update_receipt(p_job));
END;
$$;

-- Both new functions stay private to the application role. A replaced function keeps its released
-- privileges, and this migration grants no replaced function that the application role lacks today.
REVOKE ALL ON FUNCTION cc.begin_device_write_confirm(uuid,integer,text,uuid,text,text),
  cc.finish_device_write_confirm(uuid,integer,text,uuid,uuid) FROM PUBLIC;