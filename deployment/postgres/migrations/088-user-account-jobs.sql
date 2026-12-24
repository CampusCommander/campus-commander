-- Users S4-B2: the account action job type, the closed lists, the freshness stamp, the scope
-- screen of a user move, the account cache write, and the account confirmation pair.
--
-- The account type holds the five actions of design section 1. S4-R1 adds the reset type row;
-- migration 088 already names both types in the closed job lists, as design section 1 requires.
-- The value job (`userAttributeUpdate`, 051) is the model for the cache write and the confirm
-- pair; the newest bodies of `cc.upsert_users` (026) and `cc.screen_job_batch_scope` (083) are
-- the source bodies. Every replaced function keeps its signature, volatility, security, search
-- path, lock order, and grants.

CREATE SEQUENCE cc.job_number_uac;

-- The 075 `jobs_type_check` joins both account types.
ALTER TABLE cc.jobs DROP CONSTRAINT jobs_type_check;
ALTER TABLE cc.jobs ADD CONSTRAINT jobs_type_check CHECK(type IN ('deviceUpdate','deviceStatus',
  'deviceCommand','deviceImportApply','deviceImportValidate','deviceExport','deviceSync',
  'deviceFullSync','userSync','userFullSync','orgUnitSync','userSchemaSync','userSchemaChange',
  'userAttributeUpdate','deviceChangeReport','userChangeReport',
  'userAccountAction','userPasswordReset'));

-- The 075 `jobs_kind_check` joins both account kinds, and `jobs_display_id_check` joins `UAC`.
ALTER TABLE cc.jobs DROP CONSTRAINT jobs_kind_check;
ALTER TABLE cc.jobs ADD CONSTRAINT jobs_kind_check CHECK(kind IN ('inventory-refresh',
  'device-update','device-command','device-status','device-export','device-import',
  'user-schema-change','user-attribute-update','device-import-apply','change-report',
  'user-account-action','user-password-reset'));
ALTER TABLE cc.jobs DROP CONSTRAINT jobs_display_id_check;
ALTER TABLE cc.jobs ADD CONSTRAINT jobs_display_id_check
  CHECK(display_id ~ '^(UPD|REF|CMD|STS|EXP|IMP|CAT|UAT|CHG|RPT|UAC)-[0-9]{3,}$');

-- Design section 1: `account-protected` joins the closed failure vocabulary (026).
ALTER TABLE cc.jobs DROP CONSTRAINT jobs_failure_check;
ALTER TABLE cc.jobs ADD CONSTRAINT jobs_failure_check CHECK(failure IS NULL OR failure IN
  ('credential-rejected','delegation-not-authorized','api-not-enabled','policy-restricted','network-failure',
   'scope-mismatch','permission-denied','quota','provider-unavailable','invalid-response','wrong-customer',
   'request-failed','key-unavailable','interrupted','orchestration-unavailable','permission-changed',
   'connection-changed','storage-unavailable','inventory-unavailable','export-too-large','drive-unavailable',
   'sheet-write-failed','name-in-use','category-changed','not-found','account-protected'));
CREATE OR REPLACE FUNCTION cc.job_failure_known(p_failure text) RETURNS boolean
LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
  SELECT p_failure IN ('credential-rejected','delegation-not-authorized','api-not-enabled','policy-restricted',
    'network-failure','scope-mismatch','permission-denied','quota','provider-unavailable','invalid-response',
    'wrong-customer','request-failed','key-unavailable','interrupted','orchestration-unavailable',
    'permission-changed','connection-changed','storage-unavailable','inventory-unavailable','export-too-large',
    'drive-unavailable','sheet-write-failed','name-in-use','category-changed','not-found','account-protected');
$$;

