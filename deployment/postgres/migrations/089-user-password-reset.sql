-- Users S4-R1: the single-user password reset (design sections 1, 3.3, 3.5, 4, 5, 6, 10, and 13).
--
-- The API runs one reset inside one request. cc.begin_user_password_reset writes the job and the
-- reset row. cc.admit_user_password_send repeats each check with the live values of Google and
-- admits one send. cc.settle_user_password_reset writes the outcome. No argument, column, or error
-- text of this file takes or holds a password, its length, or its hash.
--
-- Lock order: the access lock, the connection row, the job row, the execution row, the step row,
-- and the reset row. The access lock is exclusive, so a read after it stays true until the commit.
-- The connection row takes FOR KEY SHARE only. A cancel holds the job row and then asks for the
-- same lock, so a stronger lock here deadlocks with a cancel. cc.google_current_generation and
-- cc.google_bound_generation take the stronger lock, so no function of this file calls them.

-- Design section 1: one row for the reset type. Migration 088 holds its type, kind, and prefix in
-- the closed job lists and creates the sequence.
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action,coverage_any_actions,requires_write_capable,coverage_all_actions,
  audit_entity_type)
  VALUES('userPasswordReset','user-password-reset','user','UAC','cc.job_number_uac',
    ARRAY['users:reset-password'],'jobs:manage',NULL,NULL,false,NULL,'user');
DO $$
BEGIN
  IF (SELECT count(*) FROM cc.job_type_kinds k WHERE k.type='userPasswordReset'
      AND k.kind='user-password-reset' AND k.entity_type='user' AND
      k.display_prefix='UAC' AND k.number_sequence='cc.job_number_uac'::regclass AND
      k.start_permissions=ARRAY['users:reset-password'] AND k.cancel_permission='jobs:manage' AND
      k.coverage_action IS NULL AND k.coverage_any_actions IS NULL AND
      NOT k.requires_write_capable AND k.coverage_all_actions IS NULL AND
      k.audit_entity_type='user')<>1 THEN
    RAISE EXCEPTION 'The reset job type row is missing.';
  END IF;
END;
$$;

-- One row for each reset. The request ID is the one key, so a repeated request never sends again.
-- The name and the email are the cached values at begin, because a job page shows recorded values.
CREATE TABLE cc.user_password_resets(
  request_id uuid PRIMARY KEY,
  job_id uuid NOT NULL UNIQUE REFERENCES cc.jobs(job_id),
  user_id text NOT NULL,
  user_name text,
  primary_email text NOT NULL,
  change_at_next_sign_in boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  send_started_at timestamptz,
  settled_at timestamptz,
  outcome text CONSTRAINT reset_outcome CHECK(outcome IN ('done','failed','unknown')),
  reason text CONSTRAINT reset_reason CHECK(cc.job_failure_known(reason)),
  refusal text CONSTRAINT reset_refusal CHECK(refusal IN ('connection-account',
    'google-administrator','campus-commander-account')),
  CONSTRAINT reset_settled CHECK((outcome IS NULL)=(settled_at IS NULL)),
  CONSTRAINT reset_sent CHECK(send_started_at IS NOT NULL OR COALESCE(outcome,'failed')='failed'),
  CONSTRAINT reset_reason_needed CHECK((reason IS NULL)=(COALESCE(outcome,'done')='done')),
  CONSTRAINT reset_refusal_reason CHECK((refusal IS NULL)=(reason IS DISTINCT FROM 'account-protected')),
  CONSTRAINT reset_refusal_unsent CHECK(refusal IS NULL OR send_started_at IS NULL)
);
-- One open reset for each user.
CREATE UNIQUE INDEX user_resets_one_open ON cc.user_password_resets(user_id) WHERE settled_at IS NULL;

