-- Audit performance seed: two years at the HIGH estimate of
-- docs/research/audit-technical-design.md section 9.
--
-- Run as the migration role on a fresh database (migrations 001 to 075 applied):
--   1,040,000 cc.entity_job_index rows over 7,840 jobs and executions
--   150,000 cc.security_events platform actions
--   7,000 devices, 30,000 users, 20 job owners, 1 auditor
--
-- Every insert is a plain INSERT. The append-only triggers stay enabled, and no
-- table is truncated, updated, or deleted. All times are relative to the seed
-- clock (the time this file runs), and every identity is a deterministic UUID or
-- example value (`example.org`, `DEV-000001`, `USER-000001`).

BEGIN;

DO $$
BEGIN
  IF EXISTS(SELECT 1 FROM cc.google_connection) THEN
    RAISE EXCEPTION 'The audit perf seed needs a fresh database with no Google connection.';
  END IF;
END;
$$;

CREATE TEMP TABLE perf_params ON COMMIT DROP AS
  SELECT date_trunc('second', clock_timestamp()) AS anchor;

-- A deterministic RFC 4122 version-4 UUID: the API contract parses surfaced UUIDs strictly.
CREATE FUNCTION pg_temp.perf_uuid(p_label text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT (substr(h,1,8)||'-'||substr(h,9,4)||'-4'||substr(h,14,3)||'-8'||substr(h,18,3)||'-'||substr(h,21,12))::uuid
  FROM (SELECT md5(p_label) AS h) s;
$$;

-- The auditor principal that measure.mjs calls cc.read_audit_records as.
INSERT INTO cc.application_principals(id,issuer,subject,display_name)
  VALUES(pg_temp.perf_uuid('cc-audit-perf-auditor'),'https://perf.example.org','auditor',
    'Audit Perf Auditor');
INSERT INTO cc.application_grants(principal_id,action,scope)
  VALUES(pg_temp.perf_uuid('cc-audit-perf-auditor'),'audit:read','{"kind":"platform"}'::jsonb);

-- 20 job owners.
INSERT INTO cc.application_principals(id,issuer,subject,display_name)
  SELECT pg_temp.perf_uuid('cc-audit-perf-owner:'||i),'https://perf.example.org',
    'owner-'||lpad(i::text,2,'0'),'Job Owner '||lpad(i::text,2,'0')
  FROM generate_series(1,20) AS i;

-- One Google connection (example customer and domain).
INSERT INTO cc.google_credentials(id,generation,customer_id,envelope,client_id,delegated_subject)
  VALUES(pg_temp.perf_uuid('cc-audit-perf-credential'),1,'C0auditperf01',
    '{"format":1,"keyId":"perf-key","iv":"0123456789abcdef","tag":"0123456789abcdefghijkl","ciphertext":"cGVyZg"}'::jsonb,
    '123456','admin@example.org');
INSERT INTO cc.google_connection(customer_id,credential_id,generation,observation,observed_at,
  confirmed_by,encryption_key_id)
  VALUES('C0auditperf01',pg_temp.perf_uuid('cc-audit-perf-credential'),1,
    '{"customerId":"C0auditperf01","primaryDomain":"example.org","domains":[{"name":"example.org","primary":true,"verified":true,"aliases":[]}]}'::jsonb,
    (SELECT anchor FROM perf_params),pg_temp.perf_uuid('cc-audit-perf-auditor'),'perf-key');

-- 7,000 devices and 30,000 users.
INSERT INTO cc.devices(customer_id,device_id,serial_number,model,org_unit_path,status,last_entity_sync)
  SELECT 'C0auditperf01','DEV-'||lpad(i::text,6,'0'),'SN-'||lpad(i::text,6,'0'),
    'Chromebook '||(100+(i%40)),'/Schools/School-'||((i%12)+1)::text,
    CASE WHEN i%97=0 THEN 'DEPROVISIONED' ELSE 'ACTIVE' END,
    (SELECT anchor FROM perf_params)
  FROM generate_series(1,7000) AS i;
INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,given_name,family_name,
  full_name,suspended,archived,two_step_enrolled,is_admin,last_entity_sync)
  SELECT 'C0auditperf01','USER-'||lpad(i::text,6,'0'),'user'||lpad(i::text,6,'0')||'@example.org',
    '/Schools/School-'||((i%12)+1)::text,'First'||i,'Last'||i,'User '||i,
    (i%53=0),(i%211=0),(i%4<>0),(i%500=0),(SELECT anchor FROM perf_params)
  FROM generate_series(1,30000) AS i;

