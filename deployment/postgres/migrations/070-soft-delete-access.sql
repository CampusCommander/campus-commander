-- Audit card 6: soft delete of access roles, OrgUnit collections, and access assignments
-- (audit design sections 4.2, 4.5, and 11 card 6).
--
-- Each record table keeps its row after removal and stamps deleted_at and deleted_by. The
-- unique keys hold live rows only, and every listed read adds the deleted_at IS NULL predicate.
-- The three cascades of 039 become NO ACTION, so a hard parent delete fails.

-- Section 4.2. The deletion stamp of each record table.
ALTER TABLE cc.access_roles
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by uuid REFERENCES cc.application_principals(id),
  ADD CONSTRAINT access_roles_deleted_pair
    CHECK ((deleted_at IS NULL)=(deleted_by IS NULL));
ALTER TABLE cc.org_unit_collections
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by uuid REFERENCES cc.application_principals(id),
  ADD CONSTRAINT org_unit_collections_deleted_pair
    CHECK ((deleted_at IS NULL)=(deleted_by IS NULL));
ALTER TABLE cc.access_assignments
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by uuid REFERENCES cc.application_principals(id),
  ADD CONSTRAINT access_assignments_deleted_pair
    CHECK ((deleted_at IS NULL)=(deleted_by IS NULL));

-- Section 4.2. The unique keys hold live rows only. The built-in key stays.
DROP INDEX cc.access_roles_name_key;
CREATE UNIQUE INDEX access_roles_name_key ON cc.access_roles(lower(name))
  WHERE deleted_at IS NULL;
DROP INDEX cc.org_unit_collections_name;
CREATE UNIQUE INDEX org_unit_collections_name
  ON cc.org_unit_collections(customer_id,lower(name))
  WHERE deleted_at IS NULL;
ALTER TABLE cc.access_assignments
  DROP CONSTRAINT access_assignments_principal_id_role_id_collection_id_key;
CREATE UNIQUE INDEX access_assignments_live_key
  ON cc.access_assignments(principal_id,role_id,collection_id)
  NULLS NOT DISTINCT
  WHERE deleted_at IS NULL;

-- Section 4.5. The three record-child cascades become NO ACTION.
ALTER TABLE cc.access_role_actions
  DROP CONSTRAINT access_role_actions_role_id_fkey,
  ADD CONSTRAINT access_role_actions_role_id_fkey FOREIGN KEY (role_id)
    REFERENCES cc.access_roles(role_id) ON DELETE NO ACTION;
ALTER TABLE cc.org_unit_collection_entries
  DROP CONSTRAINT org_unit_collection_entries_collection_id_fkey,
  ADD CONSTRAINT org_unit_collection_entries_collection_id_fkey FOREIGN KEY (collection_id)
    REFERENCES cc.org_unit_collections(collection_id) ON DELETE NO ACTION;
ALTER TABLE cc.access_scope_paths
  DROP CONSTRAINT access_scope_paths_assignment_id_fkey,
  ADD CONSTRAINT access_scope_paths_assignment_id_fkey FOREIGN KEY (assignment_id)
    REFERENCES cc.access_assignments(assignment_id) ON DELETE NO ACTION;

-- Section 4.2. The trigger and coverage reads add the predicate.
CREATE OR REPLACE FUNCTION cc.validate_access_role_action() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,cc AS $$
BEGIN
  -- A built-in role holds no row, because its coverage is fixed (B20).
  IF NOT EXISTS(SELECT 1 FROM cc.access_roles r WHERE r.role_id=NEW.role_id AND r.builtin IS NULL
    AND r.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'A built-in role holds no action.' USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.asset_actions a WHERE a.action=NEW.action) THEN
    RAISE EXCEPTION 'The action is not an asset action.' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION cc.validate_access_assignment() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,cc AS $$
DECLARE builtin text;
BEGIN
  SELECT r.builtin INTO builtin FROM cc.access_roles r
    WHERE r.role_id=NEW.role_id AND r.deleted_at IS NULL;
  IF builtin='platform-admin' THEN
    RAISE EXCEPTION 'No assignment names the Platform Admin role.' USING ERRCODE='22023';
  END IF;
  IF builtin='asset-super-admin' THEN
    IF NEW.collection_id IS NOT NULL THEN
      RAISE EXCEPTION 'The Asset Super Admin role needs no collection.' USING ERRCODE='22023';
    END IF;
  ELSIF NEW.collection_id IS NULL THEN
    RAISE EXCEPTION 'An ordinary role needs a collection.' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$$;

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
  -- A district grant of the connection customer covers every OrgUnit until S2 (EC2).
  IF EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
    g.action=p_action AND g.scope->>'kind'='district' AND
    g.scope->>'customerId'=(SELECT c.customer_id FROM cc.google_connection c WHERE c.singleton)) THEN
    RETURN 'all';
  END IF;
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

