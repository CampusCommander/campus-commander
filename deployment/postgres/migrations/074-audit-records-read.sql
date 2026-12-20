-- Audit card 10: the Audit records read function (audit design sections 6, 7, and 11 card 10).
--
-- One page holds job rows and platform action rows together. The first statement calls
-- cc.audit_reader, so the 42501 refusal passes through unchanged before any row is read. The
-- read ignores OrgUnit coverage. Job rows come from the connection customer of cc.audit_reader;
-- when no connection exists, only action rows list.
--
-- Filters: source, entityType, entityId, from, to, owner, and actionType. Any other key, a wrong
-- type, or a bad value raises 22023. Bad cursors and limits raise 22023. The sort is
-- (at DESC, kind DESC, id DESC), so a job sorts before an action at an equal time, and each
-- source reads only rows below the cursor.
--
-- Every job of every type lists, the read-only types included. The job action stays raw in
-- `jobKind` and `jobAction`; card 11 derives the public action with `actionOf`.

CREATE FUNCTION cc.read_audit_records(p_actor uuid,p_version integer,p_filters jsonb,
  p_cursor jsonb,p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,cc AS $$
DECLARE
  v_connection cc.google_connection;
  v_filters jsonb;
  v_source text:='all';
  v_entity_type text;
  v_entity_id text;
  v_from timestamptz;
  v_to timestamptz;
  v_owners uuid[];
  v_action_types text[];
  v_cursor_at timestamptz;
  v_cursor_kind text;
  v_cursor_id uuid;
  v_page_size integer;
  v_fetch integer;
  v_matching integer;
  v_page jsonb;
  v_next_cursor jsonb;
  v_iso_timestamp constant text:='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$';
  v_known_events constant text[]:=ARRAY[
    'login-started','login-succeeded','login-denied','logout','access-denied',
    'session-expired','access-granted','access-revoked','identity-replaced',
    'diagnostic-started','diagnostic-passed','diagnostic-failed','preferences-changed',
    'platform-administrator-confirmed','grants-changed','principal-disabled','principal-enabled',
    'invitation-created','invitation-redeemed','invitation-confirmed','invitation-revoked','invitation-expired',
    'customer-confirmed','customer-settings-changed','connection-authorized','connection-replaced',
    'connection-staged','connection-stage-failed','connection-stage-expired',
    'connection-token-renewed','connection-token-failed',
    'connection-revoked','connection-checked','credential-key-rotated','school-scope-changed','recovery-required',
    'job-cancel-requested','device-import-executed','drive-settings-changed',
    'role-changed','collection-changed','assignment-changed','org-units-refreshed',
    'customer-time-zone-changed','job-schedule-changed','job-settings-changed'
  ];
BEGIN
  -- The gate is the first statement, so a caller without audit:read at platform scope receives
  -- 42501 before any filter, cursor, limit, or row is read.
  v_connection:=cc.audit_reader(p_actor,p_version);

  IF p_limit IS NOT NULL AND (p_limit<1 OR p_limit>100) THEN
    RAISE EXCEPTION 'The audit page size is invalid.' USING ERRCODE='22023';
  END IF;
  v_page_size:=COALESCE(p_limit,50);
  v_fetch:=v_page_size+1;

  IF p_filters IS NULL THEN
    v_filters:='{}'::jsonb;
  ELSE
    IF jsonb_typeof(p_filters) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    v_filters:=p_filters;
  END IF;
  IF v_filters - ARRAY['source','entityType','entityId','from','to','owner','actionType']
      <> '{}'::jsonb THEN
    RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
  END IF;

  IF v_filters ? 'source' THEN
    IF jsonb_typeof(v_filters->'source') IS DISTINCT FROM 'string' OR
        COALESCE(v_filters->>'source','') NOT IN ('all','jobs','actions') THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    v_source:=v_filters->>'source';
  END IF;

  IF v_filters ? 'entityType' THEN
    IF jsonb_typeof(v_filters->'entityType') IS DISTINCT FROM 'string' OR
        COALESCE(v_filters->>'entityType','') NOT IN ('device','user','userCategory') THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    v_entity_type:=v_filters->>'entityType';
  END IF;

  IF v_filters ? 'entityId' THEN
    IF jsonb_typeof(v_filters->'entityId') IS DISTINCT FROM 'string' OR
        char_length(v_filters->>'entityId') NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    v_entity_id:=v_filters->>'entityId';
  END IF;

  IF v_filters ? 'from' THEN
    IF jsonb_typeof(v_filters->'from') IS DISTINCT FROM 'string' OR
        COALESCE(v_filters->>'from','') !~ v_iso_timestamp OR
        NOT COALESCE(pg_input_is_valid(v_filters->>'from','timestamptz'),false) THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    v_from:=(v_filters->>'from')::timestamptz;
  END IF;

  IF v_filters ? 'to' THEN
    IF jsonb_typeof(v_filters->'to') IS DISTINCT FROM 'string' OR
        COALESCE(v_filters->>'to','') !~ v_iso_timestamp OR
        NOT COALESCE(pg_input_is_valid(v_filters->>'to','timestamptz'),false) THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    v_to:=(v_filters->>'to')::timestamptz;
  END IF;

  IF v_filters ? 'owner' THEN
    IF jsonb_typeof(v_filters->'owner') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_array_length(v_filters->'owner') NOT BETWEEN 1 AND 100 THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(v_filters->'owner') o WHERE
        jsonb_typeof(o.value) IS DISTINCT FROM 'string' OR
        COALESCE(o.value #>> '{}','') !~*
          '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$') THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    SELECT array_agg((o.value #>> '{}')::uuid) INTO v_owners
      FROM jsonb_array_elements(v_filters->'owner') o
      WHERE true;
  END IF;

  IF v_filters ? 'actionType' THEN
    IF jsonb_typeof(v_filters->'actionType') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_array_length(v_filters->'actionType') NOT BETWEEN 1 AND 100 THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(v_filters->'actionType') a WHERE
        jsonb_typeof(a.value) IS DISTINCT FROM 'string' OR
        NOT ((a.value #>> '{}')=ANY(v_known_events))) THEN
      RAISE EXCEPTION 'The audit filter is invalid.' USING ERRCODE='22023';
    END IF;
    SELECT array_agg(a.value #>> '{}') INTO v_action_types
      FROM jsonb_array_elements(v_filters->'actionType') a;
  END IF;

  IF p_cursor IS NOT NULL AND p_cursor <> 'null'::jsonb THEN
    IF jsonb_typeof(p_cursor) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'The audit cursor is invalid.' USING ERRCODE='22023';
    END IF;
    IF (SELECT count(*) FROM jsonb_object_keys(p_cursor))<>3 OR
        p_cursor - ARRAY['at','kind','id'] <> '{}'::jsonb THEN
      RAISE EXCEPTION 'The audit cursor is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_typeof(p_cursor->'at') IS DISTINCT FROM 'string' OR
        COALESCE(p_cursor->>'at','') !~ v_iso_timestamp OR
        NOT COALESCE(pg_input_is_valid(p_cursor->>'at','timestamptz'),false) THEN
      RAISE EXCEPTION 'The audit cursor is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_typeof(p_cursor->'kind') IS DISTINCT FROM 'string' OR
        COALESCE(p_cursor->>'kind','') NOT IN ('job','action') THEN
      RAISE EXCEPTION 'The audit cursor is invalid.' USING ERRCODE='22023';
    END IF;
    IF jsonb_typeof(p_cursor->'id') IS DISTINCT FROM 'string' OR
        COALESCE(p_cursor->>'id','') !~*
          '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' THEN
      RAISE EXCEPTION 'The audit cursor is invalid.' USING ERRCODE='22023';
    END IF;
    v_cursor_at:=(p_cursor->>'at')::timestamptz;
    v_cursor_kind:=p_cursor->>'kind';
    v_cursor_id:=(p_cursor->>'id')::uuid;
  END IF;

  -- The total of the current filters ignores the cursor and the limit.
  SELECT (
    (SELECT count(*) FROM cc.job_executions e
     JOIN cc.jobs j ON j.job_id=e.job_id
     WHERE v_connection.customer_id IS NOT NULL
       AND j.customer_id=v_connection.customer_id
       AND v_source IN ('all','jobs')
       AND v_action_types IS NULL
       AND (v_entity_type IS NULL OR j.entity_type=v_entity_type OR EXISTS(
             SELECT 1 FROM cc.entity_job_index x
             WHERE x.execution_id=e.execution_id AND x.customer_id=j.customer_id AND
               x.entity_type=v_entity_type))
       AND (v_entity_id IS NULL OR EXISTS(
             SELECT 1 FROM cc.entity_job_index x
             WHERE x.execution_id=e.execution_id AND x.customer_id=j.customer_id AND
               x.entity_id=v_entity_id AND
               (v_entity_type IS NULL OR x.entity_type=v_entity_type)))
       AND (v_from IS NULL OR e.begun_at>=v_from)
       AND (v_to IS NULL OR e.begun_at<=v_to)
       AND (v_owners IS NULL OR e.run_subject=ANY(v_owners))) +
    (SELECT count(*) FROM cc.security_events ev
     WHERE v_source IN ('all','actions')
       AND v_entity_type IS NULL
       AND v_entity_id IS NULL
       AND (v_action_types IS NULL OR ev.event=ANY(v_action_types))
       AND (v_from IS NULL OR ev.occurred_at>=v_from)
       AND (v_to IS NULL OR ev.occurred_at<=v_to)
       AND (v_owners IS NULL OR ev.actor_id=ANY(v_owners)))
  )::integer INTO v_matching;

  -- Each source reads its rows below the cursor, and the merge keeps the first page.
  WITH merged AS (
    (
      SELECT
        jsonb_build_object(
          'kind','job',
          'id',e.execution_id,
          'at',to_char(e.begun_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'jobId',j.job_id,
          'displayId',j.display_id,
          'type',j.type,
          'number',e.number,
          'trigger',e.trigger,
          'status',e.status,
          'succeeded',e.success_count,
          'failed',e.failure_count,
          'jobKind',j.kind,
          'jobAction',j.action,
          'entityType',j.entity_type,
          'scope',jsonb_build_object('kind',j.scope_kind,'deviceCount',j.target_count),
          'owner',CASE WHEN e.run_subject IS NULL THEN NULL ELSE
            jsonb_build_object('principalId',e.run_subject,'displayName',owner_principal.display_name)
            END,
          'schedule',CASE WHEN e.trigger<>'schedule' THEN NULL ELSE
            (SELECT jsonb_build_object('displayId',
                cc.job_display_id('SCH',s.display_number))
             FROM cc.job_schedules s WHERE s.job_id=j.job_id
             ORDER BY (s.deleted_at IS NULL) DESC,s.created_at DESC,s.schedule_id DESC
             LIMIT 1)
            END
        ) || CASE WHEN v_entity_id IS NOT NULL THEN
          jsonb_build_object('entityOutcome',
            (SELECT x.outcome FROM cc.entity_job_index x
             WHERE x.execution_id=e.execution_id AND x.entity_id=v_entity_id AND
               (v_entity_type IS NULL OR x.entity_type=v_entity_type)
             ORDER BY x.entity_type,x.item_key LIMIT 1))
          ELSE '{}'::jsonb END AS entry,
        e.begun_at AS at_time,
        'job'::text AS kind,
        e.execution_id AS id
      FROM cc.job_executions e
      JOIN cc.jobs j ON j.job_id=e.job_id
      LEFT JOIN cc.application_principals owner_principal ON owner_principal.id=e.run_subject
      WHERE v_connection.customer_id IS NOT NULL
        AND j.customer_id=v_connection.customer_id
        AND v_source IN ('all','jobs')
        AND v_action_types IS NULL
        AND (v_entity_type IS NULL OR j.entity_type=v_entity_type OR EXISTS(
              SELECT 1 FROM cc.entity_job_index x
              WHERE x.execution_id=e.execution_id AND x.customer_id=j.customer_id AND
                x.entity_type=v_entity_type))
        AND (v_entity_id IS NULL OR EXISTS(
              SELECT 1 FROM cc.entity_job_index x
              WHERE x.execution_id=e.execution_id AND x.customer_id=j.customer_id AND
                x.entity_id=v_entity_id AND
                (v_entity_type IS NULL OR x.entity_type=v_entity_type)))
        AND (v_from IS NULL OR e.begun_at>=v_from)
        AND (v_to IS NULL OR e.begun_at<=v_to)
        AND (v_owners IS NULL OR e.run_subject=ANY(v_owners))
        AND (v_cursor_at IS NULL OR
          (e.begun_at,'job'::text,e.execution_id)<(v_cursor_at,v_cursor_kind,v_cursor_id))
      ORDER BY e.begun_at DESC,e.execution_id DESC
      LIMIT v_fetch
    )
    UNION ALL
    (
      SELECT
        jsonb_build_object(
          'kind','action',
          'id',ev.id,
          'at',to_char(ev.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'event',ev.event,
          'actor',CASE WHEN ev.actor_id IS NULL THEN NULL ELSE
            jsonb_build_object('principalId',ev.actor_id,'displayName',actor_principal.display_name)
            END,
          'targetId',ev.target_id,
          'targetLabel',CASE WHEN ev.target_id IS NULL THEN NULL ELSE COALESCE(
            (SELECT p.display_name FROM cc.application_principals p WHERE p.id=ev.target_id),
            (SELECT r.name FROM cc.access_roles r WHERE r.role_id=ev.target_id),
            (SELECT c.name FROM cc.org_unit_collections c WHERE c.collection_id=ev.target_id),
            (SELECT p.display_name FROM cc.access_assignments a
               JOIN cc.application_principals p ON p.id=a.principal_id
               WHERE a.assignment_id=ev.target_id),
            (SELECT 'Schedule '||cc.job_display_id('SCH',s.display_number)
               FROM cc.job_schedules s WHERE s.job_id=ev.target_id
               ORDER BY (s.deleted_at IS NULL) DESC,s.created_at DESC,s.schedule_id DESC
               LIMIT 1),
            (SELECT jb.display_id FROM cc.jobs jb WHERE jb.job_id=ev.target_id)
          ) END,
          'detail',ev.detail,
          'correlationId',ev.correlation_id
        ) AS entry,
        ev.occurred_at AS at_time,
        'action'::text AS kind,
        ev.id AS id
      FROM cc.security_events ev
      LEFT JOIN cc.application_principals actor_principal ON actor_principal.id=ev.actor_id
      WHERE v_source IN ('all','actions')
        AND v_entity_type IS NULL
        AND v_entity_id IS NULL
        AND (v_action_types IS NULL OR ev.event=ANY(v_action_types))
        AND (v_from IS NULL OR ev.occurred_at>=v_from)
        AND (v_to IS NULL OR ev.occurred_at<=v_to)
        AND (v_owners IS NULL OR ev.actor_id=ANY(v_owners))
        AND (v_cursor_at IS NULL OR
          (ev.occurred_at,'action'::text,ev.id)<(v_cursor_at,v_cursor_kind,v_cursor_id))
      ORDER BY ev.occurred_at DESC,ev.id DESC
      LIMIT v_fetch
    )
  )
  SELECT COALESCE(jsonb_agg(entry ORDER BY at_time DESC,kind DESC,id DESC),'[]'::jsonb)
    INTO v_page
  FROM (
    SELECT entry,at_time,kind,id FROM merged
    ORDER BY at_time DESC,kind DESC,id DESC
    LIMIT v_fetch
  ) top_rows;

  IF jsonb_array_length(v_page)>v_page_size THEN
    v_next_cursor:=jsonb_build_object(
      'at',(v_page->(v_page_size-1))->>'at',
      'kind',(v_page->(v_page_size-1))->>'kind',
      'id',(v_page->(v_page_size-1))->>'id');
    SELECT COALESCE(jsonb_agg(value ORDER BY ord),'[]'::jsonb) INTO v_page
      FROM jsonb_array_elements(v_page) WITH ORDINALITY t(value,ord)
      WHERE ord<=v_page_size;
  ELSE
    v_next_cursor:=NULL;
  END IF;

  RETURN jsonb_build_object('rows',v_page,'nextCursor',v_next_cursor,
    'matching',v_matching,
    'observedAt',to_char(statement_timestamp() AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
END;
$$;

REVOKE ALL ON FUNCTION cc.read_audit_records(uuid,integer,jsonb,jsonb,integer) FROM PUBLIC;