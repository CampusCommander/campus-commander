-- The job header, the preview tables, the overlays, the purge, the three actions, and the export,
-- import, and verification jobs.
-- 016 keeps the device inventory and the refresh job model. This file adds new objects only.
-- The only statement below that alters a 016 object is the dependency-forced foreign key of cc.entity_sync_jobs.
INSERT INTO cc.application_actions(action,scope_kinds) VALUES('devices:write',ARRAY['platform','district']),
  ('devices:bulk-actions',ARRAY['platform','district']),('jobs:read',ARRAY['platform','district']),
  ('devices:commands',ARRAY['platform','district']),('devices:wipe',ARRAY['platform','district']),
  ('devices:status',ARRAY['platform','district']),('devices:deprovision',ARRAY['platform','district']),
  ('devices:export',ARRAY['platform','district']),
  ('jobs:manage',ARRAY['platform','district']);

CREATE SEQUENCE cc.job_number_upd;
CREATE SEQUENCE cc.job_number_ref;
CREATE SEQUENCE cc.job_number_cmd;
CREATE SEQUENCE cc.job_number_sts;
CREATE SEQUENCE cc.job_number_exp;
CREATE SEQUENCE cc.job_number_imp;
CREATE SEQUENCE cc.preview_number_pv;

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
  job_id uuid UNIQUE REFERENCES cc.jobs(job_id),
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
  preview_id uuid NOT NULL UNIQUE REFERENCES cc.device_update_previews(preview_id),
  -- The validation job that Execute ran this job for (design section 7). It stays null for a job
  -- that no import produced.
  import_job_id uuid REFERENCES cc.jobs(job_id) ON DELETE SET NULL,
  action text NOT NULL CHECK(action IN ('annotated-location','reboot','wipe-users','powerwash',
    'disable','reenable','deprovision')),
  confirmed_by uuid NOT NULL REFERENCES cc.application_principals(id),
  confirmer_permission_version integer NOT NULL,
  delegated_subject text NOT NULL,
  heartbeat_at timestamptz,
  manifest_artifact_id text,
  scope_observations integer NOT NULL DEFAULT 0 CHECK(scope_observations>=0),
  scope_failure text CHECK(scope_failure IS NULL OR scope_failure IN ('delegation-not-authorized','scope-mismatch')),
  CHECK((scope_observations=0)=(scope_failure IS NULL))
);
CREATE INDEX device_update_jobs_scope_observations ON cc.device_update_jobs(job_id)
  WHERE scope_observations>0;
-- The import job page names its plan jobs (design section 8).
CREATE INDEX device_update_jobs_import ON cc.device_update_jobs(import_job_id)
  WHERE import_job_id IS NOT NULL;

