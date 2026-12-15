-- The OrgUnit sync job type of the owner-approved job execution pattern (design 7.2 row
-- `orgUnitSync`, slice 7 card 7c1).
--
-- Eng-lead ruling of 2026-12-15 08:54: the Access Refresh keeps `platform-users:manage` as its
-- only requirement, and the device tree stale start keeps `devices:read`. One `orgUnitSync` row
-- therefore admits either action. This migration adds the nullable column `coverage_any_actions`
-- to `cc.job_type_kinds` and replaces `cc.create_job` with a body that differs from its newest
-- source (`046-export-jobs.sql:41-109`) only in the admission branch: a type with
-- `coverage_any_actions` admits the principal when ANY listed action has coverage `all` or
-- `scoped` through `cc.asset_coverage`, or when the action is outside the asset catalog and the
-- principal holds the matching platform grant (the platform-users actions are not asset actions).
-- Every other type keeps the merged rules unchanged. The job type row joins
-- `cc.job_type_kinds`; `cc.request_job_execution_cancel` is not replaced.
--
-- The listing travels in files under the job root, so no table holds a job entity ID or value. The
-- apply function refuses an older read and a changed connection before it writes, and publishes
-- through `cc.publish_org_units`. It fences every comparison to the cache baseline hash supplied
-- by the worker and keeps one metadata row per accepted job read, so a retried call after a lost
-- answer replays the original path-change decision (review round 1, R1 and R3). The column
-- `cc.org_unit_hierarchy.failure` gets no new write.
--
-- Conventions follow 039, 042, 043, and 046: SECURITY DEFINER with a fixed search path, the job
-- fence before every other data read, errors raise SQLSTATE 22023, and the access lock order is
-- the one of `cc.publish_org_units` (global access advisory lock, principal row, connection row).

-- Eng-lead ruling of 2026-12-15: one row can admit any of several actions. Existing rows leave the
-- column null and keep `coverage_action` and `start_permissions` unchanged.
ALTER TABLE cc.job_type_kinds ADD COLUMN coverage_any_actions text[]
  CHECK(coverage_any_actions IS NULL OR cardinality(coverage_any_actions)>0);

-- Ruling 1 and the eng-lead ruling of 2026-12-15. The kind, the prefix, and the entity type
-- follow the released refresh job, so the job list, the cancel, and the purge behave as they do
-- today. `coverage_any_actions` admits the Access manager (`platform-users:manage`) and the device
-- reader (`devices:read`). `start_permissions` repeats the same two actions because the merged
-- table CHECK requires a non-empty array; the replaced `cc.create_job` ignores it while
-- `coverage_any_actions` is set.
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action,coverage_any_actions)
  VALUES('orgUnitSync','inventory-refresh','device','REF','cc.job_number_ref',
    ARRAY['platform-users:manage','devices:read'],'jobs:manage',NULL,
    ARRAY['platform-users:manage','devices:read']);

