-- OU access S3-B2: each job records the OrgUnit paths that it reaches (S3 design section 3.8,
-- choices SC8, SC9, SC15, SC16, SC18).
--
-- 1. `cc.create_export_job` reads the kept devices, their paths, and their serial numbers in one
--    statement and passes the distinct paths to `cc.create_job`. It answers `recorded` for the
--    files of the API launch. An export with a kept device that has no row has an unknown path
--    list (NULL). An empty export also has NULL.
-- 2. `cc.sync_job_targets` answers JSON null for `paths` when any kept ID has no stored row.
-- 3. `cc.publish_org_units` rewrites the stored job paths of a hierarchy change before the upsert
--    of `cc.org_units`: each old live path becomes the new path of the same unit ID, a list that
--    holds the old path of a removed unit becomes NULL, and a path that no live unit held stays
--    unchanged. The rewrite covers every job of the customer, including saved, running, finished,
--    and soft-deleted jobs. It writes only rows that change, changes no revision, and writes no
--    publication and no job file.
-- 4. `cc.screen_job_batch_scope` answers the last stored path of a removed device or user in
--    `current_path`. `outside` is unchanged.
--
-- Lock order (S3-B2): the job rows that a publish rewrites lock after the global access lock and
-- before the connection row of `cc.google_current_generation`, in job ID order. The helper
-- `cc.lock_org_unit_job_paths` holds that lock. `cc.apply_org_unit_sync` and
-- `cc.refresh_org_units` call the helper before their own connection check, and
-- `cc.publish_org_units` calls it before its connection row, so all three functions hold the same
-- order and no caller turns the job locks into a deadlock with cancel, schedule create, or a
-- batch finish.
--
-- No backfill: the column already holds the values of every existing writer.

