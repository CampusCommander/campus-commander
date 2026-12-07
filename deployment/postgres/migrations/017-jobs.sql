-- The shared job objects: the job header, the targets, the publications, and the shared reads.
-- Every device write job and device file job uses them.

INSERT INTO cc.application_actions(action,scope_kinds) VALUES('devices:write',ARRAY['platform','district']),
  ('devices:bulk-actions',ARRAY['platform','district']),('jobs:read',ARRAY['platform','district']),
  ('devices:commands',ARRAY['platform','district']),('devices:wipe',ARRAY['platform','district']),
  ('devices:status',ARRAY['platform','district']),('devices:deprovision',ARRAY['platform','district']),
  ('devices:export',ARRAY['platform','district']),
  ('jobs:manage',ARRAY['platform','district']);

CREATE SEQUENCE cc.job_number_ref;

-- One header row per background job. Refresh jobs keep cc.entity_sync_jobs as their detail table.
-- A write kind names the device kind of its job: an update, a command, or a status change.
CREATE TABLE cc.jobs (
  job_id uuid PRIMARY KEY,
  display_id text NOT NULL UNIQUE CHECK(display_id ~ '^(UPD|REF|CMD|STS|EXP|IMP)-[0-9]{3,}$'),
  customer_id text NOT NULL REFERENCES cc.google_connection(customer_id),
  kind text NOT NULL CHECK(kind IN ('inventory-refresh','device-update','device-command','device-status',
    'device-export','device-import')),
  scope_kind text NOT NULL CHECK(scope_kind IN ('devices','all-devices','rows')),
  status text NOT NULL CHECK(status IN ('accepted','queued','held','running','awaiting-devices','completed',
    'completed-with-errors','failed','needs-review','cancelled')),
  requested_by uuid NOT NULL REFERENCES cc.application_principals(id),
  generation integer NOT NULL,
  target_count integer CHECK(target_count IS NULL OR target_count>=0),
  target_org_unit_paths text[],
  succeeded integer NOT NULL DEFAULT 0 CHECK(succeeded>=0),
  failed integer NOT NULL DEFAULT 0 CHECK(failed>=0),
  unknown integer NOT NULL DEFAULT 0 CHECK(unknown>=0),
  skipped integer NOT NULL DEFAULT 0 CHECK(skipped>=0),
  expired integer NOT NULL DEFAULT 0 CHECK(expired>=0),
  cancelled integer NOT NULL DEFAULT 0 CHECK(cancelled>=0),
  -- The one cancel request of section 2. A request sets both columns and it never clears them, so a
  -- repeated request keeps the first person and time.
  cancel_requested_at timestamptz,
  cancel_requested_by uuid REFERENCES cc.application_principals(id),
  -- The progress phase of an export or a validation job (design section 2). The three columns stay
  -- null for another kind, and a phase counts no total when phase_total is null.
  phase text CHECK(phase IN ('write-rows','create-sheet','prepare-download','drive-read','header-check',
    'refresh','compare','report')),
  phase_done integer CHECK(phase_done>=0),
  phase_total integer CHECK(phase_total>=0),
  failure text CHECK(failure IN ('credential-rejected','delegation-not-authorized','api-not-enabled',
    'policy-restricted','network-failure','scope-mismatch','permission-denied','quota','provider-unavailable',
    'invalid-response','wrong-customer','request-failed','key-unavailable','interrupted','orchestration-unavailable',
    'permission-changed','connection-changed','storage-unavailable','inventory-unavailable','export-too-large',
    'drive-unavailable','sheet-write-failed')),
  revision bigint NOT NULL DEFAULT 1,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  correlation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  admitted_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  CHECK(scope_kind<>'devices' OR (target_count IS NOT NULL AND target_count BETWEEN 1 AND 100000)),
  -- A rows scope holds a row count from 0 to 50,000, or null before the header check (design section 3).
  CHECK(scope_kind<>'rows' OR target_count IS NULL OR target_count BETWEEN 0 AND 50000),
  -- Only the two file kinds take a rows scope, and every job of them takes it.
  CHECK((kind IN ('device-export','device-import'))=(scope_kind='rows')),
  -- Only an export or a validation job writes a phase, and each kind holds its own phase set.
  CHECK(kind IN ('device-export','device-import') OR
    (phase IS NULL AND phase_done IS NULL AND phase_total IS NULL)),
  CHECK(phase IS NULL OR (phase_done IS NOT NULL AND (phase_total IS NULL OR phase_total>=phase_done))),
  CHECK(phase IS NULL OR (kind='device-export')=(phase IN ('write-rows','create-sheet','prepare-download'))),
  -- The stamp phase of a Sheet export counts nothing and draws no bar (design section 6).
  CHECK(phase IS DISTINCT FROM 'create-sheet' OR (phase_done=0 AND phase_total IS NULL)),
  CHECK((cancel_requested_at IS NULL)=(cancel_requested_by IS NULL)),
  CHECK(status<>'cancelled' OR cancel_requested_at IS NOT NULL)
);

