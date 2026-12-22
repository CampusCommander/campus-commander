-- OU access S2-B4. Both halves of the device preview confirmation require the frozen scope
-- revision in p_preview and answer 409 scope-changed when it differs from the principal's
-- current revision. Replace the 071 bodies with the same signatures, security, search path, and
-- grants.
CREATE OR REPLACE FUNCTION cc.begin_device_preview_confirm(p_actor uuid,p_version integer,p_customer text,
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
    jsonb_typeof(p_preview->'scopeRevision') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'scopeRevision','') !~ '^[0-9]{1,9}$' OR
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
  -- S2-B4: current authority comes first, then the scope revision, then the frozen permission
  -- version. An access save raises both numbers, so this order answers scope-changed after a
  -- save and never hides it behind permission-changed.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT cc.write_capable(p_actor,p_customer,p_preview->>'action') THEN
    RETURN jsonb_build_object('outcome','permission-changed');
  END IF;
  IF (SELECT p.scope_revision FROM cc.application_principals p WHERE p.id=p_actor)
      IS DISTINCT FROM (p_preview->>'scopeRevision')::integer THEN
    RETURN jsonb_build_object('outcome','scope-changed');
  END IF;
  IF (p_preview->>'permissionVersion')::integer<>p_version THEN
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
  -- answers its receipt. The scope check above ran first, so a changed scope still answers
  -- scope-changed here.
  SELECT * INTO existing FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.kind IN ('device-update','device-command','device-status');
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

CREATE OR REPLACE FUNCTION cc.finish_device_preview_confirm(p_actor uuid,p_version integer,p_customer text,
  p_job uuid,p_preview jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; connection cc.google_connection; subject text; now_at timestamptz;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_version<1 OR p_customer IS NULL OR p_job IS NULL OR
    jsonb_typeof(p_preview) IS DISTINCT FROM 'object' OR
    jsonb_typeof(p_preview->'permissionVersion') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'permissionVersion','') !~ '^[0-9]{1,9}$' OR
    jsonb_typeof(p_preview->'scopeRevision') IS DISTINCT FROM 'number' OR
    COALESCE(p_preview->>'scopeRevision','') !~ '^[0-9]{1,9}$' OR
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
    AND j.deleted_at IS NULL AND j.kind IN ('device-update','device-command','device-status');
  IF job.job_id IS NULL OR job.requested_by<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- The permission checks repeat, because the job row was created in this transaction and an
  -- access change can commit in a wait. The scope revision comes between current authority and
  -- the frozen permission version (S2-B4).
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT cc.write_capable(p_actor,p_customer,p_preview->>'action') THEN
    RETURN jsonb_build_object('outcome','permission-changed');
  END IF;
  IF (SELECT p.scope_revision FROM cc.application_principals p WHERE p.id=p_actor)
      IS DISTINCT FROM (p_preview->>'scopeRevision')::integer THEN
    RETURN jsonb_build_object('outcome','scope-changed');
  END IF;
  IF (p_preview->>'permissionVersion')::integer<>p_version THEN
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