-- Design section 1: one row for the account action type. S4-R1 adds the reset row.
INSERT INTO cc.job_type_kinds(type,kind,entity_type,display_prefix,number_sequence,start_permissions,
  cancel_permission,coverage_action,coverage_any_actions,requires_write_capable,coverage_all_actions,
  audit_entity_type)
  VALUES('userAccountAction','user-account-action','user','UAC','cc.job_number_uac',
    ARRAY['users:write'],'jobs:manage',NULL,NULL,false,NULL,'user');
DO $$
BEGIN
  IF (SELECT count(*) FROM cc.job_type_kinds k WHERE k.type='userAccountAction'
      AND k.kind='user-account-action' AND k.entity_type='user' AND
      k.display_prefix='UAC' AND k.number_sequence='cc.job_number_uac'::regclass AND
      k.start_permissions=ARRAY['users:write'] AND k.cancel_permission='jobs:manage' AND
      k.coverage_action IS NULL AND k.coverage_any_actions IS NULL AND
      NOT k.requires_write_capable AND k.coverage_all_actions IS NULL AND
      k.audit_entity_type='user')<>1 OR
      (SELECT count(*) FROM cc.job_type_kinds k WHERE k.type='userPasswordReset')<>0 THEN
    RAISE EXCEPTION 'The account job type row is missing.';
  END IF;
END;
$$;

-- Card item 2: the OrgUnit refresh admits User Write alone, so the empty picker of S4-B4 can
-- refresh. Both admission columns gain the action; the other values stay.
UPDATE cc.job_type_kinds
  SET start_permissions=array_append(start_permissions,'users:write'),
      coverage_any_actions=array_append(coverage_any_actions,'users:write')
  WHERE type='orgUnitSync';

-- Design section 9: one stamp protects the three account columns from an older Google read.
ALTER TABLE cc.users ADD COLUMN account_changed_at timestamptz;