-- Lock the job rows that the publish rewrites and answer their new path lists as a JSONB object
-- from job ID to a text array or JSON null. Only the owner executes this helper.
CREATE FUNCTION cc.lock_org_unit_job_paths(p_customer text,p_units jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE
  changed boolean;
  renames jsonb;
  removed_paths text[];
  job_row record;
  new_paths text[];
  answer jsonb:='{}'::jsonb;
BEGIN
  IF p_customer IS NULL OR p_units IS NULL OR jsonb_typeof(p_units)<>'array' OR
      jsonb_array_length(p_units)=0 THEN
    RETURN answer;
  END IF;
  -- The hierarchy-change test of cc.publish_org_units. A name-only change and an unchanged tree
  -- rewrite nothing, so they lock no job row.
  SELECT EXISTS(SELECT 1 FROM jsonb_array_elements(p_units) e
    LEFT JOIN cc.org_units u ON u.customer_id=p_customer AND u.org_unit_id=e.value->>'orgUnitId'
      AND u.removed_at IS NULL
    WHERE u.org_unit_id IS NULL OR u.org_unit_path IS DISTINCT FROM (e.value->>'orgUnitPath') OR
      u.parent_org_unit_id IS DISTINCT FROM (e.value->>'parentOrgUnitId')) OR
    EXISTS(SELECT 1 FROM cc.org_units u WHERE u.customer_id=p_customer AND u.removed_at IS NULL AND
      NOT EXISTS(
        SELECT 1 FROM jsonb_array_elements(p_units) e WHERE e.value->>'orgUnitId'=u.org_unit_id))
  INTO changed;
  IF NOT changed THEN
    RETURN answer;
  END IF;
  -- The old live path of a kept unit whose path changes maps to its new path. A swap of two units
  -- maps both paths in the one pass.
  SELECT COALESCE(jsonb_object_agg(u.org_unit_path,e.value->>'orgUnitPath'),'{}'::jsonb)
    INTO renames
  FROM cc.org_units u
  JOIN jsonb_array_elements(p_units) e ON e.value->>'orgUnitId'=u.org_unit_id
  WHERE u.customer_id=p_customer AND u.removed_at IS NULL
    AND u.org_unit_path IS DISTINCT FROM (e.value->>'orgUnitPath');
  -- The old live path of a unit that this publish removes.
  SELECT COALESCE(array_agg(u.org_unit_path),'{}'::text[]) INTO removed_paths
  FROM cc.org_units u
  WHERE u.customer_id=p_customer AND u.removed_at IS NULL AND NOT EXISTS(
    SELECT 1 FROM jsonb_array_elements(p_units) e WHERE e.value->>'orgUnitId'=u.org_unit_id);
  -- A job row changes when its list holds an old path of a renamed or removed unit, or when it
  -- holds a repeated path. Lock the changed rows in job ID order.
  FOR job_row IN
    SELECT j.job_id,j.target_org_unit_paths
    FROM cc.jobs j
    WHERE j.customer_id=p_customer AND j.target_org_unit_paths IS NOT NULL AND (
      EXISTS(SELECT 1 FROM unnest(j.target_org_unit_paths) q(path)
        WHERE renames ? q.path OR q.path=ANY(removed_paths)) OR
      cardinality(j.target_org_unit_paths)<>
        (SELECT count(DISTINCT q.path) FROM unnest(j.target_org_unit_paths) q(path)))
    ORDER BY j.job_id
    FOR UPDATE
  LOOP
    IF EXISTS(SELECT 1 FROM unnest(job_row.target_org_unit_paths) q(path)
        WHERE q.path=ANY(removed_paths)) THEN
      answer:=answer || jsonb_build_object(job_row.job_id::text,NULL::jsonb);
    ELSE
      -- Map every path in one pass and keep the first occurrence of each path.
      SELECT COALESCE(array_agg(mapped.path ORDER BY mapped.first_ord),'{}'::text[])
        INTO new_paths
      FROM (
        SELECT COALESCE(renames->>q.path,q.path) AS path,min(q.ord) AS first_ord
        FROM unnest(job_row.target_org_unit_paths) WITH ORDINALITY q(path,ord)
        GROUP BY 1
      ) mapped;
      answer:=answer || jsonb_build_object(job_row.job_id::text,to_jsonb(new_paths));
    END IF;
  END LOOP;
  RETURN answer;
END;
$$;
REVOKE ALL ON FUNCTION cc.lock_org_unit_job_paths(text,jsonb) FROM PUBLIC;

-- S3-B2: the kept list, the target paths, and `recorded` come from one statement, so a device
-- sync that commits during the call cannot split the kept list from the paths or the serial
-- numbers. The distinct paths pass to `cc.create_job`; the list is NULL for an empty export and
-- when a kept device has no row or no path.
CREATE OR REPLACE FUNCTION cc.create_export_job(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_purpose text,p_format text,p_sort_field text,p_sort_direction text,p_columns text[],
  p_devices jsonb,p_correlation uuid,p_drive_subject text,p_installer_concurrency integer)
  RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; bad integer; read_coverage text; bulk_coverage text;
  export_coverage text; kept jsonb; kept_count integer; creation jsonb; created cc.jobs;
  target_paths text[]; recorded jsonb;
BEGIN
  p_columns:=COALESCE(p_columns,'{}'::text[]);
  -- S2: every input holds a value of its domain, or the call rejects before any lock or write.
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
    p_correlation IS NULL OR p_purpose IS NULL OR p_purpose NOT IN ('edit','report') OR
    p_format IS NULL OR p_format NOT IN ('csv','sheet') OR
    (p_drive_subject IS NOT NULL AND char_length(p_drive_subject) NOT BETWEEN 3 AND 254) OR
    p_sort_field IS NULL OR p_sort_field NOT IN ('serialNumber','status','model','assetTag',
      'annotatedUser','orgUnitPath','battery','lastContact','annotatedLocation','notes',
      'autoUpdateThrough') OR
    p_sort_direction IS NULL OR p_sort_direction NOT IN ('asc','desc') OR
    p_devices IS NULL OR jsonb_typeof(p_devices)<>'array' OR jsonb_array_length(p_devices)>50000 OR
    (p_installer_concurrency IS NOT NULL AND p_installer_concurrency NOT BETWEEN 1 AND 64) THEN
    RAISE EXCEPTION 'The export request is invalid.' USING ERRCODE='22023';
  END IF;
  -- A report export names its columns, and an edit export names none (design section 1).
  IF (p_purpose='report')<>(cardinality(p_columns)>0) THEN
    RAISE EXCEPTION 'The export columns are invalid.' USING ERRCODE='22023';
  END IF;
  -- A Sheet export writes the edit template and runs as one person (design section 6, ruling 1). A
  -- CSV export carries no subject.
  IF (p_format='sheet')<>(p_drive_subject IS NOT NULL) OR (p_format='sheet' AND p_purpose<>'edit') THEN
    RAISE EXCEPTION 'The export request is invalid.' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM unnest(p_columns) c WHERE c NOT IN ('serialNumber','status','model',
      'assetTag','annotatedUser','orgUnitPath','battery','lastContact','annotatedLocation','notes',
      'autoUpdateThrough')) OR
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
  -- access change cannot commit between the check and the insert. The connection row locks next.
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
  -- One statement keeps each selected device whose stored path lies in the scope of every action
  -- with coverage scoped, and reads the kept devices, their paths, and their serial numbers. The
  -- kept list stays in input order. A kept device without a row keeps no recorded entry and makes
  -- the target path list NULL.
  WITH found AS (
    SELECT e.value AS device_id,e.ordinal,d.device_id IS NOT NULL AS has_row,
      d.org_unit_path,d.serial_number
    FROM jsonb_array_elements(p_devices) WITH ORDINALITY e(value,ordinal)
    LEFT JOIN cc.devices d ON d.customer_id=p_customer AND d.device_id=e.value #>> '{}'
    WHERE (read_coverage='all' OR EXISTS(SELECT 1 FROM cc.access_scope_paths s
        WHERE s.principal_id=p_actor AND s.action='devices:read' AND
          s.org_unit_path=d.org_unit_path))
      AND (bulk_coverage='all' OR EXISTS(SELECT 1 FROM cc.access_scope_paths s
        WHERE s.principal_id=p_actor AND s.action='devices:bulk-actions' AND
          s.org_unit_path=d.org_unit_path))
      AND (export_coverage='all' OR EXISTS(SELECT 1 FROM cc.access_scope_paths s
        WHERE s.principal_id=p_actor AND s.action='devices:export' AND
          s.org_unit_path=d.org_unit_path))
  )
  SELECT
    COALESCE(jsonb_agg(f.device_id ORDER BY f.ordinal),'[]'::jsonb),
    CASE WHEN count(*)=0 OR bool_or(f.org_unit_path IS NULL) THEN NULL
      ELSE ARRAY(SELECT DISTINCT f2.org_unit_path FROM found f2 ORDER BY 1) END,
    COALESCE(jsonb_object_agg(f.device_id #>> '{}',
      jsonb_build_object('orgUnitPath',f.org_unit_path,'serialNumber',f.serial_number))
      FILTER (WHERE f.has_row),'{}'::jsonb)
  INTO kept,target_paths,recorded
  FROM found f;
  kept_count:=jsonb_array_length(kept);
  -- The merged `cc.create_job` holds the principal, coverage, and connection rules and writes the
  -- publication. Its target count starts at 1, so an empty kept list passes null.
  creation:=cc.create_job(p_actor,p_version,p_customer,p_job,'deviceExport','job_execution',
    NULLIF(kept_count,0),target_paths,p_correlation,p_installer_concurrency,'export-devices');
  -- An empty export keeps the `rows` scope with a zero count (design 5.6: the header row only).
  IF kept_count=0 THEN
    UPDATE cc.jobs j SET target_count=0 WHERE j.job_id=p_job;
  END IF;
  SELECT * INTO created FROM cc.jobs j WHERE j.job_id=p_job;
  RETURN jsonb_build_object('outcome','created',
    'receipt',jsonb_build_object('jobId',created.job_id,'displayId',created.display_id,
      'status','accepted','rows',created.target_count,
      'omittedCount',jsonb_array_length(p_devices)-kept_count),
    'devices',kept,
    'recorded',recorded,
    -- The API launch seam reads the three facts of the created row (never a second `cc.create_job`).
    'batchSize',(creation->>'batchSize')::integer,'createdAt',creation->>'createdAt',
    'batchConcurrency',(creation->>'batchConcurrency')::integer);