-- The one way to end a reset. The caller holds the access lock and the connection row. A final
-- execution takes no index row, so the index row comes before the final status. The execution
-- functions refuse a second end.
CREATE FUNCTION cc.close_user_password_reset(p_request uuid,p_outcome text,p_reason text,
  p_refusal text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE stored cc.user_password_resets; job cc.jobs; execution_key uuid;
BEGIN
  SELECT * INTO stored FROM cc.user_password_resets r WHERE r.request_id=p_request;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=stored.job_id FOR UPDATE;
  SELECT e.execution_id INTO execution_key FROM cc.job_executions e WHERE e.job_id=job.job_id;
  PERFORM cc.record_entity_jobs(job.customer_id,execution_key,jsonb_build_array(jsonb_build_object(
    'itemKey',stored.user_id,'entityId',stored.user_id,
    'outcome',CASE WHEN p_outcome='done' THEN 'succeeded' ELSE 'failed' END,'batch',NULL)));
  PERFORM cc.finish_job_execution_step(job.customer_id,execution_key,'updateApiData',
    CASE WHEN p_outcome='done' THEN 'succeeded' ELSE 'failed' END);
  PERFORM cc.finalize_job_execution(job.customer_id,execution_key,
    CASE p_outcome WHEN 'done' THEN 'completed' WHEN 'failed' THEN 'failed' ELSE 'needs-review' END,
    CASE WHEN p_outcome='done' THEN 1 ELSE 0 END,CASE WHEN p_outcome='done' THEN 0 ELSE 1 END,
    p_reason);
  BEGIN
    UPDATE cc.user_password_resets r SET settled_at=clock_timestamp(),outcome=p_outcome,
      reason=p_reason,refusal=p_refusal WHERE r.request_id=p_request;
  EXCEPTION WHEN check_violation THEN
    -- The detail of a failed check prints the row, so a wrong argument gets a constant text.
    RAISE EXCEPTION 'The reset settlement is invalid.' USING ERRCODE='22023';
  END;
  RETURN jsonb_build_object('outcome',p_outcome,'reason',p_reason,'refusal',p_refusal);
END;
$$;

-- Step 3 of design section 3.3. The first check that fails gives its outcome, and no refusal writes
-- a job. A user outside the scope, a removed user, and an unknown ID give one answer.
CREATE FUNCTION cc.begin_user_password_reset(p_actor uuid,p_version integer,p_request uuid,
  p_user text,p_change_at_next_sign_in boolean,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; sealed jsonb; stored cc.user_password_resets;
  target cc.users; coverage text; seen boolean; on_connection boolean; google_role text;
  signs_in boolean; refused text; job_key uuid:=gen_random_uuid(); execution_key uuid;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_request IS NULL OR p_user IS NULL OR
      char_length(p_user) NOT BETWEEN 1 AND 128 OR p_change_at_next_sign_in IS NULL OR
      p_correlation IS NULL THEN
    RAISE EXCEPTION 'The reset request is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  -- cc.asset_coverage and cc.user_protection raise for an old version, so the person comes first.
  IF EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    coverage:=cc.asset_coverage(p_actor,p_version,'users:reset-password');
  END IF;
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  SELECT * INTO stored FROM cc.user_password_resets r WHERE r.request_id=p_request;
  IF stored.request_id IS NOT NULL THEN
    IF stored.user_id<>p_user OR stored.change_at_next_sign_in<>p_change_at_next_sign_in OR
        NOT EXISTS(SELECT 1 FROM cc.jobs j WHERE j.job_id=stored.job_id AND j.requested_by=p_actor) THEN
      RETURN jsonb_build_object('outcome','request-conflict');
    END IF;
    RETURN jsonb_build_object('outcome','existing','reset',jsonb_build_object(
      'outcome',COALESCE(stored.outcome,'running'),'reason',stored.reason,'refusal',stored.refusal));
  END IF;
  SELECT g.envelope INTO sealed FROM cc.google_credentials g WHERE g.id=connection.credential_id;
  IF connection.active IS NOT TRUE OR sealed IS NULL OR EXISTS(
      SELECT 1 FROM cc.google_restore_gate g WHERE g.singleton AND g.verified_at IS NULL) THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  SELECT * INTO target FROM cc.users u WHERE u.customer_id=connection.customer_id AND
    u.user_id=p_user AND u.removed_at IS NULL;
  IF target.user_id IS NULL OR (coverage<>'all' AND NOT EXISTS(
      SELECT 1 FROM cc.access_scope_paths s WHERE s.principal_id=p_actor AND
        s.action='users:reset-password' AND s.org_unit_path=target.org_unit_path)) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- A missing protection row is a refusal. cc.user_protection raises for a person without User
  -- Read, and that person sees no row.
  IF cc.asset_coverage(p_actor,p_version,'users:read') IS NOT NULL THEN
    SELECT true,p.connection_account,p.google_role,p.campus_commander_account
      INTO seen,on_connection,google_role,signs_in
      FROM cc.user_protection(p_actor,p_version,
        jsonb_build_array(jsonb_build_object('userId',p_user))) p;
  END IF;
  IF seen IS NOT TRUE THEN RETURN jsonb_build_object('outcome','not-found'); END IF;
  -- Design section 6. A full platform administrator passes the third fact only (S4-Q1).
  refused:=CASE WHEN on_connection THEN 'connection-account'
    WHEN google_role IS NOT NULL THEN 'google-administrator'
    WHEN signs_in AND NOT cc.full_platform_administrator(p_actor) THEN 'campus-commander-account' END;
  IF refused IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','account-protected','refusal',refused);
  END IF;
  SELECT * INTO stored FROM cc.user_password_resets r WHERE r.user_id=p_user AND r.settled_at IS NULL;
  IF stored.request_id IS NOT NULL THEN
    IF COALESCE(stored.send_started_at,stored.created_at)>=clock_timestamp()-interval '40 seconds' THEN
      RETURN jsonb_build_object('outcome','reset-running');
    END IF;
    PERFORM cc.close_user_password_reset(stored.request_id,
      CASE WHEN stored.send_started_at IS NULL THEN 'failed' ELSE 'unknown' END,'interrupted',NULL);
  END IF;
  PERFORM cc.create_job(p_actor,p_version,connection.customer_id,job_key,'userPasswordReset',
    'api_request',1,ARRAY[target.org_unit_path],p_correlation,NULL,'reset-password');
  -- No Kestra execution runs a reset. The column needs a unique value, and no reader admits a colon.
  execution_key:=(cc.create_job_execution(connection.customer_id,job_key,'start',
    'api:'||job_key::text,ARRAY['updateApiData'])->>'executionId')::uuid;
  PERFORM cc.start_job_execution_step(connection.customer_id,execution_key,'updateApiData',NULL);
  INSERT INTO cc.user_password_resets(request_id,job_id,user_id,user_name,primary_email,
    change_at_next_sign_in)
    VALUES(p_request,job_key,p_user,target.full_name,target.primary_email,p_change_at_next_sign_in);
  RETURN jsonb_build_object('outcome','started','customerId',connection.customer_id,
    'generation',connection.generation,'credentialId',connection.credential_id,'envelope',sealed);
END;
$$;

-- Step 5 of design section 3.3. p_live holds the values of the live read of step 4, and they replace
-- the cached ones. A refusal settles the reset here and answers it. It never raises, because an
-- error rolls the record back.
CREATE FUNCTION cc.admit_user_password_send(p_actor uuid,p_version integer,p_request uuid,
  p_live jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; job cc.jobs; stored cc.user_password_resets;
  coverage text; seen boolean; on_connection boolean; google_role text; signs_in boolean;
  refusal text; refused text;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_request IS NULL OR
      jsonb_typeof(p_live) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'The reset admission is invalid.' USING ERRCODE='22023';
  END IF;
  IF p_live-ARRAY['orgUnitPath','primaryEmail','aliases','nonEditableAliases','isAdmin',
        'isDelegatedAdmin','hasAdminRole']<>'{}'::jsonb OR
      jsonb_typeof(p_live->'orgUnitPath') IS DISTINCT FROM 'string' OR
      jsonb_typeof(p_live->'primaryEmail') IS DISTINCT FROM 'string' OR
      jsonb_typeof(p_live->'aliases') IS DISTINCT FROM 'array' OR
      jsonb_typeof(p_live->'nonEditableAliases') IS DISTINCT FROM 'array' OR
      jsonb_typeof(p_live->'isAdmin') IS DISTINCT FROM 'boolean' OR
      jsonb_typeof(p_live->'isDelegatedAdmin') IS DISTINCT FROM 'boolean' OR
      jsonb_typeof(p_live->'hasAdminRole') IS DISTINCT FROM 'boolean' THEN
    RAISE EXCEPTION 'The reset admission is invalid.' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements((p_live->'aliases')||(p_live->'nonEditableAliases')) a
      WHERE jsonb_typeof(a.value)<>'string') THEN
    RAISE EXCEPTION 'The reset admission is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  SELECT j.* INTO job FROM cc.jobs j JOIN cc.user_password_resets r ON r.job_id=j.job_id
    WHERE r.request_id=p_request AND j.requested_by=p_actor FOR UPDATE OF j;
  IF job.job_id IS NULL THEN RETURN jsonb_build_object('outcome','not-found'); END IF;
  SELECT * INTO stored FROM cc.user_password_resets r WHERE r.request_id=p_request;
  IF stored.settled_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','settled','reset',jsonb_build_object(
      'outcome',stored.outcome,'reason',stored.reason,'refusal',stored.refusal));
  END IF;
  IF stored.send_started_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','already-admitted');
  END IF;
  -- The person comes first, as in cc.begin_user_password_reset. An old version reads no coverage.
  IF EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    coverage:=cc.asset_coverage(p_actor,p_version,'users:reset-password');
    IF cc.asset_coverage(p_actor,p_version,'users:read') IS NOT NULL THEN
      SELECT true,p.connection_account,p.google_role,p.campus_commander_account
        INTO seen,on_connection,google_role,signs_in
        FROM cc.user_protection(p_actor,p_version,jsonb_build_array(jsonb_build_object(
          'userId',stored.user_id,'live',p_live-'orgUnitPath'))) p;
    END IF;
  END IF;
  refusal:=CASE WHEN on_connection THEN 'connection-account'
    WHEN google_role IS NOT NULL THEN 'google-administrator'
    WHEN signs_in AND NOT cc.full_platform_administrator(p_actor) THEN 'campus-commander-account' END;
  refused:=CASE
    WHEN COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN 'permission-changed'
    WHEN connection.active IS NOT TRUE OR connection.customer_id<>job.customer_id OR
      connection.generation<>job.generation OR
      NOT EXISTS(SELECT 1 FROM cc.google_credentials g
        WHERE g.id=connection.credential_id AND g.envelope IS NOT NULL) OR
      EXISTS(SELECT 1 FROM cc.google_restore_gate g WHERE g.singleton AND g.verified_at IS NULL)
      THEN 'connection-changed'
    WHEN coverage<>'all' AND NOT EXISTS(SELECT 1 FROM cc.access_scope_paths s
      WHERE s.principal_id=p_actor AND s.action='users:reset-password' AND
        s.org_unit_path=p_live->>'orgUnitPath') THEN 'permission-changed'
    WHEN seen IS NOT TRUE THEN 'permission-changed'
    WHEN refusal IS NOT NULL THEN 'account-protected' END;
  IF refused IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','refused','reset',cc.close_user_password_reset(p_request,
      'failed',refused,CASE WHEN refused='account-protected' THEN refusal END));
  END IF;
  UPDATE cc.user_password_resets r SET send_started_at=clock_timestamp() WHERE r.request_id=p_request;
  RETURN jsonb_build_object('outcome','admitted');
