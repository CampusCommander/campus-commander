-- Audit card 8: soft delete of OrgUnits and user attribute categories
-- (audit design sections 4.1, 4.2, 4.3, and 11 card 8).
--
-- The two record entity tables keep their row after removal and stamp removed_at, as
-- cc.devices does. The unique keys hold live rows only, and every listed read adds the
-- removed_at IS NULL predicate. No cascade changes: no table references either table.

-- Section 4.2. The removal stamp of each entity table. No removed_by column, as cc.devices holds
-- none (eng-lead ruling A1).
ALTER TABLE cc.org_units
  ADD COLUMN removed_at timestamptz;
ALTER TABLE cc.user_attribute_categories
  ADD COLUMN removed_at timestamptz;

-- Section 4.2. The deferrable path key holds live units only. The publish keeps its
-- SET CONSTRAINTS cc.org_units_path_key DEFERRED line, so a path swap stays deferred.
ALTER TABLE cc.org_units DROP CONSTRAINT org_units_path_key;
ALTER TABLE cc.org_units ADD CONSTRAINT org_units_path_key
  EXCLUDE USING btree (customer_id WITH =, org_unit_path WITH =)
  WHERE (removed_at IS NULL) DEFERRABLE INITIALLY IMMEDIATE;

-- Section 4.2. The category name holds live rows only.
DROP INDEX cc.user_attribute_categories_name;
CREATE UNIQUE INDEX user_attribute_categories_name
  ON cc.user_attribute_categories(customer_id,schema_name)
  WHERE removed_at IS NULL;

-- Section 4.2 read. A stamped unit is absent from the check probe.
CREATE OR REPLACE FUNCTION cc.check_collection_units(p_entries jsonb,p_customer text,p_collection uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF p_customer IS NULL OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_entries) e
    WHERE NOT EXISTS(SELECT 1 FROM cc.org_units u
        WHERE u.customer_id=p_customer AND u.org_unit_id=e.value->>'orgUnitId' AND
          u.removed_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM cc.org_unit_collection_entries saved_entry
        WHERE saved_entry.collection_id=p_collection AND
          saved_entry.org_unit_id=e.value->>'orgUnitId')) THEN
    RAISE EXCEPTION 'The entry names no current OrgUnit.'
      USING ERRCODE='22023',DETAIL='entry-unknown';
  END IF;
END;
$$;
-- Section 4.2 read. A stamped root is not the domain root.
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
      AND u.removed_at IS NULL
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
-- Section 4.2 reads. A stamped unit and its subtree give no scope path.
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
        JOIN cc.org_units u ON u.customer_id=assignment_record.customer_id AND
          u.org_unit_id=e.org_unit_id AND u.removed_at IS NULL
        CROSS JOIN unnest(held) AS granted(action)
        WHERE e.collection_id=assignment_record.collection_id
        UNION
        SELECT t.action,child.org_unit_id,child.org_unit_path,t.include_descendants
        FROM tree t
        JOIN cc.org_units child ON child.customer_id=assignment_record.customer_id AND
          child.parent_org_unit_id=t.org_unit_id AND child.removed_at IS NULL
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
-- Section 4.2 reads and section 4.3 OrgUnits replace. An omitted unit keeps its row with
-- removed_at, a returning unit clears the stamp, and a swap stays deferred.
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
      AND u.removed_at IS NULL
    WHERE u.org_unit_id IS NULL OR u.org_unit_path IS DISTINCT FROM (e.value->>'orgUnitPath') OR
      u.parent_org_unit_id IS DISTINCT FROM (e.value->>'parentOrgUnitId')) OR
    EXISTS(SELECT 1 FROM cc.org_units u WHERE u.customer_id=p_customer AND u.removed_at IS NULL AND
      NOT EXISTS(
        SELECT 1 FROM jsonb_array_elements(p_units) e WHERE e.value->>'orgUnitId'=u.org_unit_id))
  INTO changed;
  -- The path rule defers to the commit of this call, so a swap of two paths succeeds.
  SET CONSTRAINTS cc.org_units_path_key DEFERRED;
  now_at:=clock_timestamp();
  INSERT INTO cc.org_units(customer_id,org_unit_id,org_unit_path,parent_org_unit_id,name,observed_at,
    removed_at)
  SELECT p_customer,e.value->>'orgUnitId',e.value->>'orgUnitPath',e.value->>'parentOrgUnitId',
    e.value->>'name',now_at,NULL
  FROM jsonb_array_elements(p_units) e
  ON CONFLICT (customer_id,org_unit_id) DO UPDATE SET
    org_unit_path=EXCLUDED.org_unit_path,parent_org_unit_id=EXCLUDED.parent_org_unit_id,
    name=EXCLUDED.name,observed_at=EXCLUDED.observed_at,removed_at=NULL;
  -- A unit that the listing omits keeps its row and takes the removal stamp.
  UPDATE cc.org_units u SET removed_at=clock_timestamp()
  WHERE u.customer_id=p_customer AND u.removed_at IS NULL AND NOT EXISTS(
    SELECT 1 FROM jsonb_array_elements(p_units) e WHERE e.value->>'orgUnitId'=u.org_unit_id);
  -- A missing entry keeps its last path. An entry whose unit exists takes the current path.
  UPDATE cc.org_unit_collection_entries e SET last_known_path=u.org_unit_path
  FROM cc.org_unit_collections c,cc.org_units u
  WHERE c.collection_id=e.collection_id AND c.customer_id=p_customer AND c.deleted_at IS NULL AND
    u.customer_id=c.customer_id AND u.org_unit_id=e.org_unit_id AND u.removed_at IS NULL;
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
-- Section 4.2 read. A new entry names a live unit only.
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
    JOIN cc.org_units u ON u.customer_id=v_customer AND u.org_unit_id=e.value->>'orgUnitId' AND
      u.removed_at IS NULL;
  -- A create affects nobody (scope item 7).
  v_receipt:=cc.record_access_change(p_actor,p_correlation,'collection',v_collection,NULL,
    cc.access_collection_answer(v_collection),'{}'::uuid[],'collection-changed');
  RETURN jsonb_build_object('receiptId',v_receipt,'correlationId',p_correlation,
    'collection',cc.access_collection_answer(v_collection),'affectedPrincipals',0);
