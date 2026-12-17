-- The stateless device previews of the job execution design (sections 2.3, 5.1, 5.2, 7.3, 8,
-- and 14 slice 6c1).
--
-- The owner rules that frame this file: every job type follows one execution pattern, all job data
-- travels in files, and PostgreSQL holds job metadata and execution state only.
-- A device preview therefore stores no row. The API writes the preview as files under
-- `previews/{previewId}/` (Ruling 1), and the confirmation below reads the values that the API
-- passes from its summary file.
--
-- No table, column, or function holds an entity value or a file body (design 4.3, and the owner's
-- per-row rule of design section 1). No released function or table changes; the released preview
-- functions stay for the import execution path.

-- 1. Ruling 3. The open call of one preview. It keeps the input checks, the global access lock,
-- and the person check of cc.open_device_update_preview (017:212-217 and :271-277), takes the next
-- PV number, and answers the display ID and the two database-clock timestamps. It writes no row.
CREATE FUNCTION cc.open_device_preview(p_actor uuid,p_version integer,p_customer text,p_action text,
  p_expires_minutes integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE now_at timestamptz; number bigint;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_version<1 OR p_customer IS NULL OR
    p_action IS NULL OR p_action NOT IN ('annotated-location','reboot','wipe-users','powerwash',
      'disable','reenable','deprovision') OR
    p_expires_minutes IS NULL OR p_expires_minutes NOT BETWEEN 1 AND 1440 THEN
    RAISE EXCEPTION 'The preview request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: advisory lock 7240173008 is the global access lock. Every access change takes it
  -- first. This function takes it before the person check.
  PERFORM pg_advisory_xact_lock(7240173008);
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT cc.write_capable(p_actor,p_customer,p_action) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  now_at:=clock_timestamp();
  number:=nextval('cc.preview_number_pv');
  RETURN jsonb_build_object('outcome','opened','displayId',cc.job_display_id('PV',number),
    'preparedAt',to_char(now_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'expiresAt',to_char((now_at+make_interval(mins=>p_expires_minutes)) AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
END;
$$;

-- 2. Ruling 1 and design 8 step 9. The first half of the confirmation. It holds the preview
-- summary values in p_preview and keeps the order and the answers of
-- cc.begin_device_write_confirm (038:187-263) without the preview row lock and without
-- preview-unsealed. The caller compares the digest with its summary file and passes the boolean.
CREATE FUNCTION cc.begin_device_preview_confirm(p_actor uuid,p_version integer,p_customer text,
  p_job uuid,p_preview jsonb,p_digest_matches boolean,p_phrase text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; subject text; existing cc.jobs; expected_phrase text;
BEGIN
  -- S2: every input holds a value of its domain, or the call rejects before any lock.
  IF p_actor IS NULL OR p_version IS NULL OR p_version<1 OR p_customer IS NULL OR p_job IS NULL OR
    p_digest_matches IS NULL OR char_length(p_phrase)>64 OR
    jsonb_typeof(p_preview) IS DISTINCT FROM 'object' OR
    jsonb_typeof(p_preview->'createdBy') IS DISTINCT FROM 'string' OR
    NOT pg_input_is_valid(p_preview->>'createdBy','uuid') OR
    jsonb_typeof(p_preview->'permissionVersion') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'permissionVersion','') !~ '^[0-9]{1,9}$' OR
    jsonb_typeof(p_preview->'generation') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'generation','') !~ '^[0-9]{1,9}$' OR
    COALESCE(p_preview->>'action','') NOT IN ('annotated-location','reboot','wipe-users','powerwash',
      'disable','reenable','deprovision') OR
    jsonb_typeof(p_preview->'actionVersion') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'actionVersion','') !~ '^[0-9]{1,9}$' OR
    jsonb_typeof(p_preview->'conflicts') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'conflicts','') !~ '^[0-9]{1,9}$' OR
    jsonb_typeof(p_preview->'eligible') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'eligible','') !~ '^[0-9]{1,9}$' OR
    jsonb_typeof(p_preview->'expiresAt') IS DISTINCT FROM 'string' OR
    NOT pg_input_is_valid(p_preview->>'expiresAt','timestamptz') THEN
    RAISE EXCEPTION 'The preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, before any row lock. It serializes a replayed or
  -- concurrent confirmation with the transaction of the first one, so the existing check below
  -- reads its committed job row.
  PERFORM pg_advisory_xact_lock(7240173008);
  -- The creator check comes before every other answer.
  IF (p_preview->>'createdBy')::uuid<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- S3: current authority and the frozen versions are checked before the existing receipt, so a
  -- revoked grant, a disabled principal, or an obsolete version never receives the receipt of a
  -- job it no longer may see.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT cc.write_capable(p_actor,p_customer,p_preview->>'action') OR
    (p_preview->>'permissionVersion')::integer<>p_version THEN
    RETURN jsonb_build_object('outcome','permission-changed');
  END IF;
  -- The preview's frozen action version must still be current. Annotated-location runs version 3;
  -- a command and a status change stay at version 1.
  IF ((p_preview->>'actionVersion')::integer<>
      CASE WHEN p_preview->>'action'='annotated-location' THEN 3 ELSE 1 END) THEN
    RETURN jsonb_build_object('outcome','preview-changed');
  END IF;
  -- A preview that froze a conflict device never confirms, and it creates no job.
  IF (p_preview->>'conflicts')::integer>0 THEN
    RETURN jsonb_build_object('outcome','preview-conflict');
  END IF;
  -- A preview holds one derived job ID. A replayed or concurrent confirm finds that job row and
  -- answers its receipt.
  SELECT * INTO existing FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.kind IN ('device-update','device-command','device-status');
  IF existing.job_id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','existing','receipt',cc.device_update_receipt(p_job));
  END IF;
  -- The clock reads after the lock. The caller's summary holds expiresAt, so this read uses the
  -- database clock as the released function does.
  IF (p_preview->>'expiresAt')::timestamptz<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',p_preview->>'expiresAt');
  END IF;
  IF p_digest_matches IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','preview-changed');
  END IF;
  -- The typed phrase of the action (D7, ruling 3). The action fixes the phrase, so no column stores
  -- it. An action without a phrase expects an absent phrase. The caller trims its input, so this
  -- comparison is exact. A mismatch creates no job.
  expected_phrase:=CASE p_preview->>'action'
    WHEN 'wipe-users' THEN 'WIPE'
    WHEN 'powerwash' THEN 'POWERWASH'
    WHEN 'deprovision' THEN 'DEPROVISION' END;
  IF p_phrase IS DISTINCT FROM expected_phrase THEN
    RETURN jsonb_build_object('outcome','phrase-mismatch');
  END IF;
  -- The connection row locks after the global access lock and before the job row of cc.create_job.
  -- The subject stays inside this function, so no principal needs connection:read.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  IF connection.customer_id IS DISTINCT FROM p_customer OR NOT connection.active OR
    connection.generation<>(p_preview->>'generation')::integer THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  SELECT g.delegated_subject INTO subject FROM cc.google_credentials g WHERE g.id=connection.credential_id;
  IF subject IS NULL THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  IF (p_preview->>'eligible')::integer=0 THEN
    RETURN jsonb_build_object('outcome','nothing-to-update');
  END IF;
  RETURN jsonb_build_object('outcome','ready');