END;
$$;

-- Step 7 of design section 3.3. It answers the reset. A settled reset answers its stored outcome and
-- never changes. It takes no person, because a lost right must not hide the result of a sent request.
CREATE FUNCTION cc.settle_user_password_reset(p_request uuid,p_outcome text,p_reason text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE stored cc.user_password_resets;
BEGIN
  IF p_request IS NULL OR p_outcome IS NULL OR p_outcome NOT IN ('done','failed','unknown') OR
      (p_outcome='done')<>(p_reason IS NULL) OR p_reason='account-protected' OR
      NOT cc.job_failure_known(p_reason) THEN
    RAISE EXCEPTION 'The reset settlement is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(7240173008);
  PERFORM 1 FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  SELECT * INTO stored FROM cc.user_password_resets r WHERE r.request_id=p_request;
  IF stored.settled_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome',stored.outcome,'reason',stored.reason,'refusal',stored.refusal);
  END IF;
  IF stored.request_id IS NULL OR (p_outcome<>'failed' AND stored.send_started_at IS NULL) THEN
    RAISE EXCEPTION 'The reset settlement is invalid.' USING ERRCODE='22023';
  END IF;
  RETURN cc.close_user_password_reset(p_request,p_outcome,p_reason,NULL);
END;
$$;

-- Design section 3.5. A reset is lost when its last time stamp is older than 40 seconds. Nothing
-- left before the send, so it is Failed. After the send it is Unknown. The API calls this function
-- every 5 seconds, so it takes no lock when no reset is lost.
CREATE FUNCTION cc.settle_lost_password_resets() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE stored cc.user_password_resets; settled integer:=0;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM cc.user_password_resets r WHERE r.settled_at IS NULL AND
      COALESCE(r.send_started_at,r.created_at)<clock_timestamp()-interval '40 seconds') THEN
    RETURN 0;
  END IF;
  PERFORM pg_advisory_xact_lock(7240173008);
  PERFORM 1 FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  FOR stored IN SELECT * FROM cc.user_password_resets r WHERE r.settled_at IS NULL AND
      COALESCE(r.send_started_at,r.created_at)<clock_timestamp()-interval '40 seconds'
      ORDER BY r.created_at,r.request_id LOOP
    PERFORM cc.close_user_password_reset(stored.request_id,
      CASE WHEN stored.send_started_at IS NULL THEN 'failed' ELSE 'unknown' END,'interrupted',NULL);
    settled:=settled+1;
  END LOOP;
  RETURN settled;
