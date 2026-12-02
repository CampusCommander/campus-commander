-- The job detail read cache of the fan-out addendum sections 10.1 to 10.3 (card B6a). The batch
-- files stay the record. These tables rebuild from the files on the first read of a job, so they
-- are never the source of an outcome (J16, J17). Every object here is new. No table, index,
-- function, or row of 001 to 035 changes.

-- Section 10.1. One row per operation and changed field. A command or a status operation holds one
-- row at position 0 with no field, and an update operation holds one row per changed field at the
-- 1-based position of its field in the contract order. UNLOGGED: the table is a cache, so a crash
-- empties it and the next read reloads it. The load and read rows are UNLOGGED too, so a crash
-- empties them with the items and the loader cannot skip a batch that lost its rows.
-- The job_id carries no foreign key: a first load inserts 100,000 rows, and a per-row check of the
-- same job costs a third of the load (card B6a). The batch row that the writer reads proves the job,
-- the delete below removes the rows of a deleted job, and `finish_job_detail_load` keeps its foreign
-- key, so a load whose job vanished before the commit fails and writes no orphan row.
CREATE UNLOGGED TABLE cc.job_detail_items (
  job_id uuid NOT NULL,
  operation_number integer NOT NULL CHECK(operation_number>=1),
  field_position integer NOT NULL CHECK(field_position BETWEEN 0 AND 5),
  batch integer NOT NULL CHECK(batch>=0),
  entity_id text NOT NULL,
  serial_number text NOT NULL,
  org_unit_path text NOT NULL,
  -- The written field of an update row. A command or a status row holds no field.
  field text CHECK(field IS NULL OR field IN ('annotatedLocation','annotatedAssetId',
    'annotatedUser','notes','orgUnitPath')),
  baseline_value text,
  -- A status row takes the item-level request. An update row takes the field request.
  requested_value text,
  outcome text NOT NULL CHECK(outcome IN ('pending','issued','succeeded','failed','unknown',
    'skipped','expired','cancelled')),
  reason text,
  google_status integer CHECK(google_status IS NULL OR google_status BETWEEN 100 AND 599),
  google_reason text,
  observed_value text,
  observed_at timestamptz,
  -- The item observation time, else the batch changed_at (section 10.2).
  updated_at timestamptz NOT NULL,
  command_id text CHECK(command_id IS NULL OR command_id ~ '^[0-9]{1,20}$'),
  command_state text CHECK(command_state IS NULL OR
    command_state IN ('pending-delivery','sent','acknowledged')),
  command_expires_at timestamptz,
  -- The two evidence columns that the operation answer carries beside the addendum table
  -- (jobs.ts:768, jobs.ts:776).
  verified_by text CHECK(verified_by IS NULL OR verified_by IN ('write-response','read-back')),
  command_executed_at timestamptz,
  PRIMARY KEY(job_id,operation_number,field_position),
  -- Position 0 holds a command or a status row. An update row holds a field.
  CHECK((field_position=0)=(field IS NULL))
);
-- Section 10.1. The attention filter and the latest activity samples read this index. Only the
-- attention outcomes fill it: a load of 100,000 succeeded items writes no entry (card B6a). The
-- other reads of section 10.3 name a job and an operation, so they read the primary key. The
-- first-load check proves each read keeps the plan it had with the full index.
CREATE INDEX job_detail_items_attention ON cc.job_detail_items(job_id,outcome,updated_at DESC,
  operation_number,field_position) WHERE outcome IN ('failed','unknown','expired');

-- Section 10.1. A deleted job takes its detail rows with it. The table holds no foreign key to
-- cc.jobs (see above), so this trigger carries the cascade that the key carried before card B6a.
CREATE FUNCTION cc.delete_job_detail_rows() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  DELETE FROM cc.job_detail_items d WHERE d.job_id=OLD.job_id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER job_detail_items_delete AFTER DELETE ON cc.jobs
  FOR EACH ROW EXECUTE FUNCTION cc.delete_job_detail_rows();

-- Section 10.2. The result version and status that the loader wrote for each batch. The loader
-- compares this row with cc.job_batches and reloads a changed batch.
CREATE UNLOGGED TABLE cc.job_detail_loads (
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  batch integer NOT NULL CHECK(batch>=0),
  result_version integer NOT NULL CHECK(result_version>=0),
  status text NOT NULL CHECK(status IN ('pending','starting','running','awaiting-devices',
    'settled','cancelled','skipped')),
  loaded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(job_id,batch)
);

