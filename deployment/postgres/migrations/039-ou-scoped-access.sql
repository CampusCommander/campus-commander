-- OU-scoped access S1: the OrgUnit hierarchy, the access definitions, the effective scope, the
-- hierarchy publish, the sync wrapper, and the manual refresh pair (OU design section 7 and S1
-- design sections 3.7 and 3.10). Later S1 cards append CREATE OR REPLACE sections with unchanged
-- signatures (EC3). The development data is disposable (AGENTS.md).

-- Section 1: the OrgUnit hierarchy and the refresh state of each customer.
CREATE TABLE cc.org_units (
  customer_id text NOT NULL REFERENCES cc.google_connection(customer_id),
  org_unit_id text NOT NULL CHECK (org_unit_id ~ '^[A-Za-z0-9:_-]{1,128}$'),
  org_unit_path text NOT NULL CHECK (left(org_unit_path,1)='/' AND char_length(org_unit_path)<=4096),
  parent_org_unit_id text CHECK (parent_org_unit_id IS NULL OR parent_org_unit_id ~ '^[A-Za-z0-9:_-]{1,128}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 256),
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (customer_id,org_unit_id),
  -- A publish swaps two paths in one call, so the path rule defers to the commit of that call.
  CONSTRAINT org_units_path_key UNIQUE (customer_id,org_unit_path) DEFERRABLE INITIALLY IMMEDIATE
);
CREATE INDEX org_units_parent ON cc.org_units(customer_id,parent_org_unit_id);

-- One row per customer after the first publish or the first failed read. The failure codes are the
-- Google failure codes of 016-device-inventory.sql:11-13.
CREATE TABLE cc.org_unit_hierarchy (
  customer_id text PRIMARY KEY REFERENCES cc.google_connection(customer_id),
  revision integer NOT NULL DEFAULT 0 CHECK (revision>=0),
  refreshed_at timestamptz,
  unit_count integer NOT NULL DEFAULT 0 CHECK (unit_count>=0),
  failure text CHECK (failure IN ('credential-rejected','delegation-not-authorized','api-not-enabled',
    'policy-restricted','network-failure','scope-mismatch','permission-denied','quota','provider-unavailable',
    'invalid-response','wrong-customer','request-failed')),
  failed_at timestamptz,
  CHECK ((failure IS NULL)=(failed_at IS NULL))
);

-- Section 2: the access definitions of OU design 7.1.
CREATE TABLE cc.access_roles (
  role_id uuid PRIMARY KEY,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  builtin text CHECK (builtin IN ('platform-admin','asset-super-admin')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  changed_by uuid REFERENCES cc.application_principals(id)
);
CREATE UNIQUE INDEX access_roles_name_key ON cc.access_roles(lower(name));
CREATE UNIQUE INDEX access_roles_builtin_key ON cc.access_roles(builtin) WHERE builtin IS NOT NULL;

-- The asset catalog of OU design 7.2. `includes` lists the actions that an action carries with it,
-- and `whole_domain` marks the one action that covers every OrgUnit (B5).
CREATE TABLE cc.asset_actions (
  action text PRIMARY KEY REFERENCES cc.application_actions(action),
  includes text[] NOT NULL DEFAULT '{}'::text[],
  whole_domain boolean NOT NULL DEFAULT false
);

CREATE TABLE cc.access_role_actions (
  role_id uuid NOT NULL REFERENCES cc.access_roles(role_id) ON DELETE CASCADE,
  action text NOT NULL REFERENCES cc.asset_actions(action),
  PRIMARY KEY (role_id,action)
);

CREATE TABLE cc.org_unit_collections (
  collection_id uuid PRIMARY KEY,
  customer_id text NOT NULL REFERENCES cc.google_connection(customer_id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  changed_by uuid REFERENCES cc.application_principals(id)
);
CREATE UNIQUE INDEX org_unit_collections_name ON cc.org_unit_collections(customer_id,lower(name));

-- An entry keeps its Google ID without a reference to cc.org_units: a missing entry stays and
-- grants nothing (default 10).
CREATE TABLE cc.org_unit_collection_entries (
  collection_id uuid NOT NULL REFERENCES cc.org_unit_collections(collection_id) ON DELETE CASCADE,
  org_unit_id text NOT NULL CHECK (org_unit_id ~ '^[A-Za-z0-9:_-]{1,128}$'),
  include_descendants boolean NOT NULL DEFAULT false,
  -- The path the last publish saw. A new entry of a missing unit holds none yet.
  last_known_path text CHECK (last_known_path IS NULL OR
    (left(last_known_path,1)='/' AND char_length(last_known_path)<=4096)),
  PRIMARY KEY (collection_id,org_unit_id)
);

CREATE TABLE cc.access_assignments (
  assignment_id uuid PRIMARY KEY,
  principal_id uuid NOT NULL REFERENCES cc.application_principals(id),
  role_id uuid NOT NULL REFERENCES cc.access_roles(role_id) ON DELETE RESTRICT,
  collection_id uuid REFERENCES cc.org_unit_collections(collection_id) ON DELETE RESTRICT,
  -- One assignment per principal, role, and collection, a null collection included (B13, B19).
  UNIQUE NULLS NOT DISTINCT (principal_id,role_id,collection_id)
);
CREATE INDEX access_assignments_principal ON cc.access_assignments(principal_id);

-- The effective scope of default 4: one row per assignment, action, and current OrgUnit path. The
-- key order serves the scoped clause of EC8.
CREATE TABLE cc.access_scope_paths (
  principal_id uuid NOT NULL REFERENCES cc.application_principals(id),
  action text NOT NULL,
  org_unit_path text NOT NULL CHECK (left(org_unit_path,1)='/' AND char_length(org_unit_path)<=4096),
  assignment_id uuid NOT NULL REFERENCES cc.access_assignments(assignment_id) ON DELETE CASCADE,
  PRIMARY KEY (principal_id,action,org_unit_path,assignment_id)
);

-- The receipt of one access definition change. Card S1-B4 writes the rows.
CREATE TABLE cc.access_definition_changes (
  id uuid PRIMARY KEY,
  actor_id uuid NOT NULL REFERENCES cc.application_principals(id),
  correlation_id uuid NOT NULL,
  subject text NOT NULL CHECK (subject IN ('role','collection','assignment')),
  subject_id uuid NOT NULL,
  previous jsonb,
  next jsonb,
  affected_principals uuid[] NOT NULL DEFAULT '{}'::uuid[],
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Section 3: the row rules of the definitions. A rule that reads another table uses a trigger in
-- the form of 003-application-grants.sql:40-54.
CREATE FUNCTION cc.validate_asset_action() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,cc AS $$
DECLARE included text;
BEGIN
  IF NEW.whole_domain AND NEW.action<>'users:schema-manage' THEN
    RAISE EXCEPTION 'Only User Schema Manage covers the whole domain.' USING ERRCODE='22023';
  END IF;
  FOREACH included IN ARRAY NEW.includes LOOP
    IF NOT EXISTS(SELECT 1 FROM cc.asset_actions a WHERE a.action=included) THEN
      RAISE EXCEPTION 'The included action is not an asset action.' USING ERRCODE='22023';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION cc.validate_asset_action() FROM PUBLIC;
CREATE TRIGGER asset_action_valid BEFORE INSERT OR UPDATE ON cc.asset_actions
FOR EACH ROW EXECUTE FUNCTION cc.validate_asset_action();

CREATE FUNCTION cc.validate_access_role_action() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,cc AS $$
BEGIN
  -- A built-in role holds no row, because its coverage is fixed (B20).
  IF NOT EXISTS(SELECT 1 FROM cc.access_roles r WHERE r.role_id=NEW.role_id AND r.builtin IS NULL) THEN
    RAISE EXCEPTION 'A built-in role holds no action.' USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.asset_actions a WHERE a.action=NEW.action) THEN
    RAISE EXCEPTION 'The action is not an asset action.' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION cc.validate_access_role_action() FROM PUBLIC;
CREATE TRIGGER access_role_action_valid BEFORE INSERT OR UPDATE ON cc.access_role_actions
FOR EACH ROW EXECUTE FUNCTION cc.validate_access_role_action();

CREATE FUNCTION cc.validate_access_assignment() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,cc AS $$
DECLARE builtin text;
BEGIN
  SELECT r.builtin INTO builtin FROM cc.access_roles r WHERE r.role_id=NEW.role_id;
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
REVOKE ALL ON FUNCTION cc.validate_access_assignment() FROM PUBLIC;
CREATE TRIGGER access_assignment_valid BEFORE INSERT OR UPDATE ON cc.access_assignments
FOR EACH ROW EXECUTE FUNCTION cc.validate_access_assignment();

-- Section 4: the new columns and the security event list of OU design 7.1.
ALTER TABLE cc.application_principals ADD COLUMN scope_revision integer NOT NULL DEFAULT 1
  CHECK (scope_revision>0);
ALTER TABLE cc.device_sync_state ADD COLUMN follow_up_by uuid REFERENCES cc.application_principals(id);
ALTER TABLE cc.device_sync_state ADD COLUMN follow_up_after timestamptz;
ALTER TABLE cc.device_sync_state ADD CONSTRAINT device_sync_follow_up_pair
  CHECK ((follow_up_by IS NULL)=(follow_up_after IS NULL));
ALTER TABLE cc.user_sync_state ADD COLUMN follow_up_by uuid REFERENCES cc.application_principals(id);
ALTER TABLE cc.user_sync_state ADD COLUMN follow_up_after timestamptz;
ALTER TABLE cc.user_sync_state ADD CONSTRAINT user_sync_follow_up_pair
  CHECK ((follow_up_by IS NULL)=(follow_up_after IS NULL));

ALTER TABLE cc.security_events DROP CONSTRAINT security_events_event_check;
ALTER TABLE cc.security_events ADD CONSTRAINT security_events_event_check CHECK (event IN (
  'login-started','login-succeeded','login-denied','logout','access-denied',
  'session-expired','access-granted','access-revoked','identity-replaced',
  'diagnostic-started','diagnostic-passed','diagnostic-failed','preferences-changed',
  'platform-administrator-confirmed','grants-changed','principal-disabled','principal-enabled',
  'invitation-created','invitation-redeemed','invitation-confirmed','invitation-revoked','invitation-expired',
  'customer-confirmed','customer-settings-changed','connection-authorized','connection-replaced',
  'connection-staged','connection-stage-failed','connection-stage-expired',
  'connection-token-renewed','connection-token-failed',
  'connection-revoked','connection-checked','credential-key-rotated','school-scope-changed','recovery-required',
  'job-cancel-requested','device-import-executed','drive-settings-changed',
  'role-changed','collection-changed','assignment-changed','org-units-refreshed'
));

-- Section 5: the two built-in roles (default 18) and the asset catalog of OU design 7.2. The role
-- names are the approved names of state 01 (docs/ui/designs/2026-11-30-ou-access-notes.md:89).
INSERT INTO cc.access_roles(role_id,name,builtin) VALUES
  ('00000000-0000-4000-8000-000000000001','Platform Admin','platform-admin'),
  ('00000000-0000-4000-8000-000000000002','Asset Super Admin','asset-super-admin');

-- The include order follows the dependency: an included action sits before the action that includes it.
INSERT INTO cc.asset_actions(action,includes,whole_domain) VALUES
  ('devices:read','{}'::text[],false),
  ('devices:write','{devices:read}'::text[],false),
  ('devices:deprovision','{devices:read}'::text[],false),
  ('devices:bulk-actions','{devices:read}'::text[],false),
  ('devices:commands','{devices:read}'::text[],false),
  ('devices:wipe','{devices:read}'::text[],false),
  ('devices:status','{devices:read}'::text[],false),
  ('devices:export','{devices:read}'::text[],false),
  ('users:read','{}'::text[],false),
  ('users:schema-manage','{}'::text[],true),
  ('users:write','{users:read}'::text[],false),
  ('users:bulk-actions','{users:read}'::text[],false),
  ('jobs:read','{}'::text[],false),
  ('jobs:manage','{jobs:read}'::text[],false);

-- Section 6: the coverage answers of OU design 7.3.
CREATE FUNCTION cc.asset_coverage(p_actor uuid,p_version integer,p_action text) RETURNS text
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
    WHERE a.principal_id=p_actor) THEN RETURN 'all'; END IF;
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
    WHERE a.principal_id=p_actor AND ra.action=p_action) THEN RETURN 'scoped'; END IF;
  IF EXISTS(SELECT 1 FROM cc.access_scope_paths s WHERE s.principal_id=p_actor AND s.action=p_action) THEN
    RETURN 'scoped';
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION cc.asset_covers_domain(p_actor uuid,p_version integer,p_action text) RETURNS boolean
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
      e.org_unit_id=root_unit AND e.include_descendants);
