-- The device write job objects: the preview tables, the update jobs, the overlays, and the write guards.
-- Every preview function of the device write family lives here.

CREATE SEQUENCE cc.job_number_upd;

CREATE SEQUENCE cc.job_number_cmd;

CREATE SEQUENCE cc.job_number_sts;

-- The display ID of the one import job that Execute creates (IMP-2 addendum section 14 E1).
CREATE SEQUENCE cc.job_number_chg;

CREATE SEQUENCE cc.preview_number_pv;

-- One prepared preview of a device write. An annotated-location update carries its changes in
-- cc.device_update_changes; a command or status preview carries none and freezes the action alone.
CREATE TABLE cc.device_update_previews (
  preview_id uuid PRIMARY KEY,
  display_id text NOT NULL UNIQUE CHECK(display_id ~ '^PV-[0-9]{3,}$'),
  customer_id text NOT NULL REFERENCES cc.google_connection(customer_id),
  created_by uuid NOT NULL REFERENCES cc.application_principals(id),
  permission_version integer NOT NULL,
  generation integer NOT NULL,
  action text NOT NULL CHECK(action IN ('annotated-location','reboot','wipe-users','powerwash',
    'disable','reenable','deprovision')),
  action_version integer NOT NULL DEFAULT 1 CHECK(action_version>=1),
  -- The frozen Deprovision reason (D11, D12). Google offers four admin labels, so the column takes
  -- those four and no other value. Every other action leaves the column null.
  deprovision_reason text CHECK(deprovision_reason IN ('DEPROVISION_REASON_RETIRING_DEVICE',
    'DEPROVISION_REASON_DIFFERENT_MODEL_REPLACEMENT','DEPROVISION_REASON_SAME_MODEL_REPLACEMENT',
    'DEPROVISION_REASON_UPGRADE_TRANSFER')),
  selected integer NOT NULL CHECK(selected>=0),
  eligible integer NOT NULL CHECK(eligible>=0),
  unchanged integer NOT NULL CHECK(unchanged>=0),
  excluded integer NOT NULL CHECK(excluded>=0),
  -- The devices whose current value differs from their baseline and their request (section 2).
  -- A selection preview answers zero, because each of its rows stores its observation as its
  -- baseline. Only a command or a status preview leaves the column at zero without field rows.
  conflicts integer NOT NULL DEFAULT 0 CHECK(conflicts>=0),
  -- The number of eligible device-field rows. A command or status preview holds zero.
  field_changes integer NOT NULL DEFAULT 0 CHECK(field_changes>=0),
  oldest_observed_at timestamptz,
  -- The digest of the filled preview. It stays null while the preview holds pages (design section 7,
  -- "Bounded serialization"), and the seal writes it. The seal and the confirmation check the 64-unit
  -- hexadecimal form; the column holds a value of 1 to 256 units.
  manifest_digest text CHECK(manifest_digest IS NULL OR length(manifest_digest) BETWEEN 1 AND 256),
  prepared_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  -- The confirmed job of this preview. One import job holds every preview of its plan, so the
  -- column keeps no unique rule (IMP-2 addendum section 2.1). The index below reads the job links.
  job_id uuid REFERENCES cc.jobs(job_id),
  CHECK(selected=eligible+unchanged+excluded+conflicts),
  -- Only a Deprovision preview carries a reason, and it always carries one (D12).
  CHECK((action='deprovision')=(deprovision_reason IS NOT NULL))
);

-- One field change of one preview. The four field IDs and their modes follow section 1. A text
-- field replaces or clears; a path moves. Clear (and only Clear) carries no value. Every length
-- counts code points; the path column keeps the reader bound of 4,096 code points.
CREATE TABLE cc.device_update_changes (
  preview_id uuid NOT NULL REFERENCES cc.device_update_previews(preview_id) ON DELETE CASCADE,
  field text NOT NULL CHECK(field IN ('annotatedLocation','annotatedUser','notes','orgUnitPath')),
  mode text NOT NULL CHECK(mode IN ('replace','clear','move')),
  value text CHECK(value IS NULL OR length(value)<=4096),
  PRIMARY KEY(preview_id,field),
  CHECK((field='orgUnitPath')=(mode='move')),
  CHECK((mode='clear')=(value IS NULL)),
  CHECK(field<>'annotatedLocation' OR value IS NULL OR length(value)<=200),
  CHECK(field<>'annotatedUser' OR value IS NULL OR length(value)<=100),
  CHECK(field<>'notes' OR value IS NULL OR length(value)<=500),
  CHECK(field<>'orgUnitPath' OR (value IS NOT NULL AND left(value,1)='/'))
);