CREATE INDEX jobs_recent ON cc.jobs(customer_id,created_at DESC,display_id DESC);

CREATE INDEX jobs_finished ON cc.jobs(customer_id,finished_at DESC) WHERE finished_at IS NOT NULL;

-- The refresh detail row shares the header identity. 016 defines the detail table, so 017 adds this constraint.
ALTER TABLE cc.entity_sync_jobs ADD CONSTRAINT entity_sync_jobs_header
  FOREIGN KEY(job_id) REFERENCES cc.jobs(job_id) ON DELETE CASCADE;

-- One refresh target at creation, or one staged full-sync device. The OrgUnit path stays with the target.
CREATE TABLE cc.job_targets (
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  device_id text NOT NULL CHECK(length(device_id) BETWEEN 1 AND 128),
  org_unit_path text CHECK(org_unit_path IS NULL OR length(org_unit_path)<=4096),
  observed_at timestamptz NOT NULL,
  PRIMARY KEY(job_id,device_id)
);

-- The time each person last cleared the activity attention dot.
CREATE TABLE cc.job_activity_seen (
  principal_id uuid PRIMARY KEY REFERENCES cc.application_principals(id),
  seen_at timestamptz NOT NULL
);

-- One committed job change that Redis does not carry yet. The publication outbox of section 3.6.
CREATE TABLE cc.job_publications (
  publication_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id text NOT NULL REFERENCES cc.google_connection(customer_id),
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  revision bigint NOT NULL,
  status_changed boolean NOT NULL DEFAULT false,
  device_ids jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK(jsonb_typeof(device_ids)='array' AND jsonb_array_length(device_ids)<=1000),
  removed_ids jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK(jsonb_typeof(removed_ids)='array' AND jsonb_array_length(removed_ids)<=1000),
  batch integer,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK(jsonb_array_length(device_ids)+jsonb_array_length(removed_ids)<=1000)
);

CREATE INDEX job_publications_ready ON cc.job_publications(customer_id,publication_id);

-- The display format is the prefix, a hyphen, and the number with at least three digits.
CREATE FUNCTION cc.job_display_id(p_prefix text,p_number bigint) RETURNS text
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT p_prefix||'-'||CASE WHEN p_number<1000 THEN lpad(p_number::text,3,'0') ELSE p_number::text END;
$$;

-- The visibility predicate of section 2.1. A holder of jobs:read or jobs:manage sees every job of the customer.
CREATE FUNCTION cc.job_visible(p_actor uuid,p_version integer,p_customer text,p_requested_by uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RETURN false;
  END IF;
  IF p_requested_by IS NOT NULL AND p_requested_by=p_actor THEN RETURN true; END IF;
  RETURN EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
    g.action IN ('jobs:read','jobs:manage') AND
    (g.scope='{"kind":"platform"}'::jsonb OR
    (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)));
END;
$$;