END;
$$;

-- Section 7: the recompute of the effective scope (OU design 7.3 steps 1 to 4).
CREATE FUNCTION cc.recompute_access_scope(p_principals uuid[]) RETURNS void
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
      WHERE a.principal_id=target_principal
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

-- Section 8: the hierarchy publish (OU design 7.4) and its two private helpers.
CREATE FUNCTION cc.org_unit_hierarchy_answer(p_customer text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object('revision',h.revision,'refreshedAt',h.refreshed_at,
    'unitCount',h.unit_count,'failure',h.failure)
  FROM cc.org_unit_hierarchy h WHERE h.customer_id=p_customer;
$$;

CREATE FUNCTION cc.record_org_unit_failure(p_customer text,p_failure text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  INSERT INTO cc.org_unit_hierarchy(customer_id,revision,unit_count,failure,failed_at)
    VALUES(p_customer,0,0,p_failure,clock_timestamp())
  ON CONFLICT (customer_id) DO UPDATE SET failure=EXCLUDED.failure,failed_at=EXCLUDED.failed_at;
  RETURN cc.org_unit_hierarchy_answer(p_customer);
END;
$$;

CREATE FUNCTION cc.publish_org_units(p_customer text,p_generation integer,p_units jsonb,p_requester uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; total integer; reachable integer; renamed boolean;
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
  -- A unit that stays with another path marks the E9 follow-up. An added or deleted unit does not.
  SELECT EXISTS(SELECT 1 FROM jsonb_array_elements(p_units) e
    JOIN cc.org_units u ON u.customer_id=p_customer AND u.org_unit_id=e.value->>'orgUnitId'
    WHERE u.org_unit_path IS DISTINCT FROM (e.value->>'orgUnitPath'))
  INTO renamed;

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
  WHERE c.collection_id=e.collection_id AND c.customer_id=p_customer AND
    u.customer_id=c.customer_id AND u.org_unit_id=e.org_unit_id;
  INSERT INTO cc.org_unit_hierarchy(customer_id,revision,unit_count)
    VALUES(p_customer,0,total) ON CONFLICT (customer_id) DO NOTHING;
  SELECT h.revision INTO next_revision FROM cc.org_unit_hierarchy h WHERE h.customer_id=p_customer FOR UPDATE;
  IF changed THEN next_revision:=next_revision+1; END IF;
  IF changed AND renamed THEN
    -- E9: the changed path marks both sync state rows, and a missing row is created first
    -- (016-device-inventory.sql:207).
    INSERT INTO cc.device_sync_state(customer_id) VALUES(p_customer) ON CONFLICT (customer_id) DO NOTHING;
    INSERT INTO cc.user_sync_state(customer_id) VALUES(p_customer) ON CONFLICT (customer_id) DO NOTHING;
    UPDATE cc.device_sync_state SET follow_up_by=p_requester,follow_up_after=now_at
      WHERE customer_id=p_customer;
    UPDATE cc.user_sync_state SET follow_up_by=p_requester,follow_up_after=now_at
      WHERE customer_id=p_customer;
  END IF;
  UPDATE cc.org_unit_hierarchy SET revision=next_revision,refreshed_at=now_at,unit_count=total,
    failure=NULL,failed_at=NULL WHERE customer_id=p_customer;
  IF changed THEN
    PERFORM cc.recompute_access_scope(ARRAY(SELECT DISTINCT a.principal_id FROM cc.access_assignments a
      JOIN cc.access_roles r ON r.role_id=a.role_id WHERE r.builtin IS NULL));
  END IF;
  RETURN cc.org_unit_hierarchy_answer(p_customer);
END;
$$;

-- Section 9: the lease wrapper of the sync path (EC17) and the manual refresh pair (E10).
CREATE FUNCTION cc.publish_sync_org_units(p_customer text,p_type text,p_id uuid,p_attempt uuid,
  p_units jsonb,p_failure text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE sync_generation integer; sync_actor uuid;
BEGIN
  IF p_type IS DISTINCT FROM 'device' AND p_type IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'The sync type is invalid.' USING ERRCODE='22023';
  END IF;
  IF (p_units IS NULL)=(p_failure IS NULL) THEN
    RAISE EXCEPTION 'One of the tree and the failure is required.' USING ERRCODE='22023';
  END IF;
  IF p_failure IS NOT NULL AND p_failure NOT IN ('credential-rejected','delegation-not-authorized',
    'api-not-enabled','policy-restricted','network-failure','scope-mismatch','permission-denied','quota',
    'provider-unavailable','invalid-response','wrong-customer','request-failed') THEN
    RAISE EXCEPTION 'The failure code is unknown.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock, and then the lease helper before any write (EC17).
  PERFORM pg_advisory_xact_lock(7240173008);
  IF p_type='device' THEN PERFORM cc.device_sync_lease(p_customer,p_id,p_attempt);
  ELSE PERFORM cc.user_sync_lease(p_customer,p_id,p_attempt); END IF;
  IF p_failure IS NOT NULL THEN RETURN cc.record_org_unit_failure(p_customer,p_failure); END IF;
  IF p_type='device' THEN
    SELECT s.sync_generation,s.sync_actor INTO sync_generation,sync_actor
      FROM cc.device_sync_state s WHERE s.customer_id=p_customer;
  ELSE
    SELECT s.sync_generation,s.sync_actor INTO sync_generation,sync_actor
      FROM cc.user_sync_state s WHERE s.customer_id=p_customer;
  END IF;
  RETURN cc.publish_org_units(p_customer,sync_generation,p_units,sync_actor);
END;
$$;

CREATE FUNCTION cc.org_unit_refresh_credential(p_actor uuid,p_version integer,p_customer text,
  p_generation integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; encrypted jsonb;
BEGIN
  -- The authority check takes the global access lock first (004-application-invitations.sql:23-34).
  PERFORM cc.invitation_actor(p_actor,p_version,'platform-users:manage');
  connection:=cc.google_current_generation(p_customer,p_generation);
  SELECT c.envelope INTO encrypted FROM cc.google_credentials c WHERE c.id=connection.credential_id;
  RETURN jsonb_build_object('customerId',p_customer,'generation',p_generation,
    'credentialId',connection.credential_id,'envelope',encrypted);
END;
$$;

CREATE FUNCTION cc.refresh_org_units(p_actor uuid,p_version integer,p_customer text,p_generation integer,
  p_units jsonb,p_failure text,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE answer jsonb;
BEGIN
  IF p_correlation IS NULL THEN
    RAISE EXCEPTION 'The correlation identifier is required.' USING ERRCODE='22023';
  END IF;
  IF (p_units IS NULL)=(p_failure IS NULL) THEN
    RAISE EXCEPTION 'One of the tree and the failure is required.' USING ERRCODE='22023';
  END IF;
  IF p_failure IS NOT NULL AND p_failure NOT IN ('credential-rejected','delegation-not-authorized',
    'api-not-enabled','policy-restricted','network-failure','scope-mismatch','permission-denied','quota',
    'provider-unavailable','invalid-response','wrong-customer','request-failed') THEN
    RAISE EXCEPTION 'The failure code is unknown.' USING ERRCODE='22023';
  END IF;
  -- Authority after the global access lock. A refused caller changes nothing (M1, M2).
  PERFORM cc.invitation_actor(p_actor,p_version,'platform-users:manage');
  PERFORM cc.google_current_generation(p_customer,p_generation);
  IF p_failure IS NOT NULL THEN
    answer:=cc.record_org_unit_failure(p_customer,p_failure);
  ELSE
    answer:=cc.publish_org_units(p_customer,p_generation,p_units,p_actor);
  END IF;
  INSERT INTO cc.security_events(id,event,actor_id,correlation_id,resource_scope)
    VALUES(gen_random_uuid(),'org-units-refreshed',p_actor,p_correlation,'{"kind":"platform"}');
  RETURN answer;
END;
$$;

-- Section 10: the privileges of the runtime role. Only SECURITY DEFINER functions write the scope.
REVOKE ALL ON cc.org_units,cc.org_unit_hierarchy,cc.access_roles,cc.asset_actions,
  cc.access_role_actions,cc.org_unit_collections,cc.org_unit_collection_entries,
  cc.access_assignments,cc.access_scope_paths,cc.access_definition_changes FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.asset_coverage(uuid,integer,text),cc.asset_covers_domain(uuid,integer,text),
  cc.recompute_access_scope(uuid[]),cc.publish_org_units(text,integer,jsonb,uuid),
  cc.publish_sync_org_units(text,text,uuid,uuid,jsonb,text),
  cc.org_unit_refresh_credential(uuid,integer,text,integer),
  cc.refresh_org_units(uuid,integer,text,integer,jsonb,text,uuid),
  cc.org_unit_hierarchy_answer(text),cc.record_org_unit_failure(text,text),
  cc.validate_asset_action(),cc.validate_access_role_action(),cc.validate_access_assignment() FROM PUBLIC;
-- Section 11: the E9 sync follow-ups (S1 design 3.10, EC18).
-- A changed path marks both sync state rows in the publish. The tick reserves one due mark as the
-- mark person, starts the flow, and abandons the sync when the start throws. Every function below
-- takes the global access lock before any row lock, and every write of a mark holds it.
CREATE FUNCTION cc.reserve_sync_follow_up(p_customer text,p_type text,p_id uuid,p_correlation uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; prior record; header record; principal cc.application_principals;
  marker uuid; due_at timestamptz; now_at timestamptz; action text;
BEGIN
  IF p_customer IS NULL OR p_type IS NULL OR p_id IS NULL OR p_correlation IS NULL THEN
    RAISE EXCEPTION 'The follow-up arguments are required.' USING ERRCODE='22023';
  END IF;
  IF p_type IS DISTINCT FROM 'device' AND p_type IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'The sync type is invalid.' USING ERRCODE='22023';
  END IF;
  action:=CASE p_type WHEN 'device' THEN 'devices:read' ELSE 'users:read' END;
  -- Rule G: the global access lock first. The publish, the abandon, and both finish functions take
  -- the same lock, so no mark changes under this call.
  PERFORM pg_advisory_xact_lock(7240173008);
  -- The mark of the state row of p_type. A missing row, a null mark, and a mark in the future answer
  -- none before any row lock.
  IF p_type='device' THEN
    SELECT s.follow_up_by,s.follow_up_after INTO marker,due_at
      FROM cc.device_sync_state s WHERE s.customer_id=p_customer;
  ELSE
    SELECT s.follow_up_by,s.follow_up_after INTO marker,due_at
      FROM cc.user_sync_state s WHERE s.customer_id=p_customer;
  END IF;
  IF marker IS NULL OR due_at>clock_timestamp() THEN RETURN '{"outcome":"none"}'; END IF;
  -- The locks of the request function in its order, from the principal row on (016:206-226,
  -- 020:48-63). The state row exists, so this function inserts none.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=marker FOR KEY SHARE;
  IF p_type='device' THEN
    SELECT * INTO prior FROM cc.device_sync_state WHERE customer_id=p_customer FOR UPDATE;
  ELSE
    SELECT * INTO prior FROM cc.user_sync_state WHERE customer_id=p_customer FOR UPDATE;
  END IF;
  IF NOT FOUND THEN RETURN '{"outcome":"none"}'; END IF;
  -- The scoped header of the sync that the state names locks second, as the request function does.
  IF prior.sync_id IS NOT NULL THEN
    SELECT * INTO header FROM cc.jobs j WHERE j.job_id=prior.sync_id AND j.customer_id=p_customer FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION '%',CASE p_type WHEN 'device' THEN 'The device sync expired or changed.'
        ELSE 'The user sync expired or changed.' END
        USING DETAIL=CASE p_type WHEN 'device' THEN 'device-sync-changed' ELSE 'user-sync-changed' END;
    END IF;
  END IF;
  PERFORM 1 FROM cc.application_principals p WHERE p.id=prior.sync_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  now_at:=clock_timestamp();
  -- The checks of Scope item 2, in order and after every blocking lock. Each refusal changes nothing.
  IF prior.follow_up_by IS NULL OR prior.follow_up_after>now_at THEN
    RETURN '{"outcome":"none"}';
  END IF;
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton;
  IF connection.customer_id IS DISTINCT FROM p_customer OR connection.active IS NOT TRUE THEN
    RETURN '{"outcome":"disconnected"}';
  END IF;
  SELECT * INTO principal FROM cc.application_principals p WHERE p.id=marker;
  IF principal.id IS NULL OR NOT principal.enabled OR
    NOT cc.asset_covers_domain(principal.id,principal.permission_version,action) THEN
    RETURN '{"outcome":"refused"}';
  END IF;
  IF prior.sync_id IS NOT NULL AND prior.sync_expires_at>now_at THEN
    RETURN '{"outcome":"running"}';
  END IF;
  -- The writes of the request function (016:235-249, 020:72-87), with the mark cleared in the same
  -- state write. The requester is the mark person and the generation is the connection generation.
  IF p_type='device' THEN
    INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,
      correlation_id,created_at,started_at)
    VALUES(p_id,cc.job_display_id('REF',nextval('cc.job_number_ref')),p_customer,'inventory-refresh',
      'all-devices','running',marker,connection.generation,p_correlation,now_at,now_at);
    UPDATE cc.device_sync_state SET
      failure=CASE WHEN prior.sync_id IS NOT NULL THEN 'interrupted' ELSE failure END,
      failure_requested_by=CASE WHEN prior.sync_id IS NOT NULL THEN prior.sync_actor ELSE failure_requested_by END,
      checked_at=CASE WHEN prior.sync_id IS NOT NULL THEN prior.sync_expires_at ELSE checked_at END,
      sync_id=p_id,sync_actor=marker,sync_generation=connection.generation,sync_attempt=NULL,
      sync_started_at=now_at,sync_expires_at=now_at+interval '2 minutes',correlation_id=p_correlation,
      follow_up_by=NULL,follow_up_after=NULL
    WHERE customer_id=p_customer;
  ELSE
    INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,requested_by,
      generation,correlation_id,created_at,started_at)
    VALUES(p_id,cc.job_display_id('REF',nextval('cc.job_number_ref')),p_customer,'inventory-refresh',
      'all-devices','user','running',marker,connection.generation,p_correlation,now_at,now_at);
    UPDATE cc.user_sync_state SET
      failure=CASE WHEN prior.sync_id IS NOT NULL THEN 'interrupted' ELSE failure END,
      failure_requested_by=CASE WHEN prior.sync_id IS NOT NULL THEN prior.sync_actor ELSE failure_requested_by END,
      checked_at=CASE WHEN prior.sync_id IS NOT NULL THEN prior.sync_expires_at ELSE checked_at END,
      sync_id=p_id,sync_actor=marker,sync_generation=connection.generation,sync_attempt=NULL,
      sync_started_at=now_at,sync_expires_at=now_at+interval '2 minutes',correlation_id=p_correlation,
      follow_up_by=NULL,follow_up_after=NULL
    WHERE customer_id=p_customer;
  END IF;
  -- A reserve that replaces an expired sync closes its header as interrupted, as the request does.
  IF prior.sync_id IS NOT NULL THEN PERFORM cc.close_refresh_job(prior.sync_id,'interrupted'); END IF;
  PERFORM cc.record_job_change(p_id,true);
  RETURN '{"outcome":"reserved"}';
END;
$$;

CREATE FUNCTION cc.abandon_sync_follow_up(p_customer text,p_type text,p_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE pending record; header record; now_at timestamptz;
BEGIN
  IF p_customer IS NULL OR p_type IS NULL OR p_id IS NULL THEN
    RAISE EXCEPTION 'The follow-up arguments are required.' USING ERRCODE='22023';
  END IF;
  IF p_type IS DISTINCT FROM 'device' AND p_type IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'The sync type is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock first. The state row locks next, the header second, and the
  -- clock third (016:266-286). No actor is needed: the job service holds no session.
  PERFORM pg_advisory_xact_lock(7240173008);
  IF p_type='device' THEN
    SELECT * INTO pending FROM cc.device_sync_state WHERE customer_id=p_customer FOR UPDATE;
  ELSE
    SELECT * INTO pending FROM cc.user_sync_state WHERE customer_id=p_customer FOR UPDATE;
  END IF;
  IF NOT FOUND THEN RETURN '{"outcome":"superseded"}'; END IF;
  SELECT * INTO header FROM cc.jobs j WHERE j.job_id=p_id AND j.customer_id=p_customer FOR UPDATE;
  -- A superseded call changes nothing: a missing header, another sync ID, a claimed sync, or a
  -- finished header.
  IF NOT FOUND THEN RETURN '{"outcome":"superseded"}'; END IF;
  now_at:=clock_timestamp();
  IF pending.sync_id IS DISTINCT FROM p_id OR pending.sync_attempt IS NOT NULL OR
    header.status<>'running' OR header.finished_at IS NOT NULL THEN
    RETURN '{"outcome":"superseded"}';
  END IF;
  -- The state write names the sync actor, and the closure publication references the connection row.
  -- Those rows lock here, the principal row before the connection row (016:284-286).
  PERFORM 1 FROM cc.application_principals p WHERE p.id=pending.sync_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  now_at:=clock_timestamp();
  -- The abandon of 016:287-290 and 021:70-73, with the mark restored after the five-minute delay of
  -- EC18. A newer mark person that a publish set after the reserve stays.
  IF p_type='device' THEN
    UPDATE cc.device_sync_state SET failure='orchestration-unavailable',
      failure_requested_by=sync_actor,checked_at=now_at,
      sync_id=NULL,sync_actor=NULL,sync_generation=NULL,sync_attempt=NULL,sync_expires_at=NULL,
      follow_up_by=COALESCE(follow_up_by,sync_actor),follow_up_after=now_at+interval '5 minutes'
    WHERE customer_id=p_customer;
  ELSE
    UPDATE cc.user_sync_state SET failure='orchestration-unavailable',
      failure_requested_by=sync_actor,checked_at=now_at,
      sync_id=NULL,sync_actor=NULL,sync_generation=NULL,sync_attempt=NULL,sync_expires_at=NULL,
      follow_up_by=COALESCE(follow_up_by,sync_actor),follow_up_after=now_at+interval '5 minutes'
    WHERE customer_id=p_customer;
  END IF;
  PERFORM cc.close_refresh_job(p_id,'orchestration-unavailable');
  RETURN '{"outcome":"abandoned"}';
END;
$$;

CREATE OR REPLACE FUNCTION cc.finish_device_sync(p_customer text,p_id uuid,p_attempt uuid,p_failure text,p_telemetry_failure text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE pending cc.device_sync_state; header record; now_at timestamptz; staged integer;
BEGIN
  -- Rule G (B2b round 3): a successful finish reaches the global access lock (advisory lock 7240173008)
  -- through the generation helper, so every finish takes that lock first, before any row lock. The
  -- generation call still precedes the principal KEY SHARE below.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO pending FROM cc.device_sync_state WHERE customer_id=p_customer FOR UPDATE;
  -- S1: the sync state row locks first, the header second, and the clock third (section 1.8, review F11).
  -- The header type stays dynamic here, because 016 runs before 017 creates cc.jobs.
  SELECT * INTO header FROM cc.jobs j WHERE j.job_id=p_id AND j.customer_id=p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The device sync expired or changed.' USING DETAIL='device-sync-changed';
  END IF;
  now_at:=clock_timestamp();
  IF p_id IS NULL OR p_attempt IS NULL OR pending.sync_id IS DISTINCT FROM p_id OR
    pending.sync_attempt IS DISTINCT FROM p_attempt OR pending.sync_expires_at IS NULL OR
    pending.sync_expires_at<=now_at OR header.status<>'running' OR
    header.finished_at IS NOT NULL THEN
    RAISE EXCEPTION 'The device sync expired or changed.' USING DETAIL='device-sync-changed';
  END IF;
  SELECT count(*) INTO staged FROM cc.job_targets t WHERE t.job_id=p_id;
  IF p_failure IS NULL THEN
    PERFORM cc.google_current_generation(p_customer,pending.sync_generation);
    -- The state write can name the sync actor as the telemetry failure requester. That principal row locks
    -- here, under the advisory lock of the generation helper, which every principal FOR UPDATE caller takes
    -- first (004, 007, 013), so the state write never waits on it.
    PERFORM 1 FROM cc.application_principals p WHERE p.id=pending.sync_actor FOR KEY SHARE;
    -- The removal locks every candidate row in device_id order first (section 1.8, review F11).
    -- A removed row that a refresh revives stays in the set, so the prelock covers the UPDATE (review F20).
    PERFORM 1 FROM cc.devices d WHERE d.customer_id=p_customer AND
        d.last_entity_sync<pending.sync_started_at
      ORDER BY d.device_id FOR UPDATE;
  ELSE
    -- S1 (B2b round 2, R1-F6): a failed finish reads no generation, so it holds no connection lock yet. Its
    -- state write names the failure requester, and its publication references the connection row. Those
    -- rows lock here, the principal row before the connection row, as the credential functions take them
    -- (007 cc.google_connection_actor), so no write below waits. A disconnected generation still records
    -- the failure, because this lock reads no generation.
    PERFORM 1 FROM cc.application_principals p WHERE p.id=pending.sync_actor FOR KEY SHARE;
    PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  END IF;
  -- The lease fence reads the database clock again after the device and connection locks (review F17,
  -- R1-F6).
  now_at:=clock_timestamp();
  IF pending.sync_expires_at<=now_at THEN
    RAISE EXCEPTION 'The device sync expired or changed.' USING DETAIL='device-sync-changed';
  END IF;
  IF p_failure IS NULL THEN
    -- The absence time is this finish, not the first absence. A repeated full sync moves the
    -- tombstone forward, so a held presence answer that both absences predate cannot restore the row.
    UPDATE cc.devices SET removed_at=now_at
    WHERE customer_id=p_customer AND (removed_at IS NULL OR removed_at<now_at)
      AND last_entity_sync<pending.sync_started_at;
    UPDATE cc.device_sync_state SET generation=pending.sync_generation,observed_at=now_at,
      device_count=(SELECT count(*) FROM cc.devices WHERE customer_id=p_customer AND removed_at IS NULL),
      telemetry_failure=p_telemetry_failure,
      telemetry_failure_requested_by=CASE WHEN p_telemetry_failure IS NULL THEN NULL ELSE pending.sync_actor END,
      failure=NULL,failure_requested_by=NULL
    WHERE customer_id=p_customer;
    -- E9: a successful sync that started after the mark clears it. A sync that started
    -- before the mark leaves it, and a failed finish leaves it (S1 design 3.10).
    UPDATE cc.device_sync_state SET follow_up_by=NULL,follow_up_after=NULL
    WHERE customer_id=p_customer AND follow_up_after IS NOT NULL AND
      follow_up_after<pending.sync_started_at;
    UPDATE cc.jobs SET target_count=staged,
      target_org_unit_paths=(SELECT COALESCE(array_agg(DISTINCT t.org_unit_path)
        FILTER (WHERE t.org_unit_path IS NOT NULL),'{}'::text[]) FROM cc.job_targets t WHERE t.job_id=p_id),
      succeeded=staged,status='completed',failure=NULL
    WHERE job_id=p_id;
  ELSE
    UPDATE cc.device_sync_state SET failure=p_failure,failure_requested_by=pending.sync_actor
    WHERE customer_id=p_customer;
    -- A failed finish records its observed target paths too (section 1.2, review F13).
    UPDATE cc.jobs SET target_count=staged,
      target_org_unit_paths=(SELECT COALESCE(array_agg(DISTINCT t.org_unit_path)
        FILTER (WHERE t.org_unit_path IS NOT NULL),'{}'::text[]) FROM cc.job_targets t WHERE t.job_id=p_id),
      status='failed',failure=p_failure WHERE job_id=p_id;
  END IF;
  UPDATE cc.device_sync_state SET checked_at=now_at,sync_id=NULL,sync_actor=NULL,sync_generation=NULL,
    sync_attempt=NULL,sync_expires_at=NULL
  WHERE customer_id=p_customer;
  UPDATE cc.jobs SET finished_at=now_at WHERE job_id=p_id;
  PERFORM cc.record_job_change(p_id,true);
  RETURN cc.device_sync_projection(p_customer);
END;
$$;

CREATE OR REPLACE FUNCTION cc.finish_user_sync(p_customer text,p_id uuid,p_attempt uuid,p_failure text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE pending cc.user_sync_state; header record; now_at timestamptz; staged integer;
BEGIN
  -- Rule G: a successful finish reaches the global access lock through the generation helper, so every
  -- finish takes that lock first, before any row lock.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO pending FROM cc.user_sync_state WHERE customer_id=p_customer FOR UPDATE;
  -- S1: the sync state row locks first, the header second, and the clock third.
  SELECT * INTO header FROM cc.jobs j WHERE j.job_id=p_id AND j.customer_id=p_customer FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The user sync expired or changed.' USING DETAIL='user-sync-changed';
  END IF;
  now_at:=clock_timestamp();
  IF p_id IS NULL OR p_attempt IS NULL OR pending.sync_id IS DISTINCT FROM p_id OR
    pending.sync_attempt IS DISTINCT FROM p_attempt OR pending.sync_expires_at IS NULL OR
    pending.sync_expires_at<=now_at OR header.status<>'running' OR
    header.finished_at IS NOT NULL THEN
    RAISE EXCEPTION 'The user sync expired or changed.' USING DETAIL='user-sync-changed';
  END IF;
  SELECT count(*) INTO staged FROM cc.job_targets t WHERE t.job_id=p_id;
  IF p_failure IS NULL THEN
    PERFORM cc.google_current_generation(p_customer,pending.sync_generation);
    -- The state write names the sync actor as the failure requester. That principal row locks here.
    PERFORM 1 FROM cc.application_principals p WHERE p.id=pending.sync_actor FOR KEY SHARE;
    -- The removal locks every candidate row in user_id order first.
    PERFORM 1 FROM cc.users u WHERE u.customer_id=p_customer AND
        u.last_entity_sync<pending.sync_started_at
      ORDER BY u.user_id FOR UPDATE;
  ELSE
    -- S1: a failed finish reads no generation, so it holds no connection lock yet. Its state write names
    -- the failure requester, and its publication references the connection row.
    PERFORM 1 FROM cc.application_principals p WHERE p.id=pending.sync_actor FOR KEY SHARE;
    PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  END IF;
  -- The lease fence reads the database clock again after the user and connection locks.
  now_at:=clock_timestamp();
  IF pending.sync_expires_at<=now_at THEN
    RAISE EXCEPTION 'The user sync expired or changed.' USING DETAIL='user-sync-changed';
  END IF;
  IF p_failure IS NULL THEN
    -- The removal shares the finish clock with the state's checked_at, so the Redis cleanup page
    -- finds exactly the users of this sync (device model, 016). A user that an earlier absence
    -- already removed moves to this observation, so the fence holds the newest absence (R3a).
    UPDATE cc.users SET removed_at=now_at
    WHERE customer_id=p_customer AND last_entity_sync<pending.sync_started_at
      AND (removed_at IS NULL OR removed_at<now_at);
    UPDATE cc.user_sync_state SET generation=pending.sync_generation,observed_at=now_at,
      user_count=(SELECT count(*) FROM cc.users WHERE customer_id=p_customer AND removed_at IS NULL),
      failure=NULL,failure_requested_by=NULL
    WHERE customer_id=p_customer;
    -- E9: a successful sync that started after the mark clears it. A sync that started
    -- before the mark leaves it, and a failed finish leaves it (S1 design 3.10).
    UPDATE cc.user_sync_state SET follow_up_by=NULL,follow_up_after=NULL
    WHERE customer_id=p_customer AND follow_up_after IS NOT NULL AND
      follow_up_after<pending.sync_started_at;
    UPDATE cc.jobs SET target_count=staged,
      target_org_unit_paths=(SELECT COALESCE(array_agg(DISTINCT t.org_unit_path)
        FILTER (WHERE t.org_unit_path IS NOT NULL),'{}'::text[]) FROM cc.job_targets t WHERE t.job_id=p_id),
      succeeded=staged,status='completed',failure=NULL
    WHERE job_id=p_id;
  ELSE
    UPDATE cc.user_sync_state SET failure=p_failure,failure_requested_by=pending.sync_actor
    WHERE customer_id=p_customer;
    UPDATE cc.jobs SET target_count=staged,
      target_org_unit_paths=(SELECT COALESCE(array_agg(DISTINCT t.org_unit_path)
        FILTER (WHERE t.org_unit_path IS NOT NULL),'{}'::text[]) FROM cc.job_targets t WHERE t.job_id=p_id),
      status='failed',failure=p_failure WHERE job_id=p_id;
  END IF;
  UPDATE cc.user_sync_state SET checked_at=now_at,sync_id=NULL,sync_actor=NULL,sync_generation=NULL,
    sync_attempt=NULL,sync_expires_at=NULL
  WHERE customer_id=p_customer;
  UPDATE cc.jobs SET finished_at=now_at WHERE job_id=p_id;
  PERFORM cc.record_job_change(p_id,true);
  RETURN cc.user_sync_projection(p_customer);
END;
$$;

-- The two new functions stay private to their SECURITY DEFINER callers. The runtime role takes its
-- two EXECUTE grants from deployment/postgres/index.mjs, and no other role calls them.
REVOKE ALL ON FUNCTION cc.reserve_sync_follow_up(text,text,uuid,uuid),
  cc.abandon_sync_follow_up(text,text,uuid) FROM PUBLIC;

-- Section 12: the access saves of OU design 7.5 (B17 to B20, E2 to E4).
-- Every save takes the global access lock and checks the actor first, through cc.invitation_actor
-- (004-application-invitations.sql:23-34, OU design :238). Every refusal runs before the first
-- write, so it changes no row, writes no receipt, and writes no event. A successful save writes one
-- receipt and one event in its transaction, and recomputes each affected principal (B17).

-- The three record answers of scope item 8. The permissions hold the catalog order.
CREATE FUNCTION cc.access_role_answer(p_role uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object('roleId',r.role_id,'name',r.name,'builtin',r.builtin,
    'revision',r.revision,
    'permissions',COALESCE((SELECT jsonb_agg(ra.action ORDER BY array_position(
      ARRAY['devices:read','devices:write','devices:deprovision','devices:bulk-actions',
        'devices:commands','devices:wipe','devices:status','devices:export','users:read',
        'users:schema-manage','users:write','users:bulk-actions','jobs:read','jobs:manage']::text[],
      ra.action))
      FROM cc.access_role_actions ra WHERE ra.role_id=r.role_id),'[]'::jsonb))
  FROM cc.access_roles r WHERE r.role_id=p_role;
$$;

CREATE FUNCTION cc.access_collection_answer(p_collection uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object('collectionId',c.collection_id,'name',c.name,'revision',c.revision,
    'entries',COALESCE((SELECT jsonb_agg(jsonb_build_object('orgUnitId',e.org_unit_id,
      'includeDescendants',e.include_descendants,'lastKnownPath',e.last_known_path)
      ORDER BY e.org_unit_id)
      FROM cc.org_unit_collection_entries e WHERE e.collection_id=c.collection_id),'[]'::jsonb))
  FROM cc.org_unit_collections c WHERE c.collection_id=p_collection;
$$;

CREATE FUNCTION cc.access_assignment_answer(p_assignment uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object('assignmentId',a.assignment_id,'principalId',a.principal_id,
    'roleId',a.role_id,'collectionId',a.collection_id)
  FROM cc.access_assignments a WHERE a.assignment_id=p_assignment;
$$;

-- The entry list of scope item 3 row 6: objects with exactly orgUnitId (EC6) and a boolean
-- includeDescendants, one entry per OrgUnit, and at least one entry (default 11).
CREATE FUNCTION cc.check_collection_entries(p_entries jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF p_entries IS NULL OR jsonb_typeof(p_entries)<>'array' THEN
    RAISE EXCEPTION 'The collection entries are invalid.' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_entries) e WHERE
    CASE WHEN jsonb_typeof(e.value)<>'object' THEN true ELSE
      (e.value-ARRAY['orgUnitId','includeDescendants'])<>'{}'::jsonb OR
      jsonb_typeof(e.value->'orgUnitId') IS DISTINCT FROM 'string' OR
      COALESCE(e.value->>'orgUnitId' !~ '^[A-Za-z0-9:_-]{1,128}$',true) OR
      jsonb_typeof(e.value->'includeDescendants') IS DISTINCT FROM 'boolean'
    END) THEN
    RAISE EXCEPTION 'The collection entries are invalid.' USING ERRCODE='22023';
  END IF;
  IF (SELECT count(DISTINCT e.value->>'orgUnitId') FROM jsonb_array_elements(p_entries) e)
      <>jsonb_array_length(p_entries) THEN
    RAISE EXCEPTION 'The collection entries are invalid.' USING ERRCODE='22023';
  END IF;
  IF jsonb_array_length(p_entries)=0 THEN
    RAISE EXCEPTION 'A collection needs an OrgUnit.'
      USING ERRCODE='22023',DETAIL='collection-empty';
  END IF;
END;
$$;

-- An entry names a current unit of the collection customer, unless the saved collection holds it
-- already, so a missing entry keeps its last known path (default 10). Without a connection no
-- entry names a current unit, so each entry answers entry-unknown.
CREATE FUNCTION cc.check_collection_units(p_entries jsonb,p_customer text,p_collection uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF p_customer IS NULL OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_entries) e
    WHERE NOT EXISTS(SELECT 1 FROM cc.org_units u
        WHERE u.customer_id=p_customer AND u.org_unit_id=e.value->>'orgUnitId')
      AND NOT EXISTS(SELECT 1 FROM cc.org_unit_collection_entries saved_entry
        WHERE saved_entry.collection_id=p_collection AND
          saved_entry.org_unit_id=e.value->>'orgUnitId')) THEN
    RAISE EXCEPTION 'The entry names no current OrgUnit.'
      USING ERRCODE='22023',DETAIL='entry-unknown';
  END IF;
END;
$$;

-- The one receipt and the one event of a successful save (B17, scope item 7). The answer reuses
-- the receipt ID.
CREATE FUNCTION cc.record_access_change(p_actor uuid,p_correlation uuid,p_subject text,
  p_subject_id uuid,p_previous jsonb,p_next jsonb,p_affected uuid[],p_event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE receipt uuid:=gen_random_uuid();
BEGIN
  INSERT INTO cc.access_definition_changes(id,actor_id,correlation_id,subject,subject_id,previous,
    next,affected_principals)
    VALUES(receipt,p_actor,p_correlation,p_subject,p_subject_id,p_previous,p_next,
      COALESCE(p_affected,'{}'::uuid[]));
  INSERT INTO cc.security_events(id,actor_id,event,correlation_id,target_id,resource_scope)
    VALUES(gen_random_uuid(),p_actor,p_event,p_correlation,p_subject_id,'{"kind":"platform"}');
  RETURN receipt;
END;
$$;

CREATE FUNCTION cc.create_access_role(p_actor uuid,p_version integer,p_name text,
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
  IF EXISTS(SELECT 1 FROM cc.access_roles r WHERE lower(r.name)=lower(p_name)) THEN
    RAISE EXCEPTION 'The name is taken.' USING DETAIL='name-taken';
  END IF;
  -- Guard L1: the role count includes the two built-in roles (E4).
  IF (SELECT count(*) FROM cc.access_roles)>=200 THEN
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

CREATE FUNCTION cc.save_access_role(p_actor uuid,p_version integer,p_role uuid,p_expected integer,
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
  SELECT * INTO v_role FROM cc.access_roles r WHERE r.role_id=p_role FOR UPDATE;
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
    WHERE lower(r.name)=lower(p_name) AND r.role_id<>p_role) THEN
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
    INTO v_affected FROM cc.access_assignments a WHERE a.role_id=p_role;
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

CREATE FUNCTION cc.delete_access_role(p_actor uuid,p_version integer,p_role uuid,
  p_expected integer,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE v_role cc.access_roles; v_previous jsonb; v_count integer; v_receipt uuid;
BEGIN
  PERFORM cc.invitation_actor(p_actor,p_version,'platform-users:manage');
  IF p_correlation IS NULL THEN
    RAISE EXCEPTION 'The correlation identifier is required.' USING ERRCODE='22023';
  END IF;
  -- Guard G3: an unknown role answers SQL NULL.
  SELECT * INTO v_role FROM cc.access_roles r WHERE r.role_id=p_role FOR UPDATE;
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
  SELECT count(*) INTO v_count FROM cc.access_assignments a WHERE a.role_id=p_role;
  IF v_count>0 THEN
    RAISE EXCEPTION 'The role is in use.' USING DETAIL='in-use',HINT=v_count::text;
  END IF;
  v_previous:=cc.access_role_answer(p_role);
  DELETE FROM cc.access_roles r WHERE r.role_id=p_role;
  v_receipt:=cc.record_access_change(p_actor,p_correlation,'role',p_role,v_previous,NULL,
    '{}'::uuid[],'role-changed');
  RETURN jsonb_build_object('receiptId',v_receipt,'correlationId',p_correlation,
    'affectedPrincipals',0);
END;
$$;

CREATE FUNCTION cc.create_org_unit_collection(p_actor uuid,p_version integer,p_name text,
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
    WHERE c.customer_id=v_customer AND lower(c.name)=lower(p_name)) THEN
    RAISE EXCEPTION 'The name is taken.' USING DETAIL='name-taken';
  END IF;
  -- Guard L1: 500 collections of the customer and 500 entries (E4).
  IF (SELECT count(*) FROM cc.org_unit_collections c WHERE c.customer_id=v_customer)>=500 OR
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

CREATE FUNCTION cc.save_org_unit_collection(p_actor uuid,p_version integer,p_collection uuid,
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
    FOR UPDATE;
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
      c.collection_id<>p_collection) THEN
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
    INTO v_affected FROM cc.access_assignments a WHERE a.collection_id=p_collection;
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

CREATE FUNCTION cc.delete_org_unit_collection(p_actor uuid,p_version integer,p_collection uuid,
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
    FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Guard V1: the stored revision (E2).
  IF p_expected IS DISTINCT FROM v_collection.revision THEN
    RAISE EXCEPTION 'The definition changed.' USING DETAIL='revision-changed';
  END IF;
  -- Guard B19: an assigned collection is never deleted, and the count reaches the hint.
  SELECT count(*) INTO v_count FROM cc.access_assignments a WHERE a.collection_id=p_collection;
  IF v_count>0 THEN
    RAISE EXCEPTION 'The collection is in use.' USING DETAIL='in-use',HINT=v_count::text;
  END IF;
  v_previous:=cc.access_collection_answer(p_collection);
  DELETE FROM cc.org_unit_collections c WHERE c.collection_id=p_collection;
  v_receipt:=cc.record_access_change(p_actor,p_correlation,'collection',p_collection,v_previous,
    NULL,'{}'::uuid[],'collection-changed');
  RETURN jsonb_build_object('receiptId',v_receipt,'correlationId',p_correlation,
    'affectedPrincipals',0);
END;
$$;

CREATE FUNCTION cc.create_access_assignment(p_actor uuid,p_version integer,p_principal uuid,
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
  SELECT * INTO v_role FROM cc.access_roles r WHERE r.role_id=p_role FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_collection IS NOT NULL THEN
    SELECT * INTO v_collection FROM cc.org_unit_collections c
      WHERE c.collection_id=p_collection FOR UPDATE;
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
    a.role_id=p_role AND a.collection_id IS NOT DISTINCT FROM p_collection) THEN
    RAISE EXCEPTION 'The assignment exists.' USING DETAIL='assignment-exists';
  END IF;
  -- Guard L1: 50 assignments of one platform user (E4).
  IF (SELECT count(*) FROM cc.access_assignments a WHERE a.principal_id=p_principal)>=50 THEN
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

CREATE FUNCTION cc.delete_access_assignment(p_actor uuid,p_version integer,p_assignment uuid,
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
    FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_previous:=cc.access_assignment_answer(p_assignment);
  DELETE FROM cc.access_assignments a WHERE a.assignment_id=p_assignment;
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

-- The eight save functions take their EXECUTE grants from deployment/postgres/index.mjs. The
-- helpers stay private to their SECURITY DEFINER callers, and no role reads a receipt directly.
REVOKE ALL ON FUNCTION cc.create_access_role(uuid,integer,text,text[],uuid),
  cc.save_access_role(uuid,integer,uuid,integer,text,text[],uuid),
  cc.delete_access_role(uuid,integer,uuid,integer,uuid),
  cc.create_org_unit_collection(uuid,integer,text,jsonb,uuid),
  cc.save_org_unit_collection(uuid,integer,uuid,integer,text,jsonb,uuid),
  cc.delete_org_unit_collection(uuid,integer,uuid,integer,uuid),
  cc.create_access_assignment(uuid,integer,uuid,uuid,uuid,uuid),
  cc.delete_access_assignment(uuid,integer,uuid,uuid),
  cc.access_role_answer(uuid),cc.access_collection_answer(uuid),cc.access_assignment_answer(uuid),
  cc.check_collection_entries(jsonb),cc.check_collection_units(jsonb,text,uuid),
  cc.record_access_change(uuid,uuid,text,uuid,jsonb,jsonb,uuid[],text) FROM PUBLIC;

-- Section 13: the connection of the access routes (S1 design 3.10, E10).
-- The access reads need the connected customer and the generation, and the runtime role holds no
-- SELECT on cc.google_connection. A caller without the named platform action takes 42501 before
-- any read. The function reads no credential and writes nothing.
CREATE FUNCTION cc.access_connection(p_actor uuid,p_version integer,p_action text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('platform-users:read','platform-users:manage') THEN
    RAISE EXCEPTION 'The access action is invalid.' USING ERRCODE='22023';
  END IF;
  -- The authority check takes the global access lock first (004-application-invitations.sql:23-34).
  PERFORM cc.invitation_actor(p_actor,p_version,p_action);
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('customerId',connection.customer_id,'generation',connection.generation,
    'active',connection.active);
END;
$$;

REVOKE ALL ON FUNCTION cc.access_connection(uuid,integer,text) FROM PUBLIC;

-- Section 14: the read scope of the gated reads (S1 design 3.1 item 4, EC1).
-- The gate runs first, so each gate refusal passes unchanged: 22023 for another type, and 42501
-- with the gate text. The row carries the connection customer and generation, the coverage of the
-- read action, the stored scope revision, and the domain answer of the principal.
CREATE FUNCTION cc.entity_read_scope(p_actor uuid,p_version integer,p_type text)
RETURNS TABLE(customer_id text,generation integer,coverage text,scope_revision integer,covers_domain boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE v_connection cc.google_connection; v_action text; v_coverage text;
BEGIN
  v_connection:=cc.entity_job_reader(p_actor,p_version,p_type);
  v_action:=CASE p_type WHEN 'device' THEN 'devices:read' ELSE 'users:read' END;
  v_coverage:=cc.asset_coverage(p_actor,p_version,v_action);
  RETURN QUERY SELECT v_connection.customer_id,v_connection.generation,v_coverage,
    (SELECT p.scope_revision FROM cc.application_principals p WHERE p.id=p_actor),
    cc.asset_covers_domain(p_actor,p_version,v_action);
END;
$$;
REVOKE ALL ON FUNCTION cc.entity_read_scope(uuid,integer,text) FROM PUBLIC;
-- Section 15: the read scope switch (S1 design 3.1 to 3.3, 3.6, 3.7).
-- The gate answers coverage for the read action, and the four domain sync functions refuse a
-- scope without whole-domain coverage. The selection refresh job keeps the IDs inside the scope,
-- the three other gates admit coverage, and the holder counts follow the users:read scope.
-- Every replacement keeps its signature and its grant. Only the two new overloads are private.
CREATE OR REPLACE FUNCTION cc.entity_job_reader(p_actor uuid,p_version integer,p_type text) RETURNS cc.google_connection
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; required text; refusal text; coverage text;
BEGIN
  required:=CASE p_type WHEN 'device' THEN 'devices:read' WHEN 'user' THEN 'users:read' END;
  IF required IS NULL THEN
    RAISE EXCEPTION 'The entity type is invalid.' USING ERRCODE='22023';
  END IF;
  refusal:=CASE p_type WHEN 'user' THEN 'User read authority is required.'
    ELSE 'Device read authority is required.' END;
  SELECT * INTO connection FROM cc.google_connection WHERE singleton;
  -- A missing or disabled principal refuses with the gate text. The version check follows it, so
  -- only a stale version carries the DETAIL (S1 design 3.1 item 3).
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p WHERE p.id=p_actor AND p.enabled) THEN
    RAISE EXCEPTION '%',refusal USING ERRCODE='42501';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.permission_version=p_version) THEN
    RAISE EXCEPTION '%',refusal USING ERRCODE='42501',DETAIL='permission-version';
  END IF;
  -- The coverage answer is the grant test now: an unknown action, a missing path, and a missing
  -- grant all answer null, and every answer other than all or scoped refuses (S1 design 3.1).
  coverage:=cc.asset_coverage(p_actor,p_version,required);
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
    RAISE EXCEPTION '%',refusal USING ERRCODE='42501';
  END IF;
  RETURN connection;
END;
$$;

-- The domain answer, called by the four sync functions. Only SECURITY DEFINER callers run it.
CREATE FUNCTION cc.entity_domain_reader(p_actor uuid,p_version integer,p_type text) RETURNS cc.google_connection
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; action text; refusal text;
BEGIN
  connection:=cc.entity_job_reader(p_actor,p_version,p_type);
  action:=CASE p_type WHEN 'device' THEN 'devices:read' WHEN 'user' THEN 'users:read' END;
  refusal:=CASE p_type WHEN 'user' THEN 'User read authority is required.'
    ELSE 'Device read authority is required.' END;
  -- A whole-domain refresh needs coverage that covers the domain (default 16).
  IF cc.asset_covers_domain(p_actor,p_version,action) IS NOT TRUE THEN
    RAISE EXCEPTION '%',refusal USING ERRCODE='42501',DETAIL='domain-scope-required';
  END IF;
  RETURN connection;
END;
$$;
REVOKE ALL ON FUNCTION cc.entity_domain_reader(uuid,integer,text) FROM PUBLIC;

-- The four domain sync functions, each copied from the body in force with its gate call
-- replaced. No other line changes (S1 design 3.1 table rows 2 and 3).
CREATE OR REPLACE FUNCTION cc.request_device_sync(p_actor uuid,p_version integer,p_customer text,p_generation integer,
  p_id uuid,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; prior cc.device_sync_state; header record; now_at timestamptz;
BEGIN
  connection:=cc.entity_domain_reader(p_actor,p_version,'device');
  IF connection.customer_id IS DISTINCT FROM p_customer OR connection.generation IS DISTINCT FROM p_generation OR
    connection.active IS NOT TRUE THEN
    RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
  END IF;
  IF p_id IS NULL OR p_correlation IS NULL THEN
    RAISE EXCEPTION 'The sync identifier is required.' USING ERRCODE='22023';
  END IF;
  -- An unclaimed sync expires quickly. A worker claim extends the lease while pages stage.
  -- S1 (B2b round 2): the first request of a customer creates the state row, and the customer key of that
  -- row takes the connection KEY SHARE lock. The requester principal row therefore locks before the state
  -- insert, as the credential functions take a principal row before the connection row (007
  -- cc.google_connection_actor).
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  INSERT INTO cc.device_sync_state(customer_id) VALUES(p_customer) ON CONFLICT(customer_id) DO NOTHING;
  SELECT * INTO prior FROM cc.device_sync_state WHERE customer_id=p_customer FOR UPDATE;
  -- S1: the sync state row locks first. The customer-scoped header of the sync it replaces locks second,
  -- and a missing header rejects at once (B2b round 2, R1-F2). The purge keeps the header that the state
  -- names (017 cc.purge_jobs), so an expired sync stays replaceable.
  IF prior.sync_id IS NOT NULL THEN
    SELECT * INTO header FROM cc.jobs j WHERE j.job_id=prior.sync_id AND j.customer_id=p_customer FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The device sync expired or changed.' USING DETAIL='device-sync-changed';
    END IF;
  END IF;
  -- S1 (R1-F2): the new header and the state reference the requester and the replaced sync actor, and the
  -- header and the publications reference the connection row. The actor of the replaced sync locks here.
  -- A new state row has no sync actor, and an existing state row took no connection lock at the insert
  -- above. This principal lock therefore precedes every connection lock as well. No insert or update below
  -- then waits. The clock reads after these waits, and the authority, the connection, and the replaced
  -- lease revalidate on fresh reads.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=prior.sync_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  now_at:=clock_timestamp();
  connection:=cc.entity_domain_reader(p_actor,p_version,'device');
  IF connection.customer_id IS DISTINCT FROM p_customer OR connection.generation IS DISTINCT FROM p_generation OR
    connection.active IS NOT TRUE THEN
    RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
  END IF;
  IF prior.sync_id IS NOT NULL AND prior.sync_expires_at>now_at THEN
    RAISE EXCEPTION 'A device sync is running.' USING DETAIL='device-sync-running';
  END IF;
  -- The header records every Refresh all with its requester. The sync ID is the header ID.
  INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,
    correlation_id,created_at,started_at)
  VALUES(p_id,cc.job_display_id('REF',nextval('cc.job_number_ref')),p_customer,'inventory-refresh','all-devices',
    'running',p_actor,p_generation,p_correlation,now_at,now_at);
  UPDATE cc.device_sync_state SET
    failure=CASE WHEN prior.sync_id IS NOT NULL THEN 'interrupted' ELSE failure END,
    failure_requested_by=CASE WHEN prior.sync_id IS NOT NULL THEN prior.sync_actor ELSE failure_requested_by END,
    checked_at=CASE WHEN prior.sync_id IS NOT NULL THEN prior.sync_expires_at ELSE checked_at END,
    sync_id=p_id,sync_actor=p_actor,sync_generation=p_generation,sync_attempt=NULL,
    sync_started_at=now_at,sync_expires_at=now_at+interval '2 minutes',correlation_id=p_correlation
  WHERE customer_id=p_customer;
  -- A request that replaces an expired sync closes its header as interrupted.
  IF prior.sync_id IS NOT NULL THEN PERFORM cc.close_refresh_job(prior.sync_id,'interrupted'); END IF;
  PERFORM cc.record_job_change(p_id,true);
  RETURN cc.visible_device_sync(p_actor,p_version,p_customer);
END;
$$;
CREATE OR REPLACE FUNCTION cc.abandon_device_sync(p_actor uuid,p_version integer,p_customer text,p_id uuid,p_failure text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE pending cc.device_sync_state; header record; now_at timestamptz;
BEGIN
  PERFORM cc.entity_domain_reader(p_actor,p_version,'device');
  IF p_failure IS DISTINCT FROM 'orchestration-unavailable' THEN
    RAISE EXCEPTION 'Only an undispatched sync can be abandoned.' USING ERRCODE='22023';
  END IF;
  -- S2: a null identifier never matches a state row or a header.
  IF p_customer IS NULL OR p_id IS NULL THEN
    RAISE EXCEPTION 'The sync identifier is required.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO pending FROM cc.device_sync_state WHERE customer_id=p_customer FOR UPDATE;
  -- S1: the state row locks first, the header second, and the clock third.
  -- The header type stays dynamic here, because 016 runs before 017 creates cc.jobs.
  SELECT * INTO header FROM cc.jobs j WHERE j.job_id=p_id AND j.customer_id=p_customer FOR UPDATE;
  -- S3: a superseded call changes nothing. A missing scoped header returns at once.
  IF NOT FOUND THEN
    RETURN cc.visible_device_sync(p_actor,p_version,p_customer);
  END IF;
  now_at:=clock_timestamp();
  IF pending.sync_id IS DISTINCT FROM p_id OR pending.sync_attempt IS NOT NULL OR
    header.status<>'running' OR header.finished_at IS NOT NULL THEN
    RETURN cc.visible_device_sync(p_actor,p_version,p_customer);
  END IF;
  -- S1 (B2b round 2): the state write references the failure requester, and the closure publication
  -- references the connection row. Those rows lock here, the principal row before the connection row, as
  -- the credential functions take them (007 cc.google_connection_actor), so no write below waits. The
  -- state and header locks hold every value that the fence read, and the clock reads again after these
  -- waits.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=pending.sync_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  now_at:=clock_timestamp();
  UPDATE cc.device_sync_state SET failure=p_failure,failure_requested_by=sync_actor,checked_at=now_at,
    sync_id=NULL,sync_actor=NULL,sync_generation=NULL,sync_attempt=NULL,sync_expires_at=NULL
  WHERE customer_id=p_customer;
  PERFORM cc.close_refresh_job(p_id,'orchestration-unavailable');
  RETURN cc.visible_device_sync(p_actor,p_version,p_customer);
END;
$$;
CREATE OR REPLACE FUNCTION cc.request_user_sync(p_actor uuid,p_version integer,p_customer text,p_generation integer,
  p_id uuid,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; prior cc.user_sync_state; header record; now_at timestamptz;
BEGIN
  connection:=cc.entity_domain_reader(p_actor,p_version,'user');
  IF connection.customer_id IS DISTINCT FROM p_customer OR connection.generation IS DISTINCT FROM p_generation OR
    connection.active IS NOT TRUE THEN
    RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
  END IF;
  IF p_id IS NULL OR p_correlation IS NULL THEN
    RAISE EXCEPTION 'The sync identifier is required.' USING ERRCODE='22023';
  END IF;
  -- S1 (B2b round 2): the first request of a customer creates the state row, and the customer key of that
  -- row takes the connection KEY SHARE lock. The requester principal row locks before the state insert.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  INSERT INTO cc.user_sync_state(customer_id) VALUES(p_customer) ON CONFLICT(customer_id) DO NOTHING;
  SELECT * INTO prior FROM cc.user_sync_state WHERE customer_id=p_customer FOR UPDATE;
  -- S1: the sync state row locks first. The customer-scoped header of the sync it replaces locks second,
  -- and a missing header rejects at once.
  IF prior.sync_id IS NOT NULL THEN
    SELECT * INTO header FROM cc.jobs j WHERE j.job_id=prior.sync_id AND j.customer_id=p_customer FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The user sync expired or changed.' USING DETAIL='user-sync-changed';
    END IF;
  END IF;
  -- S1: the new header references the requester and the replaced sync actor, and the header and the
  -- publications reference the connection row. The principal rows lock before the connection row.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=prior.sync_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  now_at:=clock_timestamp();
  connection:=cc.entity_domain_reader(p_actor,p_version,'user');
  IF connection.customer_id IS DISTINCT FROM p_customer OR connection.generation IS DISTINCT FROM p_generation OR
    connection.active IS NOT TRUE THEN
    RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
  END IF;
  IF prior.sync_id IS NOT NULL AND prior.sync_expires_at>now_at THEN
    RAISE EXCEPTION 'A user sync is running.' USING DETAIL='user-sync-running';
  END IF;
  -- The header records every Refresh Users with its requester. The sync ID is the header ID. The entity
  -- column routes cancellation, purge, and retention to the user state row.
  INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,requested_by,generation,
    correlation_id,created_at,started_at)
  VALUES(p_id,cc.job_display_id('REF',nextval('cc.job_number_ref')),p_customer,'inventory-refresh','all-devices',
    'user','running',p_actor,p_generation,p_correlation,now_at,now_at);
  UPDATE cc.user_sync_state SET
    failure=CASE WHEN prior.sync_id IS NOT NULL THEN 'interrupted' ELSE failure END,
    failure_requested_by=CASE WHEN prior.sync_id IS NOT NULL THEN prior.sync_actor ELSE failure_requested_by END,
    checked_at=CASE WHEN prior.sync_id IS NOT NULL THEN prior.sync_expires_at ELSE checked_at END,
    sync_id=p_id,sync_actor=p_actor,sync_generation=p_generation,sync_attempt=NULL,
    sync_started_at=now_at,sync_expires_at=now_at+interval '2 minutes',correlation_id=p_correlation
  WHERE customer_id=p_customer;
  -- A request that replaces an expired sync closes its header as interrupted.
  IF prior.sync_id IS NOT NULL THEN PERFORM cc.close_refresh_job(prior.sync_id,'interrupted'); END IF;
  PERFORM cc.record_job_change(p_id,true);
  RETURN cc.user_sync_projection(p_customer);
END;
$$;
CREATE OR REPLACE FUNCTION cc.abandon_user_sync(p_actor uuid,p_version integer,p_customer text,p_id uuid,p_failure text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE pending cc.user_sync_state; header record; now_at timestamptz;
BEGIN
  PERFORM cc.entity_domain_reader(p_actor,p_version,'user');
  -- S1: the gate reads before the locks. The abandon repeats it after the waits below, so a
  -- revocation that lands during a wait refuses the write (review round 1, R3).
  IF p_failure IS DISTINCT FROM 'orchestration-unavailable' THEN
    RAISE EXCEPTION 'Only an undispatched sync can be abandoned.' USING ERRCODE='22023';
  END IF;
  -- A null identifier never matches a state row or a header.
  IF p_customer IS NULL OR p_id IS NULL THEN
    RAISE EXCEPTION 'The sync identifier is required.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO pending FROM cc.user_sync_state WHERE customer_id=p_customer FOR UPDATE;
  -- The state row locks first, the scoped header second, and the clock third.
  SELECT * INTO header FROM cc.jobs j WHERE j.job_id=p_id AND j.customer_id=p_customer FOR UPDATE;
  -- A superseded call changes nothing. A missing scoped header returns at once.
  IF NOT FOUND THEN
    RETURN cc.visible_user_sync(p_actor,p_version,p_customer);
  END IF;
  now_at:=clock_timestamp();
  IF pending.sync_id IS DISTINCT FROM p_id OR pending.sync_attempt IS NOT NULL OR
    header.status<>'running' OR header.finished_at IS NOT NULL THEN
    RETURN cc.visible_user_sync(p_actor,p_version,p_customer);
  END IF;
  PERFORM 1 FROM cc.application_principals p WHERE p.id=pending.sync_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  now_at:=clock_timestamp();
  -- S1: the gates read again after every wait and before the writes. A revocation that committed
  -- during a wait refuses this call with 42501 (R3).
  PERFORM cc.entity_domain_reader(p_actor,p_version,'user');
  UPDATE cc.user_sync_state SET failure=p_failure,failure_requested_by=sync_actor,checked_at=now_at,
    sync_id=NULL,sync_actor=NULL,sync_generation=NULL,sync_attempt=NULL,sync_expires_at=NULL
  WHERE customer_id=p_customer;
  PERFORM cc.close_refresh_job(p_id,'orchestration-unavailable');
  RETURN cc.visible_user_sync(p_actor,p_version,p_customer);
END;
$$;

-- The selection refresh job keeps only the in-scope IDs (S1 design 3.1 table row 4).
CREATE OR REPLACE FUNCTION cc.create_entity_sync_job(p_actor uuid,p_version integer,p_customer text,p_type text,p_ids jsonb,
  p_batch_size integer,p_job uuid,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; job cc.entity_sync_jobs; now_at timestamptz;
  read_action text; coverage text; kept jsonb;
BEGIN
  connection:=cc.entity_job_reader(p_actor,p_version,p_type);
  IF connection.customer_id IS DISTINCT FROM p_customer OR connection.active IS NOT TRUE THEN
    RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
  END IF;
  IF p_job IS NULL OR p_correlation IS NULL OR jsonb_typeof(p_ids) IS DISTINCT FROM 'array' OR
    p_batch_size IS NULL OR p_batch_size NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'The job is invalid.' USING ERRCODE='22023';
  END IF;
  -- Entity IDs travel into Google request paths. Only plain identifiers enter a job.
  IF jsonb_array_length(p_ids)=0 OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_ids) e
      WHERE jsonb_typeof(e.value)<>'string' OR (e.value#>>'{}')!~'^[A-Za-z0-9_-]{1,128}$') THEN
    RAISE EXCEPTION 'The job IDs are invalid.' USING ERRCODE='22023';
  END IF;
  -- S1 (B2b round 2, class of R1-F2): the header and the detail row reference the requester and the
  -- connection row, and the publication references the connection row. Those rows lock here, the principal
  -- row before the connection row, as the credential functions take them (007 cc.google_connection_actor),
  -- so no insert below waits. The clock reads after these waits, and the authority and the connection
  -- revalidate on a fresh read. The job records the generation of that read.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  now_at:=clock_timestamp();
  connection:=cc.entity_job_reader(p_actor,p_version,p_type);
  IF connection.customer_id IS DISTINCT FROM p_customer OR connection.active IS NOT TRUE THEN
    RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
  END IF;
  -- A scoped refresh keeps the IDs whose stored row of the type and the customer lies on a
  -- scope path of the actor and the read action, in input order. An empty list refuses with the
  -- gate text (S1 design 3.1 row 4).
  read_action:=CASE p_type WHEN 'device' THEN 'devices:read' ELSE 'users:read' END;
  coverage:=cc.asset_coverage(p_actor,p_version,read_action);
  IF coverage='scoped' THEN
    SELECT COALESCE(jsonb_agg(e.value ORDER BY e.ord),'[]'::jsonb) INTO kept
    FROM jsonb_array_elements(p_ids) WITH ORDINALITY AS e(value,ord)
    WHERE EXISTS(SELECT 1 FROM cc.access_scope_paths s
      WHERE s.principal_id=p_actor AND s.action=read_action AND s.org_unit_path=
        CASE p_type WHEN 'user' THEN (SELECT u.org_unit_path FROM cc.users u
          WHERE u.customer_id=p_customer AND u.user_id=e.value#>>'{}')
        ELSE (SELECT d.org_unit_path FROM cc.devices d
          WHERE d.customer_id=p_customer AND d.device_id=e.value#>>'{}') END);
    IF jsonb_array_length(kept)=0 THEN
      RAISE EXCEPTION '%',CASE p_type WHEN 'user' THEN 'User read authority is required.'
        ELSE 'Device read authority is required.' END USING ERRCODE='42501';
    END IF;
    p_ids:=kept;
  END IF;
  -- The header lands first. The refresh detail row shares its identity.
  INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,requested_by,generation,
    target_count,correlation_id,created_at,started_at)
  VALUES(p_job,cc.job_display_id('REF',nextval('cc.job_number_ref')),p_customer,'inventory-refresh','devices',
    p_type,'running',p_actor,connection.generation,jsonb_array_length(p_ids),p_correlation,now_at,now_at);
  INSERT INTO cc.entity_sync_jobs(job_id,customer_id,entity_type,generation,ids,batch_size,batch_count,requested_by,correlation_id)
  VALUES(p_job,p_customer,p_type,connection.generation,p_ids,p_batch_size,
    ceil(jsonb_array_length(p_ids)::numeric/p_batch_size)::integer,p_actor,p_correlation)
  RETURNING * INTO job;
  -- Each requested ID records its OrgUnit path at creation (section 1.3). The entity type picks the
  -- inventory. A device ID in a user refresh has no user row, so its path stays null.
  INSERT INTO cc.job_targets(job_id,device_id,org_unit_path,observed_at)
  SELECT p_job,e.value#>>'{}',CASE p_type WHEN 'user' THEN u.org_unit_path ELSE d.org_unit_path END,now_at
  FROM jsonb_array_elements(p_ids) e
  LEFT JOIN cc.users u ON p_type='user' AND u.customer_id=p_customer AND u.user_id=e.value#>>'{}'
  LEFT JOIN cc.devices d ON p_type='device' AND d.customer_id=p_customer AND d.device_id=e.value#>>'{}';
  -- The header names the distinct target paths at creation (section 1.2).
  UPDATE cc.jobs SET target_org_unit_paths=(SELECT COALESCE(array_agg(DISTINCT t.org_unit_path)
      FILTER (WHERE t.org_unit_path IS NOT NULL),'{}'::text[]) FROM cc.job_targets t WHERE t.job_id=p_job)
  WHERE job_id=p_job;
  PERFORM cc.record_job_change(p_job,true);
  RETURN cc.entity_sync_job_projection(job);
END;
$$;

-- The three other gates admit coverage and keep their principal checks (S1 design 3.1).
CREATE OR REPLACE FUNCTION cc.job_reader(p_actor uuid,p_version integer) RETURNS cc.google_connection
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection;
  coverage_read text; coverage_manage text; coverage_devices text;
BEGIN
  SELECT * INTO connection FROM cc.google_connection WHERE singleton;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'Job read authority is required.' USING ERRCODE='42501';
  END IF;
  -- Coverage replaces the direct grant test, and the three actions stay (S1 design 3.1).
  coverage_read:=cc.asset_coverage(p_actor,p_version,'jobs:read');
  coverage_manage:=cc.asset_coverage(p_actor,p_version,'jobs:manage');
  coverage_devices:=cc.asset_coverage(p_actor,p_version,'devices:read');
  IF NOT (COALESCE(coverage_read IN ('all','scoped'),false) OR
      COALESCE(coverage_manage IN ('all','scoped'),false) OR
      COALESCE(coverage_devices IN ('all','scoped'),false)) THEN
    RAISE EXCEPTION 'Job read authority is required.' USING ERRCODE='42501';
  END IF;
  RETURN connection;
END;
$$;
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
  -- A device reader reads the facts at coverage of devices:read. A district grant passes before
  -- the first connection, because the answer is then `setup` (S1 design 3.1, EC2).
  coverage:=cc.asset_coverage(p_actor,p_version,'devices:read');
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE AND NOT (
      connection.customer_id IS NULL AND EXISTS(SELECT 1 FROM cc.application_grants g
        WHERE g.principal_id=p_actor AND g.action='devices:read' AND g.scope->>'kind'='district')) THEN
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
CREATE OR REPLACE FUNCTION cc.user_read_credential(p_actor uuid,p_version integer,p_customer text,p_generation integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; encrypted jsonb; coverage text;
BEGIN
  PERFORM pg_advisory_xact_lock(7240173008);
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'User read authority is required.' USING ERRCODE='42501';
  END IF;
  -- Coverage of users:read replaces the direct grant test (S1 design 3.1).
  coverage:=cc.asset_coverage(p_actor,p_version,'users:read');
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
    RAISE EXCEPTION 'User read authority is required.' USING ERRCODE='42501';
  END IF;
  connection:=cc.google_current_generation(p_customer,p_generation);
  SELECT envelope INTO encrypted FROM cc.google_credentials WHERE id=connection.credential_id;
  RETURN jsonb_build_object('customerId',p_customer,'generation',p_generation,
    'credentialId',connection.credential_id,'envelope',encrypted);
END;
$$;

-- The holder counts follow the users:read scope (S1 design 3.7, EC21).
CREATE FUNCTION cc.user_attribute_categories_projection(p_customer text,p_actor uuid,p_coverage text) RETURNS jsonb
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
    FROM cc.user_attribute_categories c WHERE c.customer_id=p_customer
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
REVOKE ALL ON FUNCTION cc.user_attribute_categories_projection(text,uuid,text) FROM PUBLIC;
CREATE OR REPLACE FUNCTION cc.read_user_attribute_categories(p_actor uuid,p_version integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; coverage text;
BEGIN
  connection:=cc.entity_job_reader(p_actor,p_version,'user');
  IF connection.customer_id IS NULL THEN RETURN NULL; END IF;
  -- The gate admits coverage all or scoped only, so the projection takes one of the two forms.
  coverage:=cc.asset_coverage(p_actor,p_version,'users:read');
  RETURN cc.user_attribute_categories_projection(connection.customer_id,p_actor,coverage);
END;
$$;

-- Section 16: the export scope (S1 design 3.3, OU design E12).
-- One export job, its detail row, and its frozen targets, in one transaction. The caller resolves the
-- selection in grid order and passes the device IDs as one JSON array. A person without coverage of the
-- three export actions receives no job. Otherwise the job keeps only the selected devices inside the
-- export scope, and its receipt names the count it left out. The targets stay one row per device, as at
-- the base (OU design B16: a read scope can exceed an export scope).
CREATE OR REPLACE FUNCTION cc.create_device_export_job(p_actor uuid,p_version integer,p_customer text,
  p_purpose text,p_format text,p_sort_field text,p_sort_direction text,p_columns text[],p_devices jsonb,
  p_correlation uuid,p_drive_subject text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; connection cc.google_connection; now_at timestamptz; number bigint; bad integer;
  read_coverage text; bulk_coverage text; export_coverage text; kept jsonb;
BEGIN
  p_columns:=COALESCE(p_columns,'{}'::text[]);
  -- S2: every input holds a value of its domain, or the call rejects before any lock or write.
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_correlation IS NULL OR
    p_purpose IS NULL OR p_purpose NOT IN ('edit','report') OR
    p_format IS NULL OR p_format NOT IN ('csv','sheet') OR
    (p_drive_subject IS NOT NULL AND char_length(p_drive_subject) NOT BETWEEN 3 AND 254) OR
    p_sort_field IS NULL OR p_sort_field NOT IN ('serialNumber','status','model','assetTag','annotatedUser',
      'orgUnitPath','battery','lastContact','annotatedLocation','notes','autoUpdateThrough') OR
    p_sort_direction IS NULL OR p_sort_direction NOT IN ('asc','desc') OR
    p_devices IS NULL OR jsonb_typeof(p_devices)<>'array' OR jsonb_array_length(p_devices)>50000 THEN
    RAISE EXCEPTION 'The export request is invalid.' USING ERRCODE='22023';
  END IF;
  -- A report export names its columns, and an edit export names none (design section 1).
  IF (p_purpose='report')<>(cardinality(p_columns)>0) THEN
    RAISE EXCEPTION 'The export columns are invalid.' USING ERRCODE='22023';
  END IF;
  -- A Sheet export writes the edit template and runs as one person (design section 6, ruling 1). A CSV
  -- export carries no subject.
  IF (p_format='sheet')<>(p_drive_subject IS NOT NULL) OR (p_format='sheet' AND p_purpose<>'edit') THEN
    RAISE EXCEPTION 'The export request is invalid.' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM unnest(p_columns) c WHERE c NOT IN ('serialNumber','status','model','assetTag',
      'annotatedUser','orgUnitPath','battery','lastContact','annotatedLocation','notes','autoUpdateThrough')) OR
    (SELECT count(DISTINCT c) FROM unnest(p_columns) c)<>cardinality(p_columns) THEN
    RAISE EXCEPTION 'The export columns are invalid.' USING ERRCODE='22023';
  END IF;
  -- Each target is a device ID, once, in grid order.
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_devices) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'string' OR char_length(e #>> '{}') NOT BETWEEN 1 AND 128;
  IF bad>0 OR (SELECT count(DISTINCT e #>> '{}') FROM jsonb_array_elements(p_devices) e)
      <>jsonb_array_length(p_devices) THEN
    RAISE EXCEPTION 'The export targets are invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, so the authority check and the writes hold it and an
  -- access change cannot commit between the check and the insert. The connection row locks next, before
  -- the check, so the check runs after the last blocking lock and before the first write.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO connection FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF connection.customer_id IS NULL THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  -- The principal check runs before the coverage answer, so the coverage function never raises its
  -- version text here.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- The three export actions decide the export scope (S1 design 3.3, OU design E12). Each answer is
  -- coverage all or scoped, or the caller receives no job.
  read_coverage:=cc.asset_coverage(p_actor,p_version,'devices:read');
  bulk_coverage:=cc.asset_coverage(p_actor,p_version,'devices:bulk-actions');
  export_coverage:=cc.asset_coverage(p_actor,p_version,'devices:export');
  IF read_coverage IS NULL OR read_coverage NOT IN ('all','scoped') OR
    bulk_coverage IS NULL OR bulk_coverage NOT IN ('all','scoped') OR
    export_coverage IS NULL OR export_coverage NOT IN ('all','scoped') THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- Coverage all of the three actions reaches every selected device, so the kept list is the input and
  -- the function reads no device row. Otherwise one statement keeps each selected device whose stored
  -- path lies in the scope of every action with coverage scoped, in input order. A missing device row
  -- fails each such action, and an action with coverage all adds no condition.
  IF read_coverage='all' AND bulk_coverage='all' AND export_coverage='all' THEN
    kept:=p_devices;
  ELSE
    SELECT COALESCE(jsonb_agg(e.value ORDER BY e.ordinal),'[]'::jsonb) INTO kept
    FROM jsonb_array_elements(p_devices) WITH ORDINALITY e(value,ordinal)
    WHERE (read_coverage='all' OR EXISTS(SELECT 1 FROM cc.devices d
        JOIN cc.access_scope_paths s ON s.principal_id=p_actor AND s.action='devices:read' AND
          s.org_unit_path=d.org_unit_path
        WHERE d.customer_id=p_customer AND d.device_id=e.value #>> '{}'))
      AND (bulk_coverage='all' OR EXISTS(SELECT 1 FROM cc.devices d
        JOIN cc.access_scope_paths s ON s.principal_id=p_actor AND s.action='devices:bulk-actions' AND
          s.org_unit_path=d.org_unit_path
        WHERE d.customer_id=p_customer AND d.device_id=e.value #>> '{}'))
      AND (export_coverage='all' OR EXISTS(SELECT 1 FROM cc.devices d
        JOIN cc.access_scope_paths s ON s.principal_id=p_actor AND s.action='devices:export' AND
          s.org_unit_path=d.org_unit_path
        WHERE d.customer_id=p_customer AND d.device_id=e.value #>> '{}'));
  END IF;
  now_at:=clock_timestamp();
  number:=nextval('cc.job_number_exp');
  INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,
    target_count,correlation_id)
  VALUES(gen_random_uuid(),cc.job_display_id('EXP',number),p_customer,'device-export','rows','running',
    p_actor,connection.generation,jsonb_array_length(kept),p_correlation)
  RETURNING * INTO job;
  INSERT INTO cc.device_export_jobs(job_id,purpose,format,report_columns,sort_field,sort_direction,
    drive_subject)
    VALUES(job.job_id,p_purpose,p_format,p_columns,p_sort_field,p_sort_direction,p_drive_subject);
  INSERT INTO cc.device_export_targets(job_id,ordinal,device_id)
    SELECT job.job_id,(e.ordinal-1)::integer,e.value #>> '{}'
    FROM jsonb_array_elements(kept) WITH ORDINALITY e(value,ordinal);
  PERFORM cc.record_job_change(job.job_id,true);
  RETURN jsonb_build_object('outcome','created','receipt',jsonb_build_object('jobId',job.job_id,
    'displayId',job.display_id,'status','accepted','rows',job.target_count,
    'omittedCount',jsonb_array_length(p_devices)-jsonb_array_length(kept)));
END;
$$;

-- The credential read of a Sheet export submission (design sections 1 and 6). A Sheet export needs
-- coverage of the three export actions, and `cc.device_write_credential` checks the update actions
-- instead, so the route that runs the token exchange reads the envelope through this check. The
-- credential read names no device, so it runs no path test. The caller opens the envelope, mints one
-- `drive.file` token for the person, and keeps no copy of either.
CREATE OR REPLACE FUNCTION cc.device_export_credential(p_actor uuid,p_version integer,p_customer text,
  p_generation integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; encrypted jsonb; read_coverage text; bulk_coverage text;
  export_coverage text;
BEGIN
  PERFORM pg_advisory_xact_lock(7240173008);
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'Export devices requires permission.' USING ERRCODE='42501';
  END IF;
  -- The three export actions need coverage all or scoped (S1 design 3.3, OU design E12).
  read_coverage:=cc.asset_coverage(p_actor,p_version,'devices:read');
  bulk_coverage:=cc.asset_coverage(p_actor,p_version,'devices:bulk-actions');
  export_coverage:=cc.asset_coverage(p_actor,p_version,'devices:export');
  IF read_coverage IS NULL OR read_coverage NOT IN ('all','scoped') OR
    bulk_coverage IS NULL OR bulk_coverage NOT IN ('all','scoped') OR
    export_coverage IS NULL OR export_coverage NOT IN ('all','scoped') THEN
    RAISE EXCEPTION 'Export devices requires permission.' USING ERRCODE='42501';
  END IF;
  connection:=cc.google_current_generation(p_customer,p_generation);
  SELECT envelope INTO encrypted FROM cc.google_credentials WHERE id=connection.credential_id;
  RETURN jsonb_build_object('customerId',p_customer,'generation',p_generation,
    'credentialId',connection.credential_id,'envelope',encrypted);
END;
$$;

-- Section 17: the direct asset grant refusals (S1 design 3.7, OU design Q8).
-- An asset action comes from an access assignment. The review accepts a proposed set with an
-- asset action only when the set is every action at platform scope, which keeps the Platform
-- Administrator preset. The invitation check accepts no asset action, because an invitation
-- holds at most 11 grants and never holds the full platform set.
CREATE OR REPLACE FUNCTION cc.review_platform_access(p_actor uuid,p_version integer,p_target uuid,p_target_version integer,
  p_enabled boolean,p_grants jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE current_principal jsonb; proposed_grants jsonb;
BEGIN
  PERFORM cc.invitation_actor(p_actor,p_version,'platform-users:manage');
  current_principal:=cc.platform_principal(p_target);
  IF current_principal IS NULL OR p_target_version IS NULL OR
    (current_principal->>'permissionVersion')::integer<>p_target_version OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'The principal changed. Refresh its current access.' USING DETAIL='conflict';
  END IF;
  IF NOT cc.access_grants_allowed(p_actor,p_grants) OR NOT cc.access_grants_allowed(p_actor,current_principal->'grants') THEN
    RAISE EXCEPTION 'The change exceeds current delegation authority.' USING ERRCODE='42501', DETAIL='delegation';
  END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_grants) AS g JOIN cc.asset_actions a ON a.action=g->>'action') AND NOT (
    NOT EXISTS(SELECT 1 FROM cc.application_actions a WHERE NOT EXISTS(
      SELECT 1 FROM jsonb_array_elements(p_grants) AS g WHERE g->>'action'=a.action AND g->'scope'='{"kind":"platform"}'::jsonb
    )) AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_grants) AS g WHERE g->'scope'<>'{"kind":"platform"}'::jsonb)
  ) THEN
    RAISE EXCEPTION 'Device, user, and job permissions come from access assignments.' USING ERRCODE='22023', DETAIL='asset-grant-refused';
  END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_grants) g WHERE g->'scope'->>'kind'='school' AND
    (NOT (current_principal->'grants' @> jsonb_build_array(g)) OR (p_enabled AND NOT (current_principal->>'enabled')::boolean)) AND
    cc.school_effective_ids((g->'scope'->>'schoolId')::uuid) IS NULL) THEN
    RAISE EXCEPTION 'Refresh and verify the school scope before granting access.' USING DETAIL='school-unavailable';
  END IF;
  SELECT COALESCE(jsonb_agg(g ORDER BY g->>'action',g->'scope'),'[]'::jsonb) INTO proposed_grants FROM jsonb_array_elements(p_grants) AS g;
  IF (current_principal->>'enabled')::boolean=p_enabled AND current_principal->'grants'=proposed_grants THEN
    RAISE EXCEPTION 'Select an access change before review.' USING DETAIL='unchanged';
  END IF;
  IF cc.full_platform_administrator(p_target) AND (
    NOT p_enabled OR EXISTS(SELECT 1 FROM cc.application_actions a WHERE NOT EXISTS(
      SELECT 1 FROM jsonb_array_elements(proposed_grants) AS g WHERE g->>'action'=a.action AND g->'scope'='{"kind":"platform"}'::jsonb
    ))
  ) AND NOT EXISTS(SELECT 1 FROM cc.application_principals p WHERE p.id<>p_target AND cc.full_platform_administrator(p.id)) THEN
    RAISE EXCEPTION 'Keep one enabled platform administrator.' USING ERRCODE='42501', DETAIL='last-administrator';
  END IF;
  RETURN jsonb_build_object('current',current_principal,'proposed',jsonb_build_object('enabled',p_enabled,'grants',proposed_grants),
    'actorVersion',p_version,'targetVersion',p_target_version,'schoolRevisions',cc.school_grant_revisions(proposed_grants),
    'invitationsToRevoke',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'label',label) ORDER BY id) FROM cc.application_invitations WHERE created_by=p_target AND status IN ('issued','redeeming','pending')),'[]'::jsonb));
END;
$$;

CREATE OR REPLACE FUNCTION cc.invitation_grants_allowed(p_actor uuid, p_grants jsonb) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, cc AS $$
  SELECT jsonb_typeof(p_grants)='array' AND jsonb_array_length(p_grants)<=11 AND
    (SELECT count(DISTINCT g->>'action') FROM jsonb_array_elements(p_grants) AS g)=jsonb_array_length(p_grants) AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_grants) AS g WHERE
      jsonb_typeof(g) <> 'object' OR g - ARRAY['action','scope'] <> '{}'::jsonb OR
      g->'scope' IS DISTINCT FROM '{"kind":"platform"}'::jsonb OR NOT EXISTS (
        SELECT 1 FROM cc.application_grants a
          WHERE a.principal_id=p_actor AND a.action=g->>'action' AND a.scope=g->'scope'
      ) OR EXISTS (
        SELECT 1 FROM cc.asset_actions a WHERE a.action=g->>'action'
      )
  );
$$;

-- Section 18: the user sync answer of a session change (S1 design 3.9).
-- The request answers the visible projection, so a failure of another person stays hidden.
CREATE OR REPLACE FUNCTION cc.request_user_sync(p_actor uuid,p_version integer,p_customer text,p_generation integer,
  p_id uuid,p_correlation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; prior cc.user_sync_state; header record; now_at timestamptz;
BEGIN
  connection:=cc.entity_domain_reader(p_actor,p_version,'user');
  IF connection.customer_id IS DISTINCT FROM p_customer OR connection.generation IS DISTINCT FROM p_generation OR
    connection.active IS NOT TRUE THEN
    RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
  END IF;
  IF p_id IS NULL OR p_correlation IS NULL THEN
    RAISE EXCEPTION 'The sync identifier is required.' USING ERRCODE='22023';
  END IF;
  -- S1 (B2b round 2): the first request of a customer creates the state row, and the customer key of that
  -- row takes the connection KEY SHARE lock. The requester principal row locks before the state insert.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  INSERT INTO cc.user_sync_state(customer_id) VALUES(p_customer) ON CONFLICT(customer_id) DO NOTHING;
  SELECT * INTO prior FROM cc.user_sync_state WHERE customer_id=p_customer FOR UPDATE;
  -- S1: the sync state row locks first. The customer-scoped header of the sync it replaces locks second,
  -- and a missing header rejects at once.
  IF prior.sync_id IS NOT NULL THEN
    SELECT * INTO header FROM cc.jobs j WHERE j.job_id=prior.sync_id AND j.customer_id=p_customer FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The user sync expired or changed.' USING DETAIL='user-sync-changed';
    END IF;
  END IF;
  -- S1: the new header references the requester and the replaced sync actor, and the header and the
  -- publications reference the connection row. The principal rows lock before the connection row.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=prior.sync_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  now_at:=clock_timestamp();
  connection:=cc.entity_domain_reader(p_actor,p_version,'user');
  IF connection.customer_id IS DISTINCT FROM p_customer OR connection.generation IS DISTINCT FROM p_generation OR
    connection.active IS NOT TRUE THEN
    RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
  END IF;
  IF prior.sync_id IS NOT NULL AND prior.sync_expires_at>now_at THEN
    RAISE EXCEPTION 'A user sync is running.' USING DETAIL='user-sync-running';
  END IF;
  -- The header records every Refresh Users with its requester. The sync ID is the header ID. The entity
  -- column routes cancellation, purge, and retention to the user state row.
  INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,requested_by,generation,
    correlation_id,created_at,started_at)
  VALUES(p_id,cc.job_display_id('REF',nextval('cc.job_number_ref')),p_customer,'inventory-refresh','all-devices',
    'user','running',p_actor,p_generation,p_correlation,now_at,now_at);
  UPDATE cc.user_sync_state SET
    failure=CASE WHEN prior.sync_id IS NOT NULL THEN 'interrupted' ELSE failure END,
    failure_requested_by=CASE WHEN prior.sync_id IS NOT NULL THEN prior.sync_actor ELSE failure_requested_by END,
    checked_at=CASE WHEN prior.sync_id IS NOT NULL THEN prior.sync_expires_at ELSE checked_at END,
    sync_id=p_id,sync_actor=p_actor,sync_generation=p_generation,sync_attempt=NULL,
    sync_started_at=now_at,sync_expires_at=now_at+interval '2 minutes',correlation_id=p_correlation
  WHERE customer_id=p_customer;
  -- A request that replaces an expired sync closes its header as interrupted.
  IF prior.sync_id IS NOT NULL THEN PERFORM cc.close_refresh_job(prior.sync_id,'interrupted'); END IF;
  PERFORM cc.record_job_change(p_id,true);
  RETURN cc.visible_user_sync(p_actor,p_version,p_customer);
END;
$$;