-- The frozen target list of one preview. For a command or a status change, observed_value holds the
-- cached device status. Section 2 names the exclusion reasons; the column stays open text.
CREATE TABLE cc.device_update_preview_targets (
  preview_id uuid NOT NULL REFERENCES cc.device_update_previews(preview_id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK(ordinal>=0),
  device_id text NOT NULL,
  serial_number text NOT NULL,
  org_unit_path text NOT NULL,
  observed_value text,
  observed_at timestamptz,
  disposition text NOT NULL CHECK(disposition IN ('eligible','unchanged','excluded','conflict')),
  exclusion_reason text,
  PRIMARY KEY(preview_id,ordinal),
  UNIQUE(preview_id,device_id),
  CHECK(disposition='excluded' OR exclusion_reason IS NULL)
);

-- One field row of one frozen target (section 2). A device is eligible when one of its rows is
-- eligible, conflict when one of its rows is a conflict, and unchanged when every row is unchanged.
-- Every row of an excluded device is excluded. Each row stores the request that confirmation writes
-- and the baseline that the edit began from. A text request keeps the length of its change, and an
-- Asset tag request holds 1 to 256 code points.
CREATE TABLE cc.device_update_target_fields (
  preview_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK(ordinal>=0),
  field text NOT NULL CHECK(field IN ('annotatedLocation','annotatedAssetId','annotatedUser','notes','orgUnitPath')),
  requested_value text CHECK(requested_value IS NULL OR length(requested_value)<=4096),
  baseline_value text CHECK(baseline_value IS NULL OR length(baseline_value)<=4096),
  observed_value text CHECK(observed_value IS NULL OR length(observed_value)<=4096),
  disposition text NOT NULL CHECK(disposition IN ('eligible','unchanged','excluded','conflict')),
  PRIMARY KEY(preview_id,ordinal,field),
  FOREIGN KEY(preview_id,ordinal)
    REFERENCES cc.device_update_preview_targets(preview_id,ordinal) ON DELETE CASCADE,
  CHECK(field<>'annotatedLocation' OR requested_value IS NULL OR length(requested_value)<=200),
  CHECK(field<>'annotatedUser' OR requested_value IS NULL OR length(requested_value)<=100),
  CHECK(field<>'notes' OR requested_value IS NULL OR length(requested_value)<=500),
  CHECK(field<>'annotatedAssetId' OR
    (requested_value IS NOT NULL AND length(requested_value) BETWEEN 1 AND 256)),
  CHECK(field<>'orgUnitPath' OR (requested_value IS NOT NULL AND left(requested_value,1)='/'))
);

-- One write job, with its frozen action and its evidence files.
CREATE TABLE cc.device_update_jobs (
  job_id uuid PRIMARY KEY REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  -- One preview confirms one job. The one import job holds every preview of its plan, so its
  -- detail row names no preview (IMP-2 addendum section 2.1).
  preview_id uuid UNIQUE REFERENCES cc.device_update_previews(preview_id),
  -- The validation job that Execute ran this job for (design section 7). It stays null for a job
  -- that no import produced.
  import_job_id uuid REFERENCES cc.jobs(job_id) ON DELETE SET NULL,
  -- The preview action of a one-action job, or `import-changes` for the one import job.
  action text NOT NULL CHECK(action IN ('annotated-location','reboot','wipe-users','powerwash',
    'disable','reenable','deprovision','import-changes')),
  confirmed_by uuid NOT NULL REFERENCES cc.application_principals(id),
  confirmer_permission_version integer NOT NULL,
  delegated_subject text NOT NULL,
  heartbeat_at timestamptz,
  manifest_artifact_id text,
  -- The distinct devices of the one import job. A field item and a status item of one device count
  -- once. Every other action leaves the column null.
  device_count integer,
  scope_observations integer NOT NULL DEFAULT 0 CHECK(scope_observations>=0),
  scope_failure text CHECK(scope_failure IS NULL OR scope_failure IN ('delegation-not-authorized','scope-mismatch')),
  CHECK((scope_observations=0)=(scope_failure IS NULL)),
  CHECK((action='import-changes')=(preview_id IS NULL)),
  CHECK((action='import-changes')=(device_count IS NOT NULL))
);

-- One job reads the previews that hold it. The import job holds every preview of its plan.
CREATE INDEX device_update_previews_job ON cc.device_update_previews(job_id)
  WHERE job_id IS NOT NULL;

CREATE INDEX device_update_jobs_scope_observations ON cc.device_update_jobs(job_id)
  WHERE scope_observations>0;

-- The import job page names its plan jobs (design section 8).
CREATE INDEX device_update_jobs_import ON cc.device_update_jobs(import_job_id)
  WHERE import_job_id IS NOT NULL;

-- The accepted value of one device, until a list converges or the overlay expires.
CREATE TABLE cc.device_write_overlays (
  customer_id text NOT NULL REFERENCES cc.google_connection(customer_id),
  device_id text NOT NULL,
  field text NOT NULL CHECK(field IN ('annotatedLocation','annotatedAssetId','annotatedUser','notes','orgUnitPath','status')),
  value text,
  observed_at timestamptz NOT NULL,
  source text NOT NULL CHECK(source IN ('write-response','read-back','refresh-read')),
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id),
  operation_number integer,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(customer_id,device_id,field)
);