-- The newest merged `cc.create_job` (046-export-jobs.sql:41-109) with the admission branch of the
-- eng-lead ruling of 2026-12-15 added ahead of the existing `coverage_action` branch. Every other
-- line is the source body.
CREATE OR REPLACE FUNCTION cc.create_job(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_type text,p_workflow text,p_target_count integer,p_target_paths text[],p_correlation uuid,
  p_installer_concurrency integer,p_action text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job_type cc.job_type_kinds; settings jsonb; connection cc.google_connection;
  created cc.jobs; number bigint; coverage text;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR p_type IS NULL OR
      p_workflow IS NULL OR p_correlation IS NULL OR p_version<1 OR
      (p_target_count IS NOT NULL AND p_target_count NOT BETWEEN 1 AND 100000) OR
      (p_target_paths IS NOT NULL AND
        (SELECT COALESCE(bool_or(t IS NULL),false) FROM unnest(p_target_paths) t)) OR
      (p_installer_concurrency IS NOT NULL AND p_installer_concurrency NOT BETWEEN 1 AND 64) OR
      (p_action IS NOT NULL AND (p_action !~ '^[a-z][a-z-]{0,63}$' OR octet_length(p_action)>64)) THEN
    RAISE EXCEPTION 'The job request is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
      DETAIL='permission-changed';
  END IF;
  SELECT * INTO job_type FROM cc.job_type_kinds t WHERE t.type=p_type;
  IF job_type.type IS NULL THEN
    RAISE EXCEPTION 'The job type is not available.' USING ERRCODE='22023',
      DETAIL='job-type-unavailable';
  END IF;
  IF job_type.coverage_any_actions IS NOT NULL THEN
    IF NOT EXISTS(
      SELECT 1 FROM unnest(job_type.coverage_any_actions) AS listed(action)
      WHERE CASE
        WHEN EXISTS(SELECT 1 FROM cc.asset_actions a WHERE a.action=listed.action) THEN
          COALESCE(cc.asset_coverage(p_actor,p_version,listed.action) IN ('all','scoped'),false)
        ELSE EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
          g.action=listed.action AND (g.scope='{"kind":"platform"}'::jsonb OR
          (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))
      END
    ) THEN
      RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
        DETAIL='permission-changed';
    END IF;
  ELSIF job_type.coverage_action IS NOT NULL THEN
    coverage:=cc.asset_coverage(p_actor,p_version,job_type.coverage_action);
    IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
      RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
        DETAIL='permission-changed';
    END IF;
  ELSIF (SELECT count(DISTINCT g.action) FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action=ANY(job_type.start_permissions) AND (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))
      <> cardinality(job_type.start_permissions) THEN
    RAISE EXCEPTION 'The principal cannot create a job.' USING ERRCODE='22023',
      DETAIL='permission-changed';
  END IF;
  SELECT * INTO connection FROM cc.google_connection c
    WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF connection.generation IS NULL THEN
    RAISE EXCEPTION 'The customer does not exist.' USING ERRCODE='22023';
  END IF;
  IF job_type.coverage_action IS NOT NULL THEN
    connection:=cc.entity_job_reader(p_actor,p_version,job_type.entity_type);
    IF connection.customer_id IS DISTINCT FROM p_customer OR connection.active IS NOT TRUE THEN
      RAISE EXCEPTION 'The Google connection changed.' USING DETAIL='connection-changed';
    END IF;
  END IF;
  settings:=cc.job_settings(p_customer,p_installer_concurrency);
  number:=nextval(job_type.number_sequence);
  INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,requested_by,
    generation,target_count,target_org_unit_paths,correlation_id,batch_size,type,workflow,
    config_path,action)
  VALUES(p_job,cc.job_display_id(job_type.display_prefix,number),p_customer,job_type.kind,
    CASE WHEN job_type.kind IN ('device-export','device-import') THEN 'rows'
      WHEN p_target_count IS NULL THEN 'all-devices' ELSE 'devices' END,job_type.entity_type,
    'accepted',p_actor,connection.generation,p_target_count,p_target_paths,p_correlation,
    (settings->>'jobBatchSize')::integer,p_type,p_workflow,p_job::text||'/jobConfig.json',p_action)
  RETURNING * INTO created;
  PERFORM cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('jobId',created.job_id,'displayId',created.display_id,
    'batchSize',created.batch_size,
    'createdAt',to_char(created.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'batchConcurrency',(settings->>'batchConcurrency')::integer);
END;
$$;

-- The baseline fingerprint of one customer's cached tree. It covers every compared unit field with
-- length prefixes, so a changed path, name, parent, addition, or removal changes the hash. The
-- apply function and the worker read query call the same function.
CREATE FUNCTION cc.org_unit_tree_fingerprint(p_customer text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT encode(sha256(convert_to(COALESCE(
    (SELECT string_agg(
        octet_length(u.org_unit_id)::text||':'||u.org_unit_id||'|'||
        octet_length(u.org_unit_path)::text||':'||u.org_unit_path||'|'||
        octet_length(u.name)::text||':'||u.name||'|'||
        CASE WHEN u.parent_org_unit_id IS NULL THEN 'n'
          ELSE 's'||octet_length(u.parent_org_unit_id)::text||':'||u.parent_org_unit_id END||';',
        '' ORDER BY u.org_unit_id)
      FROM cc.org_units u WHERE u.customer_id=p_customer),''),'UTF8')),'hex')
$$;

-- One metadata row per accepted job read: the job identity, customer, read time, baseline hash,
-- and path-change decision. No unit ID, path, or name is stored here (review round 1, R1).
CREATE TABLE cc.org_unit_sync_applies (
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL,
  customer_id text NOT NULL,
  baseline_fingerprint text NOT NULL,
  path_changed boolean NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (job_id,read_at)
);

-- Applies one complete OrgUnit tree listing through the released publish. The worker passes the
-- database read time that it stamped before the Google call and the baseline hash of the tree it
-- compared against.
--   * The fence checks the customer, the job row, and the type before every other data read.
--   * A replaced connection raises the 008 `credential-changed` refusal and writes nothing.
--   * A retried call of the same job read replays its accepted decision even after a newer read.
--   * A listing older than the stored read time changes nothing and answers applied false.
--   * A different current tree than the passed baseline answers applied false and
--     baselineChanged true, so the worker recomputes the changed fields and calls again.
--   * `pathChanged` follows the rename rule of `cc.publish_org_units`: a kept unit with another
--     path. An added unit, a removed unit, or a name change alone is no changed path.
--   * The stored read time of the hierarchy is the listing read time, not the publish time.
--   * The security event is the one `cc.refresh_org_units` records, as the job requester.
CREATE FUNCTION cc.apply_org_unit_sync(p_customer text,p_job uuid,p_units jsonb,p_read_at timestamptz,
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
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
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
    FROM cc.org_units u WHERE u.customer_id=p_customer;
  hierarchy:=cc.publish_org_units(p_customer,job.generation,p_units,job.requested_by);
  SELECT EXISTS(
    SELECT 1 FROM jsonb_each_text(before_paths) b
      JOIN cc.org_units u ON u.customer_id=p_customer AND u.org_unit_id=b.key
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
REVOKE ALL ON FUNCTION cc.org_unit_tree_fingerprint(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.apply_org_unit_sync(text,uuid,jsonb,timestamptz,text) FROM PUBLIC;
REVOKE ALL ON TABLE cc.org_unit_sync_applies FROM PUBLIC;