-- Section 10.2 step 4. The last load of each job. A row older than 30 minutes expires the job.
CREATE UNLOGGED TABLE cc.job_detail_reads (
  job_id uuid PRIMARY KEY REFERENCES cc.jobs(job_id) ON DELETE CASCADE,
  last_read_at timestamptz NOT NULL
);

-- Section 10.2 steps 1 and 2. The call takes the job's transaction advisory lock and answers each
-- batch whose result version or status differs from its load row. The answer holds the facts that
-- the loader needs, so one call covers every changed batch.
CREATE FUNCTION cc.begin_job_detail_load(p_customer text,p_job uuid)
RETURNS TABLE(batch integer,first_item integer,item_count integer,status text,
  result_version integer,input_artifact_id text,result_artifact_id text,close_reason text,
  changed_at text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
BEGIN
  IF p_customer IS NULL OR p_job IS NULL THEN
    RAISE EXCEPTION 'The job detail load is invalid.' USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer) THEN
    RAISE EXCEPTION 'The job does not belong to this customer.' USING ERRCODE='42501';
  END IF;
  -- Two readers of one job load it once: the second waits here, then sees no changed batch.
  PERFORM pg_advisory_xact_lock(hashtextextended('cc.job-detail:'||p_job::text,0));
  RETURN QUERY
    SELECT b.batch,b.first_item,b.item_count,b.status,b.result_version,b.input_artifact_id,
      b.result_artifact_id,b.close_reason,
      to_char(b.changed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    FROM cc.job_batches b
    LEFT JOIN cc.job_detail_loads l ON l.job_id=b.job_id AND l.batch=b.batch
    WHERE b.job_id=p_job AND (l.job_id IS NULL OR l.result_version<>b.result_version
      OR l.status<>b.status)
    ORDER BY b.batch;
END;
$$;

-- Section 10.2 step 3. The one writer of the item table. One pass: it deletes the rows of the
-- batch, inserts the rows that lie inside the batch, and refuses a value that the table bounds or
-- a row outside the batch. The block answers one refusal code whatever the violated bound, so the
-- loader sees one failure class (section 10.2 step 3).
CREATE FUNCTION cc.replace_job_detail_batch(p_job uuid,p_batch integer,p_version integer,
  p_status text,p_rows jsonb) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE batch_row cc.job_batches; inserted integer; wanted integer;
BEGIN
  IF p_job IS NULL OR p_batch IS NULL OR p_version IS NULL OR p_status IS NULL OR p_rows IS NULL OR
    p_batch<0 OR p_version<0 OR
    p_status NOT IN ('pending','starting','running','awaiting-devices','settled','cancelled',
      'skipped') THEN
    RAISE EXCEPTION 'The job detail batch is invalid.' USING ERRCODE='22023';
  END IF;
  IF jsonb_typeof(p_rows)<>'array' OR jsonb_array_length(p_rows)>5000 THEN
    RAISE EXCEPTION 'The job detail batch is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO batch_row FROM cc.job_batches b WHERE b.job_id=p_job AND b.batch=p_batch;
  IF batch_row.job_id IS NULL THEN
    RAISE EXCEPTION 'The job batch does not exist.' USING ERRCODE='22023';
  END IF;
  wanted:=jsonb_array_length(p_rows);
  BEGIN
    -- Delete by the operation range of the batch: the primary key (job_id,operation_number,
    -- field_position) answers it with a range scan of the batch rows. A predicate on the batch
    -- column alone holds no index, so it would scan every row that earlier batches of the same job
    -- inserted, and a first load of 100,000 items would scan about ten million rows. Every row of
    -- the batch lies inside this range; the insert below refuses a row outside it.
    DELETE FROM cc.job_detail_items d WHERE d.job_id=p_job AND d.operation_number
      BETWEEN batch_row.first_item AND batch_row.first_item+batch_row.item_count-1;
    INSERT INTO cc.job_detail_items(job_id,operation_number,field_position,batch,entity_id,
      serial_number,org_unit_path,field,baseline_value,requested_value,outcome,reason,
      google_status,google_reason,observed_value,observed_at,updated_at,command_id,command_state,
      command_expires_at,verified_by,command_executed_at)
    -- One recordset parse per batch in place of 20 `->>` reads and casts per row (card B6a).
    SELECT p_job,e."operationNumber",e."fieldPosition",p_batch,e."entityId",e."serialNumber",
      e."orgUnitPath",e."field",e."baselineValue",e."requestedValue",e."outcome",e."reason",
      e."googleStatus",e."googleReason",e."observedValue",e."observedAt",e."updatedAt",
      e."commandId",e."commandState",e."commandExpiresAt",e."verifiedBy",e."commandExecutedAt"
    FROM jsonb_to_recordset(p_rows) AS e("operationNumber" integer,"fieldPosition" integer,
      "entityId" text,"serialNumber" text,"orgUnitPath" text,"field" text,
      "baselineValue" text,"requestedValue" text,"outcome" text,"reason" text,
      "googleStatus" integer,"googleReason" text,"observedValue" text,
      "observedAt" timestamptz,"updatedAt" timestamptz,"commandId" text,
      "commandState" text,"commandExpiresAt" timestamptz,"verifiedBy" text,
      "commandExecutedAt" timestamptz)
    WHERE e."operationNumber" BETWEEN batch_row.first_item
      AND batch_row.first_item+batch_row.item_count-1;
    GET DIAGNOSTICS inserted = ROW_COUNT;
    IF inserted<>wanted THEN
      RAISE EXCEPTION 'The job detail rows are invalid.' USING ERRCODE='22023';
    END IF;
  EXCEPTION WHEN data_exception OR integrity_constraint_violation THEN
    RAISE EXCEPTION 'The job detail rows are invalid.' USING ERRCODE='22023';
  END;
  INSERT INTO cc.job_detail_loads(job_id,batch,result_version,status,loaded_at)
    VALUES(p_job,p_batch,p_version,p_status,clock_timestamp())
    ON CONFLICT(job_id,batch) DO UPDATE SET result_version=EXCLUDED.result_version,
      status=EXCLUDED.status,loaded_at=EXCLUDED.loaded_at;
  RETURN inserted;
END;
$$;

-- Section 10.2 step 4. The commit of the load sets the read time. The expire step reads it.
CREATE FUNCTION cc.finish_job_detail_load(p_job uuid) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE read_at timestamptz;
BEGIN
  IF p_job IS NULL THEN
    RAISE EXCEPTION 'The job detail read is invalid.' USING ERRCODE='22023';
  END IF;
  INSERT INTO cc.job_detail_reads(job_id,last_read_at) VALUES(p_job,clock_timestamp())
    ON CONFLICT(job_id) DO UPDATE SET last_read_at=EXCLUDED.last_read_at
    RETURNING last_read_at INTO read_at;
  RETURN read_at;
END;
$$;

-- Section 10.2 step 5. The job service tick deletes the rows of each job whose last read is older
-- than 30 minutes. A job that another transaction is loading keeps its rows, because that
-- transaction holds the advisory lock. A job that a reader refreshed while this pass waited for
-- the lock keeps its rows too, so the expiry decision names the current read time and not the
-- time of the pass start.
CREATE FUNCTION cc.expire_job_details() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE expired record; removed integer:=0;
BEGIN
  FOR expired IN SELECT r.job_id FROM cc.job_detail_reads r
    WHERE r.last_read_at<clock_timestamp()-interval '30 minutes' ORDER BY r.job_id LOOP
    IF NOT pg_try_advisory_xact_lock(hashtextextended('cc.job-detail:'||expired.job_id::text,0))
    THEN
      CONTINUE;
    END IF;
    -- The lock may have waited for a loader. Recheck the read time before any delete.
    IF NOT EXISTS(SELECT 1 FROM cc.job_detail_reads r WHERE r.job_id=expired.job_id
      AND r.last_read_at<clock_timestamp()-interval '30 minutes') THEN
      CONTINUE;
    END IF;
    DELETE FROM cc.job_detail_items d WHERE d.job_id=expired.job_id;
    DELETE FROM cc.job_detail_loads l WHERE l.job_id=expired.job_id;
    DELETE FROM cc.job_detail_reads r WHERE r.job_id=expired.job_id;
    removed:=removed+1;
  END LOOP;
  RETURN removed;
END;
$$;

REVOKE ALL ON cc.job_detail_items, cc.job_detail_loads, cc.job_detail_reads FROM PUBLIC;
-- The delete trigger answers the job delete, not a caller, so no role takes EXECUTE on it.
REVOKE ALL ON FUNCTION cc.delete_job_detail_rows() FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.begin_job_detail_load(text,uuid),
  cc.replace_job_detail_batch(uuid,integer,integer,text,jsonb),
  cc.finish_job_detail_load(uuid),cc.expire_job_details() FROM PUBLIC;