-- The sync state projection for one caller. A failure shows only to its failure requester.
CREATE FUNCTION cc.visible_device_sync(p_actor uuid,p_version integer,p_customer text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE call jsonb; state cc.device_sync_state; now_at timestamptz:=clock_timestamp(); requester uuid;
BEGIN
  SELECT * INTO state FROM cc.device_sync_state s WHERE s.customer_id=p_customer;
  call:=cc.device_sync_projection(p_customer);
  requester:=CASE WHEN state.sync_id IS NULL THEN state.failure_requested_by
    WHEN state.sync_expires_at>now_at THEN NULL ELSE state.sync_actor END;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,requester) THEN
    call:=jsonb_set(call,'{failure}','null'::jsonb);
  END IF;
  IF NOT cc.job_visible(p_actor,p_version,p_customer,state.telemetry_failure_requested_by) THEN
    call:=jsonb_set(call,'{telemetryFailure}','null'::jsonb);
  END IF;
  RETURN call;
END;
$$;

-- The publication element of one row. `batchCount` arrives with the batch columns of the header
-- (031), so 038 adds it here; a fresh database holds that definition.
CREATE FUNCTION cc.job_publication_element(j cc.jobs,p cc.job_publications) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT jsonb_build_object('publicationId',p.publication_id,'jobId',p.job_id,'displayId',j.display_id,
    'requestedBy',j.requested_by,'revision',j.revision,'statusChanged',p.status_changed,
    'deviceIds',p.device_ids,'removedIds',p.removed_ids,'batch',p.batch);
$$;

