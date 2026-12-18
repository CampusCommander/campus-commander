-- Slice 9d: the old file-job tables and their functions leave (design 4.6, card t_11e1dd5a).
-- Ruling 3: cc.request_job_cancel refuses the two file kinds at the first unlocked read and drops
-- the branches that touched the file-job detail rows. Every other line of its body stays as 049.
CREATE OR REPLACE FUNCTION cc.request_job_cancel(p_actor uuid,p_version integer,p_customer text,p_display_id text,
  p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; now_at timestamptz; request_at timestamptz;
  stop_now boolean:=false; claimed_at timestamptz; schema_detail cc.user_schema_change_jobs;
BEGIN
  -- S2: a null identifier never matches a header.
  IF p_actor IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR p_correlation IS NULL THEN
    RAISE EXCEPTION 'The cancel request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Lock order (section 2 table): the admission lock first, as admission and hold cleanup take it.
  PERFORM pg_advisory_xact_lock(hashtext('cc.job-admission:'||p_customer)::bigint);
  -- The kind and the scope never change after creation, so this unlocked read only chooses the lock order.
  -- Every decision below reads the row under its lock.
  SELECT * INTO job FROM cc.jobs j WHERE j.customer_id=p_customer AND j.display_id=p_display_id;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  -- A device write job cancels through `cc.request_job_batch_cancel` (design section 11). The one
  -- import job of Execute also cancels through the batch rules (IMP-2 addendum section 8). A
  -- refresh job has no cancel path, because a sync execution replaces its lease. This call refuses
  -- each kind at the first unlocked read, before any lock, and changes no row.
  IF job.kind IN ('device-update','device-command','device-status','device-import-apply',
      'inventory-refresh','device-export','device-import') THEN
    RAISE EXCEPTION 'The cancel request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The header locks after the admission lock on every path, as every write-job writer takes it.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job.job_id AND j.customer_id=p_customer FOR UPDATE;
  -- A category job locks its detail row after the header, as its claim and settlement do.
  IF job.kind='user-schema-change' THEN
    PERFORM 1 FROM cc.user_schema_change_jobs u WHERE u.job_id=job.job_id FOR UPDATE;
  -- A value job locks its detail row after the header, as its claim and its settlement do.
  ELSIF job.kind='user-attribute-update' THEN
    PERFORM 1 FROM cc.user_attribute_update_jobs u WHERE u.job_id=job.job_id FOR UPDATE;
  END IF;
  -- The person sees the job, or the call answers as a missing job (017 cc.job_visible).
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  -- The requester, a jobs:manage holder of the customer, or a platform administrator cancels (record:75).
  IF job.requested_by<>p_actor AND NOT EXISTS(SELECT 1 FROM cc.application_grants g
      WHERE g.principal_id=p_actor AND g.action='jobs:manage' AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'The cancel is not permitted.' USING DETAIL='cancel-not-permitted';
  END IF;
  -- A request ends any job at once, so a header that holds one answers `repeated` and keeps the first
  -- person and time. A repeated request writes no second audit row.
  IF job.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','repeated');
  END IF;
  IF job.finished_at IS NOT NULL THEN
    RAISE EXCEPTION 'The job has finished.' USING DETAIL='job-finished';
  END IF;
  IF job.kind='user-schema-change' THEN
    -- B section 7.4: a category job holds one call. Before that call begins, the request ends the
    -- job at once, even after the claim. After it begins, the call cannot stop, so the request
    -- answers `nothing-to-stop`. The write gate of 9b reads cancel_requested_at under this lock, so
    -- a cancel before the gate always stops the send (R4).
    SELECT * INTO schema_detail FROM cc.user_schema_change_jobs u WHERE u.job_id=job.job_id;
    IF schema_detail.write_started_at IS NOT NULL THEN
      RAISE EXCEPTION 'The job holds no work to stop.' USING DETAIL='nothing-to-stop';
    END IF;
    stop_now:=true;
  ELSIF job.kind='user-attribute-update' THEN
    -- B section 7.4: a value job sends one envelope at a time, and its claim reads
    -- cancel_requested_at under this header lock before each envelope. Before the first envelope the
    -- request ends the job at once. After it, the request stays, and the worker stops the remaining
    -- envelopes at its next claim.
    IF NOT EXISTS(SELECT 1 FROM cc.user_attribute_preview_targets t
        JOIN cc.user_attribute_update_jobs u ON u.preview_id=t.preview_id
        WHERE u.job_id=job.job_id AND t.disposition='eligible' AND
          COALESCE(t.outcome,'pending') IN ('pending','dispatched')) THEN
      RAISE EXCEPTION 'The job holds no work to stop.' USING DETAIL='nothing-to-stop';
    END IF;
    stop_now:=job.status<>'running' OR
      (SELECT u.write_started_at IS NULL FROM cc.user_attribute_update_jobs u
        WHERE u.job_id=job.job_id);
  END IF;
  -- The request names the actor and the publication names the connection row. Those rows lock before the
  -- first write, the principal row before the connection row, as the credential functions take them.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The header lock holds job state. It holds neither the principal nor its grants, so an access change
  -- that committed during either wait above leaves the early checks stale (review round 1, P1). Both
  -- rules run again here, after the last blocking lock and before the first write, so a refused cancel
  -- changes nothing. They repeat the early reasons, so a refused person learns nothing about the job.
  -- A platform administrator holds jobs:manage at platform scope, so the grant covers that case.
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  IF job.requested_by<>p_actor AND NOT EXISTS(SELECT 1 FROM cc.application_grants g
      WHERE g.principal_id=p_actor AND g.action='jobs:manage' AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RAISE EXCEPTION 'The cancel is not permitted.' USING DETAIL='cancel-not-permitted';
  END IF;
  now_at:=clock_timestamp();
  -- The request time stays one value, so a reader never sees two requests for one call.
  request_at:=now_at;
  UPDATE cc.jobs SET cancel_requested_at=request_at,cancel_requested_by=p_actor WHERE job_id=job.job_id;
  IF job.kind='user-schema-change' THEN
    -- The one call never left. The job is finished, and its one operation counts cancelled.
    IF stop_now THEN
      UPDATE cc.jobs SET status='cancelled',finished_at=now_at,cancelled=1 WHERE job_id=job.job_id;
    END IF;
  ELSIF job.kind='user-attribute-update' THEN
    -- The first envelope never left. The pending users count cancelled, and the terminal rule ends
    -- the job. A request after the first envelope keeps the header and the worker settles the rest.
    IF stop_now THEN
      PERFORM cc.skip_user_attribute_pending(job.job_id,'cancelled');
      PERFORM cc.refresh_user_attribute_counters(job.job_id);
      now_at:=clock_timestamp();
      UPDATE cc.jobs SET status=cc.user_attribute_terminal_status(job.job_id),finished_at=now_at
        WHERE job_id=job.job_id;
    END IF;
  END IF;
  PERFORM cc.record_job_change(job.job_id,true);
  -- One audit row per request. The display ID names the job, and the row holds no reason (section 2).
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,detail)
    VALUES(gen_random_uuid(),p_actor,'job-cancel-requested',p_correlation,job.display_id);
  RETURN jsonb_build_object('outcome','requested');
END;
$$;

-- Ruling 1 and 2: the old file-job functions leave by their exact signature, before the tables. No
-- CASCADE: a dependency that blocks a drop is a missed reader. cc.device_export_credential stays.
DROP FUNCTION cc.create_device_export_job(uuid,integer,text,text,text,text,text,text[],jsonb,uuid,text);
DROP FUNCTION cc.create_device_import_job(uuid,integer,text,text,text,text,bigint,text[],uuid,text,text,integer,text,text);
DROP FUNCTION cc.claim_device_export_job(text,uuid,uuid);
DROP FUNCTION cc.claim_device_import_job(text,uuid,uuid);
DROP FUNCTION cc.renew_device_export_job(text,uuid,uuid,text,integer,integer);
DROP FUNCTION cc.renew_device_import_job(text,uuid,uuid,integer,text,integer,integer);
DROP FUNCTION cc.store_device_import_lines(text,uuid,uuid,integer,jsonb);
DROP FUNCTION cc.store_device_import_source(text,uuid,uuid,integer,text,bigint);
DROP FUNCTION cc.finish_device_export_job(text,uuid,uuid,jsonb,text);
DROP FUNCTION cc.start_device_export_sheet(text,uuid,uuid);
DROP FUNCTION cc.finish_device_import_job(text,uuid,uuid,integer,jsonb,text,text,text);
DROP FUNCTION cc.recover_device_file_jobs(text);
DROP FUNCTION cc.cancel_device_import_plan(uuid,integer,text,uuid,uuid,integer);
DROP FUNCTION cc.lock_device_import_plan(uuid,integer,text,uuid,uuid,integer);
DROP FUNCTION cc.mark_device_import_changes(uuid,integer,text,uuid,uuid,jsonb,jsonb);
DROP FUNCTION cc.link_device_import_jobs(uuid,integer,text,uuid,uuid,jsonb,jsonb,uuid);
DROP TABLE cc.device_export_targets;
DROP TABLE cc.device_export_jobs;
DROP TABLE cc.device_import_warnings;
DROP TABLE cc.device_import_rejections;
DROP TABLE cc.device_import_changes;
DROP TABLE cc.device_import_jobs;