END;
$$;

-- S3-B2: a kept ID without a stored row (or with a null path) answers JSON null for `paths`, so
-- the sync job stores an unknown path list. Otherwise the distinct paths stay in path order.
CREATE OR REPLACE FUNCTION cc.sync_job_targets(p_actor uuid,p_version integer,p_customer text,p_type text,
  p_ids jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; read_action text; coverage text; kept jsonb; paths jsonb;
BEGIN
  -- The gate refuses a person without the read grant of the entity type (016 cc.entity_job_reader).
  connection:=cc.entity_job_reader(p_actor,p_version,p_type);
  IF connection.customer_id IS DISTINCT FROM p_customer OR connection.active IS NOT TRUE THEN
    -- The released function raised P0001 with this detail, and the routes answer 409
    -- `connection-changed` for that pair (review round 1, R9).
    RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
  END IF;
  IF p_ids IS NULL OR jsonb_typeof(p_ids) IS DISTINCT FROM 'array' OR jsonb_array_length(p_ids)=0 THEN
    RAISE EXCEPTION 'The job IDs are invalid.' USING ERRCODE='22023';
  END IF;
  -- Entity IDs travel into Google request paths. Only plain identifiers enter a job.
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_ids) e
      WHERE jsonb_typeof(e.value)<>'string' OR (e.value#>>'{}')!~'^[A-Za-z0-9_-]{1,128}$') THEN
    RAISE EXCEPTION 'The job IDs are invalid.' USING ERRCODE='22023';
  END IF;
  -- A scoped person keeps the IDs whose stored row of the type and the customer lies on a scope
  -- path of the read action, in input order. An empty kept list refuses with the gate text.
  read_action:=CASE p_type WHEN 'device' THEN 'devices:read' WHEN 'user' THEN 'users:read' END;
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
  -- S3-B2: the distinct paths of the kept IDs, in path order. One kept ID without a stored row or
  -- path makes the whole list null.
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_ids) e
      WHERE CASE p_type WHEN 'user' THEN
        (SELECT u.org_unit_path FROM cc.users u
          WHERE u.customer_id=p_customer AND u.user_id=e.value#>>'{}')
      ELSE
        (SELECT d.org_unit_path FROM cc.devices d
          WHERE d.customer_id=p_customer AND d.device_id=e.value#>>'{}') END IS NULL) THEN
    paths:=NULL;
  ELSE
    SELECT COALESCE(jsonb_agg(p ORDER BY p),'[]'::jsonb) INTO paths FROM (
      SELECT DISTINCT CASE p_type WHEN 'user' THEN u.org_unit_path ELSE d.org_unit_path END AS p
      FROM jsonb_array_elements(p_ids) e
      LEFT JOIN cc.users u ON p_type='user' AND u.customer_id=p_customer AND
        u.user_id=e.value#>>'{}'
      LEFT JOIN cc.devices d ON p_type='device' AND d.customer_id=p_customer AND
        d.device_id=e.value#>>'{}') found;
  END IF;
  RETURN jsonb_build_object('ids',p_ids,'paths',paths);
END;
$$;

-- S3-B2: cc.publish_org_units of 072 with the job path rewrite before the upsert of cc.org_units.
-- The helper locks the changed job rows after the access lock and before the connection row, and
-- answers their new path lists.
CREATE OR REPLACE FUNCTION cc.publish_org_units(p_customer text,p_generation integer,p_units jsonb,p_requester uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; total integer; reachable integer;
  changed boolean; next_revision integer; now_at timestamptz;
  job_paths jsonb; job_path record; job_path_list text[];
BEGIN
  IF p_requester IS NULL THEN
    RAISE EXCEPTION 'The requester is required.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock first, then the principal row, then the rewritten job rows in
  -- job ID order, then the connection row (016-device-inventory.sql:202-225; S3-B2).
  PERFORM pg_advisory_xact_lock(7240173008);
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_requester FOR KEY SHARE;
  job_paths:=cc.lock_org_unit_job_paths(p_customer,p_units);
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
  -- S3-B2: rewrite the job paths before the upsert of cc.org_units, while the old live paths
  -- exist. Only rows that change are written; no revision, publication, or job file changes.
  IF changed THEN
    FOR job_path IN SELECT key AS job_key,value AS paths FROM jsonb_each(job_paths)
      ORDER BY key::uuid LOOP
      IF job_path.paths IS NULL OR job_path.paths='null'::jsonb THEN
        UPDATE cc.jobs j SET target_org_unit_paths=NULL
          WHERE j.customer_id=p_customer AND j.job_id=job_path.job_key::uuid AND
            j.target_org_unit_paths IS NOT NULL;
      ELSE
        job_path_list:=ARRAY(SELECT jsonb_array_elements_text(job_path.paths));
        UPDATE cc.jobs j SET target_org_unit_paths=job_path_list
          WHERE j.customer_id=p_customer AND j.job_id=job_path.job_key::uuid AND
            j.target_org_unit_paths IS DISTINCT FROM job_path_list;
      END IF;
    END LOOP;
  END IF;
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

-- S3-B2: cc.apply_org_unit_sync of 072 with the job path lock before the connection row.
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
  -- The lock order of cc.publish_org_units: the principal row, then the rewritten job rows in
  -- job ID order, then the connection row (S3-B2).
  PERFORM 1 FROM cc.application_principals p WHERE p.id=job.requested_by FOR KEY SHARE;
  PERFORM cc.lock_org_unit_job_paths(p_customer,p_units);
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

-- S3-B2: cc.refresh_org_units of 039 with the job path lock after the access lock and before the
-- connection row.
CREATE OR REPLACE FUNCTION cc.refresh_org_units(p_actor uuid,p_version integer,p_customer text,p_generation integer,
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
  -- S3-B2: the job rows that the publish rewrites lock before the connection row.
  IF p_failure IS NULL THEN
    PERFORM cc.lock_org_unit_job_paths(p_customer,p_units);
  END IF;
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

-- S3-B2: cc.screen_job_batch_scope of 077. `current_path` is the current path of a live row and
-- the last stored path of a removed row. `outside` keeps every rule of 077; the case-5 test still
-- reads the live path only.
CREATE OR REPLACE FUNCTION cc.screen_job_batch_scope(p_customer text,p_execution uuid,p_items jsonb)
RETURNS TABLE(item_id text,current_path text,outside boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE execution cc.job_executions; subject cc.application_principals;
  item jsonb; id_value text; entity_value text; input_path text; destination_path text;
  action_value text; coverage_value text; current_value text; stored_value text;
  action_pathless boolean; outside_value boolean; subject_ok boolean; scheduled boolean;
  scoped_path boolean; coverage_map jsonb;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_items IS NULL OR
      jsonb_typeof(p_items)<>'array' THEN
    RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
  END IF;
  -- The customer fence runs before every other read, as the neighbor job functions do.
  SELECT e.* INTO execution FROM cc.job_executions e
    JOIN cc.jobs j ON j.job_id=e.job_id
    WHERE e.execution_id=p_execution AND j.customer_id=p_customer;
  IF execution.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  IF execution.run_subject IS NOT NULL THEN
    SELECT * INTO subject FROM cc.application_principals p WHERE p.id=execution.run_subject;
  END IF;
  scheduled:=execution.trigger='schedule';
  subject_ok:=subject.id IS NOT NULL AND subject.enabled;

  -- Validate every item before any answer, so one bad item refuses the whole call.
  FOR item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    IF jsonb_typeof(item)<>'object' THEN
      RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_typeof(item->'id') IS DISTINCT FROM 'string' OR
        char_length(COALESCE(item->>'id','')) NOT BETWEEN 1 AND 256 THEN
      RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_typeof(item->'actions') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_array_length(item->'actions')=0 OR EXISTS(
      SELECT 1 FROM jsonb_array_elements(item->'actions') a
        WHERE jsonb_typeof(a.value) IS DISTINCT FROM 'string' OR
          char_length(a.value #>> '{}') NOT BETWEEN 1 AND 128) THEN
      RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
    END IF;
    IF EXISTS(
      SELECT 1 FROM jsonb_array_elements_text(item->'actions') a(action)
        WHERE NOT EXISTS(SELECT 1 FROM cc.asset_actions known WHERE known.action=a.action)
    ) THEN
      RAISE EXCEPTION 'The action is not an asset action.' USING ERRCODE='22023';
    END IF;
    IF item ? 'entity' AND jsonb_typeof(item->'entity')<>'null' THEN
      IF jsonb_typeof(item->'entity')<>'string' OR
          (item->>'entity') NOT IN ('device','user') THEN
        RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
      END IF;
    END IF;
    -- The pathless action holds no entity. Any other action without an entity is refused.
    IF (NOT (item ? 'entity') OR jsonb_typeof(item->'entity')='null') AND EXISTS(
      SELECT 1 FROM jsonb_array_elements_text(item->'actions') a(action)
        JOIN cc.asset_actions known ON known.action=a.action
        WHERE NOT known.whole_domain
    ) THEN
      RAISE EXCEPTION 'The batch scope screen item holds no entity.' USING ERRCODE='22023';
    END IF;
    IF item ? 'path' AND jsonb_typeof(item->'path')<>'null' AND
        jsonb_typeof(item->'path')<>'string' THEN
      RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
    END IF;
    IF item ? 'destination' AND jsonb_typeof(item->'destination')<>'null' AND
        jsonb_typeof(item->'destination')<>'string' THEN
      RAISE EXCEPTION 'The batch scope screen is invalid.' USING ERRCODE='22023';
    END IF;
  END LOOP;

  coverage_map:='{}'::jsonb;
  FOR item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    id_value:=item->>'id';
    entity_value:=CASE WHEN jsonb_typeof(item->'entity')='string' THEN item->>'entity' END;
    input_path:=CASE WHEN jsonb_typeof(item->'path')='string' THEN item->>'path' END;
    destination_path:=CASE WHEN jsonb_typeof(item->'destination')='string'
      THEN item->>'destination' END;
    current_value:=NULL;
    stored_value:=NULL;
    IF entity_value='device' THEN
      SELECT d.org_unit_path INTO current_value FROM cc.devices d
        WHERE d.customer_id=p_customer AND d.device_id=id_value AND d.removed_at IS NULL;
      IF current_value IS NULL THEN
        SELECT d.org_unit_path INTO stored_value FROM cc.devices d
          WHERE d.customer_id=p_customer AND d.device_id=id_value;
      ELSE
        stored_value:=current_value;
      END IF;
    ELSIF entity_value='user' THEN
      SELECT u.org_unit_path INTO current_value FROM cc.users u
        WHERE u.customer_id=p_customer AND u.user_id=id_value AND u.removed_at IS NULL;
      IF current_value IS NULL THEN
        SELECT u.org_unit_path INTO stored_value FROM cc.users u
          WHERE u.customer_id=p_customer AND u.user_id=id_value;
      ELSE
        stored_value:=current_value;
      END IF;
    END IF;
    outside_value:=NOT subject_ok;
    scoped_path:=false;
    IF subject_ok THEN
      FOR action_value IN SELECT DISTINCT value FROM jsonb_array_elements_text(item->'actions')
      LOOP
        IF NOT (coverage_map ? action_value) THEN
          coverage_map:=coverage_map || jsonb_build_object(action_value,
            cc.asset_coverage(execution.run_subject,subject.permission_version,action_value));
        END IF;
        coverage_value:=coverage_map->>action_value;
        IF coverage_value IS NULL THEN
          -- Case 2: the subject holds no coverage of this action.
          outside_value:=true;
        ELSIF coverage_value='scoped' THEN
          SELECT known.whole_domain INTO action_pathless FROM cc.asset_actions known
            WHERE known.action=action_value;
          IF NOT action_pathless THEN
            scoped_path:=true;
            -- Case 3: the input path (start run only) needs a scope row.
            IF NOT scheduled AND (input_path IS NULL OR NOT EXISTS(
              SELECT 1 FROM cc.access_scope_paths s
                WHERE s.principal_id=execution.run_subject AND s.action=action_value AND
                  s.org_unit_path=input_path)) THEN
              outside_value:=true;
            END IF;
            -- The current path of a live row needs a scope row. A missing row takes case 5.
            IF current_value IS NOT NULL AND NOT EXISTS(
              SELECT 1 FROM cc.access_scope_paths s
                WHERE s.principal_id=execution.run_subject AND s.action=action_value AND
                  s.org_unit_path=current_value) THEN
              outside_value:=true;
            END IF;
          END IF;
        END IF;
      END LOOP;
      -- Case 4: a move destination needs a scope row for `devices:write` when the subject is
      -- scoped for it. A pathless schema item tests cases 1 and 2 only (SC21).
      IF entity_value IS NOT NULL AND destination_path IS NOT NULL THEN
        IF NOT (coverage_map ? 'devices:write') THEN
          coverage_map:=coverage_map || jsonb_build_object('devices:write',
            cc.asset_coverage(execution.run_subject,subject.permission_version,'devices:write'));
        END IF;
        IF (coverage_map->>'devices:write')='scoped' AND NOT EXISTS(
          SELECT 1 FROM cc.access_scope_paths s
            WHERE s.principal_id=execution.run_subject AND s.action='devices:write' AND
              s.org_unit_path=destination_path) THEN
          outside_value:=true;
        END IF;
      END IF;
      -- Case 5: a missing live inventory row answers outside for a scoped subject (SC6).
      IF entity_value IS NOT NULL AND current_value IS NULL AND scoped_path THEN
        outside_value:=true;
      END IF;
    END IF;
    RETURN QUERY SELECT id_value,stored_value,outside_value;
  END LOOP;
END;
$$;