-- The confirmer of a write job still holds both write actions at the connection scope. The job action
-- names the action permission: an update needs devices:write, Reboot devices:commands, Wipe user data
-- and Powerwash devices:wipe, Disable and Reenable devices:status, and Deprovision devices:deprovision.
-- An unknown action holds no pair, so the answer is false.
CREATE FUNCTION cc.write_capable(p_actor uuid,p_customer text,p_action text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT count(DISTINCT g.action)=2 FROM cc.application_grants g
  WHERE g.principal_id=p_actor AND g.action IN ('devices:bulk-actions',
      CASE p_action WHEN 'annotated-location' THEN 'devices:write'
        WHEN 'reboot' THEN 'devices:commands'
        WHEN 'wipe-users' THEN 'devices:wipe'
        WHEN 'powerwash' THEN 'devices:wipe'
        WHEN 'disable' THEN 'devices:status'
        WHEN 'reenable' THEN 'devices:status'
        WHEN 'deprovision' THEN 'devices:deprovision' END)
    AND (g.scope='{"kind":"platform"}'::jsonb OR
    (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer));
$$;

-- The revalidation of section 5.6: the confirmer, its two write actions, and the connection generation.
-- A batch claim reads it under the header lock and again after its waits (round 2, F1). It reads without a
-- lock, and it returns null when the claim may dispatch.
CREATE FUNCTION cc.device_update_stop_reason(p_customer text,p_confirmer uuid,p_version integer,
  p_generation integer,p_action text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT CASE
    WHEN NOT EXISTS(SELECT 1 FROM cc.application_principals p WHERE p.id=p_confirmer AND p.enabled AND
        p.permission_version=p_version) OR NOT cc.write_capable(p_confirmer,p_customer,p_action) THEN 'permission-changed'
    WHEN NOT EXISTS(SELECT 1 FROM cc.google_connection c WHERE c.customer_id=p_customer AND
        c.generation=p_generation AND c.active) THEN 'connection-changed'
  END;
$$;

-- One open preview of a device write (design section 7, "Bounded serialization"). It freezes the
-- action, the reason, and the change list. Its target pages arrive through
-- cc.add_device_update_preview_targets, and cc.seal_device_update_preview writes the counts and the
-- digest. cc.create_device_update_preview runs the open, the add, and the seal in one call, so one
-- target check serves both callers. Confirm and both manifest reads refuse an unsealed preview.
CREATE FUNCTION cc.open_device_update_preview(p_actor uuid,p_version integer,p_customer text,
  p_generation integer,p_action text,p_changes jsonb,p_expires_minutes integer,p_reason text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE preview cc.device_update_previews; now_at timestamptz; number bigint; bad integer;
BEGIN
  -- S2: every input holds a value of its domain, or the call rejects before any lock or write.
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_generation IS NULL OR
    p_action IS NULL OR p_action NOT IN ('annotated-location','reboot','wipe-users','powerwash',
      'disable','reenable','deprovision') OR
    p_expires_minutes IS NULL OR p_expires_minutes NOT BETWEEN 1 AND 1440 THEN
    RAISE EXCEPTION 'The preview request is invalid.' USING ERRCODE='22023';
  END IF;
  -- A change list is an array, a JSON null, or absent. Another JSON type rejects before any lock.
  IF p_changes IS NOT NULL AND jsonb_typeof(p_changes) NOT IN ('array','null') THEN
    RAISE EXCEPTION 'The preview request is invalid.' USING ERRCODE='22023';
  END IF;
  -- S2: the frozen reason of a Deprovision preview. A reason outside Deprovision, a Deprovision
  -- without a reason, and a fifth value all reject before any lock.
  IF (p_reason IS NOT NULL AND p_reason NOT IN ('DEPROVISION_REASON_RETIRING_DEVICE',
      'DEPROVISION_REASON_DIFFERENT_MODEL_REPLACEMENT','DEPROVISION_REASON_SAME_MODEL_REPLACEMENT',
      'DEPROVISION_REASON_UPGRADE_TRANSFER')) OR
    (p_action='deprovision')<>(p_reason IS NOT NULL) THEN
    RAISE EXCEPTION 'The preview reason is invalid.' USING ERRCODE='22023';
  END IF;
  -- A JSON null and an absent change list both mark an edit list (addendum section 2).
  IF p_changes='null'::jsonb THEN p_changes:=NULL; END IF;
  IF p_action='annotated-location' THEN
    -- A change list is a selection preview: one to four changes, each field once, in the
    -- field-mode pairs of section 1. A null change list is an edit list: each target carries its
    -- own requests and baselines, so the preview stores no change row.
    IF p_changes IS NOT NULL THEN
      IF jsonb_typeof(p_changes)<>'array' OR jsonb_array_length(p_changes) NOT BETWEEN 1 AND 4 THEN
        RAISE EXCEPTION 'The preview changes are invalid.' USING ERRCODE='22023';
      END IF;
      SELECT count(*) INTO bad FROM jsonb_array_elements(p_changes) c
        WHERE jsonb_typeof(c) IS DISTINCT FROM 'object' OR
          COALESCE(c->>'field','') NOT IN ('annotatedLocation','annotatedUser','notes','orgUnitPath') OR
          COALESCE(c->>'mode','') NOT IN ('replace','clear','move') OR
          (c->'value' IS NOT NULL AND c->'value'<>'null'::jsonb AND
            jsonb_typeof(c->'value')<>'string') OR
          char_length(c->>'value')>4096 OR
          (c->>'field'='orgUnitPath')<>(c->>'mode'='move') OR
          (c->>'mode'='clear')<>(c->'value' IS NULL OR c->'value'='null'::jsonb) OR
          (c->>'field'='annotatedLocation' AND c->>'mode'<>'clear' AND
            (char_length(c->>'value') NOT BETWEEN 1 AND 200 OR btrim(c->>'value')='')) OR
          (c->>'field'='annotatedUser' AND c->>'mode'<>'clear' AND
            (char_length(c->>'value') NOT BETWEEN 1 AND 100 OR btrim(c->>'value')='')) OR
          (c->>'field'='notes' AND c->>'mode'<>'clear' AND
            (char_length(c->>'value') NOT BETWEEN 1 AND 500 OR btrim(c->>'value')='')) OR
          (c->>'field'='orgUnitPath' AND left(c->>'value',1)<>'/');
      IF bad>0 THEN
        RAISE EXCEPTION 'The preview changes are invalid.' USING ERRCODE='22023';
      END IF;
      IF (SELECT count(DISTINCT c->>'field') FROM jsonb_array_elements(p_changes) c)
        <>jsonb_array_length(p_changes) THEN
        RAISE EXCEPTION 'The preview changes repeat a field.' USING ERRCODE='22023';
      END IF;
    END IF;
  ELSIF p_changes IS NOT NULL AND
    (jsonb_typeof(p_changes)<>'array' OR jsonb_array_length(p_changes)>0) THEN
    RAISE EXCEPTION 'The preview request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G (round 3, R1-F2): advisory lock 7240173008 is the global access lock. Every access change
  -- takes it first. This function takes it before the person check and before every row lock, so an
  -- access change cannot commit between the check and the INSERT of the preview row.
  PERFORM pg_advisory_xact_lock(7240173008);
  -- The person check of the preview route. A caller without both write actions receives no preview.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT cc.write_capable(p_actor,p_customer,p_action) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  now_at:=clock_timestamp();
  number:=nextval('cc.preview_number_pv');
  INSERT INTO cc.device_update_previews(preview_id,display_id,customer_id,created_by,permission_version,
    generation,action,action_version,deprovision_reason,selected,eligible,unchanged,excluded,conflicts,
    field_changes,oldest_observed_at,manifest_digest,prepared_at,expires_at)
  VALUES(gen_random_uuid(),cc.job_display_id('PV',number),p_customer,p_actor,p_version,p_generation,
    p_action,CASE WHEN p_action='annotated-location' THEN 3 ELSE 1 END,
    p_reason,0,0,0,0,0,0,NULL,NULL,now_at,now_at+make_interval(mins=>p_expires_minutes))
  RETURNING * INTO preview;
  -- Only a selection preview stores change rows. An edit list keeps every request on its own row.
  IF p_action='annotated-location' AND p_changes IS NOT NULL THEN
    INSERT INTO cc.device_update_changes(preview_id,field,mode,value)
    SELECT preview.preview_id,c.field,c.mode,c.value
    FROM jsonb_to_recordset(p_changes) AS c(field text,mode text,value text);
  END IF;
  RETURN jsonb_build_object('outcome','opened','preview',to_jsonb(preview));
END;
$$;

-- One page of frozen targets of an open preview (design section 7, "Bounded serialization"). A call
-- carries at most 250 targets, and one check serves cc.create_device_update_preview and Execute. The
-- check reads the stored change rows, so a selection preview compares each request with its change.
CREATE FUNCTION cc.add_device_update_preview_targets(p_actor uuid,p_version integer,p_customer text,
  p_preview uuid,p_targets jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE preview cc.device_update_previews; now_at timestamptz; bad integer; changes jsonb;
  change_count integer; added integer; total integer;
BEGIN
  -- S2: one page holds at most 250 targets of the frozen target domain, or the call rejects before
  -- any lock or write (design section 7, "Bounded serialization").
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_preview IS NULL OR
    p_targets IS NULL OR jsonb_typeof(p_targets)<>'array' OR jsonb_array_length(p_targets)>250 THEN
    RAISE EXCEPTION 'The preview targets are invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, as the preview insert and the confirmation take it.
  PERFORM pg_advisory_xact_lock(7240173008);
  -- S1: the preview row locks before its target rows, as the seal and the confirmation take it.
  SELECT * INTO preview FROM cc.device_update_previews p WHERE p.preview_id=p_preview FOR UPDATE;
  IF preview.preview_id IS NULL OR preview.created_by<>p_actor OR preview.customer_id<>p_customer THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT cc.write_capable(p_actor,p_customer,preview.action) OR preview.permission_version<>p_version THEN
    RETURN jsonb_build_object('outcome','permission-changed');
  END IF;
  now_at:=clock_timestamp();
  IF preview.manifest_digest IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','preview-sealed');
  END IF;
  IF preview.job_id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','preview-changed');
  END IF;
  IF preview.expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',preview.expires_at);
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('field',c.field,'mode',c.mode,'value',c.value)),'[]'::jsonb),
    count(*) INTO changes,change_count
  FROM cc.device_update_changes c WHERE c.preview_id=p_preview;
  -- Each target row carries every field of the frozen target domain.
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_targets) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      CASE WHEN jsonb_typeof(e->'ordinal')='number' AND pg_input_is_valid(e->>'ordinal','integer')
        THEN (e->>'ordinal')::integer<0 ELSE true END OR
      jsonb_typeof(e->'device_id') IS DISTINCT FROM 'string' OR char_length(e->>'device_id') NOT BETWEEN 1 AND 128 OR
      jsonb_typeof(e->'serial_number') IS DISTINCT FROM 'string' OR char_length(e->>'serial_number')>256 OR
      jsonb_typeof(e->'org_unit_path') IS DISTINCT FROM 'string' OR char_length(e->>'org_unit_path')>4096 OR
      (e->'observed_value' IS NOT NULL AND e->'observed_value'<>'null'::jsonb AND
        jsonb_typeof(e->'observed_value')<>'string') OR
      char_length(e->>'observed_value')>4096 OR
      (e->'observed_at' IS NOT NULL AND e->'observed_at'<>'null'::jsonb AND
        (jsonb_typeof(e->'observed_at')<>'string' OR
        NOT pg_input_is_valid(e->>'observed_at','timestamptz'))) OR
      jsonb_typeof(e->'disposition') IS DISTINCT FROM 'string' OR
      e->>'disposition' NOT IN ('eligible','unchanged','excluded','conflict') OR
      (e->'exclusion_reason' IS NOT NULL AND e->'exclusion_reason'<>'null'::jsonb AND
        jsonb_typeof(e->'exclusion_reason')<>'string') OR
      char_length(e->>'exclusion_reason')>64 OR
      (e->>'disposition'<>'excluded' AND e->'exclusion_reason' IS NOT NULL AND
        e->'exclusion_reason'<>'null'::jsonb);
  IF bad>0 THEN
    RAISE EXCEPTION 'The preview targets are invalid.' USING ERRCODE='22023';
  END IF;
  -- An update freezes one field row per change on every target of a selection preview, and one to
  -- five rows on every target of an edit list. A command or status preview holds none, and its
  -- device row keeps the value that statusExclusion read.
  IF preview.action='annotated-location' THEN
    IF change_count>0 THEN
      -- A selection target holds exactly one row per change.
      SELECT count(*) INTO bad FROM jsonb_array_elements(p_targets) e
        WHERE jsonb_typeof(e->'fields') IS DISTINCT FROM 'array' OR
          jsonb_array_length(e->'fields')<>change_count;
      IF bad>0 THEN
        RAISE EXCEPTION 'The preview target fields are invalid.' USING ERRCODE='22023';
      END IF;
      -- Every row names a change, and each request equals its change. A selection row stores its
      -- observed value as its baseline, so the conflict rule never fires for it (section 2).
      SELECT count(*) INTO bad FROM jsonb_array_elements(p_targets) e,
          jsonb_array_elements(e->'fields') f
        WHERE jsonb_typeof(f) IS DISTINCT FROM 'object' OR
          COALESCE(f->>'field','') NOT IN
            (SELECT c->>'field' FROM jsonb_array_elements(changes) c) OR
          (f->>'requested_value') IS DISTINCT FROM
            (SELECT c->>'value' FROM jsonb_array_elements(changes) c
              WHERE c->>'field'=f->>'field') OR
          (f->>'baseline_value') IS DISTINCT FROM (f->>'observed_value');
      IF bad>0 THEN
        RAISE EXCEPTION 'The preview target fields are invalid.' USING ERRCODE='22023';
      END IF;
    ELSE
      -- An edit-list target holds one to five rows, and each field occurs once.
      SELECT count(*) INTO bad FROM jsonb_array_elements(p_targets) e
        WHERE jsonb_typeof(e->'fields') IS DISTINCT FROM 'array' OR
          jsonb_array_length(e->'fields') NOT BETWEEN 1 AND 5 OR
          (SELECT count(DISTINCT f->>'field') FROM jsonb_array_elements(e->'fields') f)
            <>jsonb_array_length(e->'fields');
      IF bad>0 THEN
        RAISE EXCEPTION 'The preview target fields are invalid.' USING ERRCODE='22023';
      END IF;
    END IF;
    -- Every row of either variant names a known field, a known disposition, and a request inside
    -- the bound of its field. An Asset tag request is not null and holds 1 to 256 code points.
    SELECT count(*) INTO bad FROM jsonb_array_elements(p_targets) e,
        jsonb_array_elements(e->'fields') f
      WHERE jsonb_typeof(f) IS DISTINCT FROM 'object' OR
        COALESCE(f->>'field','') NOT IN
          ('annotatedLocation','annotatedAssetId','annotatedUser','notes','orgUnitPath') OR
        COALESCE(f->>'disposition','') NOT IN ('eligible','unchanged','excluded','conflict') OR
        (f->'requested_value' IS NOT NULL AND f->'requested_value'<>'null'::jsonb AND
          jsonb_typeof(f->'requested_value')<>'string') OR
        char_length(f->>'requested_value')>4096 OR
        (f->'baseline_value' IS NOT NULL AND f->'baseline_value'<>'null'::jsonb AND
          jsonb_typeof(f->'baseline_value')<>'string') OR
        char_length(f->>'baseline_value')>4096 OR
        (f->'observed_value' IS NOT NULL AND f->'observed_value'<>'null'::jsonb AND
          jsonb_typeof(f->'observed_value')<>'string') OR
        char_length(f->>'observed_value')>4096 OR
        (f->>'field'='annotatedLocation' AND char_length(f->>'requested_value')>200) OR
        (f->>'field'='annotatedUser' AND char_length(f->>'requested_value')>100) OR
        (f->>'field'='notes' AND char_length(f->>'requested_value')>500) OR
        (f->>'field'='annotatedAssetId' AND
          (f->'requested_value' IS NULL OR f->'requested_value'='null'::jsonb OR
            char_length(f->>'requested_value') NOT BETWEEN 1 AND 256)) OR
        (f->>'field'='orgUnitPath' AND
          (f->'requested_value' IS NULL OR f->'requested_value'='null'::jsonb OR
            left(f->>'requested_value',1)<>'/'));
    IF bad>0 THEN
      RAISE EXCEPTION 'The preview target fields are invalid.' USING ERRCODE='22023';
    END IF;
    -- The device disposition follows its field rows: excluded when every row is excluded,
    -- conflict when one row is a conflict, eligible when one row is, and unchanged otherwise
    -- (addendum section 1).
    SELECT count(*) INTO bad FROM jsonb_array_elements(p_targets) e
      WHERE e->>'disposition' IS DISTINCT FROM (
        CASE WHEN NOT EXISTS(SELECT 1 FROM jsonb_array_elements(e->'fields') f
            WHERE f->>'disposition'<>'excluded') THEN 'excluded'
          WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(e->'fields') f
            WHERE f->>'disposition'='conflict') THEN 'conflict'
          WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(e->'fields') f
            WHERE f->>'disposition'='eligible') THEN 'eligible'
          ELSE 'unchanged' END);
    IF bad>0 THEN
      RAISE EXCEPTION 'The preview target fields are invalid.' USING ERRCODE='22023';
    END IF;
  ELSIF EXISTS(SELECT 1 FROM jsonb_array_elements(p_targets) e
      WHERE e->'fields' IS NOT NULL AND e->'fields'<>'[]'::jsonb) THEN
    RAISE EXCEPTION 'The preview target fields are invalid.' USING ERRCODE='22023';
  END IF;
  -- An ordinal and a device occur once across every page of the preview.
  IF (SELECT count(DISTINCT e->>'ordinal') FROM jsonb_array_elements(p_targets) e)<>jsonb_array_length(p_targets) OR
    (SELECT count(DISTINCT e->>'device_id') FROM jsonb_array_elements(p_targets) e)<>jsonb_array_length(p_targets) OR
    EXISTS(SELECT 1 FROM jsonb_array_elements(p_targets) e WHERE EXISTS(SELECT 1 FROM
      cc.device_update_preview_targets t WHERE t.preview_id=p_preview AND t.ordinal=(e->>'ordinal')::integer)) OR
    EXISTS(SELECT 1 FROM jsonb_array_elements(p_targets) e WHERE EXISTS(SELECT 1 FROM
      cc.device_update_preview_targets t WHERE t.preview_id=p_preview AND t.device_id=e->>'device_id')) THEN
    RAISE EXCEPTION 'The preview targets repeat an ordinal or a device.' USING ERRCODE='22023';
  END IF;
  INSERT INTO cc.device_update_preview_targets(preview_id,ordinal,device_id,serial_number,org_unit_path,
    observed_value,observed_at,disposition,exclusion_reason)
  SELECT p_preview,t.ordinal,t.device_id,t.serial_number,t.org_unit_path,t.observed_value,
    t.observed_at,t.disposition,t.exclusion_reason
  FROM jsonb_to_recordset(p_targets) AS t(ordinal integer,device_id text,serial_number text,
    org_unit_path text,observed_value text,observed_at timestamptz,disposition text,exclusion_reason text)
  ORDER BY t.ordinal;
  GET DIAGNOSTICS added=ROW_COUNT;
  IF preview.action='annotated-location' THEN
    INSERT INTO cc.device_update_target_fields(preview_id,ordinal,field,requested_value,baseline_value,
      observed_value,disposition)
    SELECT p_preview,t.ordinal,f.field,f.requested_value,f.baseline_value,f.observed_value,
      f.disposition
    FROM jsonb_to_recordset(p_targets) AS t(ordinal integer,fields jsonb)
    CROSS JOIN LATERAL jsonb_to_recordset(t.fields) AS f(field text,requested_value text,
      baseline_value text,observed_value text,disposition text)
    ORDER BY t.ordinal;
  END IF;
  SELECT count(*) INTO total FROM cc.device_update_preview_targets t WHERE t.preview_id=p_preview;
  RETURN jsonb_build_object('outcome','added','added',added,'targets',total);