CREATE OR REPLACE FUNCTION cc.asset_covers_domain(p_actor uuid,p_version integer,p_action text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE coverage text; root_unit text;
BEGIN
  coverage:=cc.asset_coverage(p_actor,p_version,p_action);
  IF coverage IS NULL THEN RETURN false; END IF;
  IF coverage='all' THEN RETURN true; END IF;
  -- The root unit is the unit of the connection customer without a parent. Without a hierarchy
  -- there is no root, and the answer is false (default 16).
  SELECT u.org_unit_id INTO root_unit FROM cc.google_connection c
    JOIN cc.org_unit_hierarchy h ON h.customer_id=c.customer_id
    JOIN cc.org_units u ON u.customer_id=c.customer_id AND u.parent_org_unit_id IS NULL
    WHERE c.singleton;
  IF NOT FOUND THEN RETURN false; END IF;
  RETURN EXISTS(SELECT 1 FROM cc.access_assignments a
    JOIN cc.access_role_actions ra ON ra.role_id=a.role_id
    JOIN cc.asset_actions aa ON aa.action=ra.action
    JOIN cc.org_unit_collection_entries e ON e.collection_id=a.collection_id
    WHERE a.principal_id=p_actor AND a.collection_id IS NOT NULL AND
      (ra.action=p_action OR p_action=ANY(aa.includes)) AND
      e.org_unit_id=root_unit AND e.include_descendants AND a.deleted_at IS NULL);
END;
$$;

CREATE OR REPLACE FUNCTION cc.recompute_access_scope(p_principals uuid[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE target_principal uuid; assignment_record record; held text[];
BEGIN
  -- Rule G: the global access lock comes first. The lock is re-entrant, so a save or a publish
  -- that calls this function keeps its own lock (016-device-inventory.sql:303-306).
  PERFORM pg_advisory_xact_lock(7240173008);
  FOREACH target_principal IN ARRAY COALESCE(p_principals,'{}'::uuid[]) LOOP
    CONTINUE WHEN target_principal IS NULL;
    DELETE FROM cc.access_scope_paths s WHERE s.principal_id=target_principal;
    FOR assignment_record IN
      SELECT a.assignment_id,a.role_id,a.collection_id,c.customer_id
      FROM cc.access_assignments a
      JOIN cc.access_roles r ON r.role_id=a.role_id AND r.builtin IS NULL
      JOIN cc.org_unit_collections c ON c.collection_id=a.collection_id
      WHERE a.principal_id=target_principal AND a.deleted_at IS NULL
    LOOP
      -- The held actions: the role actions and their includes, without every whole-domain action.
      SELECT array_agg(DISTINCT granted.action) INTO held FROM (
        SELECT ra.action FROM cc.access_role_actions ra WHERE ra.role_id=assignment_record.role_id
        UNION
        SELECT included.action FROM cc.access_role_actions ra
          JOIN cc.asset_actions aa ON aa.action=ra.action
          CROSS JOIN LATERAL unnest(aa.includes) AS included(action)
        WHERE ra.role_id=assignment_record.role_id
      ) granted
      WHERE NOT EXISTS(SELECT 1 FROM cc.asset_actions whole WHERE whole.action=granted.action AND whole.whole_domain);
      IF held IS NULL THEN CONTINUE; END IF;
      INSERT INTO cc.access_scope_paths(principal_id,action,org_unit_path,assignment_id)
      WITH RECURSIVE tree AS (
        SELECT granted.action,u.org_unit_id,u.org_unit_path,e.include_descendants
        FROM cc.org_unit_collection_entries e
        JOIN cc.org_units u ON u.customer_id=assignment_record.customer_id AND u.org_unit_id=e.org_unit_id
        CROSS JOIN unnest(held) AS granted(action)
        WHERE e.collection_id=assignment_record.collection_id
        UNION
        SELECT t.action,child.org_unit_id,child.org_unit_path,t.include_descendants
        FROM tree t
        JOIN cc.org_units child ON child.customer_id=assignment_record.customer_id AND
          child.parent_org_unit_id=t.org_unit_id
        WHERE t.include_descendants
      )
      SELECT target_principal,tree.action,tree.org_unit_path,assignment_record.assignment_id FROM tree
      ON CONFLICT DO NOTHING;
    END LOOP;
  END LOOP;
  -- Every named principal takes one revision step, and no permission version changes (R5).
  UPDATE cc.application_principals p SET scope_revision=p.scope_revision+1 WHERE p.id=ANY(p_principals);
END;
$$;

-- Section 4.2. The publish reads of 049 add the predicate.
CREATE OR REPLACE FUNCTION cc.publish_org_units(p_customer text,p_generation integer,p_units jsonb,p_requester uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; total integer; reachable integer;
  changed boolean; next_revision integer; now_at timestamptz;
BEGIN
  IF p_requester IS NULL THEN
    RAISE EXCEPTION 'The requester is required.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock first, then the principal row, then the connection row
  -- (016-device-inventory.sql:202-225).
  PERFORM pg_advisory_xact_lock(7240173008);
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_requester FOR KEY SHARE;
  -- An old or disconnected connection refuses before any write (7.4 step 1).
  connection:=cc.google_current_generation(p_customer,p_generation);
  -- One complete tree in the shape of libs/application-contracts/src/lib/device-org-unit-tree.ts:9-15.
  IF p_units IS NULL OR jsonb_typeof(p_units)<>'array' THEN
    RAISE EXCEPTION 'The OrgUnit tree is invalid.' USING ERRCODE='22023';
  END IF;
  total:=jsonb_array_length(p_units);
  IF total<1 OR total>10000 THEN
    RAISE EXCEPTION 'The OrgUnit tree is invalid.' USING ERRCODE='22023';
  END IF;
  IF EXISTS(
    SELECT 1 FROM jsonb_array_elements(p_units) e
    WHERE CASE WHEN jsonb_typeof(e.value)<>'object' THEN true ELSE
      (e.value-ARRAY['orgUnitId','name','orgUnitPath','parentOrgUnitId'])<>'{}'::jsonb OR
      -- A missing property must reach 22023, so every test below answers true when the key is absent.
      jsonb_typeof(e.value->'orgUnitId') IS DISTINCT FROM 'string' OR
        COALESCE(e.value->>'orgUnitId' !~ '^[A-Za-z0-9:_-]{1,128}$',true) OR
      jsonb_typeof(e.value->'name') IS DISTINCT FROM 'string' OR
        COALESCE(char_length(e.value->>'name') NOT BETWEEN 1 AND 256,true) OR
      jsonb_typeof(e.value->'orgUnitPath') IS DISTINCT FROM 'string' OR
        COALESCE(left(e.value->>'orgUnitPath',1)<>'/',true) OR
        COALESCE(char_length(e.value->>'orgUnitPath')>4096,true) OR
      (jsonb_typeof(e.value->'parentOrgUnitId') IS DISTINCT FROM 'string' AND
        jsonb_typeof(e.value->'parentOrgUnitId') IS DISTINCT FROM 'null') OR
      (jsonb_typeof(e.value->'parentOrgUnitId')='string' AND
        COALESCE(e.value->>'parentOrgUnitId' !~ '^[A-Za-z0-9:_-]{1,128}$',true))
    END
  ) THEN
    RAISE EXCEPTION 'The OrgUnit tree is invalid.' USING ERRCODE='22023';
  END IF;
  -- One entry has no parent, every ID and path is unique, and every parent is present.
  IF (SELECT count(DISTINCT e.value->>'orgUnitId') FROM jsonb_array_elements(p_units) e)<>total OR
    (SELECT count(DISTINCT e.value->>'orgUnitPath') FROM jsonb_array_elements(p_units) e)<>total OR
    (SELECT count(*) FROM jsonb_array_elements(p_units) e
      WHERE jsonb_typeof(e.value->'parentOrgUnitId')='null')<>1 THEN
    RAISE EXCEPTION 'The OrgUnit tree is invalid.' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_units) e
    WHERE jsonb_typeof(e.value->'parentOrgUnitId')='string' AND (e.value->>'parentOrgUnitId') NOT IN (
      SELECT x.value->>'orgUnitId' FROM jsonb_array_elements(p_units) x)) THEN
    RAISE EXCEPTION 'The OrgUnit tree is invalid.' USING ERRCODE='22023';
  END IF;
  -- The root reaches every entry, so a cycle is refused.
  WITH RECURSIVE tree AS (
    SELECT e.value->>'orgUnitId' AS id FROM jsonb_array_elements(p_units) e
      WHERE jsonb_typeof(e.value->'parentOrgUnitId')='null'
    UNION
    SELECT child.value->>'orgUnitId' FROM jsonb_array_elements(p_units) child
      JOIN tree t ON child.value->>'parentOrgUnitId'=t.id
  )
  SELECT count(*) INTO reachable FROM tree;
  IF reachable<>total THEN
    RAISE EXCEPTION 'The OrgUnit tree is invalid.' USING ERRCODE='22023';
  END IF;

  -- A changed ID set, a changed path, or a changed parent increments the hierarchy revision. A name
  -- change alone changes nothing.
  SELECT EXISTS(SELECT 1 FROM jsonb_array_elements(p_units) e
    LEFT JOIN cc.org_units u ON u.customer_id=p_customer AND u.org_unit_id=e.value->>'orgUnitId'
    WHERE u.org_unit_id IS NULL OR u.org_unit_path IS DISTINCT FROM (e.value->>'orgUnitPath') OR
      u.parent_org_unit_id IS DISTINCT FROM (e.value->>'parentOrgUnitId')) OR
    EXISTS(SELECT 1 FROM cc.org_units u WHERE u.customer_id=p_customer AND NOT EXISTS(
      SELECT 1 FROM jsonb_array_elements(p_units) e WHERE e.value->>'orgUnitId'=u.org_unit_id))
  INTO changed;
  -- The path rule defers to the commit of this call, so a swap of two paths succeeds.
  SET CONSTRAINTS cc.org_units_path_key DEFERRED;
  now_at:=clock_timestamp();
  INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name,observed_at)
  SELECT p_customer,e.value->>'orgUnitId',e.value->>'orgUnitPath',e.value->>'parentOrgUnitId',
    e.value->>'name',now_at
  FROM jsonb_array_elements(p_units) e
  ON CONFLICT (customer_id,org_unit_id) DO UPDATE SET
    org_unit_path=EXCLUDED.org_unit_path,parent_org_unit_id=EXCLUDED.parent_org_unit_id,
    name=EXCLUDED.name,observed_at=EXCLUDED.observed_at;
  DELETE FROM cc.org_units u WHERE u.customer_id=p_customer AND NOT EXISTS(
    SELECT 1 FROM jsonb_array_elements(p_units) e WHERE e.value->>'orgUnitId'=u.org_unit_id);
  -- A missing entry keeps its last path. An entry whose unit exists takes the current path.
  UPDATE cc.org_unit_collection_entries e SET last_known_path=u.org_unit_path
  FROM cc.org_unit_collections c,cc.org_units u
  WHERE c.collection_id=e.collection_id AND c.customer_id=p_customer AND c.deleted_at IS NULL AND
    u.customer_id=c.customer_id AND u.org_unit_id=e.org_unit_id;
  INSERT INTO cc.org_unit_hierarchy(customer_id,revision,unit_count)
    VALUES(p_customer,0,total) ON CONFLICT (customer_id) DO NOTHING;
  SELECT h.revision INTO next_revision FROM cc.org_unit_hierarchy h WHERE h.customer_id=p_customer FOR UPDATE;
  IF changed THEN next_revision:=next_revision+1; END IF;
  UPDATE cc.org_unit_hierarchy SET revision=next_revision,refreshed_at=now_at,unit_count=total,
    failure=NULL,failed_at=NULL WHERE customer_id=p_customer;
  IF changed THEN
    PERFORM cc.recompute_access_scope(ARRAY(SELECT DISTINCT a.principal_id FROM cc.access_assignments a
      JOIN cc.access_roles r ON r.role_id=a.role_id WHERE r.builtin IS NULL AND a.deleted_at IS NULL));
  END IF;
  RETURN cc.org_unit_hierarchy_answer(p_customer);
END;
$$;

-- Section 4.2. The eight save reads add the predicate, and the three deletes stamp their rows.
CREATE OR REPLACE FUNCTION cc.create_access_role(p_actor uuid,p_version integer,p_name text,
  p_permissions text[],p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE v_role uuid:=gen_random_uuid(); v_receipt uuid;
BEGIN
  -- Guard A1: the actor holds current platform-users:manage, under the global access lock.
  PERFORM cc.invitation_actor(p_actor,p_version,'platform-users:manage');
  IF p_correlation IS NULL THEN
    RAISE EXCEPTION 'The correlation identifier is required.' USING ERRCODE='22023';
  END IF;
  -- Guard N2: a name holds 1 to 100 code points and is not only white space.
  IF p_name IS NULL OR char_length(p_name) NOT BETWEEN 1 AND 100 OR
    btrim(p_name,E' \t\n\r\f\v\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000')='' THEN
    RAISE EXCEPTION 'The name is invalid.' USING ERRCODE='22023',DETAIL='name-invalid';
  END IF;
  -- Guard P1: the permission list holds distinct asset actions only.
  IF p_permissions IS NULL OR cardinality(p_permissions)=0 OR
    (SELECT count(DISTINCT a.action) FROM unnest(p_permissions) AS a(action))
      <>cardinality(p_permissions) OR
    EXISTS(SELECT 1 FROM unnest(p_permissions) AS a(action) WHERE NOT EXISTS(
      SELECT 1 FROM cc.asset_actions x WHERE x.action=a.action)) THEN
    RAISE EXCEPTION 'The permission list is invalid.'
      USING ERRCODE='22023',DETAIL='permission-invalid';
  END IF;
  -- Guard N1: no role holds the name without letter case.
  IF EXISTS(SELECT 1 FROM cc.access_roles r WHERE lower(r.name)=lower(p_name) AND r.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'The name is taken.' USING DETAIL='name-taken';
  END IF;
  -- Guard L1: the role count includes the two built-in roles (E4).
  IF (SELECT count(*) FROM cc.access_roles r WHERE r.deleted_at IS NULL)>=200 THEN
    RAISE EXCEPTION 'The role limit is reached.' USING DETAIL='limit-reached';
  END IF;
  INSERT INTO cc.access_roles(role_id,name,revision,changed_at,changed_by)
    VALUES(v_role,p_name,1,clock_timestamp(),p_actor);
  INSERT INTO cc.access_role_actions(role_id,action)
    SELECT v_role,a.action FROM unnest(p_permissions) AS a(action);
  -- A create affects nobody (scope item 7).
  v_receipt:=cc.record_access_change(p_actor,p_correlation,'role',v_role,NULL,
    cc.access_role_answer(v_role),'{}'::uuid[],'role-changed');
  RETURN jsonb_build_object('receiptId',v_receipt,'correlationId',p_correlation,
    'role',cc.access_role_answer(v_role),'affectedPrincipals',0);
END;
$$;

CREATE OR REPLACE FUNCTION cc.save_access_role(p_actor uuid,p_version integer,p_role uuid,p_expected integer,
  p_name text,p_permissions text[],p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE v_role cc.access_roles; v_previous jsonb; v_affected uuid[]; v_receipt uuid;
BEGIN
  -- Guard A1: the global access lock, then the actor check (004:23-34).
  PERFORM cc.invitation_actor(p_actor,p_version,'platform-users:manage');
  IF p_correlation IS NULL THEN
    RAISE EXCEPTION 'The correlation identifier is required.' USING ERRCODE='22023';
  END IF;
  -- Guard G3: an unknown role answers SQL NULL before any other check.
  SELECT * INTO v_role FROM cc.access_roles r WHERE r.role_id=p_role AND r.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Guard B20: the definition of a built-in role stays fixed (Q8).
  IF v_role.builtin IS NOT NULL THEN
    RAISE EXCEPTION 'A built-in role is fixed.' USING DETAIL='builtin-fixed';
  END IF;
  -- Guard V1: the saved revision is the stored revision (E2).
  IF p_expected IS DISTINCT FROM v_role.revision THEN
    RAISE EXCEPTION 'The definition changed.' USING DETAIL='revision-changed';
  END IF;
  -- Guard N2: the name rule of a create.
  IF p_name IS NULL OR char_length(p_name) NOT BETWEEN 1 AND 100 OR
    btrim(p_name,E' \t\n\r\f\v\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000')='' THEN
    RAISE EXCEPTION 'The name is invalid.' USING ERRCODE='22023',DETAIL='name-invalid';
  END IF;
  -- Guard P1: the permission rule of a create.
  IF p_permissions IS NULL OR cardinality(p_permissions)=0 OR
    (SELECT count(DISTINCT a.action) FROM unnest(p_permissions) AS a(action))
      <>cardinality(p_permissions) OR
    EXISTS(SELECT 1 FROM unnest(p_permissions) AS a(action) WHERE NOT EXISTS(
      SELECT 1 FROM cc.asset_actions x WHERE x.action=a.action)) THEN
    RAISE EXCEPTION 'The permission list is invalid.'
      USING ERRCODE='22023',DETAIL='permission-invalid';
  END IF;
  -- Guard N1: the name rule excludes the saved role itself.
  IF EXISTS(SELECT 1 FROM cc.access_roles r
    WHERE lower(r.name)=lower(p_name) AND r.role_id<>p_role AND r.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'The name is taken.' USING DETAIL='name-taken';
  END IF;
  v_previous:=cc.access_role_answer(p_role);
  UPDATE cc.access_roles SET name=p_name,revision=v_role.revision+1,changed_at=clock_timestamp(),
    changed_by=p_actor WHERE role_id=p_role;
  DELETE FROM cc.access_role_actions ra WHERE ra.role_id=p_role;
  INSERT INTO cc.access_role_actions(role_id,action)
    SELECT p_role,a.action FROM unnest(p_permissions) AS a(action);
  -- Guard K1 and B17: each holder takes one recompute and one permission version step.
  SELECT COALESCE(array_agg(DISTINCT a.principal_id ORDER BY a.principal_id),'{}'::uuid[])
    INTO v_affected FROM cc.access_assignments a WHERE a.role_id=p_role AND a.deleted_at IS NULL;
  IF cardinality(v_affected)>0 THEN
    PERFORM cc.recompute_access_scope(v_affected);
    UPDATE cc.application_principals p SET permission_version=p.permission_version+1
      WHERE p.id=ANY(v_affected);
  END IF;
  v_receipt:=cc.record_access_change(p_actor,p_correlation,'role',p_role,v_previous,
    cc.access_role_answer(p_role),v_affected,'role-changed');
  RETURN jsonb_build_object('receiptId',v_receipt,'correlationId',p_correlation,
    'role',cc.access_role_answer(p_role),'affectedPrincipals',cardinality(v_affected));
END;
$$;

CREATE OR REPLACE FUNCTION cc.delete_access_role(p_actor uuid,p_version integer,p_role uuid,
  p_expected integer,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE v_role cc.access_roles; v_previous jsonb; v_count integer; v_receipt uuid;
BEGIN
  PERFORM cc.invitation_actor(p_actor,p_version,'platform-users:manage');
  IF p_correlation IS NULL THEN
    RAISE EXCEPTION 'The correlation identifier is required.' USING ERRCODE='22023';
  END IF;
  -- Guard G3: an unknown role answers SQL NULL.
  SELECT * INTO v_role FROM cc.access_roles r WHERE r.role_id=p_role AND r.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Guard B20: a built-in role is never deleted (Q8).
  IF v_role.builtin IS NOT NULL THEN
    RAISE EXCEPTION 'A built-in role is fixed.' USING DETAIL='builtin-fixed';
  END IF;
  -- Guard V1: the stored revision (E2).
  IF p_expected IS DISTINCT FROM v_role.revision THEN
    RAISE EXCEPTION 'The definition changed.' USING DETAIL='revision-changed';
  END IF;
  -- Guard B19: an assigned role is never deleted, and the count reaches the hint.
  SELECT count(*) INTO v_count FROM cc.access_assignments a WHERE a.role_id=p_role AND a.deleted_at IS NULL;
  IF v_count>0 THEN
    RAISE EXCEPTION 'The role is in use.' USING DETAIL='in-use',HINT=v_count::text;
  END IF;
  v_previous:=cc.access_role_answer(p_role);
  UPDATE cc.access_roles SET deleted_at=clock_timestamp(),deleted_by=p_actor WHERE role_id=p_role;
  v_receipt:=cc.record_access_change(p_actor,p_correlation,'role',p_role,v_previous,NULL,
    '{}'::uuid[],'role-changed');
  RETURN jsonb_build_object('receiptId',v_receipt,'correlationId',p_correlation,
    'affectedPrincipals',0);
END;
$$;

CREATE OR REPLACE FUNCTION cc.create_org_unit_collection(p_actor uuid,p_version integer,p_name text,
  p_entries jsonb,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE v_collection uuid:=gen_random_uuid(); v_customer text; v_receipt uuid;
BEGIN
  PERFORM cc.invitation_actor(p_actor,p_version,'platform-users:manage');
  IF p_correlation IS NULL THEN
    RAISE EXCEPTION 'The correlation identifier is required.' USING ERRCODE='22023';
  END IF;
  -- Guard N2: the name rule.
  IF p_name IS NULL OR char_length(p_name) NOT BETWEEN 1 AND 100 OR
    btrim(p_name,E' \t\n\r\f\v\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000')='' THEN
    RAISE EXCEPTION 'The name is invalid.' USING ERRCODE='22023',DETAIL='name-invalid';
  END IF;
  -- Guard C1: the entry list shape, its distinct IDs, and its one entry at least.
  PERFORM cc.check_collection_entries(p_entries);
  SELECT c.customer_id INTO v_customer FROM cc.google_connection c WHERE c.singleton;
  -- Guard C1 and default 10: each entry names a current unit of the customer.
  PERFORM cc.check_collection_units(p_entries,v_customer,NULL);
  -- Guard N1: no collection of the customer holds the name without letter case.
  IF EXISTS(SELECT 1 FROM cc.org_unit_collections c
    WHERE c.customer_id=v_customer AND lower(c.name)=lower(p_name) AND c.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'The name is taken.' USING DETAIL='name-taken';
  END IF;
  -- Guard L1: 500 collections of the customer and 500 entries (E4).
  IF (SELECT count(*) FROM cc.org_unit_collections c WHERE c.customer_id=v_customer AND c.deleted_at IS NULL)>=500 OR
    jsonb_array_length(p_entries)>500 THEN
    RAISE EXCEPTION 'The collection limit is reached.' USING DETAIL='limit-reached';
  END IF;
  INSERT INTO cc.org_unit_collections(collection_id,customer_id,name,revision,changed_at,changed_by)
    VALUES(v_collection,v_customer,p_name,1,clock_timestamp(),p_actor);
  INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,
    last_known_path)
    SELECT v_collection,e.value->>'orgUnitId',(e.value->>'includeDescendants')::boolean,
      u.org_unit_path
    FROM jsonb_array_elements(p_entries) e
    JOIN cc.org_units u ON u.customer_id=v_customer AND u.org_unit_id=e.value->>'orgUnitId';
  -- A create affects nobody (scope item 7).
  v_receipt:=cc.record_access_change(p_actor,p_correlation,'collection',v_collection,NULL,
    cc.access_collection_answer(v_collection),'{}'::uuid[],'collection-changed');
  RETURN jsonb_build_object('receiptId',v_receipt,'correlationId',p_correlation,
    'collection',cc.access_collection_answer(v_collection),'affectedPrincipals',0);
END;
$$;

CREATE OR REPLACE FUNCTION cc.save_org_unit_collection(p_actor uuid,p_version integer,p_collection uuid,
  p_expected integer,p_name text,p_entries jsonb,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE v_collection cc.org_unit_collections; v_previous jsonb; v_affected uuid[]; v_receipt uuid;
BEGIN
  PERFORM cc.invitation_actor(p_actor,p_version,'platform-users:manage');
  IF p_correlation IS NULL THEN
    RAISE EXCEPTION 'The correlation identifier is required.' USING ERRCODE='22023';
  END IF;
  -- Guard G3: an unknown collection answers SQL NULL.
  SELECT * INTO v_collection FROM cc.org_unit_collections c WHERE c.collection_id=p_collection
    AND c.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Guard V1: the stored revision (E2).
  IF p_expected IS DISTINCT FROM v_collection.revision THEN
    RAISE EXCEPTION 'The definition changed.' USING DETAIL='revision-changed';
  END IF;
  -- Guard N2: the name rule.
  IF p_name IS NULL OR char_length(p_name) NOT BETWEEN 1 AND 100 OR
    btrim(p_name,E' \t\n\r\f\v\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000')='' THEN
    RAISE EXCEPTION 'The name is invalid.' USING ERRCODE='22023',DETAIL='name-invalid';
  END IF;
  -- Guard C1: the entry list shape, its distinct IDs, and its one entry at least.
  PERFORM cc.check_collection_entries(p_entries);
  -- Guard C1 and default 10: a kept entry may name a missing unit, and a new one may not.
  PERFORM cc.check_collection_units(p_entries,v_collection.customer_id,p_collection);
  -- Guard N1: the name rule excludes the saved collection itself.
  IF EXISTS(SELECT 1 FROM cc.org_unit_collections c
    WHERE c.customer_id=v_collection.customer_id AND lower(c.name)=lower(p_name) AND
      c.collection_id<>p_collection AND c.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'The name is taken.' USING DETAIL='name-taken';
  END IF;
  -- Guard L1: 500 entries (E4).
  IF jsonb_array_length(p_entries)>500 THEN
    RAISE EXCEPTION 'The collection limit is reached.' USING DETAIL='limit-reached';
  END IF;
  v_previous:=cc.access_collection_answer(p_collection);
  -- Guard C2 and default 10: a kept entry takes the current path of its unit, and a kept missing
  -- entry keeps its last known path.
  INSERT INTO cc.org_unit_collection_entries(collection_id,org_unit_id,include_descendants,
    last_known_path)
    SELECT p_collection,e.value->>'orgUnitId',(e.value->>'includeDescendants')::boolean,
      COALESCE(u.org_unit_path,(SELECT saved_entry.last_known_path
        FROM cc.org_unit_collection_entries saved_entry
        WHERE saved_entry.collection_id=p_collection AND
          saved_entry.org_unit_id=e.value->>'orgUnitId'))
    FROM jsonb_array_elements(p_entries) e
    LEFT JOIN cc.org_units u ON u.customer_id=v_collection.customer_id AND
      u.org_unit_id=e.value->>'orgUnitId'
    ON CONFLICT (collection_id,org_unit_id) DO UPDATE SET
      include_descendants=EXCLUDED.include_descendants,last_known_path=EXCLUDED.last_known_path;
  DELETE FROM cc.org_unit_collection_entries old
    WHERE old.collection_id=p_collection AND NOT EXISTS(
      SELECT 1 FROM jsonb_array_elements(p_entries) e
      WHERE e.value->>'orgUnitId'=old.org_unit_id);
  UPDATE cc.org_unit_collections SET name=p_name,revision=v_collection.revision+1,
    changed_at=clock_timestamp(),changed_by=p_actor WHERE collection_id=p_collection;
  -- Guard K2 and B17: each holder takes one recompute and one permission version step.
  SELECT COALESCE(array_agg(DISTINCT a.principal_id ORDER BY a.principal_id),'{}'::uuid[])
    INTO v_affected FROM cc.access_assignments a WHERE a.collection_id=p_collection AND a.deleted_at IS NULL;
  IF cardinality(v_affected)>0 THEN
    PERFORM cc.recompute_access_scope(v_affected);
    UPDATE cc.application_principals p SET permission_version=p.permission_version+1
      WHERE p.id=ANY(v_affected);
  END IF;
  v_receipt:=cc.record_access_change(p_actor,p_correlation,'collection',p_collection,v_previous,
    cc.access_collection_answer(p_collection),v_affected,'collection-changed');
  RETURN jsonb_build_object('receiptId',v_receipt,'correlationId',p_correlation,
    'collection',cc.access_collection_answer(p_collection),
    'affectedPrincipals',cardinality(v_affected));
END;
$$;

CREATE OR REPLACE FUNCTION cc.delete_org_unit_collection(p_actor uuid,p_version integer,p_collection uuid,
  p_expected integer,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE v_collection cc.org_unit_collections; v_previous jsonb; v_count integer; v_receipt uuid;
BEGIN
  PERFORM cc.invitation_actor(p_actor,p_version,'platform-users:manage');
  IF p_correlation IS NULL THEN
    RAISE EXCEPTION 'The correlation identifier is required.' USING ERRCODE='22023';
  END IF;
  -- Guard G3: an unknown collection answers SQL NULL.
  SELECT * INTO v_collection FROM cc.org_unit_collections c WHERE c.collection_id=p_collection
    AND c.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Guard V1: the stored revision (E2).
  IF p_expected IS DISTINCT FROM v_collection.revision THEN
    RAISE EXCEPTION 'The definition changed.' USING DETAIL='revision-changed';
  END IF;
  -- Guard B19: an assigned collection is never deleted, and the count reaches the hint.
  SELECT count(*) INTO v_count FROM cc.access_assignments a WHERE a.collection_id=p_collection AND a.deleted_at IS NULL;
  IF v_count>0 THEN
    RAISE EXCEPTION 'The collection is in use.' USING DETAIL='in-use',HINT=v_count::text;
  END IF;
  v_previous:=cc.access_collection_answer(p_collection);
  UPDATE cc.org_unit_collections SET deleted_at=clock_timestamp(),deleted_by=p_actor
    WHERE collection_id=p_collection;
  v_receipt:=cc.record_access_change(p_actor,p_correlation,'collection',p_collection,v_previous,
    NULL,'{}'::uuid[],'collection-changed');
  RETURN jsonb_build_object('receiptId',v_receipt,'correlationId',p_correlation,
    'affectedPrincipals',0);
END;
$$;

CREATE OR REPLACE FUNCTION cc.create_access_assignment(p_actor uuid,p_version integer,p_principal uuid,
  p_role uuid,p_collection uuid,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE v_assignment uuid:=gen_random_uuid(); v_principal cc.application_principals;
  v_role cc.access_roles; v_collection cc.org_unit_collections; v_affected uuid[]; v_receipt uuid;
BEGIN
  PERFORM cc.invitation_actor(p_actor,p_version,'platform-users:manage');
  IF p_correlation IS NULL THEN
    RAISE EXCEPTION 'The correlation identifier is required.' USING ERRCODE='22023';
  END IF;
  -- Guard G3: an unknown principal, role, or collection answers SQL NULL before any other check.
  SELECT * INTO v_principal FROM cc.application_principals p WHERE p.id=p_principal FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_role FROM cc.access_roles r WHERE r.role_id=p_role AND r.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_collection IS NOT NULL THEN
    SELECT * INTO v_collection FROM cc.org_unit_collections c
      WHERE c.collection_id=p_collection AND c.deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  -- Guard B20: no assignment names the Platform Admin role (Q8).
  IF v_role.builtin='platform-admin' THEN
    RAISE EXCEPTION 'A built-in role is fixed.' USING DETAIL='builtin-fixed';
  END IF;
  -- Guard G1 and default 13: Asset Super Admin needs no collection, and an ordinary role needs one.
  IF v_role.builtin='asset-super-admin' AND p_collection IS NOT NULL THEN
    RAISE EXCEPTION 'The collection is invalid.'
      USING ERRCODE='22023',DETAIL='collection-required';
  END IF;
  IF v_role.builtin IS NULL AND p_collection IS NULL THEN
    RAISE EXCEPTION 'The collection is required.'
      USING ERRCODE='22023',DETAIL='collection-required';
  END IF;
  -- Guard G2: the same principal, role, and collection form one assignment (E3).
  IF EXISTS(SELECT 1 FROM cc.access_assignments a WHERE a.principal_id=p_principal AND
    a.role_id=p_role AND a.collection_id IS NOT DISTINCT FROM p_collection AND a.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'The assignment exists.' USING DETAIL='assignment-exists';
  END IF;
  -- Guard L1: 50 assignments of one platform user (E4).
  IF (SELECT count(*) FROM cc.access_assignments a WHERE a.principal_id=p_principal AND a.deleted_at IS NULL)>=50 THEN
    RAISE EXCEPTION 'The assignment limit is reached.' USING DETAIL='limit-reached';
  END IF;
  INSERT INTO cc.access_assignments(assignment_id,principal_id,role_id,collection_id)
    VALUES(v_assignment,p_principal,p_role,p_collection);
  -- Guard K2 and B17: the principal takes one recompute and one permission version step.
  v_affected:=ARRAY[p_principal];
  PERFORM cc.recompute_access_scope(v_affected);
  UPDATE cc.application_principals p SET permission_version=p.permission_version+1
    WHERE p.id=p_principal;
  v_receipt:=cc.record_access_change(p_actor,p_correlation,'assignment',v_assignment,NULL,
    cc.access_assignment_answer(v_assignment),v_affected,'assignment-changed');
  RETURN jsonb_build_object('receiptId',v_receipt,'correlationId',p_correlation,
    'assignment',cc.access_assignment_answer(v_assignment),'affectedPrincipals',1);
END;
$$;

CREATE OR REPLACE FUNCTION cc.delete_access_assignment(p_actor uuid,p_version integer,p_assignment uuid,
  p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE v_assignment cc.access_assignments; v_previous jsonb; v_affected uuid[]; v_receipt uuid;
BEGIN
  PERFORM cc.invitation_actor(p_actor,p_version,'platform-users:manage');
  IF p_correlation IS NULL THEN
    RAISE EXCEPTION 'The correlation identifier is required.' USING ERRCODE='22023';
  END IF;
  -- Guard G3: an unknown assignment answers SQL NULL.
  SELECT * INTO v_assignment FROM cc.access_assignments a WHERE a.assignment_id=p_assignment
    AND a.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_previous:=cc.access_assignment_answer(p_assignment);
  UPDATE cc.access_assignments SET deleted_at=clock_timestamp(),deleted_by=p_actor
    WHERE assignment_id=p_assignment;
  -- Guard K2 and B17: the principal takes one recompute and one permission version step.
  v_affected:=ARRAY[v_assignment.principal_id];
  PERFORM cc.recompute_access_scope(v_affected);
  UPDATE cc.application_principals p SET permission_version=p.permission_version+1
    WHERE p.id=v_assignment.principal_id;
  v_receipt:=cc.record_access_change(p_actor,p_correlation,'assignment',p_assignment,v_previous,
    NULL,v_affected,'assignment-changed');
  RETURN jsonb_build_object('receiptId',v_receipt,'correlationId',p_correlation,
    'affectedPrincipals',1);
END;
$$;

-- Every replaced function keeps its signature, its grants, and its PUBLIC revocation.
REVOKE ALL ON FUNCTION
  cc.validate_access_role_action(),
  cc.validate_access_assignment(),
  cc.asset_coverage(uuid,integer,text),
  cc.asset_covers_domain(uuid,integer,text),
  cc.recompute_access_scope(uuid[]),
  cc.publish_org_units(text,integer,jsonb,uuid),
  cc.create_access_role(uuid,integer,text,text[],uuid),
  cc.save_access_role(uuid,integer,uuid,integer,text,text[],uuid),
  cc.delete_access_role(uuid,integer,uuid,integer,uuid),
  cc.create_org_unit_collection(uuid,integer,text,jsonb,uuid),
  cc.save_org_unit_collection(uuid,integer,uuid,integer,text,jsonb,uuid),
  cc.delete_org_unit_collection(uuid,integer,uuid,integer,uuid),
  cc.create_access_assignment(uuid,integer,uuid,uuid,uuid,uuid),
  cc.delete_access_assignment(uuid,integer,uuid,uuid)
FROM PUBLIC;