-- One export job of the batch export and import workflow (design section 3). The header holds the
-- counts and the cancel request, and this row holds the request, the lease, and the published file.
-- An edit export writes the template, and a report export writes the report columns in grid order.
CREATE TABLE cc.device_export_jobs (
  job_id uuid PRIMARY KEY REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK(purpose IN ('edit','report')),
  -- The two formats of the Drive slice: a CSV file, and a Google Sheet of the edit template.
  format text NOT NULL CHECK(format IN ('csv','sheet')),
  -- A Sheet export runs as the person: the detail row stores the verified sign-in subject at
  -- submission, and the worker mints its own token for that subject (design section 4). A CSV export
  -- holds none.
  drive_subject text CHECK(drive_subject IS NULL OR char_length(drive_subject) BETWEEN 3 AND 254),
  -- The stamp before the one Sheet create (design section 6). It stays null for a CSV file, and a cancel
  -- refuses after it, so one run creates at most one Sheet.
  sheet_started_at timestamptz,
  -- The Google Sheets spreadsheet ID of a published Sheet file. The API builds the link from it.
  spreadsheet_id text CHECK(spreadsheet_id IS NULL OR spreadsheet_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  -- The report field IDs in grid order. An edit export holds none.
  report_columns text[] NOT NULL DEFAULT '{}'
    CHECK(cardinality(report_columns)<=10 AND report_columns <@ ARRAY['serialNumber','status','model',
      'assetTag','annotatedUser','orgUnitPath','battery','lastContact','annotatedLocation','notes']::text[]),
  sort_field text NOT NULL CHECK(sort_field IN ('serialNumber','status','model','assetTag','annotatedUser',
    'orgUnitPath','battery','lastContact','annotatedLocation','notes')),
  sort_direction text NOT NULL CHECK(sort_direction IN ('asc','desc')),
  -- The lease of the one worker run (design sections 3 and 5). The claim stamps both lease columns and
  -- first_claimed_at; the cancel reads first_claimed_at under the header lock.
  lease_id uuid,
  lease_expires_at timestamptz,
  first_claimed_at timestamptz,
  -- The published file facts. They stay null until the finish publishes the file.
  file_artifact_id text,
  file_name text CHECK(file_name IS NULL OR length(file_name) BETWEEN 1 AND 255),
  file_size_bytes bigint CHECK(file_size_bytes IS NULL OR file_size_bytes>=0),
  file_row_count integer CHECK(file_row_count IS NULL OR file_row_count<=50000),
  file_column_count integer CHECK(file_column_count IS NULL OR file_column_count BETWEEN 1 AND 64),
  file_expires_at timestamptz,
  CHECK((purpose='report')=(cardinality(report_columns)>0)),
  -- A Sheet writes the edit template only (design section 6, ruling 1).
  CHECK(format='csv' OR purpose='edit'),
  CHECK((lease_id IS NULL)=(lease_expires_at IS NULL)),
  -- Only a Sheet carries a subject, a stamp, and a spreadsheet ID.
  CHECK((format='sheet')=(drive_subject IS NOT NULL)),
  CHECK(sheet_started_at IS NULL OR format='sheet'),
  CHECK((file_name IS NULL)=(file_row_count IS NULL) AND (file_name IS NULL)=(file_column_count IS NULL)),
  -- The file split of design section 6: a CSV file holds the artifact facts, and a Sheet holds the
  -- spreadsheet ID, the rows, and the columns, with no size and no expiry.
  CHECK(CASE format WHEN 'csv' THEN
      (file_name IS NULL)=(file_artifact_id IS NULL) AND (file_name IS NULL)=(file_size_bytes IS NULL) AND
      (file_name IS NULL)=(file_expires_at IS NULL) AND spreadsheet_id IS NULL
    ELSE
      file_artifact_id IS NULL AND file_size_bytes IS NULL AND file_expires_at IS NULL AND
      (file_name IS NULL)=(spreadsheet_id IS NULL) END)
);

-- The frozen scope of one export, in grid order (design section 3, `td:338`).
CREATE TABLE cc.device_export_targets (
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK(ordinal>=0),
  device_id text NOT NULL CHECK(length(device_id) BETWEEN 1 AND 128),
  PRIMARY KEY(job_id,ordinal),
  UNIQUE(job_id,device_id)
);

-- One validation job of the batch export and import workflow (design section 3). The header holds the
-- row count and the cancel request, and this row holds the mode, the source, the counts, the refusal,
-- and the plan (design sections 6 and 7). The plan columns land together when the report proposes a
-- change, and they stay null before it.
CREATE TABLE cc.device_import_jobs (
  job_id uuid PRIMARY KEY REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  mode text NOT NULL CHECK(mode IN ('sync-changes','sync-all-rows')),
  -- The uploaded file, a Sheet tab, or a CSV file in Drive (design section 7).
  source_type text NOT NULL CHECK(source_type IN ('csv','drive-sheet','drive-csv')),
  source_name text NOT NULL CHECK(length(source_name) BETWEEN 1 AND 255),
  -- A Drive source names its file. A Sheet adds its tab ID and the tab title that the receipt shows. The
  -- uploaded file of a CSV source holds none of them.
  source_file_id text CHECK(source_file_id IS NULL OR source_file_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  source_tab_id integer CHECK(source_tab_id IS NULL OR source_tab_id>=0),
  source_tab_title text CHECK(source_tab_title IS NULL OR char_length(source_tab_title) BETWEEN 1 AND 255),
  -- The verified sign-in subject that the worker mints its token for (design section 4).
  drive_subject text CHECK(drive_subject IS NULL OR char_length(drive_subject) BETWEEN 3 AND 254),
  -- The upload cap of design section 4. The worker never stores a larger source.
  source_size_bytes bigint NOT NULL CHECK(source_size_bytes BETWEEN 0 AND 1073741824),
  -- The status actions that the person held at submission (design section 6 step 1).
  status_permissions text[] NOT NULL DEFAULT '{}'
    CHECK(status_permissions <@ ARRAY['disable','reenable','deprovision']::text[]),
  lease_id uuid,
  lease_expires_at timestamptz,
  first_claimed_at timestamptz,
  -- The claim counter. Each claim of this job starts a new attempt of the whole validation, so a
  -- repeated request replaces its partial report instead of appending to it, and only the newest
  -- attempt may store a line or finish (design section 6).
  attempt integer NOT NULL DEFAULT 0 CHECK(attempt>=0),
  -- The counts of `td:663`. Rows equal the four row results (design section 6, `td:674`).
  rows_read integer NOT NULL DEFAULT 0 CHECK(rows_read BETWEEN 0 AND 50000),
  candidate_rows integer NOT NULL DEFAULT 0 CHECK(candidate_rows BETWEEN 0 AND 50000),
  unchanged integer NOT NULL DEFAULT 0 CHECK(unchanged>=0),
  no_change_needed integer NOT NULL DEFAULT 0 CHECK(no_change_needed>=0),
  proposed integer NOT NULL DEFAULT 0 CHECK(proposed>=0),
  rejected integer NOT NULL DEFAULT 0 CHECK(rejected>=0),
  stale_devices_read integer NOT NULL DEFAULT 0 CHECK(stale_devices_read>=0),
  oldest_observed_at timestamptz,
  -- A refusal stores its code and the module text (design section 6).
  refusal text CHECK(refusal IS NULL OR length(refusal) BETWEEN 1 AND 64),
  refusal_text text CHECK(refusal_text IS NULL OR length(refusal_text) BETWEEN 1 AND 16438),
  plan_id uuid,
  plan_revision integer CHECK(plan_revision IS NULL OR plan_revision>=1),
  plan_state text CHECK(plan_state IS NULL OR plan_state IN ('open','executed','cancelled')),
  plan_expires_at timestamptz,
  plan_changed_by uuid REFERENCES cc.application_principals(id),
  plan_changed_at timestamptz,
  -- The receipts of one Execute, in run order (design section 7).
  execute_receipts jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK(jsonb_typeof(execute_receipts)='array' AND jsonb_array_length(execute_receipts)<=7),
  CHECK((lease_id IS NULL)=(lease_expires_at IS NULL)),
  -- The Drive source shape of design section 7: a file and a subject, plus a tab ID and its title for
  -- a Sheet. A CSV upload holds none of them.
  CHECK(CASE WHEN source_type='csv' THEN
      source_file_id IS NULL AND source_tab_id IS NULL AND source_tab_title IS NULL AND drive_subject IS NULL
    ELSE
      source_file_id IS NOT NULL AND drive_subject IS NOT NULL AND
      (source_type='drive-sheet')=(source_tab_id IS NOT NULL) AND
      (source_tab_id IS NULL)=(source_tab_title IS NULL) END),
  CHECK(rows_read=unchanged+no_change_needed+proposed+rejected),
  CHECK((plan_id IS NULL)=(plan_revision IS NULL) AND (plan_id IS NULL)=(plan_state IS NULL) AND
    (plan_id IS NULL)=(plan_expires_at IS NULL)),
  CHECK((plan_changed_by IS NULL)=(plan_changed_at IS NULL)),
  CHECK((refusal IS NULL)=(refusal_text IS NULL))
);

-- One proposed change of one import plan, and the proposed view of its report (design section 3).
-- Ordinals follow template order within a source row, and the status change comes last.
CREATE TABLE cc.device_import_changes (
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK(ordinal>=0),
  source_row integer NOT NULL CHECK(source_row>=1),
  device_id text NOT NULL CHECK(length(device_id) BETWEEN 1 AND 128),
  change_type text NOT NULL CHECK(change_type IN ('field','status')),
  field text CHECK(field IN ('annotatedLocation','annotatedAssetId','annotatedUser','notes','orgUnitPath')),
  mode text CHECK(mode IN ('replace','clear','move')),
  status_action text CHECK(status_action IN ('disable','reenable','deprovision')),
  deprovision_reason text CHECK(deprovision_reason IN ('DEPROVISION_REASON_RETIRING_DEVICE',
    'DEPROVISION_REASON_DIFFERENT_MODEL_REPLACEMENT','DEPROVISION_REASON_SAME_MODEL_REPLACEMENT',
    'DEPROVISION_REASON_UPGRADE_TRANSFER')),
  current_value text CHECK(current_value IS NULL OR length(current_value)<=4096),
  new_value text CHECK(new_value IS NULL OR length(new_value)<=4096),
  -- The reason that Execute does not run the change (design section 3).
  not_run_reason text CHECK(not_run_reason IN ('changed-after-validation','no-change-needed','removed',
    'status-unknown','device-deprovisioned','device-active','device-disabled')),
  -- The job and the operation that run the change, filled by the link step of design section 7.
  linked_job_id uuid REFERENCES cc.jobs(job_id) ON DELETE SET NULL,
  operation_number integer CHECK(operation_number IS NULL OR operation_number>=1),
  PRIMARY KEY(job_id,ordinal),
  CHECK(change_type<>'field' OR (field IS NOT NULL AND mode IS NOT NULL AND status_action IS NULL AND
    deprovision_reason IS NULL AND (field='orgUnitPath')=(mode='move') AND (mode='clear')=(new_value IS NULL))),
  CHECK(change_type<>'status' OR (status_action IS NOT NULL AND field IS NULL AND mode IS NULL)),
  CHECK((change_type='status' AND status_action='deprovision')=(deprovision_reason IS NOT NULL)),
  CHECK((linked_job_id IS NULL)=(operation_number IS NULL))
);

-- One rejected row of one import, with each reason on its own line (design section 3). The ten
-- template cells sit on the first line of a source row, so one row carries every reason of that row.
CREATE TABLE cc.device_import_rejections (
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK(ordinal>=0),
  source_row integer NOT NULL CHECK(source_row>=1),
  device_id_cell text CHECK(device_id_cell IS NULL OR length(device_id_cell)<=16384),
  column_name text CHECK(column_name IS NULL OR length(column_name) BETWEEN 1 AND 64),
  submitted_value text CHECK(submitted_value IS NULL OR length(submitted_value)<=16384),
  reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 16438),
  template_cells text[] CHECK(template_cells IS NULL OR cardinality(template_cells)=10),
  PRIMARY KEY(job_id,ordinal)
);

-- One warning of one import (design section 3). The source row stays null for the header row.
CREATE TABLE cc.device_import_warnings (
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK(ordinal>=0),
  source_row integer CHECK(source_row IS NULL OR source_row>=1),
  device_id text CHECK(device_id IS NULL OR length(device_id) BETWEEN 1 AND 128),
  warning text NOT NULL CHECK(length(warning) BETWEEN 1 AND 16438),
  PRIMARY KEY(job_id,ordinal)
);
CREATE INDEX device_import_changes_linked ON cc.device_import_changes(linked_job_id)
  WHERE linked_job_id IS NOT NULL;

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

-- ===== The export and the validation job (design sections 3, 5, and 6) =====
-- Every function below runs as SECURITY DEFINER, locks the header before its detail row, and joins the
-- runtime grant block of `deployment/postgres/index.mjs` and the PUBLIC revoke list of this file.

-- One export job, its detail row, and its frozen targets, in one transaction. The caller resolves the
-- selection in grid order and passes the device IDs as one JSON array. A caller without the three
-- export actions receives no job. A Sheet export names the person it runs as; a CSV export names none.
CREATE FUNCTION cc.create_device_export_job(p_actor uuid,p_version integer,p_customer text,
  p_purpose text,p_format text,p_sort_field text,p_sort_direction text,p_columns text[],p_devices jsonb,
  p_correlation uuid,p_drive_subject text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; connection cc.google_connection; now_at timestamptz; number bigint; bad integer;
BEGIN
  p_columns:=COALESCE(p_columns,'{}'::text[]);
  -- S2: every input holds a value of its domain, or the call rejects before any lock or write.
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_correlation IS NULL OR
    p_purpose IS NULL OR p_purpose NOT IN ('edit','report') OR
    p_format IS NULL OR p_format NOT IN ('csv','sheet') OR
    (p_drive_subject IS NOT NULL AND char_length(p_drive_subject) NOT BETWEEN 3 AND 254) OR
    p_sort_field IS NULL OR p_sort_field NOT IN ('serialNumber','status','model','assetTag','annotatedUser',
      'orgUnitPath','battery','lastContact','annotatedLocation','notes') OR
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
      'annotatedUser','orgUnitPath','battery','lastContact','annotatedLocation','notes')) OR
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
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    (SELECT count(DISTINCT g.action) FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action IN ('devices:read','devices:bulk-actions','devices:export') AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))<>3 THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  now_at:=clock_timestamp();
  number:=nextval('cc.job_number_exp');
  INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,
    target_count,correlation_id)
  VALUES(gen_random_uuid(),cc.job_display_id('EXP',number),p_customer,'device-export','rows','running',
    p_actor,connection.generation,jsonb_array_length(p_devices),p_correlation)
  RETURNING * INTO job;
  INSERT INTO cc.device_export_jobs(job_id,purpose,format,report_columns,sort_field,sort_direction,
    drive_subject)
    VALUES(job.job_id,p_purpose,p_format,p_columns,p_sort_field,p_sort_direction,p_drive_subject);
  INSERT INTO cc.device_export_targets(job_id,ordinal,device_id)
    SELECT job.job_id,(e.ordinal-1)::integer,e.value #>> '{}'
    FROM jsonb_array_elements(p_devices) WITH ORDINALITY e(value,ordinal);
  PERFORM cc.record_job_change(job.job_id,true);
  RETURN jsonb_build_object('outcome','created','receipt',jsonb_build_object('jobId',job.job_id,
    'displayId',job.display_id,'status','accepted','rows',job.target_count));
END;
$$;

-- The credential read of a Sheet export submission (design sections 1 and 6). A Sheet export needs the
-- three export actions, and `cc.device_write_credential` checks the update actions instead, so the route
-- that runs the token exchange reads the envelope through this check. The caller opens the envelope,
-- mints one `drive.file` token for the person, and keeps no copy of either.
CREATE FUNCTION cc.device_export_credential(p_actor uuid,p_version integer,p_customer text,
  p_generation integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; encrypted jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(7240173008);
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    (SELECT count(DISTINCT g.action) FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action IN ('devices:read','devices:bulk-actions','devices:export') AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))<>3 THEN
    RAISE EXCEPTION 'Export devices requires permission.' USING ERRCODE='42501';
  END IF;
  connection:=cc.google_current_generation(p_customer,p_generation);
  SELECT envelope INTO encrypted FROM cc.google_credentials WHERE id=connection.credential_id;
  RETURN jsonb_build_object('customerId',p_customer,'generation',p_generation,
    'credentialId',connection.credential_id,'envelope',encrypted);
END;
$$;