END;
$$;
-- Section 4.2 read. The outer join keeps the saved last known path of a missing or stamped
-- entry.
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
      u.org_unit_id=e.value->>'orgUnitId' AND u.removed_at IS NULL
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
-- Section 4.2 read. The tree fingerprint covers live units only.
CREATE OR REPLACE FUNCTION cc.org_unit_tree_fingerprint(p_customer text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT encode(sha256(convert_to(COALESCE(
    (SELECT string_agg(
        octet_length(u.org_unit_id)::text||':'||u.org_unit_id||'|'||
        octet_length(u.org_unit_path)::text||':'||u.org_unit_path||'|'||
        octet_length(u.name)::text||':'||u.name||'|'||
        CASE WHEN u.parent_org_unit_id IS NULL THEN 'n'
          ELSE 's'||octet_length(u.parent_org_unit_id)::text||':'||u.parent_org_unit_id END||';',
        '' ORDER BY u.org_unit_id)
      FROM cc.org_units u WHERE u.customer_id=p_customer AND u.removed_at IS NULL),''),'UTF8')),'hex')
$$;
-- Section 4.2 reads. A stamped unit is not a kept unit of the path comparison.
CREATE OR REPLACE FUNCTION cc.apply_org_unit_sync(p_customer text,p_job uuid,p_units jsonb,p_read_at timestamptz,
  p_baseline_fingerprint text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; stored_read timestamptz; prior cc.org_unit_sync_applies;
  before_paths jsonb; path_changed boolean; hierarchy jsonb;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_units IS NULL OR p_read_at IS NULL OR
      p_baseline_fingerprint IS NULL THEN
    RAISE EXCEPTION 'The OrgUnit sync request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, as cc.publish_org_units takes it. The job fence
  -- is the first data read; a missing job of this customer and a job of another type refuse before
  -- any other read or write.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND OR job.type IS DISTINCT FROM 'orgUnitSync' THEN
    RAISE EXCEPTION 'The OrgUnit sync job does not exist.' USING ERRCODE='22023';
  END IF;
  -- The lock order of cc.publish_org_units: the principal row, then the connection row.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=job.requested_by FOR KEY SHARE;
  PERFORM cc.google_current_generation(p_customer,job.generation);
  -- Replay the accepted decision of this job read before any newer read can hide it.
  SELECT * INTO prior FROM cc.org_unit_sync_applies a
    WHERE a.job_id=p_job AND a.read_at=p_read_at AND a.customer_id=p_customer;
  IF FOUND THEN
    RETURN jsonb_build_object('applied',true,'pathChanged',prior.path_changed,
      'baselineFingerprint',prior.baseline_fingerprint,
      'hierarchy',cc.org_unit_hierarchy_answer(p_customer));
  END IF;
  -- The stored read time. An older listing writes nothing: no tree row, no event, no mark.
  SELECT h.refreshed_at INTO stored_read FROM cc.org_unit_hierarchy h WHERE h.customer_id=p_customer;
  IF stored_read IS NOT NULL AND p_read_at<stored_read THEN
    RETURN jsonb_build_object('applied',false,'pathChanged',false,
      'hierarchy',cc.org_unit_hierarchy_answer(p_customer));
  END IF;
  -- The comparison the worker made is stale when another publish changed the tree.
  IF p_baseline_fingerprint IS DISTINCT FROM cc.org_unit_tree_fingerprint(p_customer) THEN
    RETURN jsonb_build_object('applied',false,'pathChanged',false,'baselineChanged',true,
      'hierarchy',cc.org_unit_hierarchy_answer(p_customer));
  END IF;
  -- The paths before the publish. The comparison after it proves a kept unit with another path,
  -- the same rule that sets `renamed` inside cc.publish_org_units.
  SELECT COALESCE(jsonb_object_agg(u.org_unit_id,u.org_unit_path),'{}'::jsonb) INTO before_paths
    FROM cc.org_units u WHERE u.customer_id=p_customer AND u.removed_at IS NULL;
  hierarchy:=cc.publish_org_units(p_customer,job.generation,p_units,job.requested_by);
  SELECT EXISTS(
    SELECT 1 FROM jsonb_each_text(before_paths) b
      JOIN cc.org_units u ON u.customer_id=p_customer AND u.org_unit_id=b.key
        AND u.removed_at IS NULL
      WHERE u.org_unit_path IS DISTINCT FROM b.value
  ) INTO path_changed;
  -- The hierarchy stores the read time of the listing that produced it (Ruling 3).
  UPDATE cc.org_unit_hierarchy SET refreshed_at=p_read_at WHERE customer_id=p_customer;
  INSERT INTO cc.org_unit_sync_applies(job_id,read_at,customer_id,baseline_fingerprint,path_changed)
    VALUES(p_job,p_read_at,p_customer,p_baseline_fingerprint,path_changed);
  -- The event of cc.refresh_org_units, recorded as the job requester.
  INSERT INTO cc.security_events(id,event,actor_id,correlation_id,resource_scope)
    VALUES(gen_random_uuid(),'org-units-refreshed',job.requested_by,job.correlation_id,
      '{"kind":"platform"}');
  RETURN jsonb_build_object('applied',true,'pathChanged',path_changed,
    'baselineFingerprint',p_baseline_fingerprint,
    'hierarchy',cc.org_unit_hierarchy_answer(p_customer));
END;
$$;
-- Section 4.3 category-set replace. Both whole-set writers stamp first, then upsert.
CREATE OR REPLACE FUNCTION cc.replace_user_attribute_categories(p_actor uuid,p_version integer,p_customer text,
  p_categories jsonb,p_read_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; item jsonb;
BEGIN
  connection:=cc.entity_job_reader(p_actor,p_version,'user');
  IF connection.customer_id IS DISTINCT FROM p_customer THEN
    RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
  PERFORM cc.entity_job_reader(p_actor,p_version,'user');
  IF p_read_at IS NULL OR jsonb_typeof(p_categories) IS DISTINCT FROM 'array' OR
    jsonb_array_length(p_categories)>100 THEN
    RAISE EXCEPTION 'The category set is invalid.' USING ERRCODE='22023';
  END IF;
  FOR item IN SELECT e.value FROM jsonb_array_elements(p_categories) e LOOP
    IF jsonb_typeof(item) IS DISTINCT FROM 'object' OR
      jsonb_typeof(item->'schemaId') IS DISTINCT FROM 'string' OR
      jsonb_typeof(item->'schemaName') IS DISTINCT FROM 'string' OR
      jsonb_typeof(item->'displayName') IS DISTINCT FROM 'string' OR
      jsonb_typeof(item->'fields') IS DISTINCT FROM 'array' OR
      jsonb_array_length(item->'fields') NOT BETWEEN 1 AND 100 OR
      (item ? 'etag' AND jsonb_typeof(item->'etag') NOT IN ('string','null')) THEN
      RAISE EXCEPTION 'The category set is invalid.' USING ERRCODE='22023';
    END IF;
  END LOOP;
  INSERT INTO cc.user_attribute_category_state(customer_id,read_at) VALUES(p_customer,p_read_at)
  ON CONFLICT(customer_id) DO UPDATE SET read_at=EXCLUDED.read_at;
  -- Section 4.3: stamp every live row first, so every live name leaves the immediate name index
  -- before the upsert. Then the listing rows lose the stamp or enter fresh.
  UPDATE cc.user_attribute_categories c SET removed_at=clock_timestamp()
    WHERE c.customer_id=p_customer AND c.removed_at IS NULL;
  INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,etag,fields,
    read_at,removed_at)
  SELECT p_customer,e.value->>'schemaId',e.value->>'schemaName',e.value->>'displayName',
    CASE WHEN jsonb_typeof(e.value->'etag')='string' THEN e.value->>'etag' END,
    e.value->'fields',p_read_at,NULL
  FROM jsonb_array_elements(p_categories) e
  ON CONFLICT(customer_id,schema_id) DO UPDATE SET schema_name=EXCLUDED.schema_name,
    display_name=EXCLUDED.display_name,etag=EXCLUDED.etag,fields=EXCLUDED.fields,
    read_at=EXCLUDED.read_at,removed_at=NULL;
  RETURN cc.read_user_attribute_categories(p_actor,p_version);
END;
$$;
-- Section 4.2 read. The category projection skips stamped rows.
CREATE OR REPLACE FUNCTION cc.user_attribute_categories_projection(p_customer text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  WITH category AS (
    SELECT c.schema_id,c.schema_name,c.display_name,c.etag,c.fields,c.read_at,
      (SELECT count(*) FROM cc.users u WHERE u.customer_id=c.customer_id AND u.removed_at IS NULL AND
        EXISTS(SELECT 1 FROM jsonb_array_elements(c.fields) f WHERE
          cc.user_attribute_has_value(u.custom_schemas->c.schema_name->(f->>'fieldName')))) AS holders
    FROM cc.user_attribute_categories c WHERE c.customer_id=p_customer AND c.removed_at IS NULL
  )
  SELECT jsonb_build_object(
    'categories',COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'schemaId',x.schema_id,'schemaName',x.schema_name,'displayName',x.display_name,'etag',x.etag,
      'fields',(SELECT jsonb_agg(f.field||jsonb_build_object('holders',
          (SELECT count(*) FROM cc.users u WHERE u.customer_id=p_customer AND u.removed_at IS NULL AND
            cc.user_attribute_has_value(u.custom_schemas->x.schema_name->(f.field->>'fieldName'))))
        ORDER BY f.ord)
        FROM jsonb_array_elements(x.fields) WITH ORDINALITY AS f(field,ord)),
      'holders',x.holders,'readAt',x.read_at) ORDER BY x.display_name,x.schema_name)
      FROM category x),'[]'::jsonb),
    'limits',jsonb_build_object('categories',(SELECT count(*) FROM category),
      'categoryLimit',100,
      'attributes',COALESCE((SELECT sum(jsonb_array_length(x.fields)) FROM category x),0),
      'attributeLimit',100),
    'observedAt',COALESCE((SELECT s.read_at FROM cc.user_attribute_category_state s
      WHERE s.customer_id=p_customer),(SELECT max(x.read_at) FROM category x)));