-- 7,840 jobs spread uniformly over the two years:
--   2,800 device jobs, 250 items each = 700,000 index rows
--   5,000 user jobs, 64 items each = 320,000 index rows
--   40 userCategory jobs, 500 items each = 20,000 index rows
CREATE TEMP TABLE perf_jobs ON COMMIT DROP AS
  WITH slots AS (
    SELECT s, ((s-1)%196)+1 AS r, s - s/196 AS noncat
    FROM generate_series(1,7840) AS s
  ),
  classified AS (
    SELECT s,
      CASE WHEN r=196 THEN 'category'
        WHEN (((noncat-1)*14)%39)<14 THEN 'device' ELSE 'user' END AS family
    FROM slots
  ),
  typed AS (
    SELECT s, family, row_number() OVER (PARTITION BY family ORDER BY s) AS ordinal
    FROM classified
  ),
  sized AS (
    SELECT t.*, p.anchor,
      CASE t.family WHEN 'device' THEN 250 WHEN 'user' THEN 64 ELSE 500 END AS target_count,
      CASE WHEN t.family='category' THEN 'userSchemaChange'
        WHEN t.family='user' THEN 'userAttributeUpdate'
        WHEN t.ordinal%10 IN (1,2,3,4) THEN 'deviceUpdate'
        WHEN t.ordinal%10 IN (5,6) THEN 'deviceStatus'
        WHEN t.ordinal%10 IN (7,8) THEN 'deviceCommand'
        ELSE 'deviceImportApply'
      END AS job_type
    FROM typed t CROSS JOIN perf_params p
  ),
  failed AS (
    SELECT z.*,
      CASE WHEN z.s%50=0 THEN z.target_count
        ELSE floor(z.target_count*(z.s%7)/100.0)::integer END AS failed_count
    FROM sized z
  )
  SELECT f.s,f.family,f.ordinal,f.anchor,f.target_count,f.failed_count,f.job_type,
    pg_temp.perf_uuid('cc-audit-perf-job:'||f.s) AS job_id,
    pg_temp.perf_uuid('cc-audit-perf-exec:'||f.s) AS execution_id,
    pg_temp.perf_uuid('cc-audit-perf-owner:'||(((f.s-1)%20)+1)) AS owner_id,
    f.anchor-((730-(f.s-1)*730.0/7840)*interval '1 day') AS begun_at,
    CASE WHEN f.s%50=0 THEN 'failed'
      WHEN f.failed_count>0 THEN 'completed-with-errors' ELSE 'completed' END AS status,
    f.target_count-f.failed_count AS succeeded,
    f.failed_count AS failed,
    CASE f.job_type
      WHEN 'deviceUpdate' THEN
        CASE f.ordinal%3 WHEN 0 THEN 'annotated-location' WHEN 1 THEN 'notes' ELSE 'asset-tag' END
      WHEN 'deviceStatus' THEN 'status'
      WHEN 'deviceCommand' THEN 'reboot'
      WHEN 'deviceImportApply' THEN 'import-apply'
      WHEN 'userSchemaChange' THEN 'create-category'
      ELSE NULL
    END AS action
  FROM failed f;

INSERT INTO cc.jobs(job_id,display_id,customer_id,kind,scope_kind,entity_type,status,requested_by,
  generation,target_count,succeeded,failed,correlation_id,created_at,admitted_at,started_at,
  finished_at,changed_at,revision,type,workflow,config_path,action)
  SELECT j.job_id,cc.job_display_id(k.display_prefix,nextval(k.number_sequence)),
    'C0auditperf01',k.kind,'devices',k.entity_type,j.status,j.owner_id,1,j.target_count,
    j.succeeded,j.failed,pg_temp.perf_uuid('cc-audit-perf-jobcorr:'||j.s),
    j.begun_at-interval '30 seconds',j.begun_at-interval '10 seconds',j.begun_at,
    j.begun_at+interval '2 minutes',j.begun_at+interval '2 minutes',1,
    k.type,'audit_perf_seed',j.job_id::text||'/jobConfig.json',j.action
  FROM perf_jobs j JOIN cc.job_type_kinds k ON k.type=j.job_type;

INSERT INTO cc.job_executions(execution_id,job_id,number,trigger,kestra_execution_id,status,
  folder_path,success_count,failure_count,started_at,finished_at,run_subject,begun_at)
  SELECT j.execution_id,j.job_id,1,'start','perf-exec-'||j.s,j.status,
    j.job_id::text||'/'||j.execution_id::text,j.succeeded,j.failed,j.begun_at,
    j.begun_at+interval '2 minutes',j.owner_id,j.begun_at
  FROM perf_jobs j;

-- 700,000 device index rows. DEV-000002 sits in all 2,800 device jobs (the Entity ID
-- case reaches page 20). DEV-000001 sits in 500 device jobs (the device history case).
INSERT INTO cc.entity_job_index(customer_id,entity_type,item_key,entity_id,job_id,execution_id,
  batch,outcome,recorded_at,actor_id)
  SELECT 'C0auditperf01','device',d.entity_id,d.entity_id,j.job_id,j.execution_id,
    CASE WHEN (j.ordinal+n)%5=0 THEN NULL ELSE n/50 END,
    CASE WHEN n<=j.failed_count THEN 'failed' ELSE 'succeeded' END,
    j.begun_at+interval '3 minutes',j.owner_id
  FROM perf_jobs j
  CROSS JOIN LATERAL generate_series(1,250) AS n
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN n=1 THEN 'DEV-000002'
      WHEN n=2 AND (j.ordinal%56) BETWEEN 1 AND 10 THEN 'DEV-000001'
      ELSE 'DEV-'||lpad((3+((j.ordinal*137
        +CASE WHEN (j.ordinal%56) BETWEEN 1 AND 10 THEN n-3 ELSE n-2 END) % 6998))::text,6,'0')
    END AS entity_id
  ) d
  WHERE j.family='device';