-- One validation job and its detail row, after the upload. A caller without the three import actions
-- receives no job. The row count stays null until the header check reads the file. The optional
-- artifact is the uploaded file: the same transaction links it to the new job through
-- `cc.artifacts.job_id`, so the claim of design section 6 answers it. A revalidation calls this
-- function again with the stored file, which moves the link to the new job. A Drive source names its
-- file, the person the worker reads as, and the tab of a Sheet, and it links no artifact.
CREATE FUNCTION cc.create_device_import_job(p_actor uuid,p_version integer,p_customer text,p_mode text,
  p_source_type text,p_source_name text,p_source_size bigint,p_status_permissions text[],p_correlation uuid,
  p_artifact_id text DEFAULT NULL,p_file_id text DEFAULT NULL,p_tab_id integer DEFAULT NULL,
  p_tab_title text DEFAULT NULL,p_drive_subject text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; connection cc.google_connection; artifact cc.artifacts; now_at timestamptz; number bigint;
BEGIN
  p_status_permissions:=COALESCE(p_status_permissions,'{}'::text[]);
  -- S2: every input holds a value of its domain, or the call rejects before any lock or write.
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_correlation IS NULL OR
    p_mode IS NULL OR p_mode NOT IN ('sync-changes','sync-all-rows') OR
    p_source_type IS NULL OR p_source_type NOT IN ('csv','drive-sheet','drive-csv') OR
    p_source_name IS NULL OR char_length(p_source_name) NOT BETWEEN 1 AND 255 OR
    p_source_size IS NULL OR p_source_size NOT BETWEEN 0 AND 1073741824 OR
    (p_artifact_id IS NOT NULL AND char_length(p_artifact_id) NOT BETWEEN 1 AND 128) OR
    (p_file_id IS NOT NULL AND p_file_id !~ '^[A-Za-z0-9_-]{1,128}$') OR
    (p_tab_id IS NOT NULL AND p_tab_id<0) OR
    (p_tab_title IS NOT NULL AND char_length(p_tab_title) NOT BETWEEN 1 AND 255) OR
    (p_drive_subject IS NOT NULL AND char_length(p_drive_subject) NOT BETWEEN 3 AND 254) OR
    EXISTS(SELECT 1 FROM unnest(p_status_permissions) s WHERE s NOT IN ('disable','reenable','deprovision')) THEN
    RAISE EXCEPTION 'The import request is invalid.' USING ERRCODE='22023';
  END IF;
  -- A Drive source names its file and its subject, and a Sheet adds its tab ID and title (design
  -- section 7). It links no artifact, because the worker stores what it reads. A CSV upload names none
  -- of the Drive fields.
  IF p_source_type='csv' THEN
    IF p_file_id IS NOT NULL OR p_tab_id IS NOT NULL OR p_tab_title IS NOT NULL OR
      p_drive_subject IS NOT NULL THEN
      RAISE EXCEPTION 'The import request is invalid.' USING ERRCODE='22023';
    END IF;
  ELSIF p_file_id IS NULL OR p_drive_subject IS NULL OR p_artifact_id IS NOT NULL OR
    (p_source_type='drive-sheet')<>(p_tab_id IS NOT NULL) OR (p_tab_id IS NULL)<>(p_tab_title IS NULL) THEN
    RAISE EXCEPTION 'The import request is invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO connection FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  IF connection.customer_id IS NULL THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    (SELECT count(DISTINCT g.action) FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action IN ('devices:read','devices:write','devices:bulk-actions') AND
      (g.scope='{"kind":"platform"}'::jsonb OR
      (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer)))<>3 THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- The link to the uploaded file (design section 6). Only a published upload of the caller's
  -- customer that this job may own fits: a file of another customer, an unfinished upload, a
  -- purged file, a file past its retention, and a file of another size answer no link. The row
  -- lock precedes the insert, so two calls cannot link the same file at once.
  IF p_artifact_id IS NOT NULL THEN
    SELECT * INTO artifact FROM cc.artifacts a WHERE a.id=p_artifact_id
      AND a.publication_state='ready' AND a.size_bytes=p_source_size
      AND (a.retention_until IS NULL OR a.retention_until>clock_timestamp())
      AND (a.job_id IS NULL OR EXISTS(SELECT 1 FROM cc.jobs j WHERE j.job_id::text=a.job_id
        AND j.customer_id=p_customer))
      FOR UPDATE;
    IF artifact.id IS NULL THEN
      RETURN jsonb_build_object('outcome','artifact-unavailable');
    END IF;
  END IF;
  now_at:=clock_timestamp();
  number:=nextval('cc.job_number_imp');
  INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,status,requested_by,generation,
    correlation_id)
  VALUES(gen_random_uuid(),cc.job_display_id('IMP',number),p_customer,'device-import','rows','running',
    p_actor,connection.generation,p_correlation)
  RETURNING * INTO job;
  INSERT INTO cc.device_import_jobs(job_id,mode,source_type,source_name,source_size_bytes,status_permissions,
    source_file_id,source_tab_id,source_tab_title,drive_subject)
    VALUES(job.job_id,p_mode,p_source_type,p_source_name,p_source_size,p_status_permissions,
      p_file_id,p_tab_id,p_tab_title,p_drive_subject);
  -- The link sets no reference count, so the purge still removes the file after 30 days (design
  -- section 4). A revalidation moves the same link from the stored job to this one.
  IF p_artifact_id IS NOT NULL THEN
    UPDATE cc.artifacts SET job_id=job.job_id::text WHERE id=p_artifact_id;
  END IF;
  PERFORM cc.record_job_change(job.job_id,true);
  RETURN jsonb_build_object('outcome','created','receipt',jsonb_build_object('jobId',job.job_id,
    'displayId',job.display_id,'status','accepted','mode',p_mode,'name',p_source_name,
    'sizeBytes',p_source_size));
END;
$$;

