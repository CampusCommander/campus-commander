-- OU access S3-B6: the 14 asset actions lose the district grant kind (design section 3.12
-- step 4). The nine non-asset actions keep it. The catalog lists platform only for each asset
-- action, so the grant trigger refuses a district asset grant.

UPDATE cc.application_actions a SET scope_kinds=ARRAY['platform']::text[]
  WHERE EXISTS(SELECT 1 FROM cc.asset_actions aa WHERE aa.action=a.action);

-- The 070 body without the district branch. A stored district asset grant answers NULL.
CREATE OR REPLACE FUNCTION cc.asset_coverage(p_actor uuid,p_version integer,p_action text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE actor cc.application_principals;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM cc.asset_actions a WHERE a.action=p_action) THEN
    RAISE EXCEPTION 'The action is not an asset action.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO actor FROM cc.application_principals p WHERE p.id=p_actor;
  -- An unknown or disabled principal holds no coverage, and no version refusal names it (V2).
  IF actor.id IS NULL OR NOT actor.enabled THEN RETURN NULL; END IF;
  IF actor.permission_version IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'The permission version changed.' USING ERRCODE='42501',DETAIL='permission-version';
  END IF;
  -- An Asset Super Admin assignment covers every asset action (B20).
  IF EXISTS(SELECT 1 FROM cc.access_assignments a
    JOIN cc.access_roles r ON r.role_id=a.role_id AND r.builtin='asset-super-admin'
    WHERE a.principal_id=p_actor AND a.deleted_at IS NULL) THEN RETURN 'all'; END IF;
  IF EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
    g.action=p_action AND g.scope='{"kind":"platform"}'::jsonb) THEN RETURN 'all'; END IF;
  -- User Schema Manage covers the schema definitions without a path (B5).
  IF p_action='users:schema-manage' AND EXISTS(SELECT 1 FROM cc.access_assignments a
    JOIN cc.access_role_actions ra ON ra.role_id=a.role_id
    WHERE a.principal_id=p_actor AND ra.action=p_action AND a.deleted_at IS NULL) THEN RETURN 'scoped'; END IF;
  IF EXISTS(SELECT 1 FROM cc.access_scope_paths s WHERE s.principal_id=p_actor AND s.action=p_action) THEN
    RETURN 'scoped';
  END IF;
  RETURN NULL;
END;
$$;

-- The 039 body without the first-connection exception. Coverage decides alone.
CREATE OR REPLACE FUNCTION cc.read_google_drive_access(p_actor uuid,p_version integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; settings cc.google_drive_settings; drive jsonb;
  coverage text;
BEGIN
  SELECT * INTO connection FROM cc.google_connection WHERE singleton;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'Device read authority is required.' USING ERRCODE='42501';
  END IF;
  -- A device reader reads the facts at coverage of devices:read. Before the first connection,
  -- coverage all or scoped answers `setup` (S1 design 3.1).
  coverage:=cc.asset_coverage(p_actor,p_version,'devices:read');
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Device read authority is required.' USING ERRCODE='42501';
  END IF;
  IF connection.customer_id IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO settings FROM cc.google_drive_settings WHERE singleton;
  SELECT jsonb_build_object('failure',r.failure,'checkedAt',r.checked_at)
    INTO drive FROM cc.google_capability_health r
    WHERE r.customer_id=connection.customer_id AND r.generation=connection.generation AND r.capability='drive-files';
  RETURN jsonb_build_object('customerId',connection.customer_id,'generation',connection.generation,
    'settings',CASE WHEN settings.singleton IS NULL THEN NULL ELSE
      jsonb_build_object('pickerApiKey',settings.picker_api_key,'projectNumber',settings.project_number) END,
    'driveFiles',drive);
END;
$$;