-- Every job-changing function records its change through this call, in its own transaction.
CREATE FUNCTION cc.record_job_change(p_job uuid,p_status_changed boolean DEFAULT false,
  p_device_ids jsonb DEFAULT '[]'::jsonb,p_removed_ids jsonb DEFAULT '[]'::jsonb,p_batch integer DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; publication cc.job_publications;
BEGIN
  IF jsonb_typeof(p_device_ids) IS DISTINCT FROM 'array' OR jsonb_typeof(p_removed_ids) IS DISTINCT FROM 'array' OR
    jsonb_array_length(p_device_ids)+jsonb_array_length(p_removed_ids)>1000 THEN
    RAISE EXCEPTION 'The publication devices are invalid.' USING ERRCODE='22023';
  END IF;
  UPDATE cc.jobs SET revision=revision+1,changed_at=clock_timestamp() WHERE job_id=p_job RETURNING * INTO job;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The job does not exist.' USING ERRCODE='22023';
  END IF;
  INSERT INTO cc.job_publications(customer_id,job_id,revision,status_changed,device_ids,removed_ids,batch)
    VALUES(job.customer_id,job.job_id,job.revision,p_status_changed,p_device_ids,p_removed_ids,p_batch)
    RETURNING * INTO publication;
  RETURN cc.job_publication_element(job,publication);
END;
$$;

-- The relay reads every progress-only row, every refresh row, and every other row older than five seconds.
CREATE FUNCTION cc.read_job_publications(p_customer text,p_limit integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT COALESCE(jsonb_agg(cc.job_publication_element(j,p) ORDER BY p.publication_id),'[]'::jsonb)
  FROM (SELECT p.* FROM cc.job_publications p JOIN cc.jobs j ON j.job_id=p.job_id
    WHERE p.customer_id=p_customer AND (j.kind='inventory-refresh' OR
      (NOT p.status_changed AND jsonb_array_length(p.device_ids)=0 AND jsonb_array_length(p.removed_ids)=0) OR
      p.created_at<clock_timestamp()-interval '5 seconds')
    ORDER BY p.publication_id LIMIT LEAST(GREATEST(p_limit,1),500)) picked
  JOIN cc.jobs j ON j.job_id=picked.job_id JOIN cc.job_publications p ON p.publication_id=picked.publication_id;
$$;

CREATE FUNCTION cc.complete_job_publications(p_customer text,p_ids jsonb) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE removed integer;
BEGIN
  IF jsonb_typeof(p_ids) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'The publication list is invalid.' USING ERRCODE='22023';
  END IF;
  DELETE FROM cc.job_publications WHERE customer_id=p_customer
    AND publication_id IN (SELECT (e.value)::bigint FROM jsonb_array_elements(p_ids) e);
  GET DIAGNOSTICS removed=ROW_COUNT;
  RETURN removed;
END;
$$;

-- A refresh header that ends without its live sync lease ends as failed, or as cancelled when it holds a
-- cancel request (section 2). A cancelled header keeps its failure.
-- A full-sync closure records the targets it observed before its one publication (section 1.2, review F19).
CREATE FUNCTION cc.close_refresh_job(p_job uuid,p_failure text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  UPDATE cc.jobs SET status=CASE WHEN cancel_requested_at IS NULL THEN 'failed' ELSE 'cancelled' END,
    failure=COALESCE(failure,p_failure),
    finished_at=COALESCE(finished_at,clock_timestamp()),
    target_count=CASE WHEN scope_kind='all-devices'
      THEN (SELECT count(*) FROM cc.job_targets t WHERE t.job_id=p_job) ELSE target_count END,
    succeeded=CASE WHEN scope_kind='all-devices'
      THEN (SELECT count(*) FROM cc.job_targets t WHERE t.job_id=p_job) ELSE succeeded END,
    -- A selected-device refresh counts the devices of every batch that recorded nothing as cancelled
    -- (section 2). A full sync knows no total, so its cancelled count stays 0.
    cancelled=CASE WHEN cancel_requested_at IS NOT NULL AND scope_kind='devices'
      THEN (SELECT COALESCE(sum(LEAST(u.batch_size,jsonb_array_length(u.ids)-g.batch*u.batch_size)),0)
        FROM cc.entity_sync_jobs u,generate_series(0,u.batch_count-1) g(batch)
        WHERE u.job_id=p_job AND NOT EXISTS(SELECT 1 FROM cc.entity_sync_batches b
          WHERE b.job_id=u.job_id AND b.batch=g.batch))
      ELSE cancelled END,
    target_org_unit_paths=CASE WHEN scope_kind='all-devices'
      THEN (SELECT COALESCE(array_agg(DISTINCT t.org_unit_path ORDER BY t.org_unit_path)
        FILTER (WHERE t.org_unit_path IS NOT NULL),'{}'::text[]) FROM cc.job_targets t WHERE t.job_id=p_job)
      ELSE target_org_unit_paths END
  WHERE job_id=p_job AND finished_at IS NULL;
  IF FOUND THEN PERFORM cc.record_job_change(p_job,true); END IF;
END;
$$;

-- The cancel request of one header, without a lock (section 2). Every runner reads it in a 30-second tick
-- (section 3). A missing job, or one of another customer, answers false.
CREATE FUNCTION cc.job_cancel_requested(p_customer text,p_job uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT EXISTS(SELECT 1 FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer AND
    j.cancel_requested_at IS NOT NULL);
$$;

-- The audit row of one Execute names its import job (design section 7 step 12). This file owns the
-- later grant of the event enumeration of 008.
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
  'job-cancel-requested','device-import-executed','drive-settings-changed'
));

-- The job failure codes: the codes of the cc.jobs failure CHECK. A finish, a preparation, and the reaper
-- reject any other code before their first lock (round 3, eng-lead ruling 2). A null input yields null.
-- A Sheet export adds `drive-unavailable` and `sheet-write-failed` (Drive slice design section 6).
CREATE FUNCTION cc.job_failure_known(p_failure text) RETURNS boolean
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT p_failure IN ('credential-rejected','delegation-not-authorized','api-not-enabled','policy-restricted',
    'network-failure','scope-mismatch','permission-denied','quota','provider-unavailable','invalid-response',
    'wrong-customer','request-failed','key-unavailable','interrupted','orchestration-unavailable',
    'permission-changed','connection-changed','storage-unavailable','inventory-unavailable','export-too-large',
    'drive-unavailable','sheet-write-failed');
$$;

-- The purge keeps write jobs. Refresh jobs leave after seven days, previews and overlays when they lapse.
CREATE FUNCTION cc.purge_jobs(p_customer text,p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE removed integer:=0; job cc.jobs; candidate uuid; state cc.device_sync_state; now_at timestamptz;
  locked text[];
BEGIN
  -- S2: a null customer never matches a job.
  IF p_customer IS NULL THEN
    RAISE EXCEPTION 'The customer is required.' USING ERRCODE='22023';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10000 THEN
    RAISE EXCEPTION 'The purge limit is invalid.' USING ERRCODE='22023';
  END IF;
  -- S1 (B2b round 2, R1-F1): the sync state row locks once, before every header lock and every connection
  -- lock of this transaction. That includes the implicit KEY SHARE lock of each publication insert. The
  -- lock holds to the end of the transaction, so every loop below reads one stable state.
  SELECT * INTO state FROM cc.device_sync_state s WHERE s.customer_id=p_customer FOR UPDATE;
  -- Every closure publishes, and each publication references the connection row. That row locks after the
  -- state row and before the first clock read, so no closure below waits on it after its clock.
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The candidate filter reads a clock. Every closure below re-reads the clock after its header locks.
  now_at:=clock_timestamp();
  -- An ID-list refresh that stays unfinished for two hours ends as interrupted.
  -- S1: the header locks before the detail row and before the clock, as every refresh writer takes them.
  FOR candidate IN SELECT j.job_id FROM cc.jobs j WHERE j.customer_id=p_customer AND j.kind='inventory-refresh' AND
      j.scope_kind='devices' AND j.finished_at IS NULL AND j.created_at<now_at-interval '2 hours'
      ORDER BY j.job_id LOOP
    SELECT * INTO job FROM cc.jobs j WHERE j.job_id=candidate AND j.customer_id=p_customer FOR UPDATE;
    IF job.job_id IS NULL OR job.finished_at IS NOT NULL THEN CONTINUE; END IF;
    now_at:=clock_timestamp();
    IF job.status<>'running' THEN CONTINUE; END IF;
    UPDATE cc.entity_sync_jobs SET failure=COALESCE(failure,'interrupted'),finished_at=now_at
    WHERE job_id=job.job_id AND finished_at IS NULL;
    UPDATE cc.jobs SET status='failed',failure=COALESCE(failure,'interrupted'),finished_at=now_at
    WHERE job_id=job.job_id AND status='running' AND finished_at IS NULL;
    IF FOUND THEN PERFORM cc.record_job_change(job.job_id,true); END IF;
  END LOOP;
  -- A full-sync header without a live sync lease ends as interrupted. S1: the state row is already held,
  -- the header locks second, and the clock reads third. The lease check follows both locks (review F12).
  FOR candidate IN SELECT j.job_id FROM cc.jobs j LEFT JOIN cc.device_sync_state s ON s.customer_id=j.customer_id
      WHERE j.customer_id=p_customer AND j.kind='inventory-refresh' AND j.scope_kind='all-devices' AND
        j.status='running' AND (s.sync_id IS DISTINCT FROM j.job_id OR s.sync_expires_at<=now_at)
      ORDER BY j.job_id LOOP
    SELECT * INTO job FROM cc.jobs j WHERE j.job_id=candidate AND j.customer_id=p_customer FOR UPDATE;
    IF job.job_id IS NULL OR job.status<>'running' OR job.finished_at IS NOT NULL THEN CONTINUE; END IF;
    now_at:=clock_timestamp();
    IF state.sync_id=job.job_id AND state.sync_expires_at>now_at THEN CONTINUE; END IF;
    -- The closure records the targets the interrupted sync observed (section 1.2, review F19).
    UPDATE cc.jobs SET status='failed',failure=COALESCE(failure,'interrupted'),finished_at=now_at,
      target_count=(SELECT count(*) FROM cc.job_targets t WHERE t.job_id=job.job_id),
      succeeded=(SELECT count(*) FROM cc.job_targets t WHERE t.job_id=job.job_id),
      target_org_unit_paths=(SELECT COALESCE(array_agg(DISTINCT t.org_unit_path ORDER BY t.org_unit_path)
        FILTER (WHERE t.org_unit_path IS NOT NULL),'{}'::text[]) FROM cc.job_targets t WHERE t.job_id=job.job_id)
    WHERE job_id=job.job_id AND status='running' AND finished_at IS NULL;
    IF FOUND THEN PERFORM cc.record_job_change(job.job_id,true); END IF;
  END LOOP;
  now_at:=clock_timestamp();
  -- Refresh jobs leave with their detail, batch, and target rows. A write job never leaves.
  -- S1 (round 6, R6-12): the state row is already held. Every retention candidate takes its header, then
  -- the clock, and it rechecks its eligibility under those locks. The deletion itself stays allowed.
  -- R1-F2 (B2b round 2): the header that the sync state names stays. A replacement request locks and
  -- validates that header, so a purge never leaves the state naming a missing header.
  FOR candidate IN SELECT j.job_id FROM cc.jobs j WHERE j.customer_id=p_customer AND j.kind='inventory-refresh' AND
      j.finished_at IS NOT NULL AND j.finished_at<now_at-interval '7 days' AND j.job_id IS DISTINCT FROM state.sync_id
      ORDER BY j.finished_at LIMIT p_limit LOOP
    SELECT * INTO job FROM cc.jobs j WHERE j.job_id=candidate AND j.customer_id=p_customer FOR UPDATE;
    IF job.job_id IS NULL OR job.finished_at IS NULL THEN CONTINUE; END IF;
    now_at:=clock_timestamp();
    IF job.finished_at>=now_at-interval '7 days' THEN CONTINUE; END IF;
    DELETE FROM cc.jobs WHERE job_id=candidate;
    removed:=removed+1;
  END LOOP;
  -- An import line table and an export target list leave 30 days after the file job ends (design
  -- section 3). The header, the mode, and the plan state stay with the job; a write job never leaves.
  -- S1: the header locks before the clock, and the detail row locks after the header.
  now_at:=clock_timestamp();
  FOR candidate IN SELECT j.job_id FROM cc.jobs j WHERE j.customer_id=p_customer AND
      j.kind IN ('device-export','device-import') AND j.finished_at IS NOT NULL AND
      j.finished_at<now_at-interval '30 days' AND (
        EXISTS(SELECT 1 FROM cc.device_export_targets t WHERE t.job_id=j.job_id) OR
        EXISTS(SELECT 1 FROM cc.device_import_changes c WHERE c.job_id=j.job_id) OR
        EXISTS(SELECT 1 FROM cc.device_import_rejections r WHERE r.job_id=j.job_id) OR
        EXISTS(SELECT 1 FROM cc.device_import_warnings w WHERE w.job_id=j.job_id))
      ORDER BY j.finished_at,j.job_id LIMIT p_limit LOOP
    SELECT * INTO job FROM cc.jobs j WHERE j.job_id=candidate AND j.customer_id=p_customer FOR UPDATE;
    IF job.job_id IS NULL OR job.finished_at IS NULL THEN CONTINUE; END IF;
    now_at:=clock_timestamp();
    IF job.finished_at>=now_at-interval '30 days' THEN CONTINUE; END IF;
    IF job.kind='device-import' THEN
      PERFORM 1 FROM cc.device_import_jobs i WHERE i.job_id=job.job_id FOR UPDATE;
      DELETE FROM cc.device_import_changes WHERE job_id=job.job_id;
      DELETE FROM cc.device_import_rejections WHERE job_id=job.job_id;
      DELETE FROM cc.device_import_warnings WHERE job_id=job.job_id;
    ELSE
      PERFORM 1 FROM cc.device_export_jobs e WHERE e.job_id=job.job_id FOR UPDATE;
      DELETE FROM cc.device_export_targets WHERE job_id=job.job_id;
    END IF;
    removed:=removed+1;
  END LOOP;
  -- An unconfirmed preview leaves 24 hours after its expiry, with its targets.
  DELETE FROM cc.device_update_previews WHERE customer_id=p_customer AND job_id IS NULL AND
    expires_at<now_at-interval '24 hours';
  -- An expired overlay leaves. The current-value stamp stays. Section 5.8: every function that changes an
  -- overlay locks its device row first. The device rows of the expired overlays lock in device_id order,
  -- after the header and connection locks, as every overlay writer takes them. Only the overlays of the
  -- locked rows leave. An overlay without a device row has no row to lock, and it leaves as well.
  SELECT COALESCE(array_agg(l.device_id),'{}'::text[]) INTO locked FROM (
    SELECT d.device_id FROM cc.devices d WHERE d.customer_id=p_customer AND d.device_id IN (
        SELECT o.device_id FROM cc.device_write_overlays o WHERE o.customer_id=p_customer AND o.expires_at<=now_at)
      ORDER BY d.device_id FOR UPDATE) l;
  DELETE FROM cc.device_write_overlays o WHERE o.customer_id=p_customer AND o.expires_at<=now_at AND
    (o.device_id=ANY(locked) OR NOT EXISTS(SELECT 1 FROM cc.devices d WHERE d.customer_id=p_customer AND
      d.device_id=o.device_id));
  RETURN removed;
END;
$$;

-- Eng-lead ruling 1: the connected customer for a caller with jobs:read, jobs:manage, or devices:read.
-- It copies cc.entity_job_reader of 016 and accepts those actions.
CREATE FUNCTION cc.job_reader(p_actor uuid,p_version integer) RETURNS cc.google_connection
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection;
BEGIN
  SELECT * INTO connection FROM cc.google_connection WHERE singleton;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action IN ('jobs:read','jobs:manage','devices:read') AND (
      g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=connection.customer_id))) THEN
    RAISE EXCEPTION 'Job read authority is required.' USING ERRCODE='42501';
  END IF;
  RETURN connection;
END;
$$;

-- The Drive access facts of the devices dialog (Drive slice design section 1). A device reader reads
-- the Picker settings and the last `drive-files` result. The route combines them with the session
-- cause and the session subject. It calls no Google API and returns no token.
CREATE FUNCTION cc.read_google_drive_access(p_actor uuid,p_version integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; settings cc.google_drive_settings; drive jsonb;
BEGIN
  SELECT * INTO connection FROM cc.google_connection WHERE singleton;
  -- A device reader reads the facts at platform scope or at the connected customer's district. A
  -- district reader passes before the first connection, because the answer is then `setup`.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND g.action='devices:read' AND (
      g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND (connection.customer_id IS NULL OR g.scope->>'customerId'=connection.customer_id)))) THEN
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