-- The claim of one export run. It takes a two-minute lease and stamps first_claimed_at. A stored
-- cancel request, or a finished job, answers `done`. A live lease of another run answers `busy`. A Sheet
-- export that already stamped its Sheet ends Failed `interrupted` and answers `done`, so a retried
-- dispatch creates no second Sheet (design section 6). A claimed answer carries the credential of the
-- connection, because the worker mints the person's `drive.file` token itself (design section 4). The
-- import claim answers the same fields.
CREATE FUNCTION cc.claim_device_export_job(p_customer text,p_job uuid,p_lease uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; detail cc.device_export_jobs; now_at timestamptz; connection cc.google_connection;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_lease IS NULL THEN
    RAISE EXCEPTION 'The device export job does not exist.' USING ERRCODE='22023';
  END IF;
  -- Lock order (design section 3): the header, then its detail row.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-export' THEN
    RAISE EXCEPTION 'The device export job does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO detail FROM cc.device_export_jobs e WHERE e.job_id=p_job FOR UPDATE;
  -- The fence reads the clock after both row locks.
  now_at:=clock_timestamp();
  IF job.status<>'running' OR job.finished_at IS NOT NULL OR job.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','done');
  END IF;
  IF detail.lease_id IS NOT NULL AND detail.lease_id<>p_lease AND detail.lease_expires_at>now_at THEN
    RETURN jsonb_build_object('outcome','busy','leaseExpiresAt',detail.lease_expires_at);
  END IF;
  -- The stamp of design section 6 bars a second Sheet. A dispatch that claims the job after the stamp
  -- ends it Failed `interrupted` and answers done; the recovery reaches the same answer for a run that no
  -- dispatch replaces (design section 6, `add:196`).
  IF detail.sheet_started_at IS NOT NULL THEN
    UPDATE cc.jobs SET status='failed',failure='interrupted',finished_at=now_at WHERE job_id=p_job;
    PERFORM cc.record_job_change(p_job,true);
    RETURN jsonb_build_object('outcome','done');
  END IF;
  UPDATE cc.device_export_jobs SET lease_id=p_lease,lease_expires_at=now_at+interval '120 seconds',
    first_claimed_at=COALESCE(first_claimed_at,now_at) WHERE job_id=p_job;
  IF job.started_at IS NULL THEN
    UPDATE cc.jobs SET started_at=now_at WHERE job_id=p_job;
  END IF;
  PERFORM cc.record_job_change(p_job,false);
  -- The connection credential of the run (design section 4). The worker mints its own token for the
  -- detail subject with it, so a Sheet export never asks the API for one. The read takes no lock, as
  -- the import claim's read does, and every refusal above returned before it.
  SELECT * INTO connection FROM cc.google_connection WHERE singleton;
  RETURN jsonb_build_object('outcome','claimed','leaseExpiresAt',now_at+interval '120 seconds',
    'displayId',job.display_id,'targetCount',job.target_count,'purpose',detail.purpose,
    'format',detail.format,'driveSubject',detail.drive_subject,'columns',detail.report_columns,
    'sort',jsonb_build_object('field',detail.sort_field,'direction',detail.sort_direction),
    'generation',connection.generation,'credentialId',connection.credential_id,
    'envelope',(SELECT envelope FROM cc.google_credentials WHERE id=connection.credential_id));
END;
$$;

-- The claim of one validation run, with the same lease, fence, and answers as the export claim. It
-- also answers the source artifact of the upload, the Drive source fields of design section 7, and the
-- connection credential, because the worker reads the file and Google with them (design section 6). A
-- Drive source holds no artifact until the worker stores what it read. The claim opens a new attempt and
-- clears the partial report, so a retried request cannot store its lines twice. The artifact is the ready
-- artifact that the upload linked to this job through `cc.artifacts.job_id`, newest first. Both
-- reads take no lock,
-- so the claim keeps the lock order of the header and the detail row (design section 3).
CREATE FUNCTION cc.claim_device_import_job(p_customer text,p_job uuid,p_lease uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; detail cc.device_import_jobs; now_at timestamptz; connection cc.google_connection;
  source_artifact text;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_lease IS NULL THEN
    RAISE EXCEPTION 'The device import job does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-import' THEN
    RAISE EXCEPTION 'The device import job does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO detail FROM cc.device_import_jobs i WHERE i.job_id=p_job FOR UPDATE;
  now_at:=clock_timestamp();
  IF job.status<>'running' OR job.finished_at IS NOT NULL OR job.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','done','attempt',detail.attempt);
  END IF;
  IF detail.lease_id IS NOT NULL AND detail.lease_id<>p_lease AND detail.lease_expires_at>now_at THEN
    RETURN jsonb_build_object('outcome','busy','leaseExpiresAt',detail.lease_expires_at);
  END IF;
  -- Every claim starts a new attempt of the whole validation (design section 6). A retried request
  -- repeats the run from the start, so the partial report of the previous attempt goes before this
  -- attempt lands, and only the newest attempt may store a line or finish. A stale attempt of the
  -- same lease cannot append to the report of the attempt that replaced it.
  DELETE FROM cc.device_import_changes WHERE job_id=p_job;
  DELETE FROM cc.device_import_rejections WHERE job_id=p_job;
  DELETE FROM cc.device_import_warnings WHERE job_id=p_job;
  UPDATE cc.device_import_jobs SET lease_id=p_lease,lease_expires_at=now_at+interval '120 seconds',
    attempt=detail.attempt+1,first_claimed_at=COALESCE(first_claimed_at,now_at) WHERE job_id=p_job;
  IF job.started_at IS NULL THEN
    UPDATE cc.jobs SET started_at=now_at WHERE job_id=p_job;
  END IF;
  PERFORM cc.record_job_change(p_job,false);
  -- The source artifact and the credential are read after the claim decides, so a refused claim
  -- writes nothing and answers nothing about them.
  SELECT a.id INTO source_artifact FROM cc.artifacts a WHERE a.job_id=p_job::text
    AND a.publication_state='ready' ORDER BY a.created_at DESC LIMIT 1;
  SELECT * INTO connection FROM cc.google_connection WHERE singleton;
  RETURN jsonb_build_object('outcome','claimed','leaseExpiresAt',now_at+interval '120 seconds',
    'attempt',detail.attempt+1,
    'displayId',job.display_id,'targetCount',job.target_count,'mode',detail.mode,
    'sourceType',detail.source_type,'sourceName',detail.source_name,
    'sourceSizeBytes',detail.source_size_bytes,'statusPermissions',detail.status_permissions,
    'sourceFileId',detail.source_file_id,'sourceTabId',detail.source_tab_id,
    'sourceTabTitle',detail.source_tab_title,'driveSubject',detail.drive_subject,
    'sourceArtifactId',source_artifact,'generation',connection.generation,
    'credentialId',connection.credential_id,
    'envelope',(SELECT envelope FROM cc.google_credentials WHERE id=connection.credential_id));
END;
$$;

-- The renewal of one export run. It renews the two-minute lease and writes the phase and its counts.
-- A stored cancel request answers `done`. A lease that another run replaced, or one that lapsed,
-- answers `fenced` and writes nothing. The Sheet stamp phase counts nothing and draws no bar (design
-- section 6).
CREATE FUNCTION cc.renew_device_export_job(p_customer text,p_job uuid,p_lease uuid,p_phase text,
  p_done integer,p_total integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; detail cc.device_export_jobs; now_at timestamptz;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_lease IS NULL OR p_phase IS NULL OR p_done IS NULL OR
    p_done NOT BETWEEN 0 AND 50000 OR (p_total IS NOT NULL AND p_total NOT BETWEEN p_done AND 50000) OR
    p_phase NOT IN ('write-rows','create-sheet','prepare-download') OR
    (p_phase='create-sheet' AND (p_done<>0 OR p_total IS NOT NULL)) THEN
    RAISE EXCEPTION 'The device export phase is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-export' THEN
    RAISE EXCEPTION 'The device export job does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO detail FROM cc.device_export_jobs e WHERE e.job_id=p_job FOR UPDATE;
  IF job.status<>'running' OR job.finished_at IS NOT NULL OR job.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','done');
  END IF;
  now_at:=clock_timestamp();
  IF detail.lease_id IS DISTINCT FROM p_lease OR detail.lease_expires_at IS NULL OR
    detail.lease_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','fenced');
  END IF;
  UPDATE cc.device_export_jobs SET lease_expires_at=now_at+interval '120 seconds' WHERE job_id=p_job;
  UPDATE cc.jobs SET phase=p_phase,phase_done=p_done,phase_total=p_total WHERE job_id=p_job;
  PERFORM cc.record_job_change(p_job,false);
  RETURN jsonb_build_object('outcome','renewed','leaseExpiresAt',now_at+interval '120 seconds');
END;
$$;

-- The renewal of one validation run, with the same fence. The header check writes the row count of
-- the file, so target_count takes the done count of that phase (design section 3). The report phase
-- counts report lines, and one source row yields several lines, so it carries no 50,000 row cap
-- (design section 2). Every other phase counts source rows or devices, so the Drive read of design
-- section 7 keeps the cap. A stale attempt of the same
-- lease is fenced, because the claim that replaced it owns the report.
CREATE FUNCTION cc.renew_device_import_job(p_customer text,p_job uuid,p_lease uuid,p_attempt integer,
  p_phase text,p_done integer,p_total integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; detail cc.device_import_jobs; now_at timestamptz; rows_count integer;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_lease IS NULL OR p_attempt IS NULL OR p_attempt<0 OR
    p_phase IS NULL OR p_done IS NULL OR
    p_phase NOT IN ('drive-read','header-check','refresh','compare','report') OR p_done<0 OR
    (p_total IS NOT NULL AND p_total<p_done) OR
    (p_phase<>'report' AND (p_done>50000 OR (p_total IS NOT NULL AND p_total>50000))) THEN
    RAISE EXCEPTION 'The device import phase is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-import' THEN
    RAISE EXCEPTION 'The device import job does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO detail FROM cc.device_import_jobs i WHERE i.job_id=p_job FOR UPDATE;
  IF job.status<>'running' OR job.finished_at IS NOT NULL OR job.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','done');
  END IF;
  now_at:=clock_timestamp();
  IF detail.attempt<>p_attempt OR detail.lease_id IS DISTINCT FROM p_lease OR
    detail.lease_expires_at IS NULL OR detail.lease_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','fenced');
  END IF;
  UPDATE cc.device_import_jobs SET lease_expires_at=now_at+interval '120 seconds' WHERE job_id=p_job;
  UPDATE cc.jobs SET phase=p_phase,phase_done=p_done,phase_total=p_total,
    target_count=CASE WHEN p_phase='header-check' THEN p_done ELSE target_count END
  WHERE job_id=p_job;
  PERFORM cc.record_job_change(p_job,false);
  RETURN jsonb_build_object('outcome','renewed','leaseExpiresAt',now_at+interval '120 seconds');
END;
$$;

-- One batch of report lines under the caller's lease and attempt (design section 6 step 19). A call
-- stores at most 1,000 lines and 32 MiB of JSON, and it numbers them itself, so a page follows the
-- stored order. A lapsed or replaced lease writes nothing, and neither does a stopped job, nor an
-- attempt that a newer claim replaced. Each line carries one `kind`: `change`, `rejection`, or
-- `warning`.
CREATE FUNCTION cc.store_device_import_lines(p_customer text,p_job uuid,p_lease uuid,p_attempt integer,
  p_lines jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; detail cc.device_import_jobs; now_at timestamptz; bad integer;
  changes integer:=0; rejections integer:=0; warnings integer:=0;
  next_change integer; next_rejection integer; next_warning integer;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_lease IS NULL OR p_attempt IS NULL OR p_attempt<0 OR
    p_lines IS NULL OR
    jsonb_typeof(p_lines)<>'array' OR jsonb_array_length(p_lines) NOT BETWEEN 1 AND 1000 OR
    pg_column_size(p_lines)>33554432 THEN
    RAISE EXCEPTION 'The import lines are invalid.' USING ERRCODE='22023';
  END IF;
  -- Every line names its kind and its required values, or the call rejects before any lock.
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_lines) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      COALESCE(e->>'kind','') NOT IN ('change','rejection','warning') OR
      (e->>'kind'='change' AND (
        CASE WHEN jsonb_typeof(e->'sourceRow')='number' AND pg_input_is_valid(e->>'sourceRow','integer')
          THEN (e->>'sourceRow')::integer<1 ELSE true END OR
        jsonb_typeof(e->'deviceId') IS DISTINCT FROM 'string' OR
        char_length(e->>'deviceId') NOT BETWEEN 1 AND 128 OR
        COALESCE(e->>'changeType','') NOT IN ('field','status') OR
        (e->>'changeType'='field' AND (COALESCE(e->>'field','') NOT IN ('annotatedLocation',
            'annotatedAssetId','annotatedUser','notes','orgUnitPath') OR
          COALESCE(e->>'mode','') NOT IN ('replace','clear','move'))) OR
        (e->>'changeType'='status' AND COALESCE(e->>'action','') NOT IN ('disable','reenable','deprovision')))) OR
      (e->>'kind'='rejection' AND (
        CASE WHEN jsonb_typeof(e->'sourceRow')='number' AND pg_input_is_valid(e->>'sourceRow','integer')
          THEN (e->>'sourceRow')::integer<1 ELSE true END OR
        jsonb_typeof(e->'reason') IS DISTINCT FROM 'string' OR char_length(e->>'reason') NOT BETWEEN 1 AND 16438 OR
        (e->'templateCells' IS NOT NULL AND e->'templateCells'<>'null'::jsonb AND
          (jsonb_typeof(e->'templateCells')<>'array' OR jsonb_array_length(e->'templateCells')<>10 OR
          EXISTS(SELECT 1 FROM jsonb_array_elements(e->'templateCells') c WHERE jsonb_typeof(c)<>'string'))))) OR
      (e->>'kind'='warning' AND (
        jsonb_typeof(e->'warning') IS DISTINCT FROM 'string' OR
        char_length(e->>'warning') NOT BETWEEN 1 AND 16438));
  IF bad>0 THEN
    RAISE EXCEPTION 'The import lines are invalid.' USING ERRCODE='22023';
  END IF;
  -- Lock order (design section 3): the header, then its detail row. The lease reads under both locks.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-import' THEN
    RAISE EXCEPTION 'The device import job does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO detail FROM cc.device_import_jobs i WHERE i.job_id=p_job FOR UPDATE;
  now_at:=clock_timestamp();
  IF job.status<>'running' OR job.finished_at IS NOT NULL OR job.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','done','changes',0,'rejections',0,'warnings',0);
  END IF;
  IF detail.attempt<>p_attempt OR detail.lease_id IS DISTINCT FROM p_lease OR
    detail.lease_expires_at IS NULL OR detail.lease_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','fenced','changes',0,'rejections',0,'warnings',0);
  END IF;
  SELECT COALESCE(max(ordinal)+1,0) INTO next_change FROM cc.device_import_changes WHERE job_id=p_job;
  SELECT COALESCE(max(ordinal)+1,0) INTO next_rejection FROM cc.device_import_rejections WHERE job_id=p_job;
  SELECT COALESCE(max(ordinal)+1,0) INTO next_warning FROM cc.device_import_warnings WHERE job_id=p_job;
  WITH input AS (
    SELECT (row_number() OVER (ORDER BY e.ordinal)-1)::integer AS position,e.value
    FROM jsonb_array_elements(p_lines) WITH ORDINALITY e(value,ordinal)
    WHERE e.value->>'kind'='change')
  INSERT INTO cc.device_import_changes(job_id,ordinal,source_row,device_id,change_type,field,mode,
    status_action,deprovision_reason,current_value,new_value,not_run_reason)
  SELECT p_job,next_change+i.position,(i.value->>'sourceRow')::integer,i.value->>'deviceId',
    i.value->>'changeType',
    CASE WHEN i.value->>'changeType'='field' THEN i.value->>'field' END,
    CASE WHEN i.value->>'changeType'='field' THEN i.value->>'mode' END,
    CASE WHEN i.value->>'changeType'='status' THEN i.value->>'action' END,
    CASE WHEN i.value->>'changeType'='status' AND i.value->>'action'='deprovision' THEN i.value->>'reason' END,
    i.value->>'currentValue',i.value->>'newValue',i.value->>'notRunReason'
  FROM input i;
  GET DIAGNOSTICS changes=ROW_COUNT;
  WITH input AS (
    SELECT (row_number() OVER (ORDER BY e.ordinal)-1)::integer AS position,e.value
    FROM jsonb_array_elements(p_lines) WITH ORDINALITY e(value,ordinal)
    WHERE e.value->>'kind'='rejection')
  INSERT INTO cc.device_import_rejections(job_id,ordinal,source_row,device_id_cell,column_name,
    submitted_value,reason,template_cells)
  SELECT p_job,next_rejection+i.position,(i.value->>'sourceRow')::integer,i.value->>'deviceId',
    i.value->>'column',i.value->>'submittedValue',i.value->>'reason',
    CASE WHEN i.value->'templateCells' IS NULL OR i.value->'templateCells'='null'::jsonb THEN NULL
      ELSE ARRAY(SELECT jsonb_array_elements_text(i.value->'templateCells')) END
  FROM input i;
  GET DIAGNOSTICS rejections=ROW_COUNT;
  WITH input AS (
    SELECT (row_number() OVER (ORDER BY e.ordinal)-1)::integer AS position,e.value
    FROM jsonb_array_elements(p_lines) WITH ORDINALITY e(value,ordinal)
    WHERE e.value->>'kind'='warning')
  INSERT INTO cc.device_import_warnings(job_id,ordinal,source_row,device_id,warning)
  SELECT p_job,next_warning+i.position,
    CASE WHEN i.value->'sourceRow' IS NULL OR i.value->'sourceRow'='null'::jsonb THEN NULL
      ELSE (i.value->>'sourceRow')::integer END,
    i.value->>'deviceId',i.value->>'warning'
  FROM input i;
  GET DIAGNOSTICS warnings=ROW_COUNT;
  PERFORM cc.record_job_change(p_job,false);
  RETURN jsonb_build_object('outcome','stored','changes',changes,'rejections',rejections,'warnings',warnings);
END;
$$;

-- The source of a Drive import, after the worker stored what it read (design section 7 step 7). It locks
-- the header, then the detail row, and fences the lease and the attempt as the line store does. The
-- artifact must be a ready file of this job or of no job, of the recorded size, so the two built passes
-- read the stored stage as they read an upload. The artifact lock can wait, so the lease, the attempt,
-- and the retention read the clock again after it; a wait that crosses either deadline writes nothing.
-- A CSV upload carries its link from creation and never calls this.
CREATE FUNCTION cc.store_device_import_source(p_customer text,p_job uuid,p_lease uuid,p_attempt integer,
  p_artifact_id text,p_size_bytes bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; detail cc.device_import_jobs; now_at timestamptz; artifact cc.artifacts;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_lease IS NULL OR p_attempt IS NULL OR p_attempt<0 OR
    p_artifact_id IS NULL OR char_length(p_artifact_id) NOT BETWEEN 1 AND 256 OR
    p_size_bytes IS NULL OR p_size_bytes NOT BETWEEN 0 AND 1073741824 THEN
    RAISE EXCEPTION 'The import source is invalid.' USING ERRCODE='22023';
  END IF;
  -- Lock order (design section 3): the header, then its detail row.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-import' THEN
    RAISE EXCEPTION 'The device import job does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO detail FROM cc.device_import_jobs i WHERE i.job_id=p_job FOR UPDATE;
  IF detail.source_type='csv' THEN
    RAISE EXCEPTION 'The import source is invalid.' USING ERRCODE='22023';
  END IF;
  now_at:=clock_timestamp();
  IF job.status<>'running' OR job.finished_at IS NOT NULL OR job.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','done');
  END IF;
  IF detail.attempt<>p_attempt OR detail.lease_id IS DISTINCT FROM p_lease OR
    detail.lease_expires_at IS NULL OR detail.lease_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','fenced');
  END IF;
  SELECT * INTO artifact FROM cc.artifacts a WHERE a.id=p_artifact_id
    AND a.publication_state='ready' AND a.size_bytes=p_size_bytes
    AND (a.job_id IS NULL OR a.job_id=p_job::text)
    FOR UPDATE;
  IF artifact.id IS NULL THEN
    RAISE EXCEPTION 'The import source is invalid.' USING ERRCODE='22023';
  END IF;
  -- The artifact lock can wait, so the lease, the attempt, and the retention read the clock again
  -- after it, before any write.
  now_at:=clock_timestamp();
  IF job.status<>'running' OR job.finished_at IS NOT NULL OR job.cancel_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','done');
  END IF;
  IF detail.attempt<>p_attempt OR detail.lease_id IS DISTINCT FROM p_lease OR
    detail.lease_expires_at IS NULL OR detail.lease_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','fenced');
  END IF;
  IF artifact.retention_until IS NOT NULL AND artifact.retention_until<=now_at THEN
    RAISE EXCEPTION 'The import source is invalid.' USING ERRCODE='22023';
  END IF;
  UPDATE cc.artifacts SET job_id=p_job::text WHERE id=p_artifact_id;
  UPDATE cc.device_import_jobs SET source_size_bytes=p_size_bytes WHERE job_id=p_job;
  PERFORM cc.record_job_change(p_job,false);
  RETURN jsonb_build_object('outcome','stored','artifactId',p_artifact_id,'sizeBytes',p_size_bytes);
END;
$$;

-- The finish of one export run. It ends the job under the header lock and its detail row. A stored
-- cancel request ends the job Cancelled and keeps no file. A known failure ends it Failed. A file
-- publishes the file facts and ends it Completed. A repeated call answers the stored status. The file
-- splits by format (design section 6): a CSV file holds its artifact, size, and expiry, and a Sheet holds
-- its spreadsheet ID, the rows, and the columns, and no size or expiry.
CREATE FUNCTION cc.finish_device_export_job(p_customer text,p_job uuid,p_lease uuid,p_file jsonb DEFAULT NULL,
  p_failure text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; detail cc.device_export_jobs; now_at timestamptz;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_lease IS NULL OR (p_failure IS NOT NULL AND
      NOT COALESCE(cc.job_failure_known(p_failure),false)) THEN
    RAISE EXCEPTION 'The export finish is invalid.' USING ERRCODE='22023';
  END IF;
  IF p_file IS NOT NULL THEN
    IF jsonb_typeof(p_file)<>'object' OR
      jsonb_typeof(p_file->'name') IS DISTINCT FROM 'string' OR
      char_length(p_file->>'name') NOT BETWEEN 1 AND 255 OR
      (CASE WHEN jsonb_typeof(p_file->'rows')='number' AND pg_input_is_valid(p_file->>'rows','integer')
        THEN (p_file->>'rows')::integer NOT BETWEEN 0 AND 50000 ELSE true END) OR
      (CASE WHEN jsonb_typeof(p_file->'columns')='number' AND pg_input_is_valid(p_file->>'columns','integer')
        THEN (p_file->>'columns')::integer NOT BETWEEN 1 AND 64 ELSE true END) OR
      (p_file->'artifactId' IS NOT NULL AND p_file->'artifactId'<>'null'::jsonb AND
        (jsonb_typeof(p_file->'artifactId') IS DISTINCT FROM 'string' OR
        char_length(p_file->>'artifactId') NOT BETWEEN 1 AND 256)) OR
      (p_file->'sizeBytes' IS NOT NULL AND p_file->'sizeBytes'<>'null'::jsonb AND
        (CASE WHEN jsonb_typeof(p_file->'sizeBytes')='number' AND pg_input_is_valid(p_file->>'sizeBytes','bigint')
          THEN (p_file->>'sizeBytes')::bigint<0 ELSE true END)) OR
      (p_file->'expiresAt' IS NOT NULL AND p_file->'expiresAt'<>'null'::jsonb AND
        (jsonb_typeof(p_file->'expiresAt') IS DISTINCT FROM 'string' OR
        NOT pg_input_is_valid(p_file->>'expiresAt','timestamptz'))) OR
      (p_file->'spreadsheetId' IS NOT NULL AND p_file->'spreadsheetId'<>'null'::jsonb AND
        (jsonb_typeof(p_file->'spreadsheetId') IS DISTINCT FROM 'string' OR
        p_file->>'spreadsheetId' !~ '^[A-Za-z0-9_-]{1,128}$')) THEN
      RAISE EXCEPTION 'The export file is invalid.' USING ERRCODE='22023';
    END IF;
  END IF;
  -- Lock order (design section 3): the header, then its detail row.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-export' THEN
    RAISE EXCEPTION 'The device export job does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO detail FROM cc.device_export_jobs e WHERE e.job_id=p_job FOR UPDATE;
  now_at:=clock_timestamp();
  IF job.finished_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','finished','status',job.status);
  END IF;
  IF detail.lease_id IS DISTINCT FROM p_lease OR detail.lease_expires_at IS NULL OR
    detail.lease_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','fenced');
  END IF;
  IF job.cancel_requested_at IS NOT NULL THEN
    -- A cancelled finish keeps no file, and the cancelled count holds the rows left, at least 1.
    UPDATE cc.device_export_jobs SET file_artifact_id=NULL,file_name=NULL,file_size_bytes=NULL,
      file_row_count=NULL,file_column_count=NULL,file_expires_at=NULL,spreadsheet_id=NULL
    WHERE job_id=p_job;
    UPDATE cc.jobs SET status='cancelled',finished_at=now_at,
      cancelled=GREATEST(COALESCE(target_count,0)-succeeded,1) WHERE job_id=p_job;
    PERFORM cc.record_job_change(p_job,true);
    RETURN jsonb_build_object('outcome','finished','status','cancelled');
  END IF;
  IF p_failure IS NOT NULL THEN
    UPDATE cc.jobs SET status='failed',failure=p_failure,finished_at=now_at WHERE job_id=p_job;
    PERFORM cc.record_job_change(p_job,true);
    RETURN jsonb_build_object('outcome','finished','status','failed');
  END IF;
  IF p_file IS NULL THEN
    RAISE EXCEPTION 'The export finish requires a file or a failure.' USING ERRCODE='22023';
  END IF;
  -- The file split reads the stored format under the header and detail locks.
  IF detail.format='csv' THEN
    IF p_file->>'artifactId' IS NULL OR p_file->>'sizeBytes' IS NULL OR p_file->>'expiresAt' IS NULL OR
      (p_file->'spreadsheetId' IS NOT NULL AND p_file->'spreadsheetId'<>'null'::jsonb) THEN
      RAISE EXCEPTION 'The export file is invalid.' USING ERRCODE='22023';
    END IF;
  ELSIF p_file->>'spreadsheetId' IS NULL OR
    (p_file->'artifactId' IS NOT NULL AND p_file->'artifactId'<>'null'::jsonb) OR
    (p_file->'sizeBytes' IS NOT NULL AND p_file->'sizeBytes'<>'null'::jsonb) OR
    (p_file->'expiresAt' IS NOT NULL AND p_file->'expiresAt'<>'null'::jsonb) THEN
    RAISE EXCEPTION 'The export file is invalid.' USING ERRCODE='22023';
  END IF;
  UPDATE cc.device_export_jobs SET file_artifact_id=p_file->>'artifactId',file_name=p_file->>'name',
    file_size_bytes=(p_file->>'sizeBytes')::bigint,file_row_count=(p_file->>'rows')::integer,
    file_column_count=(p_file->>'columns')::integer,file_expires_at=(p_file->>'expiresAt')::timestamptz,
    spreadsheet_id=p_file->>'spreadsheetId'
  WHERE job_id=p_job;
  -- A Sheet ends in its stamp phase, because it has no download to prepare (design section 6).
  UPDATE cc.jobs SET status='completed',succeeded=(p_file->>'rows')::integer,finished_at=now_at,
    phase=CASE WHEN detail.format='sheet' THEN 'create-sheet' ELSE 'prepare-download' END,
    phase_done=0,phase_total=NULL WHERE job_id=p_job;
  PERFORM cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('outcome','finished','status','completed','file',jsonb_build_object(
    'format',detail.format,'name',p_file->>'name','sizeBytes',(p_file->>'sizeBytes')::bigint,
    'rows',(p_file->>'rows')::integer,'columns',(p_file->>'columns')::integer,
    'expiresAt',(p_file->>'expiresAt')::timestamptz,'spreadsheetId',p_file->>'spreadsheetId'));
END;
$$;

-- The stamp before the one Sheet create of an export (design section 6 step 3). It locks the header, then
-- the detail row, as the cancel does, so the stamp and a cancel order one after the other and one wins.
-- A stored cancel request ends the run Cancelled here, before any Sheet exists. The first call stamps
-- sheet_started_at and phase create-sheet and answers `started`, the one permission to create the Sheet.
-- A repeat, including a second run of the lease that claimed before the stamp, keeps the first stamp and
-- answers `repeated`, so one job never creates two Sheets (design section 6).
CREATE FUNCTION cc.start_device_export_sheet(p_customer text,p_job uuid,p_lease uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; detail cc.device_export_jobs; now_at timestamptz;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_lease IS NULL THEN
    RAISE EXCEPTION 'The device export job does not exist.' USING ERRCODE='22023';
  END IF;
  -- Lock order (design section 3): the header, then its detail row.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-export' THEN
    RAISE EXCEPTION 'The device export job does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO detail FROM cc.device_export_jobs e WHERE e.job_id=p_job FOR UPDATE;
  IF detail.format<>'sheet' THEN
    RAISE EXCEPTION 'The device export job is not a Sheet export.' USING ERRCODE='22023';
  END IF;
  now_at:=clock_timestamp();
  IF job.finished_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','finished','status',job.status);
  END IF;
  IF detail.lease_id IS DISTINCT FROM p_lease OR detail.lease_expires_at IS NULL OR
    detail.lease_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','fenced');
  END IF;
  IF job.status<>'running' THEN
    RETURN jsonb_build_object('outcome','finished','status',job.status);
  END IF;
  -- The first stamp is the one permission to create the Sheet. A second run of the same lease that
  -- claimed before the stamp reads it here and answers `repeated` without a write, so two runs never both
  -- reach `spreadsheets.create` (design section 6).
  IF detail.sheet_started_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','repeated','startedAt',detail.sheet_started_at);
  END IF;
  IF job.cancel_requested_at IS NOT NULL THEN
    -- The request landed before the stamp, so no Sheet exists and the run ends Cancelled at once.
    UPDATE cc.jobs SET status='cancelled',finished_at=now_at,
      cancelled=GREATEST(COALESCE(target_count,0)-succeeded,1) WHERE job_id=p_job;
    PERFORM cc.record_job_change(p_job,true);
    RETURN jsonb_build_object('outcome','cancelled');
  END IF;
  UPDATE cc.device_export_jobs SET sheet_started_at=now_at WHERE job_id=p_job;
  UPDATE cc.jobs SET phase='create-sheet',phase_done=0,phase_total=NULL WHERE job_id=p_job;
  PERFORM cc.record_job_change(p_job,false);
  RETURN jsonb_build_object('outcome','started','startedAt',now_at);
END;
$$;

-- The finish of one validation run. It ends the job under the header lock and its detail row, stores
-- the counts, and creates an open plan that expires one hour after the finish when a change is
-- proposed. A stored cancel request, or a failure, ends the job and keeps no report and no plan. A
-- repeated call answers the stored status. An attempt that a newer claim replaced is fenced, so a
-- replayed request cannot publish the report of the attempt before it.
CREATE FUNCTION cc.finish_device_import_job(p_customer text,p_job uuid,p_lease uuid,p_attempt integer,
  p_counts jsonb DEFAULT NULL,
  p_failure text DEFAULT NULL,p_refusal text DEFAULT NULL,p_refusal_text text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; detail cc.device_import_jobs; now_at timestamptz;
  rows_count integer; unchanged_count integer; no_change_count integer; proposed_count integer;
  rejected_count integer; stale_count integer; oldest timestamptz; final_status text; plan jsonb;
BEGIN
  IF p_customer IS NULL OR p_job IS NULL OR p_lease IS NULL OR p_attempt IS NULL OR p_attempt<0 OR
    (p_failure IS NOT NULL AND NOT COALESCE(cc.job_failure_known(p_failure),false)) OR
    (p_refusal IS NULL)<>(p_refusal_text IS NULL) OR
    (p_refusal IS NOT NULL AND p_failure IS NULL) OR
    (p_refusal IS NOT NULL AND (char_length(p_refusal) NOT BETWEEN 1 AND 64 OR
      char_length(p_refusal_text) NOT BETWEEN 1 AND 16438)) THEN
    RAISE EXCEPTION 'The import finish is invalid.' USING ERRCODE='22023';
  END IF;
  IF p_counts IS NOT NULL THEN
    IF jsonb_typeof(p_counts)<>'object' OR
      (CASE WHEN jsonb_typeof(p_counts->'rows')='number' AND pg_input_is_valid(p_counts->>'rows','integer')
        THEN (p_counts->>'rows')::integer NOT BETWEEN 0 AND 50000 ELSE true END) OR
      (CASE WHEN jsonb_typeof(p_counts->'unchanged')='number' AND pg_input_is_valid(p_counts->>'unchanged','integer')
        THEN (p_counts->>'unchanged')::integer<0 ELSE true END) OR
      (CASE WHEN jsonb_typeof(p_counts->'noChangeNeeded')='number' AND pg_input_is_valid(p_counts->>'noChangeNeeded','integer')
        THEN (p_counts->>'noChangeNeeded')::integer<0 ELSE true END) OR
      (CASE WHEN jsonb_typeof(p_counts->'proposed')='number' AND pg_input_is_valid(p_counts->>'proposed','integer')
        THEN (p_counts->>'proposed')::integer<0 ELSE true END) OR
      (CASE WHEN jsonb_typeof(p_counts->'rejected')='number' AND pg_input_is_valid(p_counts->>'rejected','integer')
        THEN (p_counts->>'rejected')::integer<0 ELSE true END) OR
      (CASE WHEN jsonb_typeof(p_counts->'candidateRows')='number' AND pg_input_is_valid(p_counts->>'candidateRows','integer')
        THEN (p_counts->>'candidateRows')::integer NOT BETWEEN 0 AND 50000 ELSE true END) OR
      (CASE WHEN jsonb_typeof(p_counts->'staleDevicesRead')='number' AND pg_input_is_valid(p_counts->>'staleDevicesRead','integer')
        THEN (p_counts->>'staleDevicesRead')::integer<0 ELSE true END) OR
      (p_counts->'oldestObservedAt' IS NOT NULL AND p_counts->'oldestObservedAt'<>'null'::jsonb AND
        (jsonb_typeof(p_counts->'oldestObservedAt')<>'string' OR
        NOT pg_input_is_valid(p_counts->>'oldestObservedAt','timestamptz'))) THEN
      RAISE EXCEPTION 'The import counts are invalid.' USING ERRCODE='22023';
    END IF;
    rows_count:=(p_counts->>'rows')::integer;
    unchanged_count:=(p_counts->>'unchanged')::integer;
    no_change_count:=(p_counts->>'noChangeNeeded')::integer;
    proposed_count:=(p_counts->>'proposed')::integer;
    rejected_count:=(p_counts->>'rejected')::integer;
    stale_count:=(p_counts->>'staleDevicesRead')::integer;
    IF rows_count<>unchanged_count+no_change_count+proposed_count+rejected_count THEN
      RAISE EXCEPTION 'The import counts are invalid.' USING ERRCODE='22023';
    END IF;
    IF p_counts->'oldestObservedAt' IS NOT NULL AND p_counts->'oldestObservedAt'<>'null'::jsonb THEN
      oldest:=(p_counts->>'oldestObservedAt')::timestamptz;
    END IF;
  END IF;
  -- Lock order (design section 3): the header, then its detail row.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-import' THEN
    RAISE EXCEPTION 'The device import job does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO detail FROM cc.device_import_jobs i WHERE i.job_id=p_job FOR UPDATE;
  now_at:=clock_timestamp();
  IF job.finished_at IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','finished','status',job.status);
  END IF;
  IF detail.attempt<>p_attempt OR detail.lease_id IS DISTINCT FROM p_lease OR
    detail.lease_expires_at IS NULL OR detail.lease_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','fenced');
  END IF;
  IF job.cancel_requested_at IS NOT NULL OR p_failure IS NOT NULL THEN
    DELETE FROM cc.device_import_changes WHERE job_id=p_job;
    DELETE FROM cc.device_import_rejections WHERE job_id=p_job;
    DELETE FROM cc.device_import_warnings WHERE job_id=p_job;
    UPDATE cc.device_import_jobs SET rows_read=0,candidate_rows=0,unchanged=0,no_change_needed=0,
      proposed=0,rejected=0,stale_devices_read=0,oldest_observed_at=NULL,refusal=p_refusal,
      refusal_text=p_refusal_text,plan_id=NULL,plan_revision=NULL,plan_state=NULL,plan_expires_at=NULL
    WHERE job_id=p_job;
    IF job.cancel_requested_at IS NOT NULL THEN
      UPDATE cc.jobs SET status='cancelled',finished_at=now_at,
        cancelled=GREATEST(COALESCE(target_count,0)-succeeded,1) WHERE job_id=p_job;
      PERFORM cc.record_job_change(p_job,true);
      RETURN jsonb_build_object('outcome','finished','status','cancelled');
    END IF;
    UPDATE cc.jobs SET status='failed',failure=p_failure,finished_at=now_at WHERE job_id=p_job;
    PERFORM cc.record_job_change(p_job,true);
    RETURN jsonb_build_object('outcome','finished','status','failed');
  END IF;
  IF p_counts IS NULL THEN
    RAISE EXCEPTION 'The import finish requires the counts or a failure.' USING ERRCODE='22023';
  END IF;
  final_status:=CASE WHEN proposed_count=0 AND rejected_count>0 THEN 'completed-with-errors' ELSE 'completed' END;
  UPDATE cc.device_import_jobs SET rows_read=rows_count,candidate_rows=(p_counts->>'candidateRows')::integer,
    unchanged=unchanged_count,no_change_needed=no_change_count,proposed=proposed_count,
    rejected=rejected_count,stale_devices_read=stale_count,oldest_observed_at=oldest,
    plan_id=CASE WHEN proposed_count>0 THEN gen_random_uuid() END,
    plan_revision=CASE WHEN proposed_count>0 THEN 1 END,
    plan_state=CASE WHEN proposed_count>0 THEN 'open' END,
    plan_expires_at=CASE WHEN proposed_count>0 THEN now_at+interval '1 hour' END
  WHERE job_id=p_job
  RETURNING CASE WHEN plan_id IS NULL THEN NULL ELSE jsonb_build_object('planId',plan_id,
    'revision',plan_revision,'state',plan_state,'expiresAt',plan_expires_at) END INTO plan;
  UPDATE cc.jobs SET target_count=rows_count,status=final_status,finished_at=now_at WHERE job_id=p_job;
  PERFORM cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('outcome','finished','status',final_status,'plan',plan);
END;
$$;

-- The recovery of a lost export or validation run (design section 5). A job that no worker claimed
-- within 60 minutes, or whose lease lapsed 15 minutes ago, ends Failed with `interrupted`. A job that
-- holds a cancel request ends Cancelled instead, as the shared cancel rule requires. Each header locks
-- in creation order, then its detail row.
CREATE FUNCTION cc.recover_device_file_jobs(p_customer text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; now_at timestamptz; lost boolean; claimed_at timestamptz; lease_at timestamptz;
  failed jsonb:='[]'::jsonb;
BEGIN
  IF p_customer IS NULL THEN
    RAISE EXCEPTION 'The device export job does not exist.' USING ERRCODE='22023';
  END IF;
  FOR job IN SELECT j.* FROM cc.jobs j WHERE j.customer_id=p_customer AND
      j.kind IN ('device-export','device-import') AND j.status='running' AND j.finished_at IS NULL
      ORDER BY j.created_at,j.display_id FOR UPDATE LOOP
    IF job.kind='device-export' THEN
      SELECT e.first_claimed_at,e.lease_expires_at INTO claimed_at,lease_at
      FROM cc.device_export_jobs e WHERE e.job_id=job.job_id FOR UPDATE;
    ELSE
      SELECT i.first_claimed_at,i.lease_expires_at INTO claimed_at,lease_at
      FROM cc.device_import_jobs i WHERE i.job_id=job.job_id FOR UPDATE;
    END IF;
    -- The clock reads after the header and the detail row.
    now_at:=clock_timestamp();
    lost:=CASE WHEN claimed_at IS NULL THEN job.created_at<=now_at-interval '60 minutes'
      ELSE COALESCE(lease_at,claimed_at)<=now_at-interval '15 minutes' END;
    IF NOT lost THEN CONTINUE; END IF;
    IF job.cancel_requested_at IS NOT NULL THEN
      IF job.kind='device-import' THEN
        DELETE FROM cc.device_import_changes WHERE job_id=job.job_id;
        DELETE FROM cc.device_import_rejections WHERE job_id=job.job_id;
        DELETE FROM cc.device_import_warnings WHERE job_id=job.job_id;
      END IF;
      UPDATE cc.jobs SET status='cancelled',finished_at=now_at,
        cancelled=GREATEST(COALESCE(target_count,0)-succeeded,1) WHERE job_id=job.job_id;
    ELSE
      IF job.kind='device-import' THEN
        DELETE FROM cc.device_import_changes WHERE job_id=job.job_id;
        DELETE FROM cc.device_import_rejections WHERE job_id=job.job_id;
        DELETE FROM cc.device_import_warnings WHERE job_id=job.job_id;
      END IF;
      UPDATE cc.jobs SET status='failed',failure=COALESCE(failure,'interrupted'),finished_at=now_at
      WHERE job_id=job.job_id;
    END IF;
    PERFORM cc.record_job_change(job.job_id,true);
    failed:=failed||jsonb_build_array(jsonb_build_object('jobId',job.job_id,'displayId',job.display_id,
      'status',CASE WHEN job.cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE 'failed' END));
  END LOOP;
  RETURN jsonb_build_object('failed',failed);
END;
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

-- ===== The import plan, the wait, and the cascade (design sections 3 and 7) =====
-- Every function below runs as SECURITY DEFINER, joins the runtime grant block of
-- `deployment/postgres/index.mjs`, and joins the PUBLIC revoke list of this file. An import plan
-- writer keeps the checks of its early read and repeats them after its last blocking lock, before
-- its first write.

-- The plan cancel of design section 7. It locks the IMP header and then its detail row, then the
-- requester and connection rows, checks the plan ID and the revision, and cancels an open plan.
-- Nothing runs, and the report stays. A repeat answers the same plan.
CREATE FUNCTION cc.cancel_device_import_plan(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_plan_id uuid,p_revision integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; detail cc.device_import_jobs; now_at timestamptz; plan jsonb;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
    p_plan_id IS NULL OR p_revision IS NULL OR p_revision<1 THEN
    RAISE EXCEPTION 'The plan cancel request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The early read keeps the built reasons. The header lock follows, and every authority check runs
  -- again after the last lock, before the first write (design section 3 lock order: header, then
  -- detail row, then the requester and connection rows).
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer;
  IF job.job_id IS NULL OR job.kind<>'device-import' OR job.requested_by<>p_actor OR
    NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action IN ('devices:read','devices:write','devices:bulk-actions') AND
      (g.scope='{"kind":"platform"}'::jsonb OR
        (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))
      GROUP BY g.principal_id HAVING count(DISTINCT g.action)=3) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-import' THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  SELECT * INTO detail FROM cc.device_import_jobs i WHERE i.job_id=p_job FOR UPDATE;
  -- The plan_changed_by write takes the requester row through its foreign key, and the publication of
  -- cc.record_job_change takes the connection row. Both lock here, after the header and the detail row
  -- and before the final checks, as cc.request_job_cancel takes them (review round 1, R1).
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  -- The enabled state, the permission version, the visibility, and the grants repeat after the last
  -- blocking lock and before the first write, so an access change that committed during a wait never
  -- lets this call write.
  IF job.requested_by<>p_actor OR NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action IN ('devices:read','devices:write','devices:bulk-actions') AND
      (g.scope='{"kind":"platform"}'::jsonb OR
        (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))
      GROUP BY g.principal_id HAVING count(DISTINCT g.action)=3) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- The clock reads after every lock and every authority check, so a plan that expires during a wait
  -- answers expired.
  now_at:=clock_timestamp();
  IF detail.plan_id IS NULL OR detail.plan_id<>p_plan_id THEN
    RETURN jsonb_build_object('outcome','conflict');
  END IF;
  plan:=jsonb_build_object('planId',detail.plan_id,'revision',detail.plan_revision,
    'state',detail.plan_state,'expiresAt',detail.plan_expires_at,
    'changedBy',detail.plan_changed_by,'changedAt',detail.plan_changed_at);
  IF detail.plan_state='cancelled' THEN
    RETURN jsonb_build_object('outcome','cancelled','plan',plan);
  END IF;
  IF detail.plan_state IS DISTINCT FROM 'open' THEN
    RETURN jsonb_build_object('outcome','conflict','plan',plan);
  END IF;
  -- The clock reads after every lock and every authority check, so a plan that expires during a wait
  -- answers expired and keeps its state.
  IF detail.plan_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','expired','plan',plan,'expiresAt',detail.plan_expires_at);
  END IF;
  IF detail.plan_revision<>p_revision THEN
    RETURN jsonb_build_object('outcome','conflict','plan',plan);
  END IF;
  UPDATE cc.device_import_jobs SET plan_state='cancelled',plan_revision=plan_revision+1,
    plan_changed_by=p_actor,plan_changed_at=now_at WHERE job_id=p_job RETURNING * INTO detail;
  PERFORM cc.record_job_change(p_job,true);
  RETURN jsonb_build_object('outcome','cancelled','plan',jsonb_build_object(
    'planId',detail.plan_id,'revision',detail.plan_revision,'state',detail.plan_state,
    'expiresAt',detail.plan_expires_at,'changedBy',detail.plan_changed_by,'changedAt',detail.plan_changed_at));
END;
$$;

-- The plan lock of Execute (design section 7 step 3). It takes the global access lock, the IMP
-- header, and the detail row, then checks the plan ID, the state, the revision, and the expiry. An
-- executed plan answers its stored receipts, so a repeated Execute creates no job.
CREATE FUNCTION cc.lock_device_import_plan(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_plan_id uuid,p_revision integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; detail cc.device_import_jobs; now_at timestamptz; plan jsonb;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
    p_plan_id IS NULL OR p_revision IS NULL OR p_revision<1 THEN
    RAISE EXCEPTION 'The plan lock request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, as preview creation and confirmation take it. Every
  -- access change takes it too, so the checks below hold to the commit.
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-import' THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF job.requested_by<>p_actor OR NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action IN ('devices:read','devices:write','devices:bulk-actions') AND
      (g.scope='{"kind":"platform"}'::jsonb OR
        (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))
      GROUP BY g.principal_id HAVING count(DISTINCT g.action)=3) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- S1: the header locks before the detail row, as every IMP writer takes them.
  SELECT * INTO detail FROM cc.device_import_jobs i WHERE i.job_id=p_job FOR UPDATE;
  now_at:=clock_timestamp();
  IF detail.plan_id IS NULL OR detail.plan_id<>p_plan_id THEN
    RETURN jsonb_build_object('outcome','conflict');
  END IF;
  plan:=jsonb_build_object('planId',detail.plan_id,'revision',detail.plan_revision,
    'state',detail.plan_state,'expiresAt',detail.plan_expires_at,
    'changedBy',detail.plan_changed_by,'changedAt',detail.plan_changed_at);
  -- A repeat Execute answers the stored receipts with the jobs they name (design section 7).
  IF detail.plan_state='executed' THEN
    RETURN jsonb_build_object('outcome','executed','plan',plan,'receipts',detail.execute_receipts);
  END IF;
  IF detail.plan_state IS DISTINCT FROM 'open' THEN
    RETURN jsonb_build_object('outcome','conflict','plan',plan);
  END IF;
  -- The clock reads after the header and detail waits, so a plan that expires under the lock answers
  -- expired.
  IF detail.plan_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','expired','plan',plan,'expiresAt',detail.plan_expires_at);
  END IF;
  IF detail.plan_revision<>p_revision THEN
    RETURN jsonb_build_object('outcome','conflict','plan',plan);
  END IF;
  RETURN jsonb_build_object('outcome','locked','plan',plan);
END;
$$;

-- The disposition writer of Execute (design section 7 steps 5 and 9). It records one page of at most
-- 250 changes per call, so no call carries the whole plan: `p_devices` marks every change of a conflict
-- device `changed-after-validation`, and `p_dispositions` stores the `not_run_reason` of each named
-- ordinal (review round 1, R2). It locks the IMP header, the detail row, then the change rows.
CREATE FUNCTION cc.mark_device_import_changes(p_actor uuid,p_version integer,p_customer text,p_job uuid,
  p_plan_id uuid,p_devices jsonb,p_dispositions jsonb DEFAULT '[]'::jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; detail cc.device_import_jobs; now_at timestamptz; bad integer; marked integer;
  disposed integer;
BEGIN
  p_dispositions:=COALESCE(p_dispositions,'[]'::jsonb);
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
    p_plan_id IS NULL OR p_devices IS NULL OR jsonb_typeof(p_devices)<>'array' OR
    jsonb_array_length(p_devices)>250 OR jsonb_typeof(p_dispositions)<>'array' OR
    jsonb_array_length(p_dispositions)>250 THEN
    RAISE EXCEPTION 'The plan marks are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_devices) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'string' OR char_length(e #>> '{}') NOT BETWEEN 1 AND 128;
  IF bad>0 OR (SELECT count(DISTINCT e #>> '{}') FROM jsonb_array_elements(p_devices) e)<>
      jsonb_array_length(p_devices) THEN
    RAISE EXCEPTION 'The plan marks are invalid.' USING ERRCODE='22023';
  END IF;
  -- Every disposition names an ordinal of the plan and one stored reason, and one call repeats no
  -- ordinal.
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_dispositions) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      CASE WHEN jsonb_typeof(e->'ordinal')='number' AND pg_input_is_valid(e->>'ordinal','integer')
        THEN (e->>'ordinal')::integer<0 ELSE true END OR
      COALESCE(e->>'reason','') NOT IN ('changed-after-validation','no-change-needed','removed',
        'status-unknown','device-deprovisioned','device-active','device-disabled');
  IF bad>0 OR (SELECT count(DISTINCT (e->>'ordinal')) FROM jsonb_array_elements(p_dispositions) e)<>
      jsonb_array_length(p_dispositions) THEN
    RAISE EXCEPTION 'The plan marks are invalid.' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(7240173008);
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer FOR UPDATE;
  IF job.job_id IS NULL OR job.kind<>'device-import' THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF job.requested_by<>p_actor OR NOT cc.job_visible(p_actor,p_version,p_customer,job.requested_by) THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) OR
    NOT EXISTS(SELECT 1 FROM cc.application_grants g WHERE g.principal_id=p_actor AND
      g.action IN ('devices:read','devices:write','devices:bulk-actions') AND
      (g.scope='{"kind":"platform"}'::jsonb OR
        (g.scope->>'kind'='district' AND g.scope->>'customerId'=p_customer))
      GROUP BY g.principal_id HAVING count(DISTINCT g.action)=3) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  SELECT * INTO detail FROM cc.device_import_jobs i WHERE i.job_id=p_job FOR UPDATE;
  now_at:=clock_timestamp();
  IF detail.plan_id IS NULL OR detail.plan_id<>p_plan_id THEN
    RETURN jsonb_build_object('outcome','conflict');
  END IF;
  IF detail.plan_state IS DISTINCT FROM 'open' OR detail.plan_expires_at<=now_at THEN
    RETURN jsonb_build_object('outcome','expired','expiresAt',detail.plan_expires_at);
  END IF;
  -- S1: the change rows lock after the header and the detail row, before the first write.
  PERFORM 1 FROM cc.device_import_changes c WHERE c.job_id=p_job AND
    (c.device_id IN (SELECT e #>> '{}' FROM jsonb_array_elements(p_devices) e) OR
      c.ordinal IN (SELECT (e->>'ordinal')::integer FROM jsonb_array_elements(p_dispositions) e))
    ORDER BY c.ordinal FOR UPDATE;
  UPDATE cc.device_import_changes c SET not_run_reason='changed-after-validation'
  WHERE c.job_id=p_job AND c.linked_job_id IS NULL AND c.not_run_reason IS NULL AND
    c.device_id IN (SELECT e #>> '{}' FROM jsonb_array_elements(p_devices) e);
  GET DIAGNOSTICS marked=ROW_COUNT;
  -- The named reasons land on changes that hold neither a link nor a reason yet, so a repeated page
  -- keeps the first answer.
  UPDATE cc.device_import_changes c SET not_run_reason=d.reason
  FROM (SELECT (e->>'ordinal')::integer AS ordinal,e->>'reason' AS reason
    FROM jsonb_array_elements(p_dispositions) e) d
  WHERE c.job_id=p_job AND c.ordinal=d.ordinal AND c.linked_job_id IS NULL AND
    c.not_run_reason IS NULL;
  GET DIAGNOSTICS disposed=ROW_COUNT;
  RETURN jsonb_build_object('outcome','marked','marked',marked,'disposed',disposed);
END;
$$;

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
-- It copies cc.device_reader of 016 and accepts those actions.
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

REVOKE ALL ON cc.jobs,cc.job_targets,cc.device_update_previews,cc.device_update_preview_targets,
  cc.device_update_changes,cc.device_update_target_fields,cc.device_update_jobs,
  cc.device_write_overlays,
  cc.job_activity_seen,cc.job_publications,cc.device_export_jobs,cc.device_export_targets,
  cc.device_import_jobs,cc.device_import_changes,cc.device_import_rejections,cc.device_import_warnings
  FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.job_display_id(text,bigint),cc.job_visible(uuid,integer,text,uuid),
  cc.visible_device_sync(uuid,integer,text),cc.job_publication_element(cc.jobs,cc.job_publications),
  cc.record_job_change(uuid,boolean,jsonb,jsonb,integer),cc.read_job_publications(text,integer),
  cc.complete_job_publications(text,jsonb),
  cc.close_refresh_job(uuid,text),cc.write_capable(uuid,text,text),
  cc.device_update_stop_reason(text,uuid,integer,integer,text),cc.job_failure_known(text),
  cc.purge_jobs(text,integer),
  cc.create_device_update_preview(uuid,integer,text,integer,text,jsonb,text,jsonb,integer,text),
  cc.open_device_update_preview(uuid,integer,text,integer,text,jsonb,integer,text),
  cc.add_device_update_preview_targets(uuid,integer,text,uuid,jsonb),
  cc.seal_device_update_preview(uuid,integer,text,uuid,text),
  cc.read_device_update_preview_manifest_page(uuid,integer,text,uuid,integer),
  cc.cancel_device_import_plan(uuid,integer,text,uuid,uuid,integer),
  cc.lock_device_import_plan(uuid,integer,text,uuid,uuid,integer),
  cc.mark_device_import_changes(uuid,integer,text,uuid,uuid,jsonb,jsonb),
  cc.read_device_update_preview_manifest(uuid,integer,text,uuid),
  cc.job_reader(uuid,integer),cc.read_google_drive_access(uuid,integer),
  cc.record_job_activity_seen(uuid,integer),
  cc.job_cancel_requested(text,uuid),
  cc.create_device_export_job(uuid,integer,text,text,text,text,text,text[],jsonb,uuid,text),
  cc.device_export_credential(uuid,integer,text,integer),
  cc.create_device_import_job(uuid,integer,text,text,text,text,bigint,text[],uuid,text,text,integer,text,text),
  cc.claim_device_export_job(text,uuid,uuid),cc.claim_device_import_job(text,uuid,uuid),
  cc.renew_device_export_job(text,uuid,uuid,text,integer,integer),
  cc.renew_device_import_job(text,uuid,uuid,integer,text,integer,integer),
  cc.store_device_import_lines(text,uuid,uuid,integer,jsonb),
  cc.store_device_import_source(text,uuid,uuid,integer,text,bigint),
  cc.start_device_export_sheet(text,uuid,uuid),
  cc.finish_device_export_job(text,uuid,uuid,jsonb,text),
  cc.finish_device_import_job(text,uuid,uuid,integer,jsonb,text,text,text),
  cc.recover_device_file_jobs(text) FROM PUBLIC;