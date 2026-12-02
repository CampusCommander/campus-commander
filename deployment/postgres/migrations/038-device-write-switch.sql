-- The device write switch of card B9a (fan-out addendum sections 2.1, 3, and 16 row B9).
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
  linked integer; plan jsonb; preview record; v_devices jsonb; v_ranks jsonb;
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
  -- derived one. The operation number of a change is the rank of its eligible target among the
  -- eligible targets of its preview, by ordinal, as the planner and the confirmation number them. One
  -- ordered pass ranks each preview into a map before the change rows read it, so a full import reads
  -- each target list once; a prefix count per change made a supported import quadratic (review round
  -- 1, R1). A field change links to its device operation and its field row. A status change links to
  -- its status job. The change rows read the map and join nothing, so no plan can rescan a target
  -- list per change.
  UPDATE cc.device_import_changes c SET not_run_reason=n.reason
  FROM (SELECT (e->>'ordinal')::integer AS ordinal,e->>'reason' AS reason
    FROM jsonb_array_elements(p_not_run) e) n
  WHERE c.job_id=p_job AND c.ordinal=n.ordinal AND c.linked_job_id IS NULL AND c.not_run_reason IS NULL;
  FOR preview IN
    SELECT p.preview_id,p.job_id,p.action FROM cc.device_update_previews p
    WHERE p.preview_id IN (SELECT (e #>> '{}')::uuid FROM jsonb_array_elements(p_previews) e)
    ORDER BY p.preview_id
  LOOP
    -- Each preview is read in ordered passes and nothing joins: stale statistics estimate a
    -- preview's target list at one row, and a join between the target and field rows then falls into
    -- a quadratic nested loop (review round 1, R1). One pass ranks the eligible targets and records
    -- their devices; a second pairs each eligible field row with its target's rank. The key holds the
    -- field and the device, and the field names hold no colon, so the key is unambiguous.
    IF preview.action='annotated-location' THEN
      SELECT jsonb_object_agg(r.ordinal::text,r.device_id),
        jsonb_object_agg(r.ordinal::text,r.operation_number)
      INTO v_devices,v_ranks
      FROM (SELECT t.ordinal,t.device_id,
          (row_number() OVER (ORDER BY t.ordinal))::integer AS operation_number
        FROM cc.device_update_preview_targets t
        WHERE t.preview_id=preview.preview_id AND t.disposition='eligible') r;
      SELECT jsonb_object_agg(f.field||':'||(v_devices->>f.ordinal::text),
          (v_ranks->f.ordinal::text)::integer) INTO v_ranks
      FROM cc.device_update_target_fields f
      WHERE f.preview_id=preview.preview_id AND f.disposition='eligible' AND
        v_devices ? f.ordinal::text;
      UPDATE cc.device_import_changes c SET linked_job_id=preview.job_id,
        operation_number=(v_ranks->>(c.field||':'||c.device_id))::integer
      WHERE c.job_id=p_job AND c.change_type='field' AND c.linked_job_id IS NULL AND
        c.not_run_reason IS NULL AND (v_ranks->>(c.field||':'||c.device_id)) IS NOT NULL;
    ELSE
      SELECT jsonb_object_agg(r.device_id,r.operation_number) INTO v_ranks
      FROM (SELECT t.device_id,(row_number() OVER (ORDER BY t.ordinal))::integer AS operation_number
        FROM cc.device_update_preview_targets t
        WHERE t.preview_id=preview.preview_id AND t.disposition='eligible') r;
      UPDATE cc.device_import_changes c SET linked_job_id=preview.job_id,
        operation_number=(v_ranks->>c.device_id)::integer
      WHERE c.job_id=p_job AND c.change_type='status' AND c.status_action=preview.action AND
        c.linked_job_id IS NULL AND c.not_run_reason IS NULL AND
        (v_ranks->>c.device_id) IS NOT NULL;
    END IF;
  END LOOP;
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