$$;
-- Section 4.2 read. The scoped projection skips stamped rows.
CREATE OR REPLACE FUNCTION cc.user_attribute_categories_projection(p_customer text,p_actor uuid,p_coverage text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE answer jsonb;
BEGIN
  -- Coverage all answers the one-argument answer exactly (S1 design 3.7).
  IF p_coverage='all' THEN RETURN cc.user_attribute_categories_projection(p_customer); END IF;
  IF p_coverage IS DISTINCT FROM 'scoped' THEN
    RAISE EXCEPTION 'The read coverage is invalid.' USING ERRCODE='22023';
  END IF;
  -- Each category and field holder counts only the live users on a users:read scope path of the
  -- actor. The definitions, the limits object, and the observed time stay global (B5).
  WITH scoped_user AS (
    SELECT u.user_id,u.custom_schemas FROM cc.users u
    WHERE u.customer_id=p_customer AND u.removed_at IS NULL AND
      EXISTS(SELECT 1 FROM cc.access_scope_paths s WHERE s.principal_id=p_actor AND
        s.action='users:read' AND s.org_unit_path=u.org_unit_path)
  ), category AS (
    SELECT c.schema_id,c.schema_name,c.display_name,c.etag,c.fields,c.read_at,
      (SELECT count(*) FROM scoped_user u WHERE
        EXISTS(SELECT 1 FROM jsonb_array_elements(c.fields) f WHERE
          cc.user_attribute_has_value(u.custom_schemas->c.schema_name->(f->>'fieldName')))) AS holders
    FROM cc.user_attribute_categories c WHERE c.customer_id=p_customer AND c.removed_at IS NULL
  )
  SELECT jsonb_build_object(
    'categories',COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'schemaId',x.schema_id,'schemaName',x.schema_name,'displayName',x.display_name,'etag',x.etag,
      'fields',(SELECT jsonb_agg(f.field||jsonb_build_object('holders',
          (SELECT count(*) FROM scoped_user u WHERE
            cc.user_attribute_has_value(u.custom_schemas->x.schema_name->(f.field->>'fieldName'))))
        ORDER BY f.ord)
        FROM jsonb_array_elements(x.fields) WITH ORDINALITY AS f(field,ord)),
      'holders',x.holders,'readAt',x.read_at) ORDER BY x.display_name,x.schema_name)
      FROM category x),'[]'::jsonb),
    'limits',jsonb_build_object('categories',(SELECT count(*) FROM category),
      'categoryLimit',100,
      'attributes',COALESCE((SELECT sum(jsonb_array_length(x.fields)) FROM category x),0),
      'attributeLimit',100),
    'observedAt',COALESCE((SELECT s.read_at FROM cc.user_attribute_category_state s
      WHERE s.customer_id=p_customer),(SELECT max(x.read_at) FROM category x)))
  INTO answer;
  RETURN answer;
