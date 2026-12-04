-- The job batch pipeline of the fan-out addendum (sections 2.2 to 2.6, 4.2, 4.3, 6.1 to 6.3, 6.6, and 8).
-- Every object sits beside the old device write path. No earlier object, index, function, or row changes,
-- except the three new columns of cc.jobs that section 2.3 names. The old path keeps running.

-- Section 2.3. A null batch_count marks a job of the old path, so the reservation never sees it.
ALTER TABLE cc.jobs
  ADD COLUMN batch_size integer CHECK(batch_size IS NULL OR batch_size BETWEEN 1 AND 1000),
  ADD COLUMN batch_count integer CHECK(batch_count IS NULL OR batch_count>=0),
  ADD COLUMN last_dispatched_at timestamptz;

-- Section 2.2. One row per job batch. The counters come from the current result version, and pending is
-- item_count minus their sum.
CREATE TABLE cc.job_batches (
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  batch integer NOT NULL CHECK(batch>=0),
  first_item integer NOT NULL CHECK(first_item>=1),
  item_count integer NOT NULL CHECK(item_count>=1),
  -- The batch input file. It never changes after the planner stages it.
  input_artifact_id text NOT NULL REFERENCES cc.artifacts(id),
  status text NOT NULL CHECK(status IN ('pending','starting','running','awaiting-devices','settled',
    'cancelled','skipped')),
  attempt_id uuid,
  attempt_count integer NOT NULL DEFAULT 0 CHECK(attempt_count>=0),
  execution_id text,
  start_deadline_at timestamptz,
  lease_expires_at timestamptz,
  claimed_at timestamptz,
  heartbeat_at timestamptz,
  result_artifact_id text REFERENCES cc.artifacts(id),
  result_version integer NOT NULL DEFAULT 0 CHECK(result_version>=0),
  succeeded integer NOT NULL DEFAULT 0 CHECK(succeeded>=0),
  failed integer NOT NULL DEFAULT 0 CHECK(failed>=0),
  unknown integer NOT NULL DEFAULT 0 CHECK(unknown>=0),
  skipped integer NOT NULL DEFAULT 0 CHECK(skipped>=0),
  cancelled integer NOT NULL DEFAULT 0 CHECK(cancelled>=0),
  expired integer NOT NULL DEFAULT 0 CHECK(expired>=0),
  issued integer NOT NULL DEFAULT 0 CHECK(issued>=0),
  -- Null, cancelled, interrupted, or the job failure that closed the batch.
  close_reason text CHECK(close_reason IS NULL OR close_reason='cancelled' OR cc.job_failure_known(close_reason)),
  -- The command poll schedule and its lease. They stay null for another kind.
  next_poll_at timestamptz,
  poll_attempt uuid,
  poll_lease_expires_at timestamptz,
  -- The job failure that stopped the batch, or the failure that a read-back found.
  stop_reason text CHECK(stop_reason IS NULL OR cc.job_failure_known(stop_reason)),
  -- The read-back lease of a reconcile (section 10.4).
  verify_attempt uuid,
  verify_lease_expires_at timestamptz,
  settled_at timestamptz,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(job_id,batch),
  CHECK(result_version>0 OR result_artifact_id IS NULL),
  CHECK(succeeded+failed+unknown+skipped+cancelled+expired+issued<=item_count)
);
-- The dispatcher index and the poll start index of section 2.2.
CREATE INDEX job_batches_active ON cc.job_batches(status)
  WHERE status IN ('pending','starting','running');
CREATE INDEX job_batches_poll ON cc.job_batches(next_poll_at)
  WHERE status='awaiting-devices';

