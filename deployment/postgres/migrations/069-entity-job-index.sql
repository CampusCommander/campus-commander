-- Audit card 4: the entity-to-job index table, its append-only guard, and the definer writer
-- (audit design sections 2.1, 2.2, 2.3, 2.4, and section 11 card 4).
--
-- The index holds one row for each entity that a write job targeted, with its outcome. It is
-- append-only: the runtime role holds no table grant, and every write goes through
-- cc.record_entity_jobs. Card 3's cc.refuse_audit_change() guards UPDATE, DELETE, and TRUNCATE
-- for every role, the table owner included.

-- Section 2.1. The columns, checks, references, and primary key of the design table.
CREATE TABLE cc.entity_job_index (
  customer_id text NOT NULL REFERENCES cc.google_connection(customer_id),
  entity_type text NOT NULL CHECK(entity_type IN ('device','user','userCategory')),
  item_key text NOT NULL CHECK(char_length(item_key) BETWEEN 1 AND 200),
  entity_id text CHECK(entity_id IS NULL OR char_length(entity_id) BETWEEN 1 AND 200),
  job_id uuid NOT NULL REFERENCES cc.jobs(job_id),
  execution_id uuid NOT NULL REFERENCES cc.job_executions(execution_id),
  batch integer CHECK(batch IS NULL OR batch>=0),
  outcome text NOT NULL CHECK(outcome IN ('succeeded','failed')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_id uuid REFERENCES cc.application_principals(id),
  PRIMARY KEY(execution_id,item_key),
  -- Section 2.1: entity_id is null only for an unresolved category create (section 2.2).
  CONSTRAINT entity_job_index_unresolved_category
    CHECK(entity_id IS NOT NULL OR (entity_type='userCategory' AND outcome='failed'))
);

-- Section 2.4. The primary key above serves the entries of one execution. These three indexes
-- serve the entries of one job and both Audit history reads.
CREATE INDEX entity_job_index_job ON cc.entity_job_index(job_id,item_key);
CREATE INDEX entity_job_index_entity_history
  ON cc.entity_job_index(customer_id,entity_type,entity_id,recorded_at DESC,execution_id DESC);
CREATE INDEX entity_job_index_type_history
  ON cc.entity_job_index(customer_id,entity_type,recorded_at DESC,execution_id DESC);

-- Section 2.2. The write types that produce index rows hold their entity type in the type row.
-- Every other type holds null and writes no row.
ALTER TABLE cc.job_type_kinds ADD COLUMN audit_entity_type text
  CHECK(audit_entity_type IS NULL OR audit_entity_type IN ('device','user','userCategory'));
COMMENT ON COLUMN cc.job_type_kinds.audit_entity_type IS
  'The entity type of index rows: device, user, or userCategory. Null writes no row.';
UPDATE cc.job_type_kinds SET audit_entity_type='device'
  WHERE type IN ('deviceUpdate','deviceStatus','deviceCommand','deviceImportApply');
UPDATE cc.job_type_kinds SET audit_entity_type='userCategory' WHERE type='userSchemaChange';
UPDATE cc.job_type_kinds SET audit_entity_type='user' WHERE type='userAttributeUpdate';
DO $$
BEGIN
  IF (SELECT count(*) FROM cc.job_type_kinds WHERE audit_entity_type IS NOT NULL)<>6 OR
      (SELECT count(*) FROM cc.job_type_kinds WHERE type IN
        ('deviceUpdate','deviceStatus','deviceCommand','deviceImportApply')
        AND audit_entity_type='device')<>4 OR
      (SELECT count(*) FROM cc.job_type_kinds WHERE type='userSchemaChange'
        AND audit_entity_type='userCategory')<>1 OR
      (SELECT count(*) FROM cc.job_type_kinds WHERE type='userAttributeUpdate'
        AND audit_entity_type='user')<>1 THEN
    RAISE EXCEPTION 'The audit entity type rows are missing.';
  END IF;
END;
$$;

-- Section 2.3 Append-only row. Card 3's trigger function keeps its single definition.
CREATE TRIGGER entity_job_index_append_only BEFORE UPDATE OR DELETE ON cc.entity_job_index
  FOR EACH ROW EXECUTE FUNCTION cc.refuse_audit_change();
CREATE TRIGGER entity_job_index_no_truncate BEFORE TRUNCATE ON cc.entity_job_index
  FOR EACH STATEMENT EXECUTE FUNCTION cc.refuse_audit_change();

-- Section 2.3 Writer, Terminal fence, and Retry rows. The writer fences the customer, refuses a
-- type without an audit entity type, inserts the rows with ON CONFLICT DO NOTHING, and answers
-- the number of inserted rows. `job_id`, `entity_type`, and `actor_id` come from the database
-- rows, never from the caller.
CREATE FUNCTION cc.record_entity_jobs(p_customer text,p_execution uuid,p_rows jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; job_key uuid; entity_type text;
  bad integer; inserted integer;
BEGIN
  IF p_customer IS NULL OR p_execution IS NULL OR p_rows IS NULL OR
      jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'The entity job index request is invalid.' USING ERRCODE='22023';
  END IF;
  IF jsonb_array_length(p_rows)>1000 THEN
    RAISE EXCEPTION 'The entity job index request is invalid.' USING ERRCODE='22023';
  END IF;
  -- Every element is one result row: an object with `itemKey`, `entityId`, `outcome`, and
  -- `batch`. `entityId` and `batch` take JSON null. Any element that breaks a column rule
  -- refuses the whole call with 22023 before any lock or insert.
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_rows) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      NOT (e ? 'itemKey') OR NOT (e ? 'entityId') OR NOT (e ? 'outcome') OR NOT (e ? 'batch') OR
      jsonb_typeof(e->'itemKey') IS DISTINCT FROM 'string' OR
      char_length(e->>'itemKey') NOT BETWEEN 1 AND 200 OR
      jsonb_typeof(e->'entityId') NOT IN ('string','null') OR
      (jsonb_typeof(e->'entityId')='string' AND
        char_length(e->>'entityId') NOT BETWEEN 1 AND 200) OR
      jsonb_typeof(e->'outcome') IS DISTINCT FROM 'string' OR
      e->>'outcome' NOT IN ('succeeded','failed') OR
      jsonb_typeof(e->'batch') NOT IN ('number','null') OR
      (jsonb_typeof(e->'batch')='number' AND
        ((e->>'batch')::numeric<0 OR (e->>'batch')::numeric>2147483647 OR
          (e->>'batch')::numeric<>trunc((e->>'batch')::numeric)));
  IF bad>0 THEN
    RAISE EXCEPTION 'The entity job index request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The customer fence. The job row locks FOR KEY SHARE first and the execution FOR SHARE
  -- second, in the same order as cc.finalize_job_execution's FOR UPDATE locks (eng-lead ruling
  -- P1). A concurrent summary therefore waits for an open page and never forms a lock cycle.
  SELECT e.job_id INTO job_key FROM cc.job_executions e WHERE e.execution_id=p_execution;
  IF job_key IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job_key AND j.customer_id=p_customer
    FOR KEY SHARE;
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.execution_id=p_execution FOR SHARE;
  SELECT t.audit_entity_type INTO entity_type FROM cc.job_type_kinds t WHERE t.type=job.type;
  IF entity_type IS NULL THEN
    RAISE EXCEPTION 'The job type writes no entity index.' USING ERRCODE='22023';
  END IF;
  -- The null identity rule of section 2.2: only an unresolved category create holds a null
  -- entity_id, so a null entityId needs the userCategory type and the failed outcome.
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_rows) e
      WHERE jsonb_typeof(e->'entityId')='null' AND
        NOT (entity_type='userCategory' AND e->>'outcome'='failed')) THEN
    RAISE EXCEPTION 'The entity job index request is invalid.' USING ERRCODE='22023';
  END IF;
  -- The terminal fence: a terminal execution inserts nothing and answers 0, so a replay of a
  -- final execution succeeds.
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RETURN 0;
  END IF;
  -- job_id and actor_id come from the execution, entity_type from the type row. The caller
  -- supplies none of the three. ON CONFLICT (execution_id,item_key) DO NOTHING keeps a retried
  -- page idempotent, and the answer counts only inserted rows.
  INSERT INTO cc.entity_job_index(customer_id,entity_type,item_key,entity_id,job_id,execution_id,
    batch,outcome,actor_id)
  SELECT p_customer,entity_type,e->>'itemKey',e->>'entityId',execution.job_id,p_execution,
    CASE WHEN jsonb_typeof(e->'batch')='number'
      THEN trunc((e->>'batch')::numeric)::integer END,
    e->>'outcome',execution.run_subject
  FROM jsonb_array_elements(p_rows) e
  ON CONFLICT (execution_id,item_key) DO NOTHING;
  GET DIAGNOSTICS inserted=ROW_COUNT;
  RETURN inserted;
END;
$$;

-- The runtime role gets no table grant; index.mjs grants EXECUTE on the writer only. PUBLIC
-- holds nothing on either object.
REVOKE ALL ON cc.entity_job_index FROM PUBLIC;
REVOKE ALL ON FUNCTION cc.record_entity_jobs(text,uuid,jsonb) FROM PUBLIC;