END;
$$;
-- Section 4.3 category-set replace. The stamp comes first so a name swap succeeds.
CREATE OR REPLACE FUNCTION cc.store_user_attribute_categories(p_customer text,p_categories jsonb,
  p_read_at timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE item jsonb;
BEGIN
  IF p_read_at IS NULL OR jsonb_typeof(p_categories) IS DISTINCT FROM 'array' OR
    jsonb_array_length(p_categories)>100 THEN
    RAISE EXCEPTION 'The category set is invalid.' USING ERRCODE='22023';
  END IF;
  FOR item IN SELECT e.value FROM jsonb_array_elements(p_categories) e LOOP
    IF jsonb_typeof(item) IS DISTINCT FROM 'object' OR
      jsonb_typeof(item->'schemaId') IS DISTINCT FROM 'string' OR
      jsonb_typeof(item->'schemaName') IS DISTINCT FROM 'string' OR
      jsonb_typeof(item->'displayName') IS DISTINCT FROM 'string' OR
      jsonb_typeof(item->'fields') IS DISTINCT FROM 'array' OR
      jsonb_array_length(item->'fields') NOT BETWEEN 1 AND 100 OR
      (item ? 'etag' AND jsonb_typeof(item->'etag') NOT IN ('string','null')) THEN
      RAISE EXCEPTION 'The category set is invalid.' USING ERRCODE='22023';
    END IF;
  END LOOP;
  INSERT INTO cc.user_attribute_category_state(customer_id,read_at) VALUES(p_customer,p_read_at)
  ON CONFLICT(customer_id) DO UPDATE SET read_at=EXCLUDED.read_at;
  UPDATE cc.user_attribute_categories c SET removed_at=clock_timestamp()
    WHERE c.customer_id=p_customer AND c.removed_at IS NULL;
  INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,etag,fields,
    read_at,removed_at)
    SELECT p_customer,e.value->>'schemaId',e.value->>'schemaName',e.value->>'displayName',
      CASE WHEN jsonb_typeof(e.value->'etag')='string' THEN e.value->>'etag' END,
      e.value->'fields',p_read_at,NULL
    FROM jsonb_array_elements(p_categories) e
    ON CONFLICT(customer_id,schema_id) DO UPDATE SET schema_name=EXCLUDED.schema_name,
      display_name=EXCLUDED.display_name,etag=EXCLUDED.etag,fields=EXCLUDED.fields,
      read_at=EXCLUDED.read_at,removed_at=NULL;