-- Section 2.4. The five settings of a job batch, each an integer within its bound.
CREATE FUNCTION cc.job_settings_valid(p_value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,cc AS $$
  SELECT COALESCE(jsonb_typeof(p_value)='object' AND
    p_value-ARRAY['batchConcurrency','jobBatchSize','googleBatchLimit','quotaTimeLimitSeconds',
      'quotaMaxWaitSeconds']='{}'::jsonb AND
    (SELECT COALESCE(bool_and(COALESCE(jsonb_typeof(p_value->k)='number' AND
        (p_value->>k) ~ '^[0-9]{1,5}$',false)),false)
      FROM unnest(ARRAY['batchConcurrency','jobBatchSize','googleBatchLimit','quotaTimeLimitSeconds',
        'quotaMaxWaitSeconds']) k) AND
    (CASE WHEN (p_value->>'batchConcurrency') ~ '^[0-9]{1,5}$'
      THEN (p_value->>'batchConcurrency')::integer BETWEEN 1 AND 64 ELSE false END) AND
    (CASE WHEN (p_value->>'jobBatchSize') ~ '^[0-9]{1,5}$'
      THEN (p_value->>'jobBatchSize')::integer BETWEEN 1 AND 1000 ELSE false END) AND
    (CASE WHEN (p_value->>'googleBatchLimit') ~ '^[0-9]{1,5}$'
      THEN (p_value->>'googleBatchLimit')::integer BETWEEN 1 AND 250 ELSE false END) AND
    (CASE WHEN (p_value->>'quotaTimeLimitSeconds') ~ '^[0-9]{1,5}$'
      THEN (p_value->>'quotaTimeLimitSeconds')::integer BETWEEN 60 AND 3600 ELSE false END) AND
    (CASE WHEN (p_value->>'quotaMaxWaitSeconds') ~ '^[0-9]{1,5}$'
      THEN (p_value->>'quotaMaxWaitSeconds')::integer BETWEEN 1 AND 300 ELSE false END),false);
$$;

-- Each save adds one revision with its actor and time, as cc.customer_settings_revisions does.
CREATE TABLE cc.job_settings_revisions (
  request_id uuid PRIMARY KEY,
  customer_id text NOT NULL REFERENCES cc.google_connection(customer_id),
  revision integer NOT NULL CHECK(revision>0),
  settings jsonb NOT NULL CHECK(cc.job_settings_valid(settings)),
  actor_id uuid NOT NULL REFERENCES cc.application_principals(id),
  actor_version integer NOT NULL CHECK(actor_version>0),
  saved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  correlation_id uuid NOT NULL,
  UNIQUE(customer_id,revision)
);

-- The effective settings: the newest revision, or the section 2.4 defaults. The caller passes the
-- installer value for batchConcurrency. Without one the all-Docker formula of section 12.1 gives 4.
CREATE FUNCTION cc.job_settings(p_customer text,p_installer_concurrency integer DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE latest jsonb;
BEGIN
  IF p_installer_concurrency IS NOT NULL AND (p_installer_concurrency<1 OR p_installer_concurrency>64) THEN
    RAISE EXCEPTION 'The installer batch concurrency is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT s.settings INTO latest FROM cc.job_settings_revisions s
    WHERE s.customer_id=p_customer ORDER BY s.revision DESC LIMIT 1;
  RETURN jsonb_build_object(
    'batchConcurrency',COALESCE((latest->>'batchConcurrency')::integer,p_installer_concurrency,4),
    'jobBatchSize',COALESCE((latest->>'jobBatchSize')::integer,500),
    'googleBatchLimit',COALESCE((latest->>'googleBatchLimit')::integer,250),
    'quotaTimeLimitSeconds',COALESCE((latest->>'quotaTimeLimitSeconds')::integer,900),
    'quotaMaxWaitSeconds',COALESCE((latest->>'quotaMaxWaitSeconds')::integer,60));
END;
$$;

-- Section 2.6. The audit index. One append-only row per audit file, and no item data.
CREATE TABLE cc.job_audit_files (
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  role text NOT NULL CHECK(role IN ('manifest','batch-input','batch-result','reconcile-result')),
  batch integer,
  result_version integer,
  artifact_id text NOT NULL REFERENCES cc.artifacts(id),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(job_id,artifact_id),
  CHECK((role='manifest')=(batch IS NULL)),
  CHECK(result_version IS NULL OR result_version>0),
  CHECK(role<>'manifest' OR result_version IS NULL),
  CHECK(role NOT IN ('batch-result','reconcile-result') OR result_version IS NOT NULL)
);
REVOKE ALL ON cc.job_audit_files FROM PUBLIC;

-- Section 8 step 1. The job counters are the sums of the batch counters.
CREATE FUNCTION cc.refresh_job_batch_counters(p_job uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  UPDATE cc.jobs j SET
    succeeded=(SELECT COALESCE(sum(b.succeeded),0) FROM cc.job_batches b WHERE b.job_id=p_job),
    failed=(SELECT COALESCE(sum(b.failed),0) FROM cc.job_batches b WHERE b.job_id=p_job),
    unknown=(SELECT COALESCE(sum(b.unknown),0) FROM cc.job_batches b WHERE b.job_id=p_job),
    skipped=(SELECT COALESCE(sum(b.skipped),0) FROM cc.job_batches b WHERE b.job_id=p_job),
    cancelled=(SELECT COALESCE(sum(b.cancelled),0) FROM cc.job_batches b WHERE b.job_id=p_job),
    expired=(SELECT COALESCE(sum(b.expired),0) FROM cc.job_batches b WHERE b.job_id=p_job)
  WHERE j.job_id=p_job;
END;
$$;

-- Section 8. Each transaction that ends a batch calls this function. The status rule is the command
-- design §1 rule, and the cancel rule of cancel D4 precedes the Needs review rule.
CREATE FUNCTION cc.fan_in_job_batches(p_job uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; now_at timestamptz; before text; after text; open_batches integer;
  waiting integer; element jsonb;
BEGIN
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023';
  END IF;
  PERFORM cc.refresh_job_batch_counters(p_job);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job;
  now_at:=clock_timestamp();
  SELECT count(*) FILTER (WHERE b.status IN ('pending','starting','running')),
    count(*) FILTER (WHERE b.status='awaiting-devices')
    INTO open_batches,waiting FROM cc.job_batches b WHERE b.job_id=p_job;
  before:=job.status;
  IF open_batches>0 THEN
    after:='running';
  ELSIF waiting>0 THEN
    after:='awaiting-devices';
  ELSE
    after:=CASE WHEN job.cancelled>0 THEN 'cancelled'
      WHEN job.unknown>0 THEN 'needs-review'
      WHEN job.succeeded=job.target_count THEN 'completed'
      WHEN job.succeeded>0 AND job.failed+job.expired+job.skipped>0 THEN 'completed-with-errors'
      ELSE 'failed' END;
  END IF;
  IF after='running' THEN
    UPDATE cc.jobs SET status=after WHERE job_id=p_job;
  ELSIF after='awaiting-devices' THEN
    -- A job that waits for its command polls holds no finished time (section 6.6 step 3).
    UPDATE cc.jobs SET status=after,finished_at=NULL WHERE job_id=p_job;
  ELSE
    -- A terminal status sets finished_at, and a repeated fan-in keeps the first time.
    UPDATE cc.jobs SET status=after,finished_at=COALESCE(finished_at,now_at) WHERE job_id=p_job;
  END IF;
  element:=cc.record_job_change(p_job,after IS DISTINCT FROM before);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job;
  RETURN jsonb_build_object('jobId',p_job,'status',after,'succeeded',job.succeeded,'failed',job.failed,
    'unknown',job.unknown,'skipped',job.skipped,'cancelled',job.cancelled,'expired',job.expired,
    'finishedAt',job.finished_at,'publication',element);
END;
$$;

-- Section 4.2. One reservation pass under the per-customer advisory lock. It considers only pipeline
-- jobs, never reserves a batch of a job with a cancel request, and returns at most 64 batches.
CREATE FUNCTION cc.reserve_job_batches(p_customer text,p_installer_concurrency integer DEFAULT NULL)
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

-- Section 6.1. The claim answers superseded, stopped, busy, claimed, or done. Credential handling stays
-- in the worker, so the answer carries no envelope.
CREATE FUNCTION cc.claim_job_batch(p_customer text,p_job uuid,p_batch integer,p_attempt uuid,
  p_execution text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; batch cc.job_batches; now_at timestamptz; requested boolean; stop_value text;
  close_outcome text; settings jsonb; element jsonb; detail cc.device_update_jobs; authority text;
  preview_action text; open_batch cc.job_batches;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_batch IS NULL OR p_attempt IS NULL OR p_execution IS NULL THEN
    RAISE EXCEPTION 'The job batch claim is invalid.' USING ERRCODE='22023';
  END IF;
  -- The job row locks first, then the batch row, as the reservation and the publish take them.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.batch_count IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch FOR UPDATE;
  IF batch.job_id IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  now_at:=clock_timestamp();
  -- A batch that waits for its command polls, or that already ended, sends nothing more.
  IF batch.status IN ('settled','awaiting-devices') THEN
    RETURN jsonb_build_object('outcome','done');
  END IF;
  -- A terminal job answers superseded before any other check.
  IF job.finished_at IS NOT NULL OR job.status IN ('completed','completed-with-errors','failed',
      'needs-review','cancelled') THEN
    RETURN jsonb_build_object('outcome','superseded');
  END IF;
  IF batch.status IN ('cancelled','skipped') THEN
    RETURN jsonb_build_object('outcome','superseded');
  END IF;
  -- Another attempt with a live lease answers busy. Without one the attempt is stale.
  IF batch.attempt_id IS DISTINCT FROM p_attempt THEN
    IF batch.lease_expires_at IS NOT NULL AND batch.lease_expires_at>now_at THEN
      RETURN jsonb_build_object('outcome','busy');
    END IF;
    RETURN jsonb_build_object('outcome','superseded');
  END IF;
  IF batch.status NOT IN ('starting','running') THEN
    RETURN jsonb_build_object('outcome','superseded');
  END IF;
  requested:=job.cancel_requested_at IS NOT NULL;
  stop_value:=COALESCE(batch.stop_reason,job.failure);
  -- Every blocking lock comes before the authority revalidation. The connection row locks here: a
  -- credential read holds that row FOR UPDATE, and a disconnect committed while this claim waits must
  -- reach the check below. The old cc.claim_device_update_batch repeats its revalidation after the same
  -- wait (017-jobs.sql, review R1 round 3).
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- Revalidation before dispatch (write-job design section 5.6). A device write job holds the frozen
  -- confirmer, its permission version, and the action in its detail row. A missing detail row cannot
  -- prove authority, so it stops the job like a changed grant (review R1). The one import job of
  -- Execute holds several preview actions, so it revalidates each action in a fixed order and stops
  -- on the first refusal (IMP-2 addendum section 8).
  IF stop_value IS NULL AND NOT requested AND
    job.kind IN ('device-update','device-command','device-status','device-import-apply') THEN
    SELECT * INTO detail FROM cc.device_update_jobs u WHERE u.job_id=p_job;
    IF detail.job_id IS NULL THEN
      authority:='permission-changed';
    ELSIF job.kind='device-import-apply' THEN
      FOR preview_action IN
        SELECT d.action FROM (VALUES (1,'annotated-location'),(2,'disable'),(3,'reenable'),
            (4,'deprovision')) o(rank,action)
          JOIN (SELECT DISTINCT p.action FROM cc.device_update_previews p
            WHERE p.job_id=p_job) d ON d.action=o.action
        ORDER BY o.rank LOOP
        authority:=cc.device_update_stop_reason(p_customer,detail.confirmed_by,
          detail.confirmer_permission_version,job.generation,preview_action);
        EXIT WHEN authority IS NOT NULL;
      END LOOP;
    ELSE
      authority:=cc.device_update_stop_reason(p_customer,detail.confirmed_by,
        detail.confirmer_permission_version,job.generation,detail.action);
    END IF;
    stop_value:=authority;
  END IF;
  IF requested OR stop_value IS NOT NULL THEN
    -- Section 4.3. A batch without a version ends as cancelled or skipped. A batch with a version keeps
    -- its status, gets close_reason, and the closing write of section 6.5 ends it later.
    close_outcome:=CASE WHEN requested THEN 'cancelled' ELSE stop_value END;
    -- A failed revalidation also sets the job failure. Every open batch of the job then ends by the
    -- same rows, so no sibling dispatch survives the stop (review R2).
    IF NOT requested THEN
      UPDATE cc.jobs j SET failure=COALESCE(j.failure,stop_value) WHERE j.job_id=p_job;
    END IF;
    FOR open_batch IN SELECT b.* FROM cc.job_batches b WHERE b.job_id=p_job AND
        b.status IN ('pending','starting','running') ORDER BY b.batch FOR UPDATE LOOP
      -- A live runner of another batch finalizes that batch. It reads the stop at its next renewal or
      -- publish, and a versioned batch stays with the job service for a closing write.
      CONTINUE WHEN open_batch.batch<>p_batch AND open_batch.status='running' AND
        open_batch.lease_expires_at IS NOT NULL AND open_batch.lease_expires_at>now_at;
      IF open_batch.result_version=0 THEN
        UPDATE cc.job_batches b SET
          status=CASE WHEN requested THEN 'cancelled' ELSE 'skipped' END,
          succeeded=0,failed=0,unknown=0,expired=0,issued=0,
          cancelled=CASE WHEN requested THEN b.item_count ELSE 0 END,
          skipped=CASE WHEN requested THEN 0 ELSE b.item_count END,
          attempt_id=NULL,execution_id=NULL,lease_expires_at=NULL,start_deadline_at=NULL,
          close_reason=close_outcome,settled_at=now_at,changed_at=now_at
          WHERE b.job_id=p_job AND b.batch=open_batch.batch;
      ELSE
        -- The file holds the outcomes. The transaction only records the close reason and fences the
        -- attempt, so the closing write of section 6.5 can publish the final version.
        UPDATE cc.job_batches b SET attempt_id=NULL,execution_id=NULL,lease_expires_at=NULL,
          start_deadline_at=NULL,close_reason=close_outcome,changed_at=now_at
          WHERE b.job_id=p_job AND b.batch=open_batch.batch;
      END IF;
    END LOOP;
    PERFORM cc.fan_in_job_batches(p_job);
    RETURN jsonb_build_object('outcome','stopped','cancelRequested',requested,
      'closeReason',close_outcome);
  END IF;
  -- The claimed batch. The lease lasts 180 seconds (section 6.2). The first claim starts the job.
  UPDATE cc.job_batches b SET status='running',claimed_at=now_at,heartbeat_at=now_at,
    lease_expires_at=now_at+interval '180 seconds',execution_id=p_execution,changed_at=now_at
    WHERE b.job_id=p_job AND b.batch=p_batch;
  IF job.started_at IS NULL THEN
    -- The authority fence above holds the connection row, so the publication insert never waits after
    -- the claimed-state writes.
    UPDATE cc.jobs SET started_at=now_at WHERE job_id=p_job;
    element:=cc.record_job_change(p_job,false);
  END IF;
  -- A claim carries no installer value, so a fresh install reports the all-Docker default of section
  -- 12.1. The batch runner reads googleBatchLimit and the quota bounds from this answer.
  settings:=cc.job_settings(p_customer,NULL);
  RETURN jsonb_build_object('outcome','claimed','jobId',p_job,'displayId',job.display_id,
    'kind',job.kind,'batch',p_batch,'attemptId',p_attempt,
    'attemptCount',(SELECT b.attempt_count FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch),
    'inputArtifactId',batch.input_artifact_id,'resultArtifactId',batch.result_artifact_id,
    'resultVersion',batch.result_version,'leaseExpiresAt',
    (SELECT b.lease_expires_at FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch),
    'startedAt',(SELECT j.started_at FROM cc.jobs j WHERE j.job_id=p_job),
    'settings',settings,'publication',element);
END;
$$;

-- Section 6.2. A renewal extends the 180-second lease and answers the cancel request and the stop state.
CREATE FUNCTION cc.renew_job_batch_lease(p_customer text,p_job uuid,p_batch integer,p_attempt uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; batch cc.job_batches; now_at timestamptz;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_batch IS NULL OR p_attempt IS NULL THEN
    RAISE EXCEPTION 'The job batch lease is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.batch_count IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch FOR UPDATE;
  IF batch.job_id IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  now_at:=clock_timestamp();
  IF job.finished_at IS NOT NULL OR batch.status<>'running' OR batch.attempt_id IS DISTINCT FROM p_attempt OR
    batch.lease_expires_at IS NULL OR batch.lease_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','fenced');
  END IF;
  UPDATE cc.job_batches b SET lease_expires_at=now_at+interval '180 seconds',heartbeat_at=now_at
    WHERE b.job_id=p_job AND b.batch=p_batch;
  RETURN jsonb_build_object('outcome','renewed','leaseExpiresAt',now_at+interval '180 seconds',
    'cancelRequested',job.cancel_requested_at IS NOT NULL,
    'stopReason',COALESCE(batch.stop_reason,job.failure));
END;
$$;

-- Section 9 is card B5. This named extension point runs in the publish transaction and applies the new
-- outcomes of one version to the EntityCache. It does nothing until B5 replaces it.
CREATE FUNCTION cc.apply_job_batch_version(p_customer text,p_job uuid,p_batch integer,p_attempt uuid,
  p_version integer,p_result_artifact_id text,p_final boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  RETURN;
END;
$$;

-- The counters object of one publish: the seven keys of section 2.2, each a non-negative integer.
CREATE FUNCTION cc.job_batch_counts_valid(p_value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,cc AS $$
  SELECT COALESCE(jsonb_typeof(p_value)='object' AND
    p_value-ARRAY['succeeded','failed','unknown','skipped','cancelled','expired','issued']='{}'::jsonb AND
    (SELECT COALESCE(bool_and(COALESCE(jsonb_typeof(p_value->k)='number' AND
        (p_value->>k) ~ '^[0-9]{1,9}$',false)),false)
      FROM unnest(ARRAY['succeeded','failed','unknown','skipped','cancelled','expired','issued']) k),
    false);
$$;

-- Sections 6.3 and 6.6 step 6. One result version. The runner path checks the attempt and the batch
-- lease. The poll path of an awaiting-devices batch checks the poll attempt and the poll lease.
-- A rejected publish changes nothing.
CREATE FUNCTION cc.publish_job_batch_version(p_customer text,p_job uuid,p_batch integer,p_attempt uuid,
  p_version integer,p_result_artifact_id text,p_counts jsonb,p_final boolean,
  p_next_poll_at timestamptz DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; batch cc.job_batches; now_at timestamptz; poll boolean; issue_count integer;
  total integer; batch_status text; fan jsonb; element jsonb; requested boolean; stop text;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_batch IS NULL OR p_attempt IS NULL OR
    p_version IS NULL OR p_version<1 OR p_result_artifact_id IS NULL OR p_final IS NULL OR
    NOT cc.job_batch_counts_valid(p_counts) THEN
    RAISE EXCEPTION 'The job batch version is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.batch_count IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch FOR UPDATE;
  IF batch.job_id IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  -- The publication takes the result artifact and the connection. Both locks come before the live
  -- fence, so a wait cannot let the runner or poll lease expire after the check (review R4).
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  PERFORM 1 FROM cc.artifacts a WHERE a.id=p_result_artifact_id FOR KEY SHARE;
  now_at:=clock_timestamp();
  issue_count:=(p_counts->>'issued')::integer;
  total:=(p_counts->>'succeeded')::integer+(p_counts->>'failed')::integer+
    (p_counts->>'unknown')::integer+(p_counts->>'skipped')::integer+
    (p_counts->>'cancelled')::integer+(p_counts->>'expired')::integer+issue_count;
  IF total>batch.item_count THEN
    RAISE EXCEPTION 'The job batch counters exceed the batch.' USING ERRCODE='22023';
  END IF;
  IF (p_final OR batch.status='awaiting-devices') AND issue_count>0 AND p_next_poll_at IS NULL THEN
    RAISE EXCEPTION 'The command poll schedule is required.' USING ERRCODE='22023';
  END IF;
  -- A batch that no runner owns changes nothing.
  poll:=batch.status='awaiting-devices';
  IF NOT poll AND batch.status NOT IN ('starting','running') THEN
    RETURN jsonb_build_object('outcome','rejected','reason','superseded');
  END IF;
  IF poll THEN
    IF batch.poll_attempt IS DISTINCT FROM p_attempt THEN
      RETURN jsonb_build_object('outcome','rejected','reason','superseded');
    END IF;
    IF batch.poll_lease_expires_at IS NULL OR batch.poll_lease_expires_at<=now_at THEN
      RETURN jsonb_build_object('outcome','rejected','reason','lease-expired');
    END IF;
  ELSE
    IF batch.attempt_id IS DISTINCT FROM p_attempt THEN
      RETURN jsonb_build_object('outcome','rejected','reason','superseded');
    END IF;
    IF batch.lease_expires_at IS NULL OR batch.lease_expires_at<=now_at THEN
      RETURN jsonb_build_object('outcome','rejected','reason','lease-expired');
    END IF;
  END IF;
  IF p_version<>batch.result_version+1 THEN
    RETURN jsonb_build_object('outcome','rejected','reason','version-conflict');
  END IF;
  requested:=job.cancel_requested_at IS NOT NULL;
  stop:=COALESCE(batch.stop_reason,job.failure);
  UPDATE cc.job_batches b SET result_artifact_id=p_result_artifact_id,result_version=p_version,
    succeeded=(p_counts->>'succeeded')::integer,failed=(p_counts->>'failed')::integer,
    unknown=(p_counts->>'unknown')::integer,skipped=(p_counts->>'skipped')::integer,
    cancelled=(p_counts->>'cancelled')::integer,expired=(p_counts->>'expired')::integer,
    issued=issue_count,
    next_poll_at=CASE WHEN p_final OR poll THEN p_next_poll_at ELSE b.next_poll_at END,
    poll_attempt=NULL,poll_lease_expires_at=NULL,changed_at=now_at
    WHERE b.job_id=p_job AND b.batch=p_batch;
  -- Card B5 replaces the body of this call with the EntityCache application of section 9.
  PERFORM cc.apply_job_batch_version(p_customer,p_job,p_batch,p_attempt,p_version,p_result_artifact_id,
    p_final);
  IF p_final THEN
    batch_status:=CASE WHEN issue_count>0 THEN 'awaiting-devices' ELSE 'settled' END;
    UPDATE cc.job_batches b SET status=batch_status,attempt_id=NULL,execution_id=NULL,
      lease_expires_at=NULL,start_deadline_at=NULL,
      settled_at=CASE WHEN batch_status='settled' THEN now_at ELSE NULL END,
      next_poll_at=CASE WHEN batch_status='settled' THEN NULL ELSE p_next_poll_at END,
      changed_at=now_at
      WHERE b.job_id=p_job AND b.batch=p_batch;
    -- The final publish adds the batch-result audit row (section 2.6).
    INSERT INTO cc.job_audit_files(job_id,role,batch,result_version,artifact_id)
      VALUES(p_job,'batch-result',p_batch,p_version,p_result_artifact_id);
    fan:=cc.fan_in_job_batches(p_job);
  ELSE
    PERFORM cc.refresh_job_batch_counters(p_job);
    element:=cc.record_job_change(p_job,false);
    fan:=jsonb_build_object('jobId',p_job,'status',job.status,'finishedAt',job.finished_at,
      'publication',element);
  END IF;
  RETURN jsonb_build_object('outcome','published','jobId',p_job,'batch',p_batch,'version',p_version,
    'resultArtifactId',p_result_artifact_id,
    'batchStatus',(SELECT b.status FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch),
    'counters',p_counts,'job',fan,'cancelRequested',requested,'stopReason',stop);
END;
$$;

REVOKE ALL ON FUNCTION cc.job_settings_valid(jsonb),cc.job_settings(text,integer),
  cc.reserve_job_batches(text,integer),cc.claim_job_batch(text,uuid,integer,uuid,text),
  cc.renew_job_batch_lease(text,uuid,integer,uuid),
  cc.publish_job_batch_version(text,uuid,integer,uuid,integer,text,jsonb,boolean,timestamptz),
  cc.job_batch_counts_valid(jsonb),cc.refresh_job_batch_counters(uuid),cc.fan_in_job_batches(uuid),
  cc.apply_job_batch_version(text,uuid,integer,uuid,integer,text,boolean) FROM PUBLIC;
REVOKE ALL ON cc.job_batches,cc.job_settings_revisions,cc.job_audit_files FROM PUBLIC;