-- Eng-lead ruling 2: store the caller's activity seen time and return it. It locks only that row.
CREATE FUNCTION cc.record_job_activity_seen(p_actor uuid,p_version integer) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE seen timestamptz;
BEGIN
  PERFORM cc.job_reader(p_actor,p_version);
  INSERT INTO cc.job_activity_seen(principal_id,seen_at) VALUES(p_actor,clock_timestamp())
    ON CONFLICT(principal_id) DO UPDATE SET seen_at=excluded.seen_at
    RETURNING seen_at INTO seen;
  RETURN seen;
END;
$$;

REVOKE ALL ON cc.jobs,
  cc.job_targets,
  cc.job_activity_seen,
  cc.job_publications
  FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.job_display_id(text,bigint),
  cc.job_visible(uuid,integer,text,uuid),
  cc.visible_device_sync(uuid,integer,text),
  cc.job_publication_element(cc.jobs,cc.job_publications),
  cc.record_job_change(uuid,boolean,jsonb,jsonb,integer),
  cc.read_job_publications(text,integer),
  cc.complete_job_publications(text,jsonb),
  cc.close_refresh_job(uuid,text),
  cc.job_failure_known(text),
  cc.purge_jobs(text,integer),
  cc.job_reader(uuid,integer),
  cc.read_google_drive_access(uuid,integer),
  cc.record_job_activity_seen(uuid,integer),
  cc.job_cancel_requested(text,uuid)
  FROM PUBLIC;
