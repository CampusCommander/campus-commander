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
      NOT (e.value ?& ARRAY['orgUnitId','name','orgUnitPath','parentOrgUnitId']) OR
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