END;
$$;

-- The seal of a filled preview (design section 7). It writes the counts, the oldest observation, and
-- the digest of the pages. The seal keeps the 100,000-target cap. A repeated seal with the same
-- digest answers the same preview.
CREATE FUNCTION cc.seal_device_update_preview(p_actor uuid,p_version integer,p_customer text,
  p_preview uuid,p_digest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE preview cc.device_update_previews; now_at timestamptz; v_selected integer; v_eligible integer;
  v_unchanged integer; v_excluded integer; v_conflicts integer; v_field_changes integer; v_oldest timestamptz;
  total integer;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_preview IS NULL OR
    p_digest IS NULL OR p_digest !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'The preview seal is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO preview FROM cc.device_update_previews p WHERE p.preview_id=p_preview FOR UPDATE;
  IF preview.preview_id IS NULL OR preview.created_by<>p_actor OR preview.customer_id<>p_customer THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT cc.write_capable(p_actor,p_customer,preview.action) OR preview.permission_version<>p_version THEN
    RETURN jsonb_build_object('outcome','permission-changed');
  END IF;
  IF preview.job_id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','preview-changed');
  END IF;
  IF preview.manifest_digest IS NOT NULL THEN
    RETURN CASE WHEN preview.manifest_digest=p_digest
      THEN jsonb_build_object('outcome','sealed','preview',to_jsonb(preview))
      ELSE jsonb_build_object('outcome','preview-changed') END;
  END IF;
  IF preview.expires_at<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',preview.expires_at);
  END IF;
  SELECT count(*) INTO total FROM cc.device_update_preview_targets t WHERE t.preview_id=p_preview;
  IF total>100000 THEN
    RAISE EXCEPTION 'The preview selection is too large.' USING ERRCODE='22023';
  END IF;
  SELECT count(*),count(*) FILTER (WHERE t.disposition='eligible'),
      count(*) FILTER (WHERE t.disposition='unchanged'),
      count(*) FILTER (WHERE t.disposition='excluded'),
      count(*) FILTER (WHERE t.disposition='conflict'),
      min(CASE WHEN t.disposition='eligible' AND t.observed_at IS NOT NULL THEN t.observed_at END)
  INTO v_selected,v_eligible,v_unchanged,v_excluded,v_conflicts,v_oldest
  FROM cc.device_update_preview_targets t WHERE t.preview_id=p_preview;
  SELECT count(*) INTO v_field_changes FROM cc.device_update_target_fields f
    WHERE f.preview_id=p_preview AND f.disposition='eligible';
  now_at:=clock_timestamp();
  UPDATE cc.device_update_previews SET selected=v_selected,eligible=v_eligible,unchanged=v_unchanged,
    excluded=v_excluded,conflicts=v_conflicts,field_changes=v_field_changes,oldest_observed_at=v_oldest,
    manifest_digest=p_digest
  WHERE preview_id=p_preview RETURNING * INTO preview;
  RETURN jsonb_build_object('outcome','sealed','preview',to_jsonb(preview));
END;
$$;

-- One manifest page of a sealed preview (design section 7). A call returns at most 250 targets by
-- ordinal key. A null digest answers `preview-unsealed`, so an unsealed preview never confirms.
CREATE FUNCTION cc.read_device_update_preview_manifest_page(p_actor uuid,p_version integer,p_customer text,
  p_preview uuid,p_after_ordinal integer DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE preview cc.device_update_previews; targets jsonb; next_ordinal integer; total integer;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_preview IS NULL OR
    (p_after_ordinal IS NOT NULL AND p_after_ordinal<0) THEN
    RAISE EXCEPTION 'The preview manifest request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO preview FROM cc.device_update_previews p WHERE p.preview_id=p_preview;
  IF preview.preview_id IS NULL OR preview.created_by<>p_actor OR preview.customer_id<>p_customer THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT cc.write_capable(p_actor,p_customer,preview.action) OR preview.permission_version<>p_version THEN
    RETURN jsonb_build_object('outcome','permission-changed');
  END IF;
  IF preview.manifest_digest IS NULL THEN
    RETURN jsonb_build_object('outcome','preview-unsealed');
  END IF;
  SELECT count(*) INTO total FROM cc.device_update_preview_targets t WHERE t.preview_id=p_preview;
  SELECT COALESCE(jsonb_agg(jsonb_set(to_jsonb(t),'{fields}',COALESCE((
      SELECT jsonb_agg(jsonb_build_object('field',f.field,'requestedValue',f.requested_value,
          'observedValue',f.observed_value,'baselineValue',f.baseline_value,
          'disposition',f.disposition)
        ORDER BY array_position(ARRAY['annotatedLocation','annotatedAssetId','annotatedUser','notes',
          'orgUnitPath']::text[],f.field))
      FROM cc.device_update_target_fields f WHERE f.preview_id=t.preview_id AND f.ordinal=t.ordinal),
      '[]'::jsonb)) ORDER BY t.ordinal),'[]'::jsonb) INTO targets
  FROM (SELECT * FROM cc.device_update_preview_targets t WHERE t.preview_id=p_preview AND
      (p_after_ordinal IS NULL OR t.ordinal>p_after_ordinal) ORDER BY t.ordinal LIMIT 250) t;
  next_ordinal:=CASE WHEN jsonb_array_length(targets)=250
    THEN (targets->-1->>'ordinal')::integer END;
  RETURN jsonb_build_object('outcome','page','targets',targets,'nextOrdinal',next_ordinal,
    'total',total,'manifestDigest',preview.manifest_digest);
END;
$$;

-- One prepared preview and its frozen targets, in one transaction. The caller resolves the stored
-- selection or the edit list and computes the requests, the baselines, the dispositions, and the
-- digest. This function runs the open, the add, and the seal in one call, so one target check serves
-- both callers and no call passes more than one page of 250 targets.
CREATE FUNCTION cc.create_device_update_preview(p_actor uuid,p_version integer,p_customer text,
  p_generation integer,p_action text,p_changes jsonb,p_digest text,p_targets jsonb,p_expires_minutes integer,
  p_reason text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE opened jsonb; sealed jsonb; preview_id uuid; pages jsonb; page_count integer; i integer;
BEGIN
  IF p_targets IS NULL OR jsonb_typeof(p_targets)<>'array' THEN
    RAISE EXCEPTION 'The preview request is invalid.' USING ERRCODE='22023';
  END IF;
  opened:=cc.open_device_update_preview(p_actor,p_version,p_customer,p_generation,p_action,p_changes,
    p_expires_minutes,p_reason);
  IF opened->>'outcome' IS DISTINCT FROM 'opened' THEN
    RETURN opened;
  END IF;
  preview_id:=(opened->'preview'->>'preview_id')::uuid;
  -- One pass over the targets groups them into pages of 250. Every add call carries one page.
  SELECT COALESCE(jsonb_agg(p.targets ORDER BY p.page),'[]'::jsonb) INTO pages
  FROM (SELECT g.page,jsonb_agg(g.value ORDER BY g.ord) AS targets
    FROM (SELECT (row_number() OVER (ORDER BY e.ord)-1)/250 AS page,e.value,e.ord
      FROM jsonb_array_elements(p_targets) WITH ORDINALITY e(value,ord)) g
    GROUP BY g.page) p;
  page_count:=COALESCE(jsonb_array_length(pages),0);
  FOR i IN 0..page_count-1 LOOP
    sealed:=cc.add_device_update_preview_targets(p_actor,p_version,p_customer,preview_id,pages->i);
    IF sealed->>'outcome' IS DISTINCT FROM 'added' THEN
      RETURN sealed;
    END IF;
  END LOOP;
  sealed:=cc.seal_device_update_preview(p_actor,p_version,p_customer,preview_id,p_digest);
  IF sealed->>'outcome' IS DISTINCT FROM 'sealed' THEN
    RETURN sealed;
  END IF;
  RETURN jsonb_build_object('outcome','created','preview',sealed->'preview');
END;
$$;

-- The frozen manifest that confirmation stores before it creates a job (section 5.9).
CREATE FUNCTION cc.read_device_update_preview_manifest(p_actor uuid,p_version integer,p_customer text,
  p_preview uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE preview cc.device_update_previews; targets jsonb;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_preview IS NULL THEN
    RAISE EXCEPTION 'The preview manifest request is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO preview FROM cc.device_update_previews p WHERE p.preview_id=p_preview;
  -- Another person receives the same answer as a missing preview.
  IF preview.preview_id IS NULL OR preview.created_by<>p_actor OR preview.customer_id<>p_customer THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- R1-F1 and R1-F3 (round 3): current authority and the frozen versions come before the existing
  -- receipt and before any manifest is stored. A changed permission version or action version stores
  -- no artifact and creates no job.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT cc.write_capable(p_actor,p_customer,preview.action) OR preview.permission_version<>p_version THEN
    RETURN jsonb_build_object('outcome','permission-changed');
  END IF;
  -- The current action version of this slice. A preview prepared under other semantics never
  -- confirms (section 2.4). Annotated-location runs version 3; a command and a status change stay
  -- at version 1.
  IF (preview.action_version<>CASE WHEN preview.action='annotated-location' THEN 3 ELSE 1 END) THEN
    RETURN jsonb_build_object('outcome','preview-changed');
  END IF;
  -- A preview whose pages are not sealed holds no digest, so it answers no manifest (design section 7,
  -- "Bounded serialization").
  IF preview.manifest_digest IS NULL THEN
    RETURN jsonb_build_object('outcome','preview-unsealed');
  END IF;
  -- A preview that froze a conflict device never confirms, so its manifest is never stored
  -- (addendum section 2).
  IF preview.conflicts>0 THEN
    RETURN jsonb_build_object('outcome','preview-conflict');
  END IF;
  IF preview.job_id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','existing','receipt',cc.device_update_receipt(preview.job_id));
  END IF;
  IF preview.expires_at<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',preview.expires_at);
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_set(to_jsonb(t),'{fields}',COALESCE((
      SELECT jsonb_agg(jsonb_build_object('field',f.field,'requestedValue',f.requested_value,
          'observedValue',f.observed_value,'baselineValue',f.baseline_value,
          'disposition',f.disposition)
        ORDER BY array_position(ARRAY['annotatedLocation','annotatedAssetId','annotatedUser','notes',
          'orgUnitPath']::text[],f.field))
      FROM cc.device_update_target_fields f WHERE f.preview_id=t.preview_id AND f.ordinal=t.ordinal),
      '[]'::jsonb)) ORDER BY t.ordinal),'[]'::jsonb) INTO targets
  FROM cc.device_update_preview_targets t WHERE t.preview_id=p_preview;
  RETURN jsonb_build_object('outcome','manifest','manifest',jsonb_build_object('preview',
    jsonb_build_object('previewId',preview.preview_id,'displayId',preview.display_id,
      'customerId',preview.customer_id,'createdBy',preview.created_by,
      'permissionVersion',preview.permission_version,'generation',preview.generation,
      'action',preview.action,
      -- The frozen reason of a Deprovision preview (D12). Every other action answers null.
      'deprovisionReason',preview.deprovision_reason,
      'changes',(SELECT COALESCE(jsonb_agg(
          jsonb_strip_nulls(jsonb_build_object('field',c.field,'mode',c.mode,'value',c.value))
          ORDER BY array_position(ARRAY['annotatedLocation','annotatedUser','notes','orgUnitPath']::text[],c.field)),
          '[]'::jsonb) FROM cc.device_update_changes c WHERE c.preview_id=p_preview),
      'selected',preview.selected,'eligible',preview.eligible,'unchanged',preview.unchanged,
      'excluded',preview.excluded,'conflicts',preview.conflicts,
      'fieldChanges',preview.field_changes,
      'oldestObservedAt',preview.oldest_observed_at,
      'preparedAt',preview.prepared_at,'expiresAt',preview.expires_at,
      'manifestDigest',preview.manifest_digest),
    'targets',targets,'requester',preview.created_by,'confirmer',p_actor));
END;
$$;

REVOKE ALL ON cc.device_update_previews,
  cc.device_update_preview_targets,
  cc.device_update_changes,
  cc.device_update_target_fields,
  cc.device_update_jobs,
  cc.device_write_overlays
  FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.write_capable(uuid,text,text),
  cc.device_update_stop_reason(text,uuid,integer,integer,text),
  cc.create_device_update_preview(uuid,integer,text,integer,text,jsonb,text,jsonb,integer,text),
  cc.open_device_update_preview(uuid,integer,text,integer,text,jsonb,integer,text),
  cc.add_device_update_preview_targets(uuid,integer,text,uuid,jsonb),
  cc.seal_device_update_preview(uuid,integer,text,uuid,text),
  cc.read_device_update_preview_manifest_page(uuid,integer,text,uuid,integer),
  cc.read_device_update_preview_manifest(uuid,integer,text,uuid)
  FROM PUBLIC;