END;
$$;

-- 3. Ruling 1 and design 8 step 9. The second half of the confirmation. It keeps the checks of
-- cc.finish_device_write_confirm (038:278-315): the enabled state, the permission version,
-- cc.write_capable, the connection, the subject, and the clock read after the last lock. In place
-- of the preview link, it requires a job row p_job of p_customer that p_actor requested.
CREATE FUNCTION cc.finish_device_preview_confirm(p_actor uuid,p_version integer,p_customer text,
  p_job uuid,p_preview jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; connection cc.google_connection; subject text; now_at timestamptz;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_version<1 OR p_customer IS NULL OR p_job IS NULL OR
    jsonb_typeof(p_preview) IS DISTINCT FROM 'object' OR
    jsonb_typeof(p_preview->'permissionVersion') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'permissionVersion','') !~ '^[0-9]{1,9}$' OR
    jsonb_typeof(p_preview->'generation') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'generation','') !~ '^[0-9]{1,9}$' OR
    COALESCE(p_preview->>'action','') NOT IN ('annotated-location','reboot','wipe-users','powerwash',
      'disable','reenable','deprovision') OR
    jsonb_typeof(p_preview->'expiresAt') IS DISTINCT FROM 'string' OR
    NOT pg_input_is_valid(p_preview->>'expiresAt','timestamptz') THEN
    RAISE EXCEPTION 'The preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  -- The global access lock and the row order of the confirmation stay.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.kind IN ('device-update','device-command','device-status');
  IF job.job_id IS NULL OR job.requested_by<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- The permission checks repeat, because the job row was created in this transaction and an
  -- access change can commit in a wait.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT cc.write_capable(p_actor,p_customer,p_preview->>'action') OR
    (p_preview->>'permissionVersion')::integer<>p_version THEN
    RETURN jsonb_build_object('outcome','permission-changed');
  END IF;
  -- The connection row locks after the global access lock, as the confirmation locks it.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  IF connection.customer_id IS DISTINCT FROM p_customer OR NOT connection.active OR
    connection.generation<>(p_preview->>'generation')::integer THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  SELECT g.delegated_subject INTO subject FROM cc.google_credentials g WHERE g.id=connection.credential_id;
  IF subject IS NULL THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  -- The clock reads again after the last blocking lock.
  now_at:=clock_timestamp();
  IF (p_preview->>'expiresAt')::timestamptz<=now_at THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',p_preview->>'expiresAt');
  END IF;
  RETURN jsonb_build_object('outcome','created','receipt',cc.device_update_receipt(p_job));
END;
$$;

-- Every function of this file stays private to the application role. PostgreSQL grants EXECUTE on
-- every new function to PUBLIC, and this revoke takes that grant back. The grants live in
-- deployment/postgres/index.mjs. No table grant belongs to this file.
REVOKE ALL ON FUNCTION cc.open_device_preview(uuid,integer,text,text,integer),
  cc.begin_device_preview_confirm(uuid,integer,text,uuid,jsonb,boolean,text),
  cc.finish_device_preview_confirm(uuid,integer,text,uuid,jsonb) FROM PUBLIC;