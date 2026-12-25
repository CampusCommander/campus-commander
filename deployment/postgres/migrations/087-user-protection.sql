-- Users S4-B1: User Password Reset and the protected-account facts (design sections 5 and 6).
--
-- The new action follows users:bulk-actions in the catalog and carries users:read only. No other
-- action includes it.

INSERT INTO cc.application_actions(action,scope_kinds)
  VALUES('users:reset-password',ARRAY['platform']);
INSERT INTO cc.asset_actions(action,includes,whole_domain)
  VALUES('users:reset-password',ARRAY['users:read'],false);

-- The 039 body with the 087 catalog order. Only the order array changes: the new action sits
-- between users:bulk-actions and jobs:read.
CREATE OR REPLACE FUNCTION cc.access_role_answer(p_role uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object('roleId',r.role_id,'name',r.name,'builtin',r.builtin,
    'revision',r.revision,
    'permissions',COALESCE((SELECT jsonb_agg(ra.action ORDER BY array_position(
      ARRAY['devices:read','devices:write','devices:deprovision','devices:bulk-actions',
        'devices:commands','devices:wipe','devices:status','devices:export','users:read',
        'users:schema-manage','users:write','users:bulk-actions','users:reset-password',
        'jobs:read','jobs:manage']::text[],
      ra.action))
      FROM cc.access_role_actions ra WHERE ra.role_id=r.role_id),'[]'::jsonb))
  FROM cc.access_roles r WHERE r.role_id=p_role;
$$;

-- The three protected-account facts of design section 6 for one list of users. A missing row is a
-- refusal, never "not protected". The gate runs first, so a disabled person, an old permission
-- version, and a person without User Read take 42501 before any read and before any input error.
-- The customer comes from the connection of that gate, never from a caller.
--
-- No sync reads nonEditableAliases, so the cache holds no such address. A live read covers that
-- gap, and live values replace the cached email, aliases, and flags of the user. The scope test
-- always reads the cached OrgUnit path. A retired credential row keeps its subject but never
-- answers here, because the subject comes from cc.google_connection.credential_id. An inactive
-- connection keeps that credential, so the connection account stays protected.
--
-- A person whose invitation is pending signed in and waits for the confirmation of an owner. The
-- third fact holds for that person too, because the confirmation makes the account a sign-in. It
-- also holds for the person that an open invitation names in its expected subject. A person who gets
-- into that mailbox can use the link and sign in. An open invitation without an expected subject
-- protects nobody, because the database does not know its person. One that ended, by its status or
-- by its time, protects nobody, because no later step of an invitation accepts it.
--
-- The function is STABLE, writes nothing, and takes no lock. A caller that needs a fixed answer
-- takes the access lock in an earlier statement.
CREATE FUNCTION cc.user_protection(p_actor uuid,p_version integer,p_users jsonb)
RETURNS TABLE(user_id text,connection_account boolean,google_role text,campus_commander_account boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE
  connection cc.google_connection;
  customer text;
  credential uuid;
  subject text;
  coverage text;
  item jsonb;
  live jsonb;
  ids text[];
  id text;
BEGIN
  connection := cc.entity_job_reader(p_actor,p_version,'user');

  IF p_users IS NULL OR jsonb_typeof(p_users)<>'array' THEN
    RAISE EXCEPTION 'The user list is invalid.' USING ERRCODE='22023';
  END IF;
  IF jsonb_array_length(p_users)>1000 THEN
    RAISE EXCEPTION 'The user list is invalid.' USING ERRCODE='22023';
  END IF;
  ids := '{}'::text[];
  FOR item IN SELECT value FROM jsonb_array_elements(p_users) LOOP
    IF jsonb_typeof(item)<>'object' THEN
      RAISE EXCEPTION 'The user list is invalid.' USING ERRCODE='22023';
    END IF;
    IF (item-ARRAY['userId','live'])<>'{}'::jsonb OR
      jsonb_typeof(item->'userId') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'The user list is invalid.' USING ERRCODE='22023';
    END IF;
    id := item->>'userId';
    IF char_length(id) NOT BETWEEN 1 AND 128 OR id=ANY(ids) THEN
      RAISE EXCEPTION 'The user list is invalid.' USING ERRCODE='22023';
    END IF;
    ids := array_append(ids,id);
    IF (item->'live') IS NOT NULL THEN
      live := item->'live';
      IF jsonb_typeof(live)<>'object' THEN
        RAISE EXCEPTION 'The user list is invalid.' USING ERRCODE='22023';
      END IF;
      IF (live-ARRAY['primaryEmail','aliases','nonEditableAliases','isAdmin','isDelegatedAdmin',
          'hasAdminRole'])<>'{}'::jsonb OR
        jsonb_typeof(live->'primaryEmail') IS DISTINCT FROM 'string' OR
        jsonb_typeof(live->'aliases') IS DISTINCT FROM 'array' OR
        jsonb_typeof(live->'nonEditableAliases') IS DISTINCT FROM 'array' OR
        jsonb_typeof(live->'isAdmin') IS DISTINCT FROM 'boolean' OR
        jsonb_typeof(live->'isDelegatedAdmin') IS DISTINCT FROM 'boolean' OR
        jsonb_typeof(live->'hasAdminRole') IS DISTINCT FROM 'boolean' THEN
        RAISE EXCEPTION 'The user list is invalid.' USING ERRCODE='22023';
      END IF;
      IF EXISTS(SELECT 1 FROM jsonb_array_elements(live->'aliases') a
          WHERE jsonb_typeof(a)<>'string') OR
        EXISTS(SELECT 1 FROM jsonb_array_elements(live->'nonEditableAliases') a
          WHERE jsonb_typeof(a)<>'string') THEN
        RAISE EXCEPTION 'The user list is invalid.' USING ERRCODE='22023';
      END IF;
    END IF;
  END LOOP;

  customer := connection.customer_id;
  IF customer IS NULL THEN RETURN; END IF;
  credential := connection.credential_id;
  SELECT g.delegated_subject INTO subject
    FROM cc.google_credentials g WHERE g.id=credential;
  coverage := cc.asset_coverage(p_actor,p_version,'users:read');

  RETURN QUERY
  SELECT u.user_id,
    CASE WHEN e.value->'live' IS NOT NULL THEN
      COALESCE(
        lower(e.value->'live'->>'primaryEmail')=lower(subject) OR
        EXISTS(SELECT 1 FROM jsonb_array_elements_text(e.value->'live'->'aliases') a
          WHERE lower(a)=lower(subject)) OR
        EXISTS(SELECT 1 FROM jsonb_array_elements_text(e.value->'live'->'nonEditableAliases') a
          WHERE lower(a)=lower(subject)),
        false)
    ELSE
      COALESCE(
        lower(u.primary_email)=lower(subject) OR
        EXISTS(SELECT 1 FROM jsonb_array_elements_text(u.aliases) a
          WHERE lower(a)=lower(subject)),
        false)
    END,
    CASE WHEN e.value->'live' IS NOT NULL THEN
      CASE
        WHEN (e.value->'live'->>'isAdmin')::boolean THEN 'super'
        WHEN (e.value->'live'->>'isDelegatedAdmin')::boolean OR
          (e.value->'live'->>'hasAdminRole')::boolean THEN 'delegated'
        ELSE NULL
      END
    ELSE
      CASE
        WHEN u.is_admin THEN 'super'
        WHEN u.is_delegated_admin THEN 'delegated'
        ELSE NULL
      END
    END,
    EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.enabled AND p.issuer='https://accounts.google.com' AND p.subject=u.user_id) OR
    EXISTS(SELECT 1 FROM cc.application_invitations i
      WHERE i.expires_at>now() AND i.issuer='https://accounts.google.com' AND (
        (i.status='pending' AND i.candidate_subject=u.user_id) OR
        (i.status IN ('issued','redeeming') AND i.expected_subject=u.user_id)))
  FROM jsonb_array_elements(p_users) AS e(value)
  JOIN cc.users u ON u.customer_id=customer AND u.user_id=e.value->>'userId'
  WHERE coverage='all' OR
    (coverage='scoped' AND u.removed_at IS NULL AND EXISTS(
      SELECT 1 FROM cc.access_scope_paths s
      WHERE s.principal_id=p_actor AND s.action='users:read' AND s.org_unit_path=u.org_unit_path))
  ORDER BY u.user_id;
END;
$$;
REVOKE ALL ON FUNCTION cc.user_protection(uuid,integer,jsonb) FROM PUBLIC;