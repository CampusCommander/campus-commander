-- Section 2.4 and card B8. The job settings read, save, and receipt routes, the two permissions of
-- the Job settings page (owner answer JS2), and a revision that can hold the installer value
-- (owner answer JS3). cc.job_settings_revisions and cc.job_settings stay as 031-job-batches made
-- them. No earlier object changes, except the validator below.

-- JS2. Bootstrap grants every row of cc.application_actions at the platform scope, so the platform
-- administrator holds both. No other preset holds them.
INSERT INTO cc.application_actions(action,scope_kinds) VALUES
  ('job-settings:read',ARRAY['platform','district']),
  ('job-settings:manage',ARRAY['platform','district']);

-- Section 2.4 and JS3. A null batchConcurrency stores "use the installer value". Every other key
-- keeps its integer bound. cc.job_settings then returns its caller's installer value for that
-- revision (031-job-batches.sql:108). The key set is unchanged, so an unknown key is still refused.
CREATE OR REPLACE FUNCTION cc.job_settings_valid(p_value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,cc AS $$
  SELECT COALESCE(jsonb_typeof(p_value)='object' AND
    p_value-ARRAY['batchConcurrency','jobBatchSize','googleBatchLimit','quotaTimeLimitSeconds',
      'quotaMaxWaitSeconds']='{}'::jsonb AND
    (SELECT COALESCE(bool_and(COALESCE(jsonb_typeof(p_value->k)='number' AND
        (p_value->>k) ~ '^[0-9]{1,5}$',false)),false)
      FROM unnest(ARRAY['jobBatchSize','googleBatchLimit','quotaTimeLimitSeconds',
        'quotaMaxWaitSeconds']) k) AND
    (CASE WHEN jsonb_typeof(p_value->'batchConcurrency')='null' THEN true
      WHEN jsonb_typeof(p_value->'batchConcurrency')='number' AND
        (p_value->>'batchConcurrency') ~ '^[0-9]{1,5}$'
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

-- The receipt of one save, as cc.customer_settings_receipt answers it.
CREATE FUNCTION cc.job_settings_receipt(p_id uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object('requestId',request_id,'customerId',customer_id,
    'revision',revision,'settings',settings,'savedAt',saved_at)
    FROM cc.job_settings_revisions WHERE request_id=p_id;
$$;

-- The state: the saved revision, the effective settings, the installer value, and the last change.
-- The caller passes the installer value of section 12.1, or null for the built-in 4.
CREATE FUNCTION cc.read_job_settings(p_actor uuid,p_version integer,p_installer_concurrency integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; latest cc.job_settings_revisions; changed_by text;
BEGIN
  PERFORM cc.google_connection_actor(p_actor,p_version,'job-settings:read');
  SELECT * INTO connection FROM cc.google_connection;
  IF connection.customer_id IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO latest FROM cc.job_settings_revisions
    WHERE customer_id=connection.customer_id ORDER BY revision DESC LIMIT 1;
  IF latest.actor_id IS NOT NULL THEN
    SELECT p.display_name INTO changed_by FROM cc.application_principals p WHERE p.id=latest.actor_id;
  END IF;
  RETURN jsonb_build_object('customerId',connection.customer_id,
    'revision',COALESCE(latest.revision,0),'lastRequestId',latest.request_id,
    'settings',latest.settings,
    'effective',cc.job_settings(connection.customer_id,p_installer_concurrency),
    'installerBatchConcurrency',COALESCE(p_installer_concurrency,4),
    'lastChange',CASE WHEN latest.actor_id IS NULL THEN NULL ELSE jsonb_build_object(
      'actorId',latest.actor_id,'actorDisplayName',changed_by,'savedAt',latest.saved_at) END);
END;
$$;

-- One save adds one revision with its actor and time. It keeps the expected revision and the
-- request ID replay of cc.save_customer_settings, and it writes no security event (section 2.4).
-- The actor check comes first. It takes the global access lock and the principal row lock
-- (007-google-connection.sql:127-128) and then checks the enabled state, the permission version,
-- and the grant. The save takes no other blocking lock before its insert.
CREATE FUNCTION cc.save_job_settings(p_actor uuid,p_version integer,p_customer text,
  p_expected integer,p_request uuid,p_settings jsonb,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE prior cc.job_settings_revisions; current_revision integer;
BEGIN
  PERFORM cc.google_connection_actor(p_actor,p_version,'job-settings:manage');
  IF p_customer IS NULL OR NOT EXISTS(SELECT 1 FROM cc.google_connection WHERE customer_id=p_customer) THEN
    RAISE EXCEPTION 'The confirmed customer is required.' USING ERRCODE='42501';
  END IF;
  IF p_expected IS NULL OR p_expected<0 OR p_expected>=2147483647 OR p_request IS NULL OR
    p_correlation IS NULL OR NOT cc.job_settings_valid(p_settings) THEN
    RAISE EXCEPTION 'The job settings are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO prior FROM cc.job_settings_revisions WHERE request_id=p_request;
  IF prior.request_id IS NOT NULL THEN
    IF prior.actor_id<>p_actor OR prior.customer_id<>p_customer OR
      prior.revision<>p_expected+1 OR prior.settings<>p_settings THEN
      RAISE EXCEPTION 'The request identifier was already used.' USING DETAIL='request-conflict';
    END IF;
    RETURN cc.job_settings_receipt(p_request);
  END IF;
  SELECT COALESCE(max(revision),0) INTO current_revision FROM cc.job_settings_revisions WHERE customer_id=p_customer;
  IF current_revision<>p_expected THEN
    RAISE EXCEPTION 'The job settings changed.' USING DETAIL='revision-conflict';
  END IF;
  INSERT INTO cc.job_settings_revisions(request_id,customer_id,revision,settings,actor_id,actor_version,correlation_id)
    VALUES(p_request,p_customer,current_revision+1,p_settings,p_actor,p_version,p_correlation);
  RETURN cc.job_settings_receipt(p_request);
END;
$$;

CREATE FUNCTION cc.read_job_settings_receipt(p_actor uuid,p_version integer,p_request uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  PERFORM cc.google_connection_actor(p_actor,p_version,'job-settings:read');
  RETURN cc.job_settings_receipt(p_request);
END;
$$;

REVOKE ALL ON FUNCTION cc.job_settings_valid(jsonb),cc.job_settings_receipt(uuid),
  cc.read_job_settings(uuid,integer,integer),
  cc.save_job_settings(uuid,integer,text,integer,uuid,jsonb,uuid),
  cc.read_job_settings_receipt(uuid,integer,uuid) FROM PUBLIC;