-- 320,000 user index rows. USER-000001 sits in 500 user jobs (the user history case).
INSERT INTO cc.entity_job_index(customer_id,entity_type,item_key,entity_id,job_id,execution_id,
  batch,outcome,recorded_at,actor_id)
  SELECT 'C0auditperf01','user',d.entity_id,d.entity_id,j.job_id,j.execution_id,
    CASE WHEN (j.ordinal+n)%5=0 THEN NULL ELSE n/20 END,
    CASE WHEN n<=j.failed_count THEN 'failed' ELSE 'succeeded' END,
    j.begun_at+interval '3 minutes',j.owner_id
  FROM perf_jobs j
  CROSS JOIN LATERAL generate_series(1,64) AS n
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN n=1 AND (j.ordinal%10)=0 THEN 'USER-000001'
      ELSE 'USER-'||lpad((2+((j.ordinal*211
        +CASE WHEN (j.ordinal%10)=0 THEN n-2 ELSE n-1 END) % 29999))::text,6,'0')
    END AS entity_id
  ) d
  WHERE j.family='user';

-- 20,000 userCategory index rows.
INSERT INTO cc.entity_job_index(customer_id,entity_type,item_key,entity_id,job_id,execution_id,
  batch,outcome,recorded_at,actor_id)
  SELECT 'C0auditperf01','userCategory',k.item_key,k.item_key,j.job_id,j.execution_id,
    CASE WHEN (j.ordinal+n)%5=0 THEN NULL ELSE n/100 END,
    CASE WHEN n<=j.failed_count THEN 'failed' ELSE 'succeeded' END,
    j.begun_at+interval '3 minutes',j.owner_id
  FROM perf_jobs j
  CROSS JOIN LATERAL generate_series(1,500) AS n
  CROSS JOIN LATERAL (
    SELECT 'CAT-'||lpad(j.ordinal::text,2,'0')||'-'||lpad(n::text,4,'0') AS item_key
  ) k
  WHERE j.family='category';

-- 150,000 platform actions over the two years, 20 actors plus a system share.
INSERT INTO cc.security_events(id,occurred_at,actor_id,event,correlation_id,target_id,
  resource_scope,detail)
  SELECT pg_temp.perf_uuid('cc-audit-perf-event:'||i),
    p.anchor-interval '2 hours'-((i-1)*730.0/150000*interval '1 day'),
    CASE WHEN i%50=0 THEN NULL
      ELSE pg_temp.perf_uuid('cc-audit-perf-owner:'||(((i-1)%20)+1)) END,
    CASE
      WHEN i%100<40 THEN 'login-started'
      WHEN i%100<65 THEN 'login-succeeded'
      WHEN i%100<80 THEN 'logout'
      WHEN i%100<84 THEN 'access-denied'
      WHEN i%100<87 THEN 'session-expired'
      WHEN i%100<90 THEN 'role-changed'
      WHEN i%100<93 THEN 'grants-changed'
      WHEN i%100<96 THEN 'job-schedule-changed'
      WHEN i%100<98 THEN 'job-settings-changed'
      WHEN i%100=98 THEN 'job-cancel-requested'
      ELSE 'customer-settings-changed'
    END,
    pg_temp.perf_uuid('cc-audit-perf-evtcorr:'||i),
    CASE WHEN i%100 BETWEEN 93 AND 95 OR i%100=98
      THEN pg_temp.perf_uuid('cc-audit-perf-job:'||(((i*7)%7840)+1)) END,
    CASE WHEN i%100 BETWEEN 93 AND 95 OR i%100=98
      THEN '{"kind":"district","customerId":"C0auditperf01"}'::jsonb END,
    CASE
      WHEN i%100 BETWEEN 93 AND 95 THEN CASE WHEN i%2=0 THEN 'created' ELSE 'changed' END
      WHEN i%100=96 THEN 'revision:'||((i%100)+1)::text
      WHEN i%100=97 THEN 'revision:'||((i%50)+1)::text
      WHEN i%100=98 THEN 'execution:'||(((i%3)+1))::text
      WHEN i%100=89 THEN 'created'
      WHEN i%100=90 THEN 'saved'
      ELSE NULL
    END
  FROM generate_series(1,150000) AS i CROSS JOIN perf_params p;

ANALYZE cc.application_principals,
  cc.google_connection,
  cc.devices,
  cc.users,
  cc.jobs,
  cc.job_executions,
  cc.entity_job_index,
  cc.security_events;

COMMIT;