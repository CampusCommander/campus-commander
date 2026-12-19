-- Audit slice card 1: the Audit permission audit:read (docs/workflows/audit.md, Permissions and
-- failures). The action is a platform-wide read action at the platform scope alone, so the grant
-- trigger accepts no district or school grant. The bootstrap grant of every catalog row gives it
-- to the all-actions role, and no other preset lists it.
INSERT INTO cc.application_actions(action, scope_kinds)
VALUES ('audit:read', ARRAY['platform']);

-- The job visibility rule adds one admission: audit:read at platform scope sees every job. The
-- signature, the grants, and the requester admission stay as 017-jobs.sql wrote them.
CREATE OR REPLACE FUNCTION cc.job_visible(p_actor uuid,p_version integer,p_customer text,p_requested_by uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RETURN false;
  END IF;
  IF p_requested_by IS NOT NULL AND p_requested_by=p_actor THEN RETURN true; END IF;
  RETURN EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND (
    (g.action IN ('jobs:read','jobs:manage') AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) OR
    (g.action='audit:read' AND g.scope='{"kind":"platform"}'::jsonb)));
END;
$$;

-- The Audit read gate of the Jobs and entity streams. It returns the connection for an enabled
-- principal at the session's permission version with audit:read at platform scope. Another
-- caller receives 42501, as cc.job_reader answers.
CREATE FUNCTION cc.audit_reader(p_actor uuid,p_version integer) RETURNS cc.google_connection
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection;
BEGIN
  SELECT * INTO connection FROM cc.google_connection WHERE singleton;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='audit:read' AND g.scope='{"kind":"platform"}'::jsonb) THEN
    RAISE EXCEPTION 'Audit read authority is required.' USING ERRCODE='42501';
  END IF;
  RETURN connection;
END;
$$;
REVOKE ALL ON FUNCTION cc.audit_reader(uuid,integer) FROM PUBLIC;