END;
$$;

-- The outcome read of the dialog, for the person who started the reset. A lost permission does not
-- close it. Every other call answers NULL.
CREATE FUNCTION cc.read_user_password_reset(p_actor uuid,p_version integer,p_request uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object('outcome',COALESCE(r.outcome,'running'),'reason',r.reason,
    'refusal',r.refusal)
  FROM cc.user_password_resets r
  JOIN cc.jobs j ON j.job_id=r.job_id AND j.requested_by=p_actor
  JOIN cc.application_principals p ON p.id=p_actor AND p.enabled AND p.permission_version=p_version
  WHERE r.request_id=p_request;
$$;

-- The job page row of design section 10. cc.job_visible decides with the recorded paths, as in
-- cc.read_export_execution (084). Every other call answers NULL.
CREATE FUNCTION cc.read_user_password_reset_job(p_actor uuid,p_version integer,p_customer text,
  p_display_id text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object('userId',r.user_id,'userName',r.user_name,
    'primaryEmail',r.primary_email,'outcome',COALESCE(r.outcome,'running'),'reason',r.reason)
  FROM cc.jobs j JOIN cc.user_password_resets r ON r.job_id=j.job_id
  WHERE j.customer_id=p_customer AND j.display_id=p_display_id AND j.deleted_at IS NULL AND
    cc.job_visible(p_actor,p_version,p_customer,j.requested_by,j.target_org_unit_paths);
$$;

-- The 084 body with one more test. No request stops a reset (design section 1).
CREATE OR REPLACE FUNCTION cc.request_job_execution_cancel(p_actor uuid,p_version integer,
  p_customer text,p_display_id text,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; cancel_permission text;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR
      p_correlation IS NULL THEN
    RAISE EXCEPTION 'The cancel request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.customer_id=p_customer AND j.display_id=p_display_id
    AND j.deleted_at IS NULL FOR UPDATE;
  IF job.job_id IS NULL OR job.type IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  SELECT t.cancel_permission INTO cancel_permission FROM cc.job_type_kinds t WHERE t.type=job.type;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.job_id=job.job_id
    ORDER BY e.number DESC LIMIT 1 FOR UPDATE;
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by,
      job.target_org_unit_paths) THEN
    RAISE EXCEPTION 'The job does not exist.' USING DETAIL='job-not-found';
  END IF;
  -- S3-B3 design 3.7 item 9 and 3.10: the requester, or a manager of the job for the cancel
  -- permission of the job type. A NULL cancel permission admits the requester only. The job
  -- visibility check above precedes this authority check and every state answer.
  IF job.requested_by<>p_actor THEN
    IF cancel_permission IS NULL THEN
      RAISE EXCEPTION 'The cancel is not permitted.' USING DETAIL='cancel-not-permitted';
    END IF;
    IF NOT cc.job_in_view(cc.job_viewer(p_actor,p_version,ARRAY[cancel_permission]),
        NULL,job.target_org_unit_paths) THEN
      RAISE EXCEPTION 'The cancel is not permitted.' USING DETAIL='cancel-not-permitted';
    END IF;
  END IF;
  -- Scope item 5, Ruling 7. The Sheet create intent starts before the Google call, so a cancel
  -- after it would leave a Sheet that no step finishes. This refusal follows the authority checks
  -- and precedes the no-execution answer.
  IF execution.execution_id IS NOT NULL AND EXISTS(
      SELECT 1 FROM cc.job_execution_steps st WHERE st.execution_id=execution.execution_id AND
        st.step_name='writeSheet' AND st.status IN ('running','succeeded')) THEN
    RAISE EXCEPTION 'The job holds no work to stop.' USING DETAIL='nothing-to-stop';
  END IF;
  IF execution.execution_id IS NULL THEN
    RAISE EXCEPTION 'The job holds no work to stop.' USING DETAIL='nothing-to-stop';
  END IF;
  -- Users S4 design section 1: no request stops a reset, open or settled.
  IF job.type='userPasswordReset' THEN
    RAISE EXCEPTION 'The job holds no work to stop.' USING DETAIL='nothing-to-stop';
  END IF;
  IF execution.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','repeated','executionId',execution.execution_id);
  END IF;
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RAISE EXCEPTION 'The job has finished.' USING DETAIL='job-finished';
  END IF;
  UPDATE cc.job_executions e SET cancel_requested_at=clock_timestamp(),cancel_requested_by=p_actor
    WHERE e.execution_id=execution.execution_id;
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope,detail)
    VALUES(gen_random_uuid(),p_actor,'job-cancel-requested',p_correlation,job.job_id,
      jsonb_build_object('kind','district','customerId',p_customer),
      'execution:'||execution.number::text);
  PERFORM cc.record_job_change(job.job_id,false);
  RETURN jsonb_build_object('outcome','requested','executionId',execution.execution_id);
END;
$$;

REVOKE ALL ON FUNCTION
  cc.close_user_password_reset(uuid,text,text,text),
  cc.begin_user_password_reset(uuid,integer,uuid,text,boolean,uuid),
  cc.admit_user_password_send(uuid,integer,uuid,jsonb),
  cc.settle_user_password_reset(uuid,text,text),
  cc.settle_lost_password_resets(),
  cc.read_user_password_reset(uuid,integer,uuid),
  cc.read_user_password_reset_job(uuid,integer,text,text) FROM PUBLIC;
