-- Audit card 12: the change report job types, the shared RPT prefix, and their two gated reads
-- (audit design section 8 and section 11 card 12).
--
-- Both report types share the `change-report` kind, the `RPT` display prefix, and the one
-- `cc.job_number_rpt` sequence. Their type rows hold `audit:read` as the start permission, so
-- `cc.create_job` refuses a caller without it and `cc.begin_job_execution` records a refused run
-- when the run subject loses it, with no change to either function. Both rows keep a null
-- `audit_entity_type`, so a report execution writes no index row.

CREATE SEQUENCE cc.job_number_rpt;

-- The 040 `jobs_type_check` joins both report type names.
ALTER TABLE cc.jobs DROP CONSTRAINT jobs_type_check;
ALTER TABLE cc.jobs ADD CONSTRAINT jobs_type_check CHECK(type IN ('deviceUpdate','deviceStatus',
  'deviceCommand','deviceImportApply','deviceImportValidate','deviceExport','deviceSync',
  'deviceFullSync','userSync','userFullSync','orgUnitSync','userSchemaSync','userSchemaChange',
  'userAttributeUpdate','deviceChangeReport','userChangeReport'));

-- The 027 `jobs_kind_check` joins the report kind, and `jobs_display_id_check` joins `RPT`.
ALTER TABLE cc.jobs DROP CONSTRAINT jobs_kind_check;
ALTER TABLE cc.jobs ADD CONSTRAINT jobs_kind_check CHECK(kind IN ('inventory-refresh',
  'device-update','device-command','device-status','device-export','device-import',
  'user-schema-change','user-attribute-update','device-import-apply','change-report'));
ALTER TABLE cc.jobs DROP CONSTRAINT jobs_display_id_check;
ALTER TABLE cc.jobs ADD CONSTRAINT jobs_display_id_check
  CHECK(display_id ~ '^(UPD|REF|CMD|STS|EXP|IMP|CAT|UAT|CHG|RPT)-[0-9]{3,}$');

INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action,coverage_any_actions,requires_write_capable,coverage_all_actions,
  audit_entity_type)
  VALUES('deviceChangeReport','change-report','device','RPT','cc.job_number_rpt',
      ARRAY['audit:read'],'jobs:manage',NULL,NULL,false,NULL,NULL),
    ('userChangeReport','change-report','user','RPT','cc.job_number_rpt',
      ARRAY['audit:read'],'jobs:manage',NULL,NULL,false,NULL,NULL);
DO $$
BEGIN
  IF (SELECT count(*) FROM cc.job_type_kinds k WHERE k.type IN ('deviceChangeReport','userChangeReport')
      AND k.kind='change-report' AND k.display_prefix='RPT' AND
      k.number_sequence='cc.job_number_rpt'::regclass AND k.start_permissions=ARRAY['audit:read'] AND
      k.cancel_permission='jobs:manage' AND k.coverage_action IS NULL AND
      k.coverage_any_actions IS NULL AND NOT k.requires_write_capable AND
      k.coverage_all_actions IS NULL AND k.audit_entity_type IS NULL)<>2 OR
      (SELECT count(*) FROM cc.job_type_kinds k WHERE k.type='deviceChangeReport'
        AND k.entity_type='device')<>1 OR
      (SELECT count(*) FROM cc.job_type_kinds k WHERE k.type='userChangeReport'
        AND k.entity_type='user')<>1 THEN
    RAISE EXCEPTION 'The change report job type rows are missing.';
  END IF;
END;
$$;

-- Open point 2: the history read of the report start. The entity history is the index rows of one
-- entity in the connection customer of cc.audit_reader, newest first, at most 100,000 rows. A null
-- connection answers an empty array. The gate is the first statement, so the 42501 refusal passes
-- through unchanged before any argument or row is read.
CREATE FUNCTION cc.read_entity_history(p_actor uuid,p_version integer,p_entity_type text,
  p_entity_id text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; history jsonb;
BEGIN
  connection:=cc.audit_reader(p_actor,p_version);
  IF p_entity_type IS NULL OR p_entity_type NOT IN ('device','user') OR p_entity_id IS NULL OR
      char_length(p_entity_id) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'The entity history request is invalid.' USING ERRCODE='22023';
  END IF;
  IF connection.customer_id IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'jobId',entry.job_id,
      'executionId',entry.execution_id,
      'displayId',entry.display_id,
      'type',entry.type,
      'itemKey',entry.item_key,
      'batch',entry.batch,
      'outcome',entry.outcome,
      'recordedAt',to_char(entry.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'begunAt',to_char(entry.begun_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'actorId',entry.actor_id) ORDER BY entry.recorded_at DESC,entry.execution_id DESC,
        entry.item_key ASC),'[]'::jsonb)
    INTO history
  FROM (
    SELECT x.job_id,x.execution_id,j.display_id,j.type,x.item_key,x.batch,x.outcome,
      x.recorded_at,e.begun_at,x.actor_id
    FROM cc.entity_job_index x
    JOIN cc.jobs j ON j.job_id=x.job_id
    JOIN cc.job_executions e ON e.execution_id=x.execution_id
    WHERE x.customer_id=connection.customer_id AND x.entity_type=p_entity_type AND
      x.entity_id=p_entity_id
    ORDER BY x.recorded_at DESC,x.execution_id DESC,x.item_key ASC
    LIMIT 100000
  ) entry;
  RETURN history;
END;
$$;
REVOKE ALL ON FUNCTION cc.read_entity_history(uuid,integer,text,text) FROM PUBLIC;

-- Open point 3: the report execution read of the report file route. It keeps the answer shape of
-- cc.read_export_execution (046-export-jobs.sql, merged by 071-soft-delete-jobs.sql), gates on
-- cc.audit_reader instead of cc.job_visible, and matches the change-report kind. A missing job, a
-- job of another kind, or a job of another customer answers null.
CREATE FUNCTION cc.read_report_execution(p_actor uuid,p_version integer,p_customer text,
  p_display_id text,p_number integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; job cc.jobs; execution cc.job_executions;
BEGIN
  connection:=cc.audit_reader(p_actor,p_version);
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_display_id IS NULL OR
      (p_number IS NOT NULL AND p_number<1) THEN
    RAISE EXCEPTION 'The report read is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.customer_id=p_customer AND j.display_id=p_display_id
    AND j.deleted_at IS NULL AND j.kind='change-report' AND j.type IS NOT NULL;
  IF job.job_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF p_number IS NULL THEN
    SELECT * INTO execution FROM cc.job_executions e WHERE e.job_id=job.job_id
      ORDER BY e.number DESC LIMIT 1;
  ELSE
    SELECT * INTO execution FROM cc.job_executions e WHERE e.job_id=job.job_id AND
      e.number=p_number;
  END IF;
  RETURN jsonb_build_object('jobId',job.job_id,
    'visible',true,
    -- The folder of the job in the job file store, as cc.read_export_execution answers it.
    'folder',job.job_id::text,
    'execution',CASE WHEN execution.execution_id IS NULL THEN NULL ELSE
      jsonb_build_object('number',execution.number,'executionId',execution.execution_id,
        'status',execution.status) END);
END;
$$;
REVOKE ALL ON FUNCTION cc.read_report_execution(uuid,integer,text,text,integer) FROM PUBLIC;