END;
$$;
-- Section 4.3 one category. The upsert clears removed_at.
CREATE OR REPLACE FUNCTION cc.store_user_attribute_category(p_customer text,p_schema jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF jsonb_typeof(p_schema) IS DISTINCT FROM 'object' OR
    jsonb_typeof(p_schema->'schemaId') IS DISTINCT FROM 'string' OR
    jsonb_typeof(p_schema->'schemaName') IS DISTINCT FROM 'string' OR
    jsonb_typeof(p_schema->'displayName') IS DISTINCT FROM 'string' OR
    jsonb_typeof(p_schema->'fields') IS DISTINCT FROM 'array' OR
    jsonb_array_length(p_schema->'fields') NOT BETWEEN 1 AND 100 OR
    (p_schema ? 'etag' AND jsonb_typeof(p_schema->'etag') NOT IN ('string','null')) THEN
    RAISE EXCEPTION 'The category observation is invalid.' USING ERRCODE='22023';
  END IF;
  INSERT INTO cc.user_attribute_categories(customer_id,schema_id,schema_name,display_name,etag,fields,
    read_at,removed_at)
    VALUES(p_customer,p_schema->>'schemaId',p_schema->>'schemaName',p_schema->>'displayName',
      CASE WHEN jsonb_typeof(p_schema->'etag')='string' THEN p_schema->>'etag' END,
      p_schema->'fields',clock_timestamp(),NULL)
  ON CONFLICT(customer_id,schema_id) DO UPDATE SET schema_name=EXCLUDED.schema_name,
    display_name=EXCLUDED.display_name,etag=EXCLUDED.etag,fields=EXCLUDED.fields,
    read_at=EXCLUDED.read_at,removed_at=NULL;
END;
$$;
-- Section 4.3 one category. A succeeded delete stamps removed_at instead of its delete.
CREATE OR REPLACE FUNCTION cc.apply_user_category_job(p_customer text,p_execution uuid,p_batch integer,
  p_entry jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; job_key uuid; observed_at timestamptz;
  changed boolean:=false; removed text; widened text; stored_schema jsonb; listing jsonb;
  bad integer;
BEGIN
  -- Every element holds a value of its domain, or the call rejects before any lock:
  --   {"key":"...","outcome":"succeeded"|"failed"|"unknown","schemaName":"...",
  --    "schema":{...}|null,"categories":[...]|null,"observedAt":"<timestamp>",
  --    "removedFields":["..."],"widenedFields":["..."]}
  IF p_customer IS NULL OR p_execution IS NULL OR p_batch IS NULL OR p_batch<0 OR
      jsonb_typeof(p_entry) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'The category job values are invalid.' USING ERRCODE='22023';
  END IF;
  IF COALESCE(p_entry->>'key','')='' OR char_length(p_entry->>'key')>200 OR
      COALESCE(p_entry->>'outcome','') NOT IN ('succeeded','failed','unknown') OR
      COALESCE(p_entry->>'schemaName','') !~ '^[A-Za-z0-9_-]{1,200}$' OR
      jsonb_typeof(p_entry->'observedAt') IS DISTINCT FROM 'string' OR
      NOT pg_input_is_valid(p_entry->>'observedAt','timestamptz') OR
      (p_entry->'schema' IS NOT NULL AND p_entry->'schema'<>'null'::jsonb AND
        jsonb_typeof(p_entry->'schema')<>'object') OR
      (p_entry->'categories' IS NOT NULL AND p_entry->'categories'<>'null'::jsonb AND
        jsonb_typeof(p_entry->'categories')<>'array') OR
      jsonb_typeof(p_entry->'removedFields') IS DISTINCT FROM 'array' OR
      jsonb_typeof(p_entry->'widenedFields') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'The category job values are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_entry->'removedFields') f
    WHERE jsonb_typeof(f) IS DISTINCT FROM 'string' OR
      COALESCE(f#>>'{}','') !~ '^[A-Za-z0-9_-]{1,200}$';
  IF bad>0 OR jsonb_array_length(p_entry->'removedFields')>100 THEN
    RAISE EXCEPTION 'The category job values are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_entry->'widenedFields') f
    WHERE jsonb_typeof(f) IS DISTINCT FROM 'string' OR
      COALESCE(f#>>'{}','') !~ '^[A-Za-z0-9_-]{1,200}$';
  IF bad>0 OR jsonb_array_length(p_entry->'widenedFields')>100 THEN
    RAISE EXCEPTION 'The category job values are invalid.' USING ERRCODE='22023';
  END IF;
  observed_at:=(p_entry->>'observedAt')::timestamptz;
  stored_schema:=CASE WHEN jsonb_typeof(p_entry->'schema')='object' THEN p_entry->'schema' END;
  listing:=CASE WHEN jsonb_typeof(p_entry->'categories')='array' THEN p_entry->'categories' END;
  -- The customer fence, the job fence, and the type fence are the first read (guard G9).
  SELECT e.job_id INTO job_key FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
    WHERE e.execution_id=p_execution AND j.customer_id=p_customer
      AND j.type='userSchemaChange';
  IF job_key IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  -- The job row locks first, then the execution row.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job_key FOR UPDATE;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.execution_id=p_execution
    AND e.job_id=job_key FOR UPDATE;
  IF execution.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RAISE EXCEPTION 'The job execution has ended.' USING ERRCODE='22023';
  END IF;
  -- The category set lock serializes this cache write with the category read route (021).
  PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
  -- A listing replaces the cached set first, as the released settlement does (026:391-394). A failed
  -- listing leaves the cache unchanged (Ruling 5, guard G5).
  IF listing IS NOT NULL THEN
    PERFORM cc.store_user_attribute_categories(p_customer,listing,observed_at);
    changed:=true;
  END IF;
  -- A successful delete stamps the cache row and purges the whole category from every cached user.
  IF p_entry->>'outcome'='succeeded' AND job.action='delete-category' THEN
    UPDATE cc.user_attribute_categories c SET removed_at=clock_timestamp()
      WHERE c.customer_id=p_customer AND c.schema_id=p_entry->>'key' AND c.removed_at IS NULL;
    PERFORM cc.remove_user_category(p_customer,p_entry->>'schemaName');
    INSERT INTO cc.user_attribute_category_state(customer_id,read_at) VALUES(p_customer,observed_at)
    ON CONFLICT(customer_id) DO UPDATE SET read_at=EXCLUDED.read_at;
    changed:=true;
  ELSE
    -- R3: the obligations come from the confirmed edit, not from a comparison with the cache.
    IF p_entry->>'outcome'='succeeded' AND job.action='edit-category' THEN
      FOR removed IN SELECT e.value #>> '{}' FROM jsonb_array_elements(p_entry->'removedFields') e LOOP
        PERFORM cc.remove_user_attribute(p_customer,p_entry->>'schemaName',removed);
        changed:=true;
      END LOOP;
      FOR widened IN SELECT e.value #>> '{}' FROM jsonb_array_elements(p_entry->'widenedFields') e LOOP
        PERFORM cc.widen_user_attribute(p_customer,p_entry->>'schemaName',widened);
        changed:=true;
      END LOOP;
    END IF;
    IF stored_schema IS NOT NULL THEN
      -- The answered schema of an insert or an update, and the fresh schema of a changed category.
      PERFORM cc.store_user_attribute_category(p_customer,stored_schema);
      changed:=true;
    END IF;
  END IF;
  -- One progress publication of this batch. It names no entity, because a category is not one.
  PERFORM cc.record_job_change(job.job_id,false);
  RETURN jsonb_build_object('applied',1,'schemaChanged',changed);
END;
$$;
-- Section 4.2 read. The category fingerprint covers live categories only.
CREATE OR REPLACE FUNCTION cc.user_attribute_category_fingerprint(p_customer text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT encode(sha256(convert_to(COALESCE(
    (SELECT string_agg(
        octet_length(c.schema_id)::text||':'||c.schema_id||'|'||
        octet_length(c.schema_name)::text||':'||c.schema_name||'|'||
        octet_length(c.display_name)::text||':'||c.display_name||'|'||
        CASE WHEN c.etag IS NULL THEN 'n'
          ELSE 's'||octet_length(c.etag)::text||':'||c.etag END||'|'||
        octet_length(c.fields::text)::text||':'||c.fields::text||';',
        '' ORDER BY c.schema_id)
      FROM cc.user_attribute_categories c WHERE c.customer_id=p_customer AND c.removed_at IS NULL),''),'UTF8')),'hex');
$$;
-- Section 4.2 read. The newest stored read time counts live category rows only.
CREATE OR REPLACE FUNCTION cc.apply_user_schema_sync(p_customer text,p_job uuid,p_categories jsonb,
  p_read_at timestamptz,p_baseline_fingerprint text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; stored_read timestamptz; prior cc.user_schema_sync_applies;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_categories IS NULL OR p_read_at IS NULL OR
      p_baseline_fingerprint IS NULL OR
      jsonb_typeof(p_categories) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'The user schema sync request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, as cc.apply_org_unit_sync takes it. The job fence
  -- is the first data read; a missing job of this customer and a job of another type refuse before
  -- any other read or write.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND j.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND OR job.type IS DISTINCT FROM 'userSchemaSync' THEN
    RAISE EXCEPTION 'The user schema sync job does not exist.' USING ERRCODE='22023';
  END IF;
  -- The lock order of cc.publish_org_units: the principal row, then the connection row.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=job.requested_by FOR KEY SHARE;
  PERFORM cc.google_current_generation(p_customer,job.generation);
  -- Replay the accepted decision of this job read before any newer read can hide it.
  SELECT * INTO prior FROM cc.user_schema_sync_applies a
    WHERE a.job_id=p_job AND a.read_at=p_read_at AND a.customer_id=p_customer;
  IF FOUND THEN
    RETURN jsonb_build_object('applied',true,
      'baselineFingerprint',prior.baseline_fingerprint);
  END IF;
  -- The category set lock of 021:187 in the lock order of cc.apply_user_category_job.
  PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
  -- The newest stored read time of the state row and of every category row. A CAT write stamps
  -- only its row, so a listing taken before that write must not remove or revert the category.
  SELECT GREATEST(
    COALESCE((SELECT s.read_at FROM cc.user_attribute_category_state s
      WHERE s.customer_id=p_customer),'-infinity'::timestamptz),
    COALESCE((SELECT max(c.read_at) FROM cc.user_attribute_categories c
      WHERE c.customer_id=p_customer AND c.removed_at IS NULL),'-infinity'::timestamptz)
  ) INTO stored_read;
  IF p_read_at<stored_read THEN
    RETURN jsonb_build_object('applied',false);
  END IF;
  -- Bind the accepted write to the cache baseline that the worker diffed against.
  IF p_baseline_fingerprint IS DISTINCT FROM
      cc.user_attribute_category_fingerprint(p_customer) THEN
    RETURN jsonb_build_object('applied',false,'baselineChanged',true);
  END IF;
  PERFORM cc.store_user_attribute_categories(p_customer,p_categories,p_read_at);
  INSERT INTO cc.user_schema_sync_applies(job_id,read_at,customer_id,baseline_fingerprint)
    VALUES(p_job,p_read_at,p_customer,p_baseline_fingerprint);
  RETURN jsonb_build_object('applied',true,
    'baselineFingerprint',p_baseline_fingerprint);
END;
$$;
-- Section 4.2 read. A stamped category reads as vanished.
CREATE OR REPLACE FUNCTION cc.begin_user_value_confirm(p_actor uuid,p_version integer,p_customer text,
  p_generation integer,p_job uuid,p_preview jsonb,p_digest_matches boolean,p_conflict boolean,
  p_has_eligible boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; category cc.user_attribute_categories; existing cc.jobs;
  etag_row record; bad integer;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_generation IS NULL OR
      p_job IS NULL OR p_digest_matches IS NULL OR p_conflict IS NULL OR p_has_eligible IS NULL OR
      p_version<1 OR p_generation<1 OR
      jsonb_typeof(p_preview) IS DISTINCT FROM 'object' OR
      COALESCE(pg_input_is_valid(p_preview->>'createdBy','uuid'),false) IS NOT TRUE OR
      jsonb_typeof(p_preview->'permissionVersion') IS DISTINCT FROM 'number' OR
      COALESCE(p_preview->>'permissionVersion','') !~ '^[0-9]+$' OR
      (p_preview->>'permissionVersion')::integer<1 OR
      COALESCE(p_preview->>'source','') NOT IN ('selection','edit-list') OR
      jsonb_typeof(p_preview->'expiresAt') IS DISTINCT FROM 'string' OR
      NOT pg_input_is_valid(p_preview->>'expiresAt','timestamptz') OR
      jsonb_typeof(p_preview->'etags') IS DISTINCT FROM 'array' OR
      jsonb_array_length(p_preview->'etags')>100 THEN
    RAISE EXCEPTION 'The value preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_preview->'etags') e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      COALESCE(e->>'schemaName','') !~ '^[A-Za-z0-9_-]{1,200}$' OR
      COALESCE(e->>'etag','')='' OR char_length(e->>'etag')>200;
  IF bad>0 OR
      (SELECT count(DISTINCT e->>'schemaName') FROM jsonb_array_elements(p_preview->'etags') e)
      <>jsonb_array_length(p_preview->'etags') THEN
    RAISE EXCEPTION 'The value preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, before any row lock. It is the lock of the released
  -- confirmation, so the value writers of both paths serialize.
  PERFORM pg_advisory_xact_lock(7240173008);
  -- The creator check comes before every other answer, as the released function reads its preview
  -- row to its creator only (guard G12).
  IF (p_preview->>'createdBy')::uuid<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- Current authority and the frozen permission version come before the existing receipt, so a
  -- revoked grant never receives the receipt of a job it no longer may see. A selection preview
  -- needs `users:bulk-actions` beside `users:write` (Ruling 1, guard G9).
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='users:write' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) OR
    (p_preview->>'source'='selection' AND NOT EXISTS(SELECT 1 FROM cc.application_grants g
      WHERE g.principal_id=p_actor AND g.action='users:bulk-actions' AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  IF (p_preview->>'permissionVersion')::integer<>p_version THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- A preview that holds a job never creates another one (Ruling 7). The job ID is a name-based
  -- UUID of the preview ID, so a replay or a concurrent confirm reads this row.
  SELECT * INTO existing FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.type='userAttributeUpdate';
  IF existing.job_id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','existing','jobId',existing.job_id,
      'displayId',existing.display_id);
  END IF;
  IF (p_preview->>'expiresAt')::timestamptz<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',p_preview->>'expiresAt');
  END IF;
  -- The three summary answers keep today's order: digest, conflict, then eligible count (B5,
  -- Ruling 3). They come before the category and connection locks, as in 028:484-501.
  IF p_digest_matches IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','preview-changed');
  END IF;
  IF p_conflict IS TRUE THEN
    RETURN jsonb_build_object('outcome','preview-conflict');
  END IF;
  IF p_has_eligible IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','nothing-to-update');
  END IF;
  -- B section 6.2: the preview froze each category etag, and the confirm compares the cache again.
  -- The customer category-set lock serializes this reread with the whole-set replacement (021,
  -- 026). Without it, a waiting lookup skips a tuple that the replacement deleted instead of
  -- observing its replacement. The global access lock came first, as rule G requires.
  PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
  -- The connection row locks after the preview row and before the job rows.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  -- Every blocking wait is behind us. A preview that reached its deadline during one of those
  -- waits refuses here, before any job exists.
  IF (p_preview->>'expiresAt')::timestamptz<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',p_preview->>'expiresAt');
  END IF;
  -- A category that changed or vanished answers category-changed before any job exists.
  FOR etag_row IN SELECT * FROM jsonb_array_elements(p_preview->'etags') e LOOP
    SELECT * INTO category FROM cc.user_attribute_categories c
      WHERE c.customer_id=p_customer AND c.schema_name=etag_row.value->>'schemaName' AND
        c.removed_at IS NULL;
    IF category.schema_id IS NULL OR category.etag IS DISTINCT FROM etag_row.value->>'etag' THEN
      RETURN jsonb_build_object('outcome','category-changed');
    END IF;
  END LOOP;
  IF connection.customer_id IS DISTINCT FROM p_customer OR
      connection.generation<>p_generation THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  RETURN jsonb_build_object('outcome','ready','generation',connection.generation,
    'checkedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
END;
$$;
-- Section 4.2 read. A stamped category reads as vanished.
CREATE OR REPLACE FUNCTION cc.begin_user_category_confirm(p_actor uuid,p_version integer,p_customer text,
  p_generation integer,p_job uuid,p_plan jsonb,p_digest_matches boolean,p_phrase_matches boolean)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; category cc.user_attribute_categories; existing cc.jobs;
  now_at timestamptz;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_generation IS NULL OR
      p_job IS NULL OR p_digest_matches IS NULL OR p_phrase_matches IS NULL OR
      p_version<1 OR p_generation<1 OR
      jsonb_typeof(p_plan) IS DISTINCT FROM 'object' OR
      COALESCE(pg_input_is_valid(p_plan->>'createdBy','uuid'),false) IS NOT TRUE OR
      jsonb_typeof(p_plan->'permissionVersion') IS DISTINCT FROM 'number' OR
      COALESCE(p_plan->>'permissionVersion','') !~ '^[0-9]+$' OR
      COALESCE(p_plan->>'action','') NOT IN ('create-category','edit-category','delete-category') OR
      jsonb_typeof(p_plan->'expiresAt') IS DISTINCT FROM 'string' OR
      NOT pg_input_is_valid(p_plan->>'expiresAt','timestamptz') OR
      ((p_plan->>'action'='create-category') IS DISTINCT FROM
        (p_plan->'schemaId' IS NULL OR p_plan->'schemaId'='null'::jsonb)) OR
      ((p_plan->>'action'='create-category') IS DISTINCT FROM
        (p_plan->'baseEtag' IS NULL OR p_plan->'baseEtag'='null'::jsonb)) OR
      (p_plan->>'schemaId' IS NOT NULL AND p_plan->'schemaId'<>'null'::jsonb AND
        (jsonb_typeof(p_plan->'schemaId')<>'string' OR char_length(p_plan->>'schemaId') NOT BETWEEN 1 AND 200)) OR
      (p_plan->'baseEtag' IS NOT NULL AND p_plan->'baseEtag'<>'null'::jsonb AND
        (jsonb_typeof(p_plan->'baseEtag')<>'string' OR char_length(p_plan->>'baseEtag') NOT BETWEEN 1 AND 1024)) THEN
    RAISE EXCEPTION 'The category plan confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, before any row lock. It is the lock of the released
  -- confirmation, so the category writers of both paths serialize.
  PERFORM pg_advisory_xact_lock(7240173008);
  -- The creator check comes before every other answer, as the released function reads its plan row
  -- to its creator only (guard G13).
  IF (p_plan->>'createdBy')::uuid<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- Current authority and the frozen permission version come before the existing receipt, so a
  -- revoked grant never receives the receipt of a job it no longer may see.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action='users:schema-manage' AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  IF (p_plan->>'permissionVersion')::integer<>p_version THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- A plan that holds a job never creates another one (Ruling 8). The job ID is a name-based UUID
  -- of the plan ID, so a replay or a concurrent confirm reads this row.
  SELECT * INTO existing FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.type='userSchemaChange';
  IF existing.job_id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','existing','jobId',existing.job_id,
      'displayId',existing.display_id);
  END IF;
  IF (p_plan->>'expiresAt')::timestamptz<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','plan-expired','expiresAt',p_plan->>'expiresAt');
  END IF;
  IF p_digest_matches IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','plan-changed');
  END IF;
  IF p_phrase_matches IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','phrase-mismatch');
  END IF;
  -- B section 6.2: the plan froze a cached etag, and the confirm compares the cache again. A
  -- category that changed or vanished answers category-changed before any job exists (guard G14).
  IF p_plan->>'action'<>'create-category' THEN
    -- The category set lock serializes the lookup with a whole-set replacement.
    PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
    SELECT * INTO category FROM cc.user_attribute_categories c
      WHERE c.customer_id=p_customer AND c.schema_id=p_plan->>'schemaId' AND
        c.removed_at IS NULL FOR SHARE;
    IF category.schema_id IS NULL OR category.etag IS DISTINCT FROM p_plan->>'baseEtag' THEN
      RETURN jsonb_build_object('outcome','category-changed');
    END IF;
  END IF;
  -- The connection row locks after the category row and before the job row of `cc.create_job`.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  IF connection.customer_id IS DISTINCT FROM p_customer OR
      connection.generation<>p_generation THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  now_at:=clock_timestamp();
  RETURN jsonb_build_object('outcome','ready','generation',connection.generation,
    'checkedAt',to_char(now_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
END;
$$;
-- Every replaced function keeps its signature, its grants, and its PUBLIC revocation.
REVOKE ALL ON FUNCTION
  cc.check_collection_units(jsonb,text,uuid),
  cc.asset_covers_domain(uuid,integer,text),
  cc.recompute_access_scope(uuid[]),
  cc.publish_org_units(text,integer,jsonb,uuid),
  cc.create_org_unit_collection(uuid,integer,text,jsonb,uuid),
  cc.save_org_unit_collection(uuid,integer,uuid,integer,text,jsonb,uuid),
  cc.org_unit_tree_fingerprint(text),
  cc.apply_org_unit_sync(text,uuid,jsonb,timestamptz,text),
  cc.replace_user_attribute_categories(uuid,integer,text,jsonb,timestamptz),
  cc.user_attribute_categories_projection(text),
  cc.user_attribute_categories_projection(text,uuid,text),
  cc.store_user_attribute_categories(text,jsonb,timestamptz),
  cc.store_user_attribute_category(text,jsonb),
  cc.apply_user_category_job(text,uuid,integer,jsonb),
  cc.user_attribute_category_fingerprint(text),
  cc.apply_user_schema_sync(text,uuid,jsonb,timestamptz,text),
  cc.begin_user_value_confirm(uuid,integer,text,integer,uuid,jsonb,boolean,boolean,boolean),
  cc.begin_user_category_confirm(uuid,integer,text,integer,uuid,jsonb,boolean,boolean)
FROM PUBLIC;
