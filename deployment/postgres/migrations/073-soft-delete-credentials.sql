-- Audit card 9: soft delete of replaced Google credentials and the runtime grant block
-- (audit design sections 4.2, 4.4, 4.6, and 11 card 9).
--
-- A replaced credential keeps its row, stamps who and when, and drops its envelope. The
-- envelope rule of 011 stays for the current row, and the new check keeps every stamped row
-- free of secret material. Both unique keys and both foreign keys stay: each generation grows
-- by one, so a stamped row never holds a current generation.

-- Section 4.2 and 4.4. The deletion stamp and the secret-free rule of cc.google_credentials.
ALTER TABLE cc.google_credentials
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by uuid REFERENCES cc.application_principals(id),
  ADD CONSTRAINT google_credentials_deleted_pair
    CHECK ((deleted_at IS NULL)=(deleted_by IS NULL)),
  ADD CONSTRAINT google_credentials_deleted_envelope
    CHECK (deleted_at IS NULL OR envelope IS NULL);

-- Section 4.4. Replace only the delete of the retired row (011-google-credential-lifecycle.sql:188)
-- with one update that stamps the actor and clears the envelope.
CREATE OR REPLACE FUNCTION cc.advance_google_credential(p_actor uuid,p_customer text,p_generation integer,p_id uuid,p_envelope jsonb,
  p_client text,p_subject text,p_observation jsonb,p_observed_at timestamptz,p_key text,p_active boolean,p_event text,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE old_id uuid; candidate_id uuid; next_generation integer:=p_generation+1;
BEGIN
  SELECT credential_id INTO old_id FROM cc.google_connection WHERE singleton;
  IF p_event NOT IN ('connection-replaced','credential-key-rotated','connection-revoked') OR
    p_correlation IS NULL OR p_active IS NULL OR p_active<>(p_envelope IS NOT NULL) THEN
    RAISE EXCEPTION 'The credential transition is invalid.' USING ERRCODE='22023';
  END IF;
  DELETE FROM cc.google_access_tokens;
  DELETE FROM cc.google_health_checks;
  INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
    VALUES(p_id,next_generation,p_customer,p_envelope,p_client,p_subject);
  UPDATE cc.google_connection SET credential_id=p_id,generation=next_generation,active=p_active,
    observation=p_observation,observed_at=p_observed_at,encryption_key_id=p_key WHERE singleton;
  UPDATE cc.google_credentials SET deleted_at=clock_timestamp(),deleted_by=p_actor,envelope=NULL
    WHERE id=old_id;
  FOR candidate_id IN UPDATE cc.google_credential_candidates SET status='expired',envelope=NULL
    WHERE status IN ('verifying','ready') RETURNING id
  LOOP
    INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope)
      VALUES(gen_random_uuid(),p_actor,'connection-stage-expired',p_correlation,candidate_id,
        jsonb_build_object('kind','district','customerId',p_customer));
  END LOOP;
  IF p_event IN ('credential-key-rotated','connection-revoked') THEN
    INSERT INTO cc.google_capability_health(customer_id,generation,capability,scope_verified,failure,checked_at,last_succeeded_at,correlation_id)
      SELECT customer_id,next_generation,capability,scope_verified,failure,checked_at,last_succeeded_at,correlation_id
        FROM cc.google_capability_health WHERE customer_id=p_customer AND generation=p_generation;
  END IF;
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope,detail)
    VALUES(gen_random_uuid(),p_actor,p_event,p_correlation,p_id,
      jsonb_build_object('kind','district','customerId',p_customer),CASE WHEN p_event='connection-revoked' THEN 'local-disconnect' ELSE 'generation-advanced' END);
  RETURN jsonb_build_object('customerId',p_customer,'generation',next_generation,'credentialId',p_id,'active',p_active,'keyId',p_key);
END;
$$;

-- Every replaced function keeps its signature, its grants, and its PUBLIC revocation.
REVOKE ALL ON FUNCTION
  cc.advance_google_credential(uuid,text,integer,uuid,jsonb,text,text,jsonb,timestamptz,text,boolean,text,uuid)
FROM PUBLIC;