-- The 026 body with one change: `org_unit_path`, `suspended`, and `suspension_reason` keep the
-- stored value when the observation is older than the stamp. An equal or newer observation
-- writes all three. Every other column keeps its rule, including `custom_schemas`.
CREATE OR REPLACE FUNCTION cc.upsert_users(p_customer text,p_users jsonb,p_synced_at timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE written integer;
BEGIN
  IF jsonb_typeof(p_users) IS DISTINCT FROM 'array' OR jsonb_array_length(p_users)>1000 OR
    p_synced_at IS NULL THEN
    RAISE EXCEPTION 'The user page is invalid.' USING ERRCODE='22023';
  END IF;
  -- S1: a page user without a row checks the connection foreign key on insert, and that check takes
  -- the connection row FOR KEY SHARE. The lock comes here, before every user row.
  PERFORM 1 FROM cc.google_connection c WHERE c.customer_id=p_customer FOR KEY SHARE;
  PERFORM 1 FROM cc.users u WHERE u.customer_id=p_customer AND u.user_id IN (
      SELECT e.value->>'userId' FROM jsonb_array_elements(p_users) e)
    ORDER BY u.user_id FOR UPDATE;
  WITH incoming AS (
    SELECT DISTINCT ON (e.value->>'userId') e.value->>'userId' AS user_id,e.value AS row_value
    FROM jsonb_array_elements(p_users) WITH ORDINALITY e(value,position)
    ORDER BY e.value->>'userId',e.position DESC
  ), upserted AS (
    INSERT INTO cc.users(customer_id,user_id,primary_email,org_unit_path,given_name,family_name,full_name,
      suspended,suspension_reason,archived,last_login_time,creation_time,two_step_enrolled,is_admin,is_delegated_admin,department,title,
      aliases,custom_schemas,last_entity_sync)
    SELECT p_customer,i.user_id,i.row_value->>'primaryEmail',i.row_value->>'orgUnitPath',
      i.row_value->>'givenName',i.row_value->>'familyName',i.row_value->>'fullName',
      COALESCE((i.row_value->>'suspended')::boolean,false),i.row_value->>'suspensionReason',
      COALESCE((i.row_value->>'archived')::boolean,false),(i.row_value->>'lastLoginTime')::timestamptz,
      (i.row_value->>'creationTime')::timestamptz,COALESCE((i.row_value->>'twoStepEnrolled')::boolean,false),
      COALESCE((i.row_value->>'isAdmin')::boolean,false),COALESCE((i.row_value->>'isDelegatedAdmin')::boolean,false),
      i.row_value->>'department',i.row_value->>'title',COALESCE(i.row_value->'aliases','[]'::jsonb),
      COALESCE(i.row_value->'customSchemas','{}'::jsonb),p_synced_at
    FROM incoming i
    ON CONFLICT(customer_id,user_id) DO UPDATE SET
      primary_email=EXCLUDED.primary_email,
      -- S4-B2: the account stamp protects the three account columns from an older observation.
      org_unit_path=CASE WHEN cc.users.account_changed_at IS NULL OR
          EXCLUDED.last_entity_sync>=cc.users.account_changed_at
        THEN EXCLUDED.org_unit_path ELSE cc.users.org_unit_path END,
      given_name=EXCLUDED.given_name,family_name=EXCLUDED.family_name,full_name=EXCLUDED.full_name,
      suspended=CASE WHEN cc.users.account_changed_at IS NULL OR
          EXCLUDED.last_entity_sync>=cc.users.account_changed_at
        THEN EXCLUDED.suspended ELSE cc.users.suspended END,
      suspension_reason=CASE WHEN cc.users.account_changed_at IS NULL OR
          EXCLUDED.last_entity_sync>=cc.users.account_changed_at
        THEN EXCLUDED.suspension_reason ELSE cc.users.suspension_reason END,
      archived=EXCLUDED.archived,last_login_time=EXCLUDED.last_login_time,
      creation_time=EXCLUDED.creation_time,two_step_enrolled=EXCLUDED.two_step_enrolled,
      is_admin=EXCLUDED.is_admin,is_delegated_admin=EXCLUDED.is_delegated_admin,
      department=EXCLUDED.department,title=EXCLUDED.title,aliases=EXCLUDED.aliases,
      -- R7: an observation older than the newest local category transition keeps the local value.
      custom_schemas=CASE WHEN cc.users.custom_schemas_changed_at IS NULL OR
          EXCLUDED.last_entity_sync>=cc.users.custom_schemas_changed_at
        THEN EXCLUDED.custom_schemas ELSE cc.users.custom_schemas END,
      last_entity_sync=EXCLUDED.last_entity_sync,removed_at=NULL
    WHERE cc.users.last_entity_sync<=EXCLUDED.last_entity_sync AND
      (cc.users.removed_at IS NULL OR cc.users.removed_at<EXCLUDED.last_entity_sync)
    RETURNING cc.users.user_id
  )
  SELECT count(*) INTO written FROM upserted;
  RETURN written;
END;
$$;

-- The 083 body with one change in case 4: a move destination follows the entity. A user needs
-- `users:write` at the destination; a device keeps `devices:write`. Coverage `all` needs no row
-- test for either entity, and a user without coverage answers outside. Every other case stays.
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
      -- Case 4: a move destination follows the entity. A user needs `users:write` at the
      -- destination; a device keeps `devices:write`. Coverage `all` needs no row test. A pathless
      -- schema item tests cases 1 and 2 only (SC21).
      IF entity_value IS NOT NULL AND destination_path IS NOT NULL THEN
        IF entity_value='user' THEN
          IF NOT (coverage_map ? 'users:write') THEN
            coverage_map:=coverage_map || jsonb_build_object('users:write',
              cc.asset_coverage(execution.run_subject,subject.permission_version,'users:write'));
          END IF;
          IF (coverage_map->>'users:write')='scoped' AND NOT EXISTS(
            SELECT 1 FROM cc.access_scope_paths s
              WHERE s.principal_id=execution.run_subject AND s.action='users:write' AND
                s.org_unit_path=destination_path) THEN
            outside_value:=true;
          ELSIF (coverage_map->>'users:write') IS NULL THEN
            outside_value:=true;
          END IF;
        ELSE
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

-- Design section 9 and card item 6: the account cache write of one verified batch. The value job
-- cache function (051) is the model. Lock order: job row, execution row, category set lock, users
-- in ID order, job publication. It writes the three account columns and the stamp, and no other
-- column. It never clears `removed_at` and inserts no user.
CREATE FUNCTION cc.apply_user_account_job_values(p_customer text,p_execution uuid,p_batch integer,
  p_entities jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; execution cc.job_executions; job_key uuid; entity_row record;
  user_key text; observed_at timestamptz; observed_suspended boolean; observed_reason text;
  observed_path text; changed jsonb:='[]'::jsonb; accepted integer; bad integer;
BEGIN
  -- Every element holds one verified user of the batch, or the call rejects before any lock:
  --   {"userId":"...","observedAt":"<timestamp>","suspended":true|false,
  --    "suspensionReason":"..."|null,"orgUnitPath":"/..."}
  IF p_customer IS NULL OR p_execution IS NULL OR p_batch IS NULL OR p_batch<0 OR
      jsonb_typeof(p_entities) IS DISTINCT FROM 'array' OR
      jsonb_array_length(p_entities)>1000 THEN
    RAISE EXCEPTION 'The account job values are invalid.' USING ERRCODE='22023';
  END IF;
  SELECT count(*) INTO bad FROM jsonb_array_elements(p_entities) e
    WHERE jsonb_typeof(e) IS DISTINCT FROM 'object' OR
      NOT (e ?& ARRAY['userId','observedAt','suspended','suspensionReason','orgUnitPath']) OR
      (e - ARRAY['userId','observedAt','suspended','suspensionReason','orgUnitPath'])<>'{}'::jsonb OR
      jsonb_typeof(e->'userId') IS DISTINCT FROM 'string' OR
      e->>'userId' !~ '^[A-Za-z0-9_-]{1,128}$' OR
      jsonb_typeof(e->'observedAt') IS DISTINCT FROM 'string' OR
      NOT pg_input_is_valid(e->>'observedAt','timestamptz') OR
      jsonb_typeof(e->'suspended') IS DISTINCT FROM 'boolean' OR
      jsonb_typeof(e->'suspensionReason') IS NULL OR
      jsonb_typeof(e->'suspensionReason') NOT IN ('string','null') OR
      char_length(COALESCE(e->>'suspensionReason',''))>4096 OR
      jsonb_typeof(e->'orgUnitPath') IS DISTINCT FROM 'string' OR
      COALESCE(e->>'orgUnitPath','') !~ '^/' OR char_length(e->>'orgUnitPath')>4096;
  IF bad>0 OR
      (SELECT count(DISTINCT e->>'userId') FROM jsonb_array_elements(p_entities) e)
      <>jsonb_array_length(p_entities) THEN
    RAISE EXCEPTION 'The account job values are invalid.' USING ERRCODE='22023';
  END IF;
  -- The customer fence, the job fence, and the type fence are the first read.
  SELECT e.job_id INTO job_key FROM cc.job_executions e JOIN cc.jobs j ON j.job_id=e.job_id
    WHERE e.execution_id=p_execution AND j.customer_id=p_customer
      AND j.type='userAccountAction';
  IF job_key IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  -- The job row locks first, then the execution row.
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=job_key FOR UPDATE;
  SELECT * INTO execution FROM cc.job_executions e WHERE e.execution_id=p_execution
    AND e.job_id=job_key FOR UPDATE;
  IF execution.execution_id IS NULL THEN
    RAISE EXCEPTION 'The execution does not exist.' USING ERRCODE='22023';
  END IF;
  IF execution.status IN ('completed','completed-with-errors','failed','needs-review','cancelled') THEN
    RAISE EXCEPTION 'The job execution has ended.' USING ERRCODE='22023';
  END IF;
  -- The category set lock of `cc.apply_user_category_job` (048:193) serializes this user cache
  -- write with the category cache transitions of the same customer.
  PERFORM pg_advisory_xact_lock(hashtext('cc:user_attribute_categories'),hashtext(p_customer));
  -- The user rows lock in ID order, as `cc.upsert_users` and the released settlement do.
  PERFORM 1 FROM cc.users u WHERE u.customer_id=p_customer AND u.user_id IN (
      SELECT e->>'userId' FROM jsonb_array_elements(p_entities) e) ORDER BY u.user_id FOR UPDATE;
  FOR entity_row IN SELECT value FROM jsonb_array_elements(p_entities) LOOP
    user_key:=entity_row.value->>'userId';
    observed_at:=(entity_row.value->>'observedAt')::timestamptz;
    observed_suspended:=(entity_row.value->>'suspended')::boolean;
    observed_reason:=entity_row.value->>'suspensionReason';
    observed_path:=entity_row.value->>'orgUnitPath';
    UPDATE cc.users u SET
        org_unit_path=observed_path,suspended=observed_suspended,
        suspension_reason=observed_reason,account_changed_at=observed_at
      WHERE u.customer_id=p_customer AND u.user_id=user_key AND
        u.last_entity_sync<=observed_at AND
        (u.account_changed_at IS NULL OR u.account_changed_at<=observed_at) AND
        (u.org_unit_path,u.suspended,u.suspension_reason) IS DISTINCT FROM
          (observed_path,observed_suspended,observed_reason);
    GET DIAGNOSTICS accepted=ROW_COUNT;
    IF accepted>0 THEN changed:=changed||jsonb_build_array(user_key); END IF;
    -- The freshness write of an accepted observation that changed no value stays apart from the
    -- data-change publication, as in the value cache function.
    UPDATE cc.users u SET account_changed_at=observed_at
      WHERE u.customer_id=p_customer AND u.user_id=user_key AND
        u.last_entity_sync<=observed_at AND
        (u.account_changed_at IS NULL OR u.account_changed_at<observed_at);
  END LOOP;
  -- One progress publication of this batch.
  PERFORM cc.record_job_change(job.job_id,false);
  RETURN jsonb_build_object('applied',jsonb_array_length(p_entities),'changed',changed);
END;
$$;

-- Design section 2 and card item 7: the first half of the account confirmation. It holds the
-- preview file values in `p_preview` and keeps the check order of `cc.begin_user_value_confirm`
-- (082:122-203) without the category check. The phrase, the action list, and the destination
-- test follow.
CREATE FUNCTION cc.begin_user_account_confirm(p_actor uuid,p_version integer,p_customer text,
  p_generation integer,p_job uuid,p_preview jsonb,p_digest_matches boolean,p_has_proposed boolean,
  p_phrase text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE connection cc.google_connection; existing cc.jobs; coverage text;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_generation IS NULL OR
      p_job IS NULL OR p_digest_matches IS NULL OR p_has_proposed IS NULL OR
      p_version<1 OR p_generation<1 OR
      jsonb_typeof(p_preview) IS DISTINCT FROM 'object' OR
      (p_preview - ARRAY['createdBy','permissionVersion','scopeRevision','source',
        'action','destination','expiresAt'])<>'{}'::jsonb OR
      COALESCE(pg_input_is_valid(p_preview->>'createdBy','uuid'),false) IS NOT TRUE OR
      jsonb_typeof(p_preview->'permissionVersion') IS DISTINCT FROM 'number' OR
      COALESCE(p_preview->>'permissionVersion','') !~ '^[0-9]{1,9}$' OR
      (p_preview->>'permissionVersion')::integer<1 OR
      jsonb_typeof(p_preview->'scopeRevision') IS DISTINCT FROM 'number' OR
      COALESCE(p_preview->>'scopeRevision','') !~ '^[0-9]{1,9}$' OR
      COALESCE(p_preview->>'source','') NOT IN ('selection','one-user') OR
      COALESCE(p_preview->>'action','') NOT IN
        ('suspend','reactivate','move-org-unit','sign-out','require-password-change') OR
      jsonb_typeof(p_preview->'expiresAt') IS DISTINCT FROM 'string' OR
      NOT pg_input_is_valid(p_preview->>'expiresAt','timestamptz') OR
      p_preview->'destination' IS NULL OR
      ((p_preview->>'action'='move-org-unit') AND
        (jsonb_typeof(p_preview->'destination') IS DISTINCT FROM 'string' OR
         COALESCE(p_preview->>'destination','') !~ '^/' OR
         char_length(p_preview->>'destination')>4096)) OR
      ((p_preview->>'action'<>'move-org-unit') AND
        jsonb_typeof(p_preview->'destination') IS DISTINCT FROM 'null') THEN
    RAISE EXCEPTION 'The account preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  -- Rule G: the global access lock comes first, before any row lock.
  PERFORM pg_advisory_xact_lock(7240173008);
  -- Check 2: the creator check comes before every other answer.
  IF (p_preview->>'createdBy')::uuid<>p_actor THEN
    RETURN jsonb_build_object('outcome','not-found');
  END IF;
  -- Check 3: current authority. A selection needs `users:bulk-actions` beside `users:write`.
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  coverage:=cc.asset_coverage(p_actor,p_version,'users:write');
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  IF p_preview->>'source'='selection' THEN
    coverage:=cc.asset_coverage(p_actor,p_version,'users:bulk-actions');
    IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
      RETURN jsonb_build_object('outcome','forbidden');
    END IF;
  END IF;
  -- Check 4: an access save raises both numbers, so a scope change answers `scope-changed`.
  IF (SELECT p.scope_revision FROM cc.application_principals p WHERE p.id=p_actor)
      IS DISTINCT FROM (p_preview->>'scopeRevision')::integer THEN
    RETURN jsonb_build_object('outcome','scope-changed');
  END IF;
  -- Check 5: the frozen permission version.
  IF (p_preview->>'permissionVersion')::integer<>p_version THEN
    RETURN jsonb_build_object('outcome','forbidden');
  END IF;
  -- Check 6: a preview that holds a job never creates another one.
  SELECT * INTO existing FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.type='userAccountAction';
  IF existing.job_id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome','existing','jobId',existing.job_id,
      'displayId',existing.display_id);
  END IF;
  -- Check 7: the expiry on the database clock.
  IF (p_preview->>'expiresAt')::timestamptz<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',p_preview->>'expiresAt');
  END IF;
  -- Check 8: the digest.
  IF p_digest_matches IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','preview-changed');
  END IF;
  -- Check 9: the phrase. A selection needs exactly SUSPEND for suspend and SIGN OUT for
  -- sign-out; each other case needs NULL. The caller trims the phrase.
  IF (p_preview->>'source'='selection' AND p_preview->>'action'='suspend' AND
      p_phrase IS DISTINCT FROM 'SUSPEND') OR
    (p_preview->>'source'='selection' AND p_preview->>'action'='sign-out' AND
      p_phrase IS DISTINCT FROM 'SIGN OUT') OR
    (NOT (p_preview->>'source'='selection' AND
      p_preview->>'action' IN ('suspend','sign-out')) AND p_phrase IS NOT NULL) THEN
    RETURN jsonb_build_object('outcome','phrase-mismatch');
  END IF;
  -- Check 10: a proposed user exists.
  IF p_has_proposed IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','nothing-to-update');
  END IF;
  -- The connection row locks FOR KEY SHARE after the checks that need no connection row.
  SELECT * INTO connection FROM cc.google_connection c WHERE c.singleton FOR KEY SHARE;
  -- Check 11: the expiry again, after the connection lock.
  IF (p_preview->>'expiresAt')::timestamptz<=clock_timestamp() THEN
    RETURN jsonb_build_object('outcome','preview-expired','expiresAt',p_preview->>'expiresAt');
  END IF;
  -- Check 12: the customer, the generation, and an active connection.
  IF connection.customer_id IS DISTINCT FROM p_customer OR
      connection.generation IS DISTINCT FROM p_generation OR
      connection.active IS NOT TRUE THEN
    RETURN jsonb_build_object('outcome','connection-changed');
  END IF;
  -- Checks 13 and 14: the destination of a user move.
  IF p_preview->>'action'='move-org-unit' THEN
    coverage:=cc.asset_coverage(p_actor,p_version,'users:write');
    IF coverage='scoped' AND NOT EXISTS(
        SELECT 1 FROM cc.access_scope_paths s
          WHERE s.principal_id=p_actor AND s.action='users:write' AND
            s.org_unit_path=p_preview->>'destination') THEN
      RETURN jsonb_build_object('outcome','destination-outside-scope');
    END IF;
    IF NOT EXISTS(SELECT 1 FROM cc.org_units u WHERE u.customer_id=p_customer AND
        u.org_unit_path=p_preview->>'destination' AND u.removed_at IS NULL) THEN
      RETURN jsonb_build_object('outcome','destination-not-found');
    END IF;
  END IF;
  RETURN jsonb_build_object('outcome','ready','generation',connection.generation,
    'checkedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
END;
$$;

-- Design section 2 and card item 7: the second half of the account confirmation. It repeats
-- check 3 and needs the job, as its model does (082:209-241). A lost right raises 42501, so the
-- transaction writes no job.
CREATE FUNCTION cc.finish_user_account_confirm(p_actor uuid,p_version integer,p_customer text,
  p_job uuid,p_bulk boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE job cc.jobs; coverage text;
BEGIN
  IF p_actor IS NULL OR p_version IS NULL OR p_customer IS NULL OR p_job IS NULL OR
      p_bulk IS NULL OR p_version<1 THEN
    RAISE EXCEPTION 'The account preview confirmation is invalid.' USING ERRCODE='22023';
  END IF;
  SELECT * INTO job FROM cc.jobs j WHERE j.job_id=p_job AND j.customer_id=p_customer
    AND j.deleted_at IS NULL AND j.type='userAccountAction';
  IF job.job_id IS NULL THEN
    RAISE EXCEPTION 'The account job does not exist.' USING ERRCODE='22023';
  END IF;
  -- The principal row locks FOR KEY SHARE here too, as `cc.create_job` locks it.
  PERFORM 1 FROM cc.application_principals p WHERE p.id=p_actor FOR KEY SHARE;
  IF NOT EXISTS(SELECT 1 FROM cc.application_principals p
      WHERE p.id=p_actor AND p.enabled AND p.permission_version=p_version) THEN
    RAISE EXCEPTION 'User write authority is required.' USING ERRCODE='42501';
  END IF;
  coverage:=cc.asset_coverage(p_actor,p_version,'users:write');
  IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
    RAISE EXCEPTION 'User write authority is required.' USING ERRCODE='42501';
  END IF;
  IF p_bulk THEN
    coverage:=cc.asset_coverage(p_actor,p_version,'users:bulk-actions');
    IF COALESCE(coverage IN ('all','scoped'),false) IS NOT TRUE THEN
      RAISE EXCEPTION 'User write authority is required.' USING ERRCODE='42501';
    END IF;
  END IF;
  RETURN jsonb_build_object('outcome','finished','jobId',job.job_id);
END;
$$;

REVOKE ALL ON FUNCTION
  cc.apply_user_account_job_values(text,uuid,integer,jsonb),
  cc.begin_user_account_confirm(uuid,integer,text,integer,uuid,jsonb,boolean,boolean,text),
  cc.finish_user_account_confirm(uuid,integer,text,uuid,boolean) FROM PUBLIC;